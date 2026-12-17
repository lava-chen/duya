import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient, connectWsClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";
import { ModelRuntime } from "@duya/ai";
import { CapabilityRegistry, Decision, DecisionBatch, Generation, Realtime } from "@duya/ai/inference";
import { mountInferenceIngress, inferenceGrant, TrustedInferenceHost } from "@duya/client/host";

const scratch = await mkdtemp(join(tmpdir(), "duya-ingress-"));
const socket = join(scratch, "kernel.sock");
const port = await new Promise(resolve => {
  const listener = createServer().listen(0, "127.0.0.1", () => {
    const { port } = listener.address();
    listener.close(() => resolve(port));
  });
});
const daemon = spawn(process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url)),
 ["serve", "--data-dir", join(scratch, "kernel"), "--socket", socket, "--sandbox", "enforce", "--ws-listen", `127.0.0.1:${port}`],
 { stdio: ["ignore", "ignore", "pipe"] });
const exited = once(daemon, "exit");
let errLog = "";
daemon.stderr.on("data", data => { errLog = (errLog + data).slice(-5000); });
let client, ws, host, ingress;
const until = async (poll, label) => {
  const deadline = performance.now() + 5000;
  for (;;) {
    const result = await poll();
    if (result) return result;
    if (performance.now() >= deadline) throw new Error(`Timeout waiting for ${label}\n${errLog}`);
    await delay(15);
  }
};
try {
  client = await until(async () => { try { return await connectClient(socket); } catch { return null; } }, "kernel socket");
  ws = await until(async () => {
    try { return await connectWsClient(`ws://127.0.0.1:${port}`); } catch { return null; }
  }, "renderer control");
  const route = { profileId: "synthetic-live", model: { providerId: "test", modelId: "live" },
    accountId: "synthetic", capabilityId: Realtime.id, endpoint: "https://example.invalid/live", revision: "r1" };
  const gen = { ...route, profileId: "synthetic-generate", capabilityId: Generation.id };
  const resource = inferenceGrant(route).resource_pattern;
  const genResource = inferenceGrant(gen).resource_pattern;
  const registry = new CapabilityRegistry();
  let opened = 0, closed = 0, upstreamReads = 0;
  registry.register(Realtime, route, () => ({
    async open(request) {
      opened++;
      if (request.instructions === "slow-fixture") await delay(750);
      let waiter;
      return {
        capabilities: { audioInputHz: 16000, audioOutputHz: 16000, maxFrameRate: 1, frameMode: "image-item",
          textInput: true, serverInterruption: false, manualInterruption: false, resumption: false, tools: false },
        async send(input) { waiter?.({ done: false, value: { type: "text", source: "model", text: "echo:" + input.text } }); },
        events() { return {
          [Symbol.asyncIterator]() { return this; },
          next: () => { upstreamReads++; return new Promise(resolve => { waiter = resolve; }); },
        }; },
        async close() { closed++; waiter?.({ done: true }); },
        usage() { return undefined; },
      };
    },
  }));
  registry.register(Generation, gen, () => ({
    async generate(request) { return { type: "result", result: { content: request.messages[0].content,
      model: "fixture", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } } }; },
    async *stream() { throw new Error("Not used"); },
  }));
  const store = { read: async () => undefined, modify: async () => undefined, delete: async () => {} };
  const decisionProfile = { id: "synthetic-jev", accountId: "synthetic-or", providerId: "openrouter", modelId: "typesafe/jev-1.14" };
  const decision = { profileId: decisionProfile.id,
    model: { providerId: decisionProfile.providerId, modelId: decisionProfile.modelId },
    accountId: decisionProfile.accountId, capabilityId: DecisionBatch.id,
    endpoint: "https://openrouter.ai/api/v1/decisions", revision: "r1" };
  const decisionV1 = { ...decision, capabilityId: Decision.id };
  const decisionResource = inferenceGrant(decision).resource_pattern;
  let decisionRequests = 0;
  const runtime = new ModelRuntime({ ...store, read: async id => id === decisionProfile.accountId ? {
    meta: { accountId: id, providerId: "openrouter", label: "Synthetic QA", authType: "api_key", status: "ready" },
    credential: { type: "api_key", key: "fixture-only" },
  } : undefined }, { capabilityRegistry: registry });
  runtime.registerDecisionBatchRoute(decisionProfile, decision, { fetch: async (url, init) => {
    decisionRequests++;
    assert.equal(url, decision.endpoint);
    assert.equal(JSON.parse(init.body).questions.finished.type, "noul");
    return Response.json({ model: decisionProfile.modelId, id: "decision-fixture",
      answers: { finished: { type: "noul", noul: 0.92 } } });
  } });
  host = new TrustedInferenceHost(client, runtime);
  const baseMount = { prefix: "/ext/model-inference/", endpoint: { type: "current_connection" },
    descriptors: [{ resource, action: "open_model_inference", args_schema: {}, result_schema: {}, side_effect: false, fast_path: false }] };
  await assert.rejects(ws.call("resources.register_inference_host", baseMount), { code: "UNAUTHORIZED" });
  await assert.rejects(ws.resources.registerProvider(baseMount));
  await assert.rejects(client.resources.registerProvider(baseMount));
  await assert.rejects(client.call("resources.register_inference_host", { ...baseMount, descriptors: [{ ...baseMount.descriptors[0], side_effect: true }] }));

  const fixture = fileURLToPath(new URL("./fixtures/model-inference-ingress.mjs", import.meta.url));
  await client.harnesses.register("model-inference-ingress", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  ingress = await mountInferenceIngress({ kernelSocket: socket, kernel: client, host, routes: [route, gen, decision] });
  await assert.rejects(ws.resources.unregisterProvider(baseMount.prefix));
  const send = (actor, payload, id) => client.channels.send({ actor_id: actor, payload, priority: "normal", idempotency_key: id });
  const spawnActor = async (key, payload, grantRoute) => {
    const reply = await client.actors.spawn({ harness_spec: { type: "template", name: "model-inference-ingress" },
      idempotency_key: key, grants: (Array.isArray(grantRoute) ? grantRoute : grantRoute ? [grantRoute] : []).map(granted => ({
        ...inferenceGrant(granted), policy: "allow", constraints: {}, expires_at_ms: null,
      })) });
    await send(reply.actor_id, payload, key);
    return reply.actor_id;
  };
  const entry = (actor, kind) => until(async () => {
    const entries = (await client.actors.entries({ actor_id: actor })).entries;
    return entries.find(e => e.kind === kind || e.kind === "fixture.failed")?.data;
  }, kind);
  const hreg = await spawnActor("hreg", { kind: "register" });
  assert.ok((await entry(hreg, "fixture.result")).error);
  const wrong = await spawnActor("legacy", { resource, args: { op: "open" } });
  assert.ok((await entry(wrong, "fixture.result")).error);
  const fake = await spawnActor("fake", { resource, args: { op: "open", actor_id: "forged" } }, route);
  assert.ok((await entry(fake, "fixture.result")).error);
  const duplicate = await client.actors.spawn({ harness_spec: { type: "template", name: "model-inference-ingress" },
    idempotency_key: "duplicate", grants: [{ ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: null }] });
  await client.resources.grant(duplicate.actor_id, { ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: null });
  await send(duplicate.actor_id, { resource, args: { op: "open" } }, "duplicate");
  assert.ok((await entry(duplicate.actor_id, "fixture.result")).error);
  const generation = await spawnActor("gen", { resource: genResource, args: { op: "generate",
    request: { messages: [{ role: "user", content: [{ type: "text", text: "synthetic" }] }] } } }, gen);
  assert.equal((await entry(generation, "fixture.result")).output.result.content[0].text, "synthetic");

  const decisionRequest = { state: { kind: "text", text: "synthetic" },
    questions: [{ id: "finished", kind: "predicate", instructions: "Is the fixture complete?" }] };
  const decisionPayload = { resource: decisionResource, args: { op: "decide_batch", request: decisionRequest } };
  const answered = await spawnActor("decision-authorized", decisionPayload, decision);
  const receipt = await entry(answered, "fixture.result");
  assert.equal(receipt.output?.answers?.[0]?.answer?.kind, "predicate", JSON.stringify(receipt));
  for (const [key, payload, grant] of [
    ["decision-with-generation-grant", decisionPayload, gen],
    ["decision-with-v1-grant", decisionPayload, decisionV1],
    ["decision-no-grant", decisionPayload, undefined],
    ["decision-forged-caller", { ...decisionPayload, args: { ...decisionPayload.args, actor_id: answered } }, decision],
    ["decision-invalid-question", { ...decisionPayload, args: { op: "decide_batch", request: {
      ...decisionRequest, questions: [decisionRequest.questions[0], decisionRequest.questions[0]],
    } } }, decision],
  ]) {
    const rejected = await spawnActor(key, payload, grant);
    assert.ok((await entry(rejected, "fixture.result")).error, key);
  }
  assert.equal(decisionRequests, 1, "unauthorized or invalid calls must never reach the provider");
  console.log("[PASS] Decision@2: genuine Kernel and Host; simulated provider transport; exact grant and malformed request");

  const actor = await spawnActor("owner", { kind: "owner", resource }, [route, gen]);
  const ready = await entry(actor, "fixture.ready");
  assert.ok(ready.open?.output.session_id, JSON.stringify(ready));
  assert.deepEqual(ready.idle.output, { done: false });
  assert.equal(ready.received.output.event.text, "echo:hi");
  assert.equal(upstreamReads, 1, "idle poll must not start a second upstream read");
  const session_id = ready.open.output.session_id;
  const outsider = await spawnActor("outsider", { resource, args: { op: "close", session_id } }, route);
  assert.ok((await entry(outsider, "fixture.result")).error);
  const { grants } = await client.resources.grants(actor);
  await client.resources.revoke(actor, grants.find(g => g.resource_pattern === resource).grant_id);
  await until(() => closed === 1, "provider close after revoke");
  await send(actor, {}, "finish");
  assert.ok((await entry(actor, "fixture.revoked")).error);

  const cancelled = await spawnActor("cancel-generation", { kind: "owner", resource }, route);
  const cancelledReady = await entry(cancelled, "fixture.ready");
  const beforeCancel = (await client.actors.get(cancelled)).actor;
  await client.actors.cancel(cancelled);
  await until(() => closed === 2, "provider close after actor cancel generation");
  await send(cancelled, { kind: "replay", resource, args: { op: "close", session_id: cancelledReady.open.output.session_id } }, "old-generation");
  assert.ok((await entry(cancelled, "fixture.result")).error);
  const afterCancel = (await client.actors.get(cancelled)).actor;
  assert.ok(afterCancel.lease_epoch > beforeCancel.lease_epoch);
  assert.ok(afterCancel.cancel_gen > beforeCancel.cancel_gen);

  const slow = await spawnActor("slow", { kind: "cancel-open", resource }, route);
  assert.equal((await entry(slow, "fixture.result")).error, "CANCELLED");
  await until(() => closed === 3, "late session cleaned after cancellation");
  const next = await spawnActor("owner2", { kind: "owner", resource }, route);
  await entry(next, "fixture.ready");
  ingress.close();
  await until(() => closed === 4, "provider close after owner disconnect");
  await until(async () => !(await client.resources.list(baseMount.prefix)).resources.length, "unmount after owner disconnect");
  await send(next, {}, "finish2");
  assert.ok((await entry(next, "fixture.revoked")).error);
  assert.equal(opened, 4);
  console.log("[PASS] actual sandboxed Harness→Kernel→protected Host reverse channel→ModelRuntime: Generate + persistent Realtime; origin, idle read, isolation, revoke, disconnect");
} finally {
  ingress?.close(); host?.close(); ws?.close(); client?.close();
  daemon.kill("SIGTERM"); await exited;
  await rm(scratch, { recursive: true, force: true });
}
