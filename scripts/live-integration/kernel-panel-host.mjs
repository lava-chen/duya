// Launched only by tests/kernel_panel.rs, which owns the temporary panel and socket.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import { activateLivePlugin } from "../../agents/live/dist/plugin.js";

const [, , dir, descriptorJson] = process.argv;
const socket = join(dir, "kernel.sock");
const kernel = spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld", import.meta.url)),
  ["serve", "--socket", socket, "--data-dir", join(dir, "data"), "--sandbox", "enforce"],
  { stdio: ["ignore", "ignore", "inherit"] });
let client, plugin;
const exited = once(kernel, "exit");
const prefix = "/ext/desktop/";
const grant = (name, ...actions) => ({
  resource_pattern: prefix + name, actions, policy: "allow", constraints: {}, expires_at_ms: null,
});

async function until(label, fn) {
  const deadline = performance.now() + 10_000;
  do {
    if (kernel.exitCode !== null) throw new Error("Kernel exited while waiting for " + label);
    const result = await fn();
    if (result) return result;
    await delay(20);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

try {
  client = await until("Kernel", () => connectClient(socket).catch(() => null));
  plugin = await activateLivePlugin({
    startNativeProvider: async () => ({ descriptors: JSON.parse(descriptorJson), async close() {} }),
    registerProvider: args => client.resources.registerProvider(args),
    unregisterProvider: path => client.resources.unregisterProvider(path),
  }, { socketPath: join(dir, "panel.sock") });
  const { actor_id } = await client.actors.spawn({
    harness_spec: { type: "command", program: process.execPath,
      args: [fileURLToPath(new URL("../../agents/live/test/kernel-panel-actor.mjs", import.meta.url))], env: {} },
    idempotency_key: "synthetic-panel", mounts: [],
    grants: [grant("observe", "snapshot"), grant("session", "acquire", "release"), grant("semantic", "execute")],
  });
  async function phase(kind) {
    await client.channels.send({ actor_id, priority: "normal", idempotency_key: kind, payload: { kind } });
    const entry = await until(kind, async () => (await client.actors.entries({ actor_id })).entries
      .find(e => e.kind === kind || e.kind === "panel.failure"));
    assert.equal(entry.kind, kind, JSON.stringify(entry.data));
    return entry.data;
  }
  assert.deepEqual(await phase("panel.click"), { verified: true, staleRejected: true });
  const { grants } = await client.resources.grants(actor_id);
  for (const name of ["semantic", "observe"]) {
    const target = grants.find(g => g.resource_pattern === prefix + name);
    await client.resources.revoke(actor_id, target.grant_id);
  }
  assert.deepEqual(await phase("panel.revoked"), { click: "CAPABILITY_DENIED", read: "CAPABILITY_DENIED" });
  console.log("PASS: Kernel + Live + native ProviderServer: rejected stale fence, verified synthetic panel change, denied click and snapshot after revoke.");
} finally {
  try { await plugin?.close(); } finally {
    client?.close();
    kernel.kill("SIGTERM");
    await exited;
  }
}
