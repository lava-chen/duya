// Operator-in-the-loop acceptance: use a real ClickUp test workspace, not production data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

if (!process.argv[2]) throw Error("Usage: node apps/desktop/scripts/accept-clickup-native.mjs <local-marketplace-catalog>");
const port = net.createServer();
port.listen({ host: "127.0.0.1", port: 43131 });
try { await once(port, "listening"); } catch { throw Error("Port 43131 is occupied. Leave the other authorization alone and retry after it finishes."); }
await new Promise(resolve => port.close(resolve));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "duya-clickup-accept."));
const env = { ...process.env, DUYA_DATA_ROOT: path.join(temp, "kernel"),
  DUYA_MARKETPLACE_CATALOG_FILE: path.resolve(process.argv[2]),
  DUYA_KERNEL_BIN: path.join(repo, "kernel/target/debug/duya-kerneld") };
for (const key of Object.keys(env)) {
  if (/^DUYA_(?:GITHUB_|KERNEL_(?:WS_|SOCKET)|WORKBENCH_DEV|MCP_)/u.test(key)) delete env[key];
}
const child = spawn(path.join(repo, "node_modules/.bin/electron"), [
  path.join(repo, "apps/desktop/dist-electron/main.cjs"), `--user-data-dir=${temp}/profile`,
  "--remote-debugging-port=0", "--lang=en-US",
], { env, stdio: ["ignore", "ignore", "pipe"] });
const stop = () => child.kill();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
let browser;
try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Desktop did not open a loopback test endpoint.")), 15000);
    const fail = () => { clearTimeout(timer); reject(Error("Desktop exited before opening.")); };
    child.once("exit", fail);
    child.once("error", fail);
    child.stderr.on("data", bytes => {
      const address = String(bytes).match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+)/iu)?.[1];
      if (address) { clearTimeout(timer); resolve(address); }
    });
  });
  browser = await chromium.connectOverCDP(endpoint);
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] ?? await ctx.waitForEvent("page", { timeout: 20000 });
  const nav = page.getByRole("complementary", { name: "Workbench navigation" });
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await nav.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Plug-ins", exact: true }).click();
  await page.getByRole("button", { name: "Browse Marketplace", exact: true }).click();
  await page.getByRole("button", { name: "Details for ClickUp", exact: true }).click();
  const area = page.getByRole("region", { name: "ClickUp", exact: true });
  await area.getByRole("button", { name: "Install", exact: true }).click();
  console.log("ACTION: Complete ClickUp sign-in and approve a test Workspace in the browser.");
  const connected = area.getByRole("region", { name: "Apps", exact: true }).getByText("Connected", { exact: true });
  const denied = page.getByRole("dialog", { name: "Connect ClickUp" }).getByRole("alert");
  await expect(connected.or(denied)).toBeVisible({ timeout: 200000 });
  if (await denied.isVisible()) throw Error("ClickUp browser authorization or read-only probe did not complete.");
  await expect(area.getByRole("button", { name: "Installed", exact: true })).toBeDisabled();
  const result = await page.evaluate(async () => {
    const status = await window.duyaHost.remoteMcp.list();
    const row = status.accounts.find(account => account.preset === "clickup" && account.state === "connected");
    return row ? { id: row.id, oauth: row.auth === "oauth", tools: row.tools?.map(tool => tool.name) ?? [] } : null;
  });
  assert.ok(result?.oauth);
  const reviewed = new Set(["clickup_get_user", "clickup_get_workspace_hierarchy", "clickup_search",
    "clickup_get_task", "clickup_filter_tasks", "clickup_get_task_comments", "clickup_get_document_pages"]);
  assert.ok(result.tools.includes("clickup_get_user"));
  assert.ok(result.tools.every(tool => reviewed.has(tool)));
  console.log(`PASS: native ClickUp OAuth, real read probe, ${result.tools.length} reviewed tools (no writes), and installed manifest.`);
  await page.evaluate(id => window.duyaHost.remoteMcp.disconnect(id), result.id);
  assert.equal(await page.evaluate(async id => (await window.duyaHost.remoteMcp.list()).accounts.some(a => a.id === id), result.id), false);
  console.log("PASS: local disconnect removed the account.");
} catch {
  console.error("FAIL: native ClickUp acceptance incomplete. No authorization URLs, account data, or credentials were logged.");
  process.exitCode = 1;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([once(child, "exit"), new Promise(resolve => setTimeout(resolve, 5000))]);
  }
  await browser?.close().catch(() => {});
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 4 });
}
