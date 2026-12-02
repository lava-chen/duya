import { describe, expect, it } from "vitest";
import type { HarnessConnection } from "@duya/harness-sdk";
import type { BootstrapReply, ChannelMessage, StateEntryRecord } from "@duya/protocol";
import type {
  EphemeralEvent,
  ExecutionStrategy,
  RuntimeHandle,
  ToolDefinition,
} from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";
import { runHarnessShell, toSyscallSpawnRequest } from "../runtime/shell.js";
import { walkEntryChain } from "./entries.js";
import { invokeModel } from "./model.js";
import {
  executeToolBatch,
  parseToolIdempotencyKey,
  toolIdempotencyKey,
  type PreResolvedToolEffect,
} from "./tools.js";
import { sortExtensions, ToolRegistry } from "./tools/registry.js";

function makeEntry(entryId: string, parentId: string | null, seq: number): StateEntryRecord {
  return {
    actor_id: "a1",
    entry_id: entryId,
    entry_seq: seq,
    parent_id: parentId,
    kind: "test.entry",
    data: { seq },
    created_at_ms: 1000 + seq,
  };
}

function makeMsg(seq: number, kind: string, priority: "normal" | "steer" = "normal"): ChannelMessage {
  return {
    actor_id: "a1",
    seq,
    idempotency_key: `k-${seq}`,
    priority,
    sender: { kind: "client", id: "c1" },
    correlation_id: null,
    causation_ref: null,
    payload: { kind },
    stage: "delivered",
    delivered_epoch: 1,
    created_at_ms: 1000 + seq,
    acked_at_ms: null,
  };
}

