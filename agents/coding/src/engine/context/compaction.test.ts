import { describe, expect, it, vi } from "vitest";
import type { ContentBlock } from "@duya/ai/schema";
import type { CommitPatch, RuntimeHandle } from "../shared.js";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { CODING_PROTOCOL_ID, CODING_TRAITS, type CodingCompactionEntry, type CodingControlState } from "../../protocol.js";
import { findSafeBoundary, listSafeCutPositions } from "./boundary.js";
import {
  applyObservationMask,
  chooseCompactionFit,
  compactionInstallTarget,
  estimateInstalledCompaction,
  maskOversizedObservations,
  planCodingCompaction,
  resolveCompactionPolicy,
  runEpochCompaction,
  type CodingCompactionPolicy,
} from "./compaction.js";
import {
  discardStagedCompaction, maybeStageCompaction, tryInstallReadyStagedCompaction, tryInstallStagedCompaction,
} from "./staged-compaction.js";
import { hasThinkingPrefixBinding, stripUnverifiedThinking } from "./prefix-binding.js";
import { estimatePromptDensity } from "./budget.js";
import { projectCodingMessages, renderSnapshotText } from "./projector.js";
import { SKILL_CATALOG_WINDOW } from "./skill-catalog-window.js";

function makeEntry(
  seq: number,
  kind: StateEntryRecord["kind"],
  data: StateEntryRecord["data"],
  entryId = `e_${seq}`,
): StateEntryRecord {
  return {
    actor_id: "actor_1",
    entry_id: entryId,
    parent_id: seq > 1 ? `e_${seq - 1}` : null,
    entry_seq: seq,
    kind,
    data,
    created_at_ms: seq * 1000,
  };
}

function userEntry(seq: number, text: string, opts: { isSteer?: boolean } = {}): StateEntryRecord {
  return makeEntry(seq, "conversation.user_msg", {
    kind: "conversation.user_msg",
    channelSeq: seq,
    content: [{ type: "text", text }],
    ...(opts.isSteer ? { isSteer: true } : {}),
  });
}

function assistantEntry(
  seq: number,
  content: ContentBlock[],
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number },
): StateEntryRecord {
  return makeEntry(seq, "conversation.assistant_turn", {
    kind: "conversation.assistant_turn",
    sourceCallId: `m_${seq}`,
    modelProfile: "default",
    content,
    stopReason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
    ...(usage ? { usage } : {}),
  });
}

function toolResultEntry(
  seq: number,
  toolCallId: string,
  toolName: string,
  output: unknown,
  opts: { ok?: boolean; error?: string; offloadedPath?: string } = {},
): StateEntryRecord {
  return makeEntry(seq, "conversation.tool_result", {
    kind: "conversation.tool_result",
    toolCallId,
    toolName,
    ok: opts.ok ?? true,
    output: output as never,
    ...(opts.error ? { error: opts.error } : {}),
    ...(opts.offloadedPath ? { offloadedPath: opts.offloadedPath } : {}),
  });
}

function baseState(overrides: Partial<CodingControlState> = {}): CodingControlState {
  return {
    protocol: CODING_PROTOCOL_ID,
    traits: [...CODING_TRAITS],
    schemaVersion: 1,
    modelProfile: "default",
    phase: "running",
    turnCount: 0,
    activeTurnId: "t_1",
    activeAssistantEntryId: null,
    pendingToolCalls: [],
    pendingTrap: null,
    pendingTraps: [],
    compactionAnchorId: null,
    observationMaskBeforeEntryId: null,
    compactionEpoch: 0,
    lastModelCallAtMs: null,
    lastViewRewriteEntryId: null,
    ...overrides,
  };
}

function buildConversation(steps: number, toolPayloadSize = 40): StateEntryRecord[] {
  const entries: StateEntryRecord[] = [userEntry(1, "Refactor module A without breaking CLI")];
  let seq = 2;
  for (let i = 1; i <= steps; i++) {
    const callId = `tc_${i}`;
    entries.push(
      assistantEntry(seq++, [
        { type: "tool_use", id: callId, name: i % 2 === 0 ? "bash" : "read", input: { path: `/workspace/f${i}.ts`, command: `npm test ${i}` } },
      ]),
    );
    entries.push(toolResultEntry(seq++, callId, i % 2 === 0 ? "bash" : "read", `step ${i}: ${"x".repeat(toolPayloadSize)}`));
  }
  return entries;
}

