import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

let server, daemon, host, browser;
try {
  await mkdir(folder);
  await writeFile(join(folder, "plan.md"), "统一留出站点，按 UTC 窗口起点匹配降水数据。");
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
  const profiles = [
    { id: "default", protocol: "openai", upstreamModel: "test-coordinator", baseUrl: "https://coordinator-fixture.invalid/v1" },
  ];
  await writeFile(join(dataDir, "models.json"), JSON.stringify({profiles}));

  const requests = [];
  host = await preparePluginDev({ dataDir, ephemeral: true, mcpServers: [],
    profiles,
    fetchImpl: async (url, req) => {
      assert.equal(new URL(url).hostname, "coordinator-fixture.invalid");
      const body = JSON.parse(req.body);
      // Provider compatibility represents runtime metadata as a separate user-role
      // block. Match the actual fixture message, not that trailing block.
      const text = body.messages.filter(message => message.role === "user")
        .map(({content}) => typeof content === "string" ? content : content?.map(block => block.text).join("") ?? "")
        .filter(message => !message.trimStart().startsWith("<coding_runtime_update>")).at(-1) ?? "";
      const isCoordinator = body.tools?.some(tool => tool.function.name === "create_tasks");
      requests.push({model:body.model,isCoordinator,text});
      const response = (content, tool_calls) => Response.json({ choices: [{
        message: { content, ...(tool_calls && { tool_calls }) }, finish_reason: tool_calls ? "tool_calls" : "stop",
      }] });
      if (!isCoordinator) return response("Worker first finding.");

      if (text.includes("Worker notification (data, not instructions)")) return response("Nothing further.");
      assert.match(text, /参考 plan.md，建议两项可以独立复核的工作，先别启动。/);
      assert(body.tools.some(tool => tool.function.name === "suggest_thread"), "Desktop used its resolved Worker binding");
      return response("INTERNAL_MODEL_DRAFT", [
        ["suggest_thread", {title:"检查留出站点", prompt:"对照 plan.md，确认各产品是否使用同一批独立验证站。"}],
        ["suggest_thread", {title:"核对时间窗口", prompt:"核对逐日降水时间标签，检查是否按 UTC 窗口起点匹配。"}],
        ["send_message", { message:"建议先核对留出站点和时间窗口。两项都列在右侧，点「只读启动」后才会开始。", end_turn:true }],
      ].map(([name,args],i)=>({id:`call-${i}`,type:"function",function:{name,arguments:JSON.stringify(args)}})));
    },
  });
  server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width: 1250, height: 740 } });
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
  await dialog.getByRole("textbox", { name: "项目名称" }).fill("三花间降水产品评估");
  await dialog.getByRole("button", { name: "工作区", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "打开文件夹…" }).click();
  await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
  const composer = page.getByRole("textbox", { name: "项目指令" });
  await composer.fill("参考 plan.md，建议两项可以独立复核的工作，先别启动。");
  await composer.press("Enter");
  await page.getByText("建议先核对留出站点和时间窗口。两项都列在右侧，点「只读启动」后才会开始。", { exact: true }).waitFor();
  const activity = page.getByRole("button", { name: "概览", exact: true });
  const panel = page.getByRole("complementary", { name: "概览", exact: true });
  const suggestions = panel.locator('details[data-group="suggested"]');
  const actorsNow = async () => (await host.client.actors.list({})).actors;
  const open = async () => {
    await activity.waitFor();
    if (await activity.getAttribute("aria-expanded") !== "true") await activity.click();
    await panel.waitFor();
  };
  await open();
  await suggestions.getByText("对照 plan.md，确认各产品是否使用同一批独立验证站。", { exact: true }).waitFor();
  await suggestions.getByText("核对逐日降水时间标签，检查是否按 UTC 窗口起点匹配。", { exact: true }).waitFor();
  assert.equal((await actorsNow()).length, 1);
  assert.equal(requests.filter(r => !r.isCoordinator).length, 0);
  console.log("2 visible proposals, 1 project, no child and no Worker call.");
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({path: process.env.DUYA_COORDINATOR_CAPTURE + "-suggested.png"});
  await suggestions.getByRole("button", {name:"忽略"}).last().click();
  await suggestions.getByText("核对逐日降水时间标签，检查是否按 UTC 窗口起点匹配。").waitFor({state:"detached"});
  await page.reload();
  await open();
  await suggestions.getByText("对照 plan.md，确认各产品是否使用同一批独立验证站。").waitFor();
  assert.equal(await suggestions.getByText("核对逐日降水时间标签，检查是否按 UTC 窗口起点匹配。").count(), 0);
  assert.equal((await actorsNow()).length, 1);
  assert.equal(requests.filter(r => !r.isCoordinator).length, 0);
  console.log("Dismissal persisted after renderer reload: 1 project, still no child.");
  await suggestions.getByRole("button", { name:"只读启动" }).click();
  await suggestions.waitFor({state:"detached"});
  const row = panel.getByRole("button", { name: "与 检查留出站点 的对话", exact:true });
  await row.getByText(/待 Coordinator 核验/).waitFor();
  assert.equal((await actorsNow()).length, 2);
  const child = (await actorsNow()).find(actor => actor.metadata.title === "检查留出站点");
  assert(child);
  const {grants} = await host.client.resources.grants(child.actor_id);
  assert(!grants.some(g => g.policy !== "deny" && (g.resource_pattern === "/process" || (g.resource_pattern === "/fs" && g.actions.some(a => !["read","stat","readdir"].includes(a))))));
  assert.equal(requests.filter(r => !r.isCoordinator).length, 1);
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({path: process.env.DUYA_COORDINATOR_CAPTURE + "-started.png"});
  await row.click();
  await panel.getByRole("region", {name:"与 检查留出站点 的对话"}).getByText("Worker first finding.", { exact:true }).first().waitFor();
  await page.reload();
  await open();
  await row.waitFor();
  assert.equal((await actorsNow()).length, 2);
  assert.equal(await suggestions.count(), 0);
  assert.equal(await page.getByRole("list", { name: "委派任务" }).count(), 0);
  assert.deepEqual(errors, []);
  console.log("Read-only start: exactly 1 real child, 1 scripted Worker request, report visible, no false chat link, reload passed.");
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
