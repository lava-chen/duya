#!/usr/bin/env node
/**
 * Cross-process E2E verification for Milestone 2 Kernel primitives:
 * 1. `emit` -> `Push(Ephemeral)` (zero SQLite writes)
 * 2. Unified persistent `actor_alarms` (`alarm.schedule` -> wake parked actor -> `alarm_fired`)
 * 3. Native `ParkRequest.wait_traps` (`mode: "all"` barrier holds wake until all traps settle) + `cancel_traps`
 * 4. `syscall.spawn` attenuation negative check (`max_spawn_depth: 0` rejected with CAPABILITY_DENIED)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const kernelDir = path.resolve(__dirname, "..");
const kerneldBin = path.join(kernelDir, "target/debug/duya-kerneld");
const clientSdkUrl = new URL("../../sdk/typescript/packages/client-sdk/index.mjs", import.meta.url).href;
const harnessSdkUrl = new URL("../../sdk/typescript/packages/harness-sdk/index.mjs", import.meta.url).href;

const { connectClient } = await import(clientSdkUrl);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-m2-e2e-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const socketPath = path.join(tmpDir, "kernel.sock");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });

const harnessScript = path.join(tmpDir, "m2-harness.mjs");
fs.writeFileSync(
  harnessScript,
  `
import { connectHarness, createTrapBarrier, parkForTraps } from ${JSON.stringify(harnessSdkUrl)};

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
let cpSeq = boot.checkpoint?.cp_seq ?? 0;
let state = boot.checkpoint?.control_state ?? { seenAlarms: [], seenTraps: [] };

while (true) {
  const msg = await kernel.receive({ timeoutMs: 2500 });
  if (!msg) {
    const p = await kernel.park({ expectedCheckpointSeq: cpSeq, controlState: state, ackedSeqs: [] });
    if (p.parked) {
      await kernel.close();
      process.exit(0);
    }
    cpSeq = p.cp_seq;
    continue;
  }

  const p = msg.payload ?? {};

  if (p.kind === "test_emit_and_alarm") {
    await kernel.emit({
      topic: "agent.progress",
      correlationId: "corr_m2_1",
      coalesce: true,
      payload: { step: "working", pct: 42 },
    });
    await kernel.scheduleAlarm({
      key: "m2_timer",
      trigger: { kind: "delay", delay_ms: 250 },
      payload: { note: "wake_me" },
    });
    const parked = await kernel.park({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [msg.seq],
      reason: "awaiting_alarm",
    });
    if (parked.parked) {
      await kernel.close();
      process.exit(0);
    }
    cpSeq = parked.cp_seq;
    continue;
  }

  if (p.kind === "alarm_fired") {
    state.seenAlarms.push(p);
    const c = await kernel.commit({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [msg.seq],
      events: [{ event_type: "m2.alarm_received", payload: p }],
    });
    cpSeq = c.cp_seq;
    continue;
  }

  if (p.kind === "test_multi_trap") {
    const r1 = await kernel.invoke(
      "/fs",
      "write",
      { path: "/workspace/t1.txt", data: "1", encoding: "utf8", precondition: { mode: "any" }, create_parents: true },
      { idempotencyKey: "m2:t1", onTrap: "return_pending" },
    );
    const r2 = await kernel.invoke(
      "/fs",
      "write",
      { path: "/workspace/t2.txt", data: "2", encoding: "utf8", precondition: { mode: "any" }, create_parents: true },
      { idempotencyKey: "m2:t2", onTrap: "return_pending" },
    );
    const { result: parked } = await parkForTraps(kernel, {
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [msg.seq],
      reason: "awaiting_traps",
    }, createTrapBarrier([r1.trap_id, r2.trap_id], "all"));
    if (parked.parked) {
      await kernel.close();
      process.exit(0);
    }
    cpSeq = parked.cp_seq;
    continue;
  }

  if (p.kind === "trap_resolved") {
    state.seenTraps.push({ trap_id: p.trap_id, decision: p.decision });
    const c = await kernel.commit({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [msg.seq],
      events: [{ event_type: "m2.trap_seen", payload: { count: state.seenTraps.length, trap_id: p.trap_id } }],
    });
    cpSeq = c.cp_seq;
    continue;
  }

  if (p.kind === "test_cancel_trap_and_depth") {
    const r3 = await kernel.invoke(
      "/fs",
      "write",
      { path: "/workspace/t3.txt", data: "3", encoding: "utf8", precondition: { mode: "any" }, create_parents: true },
      { idempotencyKey: "m2:t3", onTrap: "return_pending" },
    );
    const cancelled = await kernel.cancelTraps([r3.trap_id]);
    let spawnDeniedCode = null;
    try {
      await kernel.spawn({
        harness_template: "m2-harness",
        mounts: [],
        grants: [],
        budget: null,
        supervision: {
          on_parent_terminate: "cascade_kill",
          on_parent_cancel: "propagate_cancel",
          on_child_failure: "notify_parent",
        },
        metadata: {},
        initial_message: null,
        idempotency_key: "m2:spawn_deny",
      });
    } catch (err) {
      spawnDeniedCode = err.code ?? String(err);
    }
    const c = await kernel.commit({
      expectedCheckpointSeq: cpSeq,
      controlState: state,
      ackedSeqs: [msg.seq],
      events: [{ event_type: "m2.cancel_and_depth_done", payload: { cancelled, spawnDeniedCode } }],
    });
    cpSeq = c.cp_seq;
    continue;
  }
}
`,
);

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const daemon = spawn(
  kerneldBin,
  [
    "serve",
    "--data-dir",
    dataDir,
    "--socket",
    socketPath,
    "--sandbox",
    "disabled",
    "--durability",
    "normal",
    "--log-level",
    "warn",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let daemonErr = "";
daemon.stderr.on("data", (d) => {
  daemonErr += d.toString("utf8");
});

try {
  await waitFor(() => fs.existsSync(socketPath), "kerneld socket");
  const client = await connectClient(socketPath);

  await client.harnesses.register("m2-harness", {
    type: "command",
    program: process.execPath,
    args: [harnessScript],
    cwd: null,
    env: {},
  });

  const { actor_id: actorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "m2-harness" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/fs", actions: ["write"], policy: "ask", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/actors", actions: ["spawn"], policy: "allow", constraints: {}, expires_at_ms: null },
    ],
    budget: {
      max_input_tokens: null,
      max_output_tokens: null,
      max_cost_micros_usd: null,
      max_invocations: null,
      max_read_bytes: null,
      max_spawn_depth: 0,
    },
    idempotency_key: "m2-actor-1",
  });

  const events = [];
  const ephemerals = [];
  const watch = await client.journal.watch(
    { actor_id: actorId, from_seq: 0, include_ephemeral: true, include_children: false },
    {
      onEvent: (ev) => events.push(ev),
      onEphemeral: (ep) => ephemerals.push(ep),
    },
  );

  // 1. Test `emit` -> Push(Ephemeral) + `alarm.schedule` waking parked actor
  await client.channels.send({
    actor_id: actorId,
    payload: { kind: "test_emit_and_alarm" },
    priority: "normal",
    idempotency_key: "m2-msg-1",
  });

  const ep = await waitFor(
    () => ephemerals.find((e) => e.topic === "agent.progress"),
    "ephemeral push",
  );
  assert.equal(ep.correlation_id, "corr_m2_1");
  assert.deepEqual(ep.payload, { step: "working", pct: 42 });

  const alarmEv = await waitFor(
    () => events.find((e) => e.event_type === "m2.alarm_received"),
    "alarm_fired wakeup",
  );
  assert.equal(alarmEv.payload.key, "m2_timer");
  assert.deepEqual(alarmEv.payload.payload, { note: "wake_me" });

  // 2. Test native `wait_traps` (`mode: "all"`) barrier
  await client.channels.send({
    actor_id: actorId,
    payload: { kind: "test_multi_trap" },
    priority: "normal",
    idempotency_key: "m2-msg-2",
  });

  const openTraps = await waitFor(async () => {
    const { traps } = await client.traps.list(actorId, "OPEN");
    return traps.length === 2 ? traps : null;
  }, "two open traps");
  await waitFor(async () => {
    const { actor } = await client.actors.get(actorId);
    return actor.status === "PARKED";
  }, "actor parked on wait_traps barrier");

  // Resolve trap #1 -> actor MUST stay PARKED!
  await client.traps.resolve({
    trap_id: openTraps[0].trap_id,
    decision: "approve",
    payload: null,
    idempotency_key: "m2-res-1",
  });
  await new Promise((r) => setTimeout(r, 350));
  const midActor = (await client.actors.get(actorId)).actor;
  assert.equal(midActor.status, "PARKED", "wait_traps(all) must hold actor PARKED while trap #2 is still OPEN");
  assert.equal(events.filter((e) => e.event_type === "m2.trap_seen").length, 0);

  // Resolve trap #2 -> actor wakes ONCE and processes BOTH trap_resolved messages!
  await client.traps.resolve({
    trap_id: openTraps[1].trap_id,
    decision: "deny",
    payload: null,
    idempotency_key: "m2-res-2",
  });
  await waitFor(
    () => events.filter((e) => e.event_type === "m2.trap_seen").length === 2,
    "both trap_resolved processed after barrier satisfied",
  );

  // 3. Test `cancel_traps` + `max_spawn_depth: 0` rejection
  await client.channels.send({
    actor_id: actorId,
    payload: { kind: "test_cancel_trap_and_depth" },
    priority: "normal",
    idempotency_key: "m2-msg-3",
  });
  const doneEv = await waitFor(
    () => events.find((e) => e.event_type === "m2.cancel_and_depth_done"),
    "cancel_traps and max_spawn_depth verification",
  );
  assert.equal(doneEv.payload.cancelled.length, 1);
  assert.equal(doneEv.payload.spawnDeniedCode, "CAPABILITY_DENIED");

  const { traps: cancelledTraps } = await client.traps.list(actorId, "CANCELLED");
  assert.equal(cancelledTraps.length, 1);

  await watch.unwatch();
  client.close();
  console.log("ALL M2 CROSS-PROCESS E2E GATES PASSED!");
} finally {
  daemon.kill("SIGTERM");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (daemonErr.trim()) {
    process.stderr.write(daemonErr);
  }
}
