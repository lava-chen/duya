import { describe, expect, it, vi } from "vitest";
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
  it("publishes commands and dispatches aliases, validation failures, and handler errors without model input", async () => {
    const commandMessage = (seq: number, command: string, argument = "") => ({
      ...makeMsg(seq, ""), payload: { kind: "agent_command", command, argument },
    });
    const fake = createFakeKernel({ receives: [
      commandMessage(1, "short", "hello"), commandMessage(2, "custom"),
      commandMessage(3, "missing"), commandMessage(4, "fail"), null,
    ] });
    const handled: string[] = [];
    const onMessage = vi.fn();
    await runAgent(async () => ({
      protocol: "test/v1",
      strategy: {
        initialState: () => ({ protocol: "test/v1", schemaVersion: 1, phase: "idle", pendingTrap: null }),
        onMessage,
      },
      commands: [{ name: "custom", aliases: ["short"], description: "Custom action", argument: "<text>", required: true,
        async execute(argument) { handled.push(argument); return "done"; } }],
      extensions: [{ name: "extra", commands: [{ name: "fail", description: "Fail", async execute() { throw new Error("handler failed"); } }] }],
    }), { kernel: fake.kernel });
    expect(handled).toEqual(["hello"]);
    expect(onMessage).not.toHaveBeenCalled();
    const entries = fake.commits.flatMap((c) => c.appendEntries ?? []);
    expect(entries[0]?.kind).toBe("common.commands");
    expect(entries[0]?.data).not.toHaveProperty("execute");
    expect(entries.filter((e) => e.kind === "common.command_result").map((e) => e.data)).toEqual([
      { kind: "common.command_result", command: "short", ok: true, text: "done" },
      { kind: "common.command_result", command: "custom", ok: false, text: "Usage: /custom <text>" },
      { kind: "common.command_result", command: "missing", ok: false, text: "Unknown agent command: /missing" },
      { kind: "common.command_result", command: "fail", ok: false, text: "handler failed" },
    ]);
  });

  it("reuses a persisted catalog after restart despite object key reordering", async () => {
    const fake = createFakeKernel({ receives: [null] });
    const boot = await fake.kernel.bootstrap();
    fake.kernel.bootstrap = async () => ({ ...boot, entries: [{ actor_id: "a1", entry_id: "catalog", entry_seq: 1, parent_id: null,
      kind: "common.commands", created_at_ms: 1, data: { commands: [{ description: "Custom", name: "custom" }], kind: "common.commands" } }] });
    await runAgent(async () => ({ protocol: "test/v1", commands: [{ name: "custom", description: "Custom", async execute() {} }], strategy: {
      initialState: () => ({ protocol: "test/v1", schemaVersion: 1, phase: "idle", pendingTrap: null }), async onMessage() {},
    } }), { kernel: fake.kernel });
    expect(fake.commits).toHaveLength(0);
  });

  it("rejects commands while a trap barrier is pending", async () => {
    const execute = vi.fn();
    const fake = createFakeKernel({ receives: [{ ...makeMsg(1, ""), payload: { kind: "agent_command", command: "custom", argument: "" } }, null] });
    await runAgent(async () => ({ protocol: "test/v1", commands: [{ name: "custom", description: "Action", execute }], strategy: {
      initialState: () => ({ protocol: "test/v1", schemaVersion: 1, phase: "awaiting_trap", pendingTrap: null }),
      async onMessage() {},
    } }), { kernel: fake.kernel });
    expect(execute).not.toHaveBeenCalled();
    expect(fake.commits.flatMap((c) => c.appendEntries ?? []).at(-1)?.data).toMatchObject({ ok: false, text: "/custom requires an idle agent" });
  });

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
