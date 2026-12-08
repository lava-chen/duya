import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, _electron } from "@playwright/test";

const catalog = process.argv[2];
if (!catalog) throw new Error("Usage: node apps/desktop/scripts/smoke-marketplace.mjs <marketplace-v1.json>");
const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "duya-market-smoke-"));
const data = path.join(root, "kernel");
const env = { ...process.env, DUYA_DATA_ROOT: data,
  DUYA_MARKETPLACE_CATALOG_FILE: path.resolve(catalog),
  DUYA_KERNEL_BIN: path.resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET", "DUYA_WORKBENCH_DEV"]) delete env[key];
let app;
try {
  app = await _electron.launch({
    args: [path.join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--lang=en-US", "--headless", "--ozone-platform=headless"],
    env, timeout: 25_000,
  });
  const window = await app.firstWindow();
  const nav = window.getByRole("complementary", { name: "Workbench navigation" });
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await nav.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Plug-ins", exact: true }).click();
  await window.getByRole("button", { name: "Marketplace", exact: true }).click();
  await window.getByRole("group", { name: "Marketplace contributions" }).getByRole("button", { name: "Appearance", exact: true }).click();
  await expect(window.getByRole("button", { name: "Details for Presentations", exact: true })).toBeVisible();
  await expect(window.getByRole("button", { name: "Details for PDF", exact: true })).toHaveCount(0);
  await window.getByRole("button", { name: "All", exact: true }).click();
  await window.getByRole("button", { name: "Details for Mini App Builder", exact: true }).click();
  const legacy = window.getByRole("region", { name: "Mini App Builder", exact: true });
  await expect(legacy).toContainText("previous desktop App/MCP bridge");
  await expect(legacy.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
  await legacy.getByRole("button", { name: "Back to Marketplace", exact: true }).click();

  await window.getByRole("button", { name: "Details for PDF", exact: true }).click();
  const plugIn = window.getByRole("region", { name: "PDF", exact: true });
  await expect(plugIn).toContainText("This is a skill pack.");
  await plugIn.getByRole("button", { name: "Install", exact: true }).click();
  await expect(plugIn.getByRole("button", { name: "Installed", exact: true })).toBeDisabled();
  await plugIn.getByRole("button", { name: "Back to Marketplace", exact: true }).click();
  await window.getByRole("group", { name: "Category" }).getByRole("button", { name: "Plug-ins", exact: true }).click();
  await expect(window.getByRole("button", { name: "Details for PDF", exact: true })).toBeVisible();
  const mounts = () => window.evaluate(() => window.duyaHost.marketplaceSkillMounts());
  assert.equal((await mounts())[0]?.virtual_path, "/agent/marketplace/duya-official.pdf/skills");
  assert.equal((await mounts())[0]?.mode, "read_only");
  await window.getByRole("button", { name: "Details for PDF", exact: true }).click();
  const enable = window.getByRole("switch", { name: "Enable plug-in" });
  await expect(enable).toBeChecked();
  await enable.click();
  await expect(enable).not.toBeChecked();
  await expect.poll(async () => (await mounts()).length).toBe(0);
  console.log("PASS Desktop Marketplace: facets, full README, legacy view, explicit install, read-only mounts, disable");
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true });
}
