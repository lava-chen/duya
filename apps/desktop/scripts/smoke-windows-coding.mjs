/** Native hosted Windows wrapper for installed Desktop Coding smoke. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { smokeInstalledCoding } from "./smoke-installed-coding.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.ok(process.env.RUNNER_TEMP);
assert.ok(process.argv[2], "pass the installed executable");
const executable = resolve(process.argv[2]);
const kernelPath = join(dirname(executable), "resources", "bin", "duya-kerneld.exe");
const helper = fileURLToPath(new URL("../../cli/scripts/check-windows-coding.py", import.meta.url));
const run = promisify(execFile);
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "duya windows desktop coding "));
await smokeInstalledCoding({ executable, root, platformLabel: "Windows",
  processProbe: async ({ data, kill }) => {
    const { stdout } = await run("python", [helper, "--owned-state", data,
      "--kernel", kernelPath, ...(kill ? ["--kill-owned"] : [])], { timeout: 25_000 });
    const line = stdout.trim();
    assert.ok(!line || /^\d+$/.test(line), "Unexpected process probe result");
    return line ? Number(line) : null;
  },
});
