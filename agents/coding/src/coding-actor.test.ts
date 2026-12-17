import { describe, expect, it } from "vitest";
import { MODEL_CONTEXT_SCHEMA_KEY } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { runHarnessShell, type EphemeralEvent } from "./engine/shared.js";
import type { BootstrapReply, ChannelMessage, EffectIntentRecord, JsonValue } from "@duya-ai/protocol";
import { createCodingActor, createCodingAgent, createCodingTools } from "./index.js";

const testGrant = {
  grant_id: "test", actor_id: "actor_coding_1", resource_pattern: "*", actions: ["*"],
  policy: "allow" as const, constraints: {
    path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, allowed_secrets: null, max_timeout_ms: null, max_bytes: null, extra: null,
  }, created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
};

function makeMsg(
  seq: number,
  payload: JsonValue,
  priority: "normal" | "steer" | "control" = "normal",
): ChannelMessage {
  return {
    actor_id: "actor_coding_1",
    seq,
    idempotency_key: `msg_${seq}`,
    priority,
    sender: priority === "control" ? { kind: "system", id: "kernel" } : { kind: "client", id: "cli" },
    correlation_id: null,
    causation_ref: null,
    payload,
    stage: "delivered",
    delivered_epoch: 1,
    created_at_ms: 1000 + seq,
    acked_at_ms: null,
  };
}

function emptyBoot(overrides: Partial<BootstrapReply> = {}): BootstrapReply {
  return {
    checkpoint: null,
    entries: [],
    unacked_count: 0,
    unresolved_effects: [],
    pending_traps: [],
    mounts: [{ virtual_path: "/workspace", mode: "read_write" }],
    grants: [],
    budget: {
      max_input_tokens: null,
      max_output_tokens: null,
      max_cost_micros_usd: null,
      max_invocations: null,
      max_read_bytes: null,
    },
    usage: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 },
    ...overrides,
  };
}

