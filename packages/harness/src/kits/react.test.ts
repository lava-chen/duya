import { describe, expect, it } from "vitest";
import type { HarnessConnection } from "@duya/harness-sdk";
import type { BootstrapReply, ChannelMessage, JsonValue } from "@duya/protocol";
import type { HarnessExtension } from "../extensions/types.js";
import { runHarnessShell } from "../runtime/shell.js";
import type { ConversationControlState } from "../traits/conversation.js";
import { createReAct } from "./react.js";
import { createCodingTools } from "./tools/coding.js";

function userMsg(seq: number, text: string): ChannelMessage {
  return {
    actor_id: "a1",
    seq,
    idempotency_key: `u-${seq}`,
    priority: "normal",
    sender: { kind: "client", id: "c1" },
    correlation_id: null,
    causation_ref: null,
    payload: { kind: "user_msg", content: [{ type: "text", text }] },
    stage: "delivered",
    delivered_epoch: 1,
    created_at_ms: 1000,
    acked_at_ms: null,
  };
}

function steerMsg(seq: number, text: string, expectedTurnId?: string): ChannelMessage {
  return {
    actor_id: "a1",
    seq,
    idempotency_key: `s-${seq}`,
    priority: "steer",
    sender: { kind: "client", id: "c1" },
    correlation_id: null,
    causation_ref: null,
    payload: {
      kind: "steer",
      content: [{ type: "text", text }],
      ...(expectedTurnId ? { expectedTurnId } : {}),
    },
    stage: "delivered",
    delivered_epoch: 1,
    created_at_ms: 1500,
    acked_at_ms: null,
  };
}

function trapResolvedMsg(seq: number, trapId: string, decision: "approve" | "deny"): ChannelMessage {
  return {
    actor_id: "a1",
    seq,
    idempotency_key: `tr-${seq}`,
    priority: "control",
    sender: { kind: "kernel", id: "kernel" },
    correlation_id: null,
    causation_ref: null,
    payload: { kind: "trap_resolved", trap_id: trapId, decision },
    stage: "delivered",
    delivered_epoch: 1,
    created_at_ms: 2000,
    acked_at_ms: null,
  };
}

