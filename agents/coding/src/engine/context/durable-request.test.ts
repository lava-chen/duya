import { describe, expect, it, vi } from "vitest";
import type { BootstrapReply, ChannelMessage, StateEntryRecord } from "@duya-ai/protocol";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { ModelCompleteRequest, ModelCompleteResponse } from "@duya/ai/schema";
import type { ToolDefinition } from "../shared.js";
import { createCodingActor } from "../loop/actor.js";
import { runHarnessShell } from "../runtime/shell.js";
import { SKILL_CATALOG_WINDOW } from "./skill-catalog-window.js";
import { CONTEXT_CONTENT, CONTEXT_VERSION, MODEL_REQUEST, hashText, normalizeJsonValue, persistModelRequest, rebuildModelRequest, type DurableModelRequest } from "./durable-request.js";

type Checkpoint = NonNullable<BootstrapReply["checkpoint"]>;
const actorId = "actor-durable";

function fixture() {
  let checkpoint: Checkpoint | null = null;
  let entries: StateEntryRecord[] = [];
  const provider = vi.fn((request: ModelCompleteRequest): ModelCompleteResponse => ({
    content: [{ type: "text", text: `reply ${request.messages.length}` }],
    stopReason: "end_turn",
    usage: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 10 }, model: "model-fixture",
  }));
  const ledger = new Map<string, { request: unknown; output: ReturnType<typeof provider> }>();
  const calls: Array<{ key: string; request: ModelCompleteRequest }> = [];
  const recoverEffect = vi.fn();
  let effectiveGrant = { grant_id: "original", resource_pattern: "*", actions: ["*"], policy: "allow" };
  let seq = 0;
  let project = "Initial project rules";
  let skills = [{ name: "typescript", description: "Initial skill", location: "/workspace/skill/SKILL.md" }];
  const run = async (options: {
    input?: string; surface?: "cli" | "web"; crash?: "before_provider" | "after_provider"; promptRevision?: string;
    fork?: string; unknown?: boolean; attachment?: boolean; tools?: ToolDefinition[]; maxSteps?: number; crashAtCall?: number;
  } = {}) => {
    const currentActor = options.fork ?? actorId;
    let crashed = false;
    let msg = options.input ? {
      seq: ++seq, sender: { kind: "client", id: "test" }, priority: "normal",
      payload: { kind: "user_msg", content: [{ type: "text", text: options.input },
        ...(options.attachment ? [{ type: "blob_ref", uri: "duya-attachment:test", mimeType: "text/plain", bytes: 12 }] : []),
      ] },
    } as ChannelMessage : null;
    const kernel = {
      actorId: currentActor,
      abortSignal: new AbortController().signal,
      actors: { async capabilities() { return [effectiveGrant]; } },
      async listResources() { return []; },
      async bootstrap() {
        return { checkpoint, entries, mounts: [{ virtual_path: "/workspace", mode: "read_only" }],
          unresolved_effects: options.unknown ? [{
            idempotency_key: calls.at(-1)?.key, status: "UNKNOWN", resource: "/models/default", action: "complete",
          }] : [] };
      },
      resolveEffect: recoverEffect,
      async pollSteer() { return []; },
      async receive() { const next = msg; msg = null; return next; },
      async invoke(_resource: string, _action: string, request: ModelCompleteRequest, params: { idempotencyKey: string; sideEffect: boolean; onStart?: (callId: string) => void }) {
        expect(params.sideEffect).toBe(true);
        const key = currentActor + params.idempotencyKey;
        calls.push({ key: params.idempotencyKey, request });
        params.onStart?.("call-" + key);
        expect(entries.at(-1)?.kind === MODEL_REQUEST || ledger.has(key) || options.unknown).toBe(true);
        if (options.crash === "before_provider" && (options.crashAtCall === undefined || calls.length === options.crashAtCall)) { crashed = true; throw new Error("lease lost"); }
        if (options.unknown) throw Object.assign(new Error("provider outcome unknown"), { code: "EFFECT_UNKNOWN" });
        let settled = ledger.get(key);
        if (settled) expect(request).toEqual(settled.request);
        else {
          settled = { request, output: provider(request) };
          ledger.set(key, settled);
        }
        if (options.crash === "after_provider" && (options.crashAtCall === undefined || calls.length === options.crashAtCall)) { crashed = true; throw new Error("lease lost"); }
        return { call_id: "call-" + key, output: settled.output };
      },
      async commit(patch: Parameters<HarnessConnection["commit"]>[0]) {
        if (crashed) throw new Error("lease lost");
        for (const draft of patch.appendEntries ?? []) {
          entries.push({ ...draft, actor_id: currentActor, created_at_ms: 0, entry_seq: entries.length + 1 });
        }
        const next = (checkpoint?.cp_seq ?? 0) + 1;
        checkpoint = { actor_id: currentActor, cp_seq: next, parent_cp_seq: checkpoint?.cp_seq ?? null,
          head_entry_id: patch.headEntryId === undefined ? checkpoint?.head_entry_id ?? null : patch.headEntryId,
          base_entry_id: null, control_state: patch.controlState ?? checkpoint!.control_state, created_at_ms: 0 };
        return { cp_seq: next, journal_seq: next };
      },
      async park() { return { parked: true, cp_seq: (checkpoint?.cp_seq ?? 0) + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;
    return runHarnessShell(kernel, createCodingActor({
      prompt: { environment: { surface: options.surface ?? "cli" } },
      promptRevision: options.promptRevision,
      loadProjectRules: async () => ({ text: project, paths: project ? ["/workspace/AGENTS.md"] : [] }),
      loadPromptSkills: async () => skills,
      runtimeNotices: false,
      tools: options.tools ?? [],
      maxSteps: options.maxSteps,
    }));
  };
  return {
    run, calls, provider, recoverEffect,
    changeResources() {
      project = "Revised project rules";
      skills = [{ ...skills[0]!, description: "Revised skill" }];
    },
    changeSkill() { skills = [{ ...skills[0]!, description: "Revised skill" }]; },
    removeSkill() { skills = []; },
    restoreInitialSkill() { skills = [{ name: "typescript", description: "Initial skill", location: "/workspace/skill/SKILL.md" }]; },
    changeGrant() { effectiveGrant = { ...effectiveGrant, grant_id: "changed" }; },
    entries: () => entries,
    requests: () => entries.filter(entry => entry.kind === MODEL_REQUEST).map(entry => entry.data as unknown as DurableModelRequest),
    save: () => ({ checkpoint, entries: [...entries] }),
    restore(snapshot: { checkpoint: Checkpoint | null; entries: StateEntryRecord[] }) {
      checkpoint = snapshot.checkpoint;
      entries = [...snapshot.entries];
    },
  };
}

describe("Coding output-length recovery", () => {
  const output = (stopReason: ModelCompleteResponse["stopReason"], ...content: ModelCompleteResponse["content"]) =>
    ({ stopReason, content, model: "fixture", usage: { inputTokens: 20, outputTokens: 4 } });
  const call = (id: string) => ({type:"tool_use",name:"fixture_write",id,input:{}} as const);

  it("discards all truncated blocks, preserves completed writes, and resumes with a fresh request", async () => {
    const f = fixture();
    const execute = vi.fn(async () => ({ kind: "done" as const, ok: true, output: "confirmed write" }));
    const tools: ToolDefinition[] = [{ execute, readOnly:false,
      definition: { name:"fixture_write", description:"Test only", inputSchema:{type:"object"} } }];
    f.provider.mockReturnValueOnce(output("tool_use",call("confirmed")))
      .mockReturnValueOnce(output("max_tokens", {type:"text",text:"partial prose"},call("discarded")))
      .mockReturnValueOnce(output("end_turn", {type:"text",text:"completed"}));
    await f.run({input:"Write", tools});
    expect(execute).toHaveBeenCalledOnce();
    expect(new Set(f.calls.map(c=>c.key)).size).toBe(3);
    expect(f.calls[2]!.request.system).toEqual(f.calls[1]!.request.system);
    expect(f.calls[2]!.request.messages.slice(0,-1)).toEqual(f.calls[1]!.request.messages);
    expect(JSON.stringify(f.calls[2]!.request.messages)).toContain("confirmed write");
    expect(JSON.stringify(f.calls[2]!.request.messages)).toContain("Runtime recovery");
    const turns = f.entries().filter(e => e.kind === "conversation.assistant_turn");
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns)).not.toMatch(/partial prose|discarded/);
    expect(f.entries().some(e => e.kind === "coding.model_response" &&
      JSON.stringify(e.data).includes("MODEL_OUTPUT_TRUNCATED"))).toBe(true);
  });

  it("keeps completed tools and lets the next user message continue after a model timeout", async () => {
    const f = fixture();
    const execute = vi.fn(async () => ({ kind: "done" as const, ok: true, output: "confirmed write" }));
    const tools: ToolDefinition[] = [{ execute, readOnly: false,
      definition: { name: "fixture_write", description: "Test only", inputSchema: { type: "object" } } }];
    f.provider.mockReturnValueOnce(output("tool_use", call("confirmed")))
      .mockImplementationOnce(() => { throw Object.assign(new Error("provider invoke timed out"), { code: "DRIVER_TIMEOUT", retryable: true }); })
      .mockReturnValueOnce(output("end_turn", { type: "text", text: "continued" }));
    await f.run({input:"Write", tools});
    expect(f.calls).toHaveLength(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(f.entries().findLast(e => e.kind === "coding.model_response")?.data).toMatchObject({
      status: "failed", code: "DRIVER_TIMEOUT", sourceCallId: "call-" + actorId + f.calls[1]!.key,
    });
    expect(f.entries().at(-1)?.data).toMatchObject({detail:{code:"DRIVER_TIMEOUT",stage:"model"}});
    await f.run({input:"Continue from the saved write", tools});
    expect(f.calls).toHaveLength(3);
    expect(f.calls[2]!.key).not.toBe(f.calls[1]!.key);
    expect(JSON.stringify(f.calls[2]!.request.messages)).toContain("confirmed write");
    expect(execute).toHaveBeenCalledOnce();
    expect(f.save().checkpoint?.control_state).toMatchObject({turnStatus:"completed"});
  });

  it.each([1, 5])("reports terminal length failure under step budget %s", async maxSteps => {
    const f = fixture();
    f.provider.mockReturnValue(output("max_tokens", {type:"text",text:"never committed"},call("discarded")));
    await f.run({input:"Write",maxSteps});
    expect(f.calls).toHaveLength(maxSteps === 1 ? 1 : 2);
    expect(f.entries().filter(e => e.kind === "conversation.assistant_turn")).toEqual([]);
    expect(f.entries().at(-1)?.data).toMatchObject({reason:"error",detail:{code:"MODEL_OUTPUT_TRUNCATED"}});
    expect(f.save().checkpoint?.control_state).toMatchObject({activeTurnId:null, pendingToolCalls:[],pendingModelRequest:null});
  });

  it("resumes a durable recovery request after a lease loss and never retries it twice", async () => {
    const f = fixture();
    f.provider.mockReturnValue(output("max_tokens", call("discarded")));
    await expect(f.run({input:"Write",crash:"after_provider",crashAtCall:2})).rejects.toThrow("lease lost");
    await f.run();
    expect(f.calls).toHaveLength(3);
    expect(f.calls[2]).toEqual(f.calls[1]);
    expect(f.provider).toHaveBeenCalledTimes(2);
    expect(f.entries().at(-1)?.data).toMatchObject({reason:"error",detail:{code:"MODEL_OUTPUT_TRUNCATED"}});
  });
});

describe("durable Coding model context", () => {
  it("keeps the base across leases and upgrades, records live changes, and allows explicit revision", async () => {
    const f = fixture();
    await f.run({ input: "first" });
    f.changeResources();
    await f.run({ input: "second", surface: "web" });
    const [first, second] = f.calls.map(call => call.request.system);
    expect(first?.[0]).toEqual(second?.[0]);
    expect(first?.[1]).toMatchObject({ text: expect.stringContaining("Initial skill") });
    expect(second?.[1]).toEqual(first?.[1]);
    expect(JSON.stringify(f.calls[1]?.request.messages)).toContain("Revised skill");
    expect(second?.[1]).toMatchObject({ text: expect.stringContaining("CLI") });
    expect(second?.[2]).toMatchObject({ text: "Revised project rules" });
    expect(f.entries().filter(entry => entry.kind === CONTEXT_VERSION).at(-1)?.data).toMatchObject({
      changes: [{ source: "projectRules", operation: "replace", content: expect.any(String) }],
    });
    await f.run({ input: "third", surface: "web", promptRevision: "web-v2" });
    expect(f.calls.at(-1)?.request.system?.[1]).toMatchObject({ text: expect.stringContaining("web app") });
    expect(f.calls.at(-1)?.request.system?.[1]).toMatchObject({ text: expect.stringContaining("Revised skill") });
    expect(f.entries().filter(entry => entry.kind === SKILL_CATALOG_WINDOW)).toHaveLength(2);
  });

  it("preserves exact early request arrays across a lease restart, description changes, and disable", async () => {
    const f = fixture();
    await f.run({ input: "first request" });
    expect(f.entries().findIndex(e => e.kind === SKILL_CATALOG_WINDOW)).toBeLessThan(
      f.entries().findIndex(e => e.kind === MODEL_REQUEST),
    );
    const first = f.calls[0]!.request;
    f.changeSkill();
    await f.run({ input: "change description" });
    const second = f.calls[1]!.request;
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
    expect(second.tools).toEqual(first.tools);
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(JSON.stringify(second.messages)).toContain("Revised skill");

    f.removeSkill();
    await f.run({ input: "disable skill" });
    const third = f.calls[2]!.request;
    expect(JSON.stringify(third.system)).toBe(JSON.stringify(first.system));
    // The cache marker itself is intentionally moved to the latest user message.
    expect(third.messages.slice(0, second.messages.length).map(message => message.content))
      .toEqual(second.messages.map(message => message.content));
    expect(JSON.stringify(third.messages.at(-1))).toContain("Unavailable Skills must not be loaded");
    expect(JSON.stringify(third.messages.at(-1))).toContain("typescript");
    expect(f.entries().filter(e => e.kind === SKILL_CATALOG_WINDOW)).toHaveLength(1);

    f.changeGrant();
    await f.run({ input: "revoke underlying access" });
    expect(JSON.stringify(f.calls.at(-1)!.request)).not.toContain("Initial skill");
    expect(JSON.stringify(f.calls.at(-1)!.request)).not.toContain("Revised skill");
    expect(f.entries().filter(e => e.kind === SKILL_CATALOG_WINDOW)).toHaveLength(2);
  });

  it("does not leak skill changes from an abandoned branch on rewind", async () => {
    const f = fixture();
    await f.run({ input: "root" });
    const branch = f.save();
    f.changeSkill();
    await f.run({ input: "changes on abandoned branch" });
    expect(JSON.stringify(f.calls.at(-1)!.request)).toContain("Revised skill");
    f.restore(branch);
    f.restoreInitialSkill();
    await f.run({ input: "alternate branch" });
    expect(JSON.stringify(f.calls.at(-1)!.request)).not.toContain("Revised skill");
    expect(JSON.stringify(f.calls.at(-1)!.request)).not.toContain("changes on abandoned branch");
    expect(f.entries().filter(e => e.kind === SKILL_CATALOG_WINDOW)).toHaveLength(1);
  });

  it.each(["before_provider", "after_provider"] as const)("recovers the exact request after lease loss %s", async crash => {
    const f = fixture();
    await expect(f.run({ input: "continue", crash })).rejects.toThrow("lease lost");
    f.changeResources();
    await f.run({ surface: "web" });
    expect(f.calls[1]).toEqual(f.calls[0]);
    expect(f.provider).toHaveBeenCalledOnce();
    expect(f.requests()).toHaveLength(1);
    const request = f.requests()[0]!;
    expect(rebuildModelRequest(f.entries(), request)).toEqual(f.calls[0]!.request);
    expect(() => rebuildModelRequest(f.entries(), { ...request, hash: "broken" })).toThrow("hash mismatch");
    expect(f.entries().find(entry => entry.kind === "conversation.assistant_turn")?.data).toMatchObject({
      modelRequestId: request.requestId, usage: { inputTokens: 20, cacheReadTokens: 10 },
    });
  });

  it("leaves an uncertain billable effect for reconciliation and rejects replay after grant changes", async () => {
    const uncertain = fixture();
    await expect(uncertain.run({ input: "billable request", crash: "after_provider" })).rejects.toThrow("lease lost");
    await uncertain.run({ unknown: true });
    expect(uncertain.recoverEffect).not.toHaveBeenCalled();
    expect(uncertain.provider).toHaveBeenCalledOnce();
    expect(uncertain.entries().at(-2)?.data).toMatchObject({ code: "EFFECT_UNKNOWN" });

    const revoked = fixture();
    await expect(revoked.run({ input: "revoked context", crash: "before_provider" })).rejects.toThrow("lease lost");
    revoked.changeGrant();
    await revoked.run();
    expect(revoked.calls).toHaveLength(1);
    expect(revoked.provider).not.toHaveBeenCalled();

    const removed = fixture();
    await expect(removed.run({ input: "skill context", crash: "before_provider" })).rejects.toThrow("lease lost");
    removed.removeSkill();
    await removed.run();
    expect(removed.calls).toHaveLength(1);
    expect(removed.provider).not.toHaveBeenCalled();
  });

  it("inherits durable context on a fork, uses a new effect key and restores checkpoint ancestry", async () => {
    const f = fixture();
    await f.run({ input: "parent turn" });
    const snapshot = f.save();
    const [parent] = f.requests();
    await f.run({ input: "fork turn", fork: "fork", surface: "web" });
    const child = f.requests().at(-1)!;
    expect(child).toMatchObject({ contextVersion: parent!.contextVersion, actorId: "fork" });
    expect(child.idempotencyKey).not.toBe(parent!.idempotencyKey);
    f.restore(snapshot);
    await f.run({ input: "rewound branch" });
    expect(f.requests()).toHaveLength(2);
    expect(JSON.stringify(f.calls.at(-1)?.request)).not.toContain("fork turn");
    expect(rebuildModelRequest(f.entries(), parent!)).toEqual(f.calls[0]!.request);
  });

  it("preserves an attachment reference in history without reusing the parent actor's attachment on a fork", async () => {
    const f = fixture();
    await f.run({ input: "parent attachment", attachment: true });
    const parent = f.requests()[0]!;
    expect(parent.estimates.breakdown?.attachments).toBeGreaterThan(0);
    await f.run({ input: "child input", fork: "child" });
    const replay = rebuildModelRequest(f.entries(), parent);
    expect(JSON.stringify(replay)).toContain("duya-attachment:test");
    expect(JSON.stringify(f.calls.at(-1)?.request)).toContain("Attachment is scoped to the source actor");
    expect(JSON.stringify(f.calls.at(-1)?.request)).not.toContain("duya-attachment:test");
  });

  it("stores unchanged system parts only once and preserves cache markers", async () => {
    const f = fixture();
    for (let i = 0; i < 35; i++) await f.run({ input: `turn ${i}` });
    const requests = f.requests();
    expect(requests).toHaveLength(35);
    for (const item of requests) expect(item.parts.system).toEqual(requests[0]!.parts.system);
    const [global] = requests[0]!.parts.system as string[];
    expect(f.entries().filter(entry => entry.kind === CONTEXT_CONTENT &&
      (entry.data as { hash?: string })?.hash === global)).toHaveLength(1);
    expect(f.calls.at(-1)?.request.system?.[0]).toMatchObject({ cacheHint: "prefix_boundary" });
  });
});

describe("durable request normalization and hash parity", () => {
  function referenceOrdered(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(referenceOrdered);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, referenceOrdered((value as Record<string, unknown>)[key])]));
    }
    return value;
  }

  it("matches ordered(JSON.parse(JSON.stringify(x))) bit-for-bit on edge cases", () => {
    const shared = { z: 1, a: 2 };
    const sparse = new Array(3);
    sparse[1] = "mid";
    const sample = {
      zKey: "last",
      aKey: "first",
      undef: undefined,
      fn: () => "ignored",
      sym: Symbol("ignored"),
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      negZero: -0,
      boxedNum: new Number(-0),
      boxedNaN: new Number(Number.NaN),
      boxedStr: new String("hello"),
      boxedBool: new Boolean(false),
      date: new Date("2026-01-02T03:04:05.678Z"),
      customToJson: {
        toJSON(key: string) {
          return { key, b: 1, a: undefined, c: -0, inner: { toJSON: () => "not-unwrapped-twice" } };
        },
      },
      arr: [1, undefined, () => {}, Symbol("x"), Number.NaN, Number.POSITIVE_INFINITY, -0, { d: 4, b: 2 }],
      sparse,
      sharedA: shared,
      sharedB: shared,
      ["__proto__"]: { b: 2, a: 1 },
    };
    const expected = referenceOrdered(JSON.parse(JSON.stringify(sample)));
    const actual = normalizeJsonValue(sample);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(Object.keys(actual as Record<string, unknown>)).toEqual(Object.keys(expected as Record<string, unknown>));
    expect(Object.hasOwn(actual as Record<string, unknown>, "__proto__")).toBe(true);
    expect(Object.is((actual as Record<string, unknown>).negZero, 0)).toBe(true);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => normalizeJsonValue(cyclic)).toThrow(TypeError);
  });

  it("produces bit-for-bit identical request hashes without double-stringifying parts", async () => {
    const entries: StateEntryRecord[] = [];
    const rt = {
      actorId: "actor-hash-parity",
      headEntryId: null as string | null,
      entries,
      state: {
        protocol: "duya.coding/v1",
        activeTurnId: "turn-1",
        modelContextVersion: null,
        pendingModelRequest: null,
        compactionAnchorId: null,
        observationMaskBeforeEntryId: null,
      },
      async commit(patch: { appendEntries?: Array<{ entryId?: string; kind: string; data: unknown }> }) {
        for (const draft of patch.appendEntries ?? []) {
          const entry = {
            entry_id: draft.entryId ?? `e_${entries.length + 1}`,
            actor_id: "actor-hash-parity",
            parent_id: rt.headEntryId,
            entry_seq: entries.length + 1,
            created_at_ms: 0,
            kind: draft.kind,
            data: draft.data,
          } as StateEntryRecord;
          entries.push(entry);
          rt.headEntryId = entry.entry_id;
        }
      },
    } as unknown as Parameters<typeof persistModelRequest>[0];

    const messages: ModelCompleteRequest["messages"] = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `msg ${i}`, extra: undefined } as unknown as ModelCompleteRequest["messages"][number]["content"][number]],
    }));

    const cases: ModelCompleteRequest[] = [
      { messages: [{ role: "user", content: [{ type: "text", text: "minimal" }] }] },
      {
        temperature: 0.2,
        maxTokens: 128,
        system: "plain system prompt",
        messages,
      },
      {
        maxTokens: 256,
        system: [{ text: "part A", cacheHint: "prefix_boundary" }, { text: "part B" }],
        messages,
        tools: [
          { name: "read", description: "Read file", inputSchema: { type: "object", properties: { z: { type: "string" }, a: { type: "number" } } } },
          { name: "write", description: "Write file", inputSchema: { type: "object" } },
        ],
      },
    ];

    for (const input of cases) {
      const { record, request } = await persistModelRequest(rt, input, {
        profile: "default",
        accessFingerprint: "fp",
        stream: true,
        purpose: "turn",
        estimates: { totalTokens: 10 } as unknown as Parameters<typeof persistModelRequest>[2]["estimates"],
      });
      expect(record.hash).toBe(hashText(JSON.stringify(request)));
      expect(rebuildModelRequest(entries, record)).toEqual(request);
    }
  });
});

