import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
  { resource_pattern: "/actors/*", actions: ["wait", "cancel", "kill", "send"], policy: "allow", constraints: {}, expires_at_ms: null },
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
  async function start(key, payload, maxWallTimeMs = null) {
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: "fixture" }, grants, mounts: [],
      budget: { max_wall_time_ms: maxWallTimeMs }, idempotency_key: key,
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
