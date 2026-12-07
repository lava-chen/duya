import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import { startModelProviderServer } from "@duya/ai/provider";

const dataDir = await mkdtemp(path.join(tmpdir(), "duya-compaction-smoke-"));
const socket = path.join(dataDir, "kernel.sock");
const bin = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
const fixture = fileURLToPath(new URL("../../../agents/coding/scripts/fixture-staged-compaction.mjs", import.meta.url));
const daemon = spawn(bin, ["serve", "--data-dir", dataDir, "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
const exited = once(daemon, "exit");
let logs = "";
daemon.stderr.on("data", chunk => { logs += chunk; });
let client;
let provider;
let count = 0;
async function until(read, predicate, label) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  throw Error(label + ": " + logs.slice(-3500));
}
try {
  await until(() => stat(socket).catch(() => null), Boolean, "test kernel");
  client = await connectClient(socket);
  await client.harnesses.register("staged-test", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const providerSocket = path.join(dataDir, "model.sock");
  provider = await startModelProviderServer({
    socketPath: providerSocket,
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture", apiKey: "fixture-only" }],
    fetchImpl: async () => {
      count++;
      return Response.json({ choices: [{ message: { content: "DETACHED SUMMARY" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 6 } });
    },
  });
  await client.resources.registerProvider({
    prefix: "/models/", endpoint: { type: "unix_socket", path: providerSocket }, descriptors: provider.descriptors(),
  });
  const { actor_id: actorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "staged-test" },
    metadata: { protocol: "duya.coding/v1", traits: [] }, mounts: [], idempotency_key: "staged-fixture",
    grants: [{ resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null }],
  });
  const send = (id) => client.channels.send({ actor_id: actorId, payload: { kind: id }, priority: "normal", idempotency_key: id });
  const get = () => client.actors.entries({ actor_id: actorId, limit: 30 });
  let ready = false;
  const subscription = await client.journal.watch({
    actor_id: actorId, from_seq: 0, include_ephemeral: false, include_children: false,
  }, { onEvent: event => { if (event.event_type === "fixture.candidate_staged") ready = true; } });
  await send("start");
  await until(() => ready, Boolean, "detached checkpoint");
  const before = await get();
  assert.equal(before.entries.length, 14);
  assert(!JSON.stringify(before.entries).includes("DETACHED SUMMARY"));
  await send("install");
  const after = await until(get, reply => reply.entries.some(entry => entry.kind === "conversation.compaction"), "installed snapshot");
  const installed = after.entries.find(entry => entry.kind === "conversation.compaction").data;
  assert.equal(installed.summary, "DETACHED SUMMARY");
  assert.equal(installed.delivery, "staged_ready");
  assert(after.entries.some(entry => entry.data?.content?.[0]?.text === "VERBATIM FOLLOW-UP"));
  assert.equal(count, 1);
  await subscription.unwatch();
  console.log("PASS: persisted staging leaves the Kernel conversation head and contents unchanged, then one atomic install retains fresh input.");
} finally {
  client?.close();
  await provider?.close();
  daemon.kill("SIGTERM");
  await exited;
  await rm(dataDir, { recursive: true, force: true });
}
