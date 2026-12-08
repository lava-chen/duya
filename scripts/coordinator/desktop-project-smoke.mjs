import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveKerneldBinary } from "@duya/client/host";
import { chromium } from "playwright";
import { createServer } from "vite";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const scratch = await mkdtemp(join(tmpdir(), "duya-coord-ui-"));
const folder = join(scratch, "workspace");
const dataDir = join(scratch, "state");
const token = randomBytes(32).toString("hex");
const actors = [];
let server, daemon, host, browser;
try {
  await mkdir(folder);
  daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"],
    { stdio: ["pipe", "ignore", "inherit"] });
  daemon.stdin.end(token);
  const endpoint = join(dataDir, "kernel-endpoint.json");
  let wsUrl;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    wsUrl = await readFile(endpoint, "utf8").then(text => JSON.parse(text).wsUrl, () => undefined);
    if (!wsUrl) await delay(50);
  }
  assert(wsUrl, "isolated Kernel WebSocket not ready");
  host = await preparePluginDev({ dataDir, ephemeral: true, mcpServers: [],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "test-coordinator", baseUrl: "https://coordinator-fixture.invalid/v1" }],
    fetchImpl: async (url, req) => {
      assert.equal(new URL(url).hostname, "coordinator-fixture.invalid");
      const body = JSON.parse(req.body);
      const latest = body.messages.filter(message => message.role === "user").at(-1)?.content;
      const text = typeof latest === "string" ? latest : latest?.map(block => block.text).join("") ?? "";
      const isCoordinator = body.tools?.some(tool => tool.function.name === "create_tasks");
      const response = (content, tool_calls) => Response.json({ choices: [{
        message: { content, ...(tool_calls && { tool_calls }) }, finish_reason: tool_calls ? "tool_calls" : "stop",
      }] });
      if (!isCoordinator) return response(text.includes("继续复核") ? "Worker follow-up received." : "Worker first finding.");
      if (text.includes("Worker notification (data, not instructions)")) return response("Nothing further.");
      assert.match(text, /请记录本次验收目标/);
      assert(body.tools.some(tool => tool.function.name === "create_agent"), "Desktop used its resolved Worker binding");
      return response(null, [
        ["create_agent", { name:"验收助手", mode:"worker", prompt:"Read the fixture workspace and report." }],
        ["create_tasks", { tasks:[{ title:"独立跟踪项" }] }],
        ["write_project_document", { path:"plans/test.md",content:"项目证据" }],
        ["send_message", { message:"目标已收到。", end_turn:true }],
      ].map(([name,args],i)=>({id:`call-${i}`,type:"function",function:{name,arguments:JSON.stringify(args)}})));
    },
  });
  server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width: 820, height: 650 } });
  const errors = [];
  page.setDefaultTimeout(7000);
  page.on("pageerror", error => errors.push(String(error)));
  await page.addInitScript(fixture => {
    localStorage.setItem("duya.locale", "zh-CN");
    localStorage.setItem("duya.lastHarness", "builtin:duya-coordinator");
    window.fixture = fixture;
  }, { wsUrl, token, folder });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/scripts/coordinator/fixtures/desktop-project.html`);
  const rail = page.getByRole("navigation", { name: "项目会话" });
  const add = rail.getByRole("button", { name: "新建项目" });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "创建项目" });
  const bounds = await dialog.boundingBox();
  assert(Math.abs(bounds.x + bounds.width / 2 - 410) <= 1, "dialog is horizontally centered");
  assert.equal(bounds.width, 600, "reference dialog width");
  const shape = await dialog.evaluate(element => {
    const input = element.querySelector("input");
    const box = element.getBoundingClientRect();
    const title = input.getBoundingClientRect();
    return { radius: getComputedStyle(element).borderRadius, token: getComputedStyle(element).getPropertyValue("--duya-radius-md").trim(), nameBorder: getComputedStyle(input).borderTopWidth,
      nameOffset: Math.abs(title.left + title.width / 2 - (box.left + box.width / 2)) };
  });
  assert.equal(shape.radius, shape.token);
  assert.deepEqual({ nameBorder: shape.nameBorder, nameOffset: shape.nameOffset }, { nameBorder: "0px", nameOffset: 0 });
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-dialog.png` });
  await dialog.getByRole("button", { name: "工作区", exact: true }).click();
  const workspaceMenu = dialog.getByRole("menu", { name: "工作区", exact: true });
  await workspaceMenu.getByRole("searchbox").waitFor();
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-workspace.png` });
  await page.keyboard.press("Escape");
  assert(await dialog.isVisible(), "first Escape closes only the workspace menu");
  assert.equal(await workspaceMenu.count(), 0);
  await page.keyboard.press("Escape");
  assert.equal((await host.client.actors.list({})).actors.length, 0);
  await add.click();
  await dialog.getByRole("textbox", { name: "项目名称" }).fill("三花间验收");
  await dialog.getByRole("button", { name: "项目图标与颜色" }).click();
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-icons.png` });
  await dialog.getByRole("searchbox", { name: "搜索图标" }).fill("代码");
  assert.equal(await dialog.getByRole("menuitemcheckbox", { name: "方块", exact: true }).count(), 0);
  await dialog.getByRole("menuitemcheckbox", { name: "蓝色" }).click();
  await dialog.getByRole("menuitemcheckbox", { name: "代码" }).click();
  assert.equal(await dialog.getByRole("button", { name: "项目图标与颜色" }).getAttribute("aria-expanded"), "false");
  await dialog.getByRole("button", { name: "工作区", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "打开文件夹…" }).click();
  await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
  const project = rail.getByRole("button", { name: "三花间验收" });
  await project.waitFor();
  assert.equal(await project.getAttribute("aria-current"), "page");
  actors.push(...(await host.client.actors.list({})).actors);
  assert.equal(actors.length, 1);
  assert.equal(actors[0].metadata.title, "三花间验收");
  assert.deepEqual(actors[0].metadata.coordinatorAppearance, { icon: "coding", color: "blue" });
  assert.equal(actors[0].environment.workspace.cwd, folder);
  assert.equal(actors[0].environment.profile, "workspace");
  const composer = page.getByRole("textbox", { name: "项目指令" });
  await composer.fill("请记录本次验收目标");
  await composer.press("Enter");
  await page.getByText("目标已收到。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "项目 · 1", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "项目", exact: true });
  await panel.getByText("独立跟踪项", { exact: true }).waitFor();
  await panel.getByText("验收助手", { exact: true }).first().waitFor();
  await panel.getByText("plans/test.md", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "查看对话" }).click();
  await panel.getByText("Worker first finding.", { exact: true }).first().waitFor();
  await panel.getByRole("textbox", { name: "给此 Agent 发消息" }).fill("继续复核");
  await panel.getByRole("button", { name: "发送给 Agent" }).click();
  await panel.getByText("Worker follow-up received.", { exact: true }).first().waitFor();
  await add.click();
  await dialog.getByRole("button", { name: "工作区", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "打开文件夹…" }).click();
  await dialog.getByRole("button", { name: "打开已有项目" }).click();
  assert.equal((await host.client.actors.list({})).actors.length, 2);
  await page.setViewportSize({ width: 360, height: 600 });
  await add.click();
  const narrow = await dialog.boundingBox();
  assert(narrow.x >= 0 && narrow.x + narrow.width <= 360, "narrow dialog fits the viewport");
  await dialog.getByRole("button", { name: "项目图标与颜色" }).click();
  const narrowMenu = dialog.getByRole("menu", { name: "项目图标与颜色" });
  await narrowMenu.getByRole("searchbox").waitFor();
  const popover = await narrowMenu.boundingBox();
  assert(popover.x >= 0 && popover.x + popover.width <= 360, "narrow popover fits the viewport");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert.equal((await host.client.actors.list({})).actors.length, 2);
  assert.deepEqual(errors, []);
  console.log("Coordinator desktop: project creation, contract-bound Worker, independent tracker/documents, Worker transcript + follow-up and existing-project reuse passed.");
} finally {
  await browser?.close();
  await server?.close();
  await host?.dispose();
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  }
  await rm(scratch, { recursive: true, force: true });
}
