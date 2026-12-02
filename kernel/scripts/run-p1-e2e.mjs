#!/usr/bin/env node
/**
 * End-to-end P1 conformance runner against the real compiled `duya-kerneld` binary.
 * Verifies all 5 P1 gates across real OS processes:
 * 1. OS-enforced `bwrap` sandbox for `/process` (`rw` mount ok, `ro` mount denied, unmounted host file hidden)
 * 2. Production `/net` driver: SSRF loopback block by default, opt-in private IP + `secret://` injection + anti-exfiltration
 * 3. WebSocket control-plane transport (`--ws-listen`) with live `journal.watch` streaming via `connectWsClient`
 * 4. Standalone `providers/model-provider-ts` OpenAI HTTP+SSE streaming + `Push(Delta)` + `UsageTotals` settlement
 * 5. Standalone `providers/mcp-bridge-ts` wrapping stdio MCP server (`tools/list` auto-register + `tools/call`)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  connectClient,
  connectWsClient,
} from "../sdks/typescript/packages/client-sdk/index.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const kernelBin = path.join(root, "target/debug/duya-kerneld");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-p1-e2e-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const roDocsDir = path.join(tmpDir, "docs");
const hostSecretPath = path.join(tmpDir, "unmounted-host-secret.txt");
const kernelSock = path.join(tmpDir, "kernel.sock");
const modelSock = path.join(tmpDir, "model-provider.sock");
const mcpSock = path.join(tmpDir, "mcp-bridge.sock");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });
fs.mkdirSync(roDocsDir, { recursive: true });
fs.writeFileSync(path.join(roDocsDir, "readme.txt"), "read-only-doc");
fs.writeFileSync(hostSecretPath, "TOP_SECRET_HOST_DATA");

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForFile(p, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(p)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${p}`);
}

async function waitFor(fn, label, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const wsPort = await getFreePort();

// Local HTTP target for Gate 2 (`/net` SSRF + secret anti-exfiltration)
const netRequests = [];
const netEchoServer = http.createServer((req, res) => {
  netRequests.push({
    url: req.url,
    method: req.method,
    auth: req.headers.authorization ?? null,
  });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      url: req.url,
      seenAuth: req.headers.authorization ?? null,
    }),
  );
});
await new Promise((r) => netEchoServer.listen(0, "127.0.0.1", r));
const netEchoPort = netEchoServer.address().port;

// Local mock OpenAI SSE server for Gate 4 (`providers/model-provider-ts`)
let openaiSeenAuth = null;
const openaiMockServer = http.createServer((req, res) => {
  openaiSeenAuth = req.headers.authorization ?? null;
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    assert.equal(req.url, "/v1/chat/completions");
    const parsed = JSON.parse(body);
    assert.equal(parsed.stream, true);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const tokens = ["Hello", " from", " P1!"];
    for (const tok of tokens) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-p1",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { content: tok }, finish_reason: null }],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-p1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 42, completion_tokens: 17, total_tokens: 59 },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((r) => openaiMockServer.listen(0, "127.0.0.1", r));
const openaiPort = openaiMockServer.address().port;

// Launch real `duya-kerneld` with `--sandbox enforce` and `--ws-listen`
const kernelProc = spawn(
  kernelBin,
  [
    "serve",
    "--data-dir",
    dataDir,
    "--socket",
    kernelSock,
    "--ws-listen",
    `127.0.0.1:${wsPort}`,
    "--sandbox",
    "enforce",
    "--durability",
    "full",
    "--log-level",
    "warn",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let kernelStderr = "";
kernelProc.stderr.on("data", (d) => (kernelStderr += d.toString()));

let modelProviderProc = null;
let mcpBridgeProc = null;

try {
  await waitForFile(kernelSock);

  // Launch standalone `model-provider-ts` (auto-registers `/models/`)
  modelProviderProc = spawn(
    process.execPath,
    [
      path.join(root, "providers/model-provider-ts/server.mjs"),
      "--socket",
      modelSock,
      "--kernel-socket",
      kernelSock,
      "--protocol",
      "openai",
      "--base-url",
      `http://127.0.0.1:${openaiPort}`,
      "--api-key",
      "sk-test-model-provider",
      "--model-id",
      "default",
      "--input-micros-per-mtok",
      "1000000",
      "--output-micros-per-mtok",
      "2000000",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  // Launch standalone `mcp-bridge-ts` wrapping `demo-mcp-server.mjs` (auto-registers `/ext/mcp/demo/`)
  mcpBridgeProc = spawn(
    process.execPath,
    [
      path.join(root, "providers/mcp-bridge-ts/server.mjs"),
      "--socket",
      mcpSock,
      "--kernel-socket",
      kernelSock,
      "--server-name",
      "demo",
      "--",
      process.execPath,
      path.join(root, "providers/mcp-bridge-ts/demo-mcp-server.mjs"),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  await Promise.all([waitForFile(modelSock), waitForFile(mcpSock)]);

  // Connect over BOTH UDS and WebSocket!
  const udsClient = await connectClient(kernelSock);
  const wsClient = await connectWsClient(`ws://127.0.0.1:${wsPort}`);

  // Wait for both user-space providers to finish self-registering with `duya-kerneld`
  await waitFor(async () => {
    const { resources } = await udsClient.resources.list();
    const names = resources.map((r) => r.resource);
    return names.includes("/models/default") && names.includes("/ext/mcp/demo/math_add");
  }, "model-provider-ts and mcp-bridge-ts auto-registration");

  // Gate 3a: WebSocket health check
  const wsHealth = await wsClient.health();
  assert.equal(wsHealth.durability_mode, "full");
  assert.ok(wsHealth.mounted_providers >= 2, `expected >=2 providers, got ${wsHealth.mounted_providers}`);

  // Register P1 harness template
  await udsClient.harnesses.register("p1-harness", {
    type: "command",
    program: process.execPath,
    args: [path.join(root, "scripts/p1-harness.mjs")],
    cwd: null,
    env: {},
  });

  // Register ephemeral RAM secret for Gate 2
  await udsClient.secrets.set("demo_api_key", "sk-live-secret-999", [
    `http://127.0.0.1:${netEchoPort}/allowed/*`,
  ]);

  // Spawn main P1 actor with mounts (`/workspace` RW, `/docs` RO) and grants
  const mainSpawn = await udsClient.actors.spawn({
    harness_spec: { type: "template", name: "p1-harness" },
    mounts: [
      { virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" },
      { virtual_path: "/docs", host_path: roDocsDir, mode: "read_only" },
    ],
    grants: [
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {}, expires_at_ms: null },
      {
        resource_pattern: "/net",
        actions: ["http"],
        policy: "allow",
        constraints: {
          allowed_hosts: ["127.0.0.1"],
          allowed_methods: ["GET", "POST"],
          allowed_secrets: ["demo_api_key"],
          extra: { allow_private_ips: true },
        },
        expires_at_ms: null,
      },
      { resource_pattern: "/models/*", actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null },
      { resource_pattern: "/ext/mcp/demo/*", actions: ["call"], policy: "allow", constraints: {}, expires_at_ms: null },
    ],
    budget: { max_cost_micros_usd: 10_000 },
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: {},
    correlation_id: null,
    idempotency_key: "p1-main-actor",
  });
  const mainActorId = mainSpawn.actor_id;

  // Gate 3b: Watch journal & live deltas OVER WEBSOCKET (`connectWsClient`)!
  const wsEvents = [];
  const wsDeltas = [];
  const wsWatch = await wsClient.journal.watch(
    { actor_id: mainActorId, from_seq: 0, include_ephemeral: true, include_children: false },
    {
      onEvent: (ev) => wsEvents.push(ev),
      onDelta: (d) => wsDeltas.push(d),
    },
  );

  async function sendAndAwaitResult(client, actorId, eventsArr, payload, key) {
    await client.channels.send({
      actor_id: actorId,
      payload,
      priority: "normal",
      correlation_id: null,
      idempotency_key: key,
    });
    const ev = await waitFor(
      () =>
        eventsArr.find(
          (e) => e.event_type === "p1.result" && e.payload?.tag === payload.tag,
        ),
      `p1.result tag=${payload.tag}`,
    );
    return ev.payload;
  }

  // ---- GATE 1: OS `bwrap` Sandbox ----
  const rwRes = await sendAndAwaitResult(
    udsClient,
    mainActorId,
    wsEvents,
    {
      tag: "sandbox-rw",
      cmd: "process_run",
      command: "/bin/sh",
      args: ["-c", "echo sandbox-rw-ok > /workspace/ok.txt && cat /docs/readme.txt"],
    },
    "p1-sandbox-rw",
  );
  assert.equal(rwRes.ok, true, `sandbox-rw failed: ${JSON.stringify(rwRes)}`);
  assert.equal(rwRes.output.sandboxed, true);
  assert.equal(rwRes.output.exit_code, 0);
  assert.equal(rwRes.output.stdout.trim(), "read-only-doc");
  assert.equal(fs.readFileSync(path.join(workspaceDir, "ok.txt"), "utf8").trim(), "sandbox-rw-ok");

  const roRes = await sendAndAwaitResult(
    udsClient,
    mainActorId,
    wsEvents,
    {
      tag: "sandbox-ro",
      cmd: "process_run",
      command: "/bin/sh",
      args: ["-c", "echo hack > /docs/blocked.txt"],
    },
    "p1-sandbox-ro",
  );
  assert.equal(roRes.ok, true);
  assert.equal(roRes.output.sandboxed, true);
  assert.notEqual(roRes.output.exit_code, 0, "expected RO mount write to fail in bwrap");
  assert.equal(fs.existsSync(path.join(roDocsDir, "blocked.txt")), false);

  const hostHideRes = await sendAndAwaitResult(
    udsClient,
    mainActorId,
    wsEvents,
    {
      tag: "sandbox-hide",
      cmd: "process_run",
      command: "/bin/cat",
      args: [hostSecretPath],
    },
    "p1-sandbox-hide",
  );
  assert.equal(hostHideRes.ok, true);
  assert.equal(hostHideRes.output.sandboxed, true);
  assert.notEqual(hostHideRes.output.exit_code, 0, "expected unmounted host secret to be hidden");
  console.log("  [PASS] Gate 1: OS bwrap sandbox enforced RW/RO mounts and hid unmounted host files");

  // ---- GATE 2: `/net` SSRF Block + Secret Injection + Anti-Exfiltration ----
  // 2a: Actor WITHOUT `allow_private_ips` must be blocked by SSRF guard
  const ssrfSpawn = await udsClient.actors.spawn({
    harness_spec: { type: "template", name: "p1-harness" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_only" }],
    grants: [
      {
        resource_pattern: "/net",
        actions: ["http"],
        policy: "allow",
        constraints: { allowed_hosts: ["127.0.0.1"] },
        expires_at_ms: null,
      },
    ],
    budget: {},
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: {},
    correlation_id: null,
    idempotency_key: "p1-ssrf-actor",
  });
  const ssrfEvents = [];
  const ssrfWatch = await udsClient.journal.watch(
    { actor_id: ssrfSpawn.actor_id, from_seq: 0, include_ephemeral: false, include_children: false },
    { onEvent: (ev) => ssrfEvents.push(ev) },
  );
  const ssrfBlocked = await sendAndAwaitResult(
    udsClient,
    ssrfSpawn.actor_id,
    ssrfEvents,
    {
      tag: "ssrf-block",
      cmd: "net_http",
      method: "GET",
      url: `http://127.0.0.1:${netEchoPort}/allowed/ping`,
    },
    "p1-ssrf-block",
  );
  assert.equal(ssrfBlocked.ok, false);
  assert.equal(ssrfBlocked.code, "CAPABILITY_DENIED");
  assert.equal(netRequests.length, 0, "SSRF-blocked request must never reach loopback server");
  await ssrfWatch.unwatch();

  // 2b: Main actor WITH `allow_private_ips: true` + `allowed_secrets: ["demo_api_key"]`
  const netOk = await sendAndAwaitResult(
    udsClient,
    mainActorId,
    wsEvents,
    {
      tag: "net-secret-ok",
      cmd: "net_http",
      method: "GET",
      url: `http://127.0.0.1:${netEchoPort}/allowed/data`,
      headers: { Authorization: "Bearer {{secret://demo_api_key}}" },
    },
    "p1-net-ok",
  );
  assert.equal(netOk.ok, true, `net-secret-ok failed: ${JSON.stringify(netOk)}`);
  assert.equal(netOk.output.status, 200);
  const netBody = JSON.parse(netOk.output.body);
  assert.equal(netBody.seenAuth, "Bearer sk-live-secret-999");

  // 2c: Same secret to disallowed URL path MUST fail anti-exfiltration check!
  const netExfil = await sendAndAwaitResult(
    udsClient,
    mainActorId,
    wsEvents,
    {
      tag: "net-exfil-blocked",
      cmd: "net_http",
      method: "GET",
      url: `http://127.0.0.1:${netEchoPort}/evil/steal`,
      headers: { Authorization: "Bearer {{secret://demo_api_key}}" },
    },
    "p1-net-exfil",
  );
  assert.equal(netExfil.ok, false);
  assert.equal(netExfil.code, "CAPABILITY_DENIED");
  assert.equal(
    netRequests.some((r) => r.url.startsWith("/evil")),
    false,
    "exfiltration target must never be contacted",
  );
  console.log("  [PASS] Gate 2: /net SSRF protection, secret injection, and anti-exfiltration verified");

  // ---- GATE 4: Standalone `model-provider-ts` OpenAI SSE Streaming + Usage Settlement ----
  const modelRes = await sendAndAwaitResult(
    wsClient,
    mainActorId,
    wsEvents,
    {
      tag: "model-sse",
      cmd: "model_stream",
      resource: "/models/default",
      prompt: "Say hello to P1",
    },
    "p1-model-sse",
  );
  assert.equal(modelRes.ok, true, `model-sse failed: ${JSON.stringify(modelRes)}`);
  assert.equal(modelRes.output.text, "Hello from P1!");
  assert.equal(modelRes.output.finish_reason, "stop");
  assert.deepEqual(
    modelRes.deltas.map((d) => d.token),
    ["Hello", " from", " P1!"],
  );
  assert.equal(openaiSeenAuth, "Bearer sk-test-model-provider");
  // Also confirm WebSocket watcher received live ephemeral Delta frames!
  assert.ok(wsDeltas.length >= 3, `expected >= 3 WS deltas, got ${wsDeltas.length}`);

  const { actor: actorAfterModel } = await wsClient.actors.get(mainActorId);
  assert.equal(actorAfterModel.usage.input_tokens, 42);
  assert.equal(actorAfterModel.usage.output_tokens, 17);
  assert.equal(actorAfterModel.usage.cost_micros_usd, 42 + 34); // 42*1 + 17*2
  console.log("  [PASS] Gate 3: WebSocket (--ws-listen) control plane + live journal/delta streaming verified");
  console.log("  [PASS] Gate 4: model-provider-ts OpenAI SSE streaming + usage/cost settlement verified");

  // ---- GATE 5: Standalone `mcp-bridge-ts` + stdio MCP Server ----
  const mcpRes = await sendAndAwaitResult(
    wsClient,
    mainActorId,
    wsEvents,
    {
      tag: "mcp-call",
      cmd: "mcp_discover_and_call",
      prefix: "/ext/mcp/",
      resource: "/ext/mcp/demo/math_add",
      args: { a: 19, b: 23 },
    },
    "p1-mcp-call",
  );
  assert.equal(mcpRes.ok, true, `mcp-call failed: ${JSON.stringify(mcpRes)}`);
  const discovered = mcpRes.resources.map((r) => r.resource);
  assert.ok(discovered.includes("/ext/mcp/demo/math_add"));
  assert.ok(discovered.includes("/ext/mcp/demo/echo_text"));
  assert.equal(mcpRes.output.structuredContent.sum, 42);
  assert.equal(mcpRes.output.content[0].text, "42");
  console.log("  [PASS] Gate 5: mcp-bridge-ts stdio MCP discovery & invocation verified (19 + 23 = 42)");

  await wsWatch.unwatch();
  wsClient.close();
  udsClient.close();
  console.log("ALL P1 CROSS-PROCESS E2E GATES PASSED!");
} catch (err) {
  console.error("P1 E2E FAILED:", err);
  if (kernelStderr) console.error("kerneld stderr:\n", kernelStderr);
  process.exitCode = 1;
} finally {
  mcpBridgeProc?.kill("SIGTERM");
  modelProviderProc?.kill("SIGTERM");
  kernelProc.kill("SIGTERM");
  netEchoServer.close();
  openaiMockServer.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
