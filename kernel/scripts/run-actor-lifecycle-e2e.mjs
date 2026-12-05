import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient, observeActor } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const tmp = await mkdtemp(join(tmpdir(), "duya-actor-lifecycle-"));
const socket = join(tmp, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/actor-lifecycle.mjs", import.meta.url));
let stderr = "";
function startDaemon() {
  const child = spawn(fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url)), [
    "serve", "--data-dir", join(tmp, "data"), "--socket", socket, "--sandbox", "disabled",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  return { child, exited };
}


async function until(read, predicate, description) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(20);
  }
  throw new Error("Timed out waiting for " + description + "\n" + stderr);
}

const grants = [
  { resource_pattern: "/actors", actions: ["spawn", "list"], policy: "allow", constraints: {}, expires_at_ms: null },
  { resource_pattern: "/actors/*", actions: ["wait", "cancel", "kill", "send", "read_entries"], policy: "allow", constraints: {}, expires_at_ms: null },
  { resource_pattern: "/ext/mock/*", actions: ["call"], policy: "allow", constraints: {}, expires_at_ms: null },
  { resource_pattern: "/ext/mock/private", actions: ["call"], policy: "deny", constraints: {}, expires_at_ms: null },
  { resource_pattern: "/ext/review", actions: ["call"], policy: "ask", constraints: {}, expires_at_ms: null },
];

let client;
let daemon = startDaemon();
async function reconnect() {
  client = await until(async () => {
    try {
      return await connectClient(socket);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return null;
      throw error;
    }
  }, Boolean, "kernel socket");
  await client.harnesses.register("fixture", {
    type: "command", program: process.execPath, args: [fixture], cwd: null, env: {},
  });
}

