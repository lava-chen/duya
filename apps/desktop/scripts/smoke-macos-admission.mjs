import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, constants, mkdtemp, realpath } from "node:fs/promises";
import { cleanupMacFixtureProvider, probeMacKernel } from "./macos-kernel-process.mjs";

const [kernelArg, arch, mode = "admission", ...extra] = process.argv.slice(2);
assert.equal(process.platform, "darwin", "This probe needs native macOS");
assert.ok(kernelArg && ["x64", "arm64"].includes(arch) && ["admission", "full-session"].includes(mode) && !extra.length,
  "Usage: smoke-macos-admission.mjs <built duya-kerneld> <x64|arm64> [admission|full-session]");
assert.equal(process.arch, arch, "Run using native Node for the selected architecture");
assert.notEqual(execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"],
  { encoding: "utf8" }).trim(), "1", "Rosetta isn't a native acceptance run");
const kernel = await realpath(kernelArg);
await access(kernel, constants.X_OK);
const main = await realpath(new URL("../dist-electron/main.cjs", import.meta.url));
await access(new URL("../dist-electron/posix-provider/provider-worker.cjs", import.meta.url), constants.R_OK);
const { smokeInstalledCoding } = await import("./smoke-installed-coding.mjs");
const root = await mkdtemp("/tmp/duya-mac-admit.");
await smokeInstalledCoding({
  unpackaged: { main, kernel, mode },
  root,
  platformLabel: "macOS unpackaged",
  processProbe: args => probeMacKernel({ ...args, kernelPath: kernel }),
  isolateUnixHome: true,
  cleanupProvider: cleanupMacFixtureProvider,
});