describe("boundary.ts", () => {
  it("never places a cut between assistant(tool_use) and its tool_result(s), including parallel calls and steers", () => {
    const entries: StateEntryRecord[] = [
      userEntry(1, "start"),
      assistantEntry(2, [
        { type: "tool_use", id: "tc_a", name: "read", input: { path: "/workspace/a.ts" } },
        { type: "tool_use", id: "tc_b", name: "bash", input: { command: "echo hi" } },
      ]),
      toolResultEntry(3, "tc_a", "read", "alpha"),
      // A steer arrives mid-batch before tc_b resolves (e.g. trap pending): still open!
      userEntry(4, "also check logs", { isSteer: true }),
      toolResultEntry(5, "tc_b", "bash", "hi"),
      assistantEntry(6, [{ type: "tool_use", id: "tc_c", name: "read", input: { path: "/workspace/c.ts" } }]),
      toolResultEntry(7, "tc_c", "read", "gamma"),
      assistantEntry(8, [{ type: "text", text: "done" }]),
    ];
    const indices = entries.map((_, i) => i);
    const cuts = listSafeCutPositions(entries, indices);
    // Cuts are only allowed at 0 (user_msg 1), 1 (assistant 2), 5 (assistant 6), 7 (assistant 8).
    // Indices 2 (tool_result tc_a), 3 (steer while tc_b open), 4 (tool_result tc_b), 6 (tool_result tc_c) must NOT appear.
    expect(cuts).toEqual([0, 1, 5, 7]);

    const cutPos = findSafeBoundary(entries, indices, { keepRecentSteps: 2 });
    expect(cutPos).toBe(5);
    expect(entries[cutPos]!.entry_id).toBe("e_6");
  });

  it("resets open calls on a fresh non-steer user message so earlier partial traps do not block cuts", () => {
    const entries: StateEntryRecord[] = [
      userEntry(1, "first"),
      assistantEntry(2, [{ type: "tool_use", id: "tc_orphan", name: "bash", input: { command: "rm" } }]),
      // Preempted by a fresh user turn without tool_result for tc_orphan.
      userEntry(3, "second"),
      assistantEntry(4, [{ type: "text", text: "ok" }]),
      userEntry(5, "third"),
      assistantEntry(6, [{ type: "text", text: "done" }]),
    ];
    const indices = entries.map((_, i) => i);
    expect(listSafeCutPositions(entries, indices)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(findSafeBoundary(entries, indices, { keepRecentSteps: 2 })).toBe(3);
  });
});

describe("projector.ts", () => {
  it("produces byte-identical projections for the same (entries, watermark) and masks only before watermark", () => {
    const entries = [
      userEntry(1, "inspect files"),
      assistantEntry(2, [
        { type: "tool_use", id: "tc_big_read", name: "read", input: { path: "/workspace/big.ts", startLine: 1, endLine: 400 } },
        { type: "tool_use", id: "tc_small", name: "read", input: { path: "/workspace/small.ts" } },
        { type: "tool_use", id: "tc_fail_bash", name: "bash", input: { command: "npm test" } },
      ]),
      toolResultEntry(3, "tc_big_read", "read", "line\n".repeat(400)),
      toolResultEntry(4, "tc_small", "read", "const x = 1;"),
      toolResultEntry(5, "tc_fail_bash", "bash", { stdout: "FAIL ".repeat(300) }, { ok: false, error: "exit code 1" }),
      assistantEntry(6, [{ type: "tool_use", id: "tc_tail", name: "bash", input: { command: "echo tail" } }]),
      toolResultEntry(7, "tc_tail", "bash", "tail ".repeat(300)),
    ];

    const opts = {
      maskBeforeEntryId: "e_6",
      minMaskTokens: 200,
      artifactDir: "/workspace/.duya/artifacts",
      actorId: "actor_1",
    };
    const first = projectCodingMessages(entries, opts);
    const second = projectCodingMessages(entries, opts);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));

    const serialized = JSON.stringify(first);
    // Big read before watermark: masked with re-run hint
    expect(serialized).toContain("Output masked | tool=read | status=ok");
    expect(serialized).toContain("re-run the tool to view current content");
    // Small read below minMaskTokens: preserved verbatim
    expect(serialized).toContain("const x = 1;");
    // Failed bash before watermark: masked with artifact pointer AND keeps error prefix
    expect(serialized).toContain("Output masked | tool=bash | status=error");
    expect(serialized).toContain("/workspace/.duya/artifacts/actor_1/tc_fail_bash.log");
    expect(serialized).toContain("exit code 1");
    // Tail bash at/after watermark: preserved verbatim
    expect(serialized).toContain("tail ".repeat(50));
  });

  it("renders Zone 1 snapshot (with prefix_boundary) before verbatim tail entries even when tail precedes snapshot in DAG", () => {
    const entries: StateEntryRecord[] = [
      userEntry(1, "old user"),
      assistantEntry(2, [{ type: "text", text: "old reply" }]),
      userEntry(3, "tail user"),
      assistantEntry(4, [{ type: "text", text: "tail reply" }]),
      makeEntry(
        5,
        "conversation.compaction",
        {
          kind: "conversation.compaction",
          summary: "## 1. Goal and hard constraints\n- Keep tail",
          compactedUpToEntryId: "e_2",
          format: "structured/v1",
          epoch: 1,
          tailStartEntryId: "e_3",
          pinnedUserMessages: ["old user"],
        } satisfies CodingCompactionEntry,
        "e_snap_1",
      ),
      userEntry(6, "new turn"),
    ];

    const messages = projectCodingMessages(entries);
    expect(messages[0]!.role).toBe("user");
    expect(messages[0]!.content[0]).toMatchObject({
      type: "text",
      cacheHint: "prefix_boundary",
    });
    const firstText = (messages[0]!.content[0] as { text: string }).text;
    expect(firstText).toContain('<coding_context_summary epoch="1">');
    expect(firstText).toContain("## User messages (verbatim, oldest first)");
    expect(firstText).toContain("- old user");

    const flat = JSON.stringify(messages);
    expect(flat).not.toContain("old reply");
    expect(flat).toContain("tail user");
    expect(flat).toContain("tail reply");
    expect(flat).toContain("new turn");
  });
});

