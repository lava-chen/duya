#!/usr/bin/env node
/**
 * P0 Reference Harness 1 (TypeScript/ESM): Pi-style loop with custom user-space tools,
 * streaming `/models/mock`, `/fs` VFS, mid-loop `pollSteer()`, `CANCEL` handling,
 * `on_trap = "return_pending"` + `park()`, and incremental `appendEntries`.
 */
import crypto from "node:crypto";
import { connectHarness } from "../../sdks/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
let cpSeq = boot.checkpoint?.cp_seq ?? 0;
let state = boot.checkpoint?.control_state ?? { turns: 0, pendingTrap: null };
let headEntryId = boot.checkpoint?.head_entry_id ?? null;

// Verify kernel never leaked host_path to harness!
for (const m of boot.mounts ?? []) {
  if ("host_path" in m) {
    throw new Error("SECURITY VIOLATION: host_path leaked in bootstrap()");
  }
}

while (true) {
  const msg = await kernel.receive({ timeoutMs: 800 });
  if (!msg) {
    const p = await kernel.park({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [],
      reason: "idle",
    });
    if (p.parked) {
      await kernel.close();
      process.exit(0);
    }
    cpSeq = p.cp_seq;
    continue;
  }

  const acked = [msg.seq];
  const payload = msg.payload ?? {};

  // Handle control wakeup from `traps.resolve` for a parked `AwaitingTrap` call!
  if (msg.priority === "control" && payload.kind === "trap_resolved" && state.pendingTrap) {
    const pt = state.pendingTrap;
    if (payload.decision === "approve") {
      const res = await kernel.invoke(pt.resource, pt.action, pt.args, {
        idempotencyKey: pt.idempotencyKey,
      });
      state = { ...state, pendingTrap: null, lastTrapOutput: res.output };
      const c = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state,
        ackedSeqs: acked,
        events: [{ event_type: "harness.trap_completed", payload: { output: res.output } }],
      });
      cpSeq = c.cp_seq;
    } else {
      state = { ...state, pendingTrap: null, lastTrapDenied: true };
      const c = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state,
        ackedSeqs: acked,
        events: [{ event_type: "harness.trap_denied", payload: {} }],
      });
      cpSeq = c.cp_seq;
    }
    continue;
  }

  // Command dispatch for P0 E2E scenarios:
  if (payload.cmd === "trapped_echo") {
    const key = `trap-echo-${msg.seq}`;
    const args = { msg: payload.text ?? "needs-approval" };
    const r = await kernel.invoke("/ext/mock/echo", "call", args, {
      idempotencyKey: key,
      onTrap: "return_pending",
    });
    if (r.effect_status === "trap_pending") {
      state = {
        ...state,
        pendingTrap: {
          trapId: r.trap_id,
          idempotencyKey: key,
          resource: "/ext/mock/echo",
          action: "call",
          args,
        },
      };
      const p = await kernel.park({
        expectedCheckpointSeq: cpSeq,
        controlState: state,
        ackedSeqs: acked,
        reason: "awaiting_trap",
      });
      if (p.parked) {
        await kernel.close();
        process.exit(0);
      }
      cpSeq = p.cp_seq;
    }
    continue;
  }

  if (payload.cmd === "slow_cancel") {
    try {
      await kernel.invoke(
        "/ext/mock/echo",
        "call",
        { delay_ms: 10_000 },
        { idempotencyKey: `slow-${msg.seq}`, sideEffect: false },
      );
    } catch (err) {
      if (err.code === "CANCELLED") {
        kernel.resetAbortSignal();
        state = { ...state, lastCancelled: true };
        const c = await kernel.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state,
          ackedSeqs: acked,
          events: [{ event_type: "harness.turn_cancelled", payload: { seq: msg.seq } }],
        });
        cpSeq = c.cp_seq;
        continue;
      }
      throw err;
    }
  }

  // Standard Pi turn: call streaming `/models/mock`, optionally write via `/fs`, pollSteer, commit entry!
  const deltas = [];
  const modelReply = await kernel.invoke(
    "/models/mock",
    "complete",
    { prompt: payload.text ?? "hello" },
    {
      idempotencyKey: `model-${msg.seq}`,
      stream: true,
      onDelta: (d) => deltas.push(d),
    },
  );

  if (payload.writePath) {
    await kernel.invoke(
      "/fs",
      "write",
      { path: payload.writePath, data: modelReply.output.text },
      { idempotencyKey: `write-${msg.seq}` },
    );
  }

  const steers = await kernel.pollSteer();
  for (const s of steers) acked.push(s.seq);

  const entryId = `e_${crypto.randomUUID()}`;
  state = { ...state, turns: (state.turns ?? 0) + 1 };
  const c = await kernel.commit({
    expectedCheckpointSeq: cpSeq,
    controlState: state,
    appendEntries: [
      {
        entry_id: entryId,
        parent_id: headEntryId,
        kind: "pi.turn",
        data: {
          input: payload.text ?? "",
          reply: modelReply.output.text,
          deltas: deltas.length,
          steers: steers.map((s) => s.payload),
        },
      },
    ],
    headEntryId: entryId,
    ackedSeqs: acked,
    events: [
      {
        event_type: "harness.turn_done",
        payload: { text: modelReply.output.text, delta_count: deltas.length },
      },
    ],
  });
  cpSeq = c.cp_seq;
  headEntryId = entryId;
}
