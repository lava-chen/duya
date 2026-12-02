import { describe, expect, it } from "vitest";
import type { HarnessConnection } from "@duya/harness-sdk";
import type { BootstrapReply, ChannelMessage, EffectIntentRecord } from "@duya/protocol";
import type { ExecutionStrategy, HarnessExtension } from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";
import { classifyError, withExponentialBackoff } from "./retry.js";
import { runAgent } from "./run.js";
import { runHarnessShell } from "./shell.js";

function makeMsg(seq: number, text: string, priority: "normal" | "steer" = "normal"): ChannelMessage {
  return {
    actor_id: "a1",
    seq,
    idempotency_key: `k-${seq}`,
    priority,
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

function createFakeKernel(opts: {
  steers?: ChannelMessage[][];
  receives?: Array<ChannelMessage | null>;
  parks?: Array<{ parked: boolean; cp_seq: number; next_messages?: ChannelMessage[] }>;
  unresolvedEffects?: EffectIntentRecord[];
}) {
  const steerBatches = [...(opts.steers ?? [])];
  const receiveItems = [...(opts.receives ?? [])];
  const parkReplies = [...(opts.parks ?? [{ parked: true, cp_seq: 1 }])];
  const state = {
    commits: [] as Array<{ appendEntries?: Array<{ kind: string; data: unknown }> }>,
    resolvedEffects: [] as Array<{ idempotencyKey: string; resolution: string }>,
    closed: false,
    cpSeq: 0,
  };

  const boot: BootstrapReply = {
    checkpoint: null,
    entries: [],
    unacked_count: 0,
    unresolved_effects: opts.unresolvedEffects ?? [],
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

  const kernel = {
    actorId: "a1",
    epoch: 1,
    connectionId: "conn-1",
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
      return steerBatches.shift() ?? [];
    },
    async receive() {
      return receiveItems.shift() ?? null;
    },
    async invoke() {
      throw new Error("not used");
    },
    async resolveEffect(input: { idempotencyKey: string; resolution: string }) {
      state.resolvedEffects.push(input);
      return {} as EffectIntentRecord;
    },
    async commit(input: { appendEntries?: Array<{ kind: string; data: unknown }> }) {
      state.cpSeq++;
      state.commits.push(input);
      return { cp_seq: state.cpSeq, journal_seq: state.cpSeq };
    },
    async park() {
      const next = parkReplies.shift() ?? { parked: true, cp_seq: state.cpSeq + 1 };
      state.cpSeq = next.cp_seq;
      return next;
    },
    async spawn() {
      throw new Error("not used");
    },
    async send() {
      throw new Error("not used");
    },
    async close() {
      state.closed = true;
    },
  } as unknown as HarnessConnection;

  return {
    kernel,
    get commits() {
      return state.commits;
    },
    get resolvedEffects() {
      return state.resolvedEffects;
    },
    get closed() {
      return state.closed;
    },
  };
}

describe("runHarnessShell, runAgent, recovery & retry", () => {
  it("re-queues park(false) next_messages, drains pollSteer, and runs beforeCommit hooks (R1)", async () => {
    const handled: number[] = [];
    const fake = createFakeKernel({
      steers: [[makeMsg(10, "steer-first", "steer")], []],
      receives: [null, null],
      parks: [
        { parked: false, cp_seq: 1, next_messages: [makeMsg(11, "raced-msg")] },
        { parked: true, cp_seq: 2 },
      ],
    });

    const hookExt: HarnessExtension<CommonControlState> = {
      name: "tag-hook",
      hooks: {
        async beforeCommit(entries) {
          return entries.map((e) => ({
            ...e,
            data: { ...(e.data as Record<string, unknown>), tagged: true },
          }));
        },
      },
    };

    const strategy: ExecutionStrategy<CommonControlState> = {
      initialState: () => ({
        protocol: "test/v1",
        schemaVersion: 1,
        phase: "idle",
        pendingTrap: null,
      }),
      async onMessage(msg, rt) {
        handled.push(msg.seq);
        await rt.commitTurn({
          appendEntries: [{ kind: "test.entry", data: { seq: msg.seq } }],
          ackedSeqs: [msg.seq],
        });
      },
    };

    await runHarnessShell(fake.kernel, strategy, {
      idleTimeoutMs: 10,
      extensions: [hookExt],
    });

    expect(handled).toEqual([10, 11]);
    expect(fake.commits).toHaveLength(2);
    expect(fake.commits[0]?.appendEntries?.[0]?.data).toEqual({ seq: 10, tagged: true });
    expect(fake.closed).toBe(true);
  });

  it("runAgent bootstraps SetupContext and reconciles unresolved effects via default recovery", async () => {
    const fake = createFakeKernel({
      receives: [null],
      unresolvedEffects: [
        {
          idempotency_key: "eff_1",
          actor_id: "a1",
          epoch: 1,
          resource: "/fs",
          action: "write",
          args_hash: "h",
          status: "EFFECT_UNKNOWN",
          call_id: "c_1",
          result_payload: null,
          created_at_ms: 100,
          updated_at_ms: 100,
        },
      ],
    });

    let seenActorId = "";
    let seenConfig: Record<string, unknown> = {};

    await runAgent(
      async (ctx) => {
        seenActorId = ctx.actorId;
        seenConfig = ctx.config;
        return {
          protocol: "custom.agent/v1",
          idleParkMs: 10,
          strategy: {
            initialState: () => ({
              protocol: "custom.agent/v1",
              schemaVersion: 1,
              phase: "idle",
              pendingTrap: null,
            }),
            async onMessage() {},
          },
        };
      },
      { kernel: fake.kernel, config: { customKey: "abc" } },
    );

    expect(seenActorId).toBe("a1");
    expect(seenConfig.customKey).toBe("abc");
    expect(fake.resolvedEffects).toEqual([
      {
        idempotencyKey: "eff_1",
        resolution: "NOT_EXECUTED",
        evidence: { reason: "harness_restart_reconcile" },
      },
    ]);
    expect(fake.commits[0]?.appendEntries?.[0]?.kind).toBe("common.system_note");
    expect(fake.closed).toBe(true);
  });

  it("classifies errors and retries only transient failures with backoff", async () => {
    expect(classifyError(Object.assign(new Error("stop"), { code: "CANCELLED" }))).toBe("cancelled");
    expect(classifyError(Object.assign(new Error("429"), { code: "RATE_LIMITED" }))).toBe("retryable");
    expect(classifyError(Object.assign(new Error("bad"), { code: "BAD_REQUEST" }))).toBe("fatal");

    let attempts = 0;
    const result = await withExponentialBackoff(
      async (attempt) => {
        attempts = attempt;
        if (attempt < 3) {
          throw Object.assign(new Error("busy"), { retryable: true });
        }
        return "ok";
      },
      { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 2 },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);

    let fatalCalls = 0;
    await expect(
      withExponentialBackoff(
        async () => {
          fatalCalls++;
          throw new Error("fatal");
        },
        { maxAttempts: 4, baseDelayMs: 1 },
      ),
    ).rejects.toThrow("fatal");
    expect(fatalCalls).toBe(1);
  });
});
