import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { requireWindowsExecutableArch, windowsExecutableArch } from "./windows-pe.mjs";
import { stageKernelBinary } from "../apps/desktop/scripts/stage-kernel-binary.mjs";
import { cliPackageLayout, findNodeLicense } from "../apps/cli/scripts/package-layout.mjs";

function pe(machine, { dll = false, optionalMagic = 0x20b } = {}) {
  const file = Buffer.alloc(512);
  file.writeUInt16LE(0x5a4d, 0);
  file.writeUInt32LE(128, 0x3c);
  file.writeUInt32LE(0x4550, 128);
  file.writeUInt16LE(machine, 132);
  file.writeUInt16LE(240, 148);
  file.writeUInt16LE(dll ? 0x2002 : 2, 150);
  file.writeUInt16LE(optionalMagic, 152);
  return file;
}

function fixture(t, contents) {
  const dir = mkdtempSync(path.join(tmpdir(), "duya-pe-中文 test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "duya-kerneld.exe");
  writeFileSync(binary, contents);
  return { binary, dir };
}

test("enforces the native Windows CLI and Desktop architecture", t => {
  for (const [arch, machine] of [["x64", 0x8664], ["arm64", 0xaa64]]) {
    const { binary, dir } = fixture(t, pe(machine));
    assert.equal(windowsExecutableArch(binary), arch);
    const wrong = arch === "x64" ? "arm64" : "x64";
    assert.throws(() => requireWindowsExecutableArch(binary, wrong), /expected/);
    assert.throws(() => stageKernelBinary({ source: binary, platform: "win32", arch: wrong, outDir: path.join(dir, "app") }), /expected/);
    const result = stageKernelBinary({ source: binary, platform: "win32", arch, outDir: path.join(dir, "app") });
    assert.equal(path.basename(result.destination), "duya-kerneld.exe");
  }
});

test("rejects DLL, PE32, x86, text, and overflowing or truncated headers", t => {
  const overflow = pe(0x8664);
  overflow.writeUInt32LE(0xffffffff, 0x3c);
  for (const invalid of [pe(0x8664, { dll: true }), pe(0x8664, { optionalMagic: 0x10b }),
    pe(0x014c), Buffer.from("nonempty"), pe(0x8664).subarray(0, 170), overflow]) {
    const { binary } = fixture(t, invalid);
    assert.throws(() => windowsExecutableArch(binary), /Expected a Windows|Expected a native/);
  }
});

test("selects Windows-specific filenames and license without changing Unix layout", () => {
  assert.deepEqual(cliPackageLayout("win32", "arm64"), {
    node: "node.exe", daemon: "duya-kerneld.exe", installer: "install.ps1",
    releasePlatform: "win", arch: "arm64",
  });
  assert.equal(cliPackageLayout("win32", "x64").arch, "x64");
  assert.equal(cliPackageLayout("linux", "arm64").daemon, "duya-kerneld");
  assert.equal(cliPackageLayout("darwin", "x64").installer, "install.sh");
  assert.throws(() => cliPackageLayout("win32", "ia32"), /Unsupported/);
  assert.equal(findNodeLicense("/sdk/path/node.exe", "win32", file => file === path.resolve("/sdk/path/LICENSE")), path.resolve("/sdk/path/LICENSE"));
  assert.equal(findNodeLicense("/sdk/path/bin/node", "linux", file => file === path.resolve("/sdk/path/LICENSE")), path.resolve("/sdk/path/LICENSE"));
  assert.throws(() => findNodeLicense("/sdk/node.exe", "win32", () => false), /LICENSE/);
});