describe("Sovereign @duya/agent-coding actor", () => {
  it.each([0, -1, 1.5, Infinity, NaN])("rejects an invalid step budget (%s)", (maxSteps) => {
    expect(() => createCodingActor({ maxSteps })).toThrow(RangeError);
  });

  it.each([undefined, 24])("runs with configured maxSteps=%s", async (maxSteps) => {
    const commits: Array<Parameters<HarnessConnection["commit"]>[0]> = [];
    let modelCalls = 0;
    let toolCalls = 0;
    let message: ChannelMessage | null = makeMsg(1, {
      kind: "user_msg", content: [{ type: "text", text: "Run the mock check thirty times, then report." }],
    });
    const kernel = {
      actorId: "actor_coding_1",
      abortSignal: new AbortController().signal,
      actors: { async capabilities() { return [testGrant]; } },
      async bootstrap() { return emptyBoot(); },
      async listResources() { return []; },
      async pollSteer() { return []; },
      async receive() {
        const next = message;
        message = null;
        return next;
      },
      async invoke(resource: string, action: string) {
        expect([resource, action]).toEqual(["/models/default", "complete"]);
        const step = ++modelCalls;
        const final = step > 30;
        return {
          call_id: `model_${step}`,
          effect_status: "confirmed",
          trap_id: null,
          output: {
            content: final
              ? [{ type: "text", text: "All thirty checks finished." }]
              : [{ type: "tool_use", id: `check_${step}`, name: "mock_check", input: {} }],
            stopReason: final ? "end_turn" : "tool_use",
            usage: { inputTokens: 100, outputTokens: 10 },
            model: "test",
          },
        };
      },
      async commit(input: Parameters<HarnessConnection["commit"]>[0]) {
        commits.push(input);
        return { cp_seq: commits.length, journal_seq: commits.length };
      },
      async park() { return { parked: true, cp_seq: commits.length + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(kernel, createCodingActor({
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      runtimeNotices: false,
      tools: [{
        definition: { name: "mock_check", description: "Record a mock check", inputSchema: { type: "object" } },
        async execute() {
          toolCalls++;
          return { kind: "done", ok: true, output: "checked" };
        },
      }],
    }), { idleTimeoutMs: 5 });

    expect(modelCalls).toBe(maxSteps ?? 31);
    expect(toolCalls).toBe(maxSteps ?? 30);
    expect(commits.at(-1)?.controlState).toMatchObject({
      activeTurnSteps: 0,
      turnStatus: maxSteps === undefined ? "completed" : "failed",
    });
    const notes = commits.flatMap((commit) => commit.appendEntries ?? [])
      .filter((entry) => entry.kind === "common.system_note");
    if (maxSteps !== undefined) {
      expect(notes).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({
          detail: expect.objectContaining({ code: "STEP_BUDGET_EXHAUSTED", maxSteps, stepsUsed: maxSteps }),
        }),
      }));
    } else {
      expect(JSON.stringify(notes)).not.toContain("STEP_BUDGET_EXHAUSTED");
    }
  });

  it.each([
    ["default actor", () => createCodingActor(), false],
    ["legacy agent factory", () => createCodingAgent({ modelProfile: "default" }), false],
    ["one-step actor", () => createCodingActor({ maxSteps: 1 }), true],
  ] as const)("%s persists partial results and only resumes matching trap resolutions", async (_name, createActor, exhausted) => {
    const modelRequests: ModelCompleteRequest[] = [];
    const emitted: EphemeralEvent[] = [];
    type KernelCommit = Parameters<HarnessConnection["commit"]>[0];
    const committed: KernelCommit[] = [];
    const resumedCommands: string[] = [];
    let modelTurn = 0;

    const receives: Array<ChannelMessage | null> = [
      makeMsg(1, { kind: "user_msg", content: [{ type: "text", text: "inspect and run two commands" }] }),
      makeMsg(2, { kind: "trap_resolved", trap_id: "trap_old", decision: "approve" }, "control"),
      makeMsg(3, { kind: "trap_resolved", trap_id: "trap_cmd_1", decision: "approve" }, "control"),
      makeMsg(4, { kind: "trap_resolved", trap_id: "trap_cmd_2", decision: "deny" }, "control"),
      makeMsg(5, { kind: "trap_resolved", trap_id: "trap_cmd_1", decision: "approve" }, "control"),
      ...(exhausted ? [makeMsg(6, { kind: "user_msg", content: [{ type: "text", text: "Continue from saved results" }] })] : []),
      null,
    ];

    let parkStep = 0;
    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_1",
      epoch: 1,
      connectionId: "conn_1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return emptyBoot();
      },
      async listResources() {
        return [{
          resource: "/models/default",
          action: "complete",
          args_schema: { [MODEL_CONTEXT_SCHEMA_KEY]: { contextWindow: 1_000_000, maxOutputTokens: 8192 } },
        }];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke(resource: string, action: string, args: Record<string, unknown>, opts?: { onStart?: (id: string) => void; onTrap?: string }) {
        if (resource === "/models/default" && action === "complete") {
          modelTurn++;
          modelRequests.push(args as unknown as ModelCompleteRequest);
          opts?.onStart?.(`m_call_${modelTurn}`);
          if (modelTurn === 1) {
            return {
              call_id: "m_call_1",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  { type: "tool_use", id: "tc_read", name: "read", input: { path: "/workspace/a.ts" } },
                  { type: "tool_use", id: "tc_b1", name: "bash", input: { command: "echo one" } },
                  { type: "tool_use", id: "tc_b2", name: "bash", input: { command: "echo two" } },
                ],
                stopReason: "tool_use",
                usage: { inputTokens: 10, outputTokens: 10 },
                model: "test",
              },
            };
          }
          return {
            call_id: "m_call_2",
            effect_status: "confirmed",
            trap_id: null,
            output: {
              content: [{ type: "text", text: "All settled cleanly." }],
              stopReason: "end_turn",
              usage: { inputTokens: 20, outputTokens: 5 },
              model: "test",
            },
          };
        }
        if (resource === "/fs" && action === "read") {
          return {
            call_id: "fs_read_1",
            effect_status: "confirmed",
            trap_id: null,
            output: args.text_page
              ? { kind: "text_page", mode: "line", encoding: "utf8", data: "export const a = 1;", eof: true, start_line: 1, end_line: 1 }
              : { data: "export const a = 1;", etag: "etag_1" },
          };
        }
        if (resource === "/process" && action === "run") {
          const cmd = Array.isArray(args.args) ? String(args.args[1]) : "";
          if (opts?.onTrap === "return_pending") {
            return {
              call_id: `proc_${cmd}`,
              effect_status: "trap_pending",
              trap_id: cmd.includes("one") ? "trap_cmd_1" : "trap_cmd_2",
              output: null,
            };
          }
          resumedCommands.push(cmd);
          return {
            call_id: `proc_resumed_${cmd}`,
            effect_status: "confirmed",
            trap_id: null,
            output: { exit_code: 0, stdout: "one\n", timed_out: false },
          };
        }
        throw new Error(`Unexpected invoke ${resource}:${action}`);
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: KernelCommit) {
        committed.push(input);
        return { cp_seq: committed.length, journal_seq: committed.length };
      },
      async park(input: Parameters<HarnessConnection["park"]>[0]) {
        parkStep++;
        committed.push(input);
        // Simulate traps resolving via raced inbox messages until final idle park
        if (parkStep <= 2) {
          const nextMsg = receives.shift();
          return { parked: false, cp_seq: committed.length, next_messages: nextMsg ? [nextMsg] : [] };
        }
        return { parked: true, cp_seq: committed.length };
      },
      async spawn() {
        return { actor_id: "child_1" };
      },
      async send() {
        return { seq: 1 };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const actor = createActor();
    await runHarnessShell(kernel, actor, {
      idleTimeoutMs: 5,
      onEphemeralEvent: (ev) => {
        emitted.push(ev);
      },
    });

    // 1. Prompt & tool cache boundaries set on first model call
    expect(modelRequests[0]?.maxTokens).toBe(8192);
    expect(Array.isArray(modelRequests[0]?.system)).toBe(true);
    const sysParts = modelRequests[0]!.system as Array<{ text: string; cacheHint?: string }>;
    expect(sysParts[0]?.cacheHint).toBe("prefix_boundary");
    expect(JSON.stringify(modelRequests[0]!.system)).not.toContain("<project_memory>");
    const tools = modelRequests[0]!.tools!;
    expect(tools.map((t) => t.name)).toEqual(["read", "view_image", "write", "edit", "grep", "glob", "bash", "bash_status", "bash_stop", "bash_wait", "process", "git_status", "git_diff", "deliver_file"]);
    expect(tools[tools.length - 1]?.cacheHint).toBe("prefix_boundary");

    // Static system prefix (L1+L2) must not contain runtime cwd/date/environment metadata.
    const systemText = sysParts.map((p) => p.text).join("\n\n");
    expect(systemText).not.toContain("<environment>");
    expect(systemText).not.toContain("<runtime_context>");
    expect(systemText).not.toMatch(/\d{4}-\d{2}-\d{2}/);

    // L4 runtime context is appended to the dynamic tail only.
    const tailText = JSON.stringify(modelRequests[0]!.messages.at(-1));
    expect(tailText).toContain("<runtime_context>");
    expect(tailText).toMatch(/- date: \d{4}-\d{2}-\d{2}/);

    // 2. Partial batch: read result persisted atomically in the SAME park commit that recorded BOTH pendingTraps
    const multiTrapPark = committed.find(
      (c) => (c.controlState as { pendingTraps?: unknown[] } | undefined)?.pendingTraps?.length === 2,
    );
    expect(multiTrapPark).toBeDefined();
    expect(multiTrapPark!.appendEntries).toHaveLength(2);
    expect(multiTrapPark!.appendEntries![1]?.data).toMatchObject({ kind: "coding.turn_state", status: "waiting_for_approval" });
    expect(multiTrapPark!.appendEntries![0]?.kind).toBe("conversation.tool_result");
    expect((multiTrapPark!.appendEntries![0]?.data as { toolCallId?: string }).toolCallId).toBe("tc_read");

    // 3. After trap_cmd_1 approved and trap_cmd_2 denied, model turn 2 finished cleanly
    expect(resumedCommands).toEqual(["echo one"]);
    const entries = committed.flatMap((c) => c.appendEntries ?? []);
    const userEntries = entries.filter((entry) => entry.kind === "conversation.user_msg");
    expect(userEntries).toHaveLength(exhausted ? 2 : 1);
    if (exhausted) {
      const budgetNote = entries.findIndex((entry) => entry.kind === "common.system_note" &&
        (entry.data as { detail?: { code?: string } }).detail?.code === "STEP_BUDGET_EXHAUSTED");
      expect(budgetNote).toBeGreaterThan(entries.indexOf(userEntries[0]!));
      expect(budgetNote).toBeLessThan(entries.indexOf(userEntries[1]!));
      expect((userEntries[0]!.data as { turnId: string }).turnId).not.toBe(
        (userEntries[1]!.data as { turnId: string }).turnId,
      );
      expect(JSON.stringify(modelRequests[1])).toContain("Continue from saved results");
    }
    expect(entries.find((entry) => entry.kind === "conversation.tool_result"
      && (entry.data as { toolCallId?: string }).toolCallId === "tc_b2")?.data)
      .toMatchObject({ ok: false, error: "denied by user" });
    for (const seq of [2, 5]) {
      const ack = committed.find((c) => c.ackedSeqs?.includes(seq));
      expect(ack?.ackedSeqs).toEqual([seq]);
      expect(ack?.appendEntries).toEqual([]);
    }
    expect(modelRequests).toHaveLength(2);
    expect(JSON.stringify(modelRequests)).not.toContain("trap_resolved");
    expect(emitted.some((e) => e.topic === "traps.pending")).toBe(true);
  });

  it("commits a verified deliverable with its tool result, not with a failed registration", async () => {
    const committed: Array<Parameters<HarnessConnection["commit"]>[0]> = [];
    let turn = 0;
    let message: ChannelMessage | null = makeMsg(1, {
      kind: "user_msg", content: [{ type: "text", text: "Deliver the saved precipitation report." }],
    });
    const kernel = {
      actorId: "actor_coding_1",
      actors: { async capabilities() { return [testGrant]; } },
      abortSignal: new AbortController().signal,
      async bootstrap() {
        return emptyBoot({ workspace: {
          environment_id: "local:default", environment_kind: "local", cwd: "/project",
          roots: [{ path: "/project", mode: "read_write" }], alias: "/workspace", profile: "workspace", network: "allow",
        } });
      },
      async listResources() { return []; },
      async pollSteer() { return []; },
      async receive() { const next = message; message = null; return next; },
      async invoke(resource: string, action: string, args: Record<string, unknown>) {
        if (resource === "/fs" && action === "stat") {
          expect(args.path).toMatch(/^\/workspace\/(?:report|missing)\.md$/u);
          const exists = args.path === "/workspace/report.md";
          return { call_id: "stat", effect_status: "confirmed", output: { exists, kind: exists ? "file" : null } };
        }
        expect([resource, action]).toEqual(["/models/default", "complete"]);
        const first = ++turn === 1;
        return { call_id: `model_${turn}`, effect_status: "confirmed", output: {
          content: first ? [
            { type: "tool_use", id: "good", name: "deliver_file", input: { path: "report.md" } },
            { type: "tool_use", id: "bad", name: "deliver_file", input: { path: "missing.md" } },
          ] : [{ type: "text", text: "The report is ready." }],
          stopReason: first ? "tool_use" : "end_turn", usage: { inputTokens: 10, outputTokens: 5 }, model: "test",
        } };
      },
      async commit(input: Parameters<HarnessConnection["commit"]>[0]) {
        committed.push(input);
        return { cp_seq: committed.length, journal_seq: committed.length };
      },
      async park() { return { parked: true, cp_seq: committed.length + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;
    await runHarnessShell(kernel, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 5 });
    const delivery = committed.find(commit => commit.appendEntries?.some(entry => entry.kind === "artifacts.item"));
    expect(delivery?.appendEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "conversation.tool_result", data: expect.objectContaining({ toolCallId: "good", ok: true }) }),
      expect.objectContaining({ kind: "artifacts.item", data: expect.objectContaining({ path: "report.md" }) }),
      expect.objectContaining({ kind: "conversation.tool_result", data: expect.objectContaining({ toolCallId: "bad", ok: false }) }),
    ]));
    expect(committed.flatMap(commit => commit.appendEntries ?? []).filter(entry => entry.kind === "artifacts.item")).toHaveLength(1);
  });

  it("revokes zombie traps via cancelTraps when preempted by a new user message", async () => {
    const cancelledTraps: string[] = [];
    const receives: Array<ChannelMessage | null> = [
      makeMsg(2, { kind: "user_msg", content: [{ type: "text", text: "actually stop and do Y" }] }),
      null,
    ];

    const boot = emptyBoot({
      checkpoint: {
        actor_id: "actor_coding_1",
        cp_seq: 5,
        head_entry_id: "e_asst_1",
        base_entry_id: null,
        control_state: {
          protocol: "duya.coding/v1",
          traits: ["duya.conversation/v1", "duya.artifacts/v1"],
          schemaVersion: 1,
          modelProfile: "default",
          phase: "awaiting_trap",
          turnCount: 1,
          activeTurnId: "t1",
          activeAssistantEntryId: "e_asst_1",
          pendingToolCalls: [{ toolCallId: "tc_1", toolName: "bash", input: { command: "rm -rf /tmp/x" } }],
          pendingTrap: {
            trapId: "trap_zombie_1",
            idempotencyKey: "tool:e_asst_1:tc_1",
            assistantEntryId: "e_asst_1",
            toolCallId: "tc_1",
            toolName: "bash",
            resource: "/process",
            action: "run",
            args: {},
          },
          pendingTraps: [
            {
              trapId: "trap_zombie_1",
              idempotencyKey: "tool:e_asst_1:tc_1",
              assistantEntryId: "e_asst_1",
              toolCallId: "tc_1",
              toolName: "bash",
              resource: "/process",
              action: "run",
              args: {},
            },
          ],
          trapBarrierMode: "all",
        },
        updated_at_ms: 1000,
      },
    });

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_1",
      epoch: 1,
      connectionId: "conn_1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return boot;
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke(resource: string) {
        if (resource === "/models/default") {
          return {
            call_id: "m_preempt",
            effect_status: "confirmed",
            trap_id: null,
            output: {
              content: [{ type: "text", text: "Doing Y instead." }],
              stopReason: "end_turn",
              usage: { inputTokens: 10, outputTokens: 5 },
              model: "test",
            },
          };
        }
        throw new Error(`Unexpected invoke ${resource}`);
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit() {
        return { cp_seq: 6, journal_seq: 6 };
      },
      async park() {
        return { parked: true, cp_seq: 7 };
      },
      async spawn() {
        return { actor_id: "child_1" };
      },
      async send() {
        return { seq: 1 };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const actor = createCodingAgent({ modelProfile: "default" });
    await runHarnessShell(kernel, actor, {
      idleTimeoutMs: 5,
      onCancelTraps: (ids) => {
        cancelledTraps.push(...ids);
      },
    });

    expect(cancelledTraps).toEqual(["trap_zombie_1"]);
  });

  it.each([false, true])("reuses SETTLED effects on recovery (step budget exhausted: %s)", async (exhausted) => {
    let fsWriteCalls = 0;
    let modelCalls = 0;
    const commits: Array<Parameters<HarnessConnection["commit"]>[0]> = [];
    const settledEffect: EffectIntentRecord = {
      actor_id: "actor_coding_1",
      idempotency_key: "tool:e_asst_crash:tc_write_1",
      intent_epoch: 1,
      attempt_count: 1,
      resource: "/fs",
      action: "write",
      side_effect: true,
      request_hash: "h",
      status: "SETTLED",
      retryable: false,
      reserved: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 1, read_bytes: 0 },
      result: { etag: "etag_persisted", bytes_written: 12 },
      error: null,
      usage: null,
      reconciled_by: null,
      created_at_ms: 100,
      settled_at_ms: 120,
      reconciled_at_ms: null,
    };

    const boot = emptyBoot({
      unresolved_effects: [settledEffect],
      checkpoint: {
        actor_id: "actor_coding_1",
        cp_seq: 2,
        head_entry_id: "e_asst_crash",
        base_entry_id: null,
        control_state: {
          protocol: "duya.coding/v1",
          traits: ["duya.conversation/v1", "duya.artifacts/v1"],
          schemaVersion: 1,
          modelProfile: "default",
          phase: "running",
          turnCount: 1,
          activeTurnId: "t_crash",
          ...(exhausted ? { activeTurnSteps: 1 } : {}),
          activeAssistantEntryId: "e_asst_crash",
          pendingToolCalls: [
            { toolCallId: "tc_write_1", toolName: "write", input: { path: "/workspace/x.txt", data: "hello" } },
          ],
          pendingTrap: null,
          pendingTraps: [],
        },
        updated_at_ms: 1000,
      },
    });

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_1",
      epoch: 2,
      connectionId: "conn_2",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return boot;
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return null;
      },
      async invoke(resource: string, action: string) {
        if (resource === "/fs" && action === "write") {
          fsWriteCalls++;
        }
        if (resource === "/models/default") {
          modelCalls++;
          return {
            call_id: "m_after_recovery",
            effect_status: "confirmed",
            trap_id: null,
            output: {
              content: [{ type: "text", text: "Recovered without replaying write." }],
              stopReason: "end_turn",
              usage: { inputTokens: 10, outputTokens: 5 },
              model: "test",
            },
          };
        }
        throw new Error(`Unexpected invoke ${resource}:${action}`);
      },
      async resolveEffect() {
        throw new Error("should not mark SETTLED effect as NOT_EXECUTED");
      },
      async commit(input: Parameters<HarnessConnection["commit"]>[0]) {
        commits.push(input);
        return { cp_seq: 3, journal_seq: 3 };
      },
      async park() {
        return { parked: true, cp_seq: 4 };
      },
      async spawn() {
        return { actor_id: "child_1" };
      },
      async send() {
        return { seq: 1 };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const actor = createCodingAgent({ modelProfile: "default", maxSteps: 1 });
    await runHarnessShell(kernel, actor, { idleTimeoutMs: 5 });
    expect(fsWriteCalls).toBe(0);
    expect(commits.flatMap((commit) => commit.appendEntries ?? [])).toContainEqual(
      expect.objectContaining({
        kind: "conversation.tool_result",
        data: expect.objectContaining({ toolCallId: "tc_write_1", ok: true }),
      }),
    );
    expect(modelCalls).toBe(exhausted ? 0 : 1);
    if (exhausted) {
      expect(commits.at(-1)?.controlState).toMatchObject({ phase: "idle", activeTurnId: null, activeTurnSteps: 0 });
      expect(commits.flatMap((commit) => commit.appendEntries ?? [])).toContainEqual(
        expect.objectContaining({
          kind: "common.system_note",
          data: expect.objectContaining({
            detail: expect.objectContaining({
              code: "STEP_BUDGET_EXHAUSTED", turnId: "t_crash", stepsUsed: 1, maxSteps: 1,
            }),
          }),
        }),
      );
    }
  });

  it("masks first, then folds enough history and resumes with a complete tool step", async () => {
    const modelRequests: ModelCompleteRequest[] = [];
    const summaryRequests: ModelCompleteRequest[] = [];
    const committed: Array<{ controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
    const receives: Array<ChannelMessage | null> = [
      makeMsg(1, { kind: "user_msg", content: [{ type: "text", text: "audit parser files" }] }),
      null,
    ];
    let turn = 0;

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_1",
      epoch: 1,
      connectionId: "conn_3",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return emptyBoot();
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke(resource: string, action: string, args: Record<string, unknown>, opts?: { onStart?: (id: string) => void }) {
        if (resource === "/models/default" && action === "complete") {
          const req = args as unknown as ModelCompleteRequest;
          const sysText = req.system?.[0]?.text ?? "";
          if (sysText.includes("working snapshot")) {
            summaryRequests.push(req);
            return {
              call_id: "m_compact_1",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  {
                    type: "text",
                    text: "## 1. Goal and hard constraints\n- audit parser files\n## 2. Completed milestones\n- read f1.ts and f2.ts\n## 3. Key findings and exact references\n- /workspace/f1.ts\n## 4. Failed attempts (never drop)\n- none\n## 5. Blockers and open questions\n- none\n## 6. Immediate next step\n- finish f3.ts and f4.ts",
                  },
                ],
                stopReason: "end_turn",
                usage: { inputTokens: 100, outputTokens: 80 },
                model: "test",
              },
            };
          }

          turn++;
          modelRequests.push(req);
          opts?.onStart?.(`m_turn_${turn}`);

          if (turn === 1) {
            return {
              call_id: "m_turn_1",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  { type: "text", text: "reading f1 ".repeat(15) },
                  { type: "tool_use", id: "tc_1", name: "read", input: { path: "/workspace/f1.ts" } },
                ],
                stopReason: "tool_use",
                model: "test",
              },
            };
          }
          if (turn === 2) {
            return {
              call_id: "m_turn_2",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  { type: "text", text: "reading f2 ".repeat(15) },
                  { type: "tool_use", id: "tc_2", name: "read", input: { path: "/workspace/f2.ts" } },
                ],
                stopReason: "tool_use",
                model: "test",
              },
            };
          }
          if (turn === 3) {
            return {
              call_id: "m_turn_3",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  { type: "text", text: `TAIL_STEP_3 ${"note ".repeat(320)}` },
                  { type: "tool_use", id: "tc_3", name: "read", input: { path: "/workspace/f3.ts" } },
                ],
                stopReason: "tool_use",
                model: "test",
              },
            };
          }
          if (turn === 4) {
            return {
              call_id: "m_turn_4",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  { type: "text", text: `TAIL_STEP_4 ${"analysis ".repeat(360)}` },
                  { type: "tool_use", id: "tc_4", name: "read", input: { path: "/workspace/f4.ts" } },
                ],
                stopReason: "tool_use",
                model: "test",
              },
            };
          }
          return {
            call_id: "m_turn_5",
            effect_status: "confirmed",
            trap_id: null,
            output: {
              content: [{ type: "text", text: "Audit complete." }],
              stopReason: "end_turn",
              model: "test",
            },
          };
        }
        if (resource === "/fs" && action === "read") {
          const p = String(args.path ?? "");
          const body =
            p.endsWith("f1.ts")
              ? Array.from({ length: 140 }, (_, i) => `${i + 1}: F1_PAYLOAD_${i}`).join("\n")
              : p.endsWith("f2.ts")
                ? Array.from({ length: 110 }, (_, i) => `${i + 1}: F2_PAYLOAD_${i}`).join("\n")
                : p.endsWith("f3.ts")
                  ? "TAIL_F3_CONTENT"
                  : "TAIL_F4_CONTENT";
          return {
            call_id: `fs_${p}`,
            effect_status: "confirmed",
            trap_id: null,
            output: args.text_page
              ? { kind: "text_page", mode: "line", encoding: "utf8", data: body, eof: true, start_line: 1, end_line: body.split("\n").length }
              : { data: body, etag: "etag_1" },
          };
        }
        throw new Error(`Unexpected invoke ${resource}:${action}`);
      },
      async commit(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        committed.push(input);
        return { cp_seq: committed.length, journal_seq: committed.length };
      },
      async park(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        committed.push(input);
        return { parked: true, cp_seq: committed.length };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const readOnlyTool = createCodingTools({ includeSearchTools: false }).filter(
      (t) => t.definition.name === "read",
    );
    const actor = createCodingActor({
      systemPrompt: "Test coding agent.",
      tools: readOnlyTool,
      runtimeNotices: false,
      compaction: {
        contextWindow: 6_000,
        workingBudgetRatio: 0.5, // budget = 3,000
        hardTriggerRatio: 0.75, // 2,250
        postMaskTargetRatio: 0.65, // 1,950
        keepRecentSteps: 2,
        minTailRatio: 0.05,
        maxTailRatio: 0.5,
        minMaskTokens: 100,
      },
    });

    await runHarnessShell(kernel, actor, { idleTimeoutMs: 5 });

    expect(turn).toBe(5);
    // Turn 4 had L1 observation mask applied to f1.ts
    const turn4Json = JSON.stringify(modelRequests[3]!.messages);
    expect(turn4Json).toContain("Output masked | tool=read | status=ok");
    expect(turn4Json).not.toContain("F1_PAYLOAD");
    expect(turn4Json).toContain("F2_PAYLOAD");

    // The preferred two-step tail plus summary cannot fit. Step 3 is sent
    // to the summarizer, while step 4 keeps the exact tool call and result.
    const turn5FirstBlock = modelRequests[4]!.messages[0]!.content[0] as { text: string; cacheHint?: string };
    expect(turn5FirstBlock.cacheHint).toBe("prefix_boundary");
    expect(turn5FirstBlock.text).toContain('<coding_context_summary epoch="1">');
    expect(turn5FirstBlock.text).toContain("- audit parser files");

    const turn5Json = JSON.stringify(modelRequests[4]!.messages);
    const evictedHistory = JSON.stringify(summaryRequests.flatMap(request => request.messages));
    expect(evictedHistory).toContain("TAIL_STEP_3");
    expect(evictedHistory).toContain("TAIL_F3_CONTENT");
    expect(committed.flatMap(patch => patch.appendEntries ?? [])
      .filter(entry => entry.kind === "conversation.compaction")).toHaveLength(1);
    expect(turn5Json).not.toContain("TAIL_STEP_3");
    expect(turn5Json).not.toContain("TAIL_F3_CONTENT");
    expect(modelRequests[4]!.messages.flatMap(message => message.content).map(block =>
      block.type === "tool_use" ? block.id : block.type === "tool_result" ? block.toolUseId : null
    ).filter(Boolean)).toEqual(["tc_4", "tc_4"]);
    expect(turn5Json).toContain("TAIL_STEP_4");
    expect(turn5Json).toContain("TAIL_F4_CONTENT");
    expect(turn5Json).not.toContain("F2_PAYLOAD");

    const finalState = committed.at(-1)?.controlState;
    expect(typeof finalState?.lastModelCallAtMs).toBe("number");
    expect(finalState?.compactionEpoch).toBe(1);
  });

  it("supports Pi-style todo and question extensions via generic UI widgets and interaction suspend/resume", async () => {
    const { createQuestionExtension, createTodoExtension } = await import("./index.js");
    let turn = 0;
    const emitted: EphemeralEvent[] = [];
    const committed: Array<{ controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
    const receives: Array<ChannelMessage | null> = [
      makeMsg(1, { kind: "user_msg", content: [{ type: "text", text: "plan and clarify" }] }),
      null,
      makeMsg(2, {
        kind: "interaction_response",
        id: "q_tc_ask",
        value: { q1: "PostgreSQL" },
      }),
      null,
    ];
    let parkCount = 0;

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_ask",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      async bootstrap() {
        return emptyBoot();
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke(resource: string, action: string) {
        if (resource === "/models/default" && action === "complete") {
          turn++;
          if (turn === 1) {
            return {
              call_id: "m_1",
              effect_status: "confirmed",
              trap_id: null,
              output: {
                content: [
                  {
                    type: "tool_use",
                    id: "tc_todo",
                    name: "todo_write",
                    input: {
                      items: [{ id: "1", content: "Pick database", status: "in_progress" }],
                    },
                  },
                  {
                    type: "tool_use",
                    id: "tc_ask",
                    name: "ask_user",
                    input: {
                      questions: [
                        {
                          id: "q1",
                          question: "Which database?",
                          options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
                        },
                      ],
                    },
                  },
                ],
                stopReason: "tool_use",
                model: "test",
              },
            };
          }
          return {
            call_id: "m_2",
            effect_status: "confirmed",
            trap_id: null,
            output: {
              content: [{ type: "text", text: "Using PostgreSQL." }],
              stopReason: "end_turn",
              model: "test",
            },
          };
        }
        throw new Error(`Unexpected invoke ${resource}:${action}`);
      },
      async commit(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        committed.push(input);
        return { cp_seq: committed.length, journal_seq: committed.length };
      },
      async park(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        parkCount++;
        committed.push(input);
        if (parkCount === 1) {
          const nextMsg = receives.shift();
          return { parked: false, cp_seq: committed.length, next_messages: nextMsg ? [nextMsg] : [] };
        }
        return { parked: true, cp_seq: committed.length };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const actor = createCodingActor({ systemPrompt: "Test", runtimeNotices: false });
    await runHarnessShell(kernel, actor, {
      idleTimeoutMs: 5,
      extensions: [createTodoExtension(), createQuestionExtension()],
      onEphemeralEvent: (ev) => emitted.push(ev),
    });

    const suspendPark = committed.find(
      (c) => (c.controlState as { phase?: string } | undefined)?.phase === "awaiting_input",
    );
    expect(suspendPark).toBeDefined();
    expect(suspendPark!.controlState).toMatchObject({
      phase: "awaiting_input",
      pendingInteraction: {
        id: "q_tc_ask",
        uiKind: "coding.question",
        toolCallId: "tc_ask",
        toolName: "ask_user",
      },
    });
    expect(suspendPark!.appendEntries?.some((e) => e.kind === "conversation.tool_result")).toBe(true);
    expect(suspendPark!.appendEntries?.some((e) => e.kind === "interaction.requested")).toBe(true);
    expect(
      emitted.some(
        (e) =>
          e.topic === "ui.widget" &&
          (e.payload as { key?: string; content?: string[] }).key === "todo",
      ),
    ).toBe(true);
    expect(emitted.some((e) => e.topic === "ui.interaction_requested")).toBe(true);
    expect(turn).toBe(2);
    expect(committed.at(-1)?.controlState?.pendingInteraction).toBeNull();
  });

  it("preempts pendingInteraction cleanly when a new user_msg arrives instead of interaction_response", async () => {
    const committed: Array<{ controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
    const receives: Array<ChannelMessage | null> = [
      makeMsg(2, { kind: "user_msg", content: [{ type: "text", text: "never mind, do Z" }] }),
      null,
    ];

    const boot = emptyBoot({
      checkpoint: {
        actor_id: "actor_coding_preempt",
        cp_seq: 3,
        head_entry_id: "e_asst_1",
        base_entry_id: null,
        control_state: {
          protocol: "duya.coding/v1",
          traits: ["duya.conversation/v1", "duya.artifacts/v1", "duya.interaction/v1"],
          schemaVersion: 1,
          modelProfile: "default",
          phase: "awaiting_input",
          turnCount: 1,
          activeTurnId: "t1",
          activeAssistantEntryId: "e_asst_1",
          pendingToolCalls: [{ toolCallId: "tc_ask", toolName: "ask_user", input: {} }],
          pendingTrap: null,
          pendingTraps: [],
          pendingInteraction: {
            id: "q_tc_ask",
            uiKind: "coding.question",
            assistantEntryId: "e_asst_1",
            toolCallId: "tc_ask",
            toolName: "ask_user",
            payload: { questions: [{ id: "q1", question: "Proceed?" }] },
          },
          compactionAnchorId: null,
        },
      },
      entries: [
        {
          actor_id: "actor_coding_preempt",
          entry_id: "e_asst_1",
          entry_seq: 1,
          parent_id: null,
          kind: "conversation.assistant_turn",
          data: {
            kind: "conversation.assistant_turn",
            sourceCallId: "c1",
            modelProfile: "default",
            content: [{ type: "tool_use", id: "tc_ask", name: "ask_user", input: {} }],
            stopReason: "tool_use",
          },
          created_at_ms: 1000,
        },
      ],
    });

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_preempt",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      async bootstrap() {
        return boot;
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke(resource: string, action: string) {
        if (resource === "/models/default" && action === "complete") {
          return {
            call_id: "m_z",
            effect_status: "confirmed",
            trap_id: null,
            output: { content: [{ type: "text", text: "Doing Z." }], stopReason: "end_turn", model: "test" },
          };
        }
        throw new Error(`Unexpected invoke ${resource}:${action}`);
      },
      async commit(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        committed.push(input);
        return { cp_seq: committed.length + 3, journal_seq: committed.length };
      },
      async park(input: { controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }) {
        committed.push(input);
        return { parked: true, cp_seq: committed.length + 3 };
      },
      async close() {},
    } as unknown as HarnessConnection;

    const actor = createCodingActor({ systemPrompt: "Test", runtimeNotices: false });
    await runHarnessShell(kernel, actor, { idleTimeoutMs: 5 });

    const firstCommit = committed[0]!;
    expect(firstCommit.controlState?.pendingInteraction).toBeNull();
    expect(
      firstCommit.appendEntries?.some(
        (e) =>
          e.kind === "conversation.tool_result" &&
          (e.data as { toolCallId?: string; ok?: boolean }).toolCallId === "tc_ask" &&
          (e.data as { ok?: boolean }).ok === false,
      ),
    ).toBe(true);
  });

  it("pins cacheHint prefix_boundary at staticToolPrefixEndIndex and spawns attenuated subagents", async () => {
    const { buildCodingModelRequest, createSubagentExtension } = await import("./index.js");

    const req = await buildCodingModelRequest({
      baseSystemPrompt: "System",
      rt: {
        state: {
          protocol: "duya.coding/v1",
          schemaVersion: 1,
          modelProfile: "default",
          phase: "idle",
          turnCount: 0,
          activeTurnId: null,
          activeAssistantEntryId: null,
          pendingToolCalls: [],
          pendingTrap: null,
        },
        mounts: [],
      } as never,
      entries: [],
      tools: [
        { name: "read", description: "read", inputSchema: { type: "object" } },
        { name: "tool_search", description: "search", inputSchema: { type: "object" } },
        { name: "mcp__gh__create_issue", description: "gh", inputSchema: { type: "object" } },
      ],
      staticToolPrefixEndIndex: 1,
    });
    expect(req.tools?.map((t) => t.cacheHint)).toEqual([undefined, "prefix_boundary", undefined]);

    const subExt = createSubagentExtension();
    const spawnTool = subExt.tools![0]!;
    let capturedSpec: unknown;
    const out = await spawnTool.execute(
      { prompt: "audit tests", readOnlyWorkspace: true, role: "reviewer" },
      {
        kernel: { actors: { async capabilities() { return [testGrant]; } } } as unknown as HarnessConnection,
        actorId: "parent",
        idempotencyKey: "tool:e1:tc_sub",
        mounts: [{ virtual_path: "/workspace", mode: "read_write", read_only_reason: null }],
        workspace: {
          environment_id: "local:default",
          environment_kind: "local",
          cwd: "/project/one",
          roots: [{ path: "/project/one", mode: "read_write" }, { path: "/project/two", mode: "read_only" }],
          alias: null,
          profile: "workspace",
          network: "allow",
        },
        async spawnAttenuated(spec) {
          capturedSpec = spec;
          return { actorId: "act_sub_1" };
        },
      },
    );
    expect(out).toEqual({
      kind: "done",
      ok: true,
      output: { child_actor_id: "act_sub_1", task_id: expect.stringMatching(/^task_/),
        role: "reviewer", mode: "one_shot", taskBrief: "audit tests", harnessTemplate: "duya-coding" },
    });
    expect(capturedSpec).toMatchObject({
      harnessTemplate: "duya-coding",
      mounts: [
        { fromParentPath: "/project/one", asChildPath: "/project/one", mode: "read_only" },
        { fromParentPath: "/project/two", asChildPath: "/project/two", mode: "read_only" },
      ],
      metadata: { role: "reviewer", mode: "one_shot", task_id: expect.stringMatching(/^task_/) },
      budgetRatioBps: 2500,
    });
  });

  it("isolates afterToolResult hook failures while preserving prior extension transforms", async () => {
    const { finalizeCodingToolResult } = await import("./engine/loop/scheduler.js");
    const fakeRt = {
      fs: {
        async write() {
          return { etag: "e1", bytesWritten: 0 };
        },
      },
    } as never;

    const result = await finalizeCodingToolResult(
      { toolCallId: "tc_1", toolName: "read", ok: true, output: "raw" },
      fakeRt,
      [
        {
          name: "ext_a",
          hooks: {
            async afterToolResult(res) {
              return { ...res, output: `${String(res.output)}->A` };
            },
          },
        },
        {
          name: "ext_b_throws",
          hooks: {
            async afterToolResult() {
              throw new Error("boom in B");
            },
          },
        },
        {
          name: "ext_c",
          hooks: {
            async afterToolResult(res) {
              return { ...res, output: `${String(res.output)}->C` };
            },
          },
        },
      ],
    );

    expect(result.output).toBe("raw->A->C");
  });

  it("acks stale trap_resolved and unknown control messages silently without calling the model", async () => {
    const acked: number[] = [];
    const appended: unknown[] = [];
    let modelCalls = 0;
    let cpSeq = 0;
    const receives: Array<ChannelMessage | null> = [
      makeMsg(1, { kind: "trap_resolved", trap_id: "trap_already_consumed", decision: "approve" }, "control"),
      makeMsg(2, { kind: "custom_control_ping" }, "control"),
      null,
    ];

    const kernel = {
      actors: { async capabilities() { return [testGrant]; } },
      actorId: "actor_coding_1",
      epoch: 1,
      connectionId: "conn_1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return emptyBoot();
      },
      async listResources() {
        return [];
      },
      async pollSteer() {
        return [];
      },
      async receive() {
        return receives.shift() ?? null;
      },
      async invoke() {
        modelCalls++;
        throw new Error("model should not be invoked for control messages");
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: { appendEntries?: unknown[]; ackedSeqs?: number[] }) {
        cpSeq++;
        if (input.ackedSeqs) acked.push(...input.ackedSeqs);
        if (input.appendEntries) appended.push(...input.appendEntries);
        return { cp_seq: cpSeq, journal_seq: cpSeq };
      },
      async park() {
        return { parked: true, cp_seq: ++cpSeq };
      },
      async spawn() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(kernel, createCodingActor({ modelProfile: "default" }), { idleTimeoutMs: 10 });

    expect(modelCalls).toBe(0);
    expect(appended).toHaveLength(0);
    expect(acked).toEqual([1, 2]);
  });
});

