import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, _electron } from "@playwright/test";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "duya-shell-smoke-"));
const data = path.join(root, "kernel");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? path.resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
let app;
let daemon;
const mode = process.env.DUYA_SMOKE_MODE ?? "embedded";
const socketPath = path.join(data, "kernel.sock");
async function boot(authenticated) {
  const args = ["serve", "--data-dir", data];
  if (authenticated) args.push("--ws-listen", "127.0.0.1:0", "--ws-token-stdin");
  const running = spawn(env.DUYA_KERNEL_BIN, args, { env, stdio: ["pipe", "ignore", "ignore"] });
  daemon = running;
  running.stdin.on("error", () => {});
  running.stdin.end(authenticated ? randomBytes(32).toString("hex") : undefined);
  const ready = authenticated ? path.join(data, "kernel-endpoint.json") : socketPath;
  await expect.poll(() => fs.stat(ready).then(() => true, () => false)).toBe(true);
}
async function stopDaemon(signal = "SIGINT") {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exited = once(daemon, "exit");
  daemon.kill(signal);
  await exited;
}
try {
  await fs.mkdir(path.join(data, "plugins/notes"), { recursive: true });
  await fs.writeFile(path.join(data, "accounts.json"), JSON.stringify({
    fixture: { meta: { accountId: "acct-local", providerId: "openai", label: "Test account", status: "ready" }, credential: { type: "api_key", key: "test-only" } },
  }), { mode: 0o600 });
  await fs.writeFile(path.join(data, "plugins/notes/duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "notes", name: "Notes fixture", version: "0.1.0",
    contributes: { ui: { entry: "index.html", targets: ["desktop"], trustTier: "sandbox-iframe" } },
  }));
  await fs.writeFile(path.join(data, "plugins/notes/index.html"), "<h1>Sandbox note</h1>");
  if (mode === "attached" || mode === "legacy") await boot(mode === "attached");
  if (mode === "stale") {
    await boot(true);
    await stopDaemon("SIGKILL");
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
  }
  app = await _electron.launch({
    args: [path.join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--lang=en-US"],
    env, timeout: 20_000,
  });
  const win = await app.firstWindow();
  win.setDefaultTimeout(10_000);
  await win.getByRole("heading", { name: "Plugin Hub" }).waitFor();
  const nav = win.getByRole("complementary", { name: "Desktop navigation" });
  const settings = nav.getByRole("button", { name: "Settings" });
  const categories = nav.getByRole("navigation", { name: "Settings categories" });
  const category = name => categories.getByRole("button", { name, exact: true });
  const workspace = nav.getByRole("button", { name: "Back to workspace" });
  const hub = nav.getByRole("button", { name: "Plugin Hub", exact: true });
  const goToHub = async () => {
    await hub.click();
    await win.getByRole("heading", { name: "Plugin Hub" }).waitFor();
  };
  assert.equal((await nav.boundingBox()).width, 48);
  const shell = win.locator("[data-duya-shell]");
  await expect(shell).toHaveAttribute("data-shell-mode", "default");
  await expect(win.locator('[data-duya-slot="hub"]')).toBeVisible();
  if (mode === "legacy") {
    await win.getByRole("alert").filter({ hasText: "without a discoverable protected WebSocket" }).waitFor();
    await app.close(); app = undefined;
    assert.equal(daemon.exitCode, null);
    assert.equal(daemon.signalCode, null);
    console.log("Verified an existing UDS-only Kernel is left running and receives a clear diagnostic.");
  } else {
  await settings.click();
  await expect(category("Models & providers")).toHaveAttribute("aria-current", "page");
  await expect(win.getByRole("heading", { name: "Models & providers" })).toBeVisible();
  await expect(win.getByRole("heading", { name: "Appearance" })).toHaveCount(0);
  await category("Kernel").click();
  await win.getByRole("status").filter({ hasText: "Kernel connected" }).waitFor({ timeout: 20_000 });
  await expect(win.getByRole("button", { name: "Restart", exact: true })).toHaveCount(mode === "attached" ? 0 : 1);
  await win.getByRole("button", { name: "Configure" }).click();
  const external = win.getByRole("dialog", { name: "External Kernel" });
  await expect(external.getByLabel("Connection token")).toHaveAttribute("type", "password");
  await win.keyboard.press("Escape");
  await expect(external).toHaveCount(0);
  await category("Appearance").click();
  const theme = win.getByRole("combobox", { name: "Theme", exact: true });
  await theme.selectOption("light");
  await expect(win.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(win.getByRole("main")).toHaveCSS("background-color", "rgb(250, 250, 250)");
  await theme.selectOption("dark");
  const safeUi = win.getByRole("switch", { name: "Safe UI" });
  await safeUi.click();
  await expect(safeUi).toBeChecked();
  assert.equal(await win.evaluate(() => localStorage.getItem("duya.safeUi")), "true");
  await safeUi.click();
  await expect(win.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(nav).toHaveCSS("background-color", "rgb(36, 36, 36)");
  await expect(win.getByRole("main")).toHaveCSS("background-color", "rgb(31, 31, 31)");
  assert.deepEqual(await win.evaluate(() => Object.keys(window.duyaHost).sort()), ["app", "dialog", "kernel", "shell"]);
  assert.equal(await win.evaluate(async () => {
    const { wsUrl } = await window.duyaHost.kernel.getEndpoint();
    return new Promise(resolve => {
      const socket = new WebSocket(wsUrl);
      socket.onopen = () => { socket.close(); resolve(false); };
      socket.onerror = () => resolve(true);
    });
  }), true);
  await category("Models & providers").click();
  await expect(win.getByLabel("Profile ID", { exact: true })).toHaveCount(0);
  await win.getByRole("button", { name: "Add profile" }).click();
  const add = win.getByRole("dialog", { name: "Add model profile" });
  await expect(add).toBeVisible();
  await add.getByLabel("Provider account").selectOption("acct-local");
  await add.getByLabel("Model ID").fill("fixture-model");
  await add.getByRole("button", { name: "Save profile" }).click();
  await expect(add).toHaveCount(0);
  await win.getByRole("status").filter({ hasText: "Model profile saved." }).waitFor();
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(data, "models.json"), "utf8")).profiles[0],
    { id: "default", providerId: "openai", modelId: "fixture-model", accountId: "acct-local" });
  await win.getByRole("button", { name: "Edit default" }).click();
  const edit = win.getByRole("dialog", { name: "Edit model profile" });
  await expect(edit.getByLabel("Model ID")).toHaveValue("fixture-model");
  await edit.getByRole("button", { name: "Cancel" }).click();
  await expect(edit).toHaveCount(0);
  if (process.env.DUYA_SMOKE_SCREENSHOT) await win.screenshot({ path: process.env.DUYA_SMOKE_SCREENSHOT.replace(/\.png$/, "-settings.png") });
  await category("Plug-ins").click();
  const toggler = win.getByRole("switch", { name: "Coding" });
  await toggler.click(); await expect(toggler).not.toBeChecked();
  await workspace.click();
  await win.getByRole("heading", { name: "Plugin Hub" }).waitFor();
  const coding = win.getByRole("article").filter({ hasText: "Coding" });
  await coding.getByText("Disabled", { exact: true }).waitFor();
  await expect(coding.getByRole("button", { name: "Open Coding" })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Coding", exact: true })).toHaveCount(0);
  await settings.click();
  await category("Plug-ins").click();
  await toggler.click(); await expect(toggler).toBeChecked();
  await workspace.click();
  if (process.env.DUYA_SMOKE_SCREENSHOT) await win.screenshot({ path: process.env.DUYA_SMOKE_SCREENSHOT });
  await expect(nav.getByRole("button", { name: "Coding", exact: true })).toHaveCount(0);
  await coding.getByRole("button", { name: "Open Coding" }).click();
  await expect(nav.getByRole("button", { name: "Coding", exact: true })).toBeVisible();
  await expect(shell).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  const codingViewport = win.locator('[data-duya-slot="viewport"][data-duya-plugin="builtin:duya-coding"]');
  await expect(codingViewport).toBeVisible();
  await expect(codingViewport.locator("[data-duya-workbench]")).toBeVisible();
  // The lazy stylesheet remains cached after switching views, but its styles don't reach the host.
  const scopes = await win.evaluate(() => {
    const view = document.querySelector("[data-duya-workbench]");
    const legacyToken = node => getComputedStyle(node).getPropertyValue("--command-menu-selected").trim();
    return { workspace: legacyToken(view), host: legacyToken(document.body) };
  });
  assert.notEqual(scopes.workspace, "");
  assert.equal(scopes.host, "");
  await expect(win.getByRole("button", { name: "Choose workspace" })).toHaveCSS("background-color", "rgb(36, 36, 36)");
  await win.getByRole("status").filter({ hasText: "No Coding sessions." }).waitFor();
  await settings.click();
  await expect(win.getByText("No Coding sessions.", { exact: false })).not.toBeVisible();
  await workspace.click();
  await win.getByRole("status").filter({ hasText: "No Coding sessions." }).waitFor();
  await goToHub();
  await expect(shell).not.toHaveAttribute("data-active-plugin", /.+/);
  assert.equal(await win.evaluate(() => getComputedStyle(document.body).getPropertyValue("--command-menu-selected").trim()), "");
  await nav.getByRole("button", { name: "Coding", exact: true }).click();
  await win.getByRole("status").filter({ hasText: "No Coding sessions." }).waitFor();
  await goToHub();
  await win.getByRole("article").filter({ hasText: "Notes fixture" }).getByRole("button", { name: "Open Notes fixture" }).click();
  await win.frameLocator('iframe[title="Notes fixture"]').getByRole("heading", { name: "Sandbox note" }).waitFor();
  assert.equal(await win.locator("iframe").getAttribute("sandbox"), "allow-scripts");
  await settings.click();
  await expect(win.locator("iframe")).not.toBeVisible();
  await workspace.click();
  await win.frameLocator('iframe[title="Notes fixture"]').getByRole("heading", { name: "Sandbox note" }).waitFor();
  const endpoint = await win.evaluate(() => window.duyaHost.kernel.getEndpoint()).then(({ mode }) => mode);
  assert.equal(endpoint, mode === "attached" ? "external" : "embedded");
  await app.close(); app = undefined;
  if (mode === "attached") {
    assert.equal(daemon.exitCode, null);
    assert.equal(daemon.signalCode, null);
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
  }
  console.log(`Verified ${mode} Kernel, 48px rail, settings rows and dialogs, authenticated transport, and plug-in views.`);
  }
} finally {
  try { await app?.close(); }
  finally { await stopDaemon(); await fs.rm(root, { recursive: true, force: true }); }
}
