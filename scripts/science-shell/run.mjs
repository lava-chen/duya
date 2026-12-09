// Build first: npm run kernel:build && node scripts/build-packages.mjs --target @duya/agent-coding
// Run on Fedora/Linux with bubblewrap and /usr/bin/python3: node scripts/science-shell/run.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const scratch = await mkdtemp(join(tmpdir(), "duya-science-shell-"));
const workspace = join(scratch, "workspace");
const socket = join(scratch, "kernel.sock");
const local = (relative) => fileURLToPath(new URL(relative, import.meta.url));
let client;
let stderr = "";
let daemon;
let exited;

async function waitFor(read, what) {
  for (let i = 0; i < 600; i++) {
    const value = await read();
    if (value) return value;
    if (daemon?.exitCode != null) break;
    await delay(25);
  }
  throw new Error(`Could not observe ${what}:\n${stderr.slice(-12000)}`);
}

async function scenario(mode) {
  const { actor_id: actorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "science-shell-fixture" },
    idempotency_key: `train:${mode}`,
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
    grants: [{ resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {} }],
    environment: {
      environment: { kind: "local", id: "local:default" },
      workspace: { roots: [{ path: workspace, mode: "read_write" }], cwd: workspace, alias: "/workspace" },
      profile: "workspace",
    },
  });
  await client.channels.send({ actor_id: actorId, payload: { mode }, priority: "normal", idempotency_key: "start" });
  const result = await waitFor(async () => {
    const actor = (await client.actors.get(actorId)).actor;
    if (actor.status === "FAILED") throw new Error(`Actor failed for ${mode}:\n${stderr.slice(-12000)}`);
    return (await client.actors.entries({ actor_id: actorId })).entries.find(e => e.kind === "science.result");
  }, mode);
  return result.data;
}

const checkpoint = async name => JSON.parse(await readFile(join(workspace, name), "utf8"));
try {
  await mkdir(workspace);
  await copyFile(local("./train.py"), join(workspace, "train.py"));
  daemon = spawn(local("../../kernel/target/debug/duya-kerneld"), [
    "serve", "--data-dir", join(scratch, "data"), "--socket", socket,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  daemon.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  exited = Promise.race([once(daemon, "exit"), once(daemon, "error")]);
  // Ensure startup errors surface through the bounded wait path.
  exited.catch(err => { stderr += String(err); });
  client = await waitFor(() => connectClient(socket).catch(() => null), "Kernel socket");
  await client.harnesses.register("science-shell-fixture", {
    type: "command", program: process.execPath, args: [local("./worker.mjs")], cwd: null, env: {},
  });

  const clean = await scenario("clean");
  assert.equal(clean.status, "succeeded");
  assert.equal(clean.exitCode, 0);
  const epochs = clean.records.filter(r => r.event === "epoch");
  assert.deepEqual(epochs.map(r => r.epoch), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.ok(epochs.every(e => Number.isFinite(e.train_mse) && Number.isFinite(e.val_mse)));
  assert.ok(epochs.at(-1).val_mse < epochs[0].val_mse / 20);
  const baseline = await checkpoint("clean.json");
  assert.equal(baseline.epoch, 12);
  assert.equal(baseline.val_mse, epochs.at(-1).val_mse);
  // Score the actual checkpoint independently on the held-out odd indices.
  const expectedMse = Array.from({ length: 20 }, (_, k) => {
    const i = -19 + 2 * k;
    const x = i / 20;
    const observed = 1.5 * i / 20 - 0.7 + 0.015 * Math.sin(i);
    return (baseline.weight * x + baseline.bias - observed) ** 2;
  }).reduce((sum, error) => sum + error, 0) / 20;
  assert.ok(Math.abs(expectedMse - baseline.val_mse) < 1e-12);
  console.log(`[PASS] genuine CPU training, live validation at epochs ${clean.liveEpochs.join(",")}; held-out MSE ${epochs[0].val_mse.toFixed(6)} -> ${baseline.val_mse.toFixed(6)}`);

  const failure = await scenario("failure");
  assert.equal(failure.status, "failed");
  assert.equal(failure.exitCode, 23);
  assert.match(failure.stderr, /NON_FINITE_METRIC epoch=4/);
  assert.equal((await checkpoint("failure.json")).epoch, 3);
  assert.ok(!failure.records.some(r => r.event === "completed"));
  console.log("[PASS] injected non-finite metric reported via stderr/exit 23; last good checkpoint remains epoch 3");

  const canceled = await scenario("cancel");
  assert.equal(canceled.status, "cancelled");
  const path = join(workspace, "resumed.json");
  const interrupted = await checkpoint("resumed.json");
  const { mtimeMs } = await stat(path);
  assert.ok(interrupted.epoch >= 3 && interrupted.epoch < 12);
  await delay(750);
  assert.equal((await stat(path)).mtimeMs, mtimeMs);
  assert.deepEqual(await checkpoint("resumed.json"), interrupted);
  const resumed = await scenario("resume");
  assert.equal(resumed.status, "succeeded");
  assert.notEqual(resumed.jobId, canceled.jobId);
  assert.equal(resumed.records[0].resumed_epoch, interrupted.epoch);
  assert.equal(resumed.records.find(r => r.event === "epoch").epoch, interrupted.epoch + 1);
  assert.deepEqual(await checkpoint("resumed.json"), baseline);
  console.log(`[PASS] cancelled at epoch ${interrupted.epoch}, no subsequent checkpoint writes; explicit resume matches uninterrupted training exactly`);
} finally {
  client?.close();
  daemon?.kill("SIGTERM");
  await exited?.catch(() => {});
  await rm(scratch, { recursive: true, force: true });
}
