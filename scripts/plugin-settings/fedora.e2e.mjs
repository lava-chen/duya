import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveKerneldBinary } from "@duya/client/host";
import { chromium } from "playwright";
import { createServer } from "vite";

const dataDir = await mkdtemp(join(tmpdir(), "duya-plugin-settings-"));
const token = randomBytes(32).toString("hex");
let daemon, server, browser;
try {
  daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"],
    { stdio: ["pipe", "ignore", "inherit"] });
  daemon.stdin.end(token);
  let wsUrl;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    wsUrl = await readFile(join(dataDir, "kernel-endpoint.json"), "utf8").then(text => JSON.parse(text).wsUrl, () => undefined);
    if (!wsUrl) await delay(50);
  }
  assert(wsUrl);
  server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width: 1180, height: 780 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(input => { window.fixture = input; }, { wsUrl, token, theme: "dark" });
  const url = new URL("/scripts/plugin-settings/index.html", server.resolvedUrls.local[0]).href;
  await page.goto(url);
  await page.getByText("Grouped conversation active").waitFor();
  await page.getByRole("button", { name: "Switch Harness" }).click();
  await page.getByRole("menuitem", { name: "Plugin Hub" }).click();
  await page.getByRole("button", { name: "Details for Notebook" }).click();
  await page.getByRole("heading", { name: "Notebook", level: 1 }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.getByText("Notebook workspace").count(), 0);
  const restore = page.getByRole("switch", { name: "Restore the last note" });
  assert(await restore.isChecked());
  const identifier = page.getByText("Identifier", { exact: true });
  const settingsBox = await restore.boundingBox();
  const metadataBox = await identifier.boundingBox();
  assert(settingsBox && metadataBox && settingsBox.y < metadataBox.y, "Notebook settings must appear above plug-in metadata");
  await restore.click();
  assert.equal(await restore.isChecked(), false);
  await page.getByRole("switch", { name: "Enable plug-in" }).click();
  await page.getByText("Disabled", { exact: true }).waitFor();
  const hasPersisted = await readFile(join(dataDir, "plugins.json"), "utf8").then(
    content => JSON.parse(content).disabled.includes("builtin:duya-notebook"), () => false);
  assert(hasPersisted);
  if (process.env.DUYA_SETTINGS_SCREENSHOT) await page.screenshot({ path: process.env.DUYA_SETTINGS_SCREENSHOT });
  await page.getByRole("button", { name: "Back to plug-ins" }).click();
  await page.getByRole("button", { name: "Details for Background" }).click();
  await page.getByRole("heading", { name: "Background service settings" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open plug-in" }).count(), 0);
  await page.getByRole("button", { name: "Back to plug-ins" }).click();
  await page.getByRole("button", { name: "Details for Coding" }).click();
  await page.getByRole("switch", { name: "Show raw conversation entries" }).click();
  await page.getByRole("button", { name: "Open plug-in" }).click();
  await page.getByText("Raw entries active").waitFor();
  await page.setViewportSize({ width: 660, height: 700 });
  await page.goto(`${url}?theme=light`);
  await page.getByText("Raw entries active").waitFor();
  await page.getByRole("button", { name: "Switch Harness" }).click();
  await page.getByRole("menuitem", { name: "Plugin Hub" }).click();
  await page.getByRole("button", { name: "Details for Notebook" }).click();
  assert.equal(await page.getByRole("switch", { name: "Restore the last note" }).isChecked(), false);
  assert.equal(await page.getByRole("switch", { name: "Enable plug-in" }).isChecked(), false);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("Chromium + Fedora Kernel: details navigation, selected settings, persistent enable and preferences, live Coding display, settings-only service and narrow light layout passed.");
} finally {
  await browser?.close();
  await server?.close();
  if (daemon && daemon.exitCode === null) { const done = once(daemon, "exit"); daemon.kill(); await done; }
  await rm(dataDir, { recursive: true, force: true });
}
