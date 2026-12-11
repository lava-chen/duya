import { connectClient } from "@duya-ai/client-sdk";
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-memory-desktop-"));
const data = join(root, "data");
const screenshots = process.env.DUYA_MEMORY_SCREENSHOTS;
const realModelDir = process.env.DUYA_MEMORY_REAL_MODEL_HOST_DIR;
const workspace = join(root, "workspace");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
let app;
const launch = async () => {
  app = await _electron.launch({
    args: [join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${join(root, "profile")}`, "--lang=en-US",
      ...(process.env.DUYA_SMOKE_HEADLESS === "1" ? ["--headless", "--ozone-platform=headless"] : [])], env, timeout: 20_000,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(12_000);
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  return page;
};
const preferences = async () => JSON.parse(await readFile(join(data, "plugins.json"), "utf8"));
async function detail(page, name) {
  await page.getByRole("complementary", { name: "Workbench navigation" }).getByRole("button", { name: "Settings", exact: true }).click();
  const tab = page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Plug-ins", exact: true });
  if ((await tab.getAttribute("aria-current")) !== "page") await tab.click();
  await page.getByRole("button", { name: `Details for ${name}`, exact: true }).click();
  return page.getByRole("main");
}
async function spawnAuthorized(page) {
  return page.evaluate(cwd => window.duyaHost.protectedSession({
        harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
        environment: { environment: { kind: "local", id: "local:default" },
          workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
          profile: "workspace", overrides: { network: null, read_roots: [], write_roots: [],
            deny_read: ["**/.env"], env: null, caches: null, env_vars: {} } },
        idempotencyKey: "new-chat:" + crypto.randomUUID(),
      }), workspace);
}
try {
  await mkdir(data, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(join(data, "local-environments.json"), JSON.stringify([{ id: "dream-smoke", name: "Memory smoke workspace",
    cwd: workspace, roots: [{ path: workspace, mode: "read_write" }], envVars: {} }]), { mode: 0o600 });
  // No model invocation is made. This non-secret registered route tests picker and persistence only.
  await writeFile(join(data, "models.json"), JSON.stringify({ profiles: [{
    id: "settings-smoke", upstreamModel: "local-review-model", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1",
  }] }), { mode: 0o600 });
  await writeFile(join(data, "plugins.json"), JSON.stringify({ disabled: ["builtin:duya-dreaming"] }), { mode: 0o600 });
  let page = await launch();
  let dream = await detail(page, "Dreaming");
  const toggle = dream.getByRole("switch", { name: "Enable plug-in" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await dream.getByRole("combobox", { name: "Reflection model" }).selectOption("settings-smoke");
  await dream.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dream.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  assert.equal((await preferences()).settings["builtin:duya-dreaming"].value.reflection.modelProfile, "settings-smoke");
  if (screenshots) await page.screenshot({ path: join(screenshots, "dreaming-settings.png") });
  await dream.getByRole("button", { name: "Back to plug-ins" }).click();
  await page.getByRole("button", { name: "Details for Coding", exact: true }).click();
  const coding = page.getByRole("main");
  await coding.getByRole("switch", { name: "Use long-term memory" }).click();
  await coding.getByRole("combobox", { name: "Memory provider" }).selectOption("builtin:duya-dreaming");
  await coding.getByRole("switch", { name: "Read personal memory" }).click();
  await coding.getByRole("button", { name: "Save", exact: true }).click();
  await expect(coding.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  assert.equal((await preferences()).settings["builtin:duya-coding"].value.memory.readPersonal, true);
  if (screenshots) await page.screenshot({ path: join(screenshots, "coding-memory-settings.png") });
  await app.close(); app = undefined;
  page = await launch();
  dream = await detail(page, "Dreaming");
  await expect(dream.getByRole("combobox", { name: "Reflection model" })).toHaveValue("settings-smoke");
  await dream.getByRole("button", { name: "Open plug-in" }).click();
  const workbench = page.getByRole("main", { name: "Memory workbench" });
  await expect(workbench).toBeVisible();
  await expect(workbench.getByRole("tab", { name: "Generated files" })).toHaveAttribute("aria-selected", "true");
  await expect(workbench.getByLabel("File contents")).toContainText("No approved project memory.");
  await workbench.getByRole("tab", { name: "Memory entries" }).click();
  await workbench.getByRole("textbox", { name: "Memory key" }).fill("test.workflow");
  await workbench.getByRole("textbox", { name: "Memory content" }).fill("Use the green review notebook. The verification phrase is GREEN-NOTEBOOK-47.");
  await workbench.getByRole("button", { name: "Save", exact: true }).click();
  await expect(workbench.getByText("Use the green review notebook. The verification phrase is GREEN-NOTEBOOK-47.", { exact: true })).toBeVisible();
  await workbench.getByRole("tab", { name: "Generated files" }).click();
  await expect(workbench.getByLabel("File contents")).toContainText("GREEN-NOTEBOOK-47");
  await workbench.getByRole("button", { name: "rules.md", exact: true }).click();
  await expect(workbench.getByLabel("File contents")).toContainText("GREEN-NOTEBOOK-47");
  const fileChecks = await page.evaluate(async () => {
    const id = "builtin:duya-dreaming", scopeId = "personal";
    const stamp = await window.duyaHost.pluginService(id, "published-files", { scopeId });
    const reject = async args => {
      try { await window.duyaHost.pluginService(id, "published-file", args); return false; }
      catch { return true; }
    };
    return [await reject({ scopeId, ...stamp, path: "../plugins.json" }),
      await reject({ scopeId: "outside", ...stamp, path: "summary.md" }),
      await reject({ scopeId, ...stamp, version: stamp.version - 1, path: "summary.md" })];
  });
  assert.deepEqual(fileChecks, [true, true, true], "File previews must reject path escape, unrelated scope, and stale versions");
  if (screenshots) await page.screenshot({ path: join(screenshots, "memory-workbench.png") });
  if (realModelDir) {
    // Borrow only the existing model socket. No account file, token or shared
    // Actor state is copied into the temporary Kernel. The prompt is synthetic.
    const origin = await connectClient(join(realModelDir, "kernel.sock"));
    const test = await connectClient(join(data, "kernel.sock"));
    try {
      const { resources } = await origin.resources.list("/models/");
      const descriptor = resources.find(item => item.resource === "/models/default" && item.action === "complete");
      assert.ok(descriptor, "No real default model mounted");
      await test.resources.registerProvider({ prefix: "/models/", descriptors: [descriptor],
        endpoint: { type: "unix_socket", path: join(realModelDir, "model-provider.sock") } });
      // The isolated test profile deliberately has no OAuth credentials. Use
      // the same trusted Desktop IPC that the normal composer delegates to.
      const created = await spawnAuthorized(page);
      assert.ok(created, "Desktop Host did not bind the authorized Memory Contract");
      const { actor } = await test.actors.get(created.actor_id);
      assert.ok(actor.metadata?.duya_memory_session?.bindings?.some(binding => binding.scopeKind === "user"));
      await test.channels.send({ actor_id: created.actor_id, priority: "normal", idempotency_key: "smoke-message",
        payload: { kind: "user_msg", content: [{ type: "text",
          text: "Read my personal memory about the review notebook and reply with only the stored verification phrase. Do not invent one." }] } });
      await expect.poll(async () => {
        const { entries } = await test.actors.entries({ actor_id: created.actor_id, after_seq: 0, limit: 100 });
        return entries.filter(entry => entry.kind === "conversation.assistant_turn").map(entry => JSON.stringify(entry.data)).join("\n");
      }, { timeout: 75_000 }).toContain("GREEN-NOTEBOOK-47");
      const codingDetail = await detail(page, "Coding");
      await codingDetail.getByRole("button", { name: "Open plug-in" }).click();
      const nav = page.getByRole("complementary", {name: "Workbench navigation"});
      const session = nav.getByText(/Read my personal memory/).first();
      await session.click();
      await expect(page.locator("[data-duya-markdown]").filter({ hasText: "GREEN-NOTEBOOK-47" })).toBeVisible();
      if (screenshots) await page.screenshot({ path: join(screenshots, "coding-real-model-memory.png") });
      console.log("PASS Desktop session IPC, real Kernel and real model read previously saved personal memory");
    } finally { origin.close(); test.close(); }
    dream = await detail(page, "Dreaming");
    await dream.getByRole("button", { name: "Open plug-in" }).click();
    await expect(workbench).toBeVisible();
  }
  await workbench.getByRole("tab", { name: "Memory entries" }).click();
  await workbench.getByRole("button", { name: "Revoke", exact: true }).click();
  await workbench.getByRole("button", { name: "Confirm revoke", exact: true }).click();
  await expect(workbench.getByText("Use the green review notebook. The verification phrase is GREEN-NOTEBOOK-47.", { exact: true })).toHaveCount(0);
  await workbench.getByRole("tab", { name: "Generated files" }).click();
  await expect(workbench.getByLabel("File contents")).toContainText("No approved project memory.");
  const [left, right] = await Promise.all([spawnAuthorized(page), spawnAuthorized(page)]);
  assert.ok(left && right && left.actor_id !== right.actor_id, "Two protected Desktop sessions should coexist");
  const check = await connectClient(join(data, "kernel.sock"));
  try {
    const first = (await check.actors.get(left.actor_id)).actor.metadata.duya_memory_session;
    const second = (await check.actors.get(right.actor_id)).actor.metadata.duya_memory_session;
    assert.equal(first.resource, second.resource, "Desktop sessions should reuse the same registered provider");
    dream = await detail(page, "Dreaming");
    const active = dream.getByRole("switch", { name: "Enable plug-in" });
    await expect(active).toBeChecked();
    await active.click();
    await expect(active).not.toBeChecked();
    await expect.poll(async () => (await check.resources.list(first.resource)).resources.length).toBe(0);
    assert.equal(await spawnAuthorized(page), null, "Disabled plug-in must not bind new sessions");
  } finally { check.close(); }
  console.log("PASS real Electron, real Kernel preferences and restart, real MemoryStore write and revoke");
} finally {
  try { await app?.close(); } finally { await rm(root, { force: true, recursive: true }); }
}
