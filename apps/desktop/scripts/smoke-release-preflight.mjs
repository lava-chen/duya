import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron, expect } from "@playwright/test";
import { checkEmbeddedKernel } from "./check-embedded-kernel.mjs";
import { finishReleaseSmoke } from "./release-smoke-teardown.mjs";

assert.ok(process.argv[2], "pass the packaged executable");
const root = await mkdtemp(path.join(tmpdir(), "duya-preflight-"));
let app;
let probeError;
const quitEvents = [];
let linuxRequestQuit;
async function armLinuxQuit(target) {
  const token = randomUUID();
  const marker = path.join(root, "request-quit");
  // The inspector only arms the observer. It cannot lose its acknowledgement
  // to app.quit(), because the parent has not issued the quit marker yet.
  const received = await target.evaluate(({ app: electronApp }, { marker, token }) => {
    const fs = process.getBuiltinModule("node:fs");
    if (!fs) throw new Error("Could not use fixture filesystem");
    const expires = Date.now() + 15_000;
    const interval = setInterval(() => {
      if (Date.now() >= expires) { clearInterval(interval); return; }
      let value;
      try { value = fs.readFileSync(marker, "utf8"); }
      catch (error) {
        if (error.code === "ENOENT") return;
        clearInterval(interval);
        process.stderr.write("DUYA_TEST_SHUTDOWN quit-control-error\n");
        return;
      }
      clearInterval(interval);
      if (value !== token) {
        process.stderr.write("DUYA_TEST_SHUTDOWN quit-invalid-marker\n");
        return;
      }
      electronApp.once("before-quit", () => process.stderr.write("DUYA_TEST_SHUTDOWN quit-before\n"));
      electronApp.once("will-quit", () => process.stderr.write("DUYA_TEST_SHUTDOWN quit-will\n"));
      process.stderr.write("DUYA_TEST_SHUTDOWN quit-accepted\n");
      electronApp.quit();
    }, 30);
    interval.unref();
    return token;
  }, { marker, token });
  assert.equal(received === token, true, "quit arm acknowledgement mismatch");
  console.log("TEARDOWN: independent Electron quit observer armed");
  await writeFile(marker + ".tmp", token, { flag: "wx", mode: 0o600 });
  await rename(marker + ".tmp", marker);
  console.log("TEARDOWN: independent quit request published");
}
try {
  const env = { ...process.env, DUYA_DATA_ROOT: path.join(root, "data") };
  for (const key of ["DUYA_KERNEL_BIN", "DUYA_KERNELD_BIN", "DUYA_KERNEL_SOCKET",
    "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_WORKBENCH_DEV", "DUYA_DEV_LOCAL_HARNESSES"]) {
    delete env[key];
  }
  app = await _electron.launch({
    executablePath: path.resolve(process.argv[2]),
    args: [`--user-data-dir=${path.join(root, "profile")}`, "--lang=en-US"],
    env: process.platform === "linux" ? { ...env, DUYA_TEST_TRACE_SHUTDOWN: "1" } : env,
    timeout: 30_000,
  });
  if (process.platform === "linux") {
    let pending = "";
    app.process().stderr?.on("data", chunk => {
      pending += String(chunk);
      const lines = pending.split("\n");
      pending = (lines.pop() ?? "").slice(-512);
      for (const line of lines) {
        if (/^DUYA_TEST_SHUTDOWN [ a-z0-9=_/-]{1,400}$/i.test(line)) console.log(line);
        if (/^DUYA_TEST_SHUTDOWN quit-(?:accepted|before|will)$/.test(line)) quitEvents.push(line);
      }
    });
    linuxRequestQuit = () => armLinuxQuit(app);
  }
  const window = await app.firstWindow();
  await expect(window.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding", { timeout: 30_000 });
  const endpoint = await window.evaluate(() => globalThis.duyaHost.kernel.getEndpoint());
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  await checkEmbeddedKernel(endpoint, manifest.duya.kernelVersion);
  await expect(window.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  console.log("OBSERVED: packaged Desktop rendered Coding with its protected embedded Kernel.");
} catch (error) {
  probeError = error;
}
try {
  await finishReleaseSmoke({
    app,
    requestQuit: linuxRequestQuit,
    removeProfile: async () => {
      if (linuxRequestQuit) {
        assert.deepEqual(quitEvents, ["accepted", "before", "will"].map(event => `DUYA_TEST_SHUTDOWN quit-${event}`));
      }
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    },
  });
} catch (teardownError) {
  if (probeError) throw new AggregateError([probeError, teardownError], "Startup and teardown both failed");
  throw teardownError;
}
if (probeError) throw probeError;
console.log("PASS: packaged Desktop rendered Coding with its protected embedded Kernel and exited cleanly.");
