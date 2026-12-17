// Independent Phase 3 check: real Kernel grants, real local provider sockets,
// synthetic bytes only. No vendor calls, model data, or desktop access.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@duya/ai";
import { CapabilityRegistry, defineCapability } from "@duya/ai/inference";
import { TrustedInferenceHost, guardInferenceTransport, inferenceGrant } from "../../packages/client/dist/host/model-inference-host.js";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const dir = await mkdtemp(join(tmpdir(), "duya-inference-uds-"));
const kernelSocket = join(dir, "kernel.sock");
const mockSocket = join(dir, "mock.sock");
const fixture = fileURLToPath(new URL("./fixtures/model-inference-phase3.mjs", import.meta.url));
const daemonBin = process.env.DUYA_TEST_KERNEL ?? fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url));
const daemon = spawn(daemonBin, ["serve", "--data-dir", join(dir, "kernel"), "--socket", kernelSocket, "--sandbox", "enforce"],
  { stdio: ["ignore", "ignore", "pipe"] });
let daemonError = "";
daemon.stderr.on("data", data => { daemonError = (daemonError + data).slice(-4000); });
const daemonExit = once(daemon, "exit");
const peers = new Set();
const server = createServer(peer => {
  peers.add(peer);
  peer.on("error", () => {});
  peer.on("close", () => peers.delete(peer));
});
let client, administrator, host;
async function within(promise, ms = 2000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("UDS fixture deadline")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

try {
  server.listen(mockSocket);
  await within(once(server, "listening"));
  for (let i = 0; i < 120 && !client; i++) {
    try { client = await connectClient(kernelSocket); } catch { await delay(20); }
  }
  assert.ok(client, daemonError);
  administrator = await connectClient(kernelSocket);
  await client.harnesses.register("inference-uds-fixture", { type: "command", program: process.execPath, args: [fixture], cwd: null, env: {} });
  const { actor_id: actorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "inference-uds-fixture" }, idempotency_key: "phase3-uds-fixture", grants: [],
  });
  const token = defineCapability("test.uds@1");
  const route = { profileId: "uds-fixture", model: { providerId: "fixture", modelId: "test" }, capabilityId: token.id,
    accountId: "test-account", endpoint: "http://127.0.0.1:1/uds-fixture", revision: "1" };
  const registry = new CapabilityRegistry();
  registry.register(token, route, ({ lease }) => ({
    async open() {
      const clientSocket = createConnection(mockSocket);
      let disconnected = false;
      const transport = guardInferenceTransport(lease, {
        async send(bytes) {
          if (disconnected) throw new Error("fixture peer disconnected");
          await new Promise((resolve, reject) => clientSocket.write(bytes, error => error ? reject(error) : resolve()));
        },
        async receive() {
          if (disconnected) throw new Error("fixture peer disconnected");
          let onData, onClose;
          try {
            return await new Promise((resolve, reject) => {
              onData = data => resolve(data);
              onClose = () => reject(new Error("fixture peer disconnected"));
              clientSocket.once("data", onData);
              clientSocket.once("close", onClose);
            });
          } finally {
            clientSocket.off("data", onData);
            clientSocket.off("close", onClose);
          }
        },
        close() { clientSocket.destroy(); },
      });
      clientSocket.on("error", () => {});
      clientSocket.on("close", () => { disconnected = true; });
      await once(clientSocket, "connect");
      return transport;
    },
  }));
  const unusedAccountStore = { read: async () => undefined };
  const runtime = new ModelRuntime(unusedAccountStore, { capabilityRegistry: registry });
  host = new TrustedInferenceHost(client, runtime, 25, 150);
  async function open() {
    const { grant_id: grantId } = await client.resources.grant(actorId, {
      ...inferenceGrant(route), policy: "allow", constraints: {}, expires_at_ms: Date.now() + 5000,
    });
    const peer = once(server, "connection");
    const request = { actorId, grantId };
    const opened = await host.openSession(token, route, request, service => service.open());
    return { ...opened, peer: (await within(peer))[0], request };
  }

  const first = await open();
  const firstReply = first.session.receive();
  const received = once(first.peer, "data");
  await first.session.send(Uint8Array.of(1, 2, 3));
  assert.deepEqual((await within(received))[0], Buffer.from([1, 2, 3]));
  first.peer.write(Buffer.from([4, 5, 6]));
  assert.deepEqual(Array.from(await within(firstReply)), [4, 5, 6]);
  const pending = assert.rejects(first.session.receive());
  const closedByHost = once(first.peer, "close");
  await administrator.resources.revoke(actorId, first.request.grantId);
  await within(pending);
  await within(closedByHost);
  assert.equal(first.lease.signal.aborted, true);
  await assert.rejects(first.session.send(Uint8Array.of(0)));

  const second = await open();
  const failedRead = assert.rejects(second.session.receive());
  second.peer.destroy();
  await within(failedRead);
  assert.equal(second.lease.signal.aborted, true, "an unexpected provider socket close must fence the Host lease");
  await assert.rejects(second.session.send(Uint8Array.of(0)));
  console.log("[PASS] real Kernel external grant revoke closes the actual Unix provider socket; remote disconnect fences the lease");
} finally {
  host?.close();
  administrator?.close();
  client?.close();
  for (const peer of peers) peer.destroy();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  daemon.kill("SIGTERM");
  await daemonExit;
  await rm(dir, { recursive: true, force: true });
}
