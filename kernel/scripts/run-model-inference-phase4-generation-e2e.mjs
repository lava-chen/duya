import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";
import { ModelRuntime } from "@duya/ai";
import { Action, Generation, CapabilityRegistry } from "@duya/ai/inference";
import { FileAccountStore } from "../../packages/client/dist/host/account-store.js";
import { TrustedInferenceHost, inferenceGrant } from "../../packages/client/dist/host/model-inference-host.js";
import { createInferenceCallerBoundary } from "../../packages/client/dist/host/model-inference-caller.js";
import { registerHostGeneration, generateForCaller, streamForCaller } from "../../packages/client/dist/host/model-inference-generation.js";

const dir = await mkdtemp(join(tmpdir(), "duya-gen-inference-"));
const socket = join(dir, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/model-inference-phase3.mjs", import.meta.url));
const kerneld = process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url));
const daemon = spawn(kerneld, ["serve", "--data-dir", join(dir, "kernel"), "--socket", socket, "--sandbox", "enforce"],
  { stdio: ["ignore", "ignore", "pipe"] });
const exited = once(daemon, "exit");
let client, external, host;
let received = 0, cancellation;
const mock = createServer(async (incoming, outgoing) => {
  let body = "";
  for await (const chunk of incoming) body += chunk;
  const request = JSON.parse(body);
  assert.equal(incoming.url, "/v1/chat/completions");
  assert.equal(incoming.headers.authorization, "Bearer fixture-only");
  assert.equal(request.model, "probe");
  received++;
  const content = request.messages.at(-1).content;
  const text = Array.isArray(content) ? content[0]?.text : content;
  outgoing.setHeader("Content-Type", "text/event-stream");
  if (text === "redirect") {
    outgoing.writeHead(302, { Location: "/private" });
    outgoing.end();
    return;
  }
  const write = value => outgoing.write(`data: ${JSON.stringify(value)}\n\n`);
  write({ choices: [{ index: 0, delta: { content: "a" } }] });
  if (text === "wait") {
    outgoing.once("close", () => cancellation?.());
    return;
  }
  if (text === "overflow") {
    for (let i = 0; i < 300; i++) write({ choices: [{ index: 0, delta: { content: "b" } }] });
    outgoing.end();
    return;
  }
  write({ choices: [{ index: 0, delta: { content: "b" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2 } });
  outgoing.end("data: [DONE]\n\n");
});
const input = text => ({ messages: [{ role: "user", content: [{ type: "text", text }] }] });

try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  for (let i = 0; i < 150 && !client; i++) {
    try { client = await connectClient(socket); } catch { await delay(20); }
  }
  assert.ok(client);
  external = await connectClient(socket);
  await client.harnesses.register("inference-generation", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const actors = await Promise.all(["a", "b"].map(id =>
    client.actors.spawn({ harness_spec: { type: "template", name: "inference-generation" }, idempotency_key: id,
      grants: [{ resource_pattern: "/models/probe", actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null }] })));
  const actor = actors[0].actor_id, wrongActor = actors[1].actor_id;
  const root = `http://127.0.0.1:${mock.address().port}`;
  const profile = { id: "mock", providerId: "openai-compatible", modelId: "probe", accountId: "test", baseUrlOverride: root + "/v1" };
  const route = { model: { providerId: profile.providerId, modelId: profile.modelId }, profileId: profile.id,
    accountId: profile.accountId, endpoint: profile.baseUrlOverride, capabilityId: Generation.id, revision: "r1" };
  const store = new FileAccountStore(dir);
  await store.modify("test", async () => ({
    meta: { accountId: "test", providerId: profile.providerId, authType: "api_key", label: "Fixture",
      endpointOrigin: root, endpointBaseUrl: profile.baseUrlOverride, status: "ready" },
    credential: { type: "api_key", key: "fixture-only" },
  }));
  const registry = new CapabilityRegistry();
  const runtime = new ModelRuntime(store, { capabilityRegistry: registry });
  host = new TrustedInferenceHost(client, runtime);
  const boundary = createInferenceCallerBoundary(host);
  registerHostGeneration(registry, runtime, route, profile);
  const legacyGrant = (await client.resources.grants(actor)).grants[0].grant_id;
  const legacy = boundary.bind({ actorId: actor, grantId: legacyGrant }, route);
  await assert.rejects(generateForCaller(boundary, legacy, input("no")));
  const { grant_id: grantId } = await client.resources.grant(actor, {
    ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: null,
  });
  const valid = boundary.bind({ actorId: actor, grantId }, route);
  const swapped = boundary.bind({ actorId: wrongActor, grantId }, route);
  await assert.rejects(generateForCaller(boundary, swapped, input("no")));
  await assert.rejects(generateForCaller(boundary, JSON.parse(JSON.stringify(valid)), input("no")));
  await assert.rejects(boundary.open(valid, Action));
  assert.equal(received, 0);

  profile.baseUrlOverride = root + "/wrong-after-registration";
  const aggregateStart = performance.now();
  const result = await generateForCaller(boundary, valid, input("single"));
  const aggregateMs = performance.now() - aggregateStart;
  assert.equal(result.type, "result");
  assert.equal(result.result.content[0].text, "ab");
  assert.equal(received, 1);
  const events = [];
  const streamStart = performance.now();
  let firstDeltaMs;
  for await (const event of streamForCaller(boundary, valid, input("stream"))) {
    if (firstDeltaMs === undefined && event.type === "delta") firstDeltaMs = performance.now() - streamStart;
    events.push(event);
  }
  assert.deepEqual(events.map(e => e.type), ["delta", "delta", "result"]);
  assert.equal(received, 2);
  await assert.rejects(generateForCaller(boundary, valid, input("redirect")));
  assert.equal(received, 3);

  const overrun = streamForCaller(boundary, valid, input("overflow"))[Symbol.asyncIterator]();
  assert.equal((await overrun.next()).value.type, "delta");
  await delay(20);
  await assert.rejects(overrun.next(), /bounded output queue/);
  assert.equal(received, 4);

  // The authenticated owner connection may close independently of Kernel grant revocation.
  const unbound = boundary.bind({ actorId: actor, grantId }, route);
  const localStream = streamForCaller(boundary, unbound, input("wait"))[Symbol.asyncIterator]();
  assert.equal((await localStream.next()).value.type, "delta");
  const localClose = new Promise(resolve => { cancellation = resolve; });
  boundary.unbind(unbound);
  assert.equal((await localStream.next()).value.type, "cancelled");
  await localClose;
  await assert.rejects(generateForCaller(boundary, unbound, input("not replayed")));
  assert.equal(received, 5);

  const stream = streamForCaller(boundary, valid, input("wait"))[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, "delta");
  const closed = new Promise(resolve => { cancellation = resolve; });
  const next = stream.next();
  const revokeStart = performance.now();
  await external.resources.revoke(actor, grantId);
  assert.equal((await next).value.type, "cancelled");
  assert.ok((await stream.next()).done);
  let timer;
  try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("socket not closed")), 2000); })]); }
  finally { clearTimeout(timer); }
  const revokeToLocalMockSocketMs = performance.now() - revokeStart;
  console.log(JSON.stringify({ aggregateMs, firstDeltaMs, revokeToLocalMockSocketMs }));
  await assert.rejects(generateForCaller(boundary, valid, input("no replay")));
  boundary.unbind(valid);
  assert.equal(received, 6);

  // Try the existing connection-bound provider mechanism rather than relaxing UDS identity.
  const prefix = "/ext/inference-ingress-probe/";
  const resource = prefix + "generate";
  await client.resources.registerProvider({ prefix, endpoint: { type: "current_connection" },
    descriptors: [{ resource, action: "probe", args_schema: {}, result_schema: {}, side_effect: false, fast_path: false }],
    disconnect_with_owner: true });
  const ingressFixture = fileURLToPath(new URL("./fixtures/model-inference-current-connection.mjs", import.meta.url));
  await client.harnesses.register("inference-ingress-probe", { type: "command", program: process.execPath,
    args: [ingressFixture], cwd: null, env: {} });
  const { actor_id: ingressActor } = await client.actors.spawn({
    harness_spec: { type: "template", name: "inference-ingress-probe" }, idempotency_key: "reverse",
    grants: [{ resource_pattern: resource, actions: ["probe"], constraints: {}, policy: "allow", expires_at_ms: null }],
  });
  await client.channels.send({ actor_id: ingressActor, payload: {}, priority: "normal", idempotency_key: "kick-off" });
  let ingress;
  for (let i = 0; i < 100 && !ingress; i++) {
    ingress = (await client.actors.entries({ actor_id: ingressActor })).entries.find(entry => entry.kind === "inference-ingress.probe");
    if (!ingress) await delay(20);
  }
  assert.equal(ingress?.data.code, "DRIVER_ERROR");
  assert.match(ingress.data.message, /no active reverse dispatcher/);
  console.log("[PASS] real Harness hello + invoke: current_connection registers but has no reverse dispatcher");
  console.log("[PASS] real Kernel authority + opaque Host caller + Generation existing adapter aggregate/stream/redirect/revoke via actual localhost SSE");
} finally {
  host?.close(); client?.close(); external?.close();
  mock.closeAllConnections();
  mock.close();
  daemon.kill("SIGTERM");
  await exited;
  await rm(dir, { recursive: true, force: true });
}
