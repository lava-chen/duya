import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const server = await createServer({ root, configFile: false, server: { host: "127.0.0.1", watch: null } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME || undefined });
  const page = await browser.newPage({ viewport: { width: 680, height: 420 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(5000);
  const url = server.resolvedUrls.local[0];
  await page.goto(new URL("packages/ui/gallery/", url).href);
  const button = name => page.getByRole("button", { name, exact: true });
  const property = (locator, name) => locator.evaluate((element, key) => getComputedStyle(element).getPropertyValue(key), name);
  const screenshot = async name => {
    const directory = process.env.DUYA_GALLERY_SCREENSHOTS;
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: `${directory}/${name}.png` });
  };

  for (const theme of ["dark", "light"]) {
    await page.locator(`[data-duya-shell][data-theme="${theme}"]`).waitFor();
    const cells = role => page.locator(`[data-duya-role="${role}"] [data-duya-role="action-cell"]`).evaluateAll(elements =>
      elements.map(element => { const { x, width } = element.getBoundingClientRect(); return x + width / 2; }));
    const header = await cells("section-header");
    const row = await cells("list-row");
    assert.equal(header.length, 3);
    assert.equal(row.length, 3);
    assert.equal(await property(page.locator('[data-duya-role="list-row"]'), "height"), "28px");
    header.forEach((center, index) => assert.ok(Math.abs(center - row[index]) <= 0.5));

    const geometry = await page.locator('[data-duya-role="icon-button"]').evaluateAll(elements =>
      elements.map(element => {
        const { borderRadius, width, height } = getComputedStyle(element);
        return [borderRadius, width, height];
      }));
    assert.ok(geometry.length >= 6);
    geometry.forEach(value => assert.deepEqual(value, ["6px", "24px", "24px"]));

    const rail = page.getByRole("complementary", { name: "工作区" });
    const railHeight = (await rail.boundingBox()).height;
    const trigger = button("会话操作");
    await trigger.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await menu.waitFor();
    await page.waitForFunction(() => {
      const { left, right, top, bottom } = document.querySelector('[role="menu"]').getBoundingClientRect();
      return left >= 12 && right <= innerWidth - 12 && top >= 12 && bottom <= innerHeight - 12;
    });
    assert.equal((await rail.boundingBox()).height, railHeight);
    const items = menu.getByRole("menuitem");
    const radius = await property(items.first(), "border-radius");
    assert.equal(radius, await property(page.locator('[data-duya-role="list-row"]'), "border-radius"));
    assert.equal(radius, await property(page.getByRole("tab", { name: "工作笔记" }), "border-radius"));
    assert.equal(parseFloat(await property(menu, "border-radius")), parseFloat(radius) + parseFloat(await property(menu, "padding-top")));
    const ends = await menu.locator("kbd").evaluateAll(keys => keys.map(key => key.getBoundingClientRect().right));
    assert.ok(Math.abs(ends[0] - ends[1]) <= 0.5);
    assert.equal(await property(menu, "color-scheme"), theme);
    const icons = await page.locator("svg").evaluateAll(elements => elements.map(element => {
      const { width, height } = element.getBoundingClientRect();
      return [width, height, getComputedStyle(element).strokeWidth];
    }));
    icons.forEach(([width, height, stroke]) => {
      assert.ok([14, 16].includes(width) && width === height);
      assert.equal(stroke, "1.5px");
    });
    await page.keyboard.press("End");
    assert.equal(await items.last().evaluate(element => element === document.activeElement), true);
    await screenshot(`gallery-${theme}-menu`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate(element => element === document.activeElement), true);

    await page.mouse.move(400, 200);
    await button("切换主题").hover();
    await page.getByRole("tooltip").getByText("⇧", { exact: true }).waitFor();
    await screenshot(`gallery-${theme}-tooltip`);
    await button("设置").click();
    const search = page.getByRole("searchbox", { name: "搜索设置" });
    await search.fill("模型");
    assert.equal(await button("外观").count(), 0);
    await button("模型").click();
    await page.getByRole("heading", { name: "模型" }).waitFor();
    const settingRows = page.locator(".duya-settings-row");
    assert.equal(await property(settingRows.first(), "height"), "40px");
    assert.ok(parseFloat(await property(settingRows.last(), "height")) > 40);
    assert.equal(await property(button("模型"), "height"), "28px");
    assert.equal(await property(search, "height"), "28px");
    await screenshot(`gallery-${theme}-settings`);
    await button("打开配置").click();
    const dialog = page.getByRole("dialog");
    assert.equal(parseFloat(await property(dialog, "border-radius")),
      parseFloat(await property(dialog, "padding-top")) + parseFloat(await property(button("关闭"), "border-radius")));
    await button("关闭").click();
    await button("返回").click();
    if (theme === "dark") await button("切换主题").click();
  }
  console.log("UI gallery: geometry and interactions passed in light and dark.");
} finally {
  await browser?.close();
  await server.close();
}
