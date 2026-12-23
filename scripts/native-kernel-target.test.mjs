import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nativeKernelFilename, requireNativeKernelTarget } from "./native-kernel-target.mjs";

function elf(machine, type = 3) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(0x7f454c46);
  bytes.set([2, 1, 1], 4);
  bytes.writeUInt16LE(type, 16);
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20);
  return bytes;
}

function macho(cpu, type = 2) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(cpu, 4);
  bytes.writeUInt32LE(type, 12);
  return bytes;
}

function pe(machine, flags = 2) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(128, 0x3c);
  bytes.writeUInt32LE(0x4550, 128);
  bytes.writeUInt16LE(machine, 132);
  bytes.writeUInt16LE(240, 148);
  bytes.writeUInt16LE(flags, 150);
  bytes.writeUInt16LE(0x20b, 152);
  return bytes;
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "duya native 架构-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (contents) => {
    const file = join(dir, "fixture");
    writeFileSync(file, contents);
    return file;
  };
}

test("checks matching and mismatched targets independently on all six combinations", t => {
  const file = scratch(t);
  for (const [platform, x64, arm64] of [
    ["linux", elf(0x3e), elf(0xb7)],
    ["darwin", macho(0x01000007), macho(0x0100000c)],
    ["win32", pe(0x8664), pe(0xaa64)],
  ]) {
    for (const [arch, bytes, wrongArch] of [["x64", x64, "arm64"], ["arm64", arm64, "x64"]]) {
      assert.doesNotThrow(() => requireNativeKernelTarget(file(bytes), platform, arch));
      assert.throws(() => requireNativeKernelTarget(file(bytes), platform, wrongArch), /architecture.*expected/);
    }
  }
});

test("rejects other formats, libraries, truncated or unsupported headers", t => {
  const file = scratch(t);
  const fat = Buffer.alloc(32);
  fat.writeUInt32BE(0xcafebabe);
  const overflow = pe(0x8664);
  overflow.writeUInt32LE(0xffffffff, 0x3c);
  for (const [platform, bytes] of [
    ["linux", macho(0x01000007)], ["linux", elf(0x3e, 1)], ["linux", elf(3)],
    ["darwin", fat], ["darwin", macho(0x01000007, 6)], ["darwin", Buffer.alloc(6)],
    ["win32", elf(0x3e)], ["win32", pe(0x8664, 0x2002)], ["win32", overflow],
  ]) assert.throws(() => requireNativeKernelTarget(file(bytes), platform, "x64"));
});

test("selects only native Kernel executable names and supported combinations", t => {
  assert.equal(nativeKernelFilename("win32"), "duya-kerneld.exe");
  assert.equal(nativeKernelFilename("linux"), "duya-kerneld");
  assert.equal(nativeKernelFilename("darwin"), "duya-kerneld");
  assert.throws(() => nativeKernelFilename("unknown"), /platform/);
  assert.throws(() => requireNativeKernelTarget(scratch(t)(elf(0x3e)), "linux", "ia32"), /architecture/);
});