try {
  await reconnect();
  async function start(key, payload, maxWallTimeMs = null, overrides = {}) {
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: "fixture" }, grants, mounts: [],
      budget: { max_wall_time_ms: maxWallTimeMs }, idempotency_key: key,
      ...overrides,
    });
    await client.channels.send({ actor_id, payload, priority: "normal", idempotency_key: "start" });
    return actor_id;
  }
  const actor = async id => (await client.actors.get(id)).actor;
  const events = async id => {
    const result = [];
    const watch = await client.journal.watch({ actor_id: id, from_seq: 0, include_ephemeral: false, include_children: false }, {
      onEvent: event => result.push(event),
    });
    try {
      const head = (await actor(id)).last_journal_seq;
      return await until(() => result, rows => (rows.at(-1)?.seq ?? 0) >= head, "journal backfill");
    } finally {
      await watch.unwatch();
    }
  };

  const any = await start("any", { mode: "any" });
  await until(() => actor(any), row => row.status === "TERMINATED", "fast child any wait");
  const anyEvent = (await events(any)).find(event => event.event_type === "mock.wait.complete");
  assert.equal(anyEvent.payload.results.length, 1);
  const firstChildEvents = await events(anyEvent.payload.results[0].child_actor_id);
  assert(firstChildEvents.some(event => event.event_type === "actor.exit" && event.payload.reason === "completed"));
  assert(!firstChildEvents.some(event => event.event_type === "ACTOR_CRASH_BACKOFF"));
  console.log("[PASS] public SDK spawn/send replay, grant intersection and already-exited child wait(any)");

  const all = await start("all", { mode: "all" });
  await until(() => actor(all), row => row.status === "PARKED", "wait(all) to park");
  const { actors: children } = await client.actors.list({ parent_actor_id: all });
  assert.equal(children.length, 2);
  await client.actors.kill(children[0].actor_id);
  await delay(350);
  assert.equal((await actor(all)).status, "PARKED");
  const observedEvents = [];
  const observation = await observeActor(client, all, {
    onEvent: event => observedEvents.push(event),
  });
  assert.equal(observation.actor.status, "PARKED");
  client.close();
  daemon.child.kill("SIGTERM");
  await daemon.exited;
  daemon = startDaemon();
  await reconnect();
  await observation.reconnect(client);
  assert.equal(observation.actor.status, "PARKED");
  await client.actors.kill(children[1].actor_id);
  await until(() => actor(all), row => row.status === "TERMINATED", "both exits to wake parent");
  await until(() => observation.actor, row => row.status === "TERMINATED", "observed actor terminal status");
  assert.equal(observedEvents.filter(event => event.event_type === "ACTOR_TERMINATED").length, 1);
  await observation.close();
  const allEvents = await events(all);
  const completion = allEvents.find(event => event.event_type === "mock.wait.complete");
  assert.equal(completion.payload.results.length, 2);
  assert.equal(allEvents.filter(event => event.event_type === "MSG_ADMITTED" &&
    event.correlation_id === "wait-all").length, 2);
  console.log("[PASS] wait(all) survives daemon restart and wakes on both durable exits");

  const approvalWorkspace = join(tmp, "approval");
  const approvedFile = join(approvalWorkspace, "approved.txt");
  await mkdir(approvalWorkspace);
  const awaitingApproval = await start("approval-restart", { kind: "approval_restart" }, null, {
    mounts: [{ virtual_path: "/workspace", host_path: approvalWorkspace, mode: "read_write" }],
    grants: [{ resource_pattern: "/fs", actions: ["write"], policy: "ask", constraints: {}, expires_at_ms: null }],
  });
  await until(() => actor(awaitingApproval), row => row.status === "PARKED", "parked approval");
  await assert.rejects(readFile(approvedFile), { code: "ENOENT" });
  const { traps: [originalTrap] } = await client.traps.list(awaitingApproval, "OPEN");
  assert.ok(originalTrap);
  client.close();
  daemon.child.kill("SIGTERM");
  await daemon.exited;
  daemon = startDaemon();
  await reconnect();
  assert.equal((await actor(awaitingApproval)).status, "PARKED");
  const { traps: [restoredTrap] } = await client.traps.list(awaitingApproval, "OPEN");
  assert.equal(restoredTrap?.trap_id, originalTrap.trap_id);
  await assert.rejects(readFile(approvedFile), { code: "ENOENT" });
  const approval = {
    trap_id: restoredTrap.trap_id, decision: "approve", payload: null,
    idempotency_key: "approval-after-restart",
  };
  await client.traps.resolve(approval);
  await assert.rejects(client.traps.resolve(approval), { code: "INVALID_ARGUMENT", message: /already Approved/ });
  await until(() => actor(awaitingApproval), row => row.status === "TERMINATED", "approved write after restart");
  assert.equal(await readFile(approvedFile, "utf8"), "approved");
  assert.equal((await events(awaitingApproval)).filter(e => e.event_type === "mock.approved_after_restart").length, 1);
  console.log("[PASS] pending approval survives restart, resumes one exact operation, and rejects duplicate approval");

  const receiptAny = await start("receipt-any", { kind: "receipt_any" });
  await until(() => actor(receiptAny), row => row.status === "TERMINATED", "already-acknowledged receipt wait(any)");
  const receiptAnyResult = (await events(receiptAny)).find(event => event.event_type === "mock.wait.complete");
  assert.equal(receiptAnyResult.payload.results[0].status, "ACTIVE");
  console.log("[PASS] acknowledged early receipt satisfies wait(any) with trusted sender");

  const receiptAll = await start("receipt-all", { kind: "receipt_all" });
  await until(() => actor(receiptAll), row => row.status === "PARKED", "receipt wait(all) to park");
  const { actors: receiptChildren } = await client.actors.list({ parent_actor_id: receiptAll });
  const receiptChild = receiptChildren.find(child => child.metadata.fixtureRole === "receipt");
  const silentChild = receiptChildren.find(child => child.metadata.fixtureRole === "silent");
  assert.ok(receiptChild && silentChild);
  const originalLease = (await actor(receiptAll)).lease_epoch;
  await client.channels.send({
    actor_id: receiptChild.actor_id, payload: { kind: "receipt", parent: receiptAll, correlation: "task-a", persist: true },
    priority: "normal", idempotency_key: "trigger-real-receipt",
  });
  await until(() => actor(receiptChild.actor_id), row => row.status === "PARKED", "reusable receipt child to park");
  await delay(300);
  assert.equal((await actor(receiptAll)).lease_epoch, originalLease, "wrong and one matching receipt cannot complete wait(all)");
  client.close();
  daemon.child.kill("SIGTERM");
  await daemon.exited;
  daemon = startDaemon();
  await reconnect();
  assert.equal((await actor(receiptAll)).status, "PARKED");
  await client.actors.kill(silentChild.actor_id);
  await until(() => actor(receiptAll), row => row.status === "TERMINATED", "matching receipt and terminal child after restart");
  const receiptAllResult = (await events(receiptAll)).find(event => event.event_type === "mock.wait.complete");
  assert.deepEqual(receiptAllResult.payload.results.map(child => child.status).sort(), ["PARKED", "TERMINATED"]);
  console.log("[PASS] wait(all) combines durable matching receipt and terminal child across daemon restart");

  const cancelWait = await start("wait-cancel", { kind: "wait_cancel" });
  await until(() => actor(cancelWait), row => row.status === "PARKED", "cancel wait to park");
  const { actors: [cancelChild] } = await client.actors.list({ parent_actor_id: cancelWait });
  await until(() => events(cancelChild.actor_id), rows => rows.some(e => e.event_type === "mock.started"), "cooperative child ready");
  await client.actors.cancel(cancelChild.actor_id, "cooperative test");
  await until(() => actor(cancelWait), row => row.status === "TERMINATED", "graceful child cancellation wakes wait");
  assert((await events(cancelChild.actor_id)).some(e => e.event_type === "ACTOR_TERMINATED" && e.payload.reason === "cancelled"));
  assert(!(await events(cancelChild.actor_id)).some(e => e.event_type === "ACTOR_CRASH_BACKOFF"));
  console.log("[PASS] cooperative child exit settles wait and preserves its canonical cancellation reason");

  const cancelPrecedence = await start("cancel-precedence", { kind: "cancel_precedence" });
  await until(() => actor(cancelPrecedence), row => row.status === "PARKED", "cancel race parent to park");
  const { actors: [raceChild] } = await client.actors.list({ parent_actor_id: cancelPrecedence });
  await client.actors.signal(cancelPrecedence, "PAUSE");
  await assert.rejects(client.channels.send({
    actor_id: cancelPrecedence, payload: { kind: "receipt" }, priority: "control",
    idempotency_key: "init:spoof",
  }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(client.channels.send({
    actor_id: cancelPrecedence, payload: { kind: "cancelled" }, priority: "control",
    idempotency_key: "signal_cancel:1",
  }), { code: "INVALID_ARGUMENT" });
  await client.actors.cancel(cancelPrecedence, "durable cancel wins");
  await client.actors.kill(raceChild.actor_id);
  assert.equal((await actor(cancelPrecedence)).status, "PARKED");
  await client.actors.signal(cancelPrecedence, "RESUME");
  await until(() => actor(cancelPrecedence), row => row.status === "TERMINATED", "durable cancellation beats ready child");
  assert((await events(cancelPrecedence)).some(e => e.event_type === "mock.wait.cancel_precedence"));
  console.log("[PASS] authenticated durable parent cancel interrupts a ready wait before any queued receipt");

  const workspace = join(tmp, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "sentinel.txt"), "original");
  const readonlyParent = await start("readonly", { kind: "readonly_parent" }, null, {
    grants: [
      ...grants.map(grant => ({ ...grant, actions: grant.actions.filter(action => action !== "read_entries") })),
      { resource_pattern: "/fs", actions: ["read", "write"], policy: "allow", constraints: {} },
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {} },
    ],
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
  });
  const spawnEntry = await until(() => events(readonlyParent), rows => rows.find(e => e.event_type === "mock.started"), "readonly child spawn");
  const readonlyChild = spawnEntry.find(e => e.event_type === "mock.started").payload.children[0];
  await until(() => actor(readonlyChild), row => row.status === "TERMINATED", "readonly child's direct Kernel checks");
  assert((await events(readonlyChild)).some(e => e.event_type === "mock.readonly_check"));
  assert.equal(await readFile(join(workspace, "sentinel.txt"), "utf8"), "original");
  const outsider = await start("outsider", { kind: "cross_read", target: readonlyChild });
  await until(() => actor(outsider), row => row.status === "TERMINATED", "unauthorized non-parent entries requester");
  assert((await events(outsider)).some(e => e.event_type === "mock.cross_read_denied"));
  await client.actors.kill(readonlyParent);
  console.log("[PASS] readonly child can read but cannot directly write, launch a shell, or change Git config; direct-parent grant and ownership both enforced");

  const inspectParent = await start("inspect-parent", { kind: "inspect_parent" }, null, {
    environment: {
      environment: { kind: "local", id: "local:default" },
      workspace: { roots: [{ path: workspace, mode: "read_write" }], cwd: workspace, alias: "/workspace" },
      profile: "workspace",
      overrides: { network: "proxy", network_hosts: ["registry.npmjs.org"], write_roots: [workspace], deny_read: ["**/.env"] },
    },
    grants: [
      ...grants,
      { resource_pattern: "/fs", actions: ["read", "write"], policy: "allow", constraints: {} },
      { resource_pattern: "/net", actions: ["http"], policy: "allow", constraints: {} },
      { resource_pattern: "/process", actions: ["run"], policy: "allow",
        constraints: { extra: { environment: { network: "allow" } } } },
    ],
  });
  const inspectSpawn = await until(() => events(inspectParent), rows => rows.some(e => e.event_type === "mock.started"), "inspect child spawn");
  const inspectChild = inspectSpawn.find(e => e.event_type === "mock.started").payload.children[0];
  await until(() => actor(inspectChild), row => row.status === "TERMINATED", "inspect child enforces read-only and offline");
  assert((await events(inspectChild)).some(e => e.event_type === "mock.inspect_attenuated"));
  assert.equal(await readFile(join(workspace, "sentinel.txt"), "utf8"), "original");
  await client.actors.kill(inspectParent);
  console.log("[PASS] proxy-enabled dev parent narrows to an offline inspect child without write exceptions");

  const limited = await start("timed", { kind: "budget_tree" }, 3_000);
  async function started(id) {
    return await until(async () => {
      const rows = await events(id);
      return rows.find(event => event.event_type === "mock.started")?.payload;
    }, Boolean, "long-running process");
  }
  const root = await started(limited);
  const [childId] = root.children;
  const child = await started(childId);
  const budget = await client.actors.budget(limited);
  assert.equal(budget.budget.max_wall_time_ms, 3_000);
  await client.actors.cancel(limited, "test cooperative propagation");
  await until(() => events(childId), entries => entries.some(event =>
    event.event_type === "mock.cancel_observed"), "child cooperative cancellation");
  assert.equal((await actor(limited)).status, "ACTIVE");
  assert.equal((await actor(childId)).status, "ACTIVE");
  console.log("[PASS] parent CANCEL reaches the child while both Actors stay active");

  for (const [id, pid] of [[limited, root.pid], [childId, child.pid]]) {
    await until(() => actor(id), row => row.status === "TERMINATED", "wall clock budget");
    await until(() => {
      try { process.kill(pid, 0); return true; }
      catch (error) { if (error.code === "ESRCH") return false; throw error; }
    }, running => !running, "uncooperative harness process to be reaped");
  }
  assert((await events(limited)).some(event => event.event_type === "BUDGET_EXHAUSTED"));
  console.log("[PASS] budget exhaustion durably terminates and reaps the inherited subtree");
} finally {
  client?.close();
  daemon.child.kill("SIGTERM");
  await daemon.exited;
  await rm(tmp, { recursive: true, force: true });
}
