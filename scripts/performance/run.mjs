import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient, readActorSnapshot } from "@duya-ai/client-sdk";
import { ensureKernelDaemon } from "../../packages/client/dist/host/daemon.js";

import { compare, summarize } from "./score.mjs";

const fixture = fileURLToPath(new URL("./actor.mjs", import.meta.url));
const rounds = Number(process.argv[2] ?? 20);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const [, , , output, reference] = process.argv;
const baseline = reference ? JSON.parse(await readFile(reference, "utf8")) : null;
const config = {
  scenario: "cold-actor-v1", durability: "full", transport: "uds",
  node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
  kernel: process.env.DUYA_KERNELD_BIN || "workspace-debug",
};
const samples = [];
async function trial(value) {
  const dataDir = await mkdtemp(join(tmpdir(), "duya-profile-"));
  let daemon, client;
  const sample = { ok: false };
  const start = performance.now();
  let last = start;
  function mark(key) {
    const now = performance.now();
    sample[key] = now - last;
    last = now;
  }
  try {
    daemon = await ensureKernelDaemon({ dataDir, ephemeral: true, durability: "full" });
    mark("hostReady");
    client = await connectClient(daemon.socketPath);
    await client.harnesses.register("profile", {
      type: "command", program: process.execPath, args: [fixture], cwd: null, env: {},
    });
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: "profile" }, mounts: [], grants: [],
      budget: { max_wall_time_ms: 5000 }, idempotency_key: "profile",
    });
    const terminal = Promise.withResolvers();
    const watch = await client.journal.watch({ actor_id, from_seq: 0, include_children: false }, {
      onEvent(event) {
        if (["ACTOR_TERMINATED", "ACTOR_FAILED"].includes(event.event_type)) terminal.resolve(event.event_type);
      },
    });
    mark("setup");
    await client.channels.send({ actor_id, payload: { value }, priority: "normal", idempotency_key: "start" });
    const timer = setTimeout(() => terminal.reject(new Error("Actor timeout")), 6000);
    try {
      assert.equal(await terminal.promise, "ACTOR_TERMINATED");
    } finally {
      clearTimeout(timer);
    }
    mark("execute");
    await watch.unwatch();
    client.close();
    client = await connectClient(daemon.socketPath);
    mark("reconnect");
    const tail = await client.actors.entries({ actor_id, limit: 1 });
    mark("tail");
    assert.equal(tail.entries.length, 1);
    assert.equal(tail.entries[0].entry_seq, 64);
    const snapshot = await readActorSnapshot(client, actor_id);
    mark("snapshot");
    assert.equal(snapshot.actor.status, "TERMINATED");
    assert.equal(snapshot.entries.entries.length, 64);
    for (const { data } of snapshot.entries.entries) {
      assert.equal(data.value, value + 1);
      assert(data.text === "测试".repeat(2048));
    }
    sample.ok = true;
  } catch (error) {
    sample.failure = error instanceof Error ? error.name : "UnknownError";
  } finally {
    sample.total = performance.now() - start;
    client?.close();
    await daemon?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
  return sample;
}
for (let i = 0; i < rounds; i++) samples.push(await trial(i));
const report = { config, samples, summary: summarize(samples) };
if (baseline) report.comparison = compare(report, baseline);
if (output) await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
process.stdout.write(JSON.stringify({ ...report.summary, comparison: report.comparison }, null, 2) + "\n");
if (report.summary.successes !== rounds) process.exitCode = 1;
