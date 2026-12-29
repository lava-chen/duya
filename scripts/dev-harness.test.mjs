import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMockModelResponder, findKernelBinary, parseArgs } from "./dev-harness.mjs";

test("parseArgs parses command, repeated args, prompt, workspace, and flags", () => {
  const opts = parseArgs([
    "--cmd",
    "node",
    "--arg",
    "kernel/examples/pi-minimal-ts/index.mjs",
    "--arg",
    "--flag",
    "--prompt",
    "Say hi",
    "--workspace",
    "/tmp/ws",
    "--mock-reply",
    "All systems go",
    "--kernel-bin",
    "/tmp/duya-kerneld",
    "--timeout-ms",
    "15000",
    "--keep-data",
    "--read-only",
  ]);

  assert.equal(opts.cmd, "node");
  assert.deepEqual(opts.args, ["kernel/examples/pi-minimal-ts/index.mjs", "--flag"]);
  assert.equal(opts.prompt, "Say hi");
  assert.equal(opts.workspace, "/tmp/ws");
  assert.equal(opts.mockReply, "All systems go");
  assert.equal(opts.kernelBin, "/tmp/duya-kerneld");
  assert.equal(opts.timeoutMs, 15000);
  assert.equal(opts.keepData, true);
  assert.equal(opts.readOnly, true);
});

test("parseArgs applies defaults and rejects invalid timeout", () => {
  const opts = parseArgs(["--cmd", "python3"]);
  assert.equal(opts.cmd, "python3");
  assert.deepEqual(opts.args, []);
  assert.equal(opts.mockReply, "Duya is ready");
  assert.equal(opts.timeoutMs, 30_000);
  assert.equal(opts.keepData, false);
  assert.equal(opts.readOnly, false);

  assert.throws(() => parseArgs(["--cmd", "node", "--timeout-ms", "0"]), /positive number/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});

test("findKernelBinary checks explicit path, env, and PATH", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-bin-test-"));
  const fakeBin = path.join(dir, "duya-kerneld");
  fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fakeBin, 0o755);

  try {
    assert.equal(findKernelBinary(fakeBin, { env: {}, repoRoot: dir }), fakeBin);
    assert.equal(findKernelBinary(null, { env: { DUYA_KERNELD_BIN: fakeBin }, repoRoot: dir }), fakeBin);
    assert.equal(findKernelBinary(null, { env: { PATH: dir }, repoRoot: dir }), fakeBin);
    assert.equal(findKernelBinary(null, { env: { PATH: "" }, repoRoot: dir }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createMockModelResponder returns streaming deltas, reply text, echo fallback, and not-found error", () => {
  const responder = createMockModelResponder({ replyText: "Duya is ready" });
  const r1 = responder({
    resource: "/models/mock",
    action: "complete",
    args: { prompt: "hello" },
    stream: true,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.result.output.text, "Duya is ready");
  assert.equal(r1.result.output.invoke_count, 1);
  assert.equal(r1.deltas.map((d) => d.data.token).join(""), "Duya is ready");

  const echoResponder = createMockModelResponder({ replyText: "" });
  const r2 = echoResponder({
    resource: "/models/mock",
    action: "complete",
    args: { prompt: "ping" },
    stream: false,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.result.output.text, "[mock:ping:done]");
  assert.deepEqual(r2.deltas, []);

  const missing = responder({ resource: "/models/other", action: "complete", args: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "RESOURCE_NOT_FOUND");
});