describe("planCodingCompaction", () => {
  const policy: CodingCompactionPolicy = {
    contextWindow: 10_000,
    workingBudgetRatio: 0.5, // budget = 5,000
    hardTriggerRatio: 0.75, // 3,750
    postMaskTargetRatio: 0.65, // 3,250
    opportunisticRatio: 0.45, // 2,250
    cacheTtlMs: 300_000,
    keepRecentSteps: 2,
    minTailRatio: 0.1,
    maxTailRatio: 0.3,
    minMaskTokens: 100,
  };

  it("Scenario A: stays append-only below hard trigger when cache is fresh", () => {
    const entries = buildConversation(4, 100);
    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 100_000 }),
      nowMs: 110_000,
      fixedTokens: 200,
      policy,
    });
    expect(decision.action).toBe("none");
    if (decision.action === "none") expect(decision.reason).toBe("below_watermark");
  });

  it("Scenario B: triggers opportunistically above 0.45 when prompt cache has expired", () => {
    // Make early tool results large (~700 tokens each) so view exceeds 2,250 (0.45) but stays < 3,750 (0.75)
    const entries = buildConversation(4, 2_200);
    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 10_000 }),
      nowMs: 400_000, // 390s > 300s TTL
      fixedTokens: 200,
      policy,
    });
    expect(decision.action).toBe("mask");
  });

  it("Scenario B2: stays append-only above 0.45 when the provider cache is still valid", () => {
    // Same view as Scenario B, but a DeepSeek-class 6h TTL means the 390s-old
    // cache is still reusable: compacting now would throw the prefix away.
    const entries = buildConversation(4, 2_200);
    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 10_000 }),
      nowMs: 400_000, // 390s < 6h TTL
      fixedTokens: 200,
      policy: { ...policy, cacheTtlMs: 6 * 60 * 60 * 1000 },
    });
    expect(decision.action).toBe("none");
    if (decision.action === "none") expect(decision.reason).toBe("below_watermark");
  });

  it("Scenario B3: triggers opportunistically once even a 6h provider cache expires", () => {
    const entries = buildConversation(4, 2_200);
    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 10_000 }),
      nowMs: 10_000 + 6 * 60 * 60 * 1000 + 1_000, // just past the 6h TTL
      fixedTokens: 200,
      policy: { ...policy, cacheTtlMs: 6 * 60 * 60 * 1000 },
    });
    expect(decision.action).toBe("mask");
  });

  it("Scenario C: L1 mask brings view below postMaskTargetRatio and avoids L2", () => {
    // 2 huge early tool outputs (~2,000 tokens each -> > 3,750 total), small tail (~100 tokens)
    const entries: StateEntryRecord[] = [
      userEntry(1, "fix bug"),
      assistantEntry(2, [{ type: "tool_use", id: "tc_1", name: "bash", input: { command: "npm test" } }]),
      toolResultEntry(3, "tc_1", "bash", "err\n".repeat(1_800)),
      assistantEntry(4, [{ type: "tool_use", id: "tc_2", name: "bash", input: { command: "npm lint" } }]),
      toolResultEntry(5, "tc_2", "bash", "warn\n".repeat(1_800)),
      assistantEntry(6, [{ type: "tool_use", id: "tc_3", name: "read", input: { path: "/workspace/a.ts" } }]),
      toolResultEntry(7, "tc_3", "read", "ok"),
      assistantEntry(8, [{ type: "text", text: "checking" }]),
    ];

    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 100_000 }),
      nowMs: 105_000,
      fixedTokens: 200,
      policy,
    });
    expect(decision.action).toBe("mask");
    if (decision.action === "mask") {
      expect(decision.maskBeforeEntryId).toBe("e_6");
      expect(decision.projectedTokens).toBeLessThan(decision.budget * 0.65);
    }
  });

  it("Scenario D: escalates to L2 fold when L1 masking cannot bring view below postMaskTargetRatio", () => {
    // Many large assistant/user prose turns that L1 cannot mask
    const entries: StateEntryRecord[] = [userEntry(1, "start")];
    let seq = 2;
    for (let i = 0; i < 8; i++) {
      entries.push(assistantEntry(seq++, [{ type: "text", text: `reasoning ${i}: ${"word ".repeat(350)}` }]));
      entries.push(userEntry(seq++, `follow up ${i}: ${"detail ".repeat(150)}`));
    }
    const decision = planCodingCompaction({
      entries,
      state: baseState({ lastModelCallAtMs: 100_000 }),
      nowMs: 105_000,
      fixedTokens: 200,
      policy,
    });
    expect(decision.action).toBe("fold");
    if (decision.action === "fold") {
      expect(decision.cutIndex).toBeGreaterThan(0);
      expect(decision.tailStartEntryId).toBe(entries[decision.cutIndex]!.entry_id);
    }
  });
});

