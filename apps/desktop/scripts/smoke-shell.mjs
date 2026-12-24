import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, _electron, chromium } from "@playwright/test";
import { preparePluginDev } from "./prepare-plugin-dev.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "duya-shell-smoke-"));
const data = path.join(root, "kernel");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? path.resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET", "DUYA_DEV_LOCAL_HARNESSES"]) delete env[key];
let app;
let daemon;
let codingHost;
let fixtureRequests = 0;
let nextToolCall;
let nextSpawn;
let nextQuestion;
let daemonLog = "";
let smokeKernelToken;
const mode = process.env.DUYA_SMOKE_MODE ?? "embedded";
const workbenchDemo = process.env.DUYA_SMOKE_WORKBENCH_EXTENSION === "1";
const pptSmoke = process.env.DUYA_SMOKE_PRESENTATION_ROOT;
const socketPath = path.join(data, "kernel.sock");
async function boot(authenticated) {
  const args = ["serve", "--data-dir", data];
  if (authenticated) args.push("--ws-listen", "127.0.0.1:0", "--ws-token-stdin");
  if (mode === "coding-dev") { args.push("--log-level", "debug"); env.RUST_LOG = "debug"; }
  const running = spawn(env.DUYA_KERNEL_BIN, args, { env, stdio: ["pipe", "ignore", mode === "coding-dev" ? "pipe" : "ignore"] });
  running.stderr?.on("data", chunk => { daemonLog = (daemonLog + chunk.toString()).slice(-14000); });
  daemon = running;
  running.stdin.on("error", () => {});
  smokeKernelToken = authenticated ? randomBytes(32).toString("hex") : undefined;
  running.stdin.end(smokeKernelToken);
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
  if (workbenchDemo) {
    await fs.cp(new URL("../../../docs/examples/workbench-ui-plugin/", import.meta.url),
      path.join(data, "plugins", "workbench-demo"), { recursive: true });
  }
  if (pptSmoke) {
    const { createMarketplaceService } = await import("@duya/plugin/node");
    const marketplace = createMarketplaceService({ dataDir: data, catalogFile: path.join(pptSmoke, "catalog", "marketplace-v1.json") });
    await marketplace.install("duya-official.presentations", "0.4.0");
    assert.ok(await fs.stat(path.join(data, "plugins/market-duya-official.presentations/skills/duya-pptx/scripts/publish-preview.py")));
  }
  if (mode === "coding-dev") {
    await boot(true);
    env.DUYA_DEV_LOCAL_HARNESSES = "1";
    const profile = { id: "default", providerId: "openai", accountId: "acct-local", modelId: "gpt-4.1-mini" };
    await fs.writeFile(path.join(data, "models.json"), JSON.stringify({ profiles: [profile] }));
    const modelText = "Desktop Coding harness response";
    codingHost = await preparePluginDev({
      dataDir: data, socketPath, ephemeral: true,
      fetchImpl: async (url) => {
        fixtureRequests += 1;
        const endpoint = new URL(String(url));
        if (nextToolCall || nextSpawn || nextQuestion) {
          const toolName = nextQuestion ? "ask_user" : nextSpawn ? "spawn_agent" : "bash";
          const args = JSON.stringify(nextQuestion ?? nextSpawn ?? { command: nextToolCall });
          nextQuestion = undefined;
          nextSpawn = undefined;
          nextToolCall = undefined;
          const id = "call_" + randomBytes(8).toString("hex");
          if (endpoint.pathname.endsWith("/chat/completions")) return new Response([
            { id, object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{
              index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: toolName, arguments: args } }] }, finish_reason: null,
            }] },
            { id, object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
          const item = { type: "function_call", id, call_id: id, name: toolName, arguments: args };
          return new Response([
            { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
            { type: "response.function_call_arguments.delta", item_id: id, output_index: 0, delta: args },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
          ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
        }
        if (endpoint.pathname.endsWith("/chat/completions")) return new Response(
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: { role: "assistant", content: modelText }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 40 } } })}\n\n` +
          "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        return new Response([
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
        { type: "response.output_text.delta", output_index: 0, delta: modelText },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: modelText }] } },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 100, output_tokens: 2, input_tokens_details: { cached_tokens: 40 } } } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });
    assert.ok(codingHost.registeredHarnesses.includes("duya-coding"));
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
  await expect(win.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  await expect(hubTitle).toHaveCount(0);
  const nav = win.getByRole("complementary", { name: "Workbench navigation" });
  const settings = nav.getByRole("button", { name: "Settings" });
  const categories = nav.getByRole("navigation", { name: "Settings categories" });
  const category = name => categories.getByRole("button", { name, exact: true });
  const workspace = nav.getByRole("button", { name: "Back", exact: true });
  const toolbar = win.locator(".duya-window-titlebar");
  const switcher = nav.getByRole("button", { name: "Switch Harness", exact: true });
  const controls = toolbar.locator(".duya-window-controls");
  const appMenu = toolbar.getByRole("button", { name: "App menu", exact: true });
  await expect(controls).toHaveCSS("-webkit-app-region", "drag");
  await expect(appMenu).toHaveCSS("-webkit-app-region", "no-drag");
  const leftResize = win.getByRole("separator", { name: "Resize left sidebar" });
  const geometry = await leftResize.boundingBox();
  if (geometry) {
    const previous = (await nav.boundingBox()).width;
    await win.mouse.move(geometry.x + geometry.width / 2, geometry.y + 25);
    await win.mouse.down();
    await win.mouse.move(geometry.x + 65, geometry.y + 25, { steps: 8 });
    await win.mouse.up();
    await expect.poll(async () => (await nav.boundingBox()).width).toBeGreaterThan(previous + 30);
    await expect(leftResize).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await leftResize.press("Home");
  }
  const sidebarBody = nav.locator(".duya-sidebar-body");
  await sidebarBody.evaluate(node => {
    const spacer = document.createElement("div");
    spacer.dataset.duyaScrollFixture = "";
    spacer.style.minBlockSize = "200vh";
    node.append(spacer);
  });
  const controlsBefore = await controls.boundingBox();
  await sidebarBody.evaluate(node => { node.scrollTop = 100; });
  await expect(controls).toHaveAttribute("data-sidebar-scrolled", "true");
  assert.deepEqual(await controls.boundingBox(), controlsBefore);
  await sidebarBody.evaluate(node => {
    node.scrollTop = 0;
    node.querySelector("[data-duya-scroll-fixture]").remove();
  });
  await expect(controls).not.toHaveAttribute("data-sidebar-scrolled");
  const goToHub = async () => {
    await toolbar.getByRole("button", { name: "App menu", exact: true }).click();
    const go = win.getByRole("menuitem", { name: "Go", exact: true });
    await go.focus();
    await go.press("ArrowRight");
    await win.getByRole("menuitem", { name: "Harness library", exact: true }).click();
    await expect(hubTitle).toBeVisible();
    await expect(hubTitle).toHaveCSS("user-select", "none");
  };
  await appMenu.click();
  const mainMenu = win.getByRole("menu", { name: "App menu", exact: true });
  await expect(mainMenu.getByRole("menuitem")).toHaveText(["File", "Edit", "View", "Go", "Help"]);
  const help = mainMenu.getByRole("menuitem", { name: "Help", exact: true });
  await help.focus();
  await help.press("ArrowRight");
  const docs = win.getByRole("menuitem", { name: "Duya Documentation", exact: true });
  await expect(docs).toBeFocused();
  await docs.press("ArrowLeft");
  await expect(help).toBeFocused();
  await expect(docs).toHaveCount(0);
  await win.keyboard.press("Escape");
  await appMenu.click();
  await mainMenu.getByRole("menuitem", { name: "View", exact: true }).focus();
  await win.keyboard.press("ArrowRight");
  await win.getByRole("menuitem", { name: "Zoom In", exact: true }).click();
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBeGreaterThan(1);
  await appMenu.click();
  await mainMenu.getByRole("menuitem", { name: "View", exact: true }).focus();
  await win.keyboard.press("ArrowRight");
  await win.getByRole("menuitem", { name: "Actual Size", exact: true }).click();
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBe(1);
  // Test the native editing target without reading or changing the system clipboard.
  await win.evaluate(() => {
    const input = document.createElement("input");
    input.id = "app-menu-edit-fixture";
    input.value = "Duya menu editing";
    document.body.append(input);
    input.focus();
    input.setSelectionRange(0, 0);
  });
  const editFixture = win.locator("#app-menu-edit-fixture");
  await appMenu.click();
  await mainMenu.getByRole("menuitem", { name: "Edit", exact: true }).focus();
  await win.keyboard.press("ArrowRight");
  await win.getByRole("menuitem", { name: /Select All/ }).click();
  await expect.poll(() => editFixture.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd))).toBe("Duya menu editing");
  await editFixture.evaluate(input => input.remove());
  const openCoding = async () => {
    await switcher.click();
    const menu = win.getByRole("menu", { name: "Switch Harness", exact: true });
    await expect(menu).toBeVisible();
    await expect.poll(async () => {
      const [trigger, popup] = await Promise.all([switcher.boundingBox(), menu.boundingBox()]);
      return Boolean(trigger && popup && Math.abs(trigger.y - (popup.y + popup.height) - 4) < 2);
    }).toBe(true);
    await win.getByRole("menuitemcheckbox", { name: "Coding", exact: true }).click();
  };
  const footer = nav.locator(".duya-sidebar-footer");
  const [selectorBox, settingsBox] = await Promise.all([switcher.boundingBox(), settings.boundingBox()]);
  assert.ok(selectorBox.x < settingsBox.x && Math.abs(selectorBox.y + selectorBox.height / 2 - settingsBox.y - settingsBox.height / 2) < 1);
  await toolbar.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(footer).toBeHidden();
  await expect(toolbar.getByRole("button", { name: "App menu" })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Forward", exact: true })).toBeVisible();
  await toolbar.getByRole("button", { name: "Show sidebar" }).click();
  await expect(footer).toBeVisible();
  await switcher.click();
  await win.getByRole("menuitem", { name: "Configure a new Harness…" }).click();
  await expect(category("Plug-ins")).toHaveAttribute("aria-current", "page");
  await expect(win.locator('[data-duya-slot="hub"]')).toBeVisible();
  await workspace.click();
  const shell = win.locator("[data-duya-shell]");
  await expect(shell).toHaveAttribute("data-shell-mode", "default");
  await expect(win.locator('[data-duya-slot="hub"]')).toHaveCount(0);
  if (codingHost) {
    const workspaceDir = path.join(root, "coding-workspace");
    await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "src", "preview.sh"),
      "#!/bin/sh\nset -eu\n\n# Show the workspace name.\nworkspace=\"duya\"\nprintf 'isolated preview: %s\\n' \"$workspace\"\n");
    await fs.writeFile(path.join(workspaceDir, "README.md"), "# Workspace preview\n");
    await fs.writeFile(path.join(workspaceDir, "src", "config.json"), '{"preview":true}\n');
    const runGit = (...args) => execFileSync("git", [
      "-c", "user.name=Duya Test", "-c", "user.email=duya@example.test", "-c", "commit.gpgSign=false",
      "-c", "core.hooksPath=" + path.join(root, "empty-hooks"), ...args,
    ], { cwd: workspaceDir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "empty-gitconfig") }, stdio: "pipe" });
    await fs.writeFile(path.join(workspaceDir, "review.txt"), "header\nbefore line\nfooter\n");
    await fs.writeFile(path.join(workspaceDir, ".env"), "DENIED_FIXTURE=before\n");
    runGit("init", "--initial-branch=work");
    runGit("add", ".");
    runGit("commit", "-m", "base");
    runGit("branch", "review-base");
    await fs.writeFile(path.join(workspaceDir, "committed.txt"), "Committed on the working branch\n");
    runGit("add", "committed.txt");
    runGit("commit", "-m", "work branch");
    await fs.writeFile(path.join(workspaceDir, "review.txt"), "header\nafter line\nfooter\n");
    await fs.writeFile(path.join(workspaceDir, "new-file.txt"), "New working tree file\n");
    await fs.writeFile(path.join(workspaceDir, ".env"), "DENIED_FIXTURE=after\n");
    const readActors = () => codingHost.sessions.listSessionSummaries();
    await expect(nav.getByRole("button", { name: "Sessions", exact: true })).toHaveCount(0);
    await openCoding();
    await expect(win.getByRole("region", { name: "Coding workspace" })).toBeVisible();
    const newSession = nav.getByRole("button", { name: "New chat" });
    await expect(newSession).toBeVisible();
    const sidebarActions = nav.getByRole("navigation", { name: "Session actions", exact: true });
    await expect(sidebarActions.getByRole("button")).toHaveText(["New chat"]);
    await expect(newSession).toHaveCSS("user-select", "none");
    const composer = win.getByRole("textbox", { name: "Message input" });
    const environment = win.getByRole("button", { name: "Environment", exact: true });
    const workspaceTrigger = win.getByRole("button", { name: "Workspace", exact: true });
    await newSession.click();
    await expect(composer).toBeVisible();
    assert.equal((await readActors()).length, 0);
    await environment.click();
    const environmentMenu = win.getByRole("menu", { name: "Environment", exact: true });
    await expect(environmentMenu.getByRole("menuitemcheckbox", { name: "This computer" })).toHaveAttribute("aria-checked", "true");
    await environmentMenu.getByRole("menuitemcheckbox", { name: "This computer" }).click();
    const chooseFolder = async () => {
      await workspaceTrigger.click();
      await win.getByRole("menuitem", { name: "Open folder…" }).click();
    };
    await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
    await chooseFolder();
    await expect(workspaceTrigger).toHaveText("Choose workspace");
    assert.equal((await readActors()).length, 0);
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, workspaceDir);
    await chooseFolder();
    await expect(workspaceTrigger).toHaveText("coding-workspace");
    assert.equal((await readActors()).length, 0);
    await toolbar.getByRole("button", { name: "More actions", exact: true }).click();
    await win.getByRole("menuitem", { name: /New session isolation/ }).click();
    await win.getByLabel("Isolation JSON (use absolute roots)").setInputFiles({
      name: "isolation.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ network: "allow", network_hosts: ["example.com"] })),
    });
    await win.keyboard.press("Escape");
    await expect(composer).toHaveCSS("user-select", "text");
    await expect.poll(() => composer.evaluate(node => {
      const left = node.parentElement.querySelector('[data-slot="leading"] button')?.getBoundingClientRect();
      const right = node.parentElement.querySelector('button[type="submit"]')?.getBoundingClientRect();
      const box = node.parentElement.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(node.parentElement).borderBottomLeftRadius);
      return Boolean(left && right
        && Math.abs(left.left + left.width / 2 - box.left - radius) < 1
        && Math.abs(box.right - right.left - right.width / 2 - radius) < 1
        && Math.abs(box.bottom - left.top - left.height / 2 - radius) < 1
        && Math.abs(box.bottom - right.top - right.height / 2 - radius) < 1);
    })).toBe(true);

    await win.getByRole("button", { name: "Model", exact: true }).click();
    await win.locator('[data-duya-model-options] [title^="gpt-4.1-mini ·"]').click();
    await composer.fill("Respond briefly.");
    await composer.selectText();
    assert.equal(await composer.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "Respond briefly.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(async () => (await readActors()).length).toBe(1);
    const [summary] = await readActors();
    assert.equal(summary.protocol, "duya.coding/v1");
    assert.equal(summary.workspace, workspaceDir);
    const { actor } = await codingHost.client.actors.get(summary.actorId);
    assert.deepEqual(actor.environment?.environment, { kind: "local", id: "local:default" });
    assert.deepEqual(actor.environment?.workspace.roots, [{ path: workspaceDir, mode: "read_write" }]);
    assert.deepEqual(actor.environment?.overrides.network_hosts, ["example.com"]);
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
    const typingSample = win.locator("[data-duya-markdown]").filter({ hasText: "Desktop Coding harness response" }).first();
    await expect(typingSample).toHaveCSS("font-size", "14px");
    await expect(typingSample).toHaveCSS("line-height", "22px");
    await expect(composer).toHaveCSS("font-size", "14px");
    const sessionTitle = nav.getByRole("button", { name: "Respond briefly.", exact: true }).getByText("Respond briefly.");
    await expect(sessionTitle).toHaveCSS("font-size", "13px");
    await win.getByRole("button", { name: "Context window", exact: true }).click();
    const contextMenu = win.getByRole("menu", { name: "Context window" });
    await expect(contextMenu.getByText("Last model request")).toBeVisible();
    const hitRate = contextMenu.locator("dl > div").filter({ hasText: "Prompt cache hit rate" });
    await expect(hitRate.locator("dd")).toHaveText("40%");
    await expect(contextMenu.locator("dl > div").filter({ hasText: "Cache reads" }).locator("dd")).toHaveText("40");
    await expect(contextMenu.getByText("Estimated input breakdown")).toBeVisible();
    await expect(contextMenu.getByText("System instructions", { exact: true })).toBeVisible();
    await expect(contextMenu.getByText("Configured input ceiling")).toBeVisible();
    await win.keyboard.press("Escape");
    const railToggle = toolbar.getByRole("button", { name: "Session Rail", exact: true });
    const sessionRail = win.getByRole("complementary", { name: "Session Rail", exact: true });
    await expect(railToggle).toBeVisible();
    await expect(sessionRail).toHaveCount(0);
    await railToggle.click();
    await expect(sessionRail.getByRole("heading", { name: "Environment", exact: true })).toBeVisible();
    await expect(sessionRail.getByText("This computer", { exact: true })).toBeVisible();
    await expect(sessionRail.getByText("coding-workspace", { exact: true })).toBeVisible();
    await expect(railToggle).toHaveAttribute("aria-expanded", "true");
    await railToggle.click();
    await expect(sessionRail).toHaveCount(0);
    await win.setViewportSize({ width: 1440, height: 900 });
    await toolbar.getByRole("button", { name: "Files", exact: true }).click();
    const filePane = win.getByRole("region", { name: "Files", exact: true });
    await expect(filePane.getByText("Open files appear here")).toBeVisible();
    await filePane.getByRole("button", { name: "src", exact: true }).click();
    await filePane.getByRole("button", { name: "preview.sh", exact: true }).click();
    const code = filePane.locator("pre");
    await expect(code).toHaveText(/isolated preview/);
    await expect(code.locator("span[aria-hidden=true]").first()).toHaveText("1");
    await expect(code.locator(".hljs-built_in").first()).toBeVisible();
    const treePane = filePane.getByRole("complementary", { name: "File tree" });
    assert.ok((await treePane.boundingBox()).x > (await code.boundingBox()).x);
    if (process.env.DUYA_FILES_SCREENSHOT) await win.screenshot({ path: process.env.DUYA_FILES_SCREENSHOT, animations: "disabled" });
    await filePane.getByRole("button", { name: "Hide file tree" }).click();
    await expect(filePane.getByRole("searchbox")).toHaveCount(0);
    await expect(code).toBeVisible();
    const beforeExpand = (await filePane.boundingBox()).width;
    await win.getByRole("button", { name: "Expand file pane" }).click();
    await expect.poll(async () => (await filePane.boundingBox()).width).toBeGreaterThan(beforeExpand);
    await win.getByRole("button", { name: "Restore file pane" }).click();
    await win.getByRole("button", { name: "Close Files" }).click();
    await expect(filePane).toHaveCount(0);
    await toolbar.getByRole("button", { name: "Changes", exact: true }).click();
    const review = win.getByRole("region", { name: "Changes", exact: true });
    const reviewList = review.getByRole("complementary", { name: "Changed files" });
    await expect(reviewList.getByRole("button", { name: /new-file\.txt/ })).toBeVisible();
    await expect(reviewList.getByRole("button", { name: /committed\.txt/ })).toHaveCount(0);
    await expect(reviewList.getByRole("button", { name: /\.env/ })).toHaveCount(0);
    await reviewList.getByRole("button", { name: /review\.txt/ }).click();
    const diff = review.getByRole("region", { name: "review.txt", exact: true });
    await expect(diff.locator('[data-kind="add"] code')).toHaveText("after line");
    await expect(diff.locator('[data-kind="remove"] code')).toHaveText("before line");
    await review.getByRole("button", { name: "Review options" }).click();
    await win.getByRole("menuitemcheckbox", { name: "Side by side" }).click();
    await expect(diff.locator("[data-layout=split]")).toBeVisible();
    const compare = review.getByRole("button", { name: "Compare against" });
    await compare.click();
    const bases = win.getByRole("menu", { name: "Compare against", exact: true });
    const baseMenu = bases.getByRole("menuitem", { name: "Compare against", exact: true });
    await baseMenu.focus();
    await win.keyboard.press("ArrowRight");
    await win.getByRole("menuitemcheckbox", { name: "review-base", exact: true }).click();
    await expect(reviewList.getByRole("button", { name: /committed\.txt/ })).toBeVisible();
    if (process.env.DUYA_REVIEW_SCREENSHOT) {
      await reviewList.getByRole("button", { name: /review\.txt/ }).click();
      await expect(diff.locator('[data-kind="add"] code')).toHaveText("after line");
      await win.mouse.move(810, 35);
      await win.screenshot({ path: process.env.DUYA_REVIEW_SCREENSHOT, animations: "disabled" });
    }
    await win.getByRole("button", { name: "Close Changes" }).click();
    await expect(review).toHaveCount(0);
    async function verifyPresentation(target) {
      await target.getByRole("button", { name: "Presentation preview", exact: true }).click();
      const pane = target.getByRole("region", { name: "Presentation preview" });
      const input = pane.locator("input[type=file]");
      await input.setInputFiles(path.join(pptSmoke, "first"));
      const slide = pane.locator("img");
      await expect.poll(() => slide.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);
      const prior = await slide.getAttribute("src");
      await expect(slide).toHaveAttribute("alt", "Page 1");
      await pane.getByRole("button", { name: "Next page" }).click();
      await expect(slide).toHaveAttribute("alt", "Page 2");
      await expect.poll(() => slide.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);
      await expect(slide).not.toHaveAttribute("src", prior);
      const obsolete = await slide.getAttribute("src");
      await input.setInputFiles(path.join(pptSmoke, "next"));
      await expect(slide).toHaveAttribute("alt", "Page 1");
      await expect.poll(() => slide.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);
      assert.equal(await target.evaluate(url => fetch(url).then(() => false, () => true), obsolete), true);
    }
    if (pptSmoke) {
      await verifyPresentation(win);
      await win.getByRole("button", { name: "Close Presentation preview", exact: true }).click();
      await expect(win.getByRole("region", { name: "Presentation preview" })).toHaveCount(0);
      console.log("PASS native Presentation: real installed bundle, PNG decode, paging, revised snapshot, teardown");
    }
    if (workbenchDemo) {
      const panel = win.locator('iframe[title="Demo panel"]');
      const sidebar = win.locator('iframe[title="Demo sidebar"]');
      await expect(sidebar).toHaveAttribute("sandbox", "");
      await expect(sidebar.contentFrame().locator("body")).toHaveText("Sidebar fixture content");
      await toolbar.getByRole("button", { name: "Demo panel", exact: true }).click();
      await expect(panel).toHaveAttribute("sandbox", "");
      await expect(panel.contentFrame().locator("body")).toHaveText("Panel fixture content");
      const accent = () => shell.evaluate(node => getComputedStyle(node).getPropertyValue("--duya-accent").trim());
      await expect.poll(accent).toBe("#2468ad");
      if (process.env.DUYA_SMOKE_WORKBENCH_WEB === "1") {
        const { createWebServer } = await import("../../web/dist/server/main.js");
        const server = createWebServer();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        let browser;
        try {
          browser = await chromium.launch({ headless: true,
            executablePath: process.env.DUYA_CHROME ?? "/usr/bin/google-chrome" });
          const page = await browser.newPage({ locale: "en-US" });
          await page.goto(`http://127.0.0.1:${server.address().port}/`);
          const webNav = page.getByRole("complementary", { name: "Workbench navigation" });
          await webNav.getByRole("button", { name: "Settings", exact: true }).click();
          await webNav.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Kernel", exact: true }).click();
          await page.getByRole("button", { name: "Configure", exact: true }).click();
          const external = page.getByRole("dialog", { name: "External Kernel" });
          const endpoint = JSON.parse(await fs.readFile(path.join(data, "kernel-endpoint.json"), "utf8"));
          await external.getByLabel("WebSocket address").fill(endpoint.wsUrl);
          await external.getByLabel("Connection token").fill(smokeKernelToken);
          await external.getByRole("button", { name: "Connect", exact: true }).click();
          await expect(page.getByText(/Kernel connected/)).toBeVisible();
          await webNav.getByRole("button", { name: "Back", exact: true }).click();
          const webShell = page.locator("[data-duya-shell]");
          await expect.poll(() => webShell.evaluate(node => getComputedStyle(node).getPropertyValue("--duya-accent").trim())).toBe("#2468ad");
          await expect(page.frameLocator('iframe[title="Demo sidebar"]').locator("body")).toHaveText("Sidebar fixture content");
          await page.getByRole("button", { name: "Demo panel", exact: true }).click();
          const webPanel = page.locator('iframe[title="Demo panel"]');
          await expect(webPanel).toHaveAttribute("sandbox", "");
          await expect(webPanel.contentFrame().locator("body")).toHaveText("Panel fixture content");
          console.log("PASS embedded plug-in: Web under product CSP, Coding panel, sidebar, and theme");
          if (pptSmoke) {
            await verifyPresentation(page);
            const pane = page.getByRole("region", { name: "Presentation preview" });
            // Emulate the browser's user-approved read handle with exact, real proof artifacts.
            // The production renderer never receives this test-only binding.
            let activeProof = "first";
            const proofFiles = new Map();
            for (const label of ["first", "next"]) {
              const folder = path.join(pptSmoke, label);
              const relative = await fs.readdir(folder, { recursive: true, withFileTypes: true });
              const files = new Map();
              for (const entry of relative.filter(item => item.isFile())) {
                const source = path.join(entry.parentPath, entry.name);
                files.set(path.relative(folder, source), Array.from(await fs.readFile(source)));
              }
              proofFiles.set(label, files);
            }
            await page.exposeFunction("readPresentationProof", relative => proofFiles.get(activeProof).get(relative) ?? null);
            await page.evaluate(() => {
              const directory = prefix => ({
                getDirectoryHandle: async segment => directory(prefix + segment + "/"),
                getFileHandle: async segment => ({ getFile: async () => {
                  const bytes = await window.readPresentationProof(prefix + segment);
                  if (!bytes) throw new Error("Missing test artifact");
                  return new File([Uint8Array.from(bytes)], segment);
                } }),
              });
              window.showDirectoryPicker = async () => directory("");
            });
            await pane.getByRole("button", { name: "Open preview folder" }).click();
            const slide = pane.locator("img");
            await expect.poll(() => slide.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
            const old = await slide.getAttribute("src");
            activeProof = "next";
            await expect(slide).not.toHaveAttribute("src", old);
            await expect.poll(() => slide.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
            console.log("PASS Web Presentation: installed bundle, paging, snapshot update and live folder refresh under product CSP");
          }
        } finally {
          await browser?.close();
          await new Promise(resolve => server.close(resolve));
        }
      }
      await settings.click();
      await category("Plug-ins").click();
      await win.getByRole("button", { name: "Details for Workbench demo", exact: true }).click();
      const enable = win.getByRole("switch", { name: "Enable plug-in" });
      await expect(enable).toBeChecked();
      await enable.click();
      await expect(enable).not.toBeChecked();
      await workspace.click();
      await expect(sidebar).toHaveCount(0);
      await expect(panel).toHaveCount(0);
      await expect(toolbar.getByRole("button", { name: "Demo panel", exact: true })).toHaveCount(0);
      await expect.poll(accent).not.toBe("#2468ad");
      console.log("PASS embedded plug-in: native Coding panel, sidebar, theme, and disable cleanup");
    }
    const permissionMode = win.getByRole("button", { name: "Permission mode", exact: true });
    await expect(permissionMode).toHaveText("Ask");
    await expect(permissionMode).toHaveCSS("font-size", "13px");
    const readPolicy = async resource => (await codingHost.client.resources.grants(summary.actorId)).grants
      .find(grant => grant.resource_pattern === resource).policy;
    const readProcessPolicy = () => readPolicy("/process");
    const readMcpPolicy = () => readPolicy("/ext/mcp/*");
    await permissionMode.click();
    await win.getByRole("menuitemcheckbox", { name: /^Auto\b/ }).click();
    const permissionDialog = win.getByRole("dialog", { name: "Switch to Auto?" });
    await expect(permissionDialog).toBeVisible();
    await expect.poll(async () => permissionDialog.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return Math.hypot(rect.x + rect.width / 2 - innerWidth / 2, rect.y + rect.height / 2 - innerHeight / 2);
    })).toBeLessThan(2);
    assert.equal(await readProcessPolicy(), "ask");
    await permissionDialog.getByRole("button", { name: "Enable Auto" }).click();
    await expect(permissionMode).toHaveText("Auto");
    assert.equal(await readProcessPolicy(), "allow");
    assert.equal(await readMcpPolicy(), "ask");
    await permissionMode.click();
    await win.getByRole("menuitemcheckbox", { name: /^Full Pass/ }).click();
    await win.getByRole("dialog", { name: "Switch to Full Pass?" }).getByRole("button", { name: "Enable Full Pass" }).click();
    await expect(permissionMode).toHaveText("Full Pass");
    assert.equal(await readProcessPolicy(), "allow");
    assert.equal(await readMcpPolicy(), "allow");
    await composer.fill("Verify new permission mode.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    await expect(win.getByText("Session permissions updated", { exact: true })).toBeVisible();
    await expect(win.getByText(/capabilities_changed/)).toHaveCount(0);
    await expect(win.getByText("Desktop Coding harness response", { exact: true })).toHaveCount(2);
    await expect(win.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await permissionMode.click();
    await win.getByRole("menuitemcheckbox", { name: /^Ask\b/ }).click();
    await expect(permissionMode).toHaveText("Ask");
    assert.equal(await readProcessPolicy(), "ask");
    assert.equal(await readMcpPolicy(), "ask");

    const approval = win.getByRole("region", { name: "Tool approval" });
    for (const [button, status] of [["Deny", "DENIED"], ["Allow once", "APPROVED"]]) {
      const command = `printf '%s' '${status.toLowerCase()} fixture'${status === "APPROVED" ? " # " + "wide-command-".repeat(60) : ""}`;
      nextToolCall = command;
      await composer.fill(`Test ${status.toLowerCase()} via desktop.`);
      await win.getByRole("button", { name: "Send", exact: true }).click();
      await expect(approval).toBeVisible({ timeout: 15_000 });
      const stop = win.getByRole("button", { name: "Stop", exact: true });
      await expect(stop).toBeVisible();
      assert.equal(await stop.evaluate(node => {
        const button = node.getBoundingClientRect();
        const square = node.firstElementChild.getBoundingClientRect();
        return square.width === square.height && square.width === 10
          && Math.abs(button.x + button.width / 2 - square.x - square.width / 2) < 1
          && Math.abs(button.y + button.height / 2 - square.y - square.height / 2) < 1;
      }), true);

      const toolSummary = win.locator(".duya-tool-group > summary").last();
      await expect(toolSummary).toHaveCSS("font-size", "13px");
      assert.equal(await toolSummary.evaluate(node => {
        const timeline = node.closest("[data-duya-timeline]");
        const prose = timeline?.querySelector('[data-duya-entry="conversation.assistant_turn"] [data-duya-markdown]');
        return Boolean(prose && Math.abs(node.firstElementChild.getBoundingClientRect().left - prose.getBoundingClientRect().left) < 1);
      }), true);
      await expect(approval.getByText("Run this command?", { exact: true })).toBeVisible();
      await expect(approval.getByText(command, { exact: true })).toBeVisible();
      const [trap] = (await codingHost.client.traps.list(summary.actorId, "OPEN")).traps;
      assert.ok(trap);
      const submitApproval = approval.getByRole("button", { name: "Submit", exact: true });
      await expect(submitApproval).toBeDisabled();
      const choice = approval.getByRole("button", { name: button, exact: true });
      await choice.click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      assert.equal((await codingHost.client.traps.list(summary.actorId, "OPEN")).traps[0]?.trap_id, trap.trap_id);
      if (process.env.DUYA_COMPOSER_APPROVAL_SCREENSHOT && status === "DENIED")
        await win.screenshot({ path: process.env.DUYA_COMPOSER_APPROVAL_SCREENSHOT, animations: "disabled" });
      await submitApproval.click();
      await expect(approval).toHaveCount(0);
      await expect.poll(async () => (await codingHost.client.traps.list(summary.actorId)).traps
        .find(item => item.trap_id === trap.trap_id)?.status).toBe(status);
      // A ready Coding session can keep its actor lease; the UI becomes sendable after the turn finishes.
      await expect(win.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 15_000 });
    }
    nextQuestion = { questions: [
      { id: "mode", question: "Which review mode?", options: [{ label: "Fast" }, { label: "Full" }] },
      { id: "scope", question: "What should the review cover?", options: [{ label: "Current changes" }, { label: "Whole project" }] },
    ] };
    await composer.fill("Ask a review question.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    const question = win.locator('[data-duya-composer-cards] [data-duya-interaction="coding.question"]');
    await expect(question).toBeVisible();
    await expect(win.locator('[data-duya-timeline] [data-duya-interaction="coding.question"]')).toHaveCount(0);
    await expect(win.locator("[data-duya-timeline]").getByText(/"uiKind": "coding.question"/)).toHaveCount(0);
    assert.equal(await question.evaluate(node => {
      const dock = node.closest("[data-duya-composer-cards]");
      const input = dock?.nextElementSibling?.getBoundingClientRect();
      const card = node.closest(".duya-composer-request-card")?.getBoundingClientRect();
      return Boolean(input && card && card.bottom <= input.top &&
        Math.abs(card.left - input.left) < 1 && Math.abs(card.width - input.width) < 1);
    }), true);
    await composer.fill("Preserve this draft.");
    await question.getByRole("button", { name: "Full", exact: true }).click();
    await expect(question.getByRole("button", { name: "Full", exact: true })).toHaveAttribute("aria-pressed", "true");
    if (process.env.DUYA_COMPOSER_CARD_SCREENSHOT) await win.screenshot({ path: process.env.DUYA_COMPOSER_CARD_SCREENSHOT, animations: "disabled" });
    await expect(question.getByRole("status")).toHaveText("1/2");
    const continueButton = question.getByRole("button", { name: "Continue", exact: true });
    const otherAnswer = question.getByRole("button", { name: "Write a different answer", exact: true });
    async function expectSameRow(left) {
      const [a, b] = await Promise.all([left.boundingBox(), continueButton.boundingBox()]);
      assert.ok(a && b && a.x < b.x && Math.abs((a.y + a.height / 2) - (b.y + b.height / 2)) < 2);
    }
    await expectSameRow(otherAnswer);
    await otherAnswer.click();
    await expectSameRow(question.getByRole("textbox", { name: "Which review mode?" }));
    await question.getByRole("button", { name: "Full", exact: true }).click();
    await question.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(question.getByRole("status")).toHaveText("2/2");
    await question.getByRole("button", { name: "Previous question", exact: true }).click();
    await expect(question.getByRole("button", { name: "Full", exact: true })).toHaveAttribute("aria-pressed", "true");
    await question.getByRole("button", { name: "Continue", exact: true }).click();
    await question.getByRole("button", { name: "Current changes", exact: true }).click();
    await question.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(composer).toHaveValue("Preserve this draft.");
    await expect(win.getByText("Desktop Coding harness response", { exact: true }).last()).toBeVisible();
    await expect.poll(async () => (await codingHost.client.actors.entries({ actor_id: summary.actorId })).entries.some(
      entry => entry.kind === "conversation.tool_result" && entry.data.toolName === "ask_user" &&
        JSON.stringify(entry.data.output).includes('"mode":"Full"') &&
        JSON.stringify(entry.data.output).includes('"scope":"Current changes"'))).toBe(true);
    console.log("PASS Desktop composer cards: real Kernel question and draft preservation");
    await composer.fill("");
    const backgroundButton = win.getByRole("button", { name: "Background tasks", exact: true });
    await backgroundButton.click();
    const narrowTasks = win.getByRole("region", { name: "Background tasks", exact: true });
    const wideCommand = narrowTasks.locator("summary").filter({ hasText: "wide-command-" });
    await expect(wideCommand).toHaveCount(1);
    await expect.poll(() => wideCommand.evaluate(row => {
      const region = row.closest("section");
      const label = row.querySelector("span[title]");
      const status = row.querySelector("[data-status]");
      return Boolean(region && label && status && label.scrollWidth > label.clientWidth
        && status.getBoundingClientRect().right <= region.getBoundingClientRect().right + 1
        && region.scrollWidth <= region.clientWidth + 1);
    })).toBe(true);
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1450, 930); });
    const resize = win.getByRole("separator", { name: "Resize right panel" });
    await expect(resize).toBeVisible();
    const handle = await resize.boundingBox();
    const drawerWidth = () => resize.evaluate(node => node.parentElement.getBoundingClientRect().width);
    const beforeDrag = await drawerWidth();
    await win.mouse.move(handle.x + handle.width / 2, handle.y + 40);
    await win.mouse.down();
    await win.mouse.move(handle.x - 60, handle.y + 40, { steps: 8 });
    await win.mouse.up();
    await expect.poll(drawerWidth).toBeGreaterThan(beforeDrag + 30);
    await resize.press("Home");
    await win.getByRole("button", { name: "Close Background tasks", exact: true }).click();
    const groupFilter = nav.getByRole("button", { name: "Filter coding-workspace", exact: true });
    await expect(groupFilter.locator("svg.lucide-list-filter")).toHaveCount(1);
    await groupFilter.focus();
    await expect(groupFilter.locator("..")).toHaveCSS("opacity", "1");
    await groupFilter.press("Enter");
    await expect(win.getByRole("menu", { name: "Filter coding-workspace", exact: true }).getByRole("menuitem", { name: /^Group by/ })).toBeVisible();
    await win.keyboard.press("Escape");


    await win.reload();
    // An installed last-used Harness restores directly; the Plugin Hub is not a landing page.
    await expect(win.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
    await expect(composer).toBeVisible();
    await expect(win.getByText("Desktop Coding harness response", { exact: true }).first()).toBeVisible();
    await settings.click();
    await category("Kernel").click();
    await win.getByRole("button", { name: "Open diagnostics" }).click();
    await expect(win.getByRole("status").filter({ hasText: "Kernel diagnostics" })).toBeVisible();
    await expect(win.getByRole("region", { name: "Kernel actors" })).toBeVisible();
    await expect(composer).toHaveCount(0);
    await win.getByRole("button", { name: "Back to Kernel settings" }).click();
    await expect(category("Kernel")).toHaveAttribute("aria-current", "page");
    await workspace.click();
    await openCoding();
    await expect(composer).toBeVisible();
    assert.equal((await readActors()).length, 1);

    const initialSessionRow = nav.getByRole("button", { name: "Respond briefly.", exact: true });
    await expect(initialSessionRow).toBeVisible();
    await newSession.click();
    await composer.fill("Verify session navigation.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    const secondSessionRow = nav.getByRole("button", { name: "Verify session navigation.", exact: true });
    await expect(secondSessionRow).toHaveAttribute("aria-current", "true", { timeout: 18_000 });
    await expect(initialSessionRow).not.toHaveAttribute("aria-current", "true");
    for (const row of [initialSessionRow, secondSessionRow, initialSessionRow]) {
      await row.click();
      await expect(row).toHaveAttribute("aria-current", "true");
      await expect(initialSessionRow).toBeVisible();
      await expect(secondSessionRow).toBeVisible();
      await expect(permissionMode).toHaveCount(1);
      await expect(win.getByRole("button", { name: "Context window", exact: true })).toHaveCount(1);
    }
    await composer.fill("## Long Markdown fixture\n\n" + Array.from({ length: 45 }, (_, index) =>
      `**Paragraph ${index + 1}.** This should be readable within the message bubble.\n\n`).join(""));
    await win.getByRole("button", { name: "Send", exact: true }).click();
    const longBubble = win.locator('[data-duya-entry="conversation.user_msg"]').filter({ hasText: "Long Markdown fixture" });
    await expect(longBubble.getByRole("heading", { name: "Long Markdown fixture" })).toHaveCount(1);
    const scrollableMessage = longBubble.getByRole("region", { name: "User message text" });
    const collapsed = await scrollableMessage.evaluate(node => node.clientHeight);
    await longBubble.getByRole("button", { name: "Show more" }).click();
    await expect(longBubble.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    assert.equal(await scrollableMessage.evaluate((node, before) =>
      node.clientHeight > before && node.scrollHeight > node.clientHeight && getComputedStyle(node).overflowY === "auto", collapsed), true);
    await longBubble.getByRole("button", { name: "Show less" }).click();
    await expect(win.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 15_000 });
    // Create a real Kernel child after the parent's sidebar summaries have already loaded.
    nextSpawn = { prompt: "Read-only child transcript fixture", role: "explorer", mode: "one_shot" };
    await composer.fill("Delegate a transcript check.");
    await win.getByRole("button", { name: "Send", exact: true }).click();
    await expect(win.getByRole("region", { name: "Subagent tasks", exact: true })).toHaveCount(0);
    await win.getByRole("button", { name: "Background tasks", exact: true }).click();
    const background = win.getByRole("region", { name: "Background tasks", exact: true });
    await background.getByRole("button", { name: "Open explorer child session" }).click();
    const match = async () => (await readActors()).find(actor => actor.parentActorId === summary.actorId);
    await expect.poll(async () => Boolean(await match())).toBe(true);
    const child = await match();
    const childTimeline = background.locator(`[data-duya-timeline="${child.actorId}"]`);
    await expect(childTimeline.locator('[data-duya-entry="conversation.user_msg"]').filter({ hasText: "Read-only child transcript fixture" })).toBeVisible();
    await expect(childTimeline.getByText("Desktop Coding harness response", { exact: true })).toBeVisible();
    await expect(initialSessionRow).toHaveAttribute("aria-current", "true");
    await background.getByRole("button", { name: "Back to background tasks" }).click();
    await expect(childTimeline).toHaveCount(0);
    await background.getByRole("button", { name: "Open explorer child session" }).click();
    await expect(childTimeline).toBeVisible();
    console.log("Verified Coding navigation, child transcript from Background tasks, file preview, permission and trap decisions, context usage, and reload.");
  } else if (mode === "legacy") {
    await win.getByRole("alert").filter({ hasText: "without a discoverable protected WebSocket" }).waitFor();
    await app.close(); app = undefined;
    assert.equal(daemon.exitCode, null);
    assert.equal(daemon.signalCode, null);
    console.log("Verified an existing UDS-only Kernel is left running and receives a clear diagnostic.");
  } else {
  await settings.click();
  await category("Models & providers").click();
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
  const theme = win.getByRole("button", { name: /^Theme:/ });
  await theme.click();
  await win.getByRole("menuitemcheckbox", { name: "Light", exact: true }).click();
  await expect(win.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(win.getByRole("main")).toHaveCSS("background-color", "rgb(250, 250, 250)");
  await theme.click();
  await win.getByRole("menuitemcheckbox", { name: "Dark", exact: true }).click();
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
  await win.getByRole("button", { name: "Add model" }).click();
  const add = win.getByRole("dialog", { name: "Add model" });
  await expect(add).toBeVisible();
  await add.getByRole("button", { name: "Configured", exact: true }).click();
  await add.getByRole("button", { name: /^OpenAI 1 account/ }).click();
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
  await win.getByRole("button", { name: "Add model" }).click();
  await add.getByRole("button", { name: "Configured", exact: true }).click();
  await add.getByRole("button", { name: /^OpenAI 1 account/ }).click();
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
  const coding = win.locator('[data-duya-slot="hub"] [data-duya-role="list-row"]').filter({ hasText: "Coding" });
  await coding.getByRole("button", { name: "Details for Coding", exact: true }).click();
  const details = win.getByRole("dialog", { name: "Coding" });
  const toggler = details.getByRole("switch", { name: "Enable plug-in" });
  await toggler.click(); await expect(toggler).not.toBeChecked();
  await details.getByRole("button", { name: "Close" }).click();
  await coding.getByText("Disabled", { exact: true }).waitFor();
  await expect(coding.getByRole("button", { name: "Open Coding" })).toHaveCount(0);
  await switcher.click();
  await expect(win.getByRole("menuitemcheckbox", { name: "Coding", exact: true })).toHaveCount(0);
  await win.keyboard.press("Escape");
  await coding.getByRole("button", { name: "Details for Coding", exact: true }).click();
  await toggler.click(); await expect(toggler).toBeChecked();
  await details.getByRole("button", { name: "Close" }).click();
  if (process.env.DUYA_SMOKE_SCREENSHOT) await win.screenshot({ path: process.env.DUYA_SMOKE_SCREENSHOT });
  await coding.getByRole("button", { name: "Open Coding" }).click();
  await expect(switcher).toHaveText("Coding");
  await expect(nav.locator('[data-duya-sidebar="extensions"]')).toBeVisible();
  await expect(shell).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  const codingViewport = win.locator('[data-duya-slot="viewport"][data-duya-plugin="builtin:duya-coding"]');
  await expect(codingViewport).toBeVisible();
  await expect(codingViewport.locator('[data-duya-workbench="extension-driven"]')).toBeVisible();
  // The lazy stylesheet remains cached after switching views, but its styles don't reach the host.
  const scopes = await win.evaluate(() => {
    const view = document.querySelector('[data-duya-workbench="extension-driven"]');
    const legacyToken = node => getComputedStyle(node).getPropertyValue("--command-menu-selected").trim();
    return { workspace: legacyToken(view), host: legacyToken(document.body) };
  });
  assert.notEqual(scopes.workspace, "");
  assert.equal(scopes.host, "");
  await expect(codingViewport.locator('[data-duya-sidebar="extensions"]')).toHaveCount(0);
  await win.getByRole("status").filter({ hasText: "No active session" }).waitFor();
  await settings.click();
  await expect(win.getByText("No active session", { exact: false })).not.toBeVisible();
  await workspace.click();
  await win.getByRole("status").filter({ hasText: "No active session" }).waitFor();
  await goToHub();
  await expect(win.locator('[data-duya-slot="viewport"]')).not.toBeVisible();
  assert.equal(await win.evaluate(() => getComputedStyle(document.body).getPropertyValue("--command-menu-selected").trim()), "");
  await openCoding();
  await win.getByRole("status").filter({ hasText: "No active session" }).waitFor();
  await goToHub();
  await win.getByRole("button", { name: "Open Notes fixture", exact: true }).click();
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
  console.log(`Verified ${mode} Kernel, single sidebar, settings rows and dialogs, authenticated transport, and plug-in views.`);
  }
} finally {
  try { await app?.close(); }
  finally { await codingHost?.dispose(); await stopDaemon(); await fs.rm(root, { recursive: true, force: true }); }
}
