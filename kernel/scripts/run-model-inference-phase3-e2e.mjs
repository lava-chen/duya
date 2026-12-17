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
import { Realtime, CapabilityRegistry } from "@duya/ai/inference";
import { FileAccountStore } from "../../packages/client/dist/host/account-store.js";
import { TrustedInferenceHost, guardInferenceTransport, hostInferenceCredentials, inferenceGrant, MAX_FRAME_BYTES }
  from "../../packages/client/dist/host/model-inference-host.js";
import { InferenceUsageLedger, recoverInferenceUsage } from "../../packages/client/dist/host/model-inference-usage.js";

const checkpoints = {
  operationId: "ledger-op", sequence: 0, status: "partial",
  measurements: [
    { source: "provider", value: 7, unit: "tokens", dimension: "input" },
    { source: "local_observation", value: 1, unit: "frames", dimension: "tx" },
    { source: "estimate", value: 2, unit: "milliseconds", dimension: "compute" },
  ],
};
if (process.argv[2] === "--ledger-child") {
  const ledger = new InferenceUsageLedger(process.argv[3], "kill-fixture");
  ledger.record(checkpoints);
  ledger.record(checkpoints);
  process.send("persisted");
  setInterval(() => {}, 10_000);
} else {
  await main();
}

async function within(promise, ms = 2000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("test deadline")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "duya-inference-"));
  const socket = join(dir, "kernel.sock");
  const script = fileURLToPath(import.meta.url);
  const fixture = fileURLToPath(new URL("./fixtures/model-inference-phase3.mjs", import.meta.url));
  const kernelBin = process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url));
  const daemon = spawn(kernelBin, ["serve", "--data-dir", join(dir, "kernel"), "--socket", socket, "--sandbox", "enforce"],
    { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  daemon.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-4000); });
  const daemonExit = once(daemon, "exit");
  let client, external, host, watchdogHost, fallbackControl, liveLedger, ledgerChild;
  try {
    for (let i = 0; i < 150 && !client; i++) {
      try { client = await connectClient(socket); } catch { await delay(20); }
    }
    assert.ok(client, stderr);
    external = await connectClient(socket);
    await client.harnesses.register("inference-phase3", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
    const token = Realtime;
    const route = {
      profileId: "probe", model: { providerId: "fixture", modelId: "probe-v1" }, capabilityId: token.id,
      accountId: "test-account", endpoint: "http://127.0.0.1:1/mock", revision: "1",
    };
    const accounts = new FileAccountStore(dir);
    const credentials = hostInferenceCredentials(accounts);
    await accounts.modify(route.accountId, async () => ({
      meta: { accountId: route.accountId, providerId: route.model.providerId, authType: "api_key", label: "Fixture",
        status: "ready", endpointBaseUrl: route.endpoint, endpointOrigin: new URL(route.endpoint).origin },
      credential: { type: "api_key", key: "synthetic-not-an-external-key" },
    }));
    await assert.rejects(credentials.resolve({ ...route, endpoint: "http://127.0.0.1:1/wrong" }, new AbortController().signal));
    const registry = new CapabilityRegistry();
    let pending = "", onEntered = () => {}, releaseSend, releaseResult, closes = 0, opens = 0;
    const factory = ({ route: reviewed, lease }) => ({ async open() {
      opens++;
      assert.equal(await credentials.resolve(reviewed, lease.signal), "synthetic-not-an-external-key");
      lease.reportUsage?.([{ source: "local_observation", value: 1, unit: "requests", dimension: "open" }]);
      onEntered();
      if (pending === "setup") await new Promise(() => {});
      let bytes = new Uint8Array();
      const pipe = guardInferenceTransport(lease, {
        async send(frame) {
          if (pending === "disconnect") throw new Error("Mock transport disconnected");
          bytes = frame;
          if (pending === "send") await new Promise(resolve => { releaseSend = resolve; });
        },
        async receive() {
          if (pending === "result") await new Promise(resolve => { releaseResult = resolve; });
          return bytes;
        },
        close() { closes++; /* deliberately emulate a late provider */ },
      });
      return {
        capabilities: { audioInputHz: 16000, audioOutputHz: 16000, maxFrameRate: 1,
          frameMode: "image-item", textInput: false, serverInterruption: false,
          manualInterruption: false, resumption: false, tools: false },
        async send(frame) { assert.equal(frame.type, "frame"); await pipe.send(frame.bytes); },
        async *events() {
          while (true) yield { type: "audio", sampleRate: 16000, pcm16le: await pipe.receive() };
        },
        async close() { pipe.close(); },
        usage: () => undefined,
      };
    } });
    registry.register(token, route, factory);
    const alternateRoute = { ...route, profileId: "second-provider-route", revision: "2" };
    registry.register(token, alternateRoute, factory);
    assert.throws(() => registry.register(token, alternateRoute, factory), /Duplicate/);
    const runtime = new ModelRuntime(accounts, { capabilityRegistry: registry });
    const liveUsagePath = join(dir, "host-usage.sqlite");
    liveLedger = new InferenceUsageLedger(liveUsagePath, "host-fixture");
    host = new TrustedInferenceHost(client, runtime, 25, 150, liveLedger);
    const { actor_id: actorId } = await client.actors.spawn({ harness_spec: { type: "template", name: "inference-phase3" },
      idempotency_key: "isolated", grants: [{ resource_pattern: "/models/probe", actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null }] });
    const open = (grant, selection = route) => host.openSession(token, selection, grant, svc => svc.open({}));
    const frame = bytes => ({ type: "frame", bytes, mimeType: "image/png" });
    const legacy = (await client.resources.grants(actorId)).grants[0];
    await assert.rejects(open({ actorId, grantId: legacy.grant_id }));
    assert.equal(opens, 0);
    const grant = async (target = route) => ({ actorId, grantId: (await client.resources.grant(actorId, {
      ...inferenceGrant(target), policy: "allow", constraints: {}, expires_at_ms: Date.now() + 60_000,
    })).grant_id });

    const stale = await grant({ ...route, revision: "0" });
    await assert.rejects(open(stale));
    await host.revoke(stale);
    const setupGrant = await grant();
    pending = "setup";
    const entered = new Promise(resolve => { onEntered = resolve; });
    const setup = assert.rejects(open(setupGrant));
    await within(entered);
    await host.revoke(setupGrant);
    await within(setup);
    onEntered = () => {};

    pending = "";
    const sendGrant = await grant();
    const openMs = performance.now();
    const sending = await open(sendGrant);
    const setupMs = performance.now() - openMs;
    await assert.rejects(sending.session.send(frame(new Uint8Array(MAX_FRAME_BYTES + 1))), /limit/);
    const stream = sending.session.events()[Symbol.asyncIterator]();
    const samples = [], sample = new Uint8Array(1536).fill(5);
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      await sending.session.send(frame(sample));
      const received = (await stream.next()).value;
      assert.equal(received.pcm16le[0], 5);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);

    pending = "send";
    const blockedSend = assert.rejects(sending.session.send(frame(sample)));
    await delay(0);
    assert.equal(typeof releaseSend, "function");
    await assert.rejects(sending.session.send(frame(sample)), /limit/);
    await host.revoke(sendGrant);
    releaseSend();
    await within(blockedSend);
    await assert.rejects(open(sendGrant));

    pending = "";
    const resultGrant = await grant();
    const reading = await open(resultGrant);
    pending = "result";
    const blockedRead = assert.rejects(reading.session.events()[Symbol.asyncIterator]().next());
    await delay(0);
    assert.equal(typeof releaseResult, "function");
    const revokedAt = performance.now();
    await external.resources.revoke(actorId, resultGrant.grantId);
    await within(blockedRead);
    const revokeMs = performance.now() - revokedAt;
    releaseResult();
    await assert.rejects(reading.session.events()[Symbol.asyncIterator]().next());
    assert.equal(closes, 2);

    pending = "";
    const cleanGrant = await grant();
    const clean = await open(cleanGrant);
    clean.lease.reportUsage([{ source: "local_observation", value: 1, unit: "requests", dimension: "open" },
      { source: "provider", value: 12, unit: "tokens", dimension: "input" }]);
    clean.lease.settle();
    await assert.rejects(clean.session.send(frame(sample)));
    await host.revoke(cleanGrant);
    assert.equal(closes, 3);

    const failureGrant = await grant();
    const failed = await open(failureGrant);
    pending = "disconnect";
    await assert.rejects(failed.session.send(frame(sample)), /disconnected/);
    assert.ok(failed.lease.signal.aborted);
    await host.revoke(failureGrant);
    assert.equal(closes, 4);

    pending = "";
    const disconnectGrant = await grant();
    const disconnect = await open(disconnectGrant);
    client.close();
    for (let i = 0; !disconnect.lease.signal.aborted && i < 100; i++) await delay(2);
    await assert.rejects(disconnect.session.send(frame(sample)));
    assert.equal(closes, 5);

    // Verify stale-authorization detection if the journal notification path is absent.
    fallbackControl = await connectClient(socket);
    watchdogHost = new TrustedInferenceHost({
      resources: external.resources, actors: external.actors,
      onClose: listener => external.onClose(listener),
      journal: { watch: async () => { throw new Error("fixture: notification channel disabled"); } },
    }, runtime, 25, 150, liveLedger);
    const fallbackGrant = { actorId, grantId: (await external.resources.grant(actorId, {
      ...inferenceGrant(alternateRoute), policy: "allow", constraints: {}, expires_at_ms: Date.now() + 60_000,
    })).grant_id };
    await fallbackControl.resources.revoke(actorId, disconnectGrant.grantId);
    const fallback = await watchdogHost.openSession(token, alternateRoute, fallbackGrant, svc => svc.open({}));
    await fallback.session.send(frame(sample));
    const fallbackAt = performance.now();
    await fallbackControl.resources.revoke(actorId, fallbackGrant.grantId);
    for (let i = 0; !fallback.lease.signal.aborted && i < 100; i++) await delay(2);
    const watchdogRevokeMs = performance.now() - fallbackAt;
    await assert.rejects(fallback.session.send(frame(sample)));
    assert.equal(closes, 6);

    // Baseline is the same size copy in both directions, but without the guard/lease.
    const baseline = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      const input = await Promise.resolve(sample.slice());
      const output = await Promise.resolve(input.slice());
      assert.equal(output[0], 5);
      baseline.push(performance.now() - start);
    }
    baseline.sort((a, b) => a - b);
    const { DatabaseSync } = await import("node:sqlite");
    const observed = new DatabaseSync(liveUsagePath, { readOnly: true });
    try {
      const checkpoints = observed.prepare("SELECT checkpoint FROM usage").all().map(row => JSON.parse(row.checkpoint));
      assert.equal(checkpoints.length, 7);
      const incomplete = checkpoints.filter(c => c.status === "incomplete");
      assert.equal(incomplete.length, 6);
      assert.ok(incomplete.every(c => c.measurements.length === 1 && c.measurements[0].source === "local_observation"));
      const [complete] = checkpoints.filter(c => c.status === "complete");
      assert.ok(complete.measurements.some(m => m.source === "provider" && m.value === 12));
    } finally { observed.close(); }

    const usagePath = join(dir, "usage.sqlite");
    ledgerChild = spawn(process.execPath, [script, "--ledger-child", usagePath], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const ledgerExit = once(ledgerChild, "exit");
    await within(once(ledgerChild, "message"));
    assert.throws(() => recoverInferenceUsage(usagePath, "kill-fixture"), /still be alive/);
    ledgerChild.kill("SIGKILL");
    await within(ledgerExit);
    const incomplete = [{ ...checkpoints, sequence: 1, status: "incomplete",
      measurements: [...checkpoints.measurements].sort((a,b) => a.unit.localeCompare(b.unit)) }];
    assert.deepEqual(recoverInferenceUsage(usagePath, "kill-fixture"), incomplete);
    assert.deepEqual(recoverInferenceUsage(usagePath, "kill-fixture"), incomplete);

    console.log(JSON.stringify({ setupMs, observedExternalRevokeMs: revokeMs, watchdogRevokeMs, baselineP50Ms: baseline[500], baselineP95Ms: baseline[950], pollMs: 25, freshnessMs: 150,
      loopbackFixtureSendReceiveP50Ms: samples[500], loopbackFixtureSendReceiveP95Ms: samples[950], n: samples.length }));
    console.log("[PASS] real Kernel grants/revoke/disconnect, Trusted Host, ModelRuntime, synthetic Provider, and crash usage recovery");
  } finally {
    if (ledgerChild?.exitCode === null && ledgerChild.signalCode === null) ledgerChild.kill("SIGKILL");
    watchdogHost?.close(); host?.close(); liveLedger?.close(); fallbackControl?.close(); external?.close(); client?.close();
    daemon.kill("SIGTERM");
    await daemonExit;
    await rm(dir, { recursive: true, force: true });
  }
}