function createMockRuntime(
  initial: CodingControlState,
  opts: { onInvoke?: (resource: string, action: string, args: unknown) => Promise<unknown>; headEntryId?: string; modelPolicy?: "allow" | "ask" } = {},
) {
  let state = initial;
  const entries: StateEntryRecord[] = [];
  const commits: Array<CommitPatch<CodingControlState>> = [];
  const writtenFiles = new Map<string, string>();

  const rt = {
    actorId: "actor_1",
    headEntryId: opts.headEntryId ?? "e_head",
    abortSignal: new AbortController().signal,
    baseEntryId: null,
    entries,
    mounts: [{ virtual_path: "/workspace", mode: "read_write" }],
    extensions: [],
    get state() {
      return state;
    },
    fs: {
      async write(path: string, data: string) {
        writtenFiles.set(path, data);
      },
    },
    kernel: {
      actors: {
        async capabilities() {
          return [{
            resource_pattern: "/fs", actions: ["write"], policy: "allow",
            revoked_at_ms: null, expires_at_ms: null, constraints: { path_prefixes: null },
          }, {
            resource_pattern: "/models/default", actions: ["complete"], policy: opts.modelPolicy ?? "allow",
            revoked_at_ms: null, expires_at_ms: null, constraints: {},
          }];
        },
      },
      async invoke(resource: string, action: string, args: unknown) {
        if (!opts.onInvoke) throw new Error(`unexpected invoke ${resource}:${action}`);
        return opts.onInvoke(resource, action, args);
      },
    },
    async emit() {},
    async commit(patch: CommitPatch<CodingControlState>) {
      commits.push(patch);
      for (const draft of patch.appendEntries ?? []) {
        const entry = makeEntry(entries.length + 1, draft.kind, draft.data as StateEntryRecord["data"]);
        entries.push(draft.entryId ? { ...entry, entry_id: draft.entryId } : entry);
      }
      if (patch.controlState) state = patch.controlState;
      return { cp_seq: commits.length, journal_seq: commits.length };
    },
  } as unknown as RuntimeHandle<CodingControlState>;

  return { rt, commits, writtenFiles, getState: () => state };
}

describe("applyObservationMask & runEpochCompaction", () => {
  it("backfills artifacts for non-rerunnable tools when L1 masks them", async () => {
    const entries = [
      userEntry(1, "run command"),
      assistantEntry(2, [{ type: "tool_use", id: "tc_bash", name: "bash", input: { command: "cat log" } }]),
      toolResultEntry(3, "tc_bash", "bash", { stdout: "line\n".repeat(300), exit_code: 0 }),
      assistantEntry(4, [{ type: "tool_use", id: "tc_read", name: "read", input: { path: "/workspace/a.ts" } }]),
      toolResultEntry(5, "tc_read", "read", "code\n".repeat(300)),
      assistantEntry(6, [{ type: "text", text: "tail" }]),
    ];
    const mock = createMockRuntime(baseState());
    await applyObservationMask(mock.rt, entries, "e_6", {
      artifactDir: "/workspace/.duya/artifacts",
      minMaskTokens: 100,
    });

    expect(mock.writtenFiles.has("/workspace/.duya/artifacts/actor_1/tc_bash.log")).toBe(true);
    // Read tool is rerunnable, so L1 should NOT clutter artifacts with it
    expect(mock.writtenFiles.has("/workspace/.duya/artifacts/actor_1/tc_read.log")).toBe(false);
    expect(mock.getState().observationMaskBeforeEntryId).toBe("e_6");
  });

  it("commits an incremental structured snapshot anchored at tailStartEntryId and carries pinned user messages", async () => {
    const entries = buildConversation(5, 80);
    const seenPrompts: Array<{ system?: Array<{ text: string }>; messages?: unknown[] }> = [];
    const mock = createMockRuntime(baseState(), {
      async onInvoke(_res, _act, args) {
        seenPrompts.push(args as { system?: Array<{ text: string }>; messages?: unknown[] });
        return {
          call_id: "sum_1",
          output: {
            content: [
              {
                type: "text",
                text: "## 1. Goal and hard constraints\n- Refactor module A\n## 2. Completed milestones\n- Read f1.ts\n## 3. Key findings and exact references\n- /workspace/f1.ts\n## 4. Failed attempts (never drop)\n- none\n## 5. Blockers and open questions\n- none\n## 6. Immediate next step\n- Continue with f3.ts\nRECALL 1 {\"topic\":\"CLI requirements\",\"keywords\":[\"module A\",\"breaking CLI\"]}\nRECALL 999 {\"topic\":\"not a message\",\"keywords\":[\"invalid\",\"id\"]}",
              },
            ],
          },
        };
      },
    });

    const entryId = await runEpochCompaction(mock.rt, entries, { cutIndex: 5, projection: { archivedHistoryEnabled: true } });
    expect(entryId).toBeTruthy();
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]!.system?.[0]?.text).toContain("## 4. Failed attempts");

    const committedEntry = mock.commits.at(-1)!.appendEntries![0]!.data as CodingCompactionEntry;
    expect(committedEntry.format).toBe("structured/v1");
    expect(JSON.stringify(seenPrompts[0]!.messages)).toContain("[Message 1] Refactor module A");
    expect(committedEntry.recallHints).toEqual([{ entryId: "e_1", topic: "CLI requirements", keywords: ["module A", "breaking CLI"] }]);
    expect(committedEntry.summary).not.toContain("RECALL");
    expect(renderSnapshotText(committedEntry, true)).toContain("use conversation_history");
    expect(renderSnapshotText(committedEntry)).not.toContain("conversation_history");
    expect(committedEntry.epoch).toBe(1);
    expect(committedEntry.tailStartEntryId).toBe(entries[5]!.entry_id);
    expect(committedEntry.pinnedUserMessages).toEqual(["Refactor module A without breaking CLI"]);
    expect(mock.getState().compactionAnchorId).toBe(entries[5]!.entry_id);
    expect(mock.getState().compactionEpoch).toBe(1);
    expect(mock.getState().observationMaskBeforeEntryId).toBeNull();
  });

  it("degrades safely via circuit breaker when the summarizer call fails", async () => {
    const entries: StateEntryRecord[] = [
      userEntry(1, "fix failing build"),
      assistantEntry(2, [{ type: "tool_use", id: "tc_1", name: "bash", input: { command: "npm test" } }]),
      toolResultEntry(3, "tc_1", "bash", "stack trace", {
        ok: false,
        error: "exit code 1",
        offloadedPath: "/workspace/.duya/artifacts/actor_1/tc_1.log",
      }),
      makeEntry(30, SKILL_CATALOG_WINDOW, { anchor: null, key: "fixture-window", text: "<skills>stable</skills>", items: [] }),
      assistantEntry(4, [{ type: "text", text: "tail" }]),
    ];

    const mock = createMockRuntime(baseState(), {
      async onInvoke() {
        throw new Error("upstream 503 overloaded");
      },
    });

    const entryId = await runEpochCompaction(mock.rt, entries, { cutIndex: 4, projection: { archivedHistoryEnabled: true } });
    expect(entryId).toBeTruthy();
    const data = mock.commits.at(-1)!.appendEntries![0]!.data as CodingCompactionEntry;
    expect(data.degraded).toBe(true);
    expect(data.format).toBe("degraded/v1");
    expect(data.recallHints).toBeUndefined();
    expect(renderSnapshotText(data, true)).not.toContain("conversation_history");
    expect(data.summary).toContain("upstream 503 overloaded");
    expect(data.summary).toContain("npm test");
    expect(data.summary).toContain("/workspace/.duya/artifacts/actor_1/tc_1.log");
    expect(data.summary).toContain("exit code 1");
    expect(mock.getState().compactionAnchorId).toBe(entries[4]!.entry_id);
    expect(mock.commits.at(-1)!.appendEntries![1]).toMatchObject({
      kind: SKILL_CATALOG_WINDOW, data: { anchor: "e_4", key: "fixture-window", text: "<skills>stable</skills>" },
    });
  });
});

