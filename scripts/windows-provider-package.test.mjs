import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  WINDOWS_BRIDGE, WINDOWS_DAEMON, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  stampWindowsNativeBuild, verifyWindowsNativeBuild, verifyWindowsProviderRuntimeParity,
  writeWindowsProviderRuntimeManifest,
} from "./windows-provider-package.mjs";
import { stageWindowsDesktopProviderRuntime } from "../apps/desktop/scripts/stage-kernel-binary.mjs";

const COMMIT = "1".repeat(40);

function pe(arch, version = 1) {
  const file = Buffer.alloc(512);
  file.writeUInt16LE(0x5a4d, 0);
  file.writeUInt32LE(128, 0x3c);
  file.writeUInt32LE(0x4550, 128);
  file.writeUInt16LE(arch === "x64" ? 0x8664 : 0xaa64, 132);
  file.writeUInt16LE(240, 148);
  file.writeUInt16LE(2, 150);
  file.writeUInt16LE(0x20b, 152);
  file.writeUInt8(version, 499);
  return file;
}

function fixture(t, architecture = "arm64") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "duya provider 中文 "));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, WINDOWS_DAEMON);
  const bridge = path.join(directory, WINDOWS_BRIDGE);
  const node = path.join(directory, "node.exe");
  const nodeLicense = path.join(directory, "LICENSE.txt");
  const worker = path.join(directory, WINDOWS_DESKTOP_WORKER);
  for (const [file, version] of [[source, 1], [bridge, 2], [node, 3]]) {
    fs.writeFileSync(file, pe(architecture, version));
  }
  fs.writeFileSync(nodeLicense, "fixture license");
  fs.writeFileSync(worker, "fixture worker");
  const build = stampWindowsNativeBuild(directory, { architecture, commit: COMMIT });
  const outDir = path.join(directory, "stage");
  const options = { source, arch: architecture, outDir, worker, node, nodeLicense, commit: COMMIT };
  return { directory, build, source, bridge, outDir, options, architecture };
}

for (const architecture of ["x64", "arm64"]) {
  test(`stages ${architecture} Windows Desktop daemon, bridge, Node/license and worker from one receipt`, t => {
    const f = fixture(t, architecture);
    const staged = stageWindowsDesktopProviderRuntime(f.options);
    assert.equal(path.basename(staged.bridge), WINDOWS_BRIDGE);
    assert.equal(path.basename(staged.nodeLicense), "NODE-LICENSE");
    const packagedDir = path.join(f.directory, "installed");
    fs.cpSync(f.outDir, packagedDir, { recursive: true });
    const packaged = Object.fromEntries(Object.entries(staged).map(([role, file]) => [role, path.join(packagedDir, path.basename(file))]));
    const verify = () => verifyWindowsProviderRuntimeParity({
      architecture, stagedFiles: staged, packagedFiles: packaged,
      stagedManifest: path.join(f.outDir, WINDOWS_RUNTIME_MANIFEST),
      packagedManifest: path.join(packagedDir, WINDOWS_RUNTIME_MANIFEST),
    });
    assert.equal(verify().commit, COMMIT);
    fs.writeFileSync(packaged.worker, "stale worker with different bytes");
    assert.throws(verify, /hash\/size mismatch for worker/);
  });
}

test("rejects another source commit, another native architecture, missing bridge and stale same-arch daemon", t => {
  const f = fixture(t);
  const check = (options = {}) => verifyWindowsNativeBuild(f.source, {
    architecture: f.architecture, commit: COMMIT, ...options,
  });
  assert.throws(() => check({ commit: "2".repeat(40) }), /source|commit/);
  assert.throws(() => check({ architecture: "x64" }), /expected x64/);
  fs.writeFileSync(f.source, pe("arm64", 8));
  assert.throws(check, /hash\/size mismatch for daemon/);
  fs.writeFileSync(f.source, pe("arm64", 1));
  fs.unlinkSync(f.bridge);
  assert.throws(check, /ENOENT/);
  assert.equal(fs.existsSync(f.outDir), false);
});

test("rejects an incomplete runtime manifest instead of trusting its arbitrary file paths", t => {
  const f = fixture(t, "x64");
  const full = stageWindowsDesktopProviderRuntime(f.options);
  const { worker: _worker, ...incomplete } = full;
  assert.throws(() => writeWindowsProviderRuntimeManifest(path.join(f.outDir, "bad.json"), {
    architecture: f.architecture, commit: COMMIT, nativeManifest: f.build, files: incomplete,
  }), /license, and worker/);
});

test("built standalone Desktop worker executes a fixture model over owned stdio and exits after EOF", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const { once } = await import("node:events");
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const { buildWindowsProviderWorker } = await import("../apps/desktop/scripts/build-windows-provider-worker.mjs");
  const workerDirectory = path.join(f.directory, "built");
  await buildWindowsProviderWorker(workerDirectory);

  const requests = [];
  const model = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      choices: [{ message: { content: "preview smoke response" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    }));
  });
  t.after(() => new Promise(resolve => { model.closeAllConnections(); model.close(resolve); }));
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const endpoint = `http://127.0.0.1:${model.address().port}/v1`;
  const worker = spawn(process.execPath, [path.join(workerDirectory, WINDOWS_DESKTOP_WORKER), "--kernel-private-stdio"], {
    env: { ...process.env, DUYA_PROVIDER_CONFIG_JSON: JSON.stringify({
      prefix: "/models/",
      profiles: [{ id: "local", protocol: "openai", upstreamModel: "fixture", baseUrl: endpoint }],
    }) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  const done = once(worker, "exit");
  const lines = createInterface({ input: worker.stdout });
  async function call(id, op, payload) {
    const reply = once(lines, "line");
    worker.stdin.write(JSON.stringify({ frame: "call", id, epoch: null, op, payload }) + "\n");
    return JSON.parse((await reply)[0]);
  }
  assert.deepEqual(await call("health", "provider.bridge.health", {}), {
    frame: "reply", id: "health", ok: true, result: { protocol_version: 1 }, error: null,
  });
  const response = await call("completion", "provider.invoke", {
    actor_id: "fixture-actor", resource: "/models/local", action: "complete",
    required_model_endpoint: endpoint, stream: false, args: { prompt: "exercise bundled worker" },
  });
  assert.equal(response.id, "completion");
  assert.equal(response.ok, true);
  assert.equal(response.result.usage.input_tokens, 3);
  assert.equal(response.result.usage.output_tokens, 4);
  assert.match(JSON.stringify(response.result.output), /preview smoke response/);
  assert.deepEqual(requests, [{ method: "POST", url: "/v1/chat/completions" }]);
  worker.stdin.end();
  assert.deepEqual(await done, [0, null]);
});
