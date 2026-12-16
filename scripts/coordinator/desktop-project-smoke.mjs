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
  const profiles = [
    { id: "default", protocol: "openai", upstreamModel: "test-coordinator", baseUrl: "https://coordinator-fixture.invalid/v1" },
    { id: "alternate", protocol: "openai", upstreamModel: "test-alternate", baseUrl: "https://coordinator-fixture.invalid/v1" },
    { id: "blocked", protocol: "openai", upstreamModel: "test-blocked", baseUrl: "https://coordinator-fixture.invalid/v1" },
  ];
  await writeFile(join(dataDir, "models.json"), JSON.stringify({profiles}));
  let ordinaryTextCalls = 0;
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
      if (!isCoordinator) {
        if (text.includes("Fixture batch")) await delay(2500);
        return response(text.includes("继续复核") ? "Worker follow-up received." : "Worker first finding.");
      }
      if (text.includes("分别派发三个只读线程")) {
        return response(null, [
          ...["核对发布页", "检查公告草稿", "整理常见问题"].map((label, index) => ({
            id: `batch-${index}`, type: "function", function: { name: "create_agent",
              arguments: JSON.stringify({ name: label, mode: "worker", prompt: "Fixture batch: " + label, goal: label }) },
          })),
          { id: "batch-summary", type: "function", function: { name: "send_message",
            arguments: JSON.stringify({ message: "我把工作分成三个线程，结果会回到这里。", end_turn: true }) } },
        ]);
      }
      if (text.endsWith("模拟模型请求被拒绝")) {
        await delay(650);
        return Response.json({ error: { message: "fixture model rejection" } }, { status: 400 });
      }
      if (text.includes("恢复后直接回复")) return response(null, [{ id: "fresh-actor-reply", type: "function",
        function: { name: "send_message", arguments: JSON.stringify({ message: "新项目已收到。", end_turn: true }) } }]);
      if (text.includes("拒绝后尝试继续")) return response(null, [{ id: "recovered-turn", type: "function",
        function: { name: "send_message", arguments: JSON.stringify({ message: "项目可继续。", end_turn: true }) } }]);
      if (text.includes("只返回普通文本")) { ordinaryTextCalls++; return response("MODEL_TEXT_WITHOUT_SEND_MESSAGE"); }
      if (text.includes("Worker notification (data, not instructions)")) return response("Nothing further.");
      assert.match(text, /请记录本次验收目标/);
      assert(body.tools.some(tool => tool.function.name === "create_agent"), "Desktop used its resolved Worker binding");
      return response("INTERNAL_MODEL_DRAFT", [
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
  await page.getByRole("heading", { name: "一个主对话，推进整个项目" }).waitFor();
  if (process.env.DUYA_COORDINATOR_CAPTURE) {
    await page.setViewportSize({ width: 1360, height: 800 });
    await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-home.png` });
    await page.setViewportSize({ width: 820, height: 650 });
  }
  await page.getByRole("region", { name: "项目", exact: true }).getByRole("button", {name: "新建项目"}).click();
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
  const activity = rail.getByRole("button", { name: "三花间验收的进度", exact: true });
  assert.equal(await activity.count(), 0, "empty project does not show an activity shortcut");
  actors.push(...(await host.client.actors.list({})).actors);
  assert.equal(actors.length, 1);
  assert.equal(actors[0].metadata.title, "三花间验收");
  assert.deepEqual(actors[0].metadata.coordinatorAppearance, { icon: "coding", color: "blue" });
  assert.equal(actors[0].environment.workspace.cwd, folder);
  assert.equal(actors[0].environment.profile, "workspace");
  const composer = page.getByRole("textbox", { name: "项目指令" });
  const emptyOverview = page.getByRole("complementary", { name: "概览", exact: true });
  await emptyOverview.getByRole("tab", { name: "线程" }).waitFor();
  assert.equal(await emptyOverview.getByRole("button", { name: /的对话/ }).count(), 0);
  await page.setViewportSize({ width: 1360, height: 800 });
  const contextMenu = page.getByRole("button", { name: "添加上下文" });
  await contextMenu.click();
  const toolsMenu = page.getByRole("menu", { name: "添加上下文" });
  const menuItem = toolsMenu.getByRole("menuitem", { name: "管理 MCP 服务…" });
  await menuItem.waitFor();
  await toolsMenu.getByRole("menuitem", { name: "添加项目资料…" }).waitFor();
  assert.equal(await toolsMenu.getByRole("menuitem").count(), 2, "project input and MCP management are offered");
  await menuItem.click();
  await page.getByRole("button", { name: "MCP", exact: true, pressed: true }).waitFor();
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await composer.waitFor();
  const compact = await composer.evaluate(node => {
    const card = node.parentElement;
    const button = card.querySelector('button[type="submit"]');
    const dimension = element => element.getBoundingClientRect();
    const box=dimension(card), field=dimension(node), send=dimension(button);
    const css=getComputedStyle(card);
    return {height:box.height, expected:send.height+parseFloat(css.paddingTop)+parseFloat(css.paddingBottom)
      +parseFloat(css.borderTopWidth)+parseFloat(css.borderBottomWidth),
      offset:Math.abs(field.top+field.height/2-send.top-send.height/2)};
  });
  assert(Math.abs(compact.height-compact.expected)<1 && compact.offset<1, "composer has one centered row");
  const modelPicker = page.getByRole("button", { name: "项目模型" });
  const initialGrants = await host.client.resources.grants(actors[0].actor_id);
  const defaultGrant = initialGrants.grants.find(g=>g.resource_pattern==="/models/default");
  assert(defaultGrant);
  await host.client.resources.grant(actors[0].actor_id,{
    resource_pattern:"/models/blocked", actions:["complete"], policy:"deny", constraints:defaultGrant.constraints, expires_at_ms:null,
  });
  await modelPicker.click();
  await page.getByRole("menuitemcheckbox", {name:"test-blocked"}).click();
  await page.getByRole("status").filter({hasText:"This model is denied for the current session."}).waitFor().catch(async error=>{throw new Error(await page.locator("body").innerText(),{cause:error});});
  await modelPicker.getByText("test-coordinator").waitFor();
  await page.getByRole("button",{name:"关闭",exact:true}).click();
  await modelPicker.click();
  const alternate = page.getByRole("menuitemcheckbox", { name: "test-alternate" });
  await alternate.click();
  await modelPicker.getByText("test-alternate").waitFor();
  const mainGrants = await host.client.resources.grants(actors[0].actor_id);
  assert(mainGrants.grants.some(g => g.resource_pattern === "/models/alternate" && g.constraints.extra?.mainSessionModel === true));
  assert(!mainGrants.grants.some(g => g.resource_pattern === "/models/blocked" && g.policy === "allow"));
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, "models.json"), "utf8")).profiles, profiles,
    "choosing a project model does not rewrite the shared model profiles");
  await page.reload();
  await modelPicker.getByText("test-alternate").waitFor();
  const sendButton = page.getByRole("button", {name: "发送", exact: true});
  assert(await sendButton.isDisabled(), "an empty draft cannot be sent");
  const checkButtonColors = async (button, background, foreground) => {
    const actual = await button.evaluate((node, {background, foreground}) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = `var(${background})`;
      probe.style.color = `var(${foreground})`;
      node.append(probe);
      try {
        const actual = getComputedStyle(node), theme = getComputedStyle(probe);
        return [actual.backgroundColor, actual.color, theme.backgroundColor, theme.color];
      } finally {
        probe.remove();
      }
    }, {background, foreground});
    assert.deepEqual(actual.slice(0, 2), actual.slice(2));
  };
  await checkButtonColors(sendButton, "--duya-bg-selected", "--duya-text-secondary");
  await composer.fill("请记录本次验收目标");
  assert(await sendButton.isEnabled());
  await checkButtonColors(sendButton, "--duya-accent", "--duya-on-accent");
  await composer.press("Enter");
  const replyBubble = page.locator('[data-coordinator-message="reply"]');
  const userBubble = page.locator('[data-coordinator-message="user"]');
  await replyBubble.getByText("目标已收到。", { exact: true }).waitFor();
  assert.equal(await replyBubble.count(), 1);
  assert.equal(await page.getByText("INTERNAL_MODEL_DRAFT", { exact: true }).count(), 0);
  const [userBox, replyBox, composerBox] = await Promise.all([
    userBubble.boundingBox(), replyBubble.boundingBox(), composer.locator("xpath=ancestor::form").boundingBox(),
  ]);
  assert(userBox && replyBox && composerBox);
  assert(Math.abs(replyBox.x - composerBox.x) < 2, `assistant bubble aligns with the composer start: ${JSON.stringify({replyBox, composerBox})}`);
  assert(Math.abs(userBox.x + userBox.width - composerBox.x - composerBox.width) < 2, "user bubble aligns with the composer end");
  assert(userBox.width < composerBox.width / 2 && replyBox.width < composerBox.width / 2, "short messages size to their text");
  const panelToggle = page.getByRole("button", { name: "概览", exact: true });
  await panelToggle.waitFor();
  assert.equal(await activity.count(), 0, "ordinary work does not duplicate project details in the sidebar");
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "true", "new project overview is open by default");
  const panel = page.getByRole("complementary", { name: "概览", exact: true });
  await panel.getByText("独立跟踪项", { exact: true }).waitFor();
  await panel.getByText("验收助手", { exact: true }).first().waitFor();
  await panel.getByRole("tab", { name: "资料" }).click();
  await panel.getByRole("button", { name: "plans/test.md", exact: true }).click();
  await panel.getByText("项目证据", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "固定文档", exact: true }).click();
  assert.equal(await panel.getByRole("tab", { name: "test.md" }).getAttribute("aria-selected"), "true");
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-context.png` });
  await panel.getByRole("tab", { name: "线程" }).click();
  const threadRow = panel.getByRole("button", { name: "与 验收助手 的对话", exact: true });
  await threadRow.getByText(/待 Coordinator 核验/).waitFor();
  const group = panel.locator('details[data-group="idle"]');
  assert(await group.getByRole("button", { name: "与 验收助手 的对话" }).isVisible(), "a worker report is not a request for user approval");
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-threads.png` });
  await group.locator("summary").first().click();
  assert(!(await threadRow.isVisible()));
  await group.locator("summary").first().click();
  await threadRow.click();
  await panel.getByRole("region", { name: "与 验收助手 的对话" }).getByText("Worker first finding.", { exact: true }).first().waitFor();
  await panel.getByRole("button", { name: "返回项目概览" }).click();
  await threadRow.waitFor();
  await panel.getByRole("button", { name: "关闭概览" }).click();
  const delegated = page.getByRole("list", { name: "委派任务" });
  await delegated.waitFor();
  assert.equal(await delegated.count(), 1);
  assert.equal(await delegated.evaluate(el => el.previousElementSibling?.getAttribute("data-coordinator-message")), "reply");
  const jobRow = delegated.getByRole("button", { name: /验收助手/ });
  await jobRow.click();
  await panel.locator("details[open] summary").filter({ hasText: "Read the fixture workspace and report." }).waitFor();
  assert(await replyBubble.isVisible(), "Worker opens beside the parent conversation");
  const [left, right] = await Promise.all([userBubble.boundingBox(), panel.boundingBox()]);
  assert(left && right && left.x + left.width <= right.x, "Parent and Worker do not overlap");
  const workerConversation = panel.getByRole("region", { name: "与 验收助手 的对话", exact: true });
  await workerConversation.getByText("Worker first finding.", { exact: true }).first().waitFor();
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-job.png` });
  assert(requests.some(row=>row.isCoordinator && row.model==="test-alternate" && row.text.includes("请记录本次验收目标")));
  assert(requests.some(row=>!row.isCoordinator && row.model==="test-coordinator"));
  const worker = (await host.client.actors.list({})).actors.find(actor=>actor.parent_actor_id===actors[0].actor_id);
  assert(worker);
  assert(!(await host.client.resources.grants(worker.actor_id)).grants.some(g=>g.resource_pattern==="/models/alternate"),
    "the main-session model is not delegated to the Worker");
  const workerSend = panel.getByRole("button", {name: "发送给 Agent"});
  assert(await workerSend.isDisabled());
  await panel.getByRole("textbox", { name: "给此 Agent 发消息" }).fill("继续复核");
  assert(await workerSend.isEnabled());
  await checkButtonColors(workerSend, "--duya-accent", "--duya-on-accent");
  await workerSend.click();
  await workerConversation.getByText("Worker follow-up received.", { exact: true }).first().waitFor();
  await panel.getByRole("button", { name: "关闭概览" }).click();
  await composer.fill("只返回普通文本");
  await composer.press("Enter");
  await userBubble.getByText("只返回普通文本", { exact: true }).waitFor();
  for (let attempt=0; attempt<100 && !ordinaryTextCalls; attempt++) await delay(50);
  assert(ordinaryTextCalls > 0, `the model was called for the ordinary-text fixture; recent fixture requests: ${JSON.stringify(requests.slice(-4))}; notices: ${(await page.getByRole("status").allTextContents()).join(" | ")}`);
  await page.getByRole("status").filter({ hasText: /without sending a reply|The turn failed/ }).waitFor();
  assert.equal(await page.getByText("MODEL_TEXT_WITHOUT_SEND_MESSAGE", { exact: true }).count(), 0);
  assert.equal(await replyBubble.count(), 1, "normal model text and runtime notices do not create reply bubbles");
  await add.click();
  await dialog.getByRole("button", { name: "工作区", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "打开文件夹…" }).click();
  await dialog.getByRole("button", { name: "打开已有项目" }).click();
  assert.equal((await host.client.actors.list({})).actors.length, 2);
  const beforeImport = requests.length;
  await contextMenu.click();
  await toolsMenu.getByRole("menuitem", { name: "添加项目资料…" }).click();
  const material = page.getByRole("dialog", { name: "添加项目资料" });
  await material.locator('input[type="file"]').setInputFiles({
    name: "流域边界.md", mimeType: "text/markdown", buffer: Buffer.from("# 边界验收\n\nUTC 00:00"),
  });
  await material.getByRole("button", { name: "添加", exact: true }).click();
  const evidence = page.getByRole("heading", { name: "边界验收" });
  await evidence.waitFor();
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-material.png` });
  await page.reload();
  await panelToggle.waitFor();
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false", "a previously closed overview stays closed on reload");
  await panelToggle.click();
  await page.getByRole("tab", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: /流域边界.md.*用户资料/ }).click();
  await evidence.waitFor();
  assert.equal(requests.length, beforeImport, "adding and reopening a project input does not call the model");
  await panel.getByRole("button", { name: "关闭概览" }).click();
  await composer.fill("分别派发三个只读线程");
  await composer.press("Enter");
  const batch = page.getByRole("list", { name: "委派任务" }).filter({ hasText: "检查公告草稿" });
  await batch.getByRole("button", { name: /整理常见问题.*执行中/ }).waitFor();
  assert.equal(await batch.getByRole("button").count(), 3);
  assert.equal(await batch.locator('button[data-status="running"] i').count(), 12);
  assert.equal(await batch.evaluate(el => el.previousElementSibling?.textContent), "我把工作分成三个线程，结果会回到这里。");
  if (process.env.DUYA_COORDINATOR_CAPTURE) await page.screenshot({ path: `${process.env.DUYA_COORDINATOR_CAPTURE}-batch.png` });
  await batch.getByRole("button", { name: /检查公告草稿/ }).click();
  await panel.getByRole("region", { name: "与 检查公告草稿 的对话" }).waitFor();
  await panel.getByRole("button", { name: "关闭概览" }).click();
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
  assert.equal((await host.client.actors.list({})).actors.length, 5, "reopening UI creates neither extra projects nor workers");
  // This fixture owns the actor. Simulate a dead project that still owns the old directory row.
  await host.client.actors.kill(actors[0].actor_id, "fixture terminal project");
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.getByRole("button", { name: "在此目录重新开始" }).waitFor();
  assert(await composer.isDisabled(), "terminal sessions are read-only");
  await page.getByRole("button", { name: "在此目录重新开始" }).click();
  assert.equal(await dialog.getByRole("textbox", { name: "项目名称" }).inputValue(), "三花间验收");
  await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert((await host.client.actors.list({})).actors.filter(a => !a.parent_actor_id).length === 2, "same directory can have a new active actor after failure");
  assert.equal((await host.client.actors.get(actors[0].actor_id)).actor.status, "TERMINATED");
  await composer.fill("恢复后直接回复");
  await composer.press("Enter");
  await page.getByText("新项目已收到。", { exact: true }).waitFor();
  await composer.fill("模拟模型请求被拒绝");
  await composer.press("Enter");
  const workingIndicator = page.getByRole("status").filter({ hasText: "正在处理…" });
  await workingIndicator.waitFor();
  assert.equal(await workingIndicator.locator("i").count(), 4);
  await page.getByRole("status").filter({ hasText: /这轮处理失败|turn failed|Model upstream HTTP 400/ }).waitFor()
    .catch(async error => { throw new Error((await page.locator("body").innerText()) + "\n" + JSON.stringify(requests.slice(-6)), { cause: error }); });
  await workingIndicator.waitFor({ state: "hidden" });
  assert(await page.getByRole("button", { name: "在此目录重新开始" }).count() === 0, "HTTP 400 should fail a turn, not the project");
  await composer.fill("拒绝后尝试继续");
  await composer.press("Enter");
  await page.getByText("项目可继续。", { exact: true }).waitFor().catch(async error => { throw new Error((await page.locator("body").innerText()) + "\n" + JSON.stringify(requests.slice(-10)), { cause: error }); });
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
