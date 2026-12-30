import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  WINDOWS_BRIDGE, WINDOWS_DAEMON, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  stampWindowsNativeBuild, verifyWindowsNativeBuild, verifyWindowsProviderRuntimeParity,
  writeWindowsProviderRuntimeManifest,
} from "../../../scripts/windows-provider-package.mjs";
import { verifyWindowsProviderPack } from "./windows-provider-runtime.mjs";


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
  console.error("fixture: stamp native build", architecture);
  const build = stampWindowsNativeBuild(directory, { architecture, commit: COMMIT });
  console.error("fixture: native receipt written");
  const outDir = path.join(directory, "stage");
  const options = { source, arch: architecture, outDir, worker, node, nodeLicense, commit: COMMIT };
  return { directory, build, source, bridge, outDir, options, architecture };
}

function makeRuntimeManifest(f) {
  fs.mkdirSync(f.outDir);
  const files = { daemon: f.source, bridge: f.bridge, node: f.options.node,
    nodeLicense: f.options.nodeLicense, worker: f.options.worker };
  const staged = Object.fromEntries(Object.entries(files).map(([role, source]) => {
    const destination = path.join(f.outDir, role === "nodeLicense" ? "NODE-LICENSE" : path.basename(source));
    fs.copyFileSync(source, destination);
    return [role, destination];
  }));
  console.error("fixture: write staged manifest");
  writeWindowsProviderRuntimeManifest(path.join(f.outDir, WINDOWS_RUNTIME_MANIFEST), {
    architecture: f.architecture, commit: COMMIT, nativeManifest: f.build, files: staged,
  });
  console.error("fixture: staged manifest written");
  return staged;
}

for (const architecture of ["x64", "arm64"]) {
  test(`stages ${architecture} Windows runtime daemon, bridge, Node/license and worker from one receipt`, t => {
    const f = fixture(t, architecture);
    const staged = makeRuntimeManifest(f);
    assert.equal(path.basename(staged.bridge), WINDOWS_BRIDGE);
    assert.equal(path.basename(staged.nodeLicense), "NODE-LICENSE");
    const packagedDir = path.join(f.directory, "installed");
    fs.mkdirSync(packagedDir);
    // Copy the exact manifest and files explicitly, as installer staging does.
    for (const name of [WINDOWS_RUNTIME_MANIFEST, ...Object.values(staged).map(file => path.basename(file))]) {
      fs.copyFileSync(path.join(f.outDir, name), path.join(packagedDir, name));
    }
    const packaged = Object.fromEntries(Object.entries(staged).map(([role, file]) => [role, path.join(packagedDir, path.basename(file))]));
    const verify = (arch = architecture, commit = COMMIT) =>
      verifyWindowsProviderPack({ staged: f.outDir, packaged: packagedDir, arch, commit });
    assert.throws(() => verify(architecture === "x64" ? "arm64" : "x64"), /expected/);
    assert.throws(() => verify(architecture, "2".repeat(40)), /commit|source|manifest/);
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
  const full = makeRuntimeManifest(f);
  const { worker: _worker, ...incomplete } = full;
  assert.throws(() => writeWindowsProviderRuntimeManifest(path.join(f.outDir, "bad.json"), {
    architecture: f.architecture, commit: COMMIT, nativeManifest: f.build, files: incomplete,
  }), /license, and worker/);
});
