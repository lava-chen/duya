// Isolated Kernel + real Provider/HTTP integration, with optional live Strata.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import { startModelProviderServer } from "@duya/ai/provider";

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2];

if (mode === "backend") {
  const [port, audit] = process.argv.slice(3);
  await appendFile(audit, JSON.stringify({ event: "start", pid: process.pid }) + "\n");
  await delay(400);
  let active = 0;
  http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model" }] }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const job = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    active += 1;
    res.once("close", () => { active -= 1; });
    await appendFile(audit, JSON.stringify({ event: "request", active }) + "\n");
    await delay(job.model === "slow-fixture" ? 2_800 : 300);
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "fixture-model", choices: [{ delta: { content: "OK" }, finish_reason: null }] })}\n\n`);
    await delay(150);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
  }).listen(Number(port), "127.0.0.1");
} else if (mode === "harness") {
  const { connectHarness } = await import("@duya-ai/harness-sdk");
  const { runHarnessShell } = await import("../../../agents/coding/dist/engine/runtime/index.js");
  const kernel = await connectHarness();
  await runHarnessShell(kernel, {
    initialState: () => ({}),
    async onMessage(message, rt) {
      const resource = `/models/${message.payload.profile}`;
      let data;
      try {
        const reply = await rt.kernel.invoke(resource, "complete", {
          messages: [{ role: "user", content: [{ type: "text", text: "Reply only OK." }] }],
          maxTokens: 4,
        }, { stream: true, sideEffect: false, idempotencyKey: "fixture-local-model", timeoutMs: message.payload.timeoutMs ?? 7_000 });
        data = { ok: true, content: reply.output?.content ?? [] };
      } catch (error) {
        data = { ok: false, code: error.code ?? null, error: error.message };
      }
      await rt.commit({ ackedSeqs: [message.seq], terminal: true,
        appendEntries: [{ kind: "fixture.local_model.result", data }] });
    },
  });
} else {
  const externalStrata = process.env.DUYA_TEST_STRATA_URL;
  const strataBin = process.env.DUYA_TEST_STRATA_BIN;
  const strataProfile = process.env.DUYA_TEST_STRATA_PROFILE;
  const strataMock = process.env.DUYA_TEST_STRATA_MOCK === "1";
  assert.equal(Boolean(strataBin), Boolean(strataProfile), "set both Strata binary and profile for managed mode");
  assert(!(externalStrata && strataBin), "choose either managed Strata or external Strata");
  assert(!strataMock || strataBin, "mock requires the installed Strata launcher");
  if (strataBin) assert(path.isAbsolute(strataBin) && path.isAbsolute(strataProfile), "use absolute Strata binary and profile paths");
  const dataDir = await mkdtemp(path.join(tmpdir(), "duya-local-model-"));
  const socket = path.join(dataDir, "kernel.sock");
  const bin = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
  const audit = path.join(dataDir, "fixture.jsonl");
  const readyFile = path.join(dataDir, "strata-ready.json");
  async function reservePort() {
    const server = net.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server;
  }
  const reservations = await Promise.all([reservePort(), ...(strataBin ? [reservePort()] : [])]);
  const [port, strataPort] = reservations.map(server => server.address().port);
  await Promise.all(reservations.map(server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  const local = `http://127.0.0.1:${port}/v1`;
  const strata = externalStrata ?? (strataPort ? `http://127.0.0.1:${strataPort}/v1` : undefined);
  const strataModel = process.env.DUYA_TEST_STRATA_MODEL ?? "qwen4-35b-a3b-compact";
  const strataArgs = strataBin ? [strataBin, "serve", "--profile", strataProfile, "--host", "127.0.0.1", "--port",
    String(strataPort), "--parallel", "1", "--offline", "--ready-file", readyFile, ...(strataMock ? ["--engine", "mock"] : [])] : [];
  const serviceReachable = async () => {
    try {
      return (await fetch(strata.replace(/\/+$/, "") + "/models", { signal: AbortSignal.timeout(1000) })).ok;
    } catch { return false; }
  };
  const profiles = [
    { id: "one", protocol: "openai", upstreamModel: "fixture-model", baseUrl: local },
    { id: "two", protocol: "openai", upstreamModel: "fixture-model", baseUrl: local },
    { id: "mismatch", protocol: "openai", upstreamModel: "fixture-model", baseUrl: "http://127.0.0.1:1/v1" },
    { id: "slow", protocol: "openai", upstreamModel: "slow-fixture", baseUrl: local },
    ...(strata ? [{ id: "strata", protocol: "openai", upstreamModel: strataModel, baseUrl: strata }] : []),
  ];
  await writeFile(path.join(dataDir, "model-services.toml"), `
[providers.fixture]
type = "openai-compatible"
profiles = ["one", "two", "mismatch", "slow"]
mode = "auto-start"
endpoint = ${JSON.stringify(local)}
health_path = "/v1/models"
command = ${JSON.stringify([process.execPath, self, "backend", String(port), audit])}
on_exit = "stop"
startup_timeout_ms = 3000
load_timeout_ms = 2200
max_concurrency = 1
${strata ? `
[providers.strata]
type = "strata"
profiles = ["strata"]
mode = "${strataBin ? "managed" : "external"}"
${strataBin ? `command = ${JSON.stringify(strataArgs)}` : ""}
endpoint = ${JSON.stringify(strata)}
health_path = "/v1/models"
on_exit = "stop"
startup_timeout_ms = ${strataBin ? 90_000 : 3_000}
load_timeout_ms = ${strataBin ? 60_000 : 5_000}
max_concurrency = 1
` : ""}
`, { mode: 0o600 });
  const daemon = spawn(bin, ["serve", "--data-dir", dataDir, "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(daemon, "exit");
  let logs = "";
  daemon.stderr.on("data", chunk => { logs += chunk; });
  let client;
  let provider;
  let pid;
  let strataReady = false;
  async function until(fn, pred, label, timeoutMs = 12_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const value = await fn();
      if (pred(value)) return value;
      await delay(15);
    }
    throw new Error(`Timed out: ${label}\n${logs.slice(-3500)}`);
  }
  try {
    await until(() => stat(socket).catch(() => null), Boolean, "isolated Kernel socket");
    client = await connectClient(socket);
    await client.harnesses.register("local-model-test", { type: "command", program: process.execPath, args: [self, "harness"], cwd: null, env: {} });
    const modelSocket = path.join(dataDir, "models.sock");
    provider = await startModelProviderServer({ socketPath: modelSocket, profiles });
    await client.resources.registerProvider({ prefix: "/models/", endpoint: { type: "unix_socket", path: modelSocket }, descriptors: provider.descriptors() });
    const states = () => client.call("models.services.status", {});
    const fixtureState = async () => (await states()).providers.find(p => p.name === "fixture");
    assert.equal((await fixtureState()).state, "standby");
    const request = async (profile, timeoutMs) => {
      const { actor_id: id } = await client.actors.spawn({
        harness_spec: { type: "template", name: "local-model-test" },
        metadata: { protocol: "fixture.local-model/v1", traits: [] }, mounts: [], idempotency_key: `spawn-${profile}`,
        grants: [{ resource_pattern: `/models/${profile}`, actions: ["complete"], policy: "allow", constraints: {}, expires_at_ms: null }],
      });
      await client.channels.send({ actor_id: id, payload: { profile, ...(timeoutMs ? { timeoutMs } : {}) }, priority: "normal", idempotency_key: `request-${profile}` });
      const entry = await until(async () => (await client.actors.entries({ actor_id: id })).entries.find(e => e.kind === "fixture.local_model.result"), Boolean, profile, timeoutMs ? timeoutMs + 5000 : undefined);
      return entry.data;
    };
    const results = Promise.all([request("one"), request("two")]);
    const checkEarlyFailure = results.then(items => {
      const failed = items.find(item => !item.ok);
      if (failed) throw new Error(JSON.stringify(failed));
      // Success is verified independently below.
      return new Promise(() => {});
    });
    await Promise.race([checkEarlyFailure, until(fixtureState, p => p.state === "starting_service", "starting phase")]);
    await Promise.race([checkEarlyFailure, until(fixtureState, p => Object.values(p.profiles).includes("loading_model"), "first response phase")]);
    for (const result of await results) assert(result.ok && result.content.some(part => part.text === "OK"), JSON.stringify(result));
    const before = (await readFile(audit, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(before.filter(x => x.event === "start").length, 1, "single cold start across Actors");
    assert.deepEqual(before.filter(x => x.event === "request").map(x => x.active), [1, 1]);
    pid = before.find(x => x.event === "start").pid;
    const mismatch = await request("mismatch");
    assert.equal(mismatch.ok, false, "must not route a stale/mismatched model configuration");
    assert.equal((await readFile(audit, "utf8")).trim().split("\n").length, before.length);
    assert.equal((await fixtureState()).profiles.one, "ready");
    const slow = await request("slow");
    assert.equal(slow.code, "DRIVER_TIMEOUT");
    assert.match(slow.error, /first response/);
    assert.equal((await fixtureState()).profiles.slow, "waiting_first_request");
    assert.equal(JSON.stringify(await states()).includes(local), false, "status must not disclose endpoints");
    if (strata) {
      if (strataBin) {
        assert.equal((await states()).providers.find(p => p.name === "strata").profiles.strata, "standby");
        assert.equal(await serviceReachable(), false, "managed Strata is not running before the first request");
      }
      const start = performance.now();
      const result = await request("strata", strataBin ? 155_000 : undefined);
      assert(result.ok && result.content.some(part => part.type === "text" && part.text.length), JSON.stringify(result));
      assert.equal((await states()).providers.find(p => p.name === "strata").profiles.strata, "ready");
      if (strataBin) {
        await stat(readyFile);
        strataReady = true;
        assert(await serviceReachable(), "managed Strata listens before shutdown");
        console.log(`PASS: managed Strata ${strataMock ? "(scripted engine)" : "(real engine)"} generated in ${Math.round(performance.now() - start)} ms.`);
      }
    }
    console.log("PASS: configured model route, one cold start for two Actors, staged status, concurrency and endpoint guard, and cold response timeout.");
    if (externalStrata) console.log("PASS: external Strata generated through the configured Kernel route.");
  } finally {
    client?.close();
    await provider?.close();
    daemon.kill("SIGTERM");
    await exited;
    try {
      if (pid) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "owned backend stopped at kernel exit");
      if (externalStrata) assert(await serviceReachable(), "external Strata remains running");
      if (strataBin) {
        assert.equal(await serviceReachable(), false, "owned Strata is unavailable after Kernel exit");
        if (strataReady) {
          await assert.rejects(stat(readyFile), { code: "ENOENT" }, "Strata removed its own ready record on graceful exit");
        }
        console.log("PASS: managed Strata stopped and cleaned its ready record after Kernel shutdown.");
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}
