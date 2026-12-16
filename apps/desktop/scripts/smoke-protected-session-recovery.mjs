// Real Electron + local Kernel, separate data and workspace. No real model or personal queue.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { _electron, expect } from "@playwright/test";
import { connectClient } from "@duya-ai/client-sdk";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-recovery-"));
const data = join(root, "data");
const cwd = join(root, "workspace");
const coding = "builtin:duya-coding", dreaming = "builtin:duya-dreaming";
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
let app, client;
const start = async () => {
  app = await _electron.launch({ args: [join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${join(root, "profile")}`, "--lang=en-US",
    ...(process.env.DUYA_SMOKE_HEADLESS === "1" ? ["--headless", "--ozone-platform=headless"] : [])], env });
  const page = await app.firstWindow();
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", coding);
  return page;
};

try {
  await mkdir(data, { mode: 0o700 });
  await mkdir(cwd, { mode: 0o700 });
  await writeFile(join(data, "plugins.json"), JSON.stringify({ disabled: [], settings: {
    [coding]: { revision: 1, value: { memory: { enabled: true, providerId: dreaming, readPersonal: true } } },
  } }), { mode: 0o600 });
  let page = await start();
  const sameStageColor = async locator => {
    await expect(locator).toBeVisible();
    assert.equal(await locator.evaluate(el => getComputedStyle(el).backgroundColor),
      await page.locator(".duya-window-main").evaluate(el => getComputedStyle(el).backgroundColor));
  };
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => {
      document.documentElement.dataset.theme = theme;
      document.querySelector("[data-duya-shell]").dataset.theme = theme;
    }, theme);
    await page.getByRole("button", { name: "Filter sessions", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Filter sessions", exact: true });
    await sameStageColor(menu);
    await menu.getByRole("menuitem", { name: "Status", exact: true }).click();
    await sameStageColor(page.getByRole("menu", { name: "Status", exact: true }));
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const draft = page.locator("textarea:visible").first();
    await draft.press("/");
    await sameStageColor(page.locator(".duya-composer-palette"));
    await draft.fill("");
  }
  console.log("PASS Desktop filter, submenu and slash palette use the message background in light and dark");
  const spawn = () => page.evaluate(cwd => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
    environment: { environment: { kind: "local", id: "local:default" },
      workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
      profile: "workspace", overrides: { deny_read: ["**/.env"] } },
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), cwd);
  const [created, legacy] = await Promise.all([spawn(), spawn()]);
  assert.ok(created?.actor_id && legacy?.actor_id);
  const actorId = created.actor_id;
  const status = () => page.evaluate(([id, actorId]) => window.duyaHost.pluginService(id, "protected-session-recovery-status", { actorId }), [coding, actorId]);
  assert.equal(await status(), null, "An owned template must not show a recovery warning");
  await app.close();
  app = undefined;
  page = await start();
  assert.deepEqual(await status(), { unavailable: true, recoverable: true });
  client = await connectClient(join(data, "kernel.sock"));
  const { actor } = await client.actors.get(actorId);
  const resource = actor.metadata.duya_memory_session.resource;
  assert.equal((await client.resources.list(resource)).resources.length, 0, "Do not restart the protected provider implicitly");
  const content = [{ type: "text", text: "Isolated synthetic send-after-restart probe." }];
  const payload = { kind: "user_msg", content };
  const send = (actorId, key) => page.evaluate(([id, actorId, key, payload]) =>
    window.duyaHost.pluginService(id, "protected-session-send", { actorId, key, payload }), [coding, actorId, key, payload]);
  const key = "desktop-send:00000000-0000-4000-8000-000000000041";
  await client.channels.send({ actor_id: legacy.actor_id, payload, priority: "normal", idempotency_key: "legacy-pending" });
  await assert.rejects(send(legacy.actor_id, key), /DUYA_RECOVERY_BACKLOG/);
  assert.equal((await client.actors.get(legacy.actor_id)).actor.last_channel_seq, 1, "Do not admit the new draft or wake older input");
  await expect.poll(async () => (await client.actors.get(legacy.actor_id)).actor.lease_epoch).toBe(0);
  assert.equal((await send(actorId, key)).accepted, true);
  assert.equal(await status(), null);
  assert.ok((await client.resources.list(resource)).resources.length > 0, "The original scoped provider should be available");
  assert.equal((await send(actorId, key)).accepted, true, "Retry with the same key is accepted idempotently");
  assert.equal((await client.actors.get(actorId)).actor.last_channel_seq, 1);
  await expect.poll(async () => (await client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 100 })).entries
    .filter(entry => entry.kind === "conversation.user_msg").length).toBe(1);
  console.log("PASS protected Desktop session: automatic same-actor send after real Kernel restart, one inbox entry and no legacy replay");
  const next = await spawn();
  assert.ok(next?.actor_id);
  const mainPid = app.process().pid;
  const children = (await readFile(`/proc/${mainPid}/task/${mainPid}/children`, "utf8")).trim().split(/\s+/).map(Number);
  const names = await Promise.all(children.map(async pid => [pid, await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")]));
  const kernels = names.filter(([, name]) => name.trim() === "duya-kerneld");
  assert.equal(kernels.length, 1, "Kill only the Kernel owned by the isolated Electron test");
  const oldPid = kernels[0][0];
  process.kill(oldPid, "SIGINT");
  await expect.poll(async () => readFile(`/proc/${oldPid}/comm`, "utf8").then(() => false, () => true)).toBe(true);
  assert.equal((await send(next.actor_id, key)).accepted, true);
  client.close();
  client = await connectClient(join(data, "kernel.sock"));
  await expect.poll(async () => (await client.actors.entries({ actor_id: next.actor_id, after_seq: 0, limit: 100 })).entries
    .filter(entry => entry.kind === "conversation.user_msg").length).toBe(1);
  console.log("PASS sending with the Electron window still open starts a stopped local Kernel and resumes the same actor");


} finally {
  client?.close();
  await app?.close();
  await rm(root, { recursive: true, force: true });
}
