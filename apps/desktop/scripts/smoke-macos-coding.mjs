/** Called with the installed executable copied out of the read-only DMG. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { cleanupMacFixtureProvider, probeMacKernel } from "./macos-kernel-process.mjs";
import { smokeInstalledCoding } from "./smoke-installed-coding.mjs";

const [main, arch] = process.argv.slice(2);
assert.equal(process.platform, "darwin", "The installed Desktop smoke needs macOS");
assert.ok(main?.endsWith("/DUYA.app/Contents/MacOS/DUYA") && ["x64", "arm64"].includes(arch),
  "pass the copied DMG executable and native target architecture");
assert.equal(process.arch, arch, "Node runtime must use the target's native architecture");
assert.notEqual(execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8" }).trim(), "1");
const executable = await realpath(main);
const kernelPath = await realpath(join(executable, "../../Resources/bin/duya-kerneld"));
// Keep the UDS address below macOS's path limit without overriding the
// product's endpoint selection; all state still goes under a new temp root.
const root = await mkdtemp("/tmp/duya-mac-coding.");
await smokeInstalledCoding({ executable, root, platformLabel: `macOS ${arch}`,
  processProbe: parameters => probeMacKernel({ ...parameters, kernelPath }),
  isolateUnixHome: true, cleanupProvider: cleanupMacFixtureProvider,
});
