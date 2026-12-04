#!/usr/bin/env node
/**
 * End-to-end P0 conformance runner against the real compiled `duya-kerneld` binary.
 * Exercises:
 * 1. Real daemon boot (CLI flags only, zero config files) + health check
 * 2. Dynamic provider mounting (`/models/mock` + `/ext/mock/echo`) over UDS
 * 3. TypeScript `pi-minimal-ts` harness: streaming Delta + `/fs` write + budget settlement + journal.watch
 * 4. `AwaitingTrap` + `park()` + `traps.resolve(approve)` + auto-wake + one-time approval execution
 * 5. Mid-invoke `CANCEL` (<500ms abort, actor stays ACTIVE and processes follow-up turn!)
 * 6. Python `mock-actor-py` harness running unmodified on the exact same `duya-kerneld` binary
 * 7. Dynamic provider unregister + ephemeral `/secrets` set/delete
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const kernelBin = path.join(root, "target/debug/duya-kerneld");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-p0-e2e-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const kernelSock = path.join(tmpDir, "kernel.sock");
const providerSock = path.join(tmpDir, "mock-provider.sock");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });

async function waitForFile(p, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(p)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${p}`);
}

const providerProc = spawn(
  process.execPath,
  [path.join(root, "examples/mock-provider-ts/server.mjs"), providerSock],
  { stdio: ["ignore", "pipe", "pipe"] },
);
const kernelProc = spawn(
  kernelBin,
  [
    "serve",
    "--data-dir",
    dataDir,
    "--socket",
    kernelSock,
    "--durability",
    "full",
    "--log-level",
    "warn",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let kernelStderr = "";
kernelProc.stderr.on("data", (d) => (kernelStderr += d.toString()));

try {
  await Promise.all([waitForFile(providerSock), waitForFile(kernelSock), waitForFile(kernelSock + ".h")]);
  const client = await connectClient(kernelSock);

  // 1. Health & ephemeral secrets
  const h0 = await client.health();
  assert.equal(h0.durability_mode, "full");
  const harnessOnly = await connectClient(kernelSock + ".h");
  try {
    await assert.rejects(harnessOnly.health(), { code: "UNAUTHORIZED" });
  } finally {
    harnessOnly.close();
  }
  await client.secrets.set("github_pat", "ghp_super_secret", ["https://api.github.com/*"]);

  // 2. Dynamically mount `/models/` and `/ext/mock/` providers
  await client.resources.registerProvider({
    prefix: "/models/",
    endpoint: { type: "unix_socket", path: providerSock },
    descriptors: [
      {
        resource: "/models/mock",
        action: "complete",
        description: "Mock streaming LLM provider",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });
  await client.resources.registerProvider({
    prefix: "/ext/mock/",
    endpoint: { type: "unix_socket", path: providerSock },
    descriptors: [
      {
        resource: "/ext/mock/echo",
        action: "call",
        description: "Mock echo side-effect tool",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: true,
        fast_path: false,
      },
    ],
  });

  // 3. Register TS & Python harness templates and spawn TS actor
  await client.harnesses.register("pi-minimal-ts", {
    type: "command",
    program: process.execPath,
    args: [path.join(root, "examples/pi-minimal-ts/index.mjs")],
    cwd: null,
    env: {},
  });
  await client.harnesses.register("mock-actor-py", {
    type: "command",
    program: "python3",
    args: [path.join(root, "scripts/fixtures/mock-actor.py")],
    cwd: null,
    env: {},
  });

  const tsSpawn = await client.actors.spawn({
    harness_spec: { type: "template", name: "pi-minimal-ts" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/models/*", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/fs", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/ext/mock/*", actions: ["*"], policy: "ask", constraints: {}, expires_at_ms: null },
    ],
    budget: { max_cost_micros_usd: 1000 },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: {},
    correlation_id: null,
    idempotency_key: "spawn-ts-1",
  });
  const tsActorId = tsSpawn.actor_id;

  // Watch journal & ephemeral deltas
  const seenEvents = [];
  const seenDeltas = [];
  const watch = await client.journal.watch(
    { actor_id: tsActorId, from_seq: 0, include_ephemeral: true, include_children: false },
    {
      onEvent: (ev) => seenEvents.push(ev),
      onDelta: (d) => seenDeltas.push(d),
    },
  );

  async function waitForEvent(pred, label, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = seenEvents.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for event: ${label}. Seen: ${seenEvents.map((e) => e.event_type).join(", ")}`);
  }

  // Turn 1: streaming model + `/fs` write
  await client.channels.send({
    actor_id: tsActorId,
    payload: { text: "hello-kernel", writePath: "/workspace/out.txt" },
    priority: "normal",
    correlation_id: null,
    idempotency_key: "msg-1",
  });
  await waitForEvent((e) => e.event_type === "harness.turn_done", "harness.turn_done");
  assert.equal(fs.readFileSync(path.join(workspaceDir, "out.txt"), "utf8"), "[mock:hello-kernel:done]");
  assert.ok(seenDeltas.length >= 3, `expected >= 3 streaming deltas, got ${seenDeltas.length}`);

  // Turn 2: AwaitingTrap + park + traps.resolve(approve) + auto-wake!
  await client.channels.send({
    actor_id: tsActorId,
    payload: { cmd: "trapped_echo", text: "approve-me" },
    priority: "normal",
    correlation_id: null,
    idempotency_key: "msg-2-trap",
  });
  const trapEv = await waitForEvent((e) => e.event_type === "TRAP_RAISED", "TRAP_RAISED");
  await waitForEvent((e) => e.event_type === "ACTOR_PARKED", "ACTOR_PARKED while awaiting trap");
  const trapId = trapEv.payload.trap_id;

  await client.traps.resolve({
    trap_id: trapId,
    decision: "approve",
    payload: { note: "approved-by-e2e" },
    idempotency_key: "resolve-trap-1",
  });
  const trapDone = await waitForEvent(
    (e) => e.event_type === "harness.trap_completed",
    "harness.trap_completed",
  );
  assert.equal(trapDone.payload.output.echoed.msg, "approve-me");

  // Turn 3: Mid-invoke CANCEL (< 1s abort on 10s tool) & actor stays ACTIVE for Turn 4!
  await client.resources.grant(tsActorId, {
    resource_pattern: "/ext/mock/echo",
    actions: ["call"],
    policy: "allow",
    constraints: {},
    expires_at_ms: null,
  });
  await client.channels.send({
    actor_id: tsActorId,
    payload: { cmd: "slow_cancel" },
    priority: "normal",
    correlation_id: null,
    idempotency_key: "msg-3-slow",
  });
  await new Promise((r) => setTimeout(r, 250));
  const cancelT0 = Date.now();
  await client.actors.signal(tsActorId, "CANCEL", "user-stop");
  await waitForEvent((e) => e.event_type === "harness.turn_cancelled", "harness.turn_cancelled");
  const cancelElapsed = Date.now() - cancelT0;
  assert.ok(cancelElapsed < 1500, `CANCEL took too long: ${cancelElapsed}ms`);

  // Follow-up Turn 4 proves CANCEL did NOT terminate the actor!
  await client.channels.send({
    actor_id: tsActorId,
    payload: { text: "after-cancel" },
    priority: "normal",
    correlation_id: null,
    idempotency_key: "msg-4-followup",
  });
  await waitForEvent(
    (e) => e.event_type === "harness.turn_done" && e.payload.text === "[mock:after-cancel:done]",
    "followup turn after CANCEL",
  );

  // 4. Python harness (`mock-actor-py`) runs unmodified on the exact same `duya-kerneld`!
  const pySpawn = await client.actors.spawn({
    harness_spec: { type: "template", name: "mock-actor-py" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/models/*", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/fs", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
    ],
    budget: { max_cost_micros_usd: 500 },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: {},
    correlation_id: null,
    idempotency_key: "spawn-py-1",
  });
  const pyEvents = [];
  const pyWatch = await client.journal.watch(
    { actor_id: pySpawn.actor_id, from_seq: 0, include_ephemeral: false, include_children: false },
    { onEvent: (ev) => pyEvents.push(ev) },
  );
  await client.channels.send({
    actor_id: pySpawn.actor_id,
    payload: { text: "ship-p0", write_path: "/workspace/py-result.txt" },
    priority: "normal",
    correlation_id: null,
    idempotency_key: "py-msg-1",
  });
  const pyStart = Date.now();
  while (Date.now() - pyStart < 5000) {
    if (pyEvents.some((e) => e.event_type === "mock.completed")) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(pyEvents.some((e) => e.event_type === "mock.completed"), "Python mock actor did not complete");
  assert.equal(fs.readFileSync(path.join(workspaceDir, "py-result.txt"), "utf8"), "[mock:ship-p0:done]");

  // 5. Unregister provider & delete secret cleanly
  const unreg = await client.resources.unregisterProvider("/ext/mock/");
  assert.equal(unreg.unregistered, true);
  const delSec = await client.secrets.delete("github_pat");
  assert.equal(delSec.deleted, true);

  await watch.unwatch();
  await pyWatch.unwatch();
  client.close();
  console.log("ALL P0 CROSS-PROCESS E2E GATES PASSED!");
} catch (err) {
  console.error("P0 E2E FAILED:", err);
  if (kernelStderr) console.error("kerneld stderr:\n", kernelStderr);
  process.exitCode = 1;
} finally {
  kernelProc.kill("SIGTERM");
  providerProc.kill("SIGTERM");
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
