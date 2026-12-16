// Real Electron and Kernel with an isolated data root; only the native folder
// picker result and the registered model profile are test fixtures.
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-dreaming-onboarding-"));
const data = join(root, "data"), workspace = join(root, "workspace");
const coding = "builtin:duya-coding", dreaming = "builtin:duya-dreaming";
const endpoint = "https://dreaming-onboarding.invalid/v1";
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
const settings = async () => (JSON.parse(await readFile(join(data, "plugins.json"), "utf8")).settings ?? {});
let app;
async function launchDreaming() {
  const executablePath = process.env.DUYA_DESKTOP_EXECUTABLE;
  app = await _electron.launch({ executablePath, args: [...(executablePath ? [] : [join(appDir, "dist-electron/main.cjs")]), `--user-data-dir=${join(root, "profile")}`,
    "--lang=en-US", "--headless", "--ozone-platform=headless"], env, timeout: 20_000 });
  await app.evaluate(({ BrowserWindow, dialog }, filePath) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1100, 820);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, workspace);
  const page = await app.firstWindow();
  page.setDefaultTimeout(12_000);
  await page.getByRole("complementary", { name: "Workbench navigation" }).getByRole("button", { name: "Settings", exact: true }).click();
  const tab = page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Plug-ins", exact: true });
  if ((await tab.getAttribute("aria-current")) !== "page") await tab.click();
  await page.getByRole("button", { name: "Details for Dreaming", exact: true }).click();
  await page.getByRole("main").getByRole("button", { name: "Open plug-in" }).click();
  return page;
}
try {
  await mkdir(data, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(join(data, "plugins.json"), "{}\n", { mode: 0o600 });
  await writeFile(join(data, "models.json"), JSON.stringify({ profiles: [{ id: "test-reflection", upstreamModel: "test-reflection",
    protocol: "openai", baseUrl: endpoint, apiKey: "dummy-no-real-inference" }] }), { mode: 0o600 });
  let page = await launchDreaming();
  let card = page.getByRole("region", { name: "Memory reflection" });
  await card.getByRole("button", { name: "Choose workspace" }).click();
  await expect(card.getByText(endpoint, { exact: true })).toBeVisible();
  await expect(card.getByText(workspace, { exact: true })).toBeVisible();
  await expect(card.getByText(/sends conversation excerpts to a remote model/)).toBeVisible();
  assert.equal((await settings())[coding]?.value.memory?.contribute, undefined, "The preview must not grant contribution");
  assert.equal((await settings())[dreaming]?.value.reflection?.automatic, undefined, "The preview must not start reflection");
  await expect(card.getByRole("checkbox")).not.toBeChecked();
  await card.getByRole("checkbox").check();
  if (process.env.DUYA_MEMORY_SCREENSHOTS) await page.screenshot({ path: join(process.env.DUYA_MEMORY_SCREENSHOTS, "dreaming-authorization.png") });
  await card.getByRole("button", { name: "Authorize and start" }).click();
  await expect(card.getByText(/Waiting for new conversations/)).toBeVisible();
  await expect(card.getByText(/Next check/)).toHaveCount(0);
  let state = await settings();
  assert.equal(state[coding].value.memory.workspace, workspace);
  assert.equal(state[coding].value.memory.contribute, true);
  assert.equal(state[coding].value.memory.readWorkspace, true);
  assert.notEqual(state[coding].value.memory.readPersonal, true);
  assert.equal(state[dreaming].value.reflection.automatic, true);
  assert.equal(state[dreaming].value.reflection.modelProfile, "test-reflection");
  assert.deepEqual(Object.values(state[dreaming].value.reflection.autoPublish), [true]);
  if (process.env.DUYA_MEMORY_SCREENSHOTS) await page.screenshot({ path: join(process.env.DUYA_MEMORY_SCREENSHOTS, "dreaming-waiting.png") });
  await app.close(); app = undefined;
  page = await launchDreaming();
  card = page.getByRole("region", { name: "Memory reflection" });
  await expect(card.getByText(/Waiting for new conversations/)).toBeVisible();
  await card.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(card.getByText(/· Paused/)).toBeVisible();
  assert.equal((await settings())[dreaming].value.reflection.automatic, false);
  assert.equal((await settings())[coding].value.memory.contribute, true);
  await card.getByRole("button", { name: "Resume reflection" }).click();
  await expect(card.getByRole("checkbox")).toBeChecked();
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await card.getByRole("button", { name: "Revoke access" }).click();
  await card.getByRole("button", { name: "Confirm revoke" }).click();
  await expect(card.getByRole("button", { name: "Choose workspace" })).toBeVisible();
  state = await settings();
  assert.equal(state[coding].value.memory.contribute, false);
  assert.equal(state[coding].value.memory.readWorkspace, false);
  console.log("PASS Dreaming homepage: remote route consent, no premature grant, persisted scoped permissions, restart, pause, resume preview, revoke");
} finally {
  try { await app?.close(); }
  finally { await rm(root, { force: true, recursive: true }); }
}