it("advertises and runs only explicitly granted Memory Provider actions in a Coding turn",async()=>{
  const memoryGrant={...testGrant,grant_id:"mem",resource_pattern:"/ext/memory/project",actions:["wiki"]};
  let message:ChannelMessage|null=makeMsg(1,{kind:"user_msg",content:[{type:"text",text:"Check project memory for checkpoint."}]});
  const invocations:string[]=[];
  let modelCalls=0;
  const memorySystems: ModelCompleteRequest["system"][]=[];
  const kernel={
    actorId:"actor_coding_1",abortSignal:new AbortController().signal,
    actors:{async capabilities(){return [testGrant,memoryGrant];}},
    async bootstrap(){return emptyBoot();},async listResources(){return [];},async pollSteer(){return [];},
    async receive(){const next=message;message=null;return next;},
    async invoke(resource:string,action:string,args:JsonValue){
      invocations.push(resource+":"+action);
      if(resource==="/ext/memory/project"){
        expect(action).toBe("wiki");expect(args).toEqual({query:"checkpoint"});
        return {call_id:"memory",effect_status:"confirmed",trap_id:null,output:{pages:[{topic:"checkpoints"}]}};
      }
      const request=args as unknown as ModelCompleteRequest;
      expect(request.tools?.filter(t=>t.name.startsWith("memory_")).map(t=>t.name)).toEqual(["memory_wiki"]);
      memorySystems.push(request.system);
      const system=JSON.stringify(request.system);
      expect(system).toContain("<project_memory>");
      expect(system).toContain("previous decisions");
      expect(system).toContain("Skip it for self-contained work");
      expect(system).toContain("memory_wiki");
      expect(system).not.toContain("memory_trace");
      expect(system).not.toContain("memory_propose");
      const first=++modelCalls===1;
      return {call_id:"model_"+modelCalls,effect_status:"confirmed",trap_id:null,output:{
        content:first?[{type:"tool_use",id:"m",name:"memory_wiki",input:{query:"checkpoint"}}]:[{type:"text",text:"Checkpoint topic found."}],
        stopReason:first?"tool_use":"end_turn",usage:{inputTokens:64,outputTokens:10},model:"test",
      }};
    },
    async commit(){return {cp_seq:1,journal_seq:1};},async park(){return {parked:true,cp_seq:2};},async close(){},
  } as unknown as HarnessConnection;
  await runHarnessShell(kernel,createCodingActor({runtimeNotices:false}),{idleTimeoutMs:5});
  expect(invocations).toEqual(["/models/default:complete","/ext/memory/project:wiki","/models/default:complete"]);
  expect(memorySystems).toHaveLength(2);
  expect(memorySystems[0]).toEqual(memorySystems[1]);
});