describe("two-phase compaction", () => {
  const policy = { contextWindow: 8_000, maxWorkingTokens: 3_200, summaryMaxTokens: 250, summaryChunkRatio: 1, keepRecentSteps: 2, pinnedUserMessageTokens: 180 };
  const verbose = (size: number) => "user context ".repeat(size);
  const entries = Array.from({ length: 14 }, (_, i) => i % 2
    ? assistantEntry(i + 1, [{ type: "text", text: verbose(63) }])
    : userEntry(i + 1, verbose(55)));
  const view = { entries, policy, fixedTokens: 200 };
  const fold = { cutIndex: 12, policy };
  const response = { call_id: "staged-call", output: {
    content: [{ type: "text", text: "Compact candidate with test outcomes." }],
    usage: { inputTokens: 100, outputTokens: 16 },
  } };
  function fixture(invoke: () => Promise<unknown>) {
    const call = vi.fn(invoke);
    return { ...createMockRuntime(baseState(), { headEntryId: "e_14", onInvoke: call }), call };
  }

  it("keeps the candidate outside the official DAG, adopts it once, and preserves newly appended work", async () => {
    const mock = fixture(async () => response);
    const prompt = JSON.stringify(projectCodingMessages(entries));
    await maybeStageCompaction(mock.rt, view);
    await vi.waitFor(() => expect(mock.call).toHaveBeenCalledOnce());
    await new Promise(resolve => setImmediate(resolve));
    expect(mock.getState()).toMatchObject({ compactionEpoch: 0, compactionAnchorId: null, stagedCompaction: { state: "running" } });
    expect(mock.commits[0]!.appendEntries).toBeUndefined();
    expect(mock.commits[1]?.appendEntries?.at(-1)?.kind).toBe("coding.model_request");
    expect(JSON.stringify(projectCodingMessages(entries))).toBe(prompt);
    const next = [...entries, userEntry(15, "New user constraint that must remain verbatim")];
    expect(await tryInstallStagedCompaction(mock.rt, { ...view, entries: next }, fold)).toBe(true);
    expect(mock.call).toHaveBeenCalledOnce();
    expect(mock.commits.at(-2)).toMatchObject({ headEntryId: "e_14", appendEntries: [
      { kind: "coding.compaction_candidate", parentId: null, data: { summary: "Compact candidate with test outcomes." } },
    ] });
    expect(mock.commits.at(-1)!.appendEntries?.[0]?.data).toMatchObject({ delivery: "staged_ready", epoch: 1 });
    const snapshot = mock.commits.at(-1)!.appendEntries![0]!.data as unknown as StateEntryRecord["data"];
    expect(JSON.stringify(projectCodingMessages([...next, makeEntry(16, "conversation.compaction", snapshot)])))
      .toContain("New user constraint that must remain verbatim");
    expect(mock.getState().stagedCompaction).toBeUndefined();
  });

  it("joins a single in-flight request and never launches a second speculative summary in the epoch", async () => {
    let release!: (value: typeof response) => void;
    const mock = fixture(() => new Promise(resolve => { release = resolve; }));
    await maybeStageCompaction(mock.rt, view);
    await maybeStageCompaction(mock.rt, view);
    const install = tryInstallStagedCompaction(mock.rt, view, fold);
    expect(mock.call).toHaveBeenCalledOnce();
    release(response);
    expect(await install).toBe(true);
    expect(mock.commits.at(-1)!.appendEntries?.[0]?.data).toMatchObject({ delivery: "staged_join" });
  });

  it("rejects a stale prefix, oversized retained tail, and provider failure without installing a candidate", async () => {
    for (const scenario of ["rewind", "oversized", "provider error"] as const) {
      const mock = fixture(async () => {
        if (scenario === "provider error") throw new Error("rate limit");
        return response;
      });
      await maybeStageCompaction(mock.rt, view);
      const changed = scenario === "rewind" ? [userEntry(1, "New branch", { isSteer: false }), ...entries.slice(1)]
        .map((entry, index) => index === 0 ? { ...entry, entry_id: "new-root" } : entry)
        : scenario === "oversized" ? [...entries, userEntry(15, verbose(2500))] : entries;
      expect(await tryInstallStagedCompaction(mock.rt, { ...view, entries: changed }, fold)).toBe(false);
      expect(mock.getState().compactionEpoch).toBe(0);
      expect(mock.getState().stagedCompaction?.state).toBe("discarded");
      expect(mock.commits.flatMap(patch => patch.appendEntries ?? []).map(entry => entry.kind))
        .not.toContain("coding.compaction_candidate");
      await discardStagedCompaction(mock.rt);
    }
  });

  it("does not speculate when the model requires approval", async () => {
    const call = vi.fn(async () => response);
    const mock = createMockRuntime(baseState(), { headEntryId: "e_14", modelPolicy: "ask", onInvoke: call });
    await maybeStageCompaction(mock.rt, view);
    expect(call).not.toHaveBeenCalled();
    expect(mock.commits).toHaveLength(0);
  });

  it("invalidates a ready candidate when resuming in a fresh runtime", async () => {
    const mock = fixture(async () => response);
    await maybeStageCompaction(mock.rt, view);
    await new Promise(resolve => setImmediate(resolve));
    const readyState = { ...mock.getState(), stagedCompaction: {
      ...mock.getState().stagedCompaction!, state: "ready" as const, entryId: "detached", generatedTokens: 116,
    } };
    const recovered = createMockRuntime(readyState, { headEntryId: "e_14" });
    await discardStagedCompaction(recovered.rt);
    expect(await tryInstallStagedCompaction(recovered.rt, view, fold)).toBe(false);
    expect(recovered.getState().compactionEpoch).toBe(0);
    expect(recovered.getState().stagedCompaction?.state).toBe("discarded");
    expect(recovered.commits[0]!.events?.[0]?.payload).toEqual({ generated_tokens: 116 });
  });

  it("defaults to 60% of the working budget for staging without moving the 90% foreground line", async () => {
    const mock = fixture(async () => response);
    const short = { ...view, entries: entries.slice(0, 6) };
    const effective = resolveCompactionPolicy(short.policy);
    const split = { ...short, state: mock.getState(), nowMs: 1000 };
    const forecast = planCodingCompaction({ ...split, policy: { ...short.policy, hardTriggerRatio: 0, postMaskTargetRatio: 0 } });
    expect(forecast.action).toBe("fold");
    if (forecast.action !== "fold") throw new Error("fixture must have a safe fold");
    expect(effective).toMatchObject({ precomputeTriggerRatio: 0.60, opportunisticRatio: 0.70, hardTriggerRatio: 0.90 });
    const needed = Math.ceil(effective.budget * 0.60) - forecast.projectedTokens;
    expect(needed).toBeGreaterThan(1);
    await maybeStageCompaction(mock.rt, short, needed - 1);
    expect(mock.call).not.toHaveBeenCalled();
    await maybeStageCompaction(mock.rt, short, needed);
    await vi.waitFor(() => expect(mock.call).toHaveBeenCalledOnce());
    expect(mock.getState().compactionEpoch).toBe(0);
    expect(planCodingCompaction({ ...split, fixedTokens: short.fixedTokens + needed }).action).toBe("none");
    await discardStagedCompaction(mock.rt);
  });

  it("does not wait at the soft line, but commits a finished candidate on the next safe request", async () => {
    let release!: (value: typeof response) => void;
    const mock = fixture(() => new Promise(resolve => { release = resolve; }));
    await maybeStageCompaction(mock.rt, view);
    expect(await tryInstallReadyStagedCompaction(mock.rt, view)).toBe(false);
    expect(mock.getState().compactionEpoch).toBe(0);
    release(response);
    await new Promise(resolve => setImmediate(resolve));
    expect(await tryInstallReadyStagedCompaction(mock.rt, view)).toBe(true);
    expect(mock.getState().compactionEpoch).toBe(1);
    expect(mock.call).toHaveBeenCalledOnce();
    expect(mock.commits.at(-1)!.appendEntries?.[0]?.data).toMatchObject({ delivery: "staged_ready" });
  });

  it("uses bounded read-batch lookahead without moving the official epoch", async () => {
    const mock = fixture(async () => response);
    const smaller = { ...view, entries: entries.slice(0, 6) };
    await maybeStageCompaction(mock.rt, smaller);
    expect(mock.call).not.toHaveBeenCalled();
    await maybeStageCompaction(mock.rt, smaller, 2_500);
    await vi.waitFor(() => expect(mock.call).toHaveBeenCalledOnce());
    expect(mock.getState().compactionEpoch).toBe(0);
    expect(mock.getState().stagedCompaction?.attempt).toBe(1);
    await discardStagedCompaction(mock.rt);
    await maybeStageCompaction(mock.rt, smaller, 2_500);
    expect(mock.call).toHaveBeenCalledOnce();
  });

  it("does not spend a model call when L1 masking alone brings the view below the precompute watermark", async () => {
    const mock = fixture(async () => response);
    await maybeStageCompaction(mock.rt, { ...view, entries: buildConversation(9, 1800) });
    expect(mock.call).not.toHaveBeenCalled();
    expect(mock.commits).toHaveLength(0);
  });
});


