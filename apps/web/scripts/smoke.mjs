import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createLocalWorkspaceBinding, DuyaSessionClient } from "@duya/client";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { createWebServer } from "../dist/server/main.js";
import manifest from "@duya/agent-coding/duya-plugin.json" with { type: "json" };

const root = await mkdtemp(join(tmpdir(), "duya-web-smoke-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
const token = randomBytes(32).toString("hex");
const server = createWebServer();
let daemon;
let browser;
let kernel;

try {
  const skillDirectory = join(workspace, ".duya/skills/review");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(join(skillDirectory, "SKILL.md"), "---\nname: Review checklist\ndescription: Review workspace changes\n---\n# Checklist\n");
  await mkdir(data, { recursive: true });
  await writeFile(join(workspace, "example.txt"), "browser workspace preview");
  await writeFile(join(root, "outside.txt"), "outside workspace");
  await symlink(join(root, "outside.txt"), join(workspace, "outside-link.txt"));
  for (const target of ["web", "desktop"]) {
    const dir = join(data, "plugins", target);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "duya-plugin.json"), JSON.stringify({
      id: target, name: target + " fixture", ...(target === "web" ? { assets: { skillsDir: "skills" } } : {}), contributes: { ui: { entry: "index.html", targets: [target] } },
    }));
    await writeFile(join(dir, "index.html"), "<h1>Isolated plugin</h1>");
    if (target === "web") {
      const skill = join(dir, "skills", "fixture");
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: Packaged skill\ndescription: Available from an installed plug-in\n---\n");
    }
  }
  const binary = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
  daemon = spawn(binary, ["serve", "--data-dir", data, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  daemon.stdin.end(token);
  let endpoint;
  for (let attempt = 0; attempt < 100 && !endpoint; attempt++) {
    try { endpoint = JSON.parse(await readFile(join(data, "kernel-endpoint.json"), "utf8")); }
    catch { await setTimeout(50); }
  }
  assert.ok(endpoint, "Kernel should publish its protected endpoint");
  kernel = await connectWsClient(endpoint.wsUrl, { token });
  const session = new DuyaSessionClient(kernel);
  const actor = await session.createSession({
    harnessSpec: { type: "template", name: manifest.agent.harnessName },
    protocol: manifest.agent.protocol.id,
    traits: manifest.agent.protocol.traits,
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_only" }],
    environment: createLocalWorkspaceBinding(workspace, "read_only"),
    grants: [{ resource_pattern: "/fs", actions: ["read", "readdir", "stat"], policy: "allow", constraints: {}, expires_at_ms: null }],
  });
  await assert.rejects(session.readWorkspaceFile(actor.actor_id, "../outside.txt"));
  await assert.rejects(session.readWorkspaceFile(actor.actor_id, "outside-link.txt"));

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME });
  const page = await browser.newPage({ locale: "en-US", colorScheme: "dark", viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  await categories.getByRole("button", { name: "Kernel", exact: true }).click();
  await page.getByRole("button", { name: "Configure", exact: true }).click();
  const external = page.getByRole("dialog", { name: "External Kernel" });
  await external.getByLabel("WebSocket address").fill(endpoint.wsUrl);
  await external.getByLabel("Connection token").fill(token);
  await external.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByText(/Kernel connected/).waitFor();
  await categories.getByRole("button", { name: "Plug-ins", exact: true }).click();
  const hub = page.getByRole("region", { name: "Plugin Hub" });
  const search = hub.getByRole("searchbox");
  await hub.getByRole("button", { name: "Details for web fixture" }).waitFor();
  if (process.env.DUYA_HUB_SCREENSHOT) await page.screenshot({ path: process.env.DUYA_HUB_SCREENSHOT });
  const source = hub.getByRole("button", { name: "Filter by source" });
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "Built-in" }).click();
  assert.equal(await hub.getByRole("button", { name: "Details for web fixture" }).count(), 0);
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "All sources" }).click();
  await search.fill("does-not-exist");
  await hub.getByText("No matching plug-ins.").waitFor();
  await search.fill("web fixture");
  assert.equal(await hub.getByRole("button", { name: "Details for Coding" }).count(), 0);
  await hub.getByRole("button", { name: "Details for web fixture" }).click();
  const details = page.getByRole("main").filter({ has: page.getByRole("heading", { name: "web fixture", exact: true }) });
  await details.getByRole("switch", { name: "Enable plug-in" }).click();
  await details.getByText("Disabled", { exact: true }).waitFor();
  await details.getByRole("switch", { name: "Enable plug-in" }).click();
  await details.getByText("Enabled", { exact: true }).waitFor();
  await details.getByRole("button", { name: "Back to plug-ins" }).click();
  await details.waitFor({ state: "hidden" });
  await search.clear();
  await hub.getByRole("button", { name: "View options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Group by" }).press("ArrowRight");
  await page.getByRole("menuitemcheckbox", { name: "No grouping" }).click();
  await hub.getByRole("heading", { name: /^Available plug-ins/ }).waitFor();
  const morePlugins = hub.getByRole("button", { name: /^Show \d+ more$/ });
  if (await morePlugins.isVisible()) await morePlugins.click();
  await hub.getByRole("button", { name: "Details for web fixture" }).waitFor();
  await hub.getByRole("button", { name: "Details for Coding" }).waitFor();
  await hub.getByRole("button", { name: "Agent Harness", exact: true }).click();
  await source.waitFor();
  await hub.getByRole("button", { name: "Details for Coding" }).waitFor();
  assert.equal(await hub.getByRole("button", { name: "Details for web fixture" }).count(), 0);
  await hub.getByRole("button", { name: "MCP", exact: true }).click();
  await hub.getByRole("heading", { name: "Connect tools with MCP" }).waitFor();
  await hub.getByRole("button", { name: "How to configure" }).click();
  await page.getByRole("dialog", { name: "Configure MCP" }).waitFor();
  await page.keyboard.press("Escape");
  await writeFile(join(data, "mcp.json"), JSON.stringify({ servers: [{ id: "configured-demo", enabled: true, token: "fixture-secret-never-render" }] }));
  await kernel.resources.registerProvider({
    prefix: "/ext/mcp/docs/",
    endpoint: { type: "unix_socket", path: join(root, "unused-mcp-fixture.sock") },
    descriptors: [{ resource: "/ext/mcp/docs/tools/search", action: "call", description: "Search", args_schema: null,
      result_schema: null, side_effect: false, fast_path: false }],
  });
  await hub.getByRole("button", { name: "Refresh", exact: true }).click();
  await hub.getByText("Configured · not mounted", { exact: true }).waitFor();
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "Configuration file" }).click();
  assert.equal(await hub.getByRole("button", { name: "Details for docs" }).count(), 0);
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "All sources" }).click();
  if (process.env.DUYA_HUB_MCP_SCREENSHOT) await page.screenshot({ path: process.env.DUYA_HUB_MCP_SCREENSHOT });
  await hub.getByRole("button", { name: "Details for docs" }).click();
  const mcpDetails = page.getByRole("dialog", { name: "docs" });
  await mcpDetails.getByRole("group", { name: "MCP tools" }).getByText("search").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await hub.getByText("fixture-secret-never-render").count(), 0);
  await hub.getByRole("button", { name: "Refresh", exact: true }).click();
  await hub.getByText("Configured · not mounted", { exact: true }).waitFor();
  await hub.getByRole("button", { name: "Skills", exact: true }).click();
  const account = "duya-connection-" + "a".repeat(24);
  await kernel.resources.registerProvider({
    prefix: "/ext/mcp/" + account + "/",
    endpoint: { type: "unix_socket", path: join(root, "unused-app-fixture.sock") },
    descriptors: [{ resource: "/ext/mcp/" + account + "/tools/get_me/" + "b".repeat(64), action: "call",
      description: "[App: GitHub] Get user", args_schema: null, result_schema: null, side_effect: false, fast_path: false }],
  });
  await hub.getByRole("button", { name: "Apps", exact: true }).click();
  await hub.getByRole("button", { name: "Tools for GitHub · aaaaaa" }).click();
  await page.getByRole("dialog", { name: "GitHub · aaaaaa" }).getByText("get_me", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await hub.getByRole("button", { name: "Skills", exact: true }).click();
  await hub.getByRole("button", { name: "Details for Packaged skill" }).waitFor();
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "Workspace", exact: true }).click();
  await hub.getByLabel("Workspace").selectOption(actor.actor_id);
  const workspaceSkill = hub.getByRole("button", { name: "Details for Review checklist" });
  await workspaceSkill.waitFor();
  if (process.env.DUYA_HUB_SKILLS_SCREENSHOT) await page.screenshot({ path: process.env.DUYA_HUB_SKILLS_SCREENSHOT });
  await hub.getByRole("heading", { name: /^Workspace skills/ }).waitFor();
  assert.equal(await hub.getByRole("button", { name: "Details for Packaged skill" }).count(), 0);
  await workspaceSkill.waitFor();
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "Plug-ins", exact: true }).click();
  assert.equal(await hub.getByLabel("Workspace").count(), 0);
  await hub.getByRole("button", { name: "Details for Packaged skill" }).waitFor();
  await source.click();
  await page.getByRole("menuitemcheckbox", { name: "Workspace", exact: true }).click();
  await workspaceSkill.click();
  await page.getByRole("dialog", { name: "Review checklist" }).getByText("Review workspace changes").waitFor();
  await page.keyboard.press("Escape");
  await hub.getByRole("button", { name: "Plug-ins", exact: true }).click();
  await search.fill("web fixture");
  await hub.getByRole("button", { name: "Details for web fixture" }).waitFor();
  await hub.getByRole("button", { name: "Open web fixture" }).waitFor();
  await page.setViewportSize({ width: 720, height: 720 });
  assert.equal(await hub.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Open web fixture" }).click();
  await page.frameLocator('iframe[title="web fixture"]').getByRole("heading", { name: "Isolated plugin" }).waitFor();
  const sidebar = page.getByRole("complementary", { name: "Workbench navigation" });
  assert.equal(await sidebar.getByRole("button", { name: "Plugin Hub", exact: true }).count(), 0);
  await sidebar.getByRole("button", { name: "Switch Harness", exact: true }).click();
  await page.getByRole("menuitem", { name: "Plugin Hub", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Open desktop fixture" }).count(), 0);
  await page.getByRole("button", { name: "Open Coding" }).click();
  await page.getByRole("region", { name: "Coding workspace" }).waitFor();
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "example.txt" }).click();
  await page.getByText("browser workspace preview").waitFor();
  assert.deepEqual(errors, []);
  process.stdout.write("Web smoke passed: authenticated Kernel, plug-in management, plugin isolation and workspace preview.\n");
} finally {
  kernel?.close();
  await browser?.close();
  server.close();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGINT");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
