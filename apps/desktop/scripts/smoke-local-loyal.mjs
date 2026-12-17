// Product test against a real, pre-started Loyal endpoint in a private network namespace.
// Never copies production accounts, workspaces, sessions or memory.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { _electron, expect } from "@playwright/test";
import { connectClient } from "@duya-ai/client-sdk";
import { ensureModelProviders } from "@duya/client/host";

const route = new URL(process.env.DUYA_LOYAL_URL);
assert(route.protocol === "http:" && route.hostname === "127.0.0.1" && route.port &&
  route.pathname === "/v1" && !route.username && !route.password && !route.search && !route.hash);
const modelId = "loyal-6gb";
const preflightOnly = process.env.DUYA_LOYAL_PREFLIGHT_ONLY === "1";
const running = await (await fetch(route + "/models", { signal: AbortSignal.timeout(4000) })).json();
assert(running.data.some(row => row.id === modelId), "Expected installed Loyal");
const root = await mkdtemp(join(tmpdir(), "duya-loyal-product-"));
const data = join(root, "data");
const workspace = join(root, "loyal-workspace");
const appDir = fileURLToPath(new URL("../", import.meta.url));
const kernelBin = resolve(process.env.DUYA_KERNEL_BIN ?? join(appDir, "../../kernel/target/debug/duya-kerneld"));
const report = { kind: preflightOnly ? "desktop-route-preflight" : "real-loyal-workflow", checks: {} };
const nonce = "LOYAL-" + randomUUID().slice(0, 8);
const memoryFact = "cobalt lantern ledger " + randomUUID().slice(0, 8);
const providerId = "openai-compatible", accountId = "loyal-local";
const baseUrl = route.href;
let app, kernel, win, providers;
const reportPath = process.env.DUYA_LOYAL_PRODUCT_REPORT;
async function mark(name, value = true) {
  report.checks[name] = value;
  console.log("PASS", name);
  if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
}
const env = { PATH: "/usr/bin:/bin", HOME: join(root, "home"), TMPDIR: "/tmp",
  XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CACHE_HOME: join(root, "xdg-cache"),
  DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1", DUYA_KERNEL_BIN: kernelBin,
  LANG: "en_US.UTF-8", NO_PROXY: "127.0.0.1", ...("DISPLAY" in process.env ? { DISPLAY: process.env.DISPLAY } : {}),
};
const memory = (operation, payload = {}) => win.evaluate(({ operation, payload }) =>
  window.duyaHost.pluginService("builtin:duya-dreaming", operation, payload), { operation, payload });
const args = ["--lang=en-US", "--headless", "--ozone-platform=headless",
  ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])];
