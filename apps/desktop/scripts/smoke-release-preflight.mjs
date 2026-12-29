import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron, expect } from "@playwright/test";
import { checkEmbeddedKernel } from "./check-embedded-kernel.mjs";

assert.ok(process.argv[2], "pass the packaged executable");
const root = await mkdtemp(path.join(tmpdir(), "duya-preflight-"));
let app;
try {
  const env = { ...process.env, DUYA_DATA_ROOT: path.join(root, "data") };
  for (const key of ["DUYA_KERNEL_BIN", "DUYA_KERNELD_BIN", "DUYA_KERNEL_SOCKET",
    "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_WORKBENCH_DEV", "DUYA_DEV_LOCAL_HARNESSES"]) {
    delete env[key];
  }
  app = await _electron.launch({
    executablePath: path.resolve(process.argv[2]),
    args: [`--user-data-dir=${path.join(root, "profile")}`, "--lang=en-US"],
    env,
    timeout: 30_000,
  });
  const window = await app.firstWindow();
  await expect(window.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding", { timeout: 30_000 });
  const endpoint = await window.evaluate(() => globalThis.duyaHost.kernel.getEndpoint());
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  await checkEmbeddedKernel(endpoint, manifest.duya.kernelVersion);
  await expect(window.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  console.log("PASS: packaged Desktop rendered Coding with its protected embedded Kernel.");
} finally {
  await app?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
