import assert from "node:assert/strict";
import { once } from "node:events";
import { chromium } from "playwright";
import { createWebServer } from "../dist/server/main.js";

const server = createWebServer();
let browser;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const catalogResponse = await fetch(origin + "/api/marketplace/catalog");
  assert.equal(catalogResponse.status, 200, "Configure a valid local v1 catalog for unpublished catalog data.");
  const catalog = await catalogResponse.json();
  const sample = catalog.plugins.find(item => item.availability === "installable" &&
    item.readme && item.contributions?.includes("skill") && item.contributions?.includes("ui"));
  assert.ok(sample, "Use a catalog that contains an installable Skill+UI listing with a README.");
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const catalogRequests = [];
  const unexpected = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== origin) unexpected.push(url.origin);
    if (url.pathname.startsWith("/api/marketplace/")) catalogRequests.push([url.pathname, request.method()]);
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const categories = page.getByRole("navigation", { name: "Settings categories" });
  await categories.getByRole("button", { name: "Plug-ins", exact: true }).click();
  const hub = page.getByRole("region", { name: "Plugin Hub" });
  const toolbar = hub.locator(".duya-hub-toolbar");
  const browse = toolbar.getByRole("button", { name: "Browse Marketplace", exact: true });
  const searchBox = await toolbar.getByRole("searchbox").boundingBox();
  const browseBox = await browse.boundingBox();
  assert.ok(searchBox && browseBox && browseBox.x > searchBox.x + searchBox.width && Math.abs(browseBox.y - searchBox.y) < 3);
  await browse.click();
  const manage = toolbar.getByRole("button", { name: "Manage", exact: true });
  const details = hub.getByRole("button", { name: `Details for ${sample.name}`, exact: true });
  await details.waitFor();
  await hub.getByRole("button", { name: "Appearance", exact: true }).click();
  await details.click();
  const detail = hub.getByRole("region", { name: sample.name, exact: true });
  await detail.getByRole("region", { name: "README", exact: true }).waitFor();
  await detail.getByText("Install from a connected Duya Desktop or the local CLI.").waitFor();
  assert.equal(await detail.getByRole("button", { name: "Install", exact: true }).isDisabled(), true);
  const skillList = detail.getByRole("region", { name: /^Skills \d/ });
  await skillList.getByRole("button", { name: /^Preview / }).first().click();
  const preview = page.getByRole("dialog");
  await preview.getByRole("region", { name: "Skill instructions" }).waitFor();
  await preview.locator(".duya-skill-instructions").locator(".duya-markdown").waitFor();
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await detail.getByRole("button", { name: "Back to Marketplace", exact: true }).click();
  await details.waitFor();
  assert.equal(await hub.getByRole("button", { name: "Appearance", exact: true }).getAttribute("aria-pressed"), "true");
  await manage.click();
  await browse.waitFor();
  await toolbar.getByRole("searchbox", { name: "Search plug-ins, harnesses, MCP, skills…" }).waitFor();
  assert.deepEqual(catalogRequests, [["/api/marketplace/catalog", "GET"], ["/api/marketplace/skills", "GET"], ["/api/marketplace/skills", "GET"]]);
  assert.deepEqual(unexpected, []);
  process.stdout.write("Web Marketplace smoke passed: same-origin browse without Kernel, contribution filter, inline README, no installation.\n");
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