it.each(["stable", "unavailable", "revoked", "revoked_before_dispatch", "scope_changed_before_dispatch",
  "actions_changed_before_dispatch", "no_generation", "provider_changed", "many_bindings", "empty", "no_binding"])("handles contract memory across turns: %s", async (scenario) => {
  const resource = "/ext/scoped/runtime";
  const grant = { ...testGrant, grant_id: "memory-contract", resource_pattern: resource,
    actions: ["bindings", "startup", "wiki"], policy: "allow" as const };
  const slot = { slot: "memory", capability: "duya.memory.read/v1", resolved_capability: "duya.memory.read/v1",
    kind: "resource", provider_plugin_id: "dreaming", resource, actions: grant.actions, optional: true };
  const messages = [makeMsg(1, { kind: "user_msg", content: [{ type: "text", text: "first" }] }),
    makeMsg(2, { kind: "user_msg", content: [{ type: "text", text: "second" }] })];
  const systems: string[] = [];
  let startupCalls = 0;
  let epoch = 0;
  let bindingCalls = 0;
  let scopeId = "alpha";
  let actions = ["startup", "wiki"];
  let summary = scenario === "empty" ? "" : "The original project summary.";
  const kernel = {
    actorId: "actor_coding_1", abortSignal: new AbortController().signal,
    actors: { async capabilities() { return [testGrant, grant]; } },
    contracts: { list: () => ({ memory: slot }), async invoke(_slot: string, action: string, args: JsonValue) {
      if (action === "bindings") {
        if (++bindingCalls === 2) {
          if (scenario === "revoked_before_dispatch") epoch = 1;
          if (scenario === "scope_changed_before_dispatch") scopeId = "beta";
          if (scenario === "actions_changed_before_dispatch") actions = ["wiki"];
        }
        return { call_id: "bindings", effect_status: "confirmed", output: {
          bindings: scenario === "no_binding" ? [] : scenario === "many_bindings" ? Array.from({ length: 30 }, (_, index) => ({
            binding_id: `project${index}`, scope: { kind: "project", id: `scope${index}${"x".repeat(100)}` },
            actions: ["startup", "wiki"], revocation_epoch: epoch,
          })) : [{ binding_id: "project", scope: { kind: "project", id: scopeId }, actions,
            ...(scenario === "no_generation" ? {} : { revocation_epoch: epoch }) }] } };
      }
      if (action === "startup") { startupCalls++; if (scenario === "unavailable" && startupCalls === 1) throw new Error("provider unavailable");
        return { call_id: "startup", effect_status: "confirmed", output: {
        version: "1", revocation_epoch: epoch, summary: scenario === "many_bindings"
          ? "x".repeat((args as { max_bytes: number }).max_bytes) : summary } }; }
      throw new Error("unexpected memory action");
    } },
    async bootstrap() { return emptyBoot(); }, async listResources() { return []; }, async pollSteer() { return []; },
    async receive() { return messages.shift() ?? null; },
    async invoke(_resource: string, _action: string, args: JsonValue) {
      const request = args as unknown as ModelCompleteRequest;
      systems.push(JSON.stringify(request.system));
      expect(request.tools?.filter(tool => tool.name.startsWith("memory_")).map(tool => tool.name)).toEqual(scenario === "no_binding" ? [] : ["memory_wiki"]);
      summary = "A later approved summary.";
      if (scenario === "revoked") epoch = 1;
      if (scenario === "provider_changed") {
        slot.resource = "/ext/scoped/replacement";
        grant.resource_pattern = slot.resource;
      }
      return { call_id: `model-${systems.length}`, effect_status: "confirmed", trap_id: null, output: {
        content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { inputTokens: 64, outputTokens: 10 }, model: "test" } };
    },
    async commit() { return { cp_seq: 1, journal_seq: 1 }; }, async park() { return { parked: true, cp_seq: 2 }; }, async close() {},
  } as unknown as HarnessConnection;
  await runHarnessShell(kernel, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 5 });
  const changedBeforeDispatch = scenario.endsWith("_before_dispatch");
  expect(systems).toHaveLength(changedBeforeDispatch ? 1 : 2);
  if (scenario === "no_binding") {
    expect(systems.every(system => !system.includes("<project_memory>"))).toBe(true);
  } else if (scenario === "empty") {
    expect(systems[0]).toContain("<project_memory>");
    expect(systems[0]).toContain("memory_wiki");
    expect(systems[1]).toEqual(systems[0]);
  } else if (scenario === "no_generation") {
    expect(systems[0]).not.toContain("The original project summary.");
    expect(systems[1]).not.toContain("A later approved summary.");
  } else if (changedBeforeDispatch) {
    expect(systems[0]).not.toContain("The original project summary.");
  } else if (scenario === "unavailable") {
    expect(systems[0]).not.toContain("The original project summary.");
    expect(systems[1]).toContain("A later approved summary.");
  } else if (scenario === "many_bindings") {
    const strings: string[] = [];
    const collect = (value: unknown) => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") Object.values(value).forEach(collect);
    };
    collect(JSON.parse(systems[0]!));
    const memory = strings.find(value => value.includes("<project_memory>"))!;
    const content = memory.slice(memory.indexOf("[project:"), memory.indexOf("</project_memory>")).trimEnd();
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(2048);
    expect(systems[1]).toEqual(systems[0]);
  } else if (scenario === "revoked" || scenario === "provider_changed") {
    expect(systems[0]).toContain("The original project summary.");
    expect(systems[1]).not.toContain("The original project summary.");
    expect(systems[1]).not.toContain("A later approved summary.");
  } else {
    expect(systems[0]).toContain("The original project summary.");
    expect(systems[1]).toContain("The original project summary.");
    expect(systems[1]).not.toContain("A later approved summary.");
  }
  if (scenario === "many_bindings") expect(startupCalls).toBeGreaterThan(1);
  else expect(startupCalls).toBe(scenario === "unavailable" ? 2 : ["no_generation", "no_binding"].includes(scenario) ? 0 : 1);
});