describe("createReAct (R2, R5, hooks & turnId)", () => {
  it("commits model reply separately, pauses on multi-tool trap, resumes via tool.normalizeTrapResult, and runs extension hooks", async () => {
    const invokeCalls: Array<{ resource: string; action: string; idempotencyKey: string | null | undefined }> = [];
    const committedEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const seenSystems: string[] = [];
    let callSeq = 0;
    let cpSeq = 0;
    let modelTurn = 0;
    const receives: Array<ChannelMessage | null> = [userMsg(1, "run bash and read"), null];

    let checkpointState: ConversationControlState | null = null;
    let headEntryId: string | null = null;
    const storedEntries: BootstrapReply["entries"] = [];

    const makeKernel = (): HarnessConnection => {
      const ac = new AbortController();
      return {
        actorId: "a1",
        epoch: 1,
        connectionId: "c1",
        abortSignal: ac.signal,
        resetAbortSignal() {},
        onSignal: () => () => {},
        async bootstrap() {
          return {
            checkpoint: checkpointState
              ? {
                  actor_id: "a1",
                  cp_seq: cpSeq,
                  epoch: 1,
                  control_state: checkpointState as unknown as JsonValue,
                  head_entry_id: headEntryId,
                  base_entry_id: null,
                  created_at_ms: 1000,
                }
              : null,
            entries: [...storedEntries],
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
        async invoke(resource, action, args, opts) {
          const callId = `c_${++callSeq}`;
          opts?.onStart?.(callId);
          invokeCalls.push({ resource, action, idempotencyKey: opts?.idempotencyKey });
          if (resource === "/models/default") {
            const req = args as { system?: string };
            if (req.system) seenSystems.push(req.system);
            modelTurn++;
            if (modelTurn === 1) {
              return {
                call_id: callId,
                effect_status: "executed",
                trap_id: null,
                usage: null,
                output: {
                  content: [
                    { type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
                    { type: "tool_use", id: "t2", name: "read", input: { path: "/workspace/a.ts" } },
                  ],
                  stopReason: "tool_use",
                  usage: { inputTokens: 10, outputTokens: 10 },
                  model: "mock",
                },
              };
            }
            return {
              call_id: callId,
              effect_status: "executed",
              trap_id: null,
              usage: null,
              output: {
                content: [{ type: "text", text: "All done!" }],
                stopReason: "end_turn",
                usage: { inputTokens: 20, outputTokens: 5 },
                model: "mock",
              },
            };
          }
          if (resource === "/process" && opts?.onTrap === "return_pending") {
            return {
              call_id: callId,
              effect_status: "trap_pending",
              trap_id: "trap_1",
              usage: null,
              output: null,
            };
          }
          if (resource === "/process") {
            return {
              call_id: callId,
              effect_status: "executed",
              trap_id: null,
              usage: null,
              output: { exit_code: 0, stdout: "a.ts\n", stderr: "" },
            };
          }
          return {
            call_id: callId,
            effect_status: "executed",
            trap_id: null,
            usage: null,
            output: { data: "const x = 1;", etag: "et1", bytes_read: 12, eof: true },
          };
        },
        async resolveEffect() {
          throw new Error("unused");
        },
        async commit(input) {
          cpSeq++;
          if (input.controlState) checkpointState = input.controlState as unknown as ConversationControlState;
          for (const d of input.appendEntries ?? []) {
            committedEntries.push({ kind: d.kind, data: d.data as Record<string, unknown> });
            storedEntries.push({
              actor_id: "a1",
              entry_id: d.entry_id,
              entry_seq: storedEntries.length + 1,
              parent_id: d.parent_id,
              kind: d.kind,
              data: d.data,
              created_at_ms: 1000,
            });
            headEntryId = d.entry_id;
          }
          return { cp_seq: cpSeq, journal_seq: cpSeq };
        },
        async park(input) {
          cpSeq++;
          if (input.controlState) checkpointState = input.controlState as unknown as ConversationControlState;
          return { parked: true, cp_seq: cpSeq };
        },
        async spawn() {
          throw new Error("unused");
        },
        async send() {
          throw new Error("unused");
        },
        async close() {},
      } as unknown as HarnessConnection;
    };

    const ext: HarnessExtension<ConversationControlState> = {
      name: "test-hooks",
      async contextSlots() {
        return { pinnedPrefix: ["PINNED_RULE"] };
      },
      hooks: {
        async beforeModelCall(req) {
          return { ...req, system: `${req.system}\nHOOKED` };
        },
        async afterToolResult(res) {
          return { ...res, offloadedPath: `/workspace/.duya/tool-outputs/${res.toolCallId}.txt` };
        },
      },
    };

    const strategy = createReAct({
      modelProfile: "default",
      systemPrompt: "sys",
      tools: createCodingTools(),
    });

    // Run 1: hits trap on t1 and parks.
    await runHarnessShell(makeKernel(), strategy, { idleTimeoutMs: 10, extensions: [ext] });
    expect(checkpointState?.phase).toBe("awaiting_trap");
    expect(checkpointState?.pendingTrap?.toolCallId).toBe("t1");
    expect(checkpointState?.pendingToolCalls.map((t) => t.toolCallId)).toEqual(["t1", "t2"]);
    expect(seenSystems[0]).toContain("PINNED_RULE");
    expect(seenSystems[0]).toContain("HOOKED");

    const assistantEntry = committedEntries.find((e) => e.kind === "conversation.assistant_turn");
    expect(assistantEntry?.data.sourceCallId).toBe("c_1");
    const firstBashKey = invokeCalls.find((c) => c.resource === "/process")?.idempotencyKey;
    expect(firstBashKey).toMatch(/^tool:e_.*:t1$/);

    // Run 2: wake with trap_resolved(approve) -> burns same idempotencyKey, runs afterToolResult, executes t2, finishes turn.
    receives.length = 0;
    receives.push(trapResolvedMsg(2, "trap_1", "approve"), null);
    await runHarnessShell(makeKernel(), strategy, { idleTimeoutMs: 10, extensions: [ext] });

    const processCalls = invokeCalls.filter((c) => c.resource === "/process");
    expect(processCalls).toHaveLength(2);
    expect(processCalls[1]?.idempotencyKey).toBe(firstBashKey);

    const toolResults = committedEntries.filter((e) => e.kind === "conversation.tool_result");
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]?.data.offloadedPath).toBe("/workspace/.duya/tool-outputs/t1.txt");
    expect(toolResults[1]?.data.offloadedPath).toBe("/workspace/.duya/tool-outputs/t2.txt");

    expect(committedEntries.map((e) => e.kind)).toEqual([
      "conversation.user_msg",
      "conversation.assistant_turn",
      "conversation.tool_result",
      "conversation.tool_result",
      "conversation.assistant_turn",
    ]);
    expect(checkpointState?.phase).toBe("idle");
    expect(checkpointState?.activeTurnId).toBeNull();
  });

  it("backfills synthetic conversation.tool_result and system_note(sourceCallId) on CANCELLED", async () => {
    const committedEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    let callSeq = 0;
    let cpSeq = 0;
    const receives: Array<ChannelMessage | null> = [userMsg(1, "cancel me"), null];

    const kernel = {
      actorId: "a1",
      epoch: 1,
      connectionId: "c1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return {
          checkpoint: null,
          entries: [],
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
      async invoke(resource: string, _action: string, _args: unknown, opts?: { onStart?: (id: string) => void }) {
        const callId = `c_${++callSeq}`;
        opts?.onStart?.(callId);
        if (resource === "/models/default") {
          return {
            call_id: callId,
            effect_status: "executed",
            trap_id: null,
            usage: null,
            output: {
              content: [{ type: "tool_use", id: "t_cancel", name: "bash", input: { command: "sleep 10" } }],
              stopReason: "tool_use",
              usage: { inputTokens: 5, outputTokens: 5 },
              model: "mock",
            },
          };
        }
        const err = new Error("aborted") as Error & { code?: string; callId?: string };
        err.code = "CANCELLED";
        err.callId = callId;
        throw err;
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: { appendEntries?: Array<{ kind: string; data: unknown }> }) {
        cpSeq++;
        for (const d of input.appendEntries ?? []) {
          committedEntries.push({ kind: d.kind, data: d.data as Record<string, unknown> });
        }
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

    const strategy = createReAct({
      modelProfile: "default",
      systemPrompt: "sys",
      tools: createCodingTools(),
    });

    await runHarnessShell(kernel, strategy, { idleTimeoutMs: 10 });

    const cancelledResult = committedEntries.find((e) => e.kind === "conversation.tool_result");
    expect(cancelledResult?.data.toolCallId).toBe("t_cancel");
    expect(cancelledResult?.data.ok).toBe(false);
    expect(cancelledResult?.data.error).toBe("cancelled");

    const note = committedEntries.find((e) => e.kind === "common.system_note");
    expect(note?.data.reason).toBe("cancelled");
    expect(note?.data.sourceCallId).toBe("c_2");
  });

  it("acks stale steers whose expectedTurnId does not match activeTurnId without starting a turn", async () => {
    const committedEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const committedAcked: number[][] = [];
    let modelCalls = 0;
    let cpSeq = 0;
    const receives: Array<ChannelMessage | null> = [
      steerMsg(5, "late steer", "turn_expired"),
      null,
    ];

    const kernel = {
      actorId: "a1",
      epoch: 1,
      connectionId: "c1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return {
          checkpoint: null,
          entries: [],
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
        throw new Error("should not call model for stale steer");
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: { appendEntries?: Array<{ kind: string; data: unknown }>; ackedSeqs?: number[] }) {
        cpSeq++;
        committedAcked.push(input.ackedSeqs ?? []);
        for (const d of input.appendEntries ?? []) {
          committedEntries.push({ kind: d.kind, data: d.data as Record<string, unknown> });
        }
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

    const strategy = createReAct({
      modelProfile: "default",
      systemPrompt: "sys",
      tools: [],
    });

    await runHarnessShell(kernel, strategy, { idleTimeoutMs: 10 });

    expect(modelCalls).toBe(0);
    expect(committedAcked).toEqual([[5]]);
    expect(committedEntries).toHaveLength(1);
    expect(committedEntries[0]?.kind).toBe("common.system_note");
    expect(committedEntries[0]?.data.reason).toBe("stale_steer");
  });

  it("commits common.system_note(error) and resets phase to idle on model DRIVER_ERROR instead of crashing", async () => {
    const committedEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const committedStates: Array<Record<string, unknown>> = [];
    const committedEvents: Array<Array<{ event_type: string; payload: unknown }>> = [];
    let cpSeq = 0;
    const receives: Array<ChannelMessage | null> = [userMsg(1, "hey"), null];

    const kernel = {
      actorId: "a1",
      epoch: 1,
      connectionId: "c1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return {
          checkpoint: null,
          entries: [],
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
      async invoke(
        _resource: string,
        _action: string,
        _args: unknown,
        opts?: { onStart?: (id: string) => void },
      ) {
        opts?.onStart?.("call_auth_err");
        throw Object.assign(new Error("Model upstream HTTP 401"), {
          code: "DRIVER_ERROR",
          callId: "call_auth_err",
          details: { aiCode: "auth_invalid", retryAfterMs: null },
        });
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: {
        controlState?: Record<string, unknown>;
        appendEntries?: Array<{ kind: string; data: unknown }>;
        events?: Array<{ event_type: string; payload: unknown }>;
      }) {
        cpSeq++;
        if (input.controlState) committedStates.push(input.controlState);
        if (input.events) committedEvents.push(input.events);
        for (const d of input.appendEntries ?? []) {
          committedEntries.push({ kind: d.kind, data: d.data as Record<string, unknown> });
        }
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

    const strategy = createReAct({
      modelProfile: "default",
      systemPrompt: "sys",
      tools: [],
    });

    await runHarnessShell(kernel, strategy, { idleTimeoutMs: 10 });

    const errorNote = committedEntries.find((e) => e.kind === "common.system_note");
    expect(errorNote?.data).toMatchObject({
      kind: "common.system_note",
      sourceCallId: "call_auth_err",
      reason: "error",
      detail: {
        message: "Model upstream HTTP 401",
        code: "DRIVER_ERROR",
        aiCode: "auth_invalid",
      },
    });
    expect(committedStates[committedStates.length - 1]?.phase).toBe("idle");
    expect(committedEvents.flat().some((ev) => ev.event_type === "conversation.turn_failed")).toBe(true);
  });

  it("acks stale trap_resolved and unknown control messages without invoking the model", async () => {
    const committedEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const acked: number[] = [];
    let modelCalls = 0;
    let cpSeq = 0;
    const receives: Array<ChannelMessage | null> = [
      trapResolvedMsg(1, "trap_stale", "approve"),
      {
        actor_id: "a1",
        seq: 2,
        idempotency_key: "ctrl_2",
        priority: "control",
        sender: { kind: "system", id: "kernel" },
        correlation_id: null,
        causation_ref: null,
        payload: { kind: "unknown_control_event" },
        stage: "delivered",
        delivered_epoch: 1,
        created_at_ms: 2,
        acked_at_ms: null,
      },
      null,
    ];

    const kernel = {
      actorId: "a1",
      epoch: 1,
      connectionId: "c1",
      abortSignal: new AbortController().signal,
      resetAbortSignal() {},
      onSignal: () => () => {},
      async bootstrap() {
        return {
          checkpoint: null,
          entries: [],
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
        throw new Error("model should not be called for control messages");
      },
      async resolveEffect() {
        throw new Error("unused");
      },
      async commit(input: {
        appendEntries?: Array<{ kind: string; data: unknown }>;
        ackedSeqs?: number[];
      }) {
        cpSeq++;
        if (input.ackedSeqs) acked.push(...input.ackedSeqs);
        for (const d of input.appendEntries ?? []) {
          committedEntries.push({ kind: d.kind, data: d.data as Record<string, unknown> });
        }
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

    const strategy = createReAct({
      modelProfile: "default",
      systemPrompt: "sys",
      tools: [],
    });

    await runHarnessShell(kernel, strategy, { idleTimeoutMs: 10 });

    expect(modelCalls).toBe(0);
    expect(committedEntries).toHaveLength(0);
    expect(acked).toEqual([1, 2]);
  });
});
