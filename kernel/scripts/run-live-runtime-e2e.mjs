import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { connectClient } from "@duya-ai/client-sdk";
import { ModelRuntime } from "@duya/ai";
import { CapabilityRegistry, Generation, Realtime } from "@duya/ai/inference";
import { inferenceGrant, mountInferenceIngress, TrustedInferenceHost } from "@duya/client/host";

const dir = await mkdtemp(join(tmpdir(), "duya-live-runtime-"));
const socket = join(dir, "kernel.sock");
const daemon = spawn(process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url)),
  ["serve", "--socket", socket, "--data-dir", dir, "--sandbox", "enforce"],
  { stdio: ["ignore", "ignore", "pipe"] });
const exited = once(daemon, "exit");
let log = "";
daemon.stderr.on("data", chunk => { log = (log + chunk).slice(-5000); });
let client, host, ingress;

async function until(fn) {
  const deadline = performance.now() + 7000;
  while (performance.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(15);
  }
  throw new Error("Timed out waiting for Live result\n" + log);
}

try {
  client = await until(async () => {
    try { return await connectClient(socket); } catch { return null; }
  });
  const registry = new CapabilityRegistry();
  const realtime = { model: { providerId: "fixture", modelId: "live" }, profileId: "live",
    endpoint: "https://example.invalid/realtime", revision: "1", capabilityId: Realtime.id, accountId: "test" };
  const generation = { ...realtime, profileId: "standard", endpoint: "https://example.invalid/generate", capabilityId: Generation.id };
  let closed = 0;
  registry.register(Realtime, realtime, () => ({ async open() {
    let deliver, nextEvent, ended = false;
    const media = new Set();
    return {
      capabilities: { audioInputHz: 16000, audioOutputHz: 16000, maxFrameRate: 1,
        frameMode: "image-item", textInput: true, serverInterruption: false, manualInterruption: false,
        resumption: false, tools: false },
      async send(input) {
        if (input.type === "audio" || input.type === "frame") {
          const bytes = input.type === "frame" ? input.bytes : input.pcm16le;
          assert.deepEqual([...bytes], input.type === "frame" ? [255,216,1,255,217] : [1,0,2,0]);
          media.add(input.type);
          return;
        }
        assert.equal(input.type, "text");
        assert.deepEqual([...media].sort(), ["audio","frame"]);
        const value = { type: "text", source: "model", text: "realtime:" + input.text };
        if (deliver) { deliver({ done:false, value }); deliver = undefined; }
        else nextEvent = value;
      },
      events() { return { next() {
        if (ended) return Promise.resolve({done:true});
        if (nextEvent) { const value = nextEvent; nextEvent = undefined; return Promise.resolve({done:false,value}); }
        return new Promise(resolve => { deliver = resolve; });
      }, [Symbol.asyncIterator]() { return this; } }; },
      async close() { if (!ended) { ended = true; closed++; }; deliver?.({done:true}); },
      usage() { return undefined; },
    };
  } }));
  registry.register(Generation, generation, () => ({ async generate(request) {
    return { type: "result", result: { model: "fixture", stopReason: "end_turn",
      content: [{ type: "text", text: "generation:" + request.messages[0].content[0].text }],
      usage: { inputTokens: 0, outputTokens: 0 } } };
  }, async *stream() { throw new Error("Not used"); } }));
  host = new TrustedInferenceHost(client, new ModelRuntime({ read: async () => undefined }, { capabilityRegistry: registry }));
  ingress = await mountInferenceIngress({ kernelSocket: socket, kernel: client, host, routes: [realtime, generation] });
  await client.harnesses.register("live-runtime-fixture", { type: "command", program: process.execPath,
    args: [fileURLToPath(new URL("../../agents/live/test/kernel-runtime-harness.mjs", import.meta.url))], env: {}, cwd: null });

  for (const mode of ["standard", "realtime", "hybrid"]) {
    const grants = (mode === "standard" ? [generation] : mode === "realtime" ? [realtime] : [realtime, generation])
      .map(route => ({ ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: null }));
    const { actor_id } = await client.actors.spawn({ harness_spec: { type: "template", name: "live-runtime-fixture" },
      idempotency_key: mode, grants });
    await client.channels.send({ actor_id, priority: "normal", idempotency_key: mode, payload: { mode,
      realtimeResource: inferenceGrant(realtime).resource_pattern, generationResource: inferenceGrant(generation).resource_pattern } });
    const entry = await until(async () => (await client.actors.entries({actor_id})).entries.find(x => x.kind === "fixture.live.result" || x.kind === "fixture.live.failure"));
    assert.equal(entry.kind, "fixture.live.result", JSON.stringify(entry.data));
    assert.equal(entry.data.observed, (mode === "standard" ? "generation" : "realtime") + ":hello");
    assert.equal(entry.data.hasDesktopLease, false);
    if (mode === "hybrid") assert.equal(entry.data.planned.result.content[0].text, "generation:plan");
    console.log("[PASS] actual Live harness " + mode + " via Kernel-bound runtime (provider fixture; no desktop capture)");
  }
  await until(() => closed === 2);
} finally {
  ingress?.close(); host?.close(); client?.close();
  daemon.kill("SIGTERM"); await exited;
  await rm(dir, { recursive: true, force: true });
}