describe("Harness-side 3-tier permissions and remembered rules", () => {
  it("handles mode switching, ask/auto/full-pass bash evaluation, allow_once, allow_session, and deny", async () => {
    const commits: Array<{ controlState?: Record<string, unknown>; appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
    const processCalls: string[] = [];
    let turn = 0;

    const messages: ChannelMessage[] = [
      // Non-client mode change must be ignored
      { seq: 1, priority: "normal", sender: { kind: "actor", id: "peer" }, payload: { kind: "coding_set_permission_mode", mode: "full-pass" } } as unknown as ChannelMessage,
      // Client sets ask mode
      { seq: 2, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "coding_set_permission_mode", mode: "ask" } } as unknown as ChannelMessage,
      // Turn 1: read-only command auto-allows in ask mode, workspace_dev command suspends with coding.permission_approval
      { seq: 3, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "user_msg", content: [{ type: "text", text: "run tests" }] } } as unknown as ChannelMessage,
      // Allow once for first cargo test
      { seq: 4, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "interaction_response", id: "perm_tc_2", value: { decision: "allow_once" } } } as unknown as ChannelMessage,
      // Turn 2: cargo test again asks (allow_once did not persist), user chooses allow_session
      { seq: 5, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "user_msg", content: [{ type: "text", text: "run tests again" }] } } as unknown as ChannelMessage,
      { seq: 6, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "interaction_response", id: "perm_tc_3", value: { decision: "allow_session" } } } as unknown as ChannelMessage,
      // Turn 3: cargo test third time runs without asking; rm -rf asks and is denied
      { seq: 7, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "user_msg", content: [{ type: "text", text: "run again and clean" }] } } as unknown as ChannelMessage,
      { seq: 8, priority: "normal", sender: { kind: "client", id: "ui" }, payload: { kind: "interaction_response", id: "perm_tc_5", value: { decision: "deny" } } } as unknown as ChannelMessage,
    ];

    const kernel = {
      actorId: "actor_perm",
      abortSignal: new AbortController().signal,
      actors: {
        async capabilities() {
          return [{
            grant_id: "g_proc",
            actor_id: "actor_perm",
            resource_pattern: "/process",
            actions: ["run"],
            policy: "allow" as const,
            constraints: {
              path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
              allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
            },
            expires_at_ms: null,
            revoked_at_ms: null,
            created_at_ms: 0,
          }];
        },
      },
      async listResources() { return []; },
      async bootstrap() { return emptyBoot(); },
      async pollSteer() { return []; },
      async receive() { return messages.shift() ?? null; },
      async invoke(resource: string, _action: string, args: Record<string, unknown>) {
        if (resource === "/fs") throw new Error("missing");
        if (resource === "/process") {
          const cmd = Array.isArray(args.args) ? String(args.args[1] ?? "") : "";
          processCalls.push(cmd);
          return { call_id: `proc_${processCalls.length}`, effect_status: "confirmed", output: { exit_code: 0, stdout: "ok", stderr: "", timed_out: false, sandboxed: true, duration_ms: 1 } };
        }
        turn++;
        if (turn === 1) {
          return {
            call_id: "m1", effect_status: "confirmed",
            output: {
              content: [
                { type: "tool_use", id: "tc_1", name: "bash", input: { command: "git status" } },
                { type: "tool_use", id: "tc_2", name: "bash", input: { command: "cargo test --lib" } },
              ],
              stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 10 }, model: "test",
            },
          };
        }
        if (turn === 2 || turn === 4) {
          return {
            call_id: `m${turn}`, effect_status: "confirmed",
            output: { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 }, model: "test" },
          };
        }
        if (turn === 3) {
          return {
            call_id: "m3", effect_status: "confirmed",
            output: { content: [{ type: "tool_use", id: "tc_3", name: "bash", input: { command: "cargo test --doc" } }], stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 10 }, model: "test" },
          };
        }
        if (turn === 5) {
          return {
            call_id: "m5", effect_status: "confirmed",
            output: {
              content: [
                { type: "tool_use", id: "tc_4", name: "bash", input: { command: "cargo test --all" } },
                { type: "tool_use", id: "tc_5", name: "bash", input: { command: "rm -rf dist" } },
              ],
              stopReason: "tool_use", usage: { inputTokens: 10, outputTokens: 10 }, model: "test",
            },
          };
        }
        return {
          call_id: `m${turn}`, effect_status: "confirmed",
          output: { content: [{ type: "text", text: "finished" }], stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 }, model: "test" },
        };
      },
      async commit(input: typeof commits[number]) {
        commits.push(input);
        return { cp_seq: commits.length, journal_seq: commits.length };
      },
      async park(input: typeof commits[number]) {
        commits.push(input);
        const next = messages.shift();
        if (next) return { parked: false, cp_seq: commits.length, next_messages: [next] };
        return { parked: true, cp_seq: commits.length };
      },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(kernel, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 5 });

    expect(processCalls).toEqual(["git status", "cargo test --lib", "cargo test --doc", "cargo test --all"]);
    const entries = commits.flatMap((c) => c.appendEntries ?? []);
    const approvals = entries.filter((e) => e.kind === "interaction.requested").map((e) => e.data as Record<string, unknown>);
    expect(approvals.map((a) => a.toolCallId)).toEqual(["tc_2", "tc_3", "tc_5"]);
    expect(approvals[0]?.uiKind).toBe("coding.permission_approval");
    const deniedResult = entries.find((e) => e.kind === "conversation.tool_result" && (e.data as Record<string, unknown>).toolCallId === "tc_5");
    expect(deniedResult?.data).toMatchObject({ ok: false, error: "Permission denied by user" });
    const permStates = entries.filter((e) => e.kind === "coding.permission_state").map((e) => (e.data as { state: { mode: string; sessionRules: unknown[] } }).state);
    expect(permStates[0]?.mode).toBe("ask");
    expect(permStates.at(-1)?.sessionRules).toHaveLength(1);
  });

  it("fails fast instead of suspending when a delegated subagent encounters an ask decision", async () => {
    const commits: Array<{ appendEntries?: Array<{ kind: string; data: unknown }> }> = [];
    let turn = 0;
    const messages: ChannelMessage[] = [{
      seq: 1,
      priority: "normal",
      idempotency_key: "init:1",
      causation_ref: "parent:1",
      sender: { kind: "actor", id: "parent" },
      payload: {
        kind: "user_msg",
        content: [{ type: "text", text: "clean dist" }],
        delegation: {
          task_id: "t1",
          mode: "one_shot",
          permissions: { mode: "auto", sessionRules: [], persistedRules: [] },
        },
      },
    } as unknown as ChannelMessage];

    const kernel = {
      actorId: "actor_child",
      abortSignal: new AbortController().signal,
      actors: {
        async capabilities() {
          return [{
            grant_id: "g_proc",
            actor_id: "actor_child",
            resource_pattern: "/process",
            actions: ["run"],
            policy: "allow" as const,
            constraints: {
              path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
              allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
            },
            expires_at_ms: null,
            revoked_at_ms: null,
            created_at_ms: 0,
          }];
        },
        async send() { return { seq: 1 }; },
      },
      async listResources() { return []; },
      async bootstrap() { return emptyBoot(); },
      async pollSteer() { return []; },
      async receive() { return messages.shift() ?? null; },
      async invoke(resource: string) {
        if (resource === "/fs") throw new Error("missing");
        turn++;
        if (turn === 1) {
          return {
            call_id: "m1", effect_status: "confirmed",
            output: { content: [{ type: "tool_use", id: "tc_sub", name: "bash", input: { command: "rm -rf dist" } }], stopReason: "tool_use", usage: { inputTokens: 5, outputTokens: 5 }, model: "test" },
          };
        }
        return {
          call_id: "m2", effect_status: "confirmed",
          output: { content: [{ type: "text", text: "cannot delete" }], stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5 }, model: "test" },
        };
      },
      async commit(input: typeof commits[number]) {
        commits.push(input);
        return { cp_seq: commits.length, journal_seq: commits.length };
      },
      async exit() { return { cp_seq: commits.length + 1 }; },
      async park() { return { parked: true, cp_seq: commits.length + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(kernel, createCodingActor({ runtimeNotices: false }), { idleTimeoutMs: 5 });
    const entries = commits.flatMap((c) => c.appendEntries ?? []);
    expect(entries.some((e) => e.kind === "interaction.requested")).toBe(false);
    const result = entries.find((e) => e.kind === "conversation.tool_result" && (e.data as Record<string, unknown>).toolCallId === "tc_sub");
    expect(result?.data).toMatchObject({ ok: false, error: expect.stringContaining("requires user approval in the main session") });
  });
});