try {
  for (const path of [data, workspace, env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(workspace, "fixture.txt"), nonce + "\n", { mode: 0o600 });
  const profile = { id: modelId, providerId, accountId, modelId, baseUrlOverride: baseUrl, contextWindow: 12288, maxOutputTokens: 1024,
    specOverride: { capabilities: { supportsTools: true, contextWindow: 12288, maxOutputTokens: 1024, inputModalities: ["text"], supportsPromptCache: false } } };
  // Intentionally no default model route. Coding must explicitly select Loyal.
  await writeFile(join(data, "accounts.json"), JSON.stringify({ [accountId]: {
    meta: { accountId, providerId, label: "Loyal local QA", authType: "api_key", status: "ready",
      endpointOrigin: route.origin, endpointBaseUrl: baseUrl },
    credential: { type: "api_key", key: "local-qa-only" },
  } }), { mode: 0o600 });
  await writeFile(join(data, "models.json"), JSON.stringify({ profiles: [profile] }), { mode: 0o600 });
  await writeFile(join(data, "model-services.toml"), `[providers.loyal]
type = "openai-compatible"
profiles = ["${modelId}"]
mode = "auto-start"
command = ["/usr/bin/false"]
on_exit = "stop"
endpoint = "${baseUrl}"
health_path = "/v1/models"
startup_timeout_ms = 10000
load_timeout_ms = 100000
max_concurrency = 1
`, { mode: 0o600 });
  app = await _electron.launch({ args: [join(appDir, "dist-electron/main.cjs"), `--user-data-dir=${join(root, "profile")}`, ...args],
    env, timeout: 30000 });
  win = await app.firstWindow();
  win.setDefaultTimeout(18000);
  await expect(win.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  kernel = await connectClient(join(data, "kernel.sock"));
  providers = await ensureModelProviders({ client: kernel, dataDir: data, profiles: [profile], ephemeral: true });
  const backend = async () => (await kernel.call("models.services.status", {})).providers.find(p => p.name === "loyal");
  assert.equal((await backend()).profiles[modelId], "standby");
  await win.getByRole("button", { name: "New chat", exact: true }).click();
  const draftModel = win.getByRole("button", { name: "Model", exact: true });
  const composer = win.getByRole("textbox", { name: "Message input" });
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, workspace);
  // The OS folder picker is supplied the disposable path. Everything after
  // that, including model selection, submission and the Kernel, is real.
  await win.getByRole("button", { name: "Workspace", exact: true }).click();
  await win.getByRole("menuitem", { name: /Open folder/ }).click();
  await expect(win.getByRole("button", { name: "Workspace", exact: true })).toHaveText("loyal-workspace");
  const trust = win.getByRole("dialog", { name: "Trust this folder?" }).getByRole("button", { name: "Trust this folder", exact: true });
  const grantDisposableFolder = async () => {
    if (await trust.waitFor({ state: "visible", timeout: 1800 }).then(() => true, () => false)) await trust.click();
  };
  await grantDisposableFolder();
  await draftModel.click();
  await win.locator('[data-duya-model-options] [title^="loyal-6gb ·"]').click();
  const prep = await memory("onboarding-preview", { workspace });
  assert(prep.local && prep.endpoint === baseUrl && prep.modelLabel.includes(modelId), JSON.stringify(prep));
  await memory("onboarding-start", { workspace, approval: prep.approval, autoPublish: false });
  await mark("isolated Dreaming authorization bound to the local Loyal route");

  if (preflightOnly) {
    console.log("PREFLIGHT ONLY: no model or workflow was tested");
    await app.close();
    app = undefined;
  } else {
    const listCoding = async () => (await kernel.actors.list({ limit: 100 })).actors.filter(a => a.metadata?.protocol === "duya.coding/v1");
    const entries = async id => (await kernel.actors.entries({ actor_id: id, after_seq: 0, limit: 250 })).entries;
    const send = async prompt => {
      await composer.fill(prompt);
      await win.getByRole("button", { name: "Send", exact: true }).click();
      await grantDisposableFolder();
    };
    await send("Use the read tool on fixture.txt in this workspace, then reply with its exact contents. Do not guess or use the terminal.");
    let actor;
    await expect.poll(async () => {
      actor = (await listCoding())[0];
      if (!actor) return false;
      const rows = await entries(actor.id ?? actor.actor_id);
      return rows.some(row => row.kind === "conversation.assistant_turn" && JSON.stringify(row.data).includes(nonce));
    }, { timeout: 160000, intervals: [500, 1500] }).toBe(true);
    const actorId = actor.id ?? actor.actor_id;
    const coding = await entries(actorId);
    assert(coding.some(e => e.kind === "conversation.tool_result" && e.data.toolName === "read" &&
      e.data.ok === true && JSON.stringify(e.data.output).includes(nonce)), "No successful recorded workspace read of the fixture");
    // A completed request can release the backend lease and leave the profile in standby.
    assert(["ready", "standby"].includes((await backend()).profiles[modelId]),
      "The Loyal profile is no longer present or usable");
    await mark("Desktop picker → real Coding → workspace read tool → actual Loyal reply");

    await send(`For future sessions in this project: always store the release checklist in the "${memoryFact}". This is a standing project requirement, not an action to perform now. Do not write files or use any tools. Reply with a one-sentence acknowledgement only.`);
    await expect.poll(async () => (await entries(actorId)).filter(row => row.kind === "conversation.assistant_turn"
      && row.data.stopReason === "end_turn").length, { timeout: 130000, intervals: [1000, 2000] }).toBeGreaterThanOrEqual(2);
    await mark("same Coding session completed a second model turn");
    let review, status;
    await expect.poll(async () => {
      status = await memory("onboarding-status");
      if (!status.scopeId) return false;
      review = await memory("review", { scopeId: status.scopeId });
      const nextState = { state: status.state, reason: status.reason };
      if (JSON.stringify(nextState) !== JSON.stringify(report.dreamingState)) {
        report.dreamingState = nextState;
        if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
      }
      return Boolean(review?.candidate);
    }, { timeout: 540000, intervals: [2500, 5000] }).toBe(true);
    assert(JSON.stringify(review.candidate).includes(memoryFact), "Model candidate did not retain the durable requirement");
    assert(review.candidate.changes.some(change => change.entry.input_refs.some(ref => ref.session_id === actorId)), "No provenance back to the Coding session");
    await mark("real Dreaming reflection produced an evidence-linked candidate");
    const { candidate_id, candidate_digest, base_version, revocation_epoch } = review.candidate;
    await memory("approve", { scopeId: status.scopeId, candidate_id, candidate_digest, base_version, revocation_epoch });
    const published = await memory("list", { scopeId: status.scopeId });
    assert(JSON.stringify(published).includes(memoryFact));
    await mark("candidate approval persisted in test workspace memory");

    await win.getByRole("button", { name: "New chat", exact: true }).click();
    await draftModel.click();
    await win.locator('[data-duya-model-options] [title^="loyal-6gb ·"]').click();
    await send("From the workspace memory, where should the release checklist be stored? Do not guess.");
    await expect.poll(async () => {
      const next = (await listCoding()).find(a => (a.id ?? a.actor_id) !== actorId);
      if (!next) return false;
      return (await entries(next.id ?? next.actor_id)).some(e => e.kind === "conversation.assistant_turn" && JSON.stringify(e.data).includes(memoryFact));
    }, { timeout: 160000, intervals: [1000, 2000] }).toBe(true);
    await mark("fresh Loyal Coding session recalled the generated memory");
  }
} catch (error) {
  report.error = error.message;
  if (win && !win.isClosed()) report.surface = (await win.locator("body").innerText({ timeout: 2000 }).catch(() => "")).slice(-3500);
  if (kernel) {
    report.actors = (await kernel.actors.list({ limit: 20 }).catch(() => ({}))).actors?.map(a =>
      ({ id: a.id ?? a.actor_id, status: a.status, protocol: a.metadata?.protocol }));
  }
  console.error(report);
  throw error;
} finally {
  try {
    await providers?.stop();
    kernel?.close();
    await app?.close();
  } finally {
    report.finished = true;
    if (reportPath) await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
    await rm(root, { recursive: true, force: true });
  }
}
