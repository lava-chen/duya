import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, _electron } from "@playwright/test";
import { prepareCodingDev } from "./prepare-coding-dev.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "duya-shell-smoke-"));
const data = path.join(root, "kernel");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? path.resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET", "DUYA_DEV_LOCAL_CODING"]) delete env[key];
let app;
let daemon;
let codingHost;
let fixtureRequests = 0;
let daemonLog = "";
const mode = process.env.DUYA_SMOKE_MODE ?? "embedded";
const socketPath = path.join(data, "kernel.sock");
async function boot(authenticated) {
  const args = ["serve", "--data-dir", data];
  if (authenticated) args.push("--ws-listen", "127.0.0.1:0", "--ws-token-stdin");
  if (mode === "coding-dev") { args.push("--log-level", "debug"); env.RUST_LOG = "debug"; }
  const running = spawn(env.DUYA_KERNEL_BIN, args, { env, stdio: ["pipe", "ignore", mode === "coding-dev" ? "pipe" : "ignore"] });
  running.stderr?.on("data", chunk => { daemonLog = (daemonLog + chunk.toString()).slice(-14000); });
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
    "acct-local": { meta: { accountId: "acct-local", providerId: "openai", authType: "api_key", label: "Test account", status: "ready" }, credential: { type: "api_key", key: "test-only" } },
  }), { mode: 0o600 });
  await fs.writeFile(path.join(data, "plugins/notes/duya-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "notes", name: "Notes fixture", version: "0.1.0",
    contributes: { ui: { entry: "index.html", targets: ["desktop"], trustTier: "sandbox-iframe" } },
  }));
  await fs.writeFile(path.join(data, "plugins/notes/index.html"), "<h1>Sandbox note</h1>");
  if (mode === "coding-dev") {
    await boot(true);
    env.DUYA_DEV_LOCAL_CODING = "1";
    const profile = { id: "default", providerId: "openai", accountId: "acct-local", modelId: "fixture-model" };
    await fs.writeFile(path.join(data, "models.json"), JSON.stringify({ profiles: [profile] }));
    const modelText = "Desktop Coding harness response";
    codingHost = await prepareCodingDev({
      dataDir: data, socketPath, ephemeral: true,
      fetchImpl: async (url) => {
        fixtureRequests += 1;
        const endpoint = new URL(String(url));
        if (endpoint.pathname.endsWith("/chat/completions")) return new Response(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: { role: "assistant", content: modelText }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        return new Response([
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
        { type: "response.output_text.delta", output_index: 0, delta: modelText },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: modelText }] } },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });
    assert.deepEqual(codingHost.registeredHarnesses, ["duya-coding"]);
  }
  if (mode === "attached" || mode === "legacy") await boot(mode === "attached");
  if (mode === "stale") {
    await boot(true);
    await stopDaemon("SIGKILL");
    assert.equal((await fs.lstat(socketPath)).isSocket(), true);
  }
  app = await _electron.launch({
    args: [path.join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--lang=en-US",
      ...(process.env.DUYA_SMOKE_HEADLESS === "1" ? ["--headless", "--ozone-platform=headless"] : [])],
    env, timeout: 20_000,
  });
  const win = await app.firstWindow();
  win.setDefaultTimeout(10_000);
  const hubTitle = win.getByRole("heading", { name: "Plugin Hub" });
  await expect(hubTitle).toBeVisible();
  await expect(hubTitle).toHaveCSS("user-select", "none");
  const nav = win.getByRole("complementary", { name: "Workbench navigation" });
  const settings = nav.getByRole("button", { name: "Settings" });
  const categories = nav.getByRole("navigation", { name: "Settings categories" });
  const category = name => categories.getByRole("button", { name, exact: true });
  const workspace = nav.getByRole("button", { name: "Back", exact: true });
  const hub = nav.getByRole("button", { name: "Plugin Hub", exact: true });
  const goToHub = async () => {
    await hub.click();
    await win.getByRole("heading", { name: "Plugin Hub" }).waitFor();
  };
  assert.equal((await nav.boundingBox()).width, 48);
  const shell = win.locator("[data-duya-shell]");
  await expect(shell).toHaveAttribute("data-shell-mode", "default");
  await expect(win.locator('[data-duya-slot="hub"]')).toBeVisible();
  if (codingHost) {
    const workspaceDir = path.join(root, "coding-workspace");
    await fs.mkdir(workspaceDir);
    const readActors = () => codingHost.sessions.listSessionSummaries();
    await expect(nav.getByRole("button", { name: "Sessions", exact: true })).toHaveCount(0);
    await nav.getByRole("button", { name: "Coding", exact: true }).click();
    await expect(win.getByRole("region", { name: "Coding workspace" })).toBeVisible();
    const newSession = win.getByRole("button", { name: "New session" });
    await expect(newSession).toBeVisible();
    await expect(newSession).toHaveCSS("user-select", "none");
    assert.equal((await readActors()).length, 0);
    await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
    await newSession.click();
    await expect(newSession).toBeEnabled();
    assert.equal((await readActors()).length, 0);
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, workspaceDir);
    await win.getByText("New session isolation", { exact: true }).click();
    await win.getByLabel("Isolation JSON (use absolute roots)").setInputFiles({
      name: "isolation.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ network: "allow", network_hosts: ["example.com"] })),
    });
    await newSession.click();
    await expect.poll(async () => (await readActors()).length).toBe(1);
    const [summary] = await readActors();
    assert.equal(summary.protocol, "duya.coding/v1");
    assert.equal(summary.workspace, workspaceDir);
    const { actor } = await codingHost.client.actors.get(summary.actorId);
    assert.deepEqual(actor.environment?.overrides.network_hosts, ["example.com"]);
    const composer = win.getByRole("textbox", { name: "Message input" });
    await expect(composer).toHaveCSS("user-select", "text");
    await composer.fill("Respond briefly.");
    await composer.selectText();
    assert.equal(await composer.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "Respond briefly.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    try {
      await win.getByText("Desktop Coding harness response", { exact: true }).waitFor({ timeout: 18_000 });
    } catch (error) {
      console.error("Coding smoke renderer:", await win.locator("body").innerText());
      console.error("Coding smoke fixture requests:", fixtureRequests);
      console.error("Coding smoke actor:", JSON.stringify(await codingHost.client.actors.get(summary.actorId)));
      console.error("Coding smoke daemon:", daemonLog);
      console.error("Coding smoke entries:", JSON.stringify(await codingHost.client.actors.entries({ actor_id: summary.actorId })));
      throw error;
    }
    await expect(win.locator("[data-duya-markdown]").filter({ hasText: "Desktop Coding harness response" })).toHaveCSS("user-select", "text");
    await win.reload();
    await win.getByRole("button", { name: "Open Coding" }).click();
    await expect(composer).toBeVisible();
    await settings.click();
    await category("Kernel").click();
    await win.getByRole("button", { name: "Open diagnostics" }).click();
    await expect(win.getByRole("status").filter({ hasText: "Kernel diagnostics" })).toBeVisible();
    await expect(win.getByRole("region", { name: "Kernel actors" })).toBeVisible();
    await expect(composer).toHaveCount(0);
    await win.getByRole("button", { name: "Back to Kernel settings" }).click();
    await expect(category("Kernel")).toHaveAttribute("aria-current", "page");
    await workspace.click();
    await nav.getByRole("button", { name: "Coding", exact: true }).click();
    await expect(composer).toBeVisible();
    assert.equal((await readActors()).length, 1);
    console.log("Verified Desktop dev registers Coding, creates one session after directory selection, completes a local fixture turn, and reuses it after reload.");
  } else if (mode === "legacy") {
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
  await expect(external.getByLabel("Connection token")).toHaveCSS("user-select", "text");
  await expect(external.getByRole("heading")).toHaveCSS("user-select", "none");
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
  await expect(add.getByLabel("Model ID")).toHaveValue("fixture-model");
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
  await win.getByRole("button", { name: "Add profile" }).click();
  await add.getByLabel("Profile ID").fill("alternative");
  await add.getByLabel("Provider account").selectOption("acct-local");
  await add.getByLabel("Model ID").fill("fixture-alternative");
  await add.getByRole("button", { name: "Save profile" }).click();
  await expect(add).toHaveCount(0);
  await win.getByRole("combobox", { name: "Default model" }).selectOption("alternative");
  await win.getByRole("status").filter({ hasText: "Default model saved." }).waitFor();
  const updatedProfiles = JSON.parse(await fs.readFile(path.join(data, "models.json"), "utf8")).profiles;
  assert.equal(updatedProfiles.find(profile => profile.id === "default").modelId, "fixture-alternative");
  assert.equal(updatedProfiles.find(profile => profile.id === "alternative").modelId, "fixture-alternative");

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
  finally { await codingHost?.dispose(); await stopDaemon(); await fs.rm(root, { recursive: true, force: true }); }
}
