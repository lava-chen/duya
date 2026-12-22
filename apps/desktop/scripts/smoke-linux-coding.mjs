/** Verify Coding and crash recovery through the actually installed Linux .deb. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { smokeInstalledCoding } from "./smoke-installed-coding.mjs";

assert.equal(process.platform, "linux");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.ok(process.env.RUNNER_TEMP);
const executable = await realpath("/opt/DUYA/duya");
const kernel = await realpath("/opt/DUYA/resources/bin/duya-kerneld");
const probe = fileURLToPath(new URL("./check-linux-owned-kernel.py", import.meta.url));
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "duya-lx-"));

try {
  await smokeInstalledCoding({
    executable,
    root,
    platformLabel: "Linux .deb",
    isolateUnixHome: true,
    async processProbe({ data, ownerPid, kill }) {
      const { stdout } = await promisify(execFile)("python3", [probe,
        "--owned-data", data, "--owner-pid", String(ownerPid),
        "--kernel", kernel, ...(kill ? ["--kill-owned"] : [])],
      { timeout: 15_000 });
      const result = stdout.trim();
      assert.ok(!result || /^[1-9][0-9]*$/.test(result), "Unexpected Kernel probe result");
      return result ? Number(result) : null;
    },
  });
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
