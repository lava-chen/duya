import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const tmp = await mkdtemp(join(tmpdir(), "duya-revoke-"));
const socket = join(tmp, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/grant-revocation.mjs", import.meta.url));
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
try {
  client = await until(async () => {
    try { return await connectClient(socket); } catch { return null; }
  }, Boolean, "socket");
  await client.harnesses.register("grant-revocation", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const { actor_id: root } = await client.actors.spawn({
    harness_spec: { type: "template", name: "grant-revocation" },
    idempotency_key: "root",
    mounts: [{ virtual_path: "/workspace", host_path: tmp, mode: "read_write" }],
    grants: [
      { resource_pattern: "/actors", actions: ["spawn"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/fs", actions: ["write"], policy: "allow", constraints: {}, expires_at_ms: null },
    ],
  });
  await client.channels.send({ actor_id: root, payload: { kind: "root" }, priority: "normal", idempotency_key: "start" });
  const { actors: [child] } = await until(() => client.actors.list({ parent_actor_id: root }), value => value.actors.length === 1, "child");
  const { actors: workers } = await until(() => client.actors.list({ parent_actor_id: child.actor_id }), value => value.actors.length === 2, "grandchildren");
  const open = await Promise.all(workers.map(({ actor_id }) => until(() => client.traps.list(actor_id, "OPEN"), value => value.traps.length === 1, "open permission trap")));
  await until(async () => Promise.all(workers.map(({ actor_id }) => client.actors.get(actor_id))), value => value.some(({ actor }) => actor.status === "PARKED"), "parked approval");
  const { grants } = await client.resources.grants(root);
  const writeId = grants.find(grant => grant.resource_pattern === "/fs").grant_id;
  assert.deepEqual(await client.resources.revoke(root, writeId), { revoked: true });
  assert.deepEqual(await client.resources.revoke(root, writeId), { revoked: false });
  for (const { traps: [trap] } of open) {
    await assert.rejects(client.traps.approve(trap.trap_id), /already Denied/i);
  }
  for (const { actor_id } of [child, ...workers]) {
    const { grants } = await client.resources.grants(actor_id);
    assert.ok(grants.find(grant => grant.resource_pattern === "/fs").revoked_at_ms);
    if (actor_id === child.actor_id) {
      assert.equal(grants.find(grant => grant.resource_pattern === "/actors").revoked_at_ms ?? null, null);
    }
  }
  const codes = await Promise.all(workers.map(async ({ actor_id }) => {
    const { entries } = await until(() => client.actors.entries({ actor_id }), value => value.entries.length > 0, "worker resumed");
    return entries.find(entry => entry.kind === "revocation.result")?.data?.code;
  }));
  assert.deepEqual(codes.sort(), ["CAPABILITY_DENIED", "TRAP_DENIED"]);
  assert.equal((await readdir(tmp)).some(path => path.endsWith(".txt")), false);
  process.stdout.write("[PASS] runtime revoke reaches grandchildren, rejects late approvals, resumes waiting and parked actors, preserves unrelated grants\n");
} finally {
  client?.close();
  daemon.kill("SIGTERM");
  await exited;
  await rm(tmp, { recursive: true, force: true });
}
