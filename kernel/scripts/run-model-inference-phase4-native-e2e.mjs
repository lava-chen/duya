import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";
import { ModelRuntime } from "@duya/ai";
import { CapabilityRegistry, Decision, Realtime } from "@duya/ai/inference";
import {
  GEMINI_LIVE_WEBSOCKET_ENDPOINT, OPENAI_REALTIME_WEBSOCKET_ENDPOINT,
} from "@duya/ai/realtime";
import { createInferenceCallerBoundary } from "../../packages/client/dist/host/model-inference-caller.js";
import { TrustedInferenceHost, inferenceGrant } from "../../packages/client/dist/host/model-inference-host.js";
import {
  firstPartyInferenceEndpoint, registerHostRealtime, openRealtimeForCaller, registerHostDecision, decideForCaller,
} from "../../packages/client/dist/host/model-inference-realtime.js";

const dir = await mkdtemp(join(tmpdir(), "duya-native-inference-"));
const socket = join(dir, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/model-inference-phase3.mjs", import.meta.url));
const kerneld = process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url));
const daemon = spawn(kerneld, ["serve", "--data-dir", join(dir, "kernel"), "--socket", socket, "--sandbox", "enforce"],
  { stdio: ["ignore", "ignore", "pipe"] });
const exited = once(daemon, "exit");
const origFetch = globalThis.fetch, origWebSocket = globalThis.WebSocket;
let client, external, host, stderr = "", decisionRequests = 0;
daemon.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-4000); });
const transports = [];
const checkpoints = [];
const testCredential = "fixture-value-never-sent";
const options = ["openai", "google"].map(id => ({
  meta: { accountId: id, providerId: id, authType: "api_key", label: "Fixture", status: "ready" },
  credential: { type: "api_key", key: testCredential },
}));
const decisionInput = {
  input: "Synthetic: return the first label.",
  question: { name: "label", instructions: "Pick one label", choices: [{ value: "a" }, { value: "b" }] },
};