describe("Coding multi-step workspace source cache", () => {
  const toolReply = (toolName: string, callId: string): ModelCompleteResponse => ({
    stopReason: "tool_use",
    content: [{ type: "tool_use", id: callId, name: toolName, input: {} }],
    model: "fixture",
    usage: { inputTokens: 10, outputTokens: 5 },
  });

  async function runWithLoadCounters(tools: ToolDefinition[], sequence: ModelCompleteResponse[]) {
    let checkpoint: Checkpoint | null = null;
    const entries: StateEntryRecord[] = [];
    let msg: ChannelMessage | null = {
      seq: 1,
      sender: { kind: "client", id: "test" },
      priority: "normal",
      payload: { kind: "user_msg", content: [{ type: "text", text: "go" }] },
    } as ChannelMessage;
    const loadPromptSkills = vi.fn(async () => [{ name: "s", description: "d", location: "/workspace/s/SKILL.md" }]);
    const loadProjectRules = vi.fn(async () => ({ text: "rules", paths: ["/workspace/AGENTS.md"] }));
    let step = 0;
    const kernel = {
      actorId: "actor-cache",
      abortSignal: new AbortController().signal,
      actors: { async capabilities() { return [{ grant_id: "g", resource_pattern: "*", actions: ["*"], policy: "allow" }]; } },
      async listResources() { return []; },
      async bootstrap() {
        return { checkpoint, entries, mounts: [{ virtual_path: "/workspace", mode: "read_write" }], unresolved_effects: [] };
      },
      async pollSteer() { return []; },
      async receive() { const next = msg; msg = null; return next; },
      async invoke() {
        const output = sequence[step++]!;
        return { call_id: `call-${step}`, output };
      },
      async commit(patch: Parameters<HarnessConnection["commit"]>[0]) {
        for (const draft of patch.appendEntries ?? []) {
          entries.push({ ...draft, actor_id: "actor-cache", created_at_ms: 0, entry_seq: entries.length + 1 });
        }
        const next = (checkpoint?.cp_seq ?? 0) + 1;
        checkpoint = {
          actor_id: "actor-cache", cp_seq: next, parent_cp_seq: checkpoint?.cp_seq ?? null,
          head_entry_id: patch.headEntryId === undefined ? checkpoint?.head_entry_id ?? null : patch.headEntryId,
          base_entry_id: null, control_state: patch.controlState ?? checkpoint!.control_state, created_at_ms: 0,
        };
        return { cp_seq: next, journal_seq: next };
      },
      async park() { return { parked: true, cp_seq: (checkpoint?.cp_seq ?? 0) + 1 }; },
      async close() {},
    } as unknown as HarnessConnection;

    await runHarnessShell(kernel, createCodingActor({
      prompt: { environment: { surface: "cli" } },
      loadProjectRules,
      loadPromptSkills,
      runtimeNotices: false,
      tools,
    }));
    return { loadPromptSkills, loadProjectRules };
  }

  it("loads skills and rules once across read-only tool steps", async () => {
    const readTool: ToolDefinition = {
      readOnly: true,
      execute: async () => ({ kind: "done", ok: true, output: "ok" }),
      definition: { name: "fixture_read", description: "Read", inputSchema: { type: "object" } },
    };
    const { loadPromptSkills, loadProjectRules } = await runWithLoadCounters(
      [readTool],
      [
        toolReply("fixture_read", "r1"),
        toolReply("fixture_read", "r2"),
        toolReply("fixture_read", "r3"),
        { stopReason: "end_turn", content: [{ type: "text", text: "done" }], model: "fixture", usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    );
    expect(loadPromptSkills).toHaveBeenCalledTimes(1);
    expect(loadProjectRules).toHaveBeenCalledTimes(1);
  });

  it("reloads skills and rules on the step after a non-readOnly or unknown-readOnly tool runs", async () => {
    const readTool: ToolDefinition = {
      readOnly: true,
      execute: async () => ({ kind: "done", ok: true, output: "ok" }),
      definition: { name: "fixture_read", description: "Read", inputSchema: { type: "object" } },
    };
    const writeTool: ToolDefinition = {
      readOnly: false,
      execute: async () => ({ kind: "done", ok: true, output: "wrote" }),
      definition: { name: "fixture_write", description: "Write", inputSchema: { type: "object" } },
    };
    const unknownTool: ToolDefinition = {
      execute: async () => ({ kind: "done", ok: true, output: "ran" }),
      definition: { name: "fixture_unknown", description: "Unknown", inputSchema: { type: "object" } },
    };
    const { loadPromptSkills, loadProjectRules } = await runWithLoadCounters(
      [readTool, writeTool, unknownTool],
      [
        toolReply("fixture_read", "r1"),
        toolReply("fixture_write", "w1"),
        toolReply("fixture_read", "r2"),
        toolReply("fixture_unknown", "u1"),
        { stopReason: "end_turn", content: [{ type: "text", text: "done" }], model: "fixture", usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    );
    // Step 1 (initial load) + Step 3 (after writeTool) + Step 5 (after unknownTool).
    expect(loadPromptSkills).toHaveBeenCalledTimes(3);
    expect(loadProjectRules).toHaveBeenCalledTimes(3);
  });
});