describe("Minimal runtime & atomic kits primitives", () => {
  it("walks branched causal DAG via walkEntryChain & rt.readEntries with stopAtEntryId", async () => {
    // e1 -> e2 -> e3 (branch A)
    //          \-> e4 (branch B, current head)
    const entries = [
      makeEntry("e1", null, 1),
      makeEntry("e2", "e1", 2),
      makeEntry("e3", "e2", 3),
      makeEntry("e4", "e2", 4),
    ];

    expect(walkEntryChain(entries, "e4").map((e) => e.entry_id)).toEqual(["e1", "e2", "e4"]);
    expect(
      walkEntryChain(entries, "e4", { stopAtEntryId: "e2" }).map((e) => e.entry_id),
    ).toEqual(["e2", "e4"]);
    expect(walkEntryChain(entries, "e3", { limit: 2 }).map((e) => e.entry_id)).toEqual(["e2", "e3"]);
  });

  it("supports selective drainInbox, ephemeral emit (zero commits), structured ParkOutcome, and cancelTraps", async () => {
    const emitted: EphemeralEvent[] = [];
    const cancelledTraps: string[] = [];
    let commitCount = 0;

    const boot: BootstrapReply = {
      checkpoint: {
        actor_id: "a1",
        cp_seq: 1,
        head_entry_id: "e2",
        base_entry_id: null,
        control_state: { protocol: "test/v1", schemaVersion: 1, phase: "idle", pendingTrap: null },
        updated_at_ms: 1000,
      },
      entries: [makeEntry("e1", null, 1), makeEntry("e2", "e1", 2)],
      unacked_count: 0,
      unresolved_effects: [],
      pending_traps: [],
      mounts: [],
      grants: [],
      budget: {
        max_input_tokens: null,
        max_output_tokens: null,
        max_cost_micros_usd: null,
        max_invocations: null,
        max_read_bytes: null,
      },
      usage: { input_tokens: 0, output_tokens: 0, cost_micros_usd: 0, invocations: 0, read_bytes: 0 },
    };

    const steerQueue: ChannelMessage[][] = [
      [makeMsg(10, "alarm_fired", "steer"), makeMsg(11, "steer", "steer")],
      [],
    ];
    let parkCalls = 0;

    const kernel = {
      actorId: "a1",
      epoch: 1,
      connectionId: "c1",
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
        return steerQueue.shift() ?? [];
      },
      async receive() {
        return null;
      },
      async invoke() {
        throw new Error("unused");
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit() {
        commitCount++;
        return { cp_seq: 2, journal_seq: 2 };
      },
      async park() {
        parkCalls++;
        if (parkCalls === 1) {
          throw Object.assign(new Error("conflict"), { code: "CAS_CONFLICT" });
        }
        return { parked: true, cp_seq: 3 };
      },
      async spawn() {
        return { actor_id: "child_1" };
      },
      async send() {
        return { seq: 1 };
      },
      async close() {},
    } as unknown as HarnessConnection;

    let observedSteers: number[] = [];
    let observedRemaining: number[] = [];
    let conflictOutcome: string | null = null;
    let settledOutcome: string | null = null;
    let lazyIds: string[] = [];

    const strategy: ExecutionStrategy<CommonControlState> = {
      initialState: () => ({ protocol: "test/v1", schemaVersion: 1, phase: "idle", pendingTrap: null }),
      async onResume(rt) {
        // Lazy O(window) read
        const window = await rt.readEntries({ stopAtEntryId: "e2" });
        lazyIds = window.map((e) => e.entry_id);

        // Ephemeral emit must NOT touch SQLite commit
        await rt.emit({ topic: "agent.progress", payload: { pct: 50 } });
        expect(commitCount).toBe(0);

        // Selective drain: only take steer, leave alarm_fired untouched
        const steers = await rt.drainInbox((m) => (m.payload as { kind?: string }).kind === "steer");
        observedSteers = steers.map((m) => m.seq);
        const rest = await rt.drainInbox();
        observedRemaining = rest.map((m) => m.seq);

        // Structured ParkOutcome for traps_already_settled & cas_conflict
        settledOutcome = (await rt.parkForTraps([], { mode: "all" })).status;
        conflictOutcome = (await rt.parkWithOutcome({ reason: "idle" })).status;

        await rt.cancelTraps(["trap_zombie_1"]);
      },
      async onMessage() {},
    };

    await runHarnessShell(kernel, strategy, {
      idleTimeoutMs: 5,
      onEphemeralEvent: (ev) => {
        emitted.push(ev);
      },
      onCancelTraps: (ids) => {
        cancelledTraps.push(...ids);
      },
    });

    expect(lazyIds).toEqual(["e2"]);
    expect(observedSteers).toEqual([11]);
    expect(observedRemaining).toEqual([10]);
    expect(settledOutcome).toBe("traps_already_settled");
    expect(conflictOutcome).toBe("cas_conflict");
    expect(cancelledTraps).toEqual(["trap_zombie_1"]);
    expect(emitted.map((e) => e.topic)).toEqual(["agent.progress", "traps.cancelled"]);
  });

  it("executes readOnly tools in parallel, reuses preResolvedEffects, and returns partial batch with traps", async () => {
    const order: string[] = [];
    const readTool: ToolDefinition = {
      definition: { name: "read", description: "read", inputSchema: { type: "object" } },
      readOnly: true,
      async execute(input) {
        order.push(`start:${String(input.id)}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end:${String(input.id)}`);
        return { kind: "done", ok: true, output: `content:${String(input.id)}` };
      },
    };
    let writeExecutions = 0;
    const writeTool: ToolDefinition = {
      definition: { name: "write", description: "write", inputSchema: { type: "object" } },
      readOnly: false,
      async execute() {
        writeExecutions++;
        return { kind: "done", ok: true, output: "written" };
      },
    };
    const bashTool: ToolDefinition = {
      definition: { name: "bash", description: "bash", inputSchema: { type: "object" } },
      readOnly: false,
      async execute(input, ctx) {
        return {
          kind: "trap_pending",
          callId: `call_${String(input.cmd)}`,
          trapId: `trap_${String(input.cmd)}`,
          idempotencyKey: ctx.idempotencyKey,
          resource: "/process",
          action: "run",
          args: input,
        };
      },
    };

    const registry = new Map<string, ToolDefinition>([
      ["read", readTool],
      ["write", writeTool],
      ["bash", bashTool],
    ]);

    const fakeRt = {
      kernel: {} as HarnessConnection,
      abortSignal: new AbortController().signal,
      async emit() {},
    } as unknown as RuntimeHandle<CommonControlState>;

    const preResolved = new Map<string, PreResolvedToolEffect>([
      [toolIdempotencyKey("asst_1", "tc_write"), { ok: true, output: "already-written", callId: "c_prev" }],
    ]);

    const batch = await executeToolBatch(
      fakeRt,
      [
        { toolCallId: "tc_r1", toolName: "read", input: { id: "A" } },
        { toolCallId: "tc_r2", toolName: "read", input: { id: "B" } },
        { toolCallId: "tc_write", toolName: "write", input: { path: "/workspace/x" } },
        { toolCallId: "tc_b1", toolName: "bash", input: { cmd: "rm" } },
        { toolCallId: "tc_b2", toolName: "bash", input: { cmd: "git" } },
      ],
      registry,
      {
        assistantEntryId: "asst_1",
        preResolvedEffects: preResolved,
        parallelReadOnly: true,
        collectMultipleTraps: true,
      },
    );

    // Both readOnly tools started concurrently before either finished
    expect(order.slice(0, 2).sort()).toEqual(["start:A", "start:B"]);
    // Pre-resolved write tool was NOT replayed
    expect(writeExecutions).toBe(0);
    expect(batch.completed).toHaveLength(3);
    expect(batch.completed[2]).toMatchObject({ toolCallId: "tc_write", output: "already-written" });
    // Both traps collected in one multi-trap batch
    expect(batch.pendingTraps.map((t) => t.trapId)).toEqual(["trap_rm", "trap_git"]);
    expect(batch.skipped).toEqual([]);
    expect(parseToolIdempotencyKey(toolIdempotencyKey("asst_1", "tc_write"))).toEqual({
      assistantEntryId: "asst_1",
      toolCallId: "tc_write",
    });
  });

  it("validates attenuated spawn mounts and streams model deltas via invokeModel", async () => {
    expect(() =>
      toSyscallSpawnRequest({
        harnessTemplate: "duya-coding",
        mounts: [{ fromParentPath: "/workspace/../etc", asChildPath: "/etc", mode: "ro" }],
        grants: [],
        supervision: {
          on_child_failure: "notify_parent",
          on_parent_cancel: "cancel_children",
          on_parent_terminate: "terminate_children",
        },
        idempotencyKey: "sp_1",
      }),
    ).toThrow("must not contain '..'");

    const emitted: EphemeralEvent[] = [];
    const fakeRt = {
      abortSignal: new AbortController().signal,
      kernel: {
        async invoke(_res: string, _act: string, _args: unknown, opts?: { onStart?: (id: string) => void; onDelta?: (d: unknown, idx: number) => void }) {
          opts?.onStart?.("call_m1");
          opts?.onDelta?.({ type: "text_delta", text: "hi" }, 0);
          return {
            call_id: "call_m1",
            effect_status: "confirmed",
            trap_id: null,
            output: { content: [{ type: "text", text: "hi" }], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 }, model: "m" },
          };
        },
      } as unknown as HarnessConnection,
      async emit(ev: EphemeralEvent) {
        emitted.push(ev);
      },
    } as unknown as RuntimeHandle<CommonControlState>;

    const res = await invokeModel(fakeRt, "default", {
      system: [{ text: "sys", cacheHint: "prefix_boundary" }],
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });
    expect(res.callId).toBe("call_m1");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ topic: "model.delta", correlationId: "call_m1" });
  });

  it("deterministically orders extensions, freezes static ToolRegistry prefix, and appends deferred tools", () => {
    const mkTool = (name: string): ToolDefinition => ({
      definition: { name, description: name, inputSchema: { type: "object" } },
      async execute() {
        return { kind: "done", ok: true, output: null };
      },
    });

    const exts = sortExtensions([
      { name: "z_default", tools: [mkTool("z2"), mkTool("z1")] },
      { name: "b_early", order: 10, tools: [mkTool("b_tool")] },
      { name: "a_default", tools: [mkTool("a_tool")] },
    ]);
    expect(exts.map((e) => e.name)).toEqual(["b_early", "a_default", "z_default"]);

    const registry = new ToolRegistry();
    registry.registerAll([mkTool("core_read"), mkTool("core_write")]);
    registry.registerFromExtensions(exts);
    registry.freezeStaticPrefix();

    expect(registry.modelToolDefs().map((t) => t.name)).toEqual([
      "core_read",
      "core_write",
      "b_tool",
      "a_tool",
      "z1",
      "z2",
    ]);
    expect(registry.staticPrefixEndIndex()).toBe(5);

    expect(() => registry.register(mkTool("late_static"))).toThrow("frozen");

    const added = registry.activateDeferred([mkTool("a_tool"), mkTool("deferred_1")]);
    expect(added).toBe(1);
    expect(registry.modelToolDefs().map((t) => t.name)).toEqual([
      "core_read",
      "core_write",
      "b_tool",
      "a_tool",
      "z1",
      "z2",
      "deferred_1",
    ]);
    // Static prefix index remains pinned before deferred_1.
    expect(registry.staticPrefixEndIndex()).toBe(5);
  });

  it("captures generic suspend outcomes and emits ctx.ui widget/status/notify primitives", async () => {
    const seenContexts: Array<{ actorId?: string; toolCallId?: string; hasFs: boolean }> = [];
    const emitted: EphemeralEvent[] = [];
    const widgetTool: ToolDefinition = {
      definition: { name: "todo_ext", description: "todo", inputSchema: { type: "object" } },
      readOnly: false,
      async execute(_input, ctx) {
        await ctx.ui?.setWidget("todo", ["[~] 1: test"], { placement: "aboveEditor" });
        await ctx.ui?.setStatus("todo", "1/1");
        await ctx.ui?.notify("updated", "info");
        return { kind: "done", ok: true, output: { ok: true } };
      },
    };
    const suspendTool: ToolDefinition = {
      definition: { name: "ask_ext", description: "ask", inputSchema: { type: "object" } },
      readOnly: false,
      async execute(_input, ctx) {
        seenContexts.push({
          actorId: ctx.actorId,
          toolCallId: ctx.toolCallId,
          hasFs: Boolean(ctx.fs),
        });
        return {
          kind: "suspend",
          reason: "awaiting_user_input",
          uiKind: "ext.question",
          id: "q_1",
          payload: { prompt: "Pick?" },
        };
      },
    };
    let trailingRan = false;
    const trailingTool: ToolDefinition = {
      definition: { name: "write", description: "write", inputSchema: { type: "object" } },
      readOnly: false,
      async execute() {
        trailingRan = true;
        return { kind: "done", ok: true, output: null };
      },
    };

    const registry = new ToolRegistry();
    registry.registerAll([widgetTool, suspendTool, trailingTool]);

    const fakeRt = {
      actorId: "act_parent",
      fs: {},
      resources: {},
      mounts: [],
      abortSignal: new AbortController().signal,
      kernel: {} as HarnessConnection,
      async emit(ev: EphemeralEvent) {
        emitted.push(ev);
      },
      async spawnAttenuated() {
        return { actorId: "act_child" };
      },
    } as unknown as RuntimeHandle<CommonControlState>;

    const batch = await executeToolBatch(
      fakeRt,
      [
        { toolCallId: "tc_todo", toolName: "todo_ext", input: {} },
        { toolCallId: "tc_ask", toolName: "ask_ext", input: {} },
        { toolCallId: "tc_after", toolName: "write", input: {} },
      ],
      registry,
      { assistantEntryId: "asst_1" },
    );

    expect(trailingRan).toBe(false);
    expect(seenContexts).toEqual([{ actorId: "act_parent", toolCallId: "tc_ask", hasFs: true }]);
    expect(emitted).toEqual([
      { topic: "ui.widget", payload: { key: "todo", placement: "aboveEditor", content: ["[~] 1: test"] } },
      { topic: "ui.status", payload: { key: "todo", text: "1/1" } },
      { topic: "ui.notify", payload: { message: "updated", level: "info" } },
    ]);
    expect(batch.suspended).toEqual([
      {
        id: "q_1",
        uiKind: "ext.question",
        assistantEntryId: "asst_1",
        toolCallId: "tc_ask",
        toolName: "ask_ext",
        reason: "awaiting_user_input",
        payload: { prompt: "Pick?" },
      },
    ]);
    expect(batch.skipped.map((c) => c.toolCallId)).toEqual(["tc_after"]);
  });
});