describe("provider-calibrated reassembly", () => {
  const policy = { contextWindow: 32_768, maxWorkingTokens: 4_000 };
  const result = "raw tool output with details\n".repeat(1_000);
  const entries = [
    userEntry(1, "Use the Codex repo alongside the current repo."),
    assistantEntry(2, [{ type: "tool_use", id: "pair", name: "bash", input: { command: "inspect" } }]),
    toolResultEntry(3, "pair", "bash", result),
  ];
  const fit = { fixedTokens: 200, density: 1.14 };
  const projection = { artifactDir: "/workspace/.duya/artifacts", actorId: "actor_1" };

  it("uses recent real tokenizer measurements without inheriting a different model's calibration", () => {
    const raw = assistantEntry(4, [{ type: "text", text: "done" }], { inputTokens: 22_000, cacheReadTokens: 3_000, outputTokens: 30 });
    const calibrated = { ...raw, data: { ...(raw.data as object), codingContext: { messages: 17_000, system: 2_843, tools: 2_544, mcpTools: 0 } } };
    expect(estimatePromptDensity([calibrated], "default")).toBeCloseTo(25_000 / 22_387);
    expect(estimatePromptDensity([calibrated], "other")).toBe(1);
  });

  it("assembles one snapshot and a well-formed retained tool pair under target", async () => {
    const mock = createMockRuntime(baseState(), { onInvoke: async () => ({
      call_id: "summary", output: { content: [{ type: "text", text: "Goal: inspect the sibling Codex repository." }] },
    }) });
    const chosen = chooseCompactionFit(mock.getState(), entries, { cutIndex: 1, policy, projection, fit });
    expect(chosen).toMatchObject({ cutIndex: 1, maskRetained: true });
    await runEpochCompaction(mock.rt, entries, chosen!);
    const appended = mock.commits.at(-1)?.appendEntries?.[0];
    expect(appended).toMatchObject({ kind: "conversation.compaction", data: { epoch: 1, groundedPaths: true } });
    const view = [...entries, makeEntry(4, appended!.kind, appended!.data!, appended!.entryId!)];
    const messages = projectCodingMessages(view, { ...projection, maskBeforeEntryId: mock.getState().observationMaskBeforeEntryId });
    const blocks = messages.flatMap(message => message.content);
    expect(blocks.filter(b => b.type === "tool_use" || b.type === "tool_result")).toMatchObject([
      { type: "tool_use", id: "pair" }, { type: "tool_result", toolUseId: "pair", content: expect.stringContaining("full_output=") },
    ]);
    expect(JSON.stringify(messages)).not.toContain(result);
    expect(mock.writtenFiles.size).toBe(1);
    expect(estimateInstalledCompaction(entries, appended!.data as unknown as CodingCompactionEntry, chosen!))
      .toBeLessThanOrEqual(compactionInstallTarget(policy));
  });

  it("does not install an oversized model response; masks settled observations without another model call", async () => {
    const invoke = vi.fn(async () => ({ call_id: "oversized-summary",
      output: { content: [{ type: "text", text: "oversized summary ".repeat(2_000) }] } }));
    const mock = createMockRuntime(baseState(), { onInvoke: invoke });
    const chosen = chooseCompactionFit(mock.getState(), entries, { cutIndex: 1, policy, projection, fit })!;
    expect(await runEpochCompaction(mock.rt, entries, chosen)).toBeNull();
    expect(mock.getState().compactionEpoch).toBe(0);
    const auditKinds = mock.commits.flatMap(patch => patch.appendEntries ?? []).map(entry => entry.kind);
    expect(auditKinds).toContain("coding.model_response");
    expect(auditKinds).not.toContain("conversation.compaction");
    expect(await maskOversizedObservations(mock.rt, { entries, fixedTokens: 200, policy, projection, modelProfile: "default" })).toBe(true);
    expect(mock.getState().observationMaskBeforeEntryId).toBeTruthy();
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("uses custom snapshotSystemPrompt when provided in CodingCompactionPolicy", async () => {
    let capturedSystem: unknown;
    const customPrompt = "Custom coordinator compaction instructions.";
    const mock = createMockRuntime(baseState(), {
      onInvoke: async (_resource, _action, args) => {
        capturedSystem = (args as { system?: unknown }).system;
        return { call_id: "summary", output: { content: [{ type: "text", text: "Goal: keep coordinator jobs." }] } };
      },
    });
    const customPolicy: CodingCompactionPolicy = { ...policy, snapshotSystemPrompt: customPrompt };
    expect(resolveCompactionPolicy(customPolicy).snapshotSystemPrompt).toBe(customPrompt);
    const chosen = chooseCompactionFit(mock.getState(), entries, { cutIndex: 1, policy: customPolicy, projection, fit });
    await runEpochCompaction(mock.rt, entries, chosen!);
    expect(capturedSystem).toEqual([{ text: customPrompt }]);
  });

  it("reuses main prefix for shared-prefix compaction and falls back on tool_use", async () => {
    const sharedPrefix = {
      system: [{ text: "Main system prompt." }],
      tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }],
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }],
    };
    const calls: Array<Record<string, unknown>> = [];
    const mock = createMockRuntime(baseState(), {
      onInvoke: async (_resource, _action, args) => {
        calls.push(args as Record<string, unknown>);
        return { call_id: "summary-sp", output: { content: [{ type: "text", text: "Goal: shared prefix summary." }], stopReason: "end_turn" } };
      },
    });
    const chosen = chooseCompactionFit(mock.getState(), entries, { cutIndex: 1, policy, projection, fit, sharedPrefix });
    await runEpochCompaction(mock.rt, entries, chosen!);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.system).toEqual(sharedPrefix.system);
    expect(calls[0]!.tools).toEqual(sharedPrefix.tools);
    expect((calls[0]!.messages as unknown[]).length).toBe(2);

    const fallbackCalls: Array<Record<string, unknown>> = [];
    const fallbackMock = createMockRuntime(baseState(), {
      onInvoke: async (_resource, _action, args) => {
        fallbackCalls.push(args as Record<string, unknown>);
        if (fallbackCalls.length === 1) {
          return {
            call_id: "summary-sp-tool",
            output: { content: [{ type: "tool_use", id: "t1", name: "read", input: {} }], stopReason: "tool_use" },
          };
        }
        return { call_id: "summary-iso", output: { content: [{ type: "text", text: "Goal: isolated fallback." }], stopReason: "end_turn" } };
      },
    });
    const fallbackChosen = chooseCompactionFit(fallbackMock.getState(), entries, { cutIndex: 1, policy, projection, fit, sharedPrefix });
    const installedId = await runEpochCompaction(fallbackMock.rt, entries, fallbackChosen!);
    expect(installedId).toBeTruthy();
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[0]!.tools).toEqual(sharedPrefix.tools);
    expect(fallbackCalls[1]!.tools).toBeUndefined();
  });

  it("detects thinking prefix binding and strips unverified thinking blocks", () => {
    expect(hasThinkingPrefixBinding("claude-sonnet-4")).toBe(true);
    expect(hasThinkingPrefixBinding("default", "anthropic/claude-opus")).toBe(true);
    expect(hasThinkingPrefixBinding("gpt-5")).toBe(false);
    const messages = [
      { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
      {
        role: "assistant" as const,
        content: [
          { type: "thinking" as const, text: "secret", signature: "sig123" },
          { type: "text" as const, text: "hello" },
        ],
      },
    ];
    const stripped = stripUnverifiedThinking(messages);
    expect(stripped[0]).toBe(messages[0]);
    expect(stripped[1]!.content).toEqual([{ type: "text", text: "hello" }]);
  });

  it("retries compaction once with fallbackModelProfile (:fb slot) on retryable degradation, and skips on content policy or same profile", async () => {
    const calls: Array<{ resource: string; slot?: string }> = [];
    const mock = createMockRuntime(baseState(), {
      onInvoke: async (resource) => {
        const lastReq = mock.commits
          .flatMap((c) => c.appendEntries ?? [])
          .filter((e) => e.kind === "coding.model_request")
          .at(-1)?.data as { slot?: string } | undefined;
        calls.push({ resource, slot: lastReq?.slot });
        if (resource === "/models/default") {
          throw new Error("upstream 503 overloaded");
        }
        return {
          call_id: "summary-fb",
          output: { content: [{ type: "text", text: "Goal: recovered via fallback model." }], stopReason: "end_turn" },
        };
      },
    });
    const fallbackPolicy: CodingCompactionPolicy = { ...policy, fallbackModelProfile: "backup" };
    expect(resolveCompactionPolicy(fallbackPolicy).fallbackModelProfile).toBe("backup");
    const chosen = chooseCompactionFit(mock.getState(), entries, { cutIndex: 1, policy: fallbackPolicy, projection, fit });
    const installedId = await runEpochCompaction(mock.rt, entries, chosen!);
    expect(installedId).toBeTruthy();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.resource).toBe("/models/default");
    expect(calls[1]!.resource).toBe("/models/backup");
    expect(calls[1]!.slot).toMatch(/:fb$/);
    const data = mock.commits.at(-1)!.appendEntries![0]!.data as CodingCompactionEntry;
    expect(data.degraded).toBeUndefined();
    expect(data.format).toBe("structured/v1");
    expect(data.summary).toContain("recovered via fallback model");

    // Content policy errors must NOT trigger fallback.
    const policyCalls: string[] = [];
    const policyMock = createMockRuntime(baseState(), {
      onInvoke: async (resource) => {
        policyCalls.push(resource);
        throw new Error("Request blocked by content_policy violation");
      },
    });
    const policyChosen = chooseCompactionFit(policyMock.getState(), entries, {
      cutIndex: 1, policy, projection, fit, fallbackModelProfile: "backup",
    });
    await runEpochCompaction(policyMock.rt, entries, policyChosen!);
    expect(policyCalls).toEqual(["/models/default"]);
    const policyEntry = policyMock.commits.at(-1)!.appendEntries![0]!.data as CodingCompactionEntry;
    expect(policyEntry.degraded).toBe(true);

    // Same profile as primary must NOT retry.
    const sameCalls: string[] = [];
    const sameMock = createMockRuntime(baseState(), {
      onInvoke: async (resource) => {
        sameCalls.push(resource);
        throw new Error("upstream 503 overloaded");
      },
    });
    const sameChosen = chooseCompactionFit(sameMock.getState(), entries, {
      cutIndex: 1, policy, projection, fit, fallbackModelProfile: "default",
    });
    await runEpochCompaction(sameMock.rt, entries, sameChosen!);
    expect(sameCalls).toEqual(["/models/default"]);
  });
});