try {
  // The real first-party adapters run unchanged. Network stops here at two local
  // programmatic transports; no account configuration files or live APIs are touched.
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    bufferedAmount = 0;
    closed = 0;
    sent = [];
    constructor(address, headers) {
      super();
      const url = new URL(address);
      const params = url.searchParams;
      this.provider = params.has("model") ? "openai" : "google";
      if (this.provider === "openai") {
        assert.equal(params.get("model"), "gpt-realtime-2.1");
        assert.equal(headers.headers.Authorization, `Bearer ${testCredential}`);
      } else {
        assert.equal(params.get("key"), testCredential);
      }
      url.search = "";
      assert.equal(url.href, this.provider === "openai" ? OPENAI_REALTIME_WEBSOCKET_ENDPOINT : GEMINI_LIVE_WEBSOCKET_ENDPOINT);
      transports.push(this);
      setImmediate(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this.receive(this.provider === "openai" ? { type: "session.updated" } : { setupComplete: {} });
      });
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    receive(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
    close() { this.closed++; this.readyState = 3; }
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/decisions");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, `Bearer ${testCredential}`);
    const body = JSON.parse(init.body);
    assert.equal(body.model, "gpt-6-luna");
    assert.equal(body.input, decisionInput.input);
    decisionRequests++;
    return Response.json({ answers: [{ type: "choice", name: "label", choice: "a", confidence: 1,
      probabilities: [{ value: "a", probability: 1 }, { value: "b", probability: 0 }] }] });
  };

  for (let i = 0; i < 150 && !client; i++) {
    try { client = await connectClient(socket); } catch { await delay(20); }
  }
  assert.ok(client, stderr);
  external = await connectClient(socket);
  await client.harnesses.register("inference-native", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const actors = await Promise.all(["valid", "wrong"].map(id => client.actors.spawn({
    harness_spec: { type: "template", name: "inference-native" },
    idempotency_key: id, grants: [{ resource_pattern: "/models/probe", actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null }],
  })));
  const actorId = actors[0].actor_id;
  const wrongActor = actors[1].actor_id;
  const registry = new CapabilityRegistry();
  const runtime = new ModelRuntime({ read: async id => options.find(account => account.meta.accountId === id) },
    { capabilityRegistry: registry });
  host = new TrustedInferenceHost(client, runtime, 25, 160, { record: checkpoint => { checkpoints.push(checkpoint); } });
  const boundary = createInferenceCallerBoundary(host);
  const grantFor = async (route) => (await client.resources.grant(actorId, {
    ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: null,
  })).grant_id;
  const routeFor = (profile, token) => ({
    profileId: profile.id, accountId: profile.accountId, capabilityId: token.id,
    endpoint: firstPartyInferenceEndpoint(token.id, profile), revision: "1",
    model: { providerId: profile.providerId, modelId: profile.modelId },
  });
  const legacyGrant = (await client.resources.grants(actorId)).grants[0].grant_id;

  for (const [providerId, modelId] of [["openai", "gpt-realtime-2.1"], ["google", "gemini-4-live"]]) {
    const profile = { id: providerId, providerId, accountId: providerId, modelId };
    const route = routeFor(profile, Realtime);
    assert.throws(() => registerHostRealtime(registry, runtime, { ...route, endpoint: "https://example.org/" }, profile), /reviewed route/);
    registerHostRealtime(registry, runtime, route, profile);
    const before = transports.length;
    await assert.rejects(openRealtimeForCaller(boundary, boundary.bind({ actorId, grantId: legacyGrant }, route), {}));
    const grantId = await grantFor(route);
    await assert.rejects(openRealtimeForCaller(boundary, boundary.bind({ actorId: wrongActor, grantId }, route), {}));
    const caller = boundary.bind({ actorId, grantId }, route);
    await assert.rejects(boundary.open(caller, Decision));
    assert.equal(transports.length, before);
    const session = await openRealtimeForCaller(boundary, caller, {});
    const upstream = transports.at(-1);
    await session.send({ type: "text", text: "Synthetic test only" });
    const events = session.events()[Symbol.asyncIterator]();
    if (providerId === "openai") {
      upstream.receive({ type: "response.done", response: { id: "response-one", status: "completed", usage: { input_tokens: 3 } } });
      assert.equal((await events.next()).value.usage.counts.inputTokens, 3);
      assert.equal((await events.next()).value.type, "turn-end");
      assert.deepEqual(session.usage().measurements, [{ unit: "tokens", dimension: "reported.input", value: 3, source: "provider" }]);
    } else {
      upstream.receive({ usageMetadata: { promptTokenCount: 4 } });
      assert.equal((await events.next()).value.usage.scope, "unspecified");
      assert.deepEqual(session.usage().measurements, []);
    }
    const pending = events.next();
    await external.resources.revoke(actorId, grantId);
    const done = await Promise.race([pending, delay(2000).then(() => { throw new Error("revoked read hung"); })]);
    assert.equal(done.done, true);
    assert.equal(upstream.closed, 1);
    upstream.receive(providerId === "openai"
      ? { type: "response.output_text.delta", delta: "must not surface" }
      : { serverContent: { modelTurn: { parts: [{ text: "must not surface" }] } } });
    assert.equal((await events.next()).done, true);
    await assert.rejects(session.send({ type: "text", text: "do not replay" }));
    assert.equal(session.usage().status, "incomplete");
  }

  const decisionProfile = { id: "decision", providerId: "openai", accountId: "openai", modelId: "gpt-6-luna" };
  const route = routeFor(decisionProfile, Decision);
  registerHostDecision(registry, runtime, route, decisionProfile);
  const grantId = await grantFor(route);
  const caller = boundary.bind({ actorId, grantId }, route);
  await assert.rejects(decideForCaller(boundary, boundary.bind({ actorId: wrongActor, grantId }, route), decisionInput));
  assert.equal(decisionRequests, 0);
  assert.equal((await decideForCaller(boundary, caller, decisionInput)).choice, "a");
  assert.equal(decisionRequests, 1);
  assert.equal(checkpoints.at(-1).status, "complete");
  assert.equal(checkpoints.at(-1).measurements[0].source, "local_observation");
  console.log("Phase 4 native E2E passed: real Kernel grant checks and external revocation; actual Gemini/OpenAI/Decisions adapters on simulated WSS/HTTP; no external requests.");
} finally {
  globalThis.fetch = origFetch;
  globalThis.WebSocket = origWebSocket;
  host?.close();
  external?.close();
  client?.close();
  daemon.kill();
  await exited;
  await rm(dir, { recursive: true, force: true });
}
