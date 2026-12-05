import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";
import { DuyaSessionClient } from "../../packages/client/dist/core/session.js";

const tmp = await mkdtemp(join(tmpdir(), "duya-tree-"));
const socket = join(tmp, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/tree-observer.mjs", import.meta.url));
let stderr = "";
const daemon = spawn(fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url)), [
  "serve", "--data-dir", join(tmp, "data"), "--socket", socket, "--sandbox", "disabled",
], { stdio: ["ignore", "ignore", "pipe"] });
const exited = new Promise(resolve => daemon.once("exit", resolve));
daemon.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
async function until(read, predicate, description) {
  for (let i = 0; i < 500; i++) {
    const result = await read();
    if (predicate(result)) return result;
    await delay(20);
  }
  throw new Error(`Timed out: ${description}\n${stderr}`);
}
let client;
let observation;
try {
  client = await until(async () => {
    try { return await connectClient(socket); } catch { return null; }
  }, Boolean, "socket");
  await client.harnesses.register("tree-observer", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const { actor_id: root } = await client.actors.spawn({
    harness_spec: { type: "template", name: "tree-observer" }, mounts: [{ virtual_path: "/workspace", host_path: tmp, mode: "read_write" }],
    grants: [
      { resource_pattern: "/actors", actions: ["spawn"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {}, expires_at_ms: null },
    ],
    budget: { max_input_tokens: 1000 }, idempotency_key: "root",
  });
  observation = await new DuyaSessionClient(client).openSession(root);
  await client.channels.send({ actor_id: root, payload: { kind: "root" }, priority: "normal", idempotency_key: "start" });
  await until(() => observation.store.getSnapshot().actorTree, snap => snap?.pendingTraps.length === 2, "child traps");
  const snapshot = observation.store.getSnapshot().actorTree;
  assert.equal(Object.keys(snapshot.nodes).length, 3);
  assert.equal(snapshot.budget.max_input_tokens, 1000);
  assert.ok(snapshot.usage.invocations > 0);
  assert.equal(snapshot.usage.invocations, Object.values(snapshot.nodes).reduce((n, node) => n + node.actor.usage.invocations, 0));
  const firstPage = (await client.actors.list({ parent_actor_id: root, limit: 1 })).actors;
  const secondPage = (await client.actors.list({ parent_actor_id: root, limit: 1,
    before_created_at_ms: firstPage[0].created_at_ms, before_actor_id: firstPage[0].actor_id })).actors;
  assert.equal(firstPage.length, 1);
  assert.equal(secondPage.length, 1);
  assert.notEqual(firstPage[0].actor_id, secondPage[0].actor_id);
  const ids = snapshot.pendingTraps.map(trap => trap.trap_id);
  client.close();
  client = await connectClient(socket);
  await observation.resync(client);
  const restored = observation.store.getSnapshot().actorTree;
  assert.deepEqual(Object.keys(restored.nodes).sort(), Object.keys(snapshot.nodes).sort());
  assert.deepEqual(restored.usage, snapshot.usage);
  assert.deepEqual(restored.budget, snapshot.budget);
  assert.deepEqual(new Set(observation.store.getSnapshot().pendingTraps.map(trap => trap.trap_id)), new Set(ids));
  await observation.approveTrap(ids[0]);
  await observation.denyTrap(ids[1]);
  await until(() => observation.store.getSnapshot(), snap => snap.pendingTraps.length === 0, "resolved child traps");
  process.stdout.write("[PASS] neutral actor tree, budget, reconnect and cross-node approve/deny\n");
} finally {
  await observation?.close().catch(() => {});
  client?.close();
  daemon.kill("SIGTERM");
  await exited;
  await rm(tmp, { recursive: true, force: true });
}
