// Browser-level user journey; run from repo root with Chromium available.
// Optional: NOTEBOOK_CHROMIUM=/path/to/chromium NOTEBOOK_SCREENSHOTS=/path/to/output
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "vite";
import { chromium } from "playwright";

const fixture = "agents/notebook/tests/eval/fixtures/writing-browser.html";
const origin = await createServer({
  configFile: false,
  optimizeDeps: { entries: [fixture] },
  server: { host: "127.0.0.1", port: 0, watch: null },
  logLevel: "error",
});
await origin.listen();
const { port } = origin.httpServer.address();
const screenshots = process.env.NOTEBOOK_SCREENSHOTS;
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.NOTEBOOK_CHROMIUM || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [theme, viewport, hosted] of [
    ["dark", { width: 1180, height: 800 }, false],
    ["light", { width: 680, height: 690 }, true],
  ]) {
    const context = await browser.newContext({ viewport, reducedMotion: theme === "light" ? "reduce" : "no-preference" });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(String(error)));
    const capture = async tag => { if (screenshots) await page.screenshot({ path: join(screenshots, `${theme}-${tag}.png`) }); };
    const button = (name, exact = true) => page.getByRole("button", { name, exact });
    const source = () => page.evaluate(() => window.fixture.source());
    const before = "# 水文笔记\n\n这里开始写作。\n";
    await page.goto(`http://127.0.0.1:${port}/${fixture}?theme=${theme}${hosted ? "&hosted" : ""}`);
    await button("打开文件夹作为笔记库").waitFor();
    await capture("01-start");
    await button("打开文件夹作为笔记库").click();
    await button("docs").click();
    await button("Draft").click();
    await page.getByRole("tab", { name: "Draft" }).waitFor();
    if (hosted) {
      const header = page.locator(".duya-window-titlebar");
      const tabs = header.getByRole("tablist", { name: "笔记标签页" });
      assert.equal(await tabs.count(), 1);
      assert.equal(await page.locator('[data-duya-slot="viewport"] [role="tablist"]').count(), 0);
      const plus = header.getByRole("button", { name: "新建标签页" });
      const save = header.getByRole("button", { name: "保存", exact: true });
      const [titleBounds, plusBounds, saveBounds, tabBounds] = await Promise.all([
        header.boundingBox(), plus.boundingBox(), save.boundingBox(), tabs.boundingBox(),
      ]);
      const inside = box => box.x >= titleBounds.x && box.y >= titleBounds.y
        && box.x + box.width <= titleBounds.x + titleBounds.width && box.y + box.height <= titleBounds.y + titleBounds.height;
      assert(inside(plusBounds) && inside(saveBounds) && inside(tabBounds));
      assert(tabBounds.width > 40, "leave room for the active tab at narrow desktop widths");
      await header.getByRole("button", { name: "设置", exact: true }).click();
      assert.equal(await tabs.isVisible(), false);
      const notebookSettings = page.getByRole("region", { name: "Notebook 模型" });
      await notebookSettings.getByRole("combobox", { name: "写作辅助模型" }).selectOption("existing-writing");
      await notebookSettings.getByRole("button", { name: "保存", exact: true }).click();
      await notebookSettings.getByRole("button", { name: "已保存" }).waitFor();
      assert.equal(await page.evaluate(() => window.fixture.modelOpens), 0);
      await capture("02-notebook-model-settings");
      await header.getByRole("button", { name: "设置", exact: true }).click();
      assert.equal(await tabs.getByRole("tab", { name: "Draft" }).getAttribute("aria-selected"), "true");
      await tabs.getByRole("tab", { name: "Draft" }).press("Control+n");
      const fresh = tabs.getByRole("tab", { name: "未命名", exact: true });
      await fresh.waitFor();
      assert.equal(await fresh.getAttribute("aria-selected"), "true");
      assert.equal(await page.evaluate(() => window.fixture.disk("docs/未命名.md")), "");
      await page.getByRole("list", { name: "文件树" }).getByRole("button", { name: "未命名", exact: true }).click({ button: "right" });
      const fileActions = page.getByRole("menu", { name: "笔记文件操作" });
      assert.equal(await fileActions.getByRole("menuitem", { name: "复制路径" }).count(), 1);
      await fileActions.getByRole("menuitem", { name: "重命名" }).click();
      const rename = page.getByRole("dialog", { name: "重命名笔记" });
      await rename.getByRole("textbox", { name: "新名称" }).fill("短笔记");
      await rename.getByRole("button", { name: "重命名", exact: true }).click();
      await tabs.getByRole("tab", { name: "短笔记", exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.fixture.disk("docs/短笔记.md")), "");
      await page.getByRole("list", { name: "文件树" }).getByRole("button", { name: "短笔记", exact: true }).click({ button: "right" });
      await fileActions.getByRole("menuitem", { name: "删除" }).click();
      await page.getByRole("dialog", { name: "删除笔记？" }).getByRole("button", { name: "移到废纸篓" }).click();
      await tabs.getByRole("tab", { name: "短笔记", exact: true }).waitFor({ state: "hidden" });
      await tabs.getByRole("tab", { name: "Draft" }).click();
    } else {
      assert.equal(await page.getByRole("tablist", { name: "笔记标签页" }).count(), 1);
    }
    await capture("02-folder-editor");
    assert.equal(await source(), before);

    // Send an actual IME composition. Enter during composition must not run the editor's paragraph shortcut.
    const editor = page.locator(".cm-content");
    await editor.focus();
    await page.keyboard.press("Control+End");
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "调用API", selectionStart: 5, selectionEnd: 5 });
    assert(!((await source()).endsWith("\n\n")), "uncommitted composition cannot create a new paragraph");
    await cdp.send("Input.insertText", { text: "调用API处理数据" });
    assert((await source()).includes("调用API处理数据"), "still in the block, no Tier 0 rewrite");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.fixture.source().endsWith("调用 API 处理数据\n\n"));
    // Preserve caret and continue writing while the previous paragraph was fixed.
    assert.equal(await page.evaluate(() => window.fixture.view().state.selection.main.head), (await source()).length);
    assert.equal(await page.evaluate(() => window.fixture.auditRequests), 0);
    await capture("03-local-correction");
    await page.keyboard.insertText("继续写");
    await page.locator(".duya-gardener-shimmer").first().waitFor({ state: "detached", timeout: 6500 });
    await button("Reference").click();
    await page.getByRole("tab", { name: "Reference" }).waitFor();
    await page.getByRole("tab", { name: "Draft", exact: true }).click();
    await page.waitForFunction(() => window.fixture.source().endsWith("继续写"));
    assert.equal(await page.evaluate(() => window.fixture.view().state.selection.main.head), (await source()).length);
    // The glow is over and we switched tabs. The individual correction is still reversible.
    await button("最近校对").click();
    const history = page.getByRole("complementary", { name: "最近校对" });
    await history.waitFor();
    const snippets = await history.locator("p").allTextContents();
    assert(snippets.some(text => text.includes("API␣处理数据")) && snippets.some(text => text.includes("调用␣API")));
    await capture("03b-corrections");
    await history.getByRole("button", { name: "还原" }).first().click();
    assert((await source()).includes("调用 API处理数据"));
    await history.getByRole("button", { name: "关闭校对记录" }).click();
    await button("保存").click();
    await page.waitForFunction(() => window.fixture.disk("docs/Draft.md").endsWith("继续写"));
    assert((await page.evaluate(() => window.fixture.disk("docs/Draft.md"))).includes("调用 API处理数据\r\n\r\n"));
    await capture("04-saved");

    await page.reload();
    await page.getByRole("tab", { name: "Draft" }).waitFor();
    assert((await source()).endsWith("继续写"));
    assert.equal(await page.evaluate(() => window.fixture.created), 0);
    assert.equal(await button("docs").getAttribute("aria-expanded"), "true");
    assert.equal(await page.getByText("保护词表", { exact: true }).count(), 0);
    await button("打开文件夹").click();
    const recentVaults = page.getByRole("dialog", { name: "最近打开的笔记库" });
    await recentVaults.getByText("当前", { exact: true }).waitFor();
    assert.equal(await recentVaults.getByRole("button", { name: "打开新文件夹…" }).count(), 1);
    await recentVaults.press("Escape");
    await recentVaults.waitFor({ state: "hidden" });
    await button("阅读预览").click();
    await page.getByRole("heading", { name: "水文笔记" }).waitFor();
    await capture("05-reopened-preview");
    await button("编辑").click();
    await page.waitForFunction(() => document.activeElement?.classList.contains("cm-content"));

    await page.evaluate(() => window.fixture.replaceFromOutside("docs/Draft.md", "# 外部更新\n"));
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("又写一段");
    await page.keyboard.press("Control+s");
    await button("复制草稿").waitFor();
    assert((await source()).endsWith("又写一段"));
    assert.equal(await page.evaluate(() => window.fixture.disk("docs/Draft.md")), "# 外部更新\n");
    assert.deepEqual(pageErrors, []);
    await capture("06-conflict-protected");
    const measureLayout = () => page.evaluate(() => {
      const rail = document.querySelector('aside[aria-label="笔记库"]');
      const editor = document.querySelector(".cm-editor");
      return { sidebarWidth: rail.getBoundingClientRect().width, editorWidth: editor.getBoundingClientRect().width };
    });
    const initialGeometry = await measureLayout();
    await button("另存副本").click();
    await page.getByText(/已保存副本/).waitFor();
    const browserGeometry = await measureLayout();
    assert(Math.abs(browserGeometry.sidebarWidth - initialGeometry.sidebarWidth) <= 1
      && Math.abs(browserGeometry.editorWidth - initialGeometry.editorWidth) <= 1
      && browserGeometry.editorWidth >= 270,
      `a long recovery filename squeezed the editor: ${JSON.stringify(browserGeometry)}`);
    const copied = await page.evaluate(() => window.fixture.files().find(path => /Recovered-/.test(path)));
    assert(copied?.startsWith("docs/"));
    assert((await page.evaluate(path => window.fixture.disk(path), copied)).endsWith("又写一段"));
    assert.equal(await page.evaluate(() => window.fixture.disk("docs/Draft.md")), "# 外部更新\n");

    // Auto-save is opt-in, saves an inactive edited tab, and never retries a stale write in a loop.
    await button("Reference").click();
    await page.getByRole("tab", { name: "Reference" }).waitFor();
    assert.equal(await button("自动保存").getAttribute("aria-pressed"), "false");
    await button("自动保存").click();
    await page.locator(".cm-content").focus();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText(" 自动写回");
    assert((await source()).endsWith(" 自动写回"), `unexpected reference draft: ${JSON.stringify(await source())}`);
    assert.equal(await button("自动保存").getAttribute("aria-pressed"), "true");
    await page.getByRole("tab", { name: "Draft", exact: true }).click();
    try {
      await page.waitForFunction(() => window.fixture.disk("Reference.md").endsWith(" 自动写回"), undefined, { timeout: 6500 });
    } catch (error) {
      await capture("07-autosave-timeout");
      console.error(await page.evaluate(() => ({ disk: window.fixture.disk("Reference.md"), writes: window.fixture.writes })));
      throw error;
    }
    assert.equal(await page.evaluate(() => window.fixture.disk("docs/Draft.md")), "# 外部更新\n");
    const remainingWrites = await page.evaluate(() => window.fixture.writes);
    await page.waitForTimeout(2100);
    assert.equal(await page.evaluate(() => window.fixture.writes), remainingWrites);
    // A synthetic model reply arrives while IME owns the next block.
    await page.getByRole("tab", { name: "Reference", exact: true }).click();
    await button("Notebook 模型").click();
    const aiDialog = page.getByRole("dialog", { name: "Notebook AI" });
    await aiDialog.waitFor();
    const model = aiDialog.getByRole("combobox", { name: "模型", exact: true });
    if (hosted) assert.equal(await model.inputValue(), "existing-writing");
    else await model.selectOption("existing-writing");
    assert.equal(await page.evaluate(() => window.fixture.auditRequests), 0);
    await button("同意并启用").click();
    await page.waitForFunction(() => window.fixture.modelOpens > 0);
    await editor.focus();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("The formula x^2 is relevant");
    await page.keyboard.press("Enter");
    try {
      await page.waitForFunction(() => window.fixture.awaitingReview(), undefined, { timeout: 4000 });
    } catch (error) {
      await capture("07-audit-timeout");
      console.error(await page.evaluate(() => ({ source: window.fixture.source(), at: window.fixture.view().state.selection.main.head,
        auditRequests: window.fixture.auditRequests, composing: window.fixture.view().compositionStarted })));
      throw error;
    }
    await cdp.send("Input.imeSetComposition", { text: "正在输入", selectionStart: 4, selectionEnd: 4 });
    await page.evaluate(() => window.fixture.deliverMath());
    await page.waitForTimeout(250);
    assert((await source()).includes("formula x^2 is relevant"));
    await cdp.send("Input.insertText", { text: "正在输入" });
    await page.waitForFunction(() => window.fixture.source().includes("formula $x^2$ is relevant"));
    assert((await source()).endsWith("正在输入"));
    await capture("07-model-during-ime");
    const beforeReview = await source();
    await button("页边建议").click();
    await button("检查全文").click();
    await page.waitForFunction(() => window.fixture.pendingTier() === "slow");
    await page.evaluate(() => window.fixture.deliverReview());
    const notes = page.getByRole("complementary", { name: "页边建议" });
    await notes.getByText("补足依据").waitFor();
    await notes.getByRole("button", { name: "定位到第 1 行" }).click();
    assert.equal(await source(), beforeReview);
    await page.keyboard.press("Escape");
    await notes.waitFor({ state: "detached" });

    const callsBeforeSwitch = await page.evaluate(() => window.fixture.auditRequests);
    await button("Links").click();
    await page.getByRole("tab", { name: "Links" }).waitFor();
    assert.equal(await button("Notebook 模型").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => window.fixture.auditRequests), callsBeforeSwitch);
    const localLink = page.locator(".cm-live-link").filter({ hasText: "打开参考" });
    await localLink.click();
    assert((await page.locator(".cm-content").innerText()).includes("(Reference.md#参考)"));
    await page.locator(".cm-content").focus();
    await page.keyboard.press("Control+Home");
    await localLink.click({ modifiers: ["Control"] });
    await page.waitForFunction(() => document.querySelector("[role=tab][aria-selected=true]")?.textContent === "Reference");
    await page.getByRole("tab", { name: "Links", exact: true }).click();
    await button("阅读预览").click();
    await button("外部网站").click();
    assert.deepEqual(await page.evaluate(() => window.fixture.external), ["https://example.org/"]);
    await capture("08-link-navigation");
    const outline = button("查看文档目录");
    await outline.hover();
    assert.equal(await outline.getAttribute("aria-expanded"), "true");
    await outline.focus();
    await page.keyboard.press("Escape");
    assert.equal(await outline.getAttribute("aria-expanded"), "false");

    const draftTabRow = page.getByRole("tab", { name: "Draft", exact: true }).locator("..");
    await draftTabRow.getByRole("button", { name: "关闭标签页：Draft" }).click();
    const discard = page.getByRole("group", { name: "关闭未保存的笔记" });
    await discard.getByRole("button", { name: "继续编辑" }).click();
    await draftTabRow.getByRole("button", { name: "关闭标签页：Draft" }).click();
    await discard.getByRole("button", { name: "丢弃并关闭" }).click();
    await page.getByRole("tab", { name: "Draft", exact: true }).waitFor({ state: "detached" });
    await button("Draft").click();
    await page.waitForFunction(() => window.fixture.source() === "# 外部更新\n");
    await page.reload();
    await page.getByRole("tab", { name: "Draft" }).waitFor();
    await page.waitForFunction(() => document.querySelector('button[aria-label="Notebook 模型"]')?.getAttribute("aria-pressed") === "true");
    assert.equal(await page.evaluate(() => window.fixture.auditRequests), 0);
    await button("Notebook 模型").click();
    await page.getByRole("dialog", { name: "Notebook AI" }).getByRole("button", { name: "关闭 AI" }).click();
    assert.equal(await button("Notebook 模型").getAttribute("aria-pressed"), "false");
    assert.deepEqual(pageErrors, []);
    console.log(`OK ${theme}: folder → IME → local check → tab → restore correction → save → reload → preview → conflict → opt-in auto-save → delayed model / IME → links`);
    await context.close();
  }
} finally {
  await browser?.close();
  await origin.close();
}
