import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cliPackageProbePolicy, runCliPackageProbe, pinnedWindowsNode, verifyPackagedWindowsNode,
  pendingWindowsValidationReceipt, NATIVE_VALIDATION_RECEIPT,
} from "./package-probe-policy.mjs";

const exe = Buffer.from("fixture Node bytes");
const license = Buffer.from("fixture license bytes");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const record = bytes => ({ bytes: bytes.length, sha256: digest(bytes) });
const env = {
  DUYA_WINDOWS_NODE_VERSION: "v22.21.1",
  DUYA_WINDOWS_NODE_SHA256: digest(exe),
  DUYA_WINDOWS_NODE_LICENSE_SHA256: digest(license),
};
const probes = {
  daemon: "staged/duya-kerneld.exe",
  node: "staged/node.exe",
  cli: "staged/cli.cjs",
  cwd: "staged",
  version: "0.1.0",
};
const target = { platform: "win32", arch: "x64", commit: "a".repeat(40), tree: "b".repeat(40) };

test("requires explicit Windows x64 or ARM64 package-only selection", () => {
  for (const arch of ["x64", "arm64"]) {
    assert.equal(cliPackageProbePolicy(true, "win32", arch), "windows-package-only");
    assert.equal(cliPackageProbePolicy(undefined, "win32", arch), "default");
  }
  for (const [platform, arch] of [["linux", "x64"], ["darwin", "arm64"], ["win32", "ia32"]]) {
    assert.throws(() => cliPackageProbePolicy(true, platform, arch), /requires a native Windows/);
  }
});

test("Windows package-only calls neither native probe or packaged interpreter", () => {
  const denied = () => assert.fail("binary launch was reached in package-only mode");
  for (const kind of ["kernel", "cli"]) {
    assert.deepEqual(runCliPackageProbe("windows-package-only", kind, probes, denied), { status: "NOT_RUN" });
  }
  assert.throws(() => runCliPackageProbe("windows-package-only", "other", probes, denied), /Unknown CLI packaging probe/);
  assert.throws(() => runCliPackageProbe("unrecognized", "kernel", probes, denied), /Unknown CLI packaging probe policy/);
});

test("default mode keeps both exact version launch commands", () => {
  const calls = [];
  const probe = (...args) => {
    calls.push(args);
    return { status: 0, stdout: calls.length === 1 ? "duya-kerneld 0.1.0" : "Duya 0.1.0\n" };
  };
  assert.deepEqual(runCliPackageProbe("default", "kernel", probes, probe), { status: "PASSED" });
  assert.deepEqual(runCliPackageProbe("default", "cli", probes, probe), { status: "PASSED" });
  assert.deepEqual(calls, [
    [probes.daemon, ["--version"], { encoding: "utf8" }],
    [probes.node, [probes.cli, "--version"], { cwd: probes.cwd, encoding: "utf8" }],
  ]);
});

test("default probes still fail on version drift or a failed process", () => {
  assert.throws(
    () => runCliPackageProbe("default", "kernel", probes, () => ({ status: 0, stdout: "Wrong binary" })),
    /Invalid Kernel binary/,
  );
  assert.throws(
    () => runCliPackageProbe("default", "cli", probes, () => ({ status: 0, stdout: "Duya 0.0.0" })),
    /version check/,
  );
  for (const kind of ["kernel", "cli"]) {
    assert.throws(() => runCliPackageProbe("default", kind, probes, () => ({ status: 1, stderr: "fixture" })), /fixture/);
  }
});

test("package-only requires exact Node version, executable and license digest pins", () => {
  assert.equal(pinnedWindowsNode(env, env.DUYA_WINDOWS_NODE_VERSION).executableSha256, digest(exe));
  for (const key of Object.keys(env)) {
    assert.throws(() => pinnedWindowsNode({ ...env, [key]: "" }, env.DUYA_WINDOWS_NODE_VERSION), /official Node/);
  }
  assert.throws(() => pinnedWindowsNode(env, "v22.21.0"), /official Node/);
});

test("staged Node and its license are independently byte-verified", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "duya-package-policy-"));
  const files = { executable: path.join(root, "node.exe"), license: path.join(root, "NODE-LICENSE") };
  const pins = pinnedWindowsNode(env, env.DUYA_WINDOWS_NODE_VERSION);
  try {
    await writeFile(files.executable, exe);
    await writeFile(files.license, license);
    assert.deepEqual(await verifyPackagedWindowsNode(files, pins), {
      node: record(exe), nodeLicense: record(license),
    });
    await writeFile(files.license, Buffer.alloc(license.length, 5));
    await assert.rejects(verifyPackagedWindowsNode(files, pins), /official digest pin/);
    await writeFile(files.license, license);
    await writeFile(files.executable, Buffer.alloc(exe.length, 9));
    await assert.rejects(verifyPackagedWindowsNode(files, pins), /official digest pin/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pending native evidence binds the exact runtime and cannot claim either probe passed", () => {
  const runtimeManifest = {
    schema: 1, architecture: target.arch, commit: target.commit,
    files: {
      daemon: record(Buffer.from("daemon fixture")), bridge: record(Buffer.from("bridge fixture")),
      node: record(exe), nodeLicense: record(license), worker: record(Buffer.from("worker fixture")),
    },
  };
  const params = {
    target, version: probes.version, nodePins: pinnedWindowsNode(env, env.DUYA_WINDOWS_NODE_VERSION),
    runtimeManifest, kernelProbe: { status: "NOT_RUN" }, cliProbe: { status: "NOT_RUN" },
  };
  const pending = pendingWindowsValidationReceipt(params);
  assert.equal(NATIVE_VALIDATION_RECEIPT, "native-validation.json");
  assert.equal(pending.mode, "windows-package-only");
  assert.equal(pending.status, "PENDING_NATIVE_VALIDATION");
  assert.equal(pending.sourceCommit, target.commit);
  assert.equal(pending.sourceTree, target.tree);
  assert.deepEqual(pending.runtimeRoles, runtimeManifest.files);
  assert.deepEqual(pending.probes, { kernelVersion: "NOT_RUN", packagedCliVersion: "NOT_RUN" });
  for (const mismatch of [
    { kernelProbe: { status: "PASSED" } }, { cliProbe: undefined },
    { target: { ...target, tree: "short" } },
    { runtimeManifest: { ...runtimeManifest, architecture: "arm64" } },
    { runtimeManifest: { ...runtimeManifest, commit: "c".repeat(40) } },
    { runtimeManifest: { ...runtimeManifest, files: { ...runtimeManifest.files, bridge: undefined } } },
  ]) assert.throws(() => pendingWindowsValidationReceipt({ ...params, ...mismatch }), /bound runtime\/probe evidence/);
});
