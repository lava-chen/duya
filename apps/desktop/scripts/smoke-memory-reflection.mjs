// Product smoke on a new, private Desktop profile. The configured loopback
// model adapter passes synthetic prompts to the operator's existing real model
// provider. No credentials are copied or emitted. No memory is seeded.
import { connectClient } from "@duya-ai/client-sdk";
import { _electron, expect } from "@playwright/test";
import { ensureModelProviders } from "@duya/client/host";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const live = process.env.DUYA_MEMORY_REAL_MODEL_HOST_DIR;
if (!live) throw new Error("Select an existing authorized Duya model Host via DUYA_MEMORY_REAL_MODEL_HOST_DIR");
const dir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-live-reflect-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
const images = process.env.DUYA_MEMORY_SCREENSHOTS;
const token = randomUUID();
const socket = join(live, "model-provider.sock");
let app, kernel, operator, providers;
let calls = 0;
const plain = content => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter(part => part.type === "text").map(part => part.text).join("\n") : "";
function complete(messages, maxTokens) {
  return new Promise((yes, no) => {
    const conn = createConnection(socket);
    let received = "";
    const failed = error => { conn.destroy(); no(error); };
    conn.once("error", failed);
    conn.once("end", () => failed(new Error("Real model did not return a completion")));
    conn.setTimeout(26000, () => failed(new Error("Real model timed out")));
    conn.once("connect", () => conn.write(JSON.stringify({
      frame: "call", id: "reflection-smoke", epoch: null, op: "provider.invoke", payload: {
        actor_id: "desktop-smoke-reflection", action: "complete", resource: "/models/default", stream: false,
        args: { system: messages.filter(row => ["system", "developer"].includes(row.role)).map(row => plain(row.content)).join("\n"),
          messages: messages.filter(row => ["user", "assistant"].includes(row.role)).map(row =>
            ({ role: row.role, content: [{ type: "text", text: plain(row.content) }] })),
          maxTokens,
        },
      },
    }) + "\n"));
    conn.on("data", chunk => {
      received += chunk;
      if (received.length > 2_000_000) return failed(new Error("Model response exceeded smoke budget"));
      const nl = received.indexOf("\n");
      if (nl < 0) return;
      try {
        const reply = JSON.parse(received.slice(0, nl));
        if (!reply.ok) return failed(new Error("Configured real model returned " + reply.error?.code + ": " + reply.error?.details?.aiCode));
        conn.destroy();
        yes(reply.result.output);
      } catch (error) { failed(error); }
    });
  });
}
const proxy = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/v1/models") return res.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"live-review","object":"model"}]}');
  if (req.method !== "POST" || req.url !== "/v1/chat/completions" || req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 128 * 1024) return res.writeHead(413).end();
    }
    const request = JSON.parse(body);
    const out = await complete(request.messages, request.max_tokens ?? 1024);
    calls++;
    const message = { role: "assistant", content: out.content.filter(row => row.type === "text").map(row => row.text).join("") };
    const usage = { prompt_tokens: out.usage.inputTokens, completion_tokens: out.usage.outputTokens };
    if (request.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ index: 0, delta: message, finish_reason: null }, { index: 0, delta: {}, finish_reason: "stop" }]) {
        res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", choices: [choice], usage }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "s",
      object: "chat.completion", model: "live-review", choices: [{ index: 0, message, finish_reason: "stop" }], usage }));
  } catch (error) { console.error("model smoke:", error.message); res.writeHead(502).end(); }
});
const draft = { enabled: false, providerId: "", readPersonal: false, readWorkspace: false, contribute: false, propose: false, workspace };
const option = "live-review";
const appEnv = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: resolve(dir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_WORKBENCH_DEV", "DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete appEnv[key];
async function detail(page, name) {
  const nav = page.getByRole("complementary", { name: "Workbench navigation" });
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  const tab = page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Plug-ins", exact: true });
  if ((await tab.getAttribute("aria-current")) !== "page") await tab.click();
  await page.getByRole("button", { name: `Details for ${name}`, exact: true }).click();
  return page.getByRole("main");
}
const launch = async () => {
  app = await _electron.launch({ args: [join(dir, "dist-electron/main.cjs"), `--user-data-dir=${join(root, "profile")}`,
    "--lang=en-US", "--headless", "--ozone-platform=headless"], env: appEnv, timeout: 20000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  kernel = await connectClient(join(data, "kernel.sock"));
  return page;
};
async function converse(page, prompt) {
  const session = await page.evaluate(cwd => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
    environment: { environment: { kind: "local", id: "local:default" }, workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
      profile: "workspace", overrides: { network: null, read_roots: [], write_roots: [], deny_read: ["**/.env"], env: null, caches: null, env_vars: {} } },
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), workspace);
  assert.ok(session);
  await kernel.channels.send({ actor_id: session.actor_id, priority: "normal", idempotency_key: randomUUID(),
    payload: { kind: "user_msg", content: [{ type: "text", text: prompt }] } });
  await expect.poll(async () => {
    const { entries } = await kernel.actors.entries({ actor_id: session.actor_id, after_seq: 0, limit: 100 });
    return entries.some(entry => entry.kind === "conversation.assistant_turn" && entry.data.stopReason === "end_turn");
  }, { timeout: 60000 }).toBe(true);
  return session.actor_id;
}

try {
  await mkdir(data, { mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
  operator = await connectClient(join(live, "kernel.sock"));
  const listed = await operator.resources.list("/models/");
  assert.ok(listed.resources.some(row => row.resource === "/models/default" && row.action === "complete"));
  await new Promise(ok => proxy.listen(0, "127.0.0.1", ok));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const baseUrl = origin + "/v1";
  const profile = { id: option, providerId: "openai-compatible", accountId: "reflection-smoke",
    modelId: option, baseUrlOverride: baseUrl };
  const defaultProfile = { id: "default", upstreamModel: option, protocol: "openai", baseUrl, apiKey: token };
  await writeFile(join(data, "accounts.json"), JSON.stringify({ "reflection-smoke": {
    meta: { accountId: "reflection-smoke", providerId: profile.providerId, label: "Reflection smoke", authType: "api_key",
      status: "ready", endpointOrigin: origin, endpointBaseUrl: baseUrl },
    credential: { type: "api_key", key: token },
  } }), { mode: 0o600 });
  await writeFile(join(data, "models.json"), JSON.stringify({ profiles: [defaultProfile, profile] }), { mode: 0o600 });
  await writeFile(join(data, "model-services.toml"), `[providers.live]
profiles = ["${option}"]
mode = "auto-start"
endpoint = "${baseUrl}"
health_path = "/v1/models"
command = ["/usr/bin/false"]
on_exit = "stop"
startup_timeout_ms = 5000
load_timeout_ms = 25000
max_concurrency = 1
`, { mode: 0o600 });
  await writeFile(join(data, "plugins.json"), JSON.stringify({ disabled: ["builtin:duya-dreaming"],
    settings: { "builtin:duya-coding": { revision: 1, value: { memory: draft } } },
  }), { mode: 0o600 });
  let page = await launch();
  providers = await ensureModelProviders({ client: kernel, dataDir: data, profiles: [defaultProfile, profile], ephemeral: true });
  let settings = await detail(page, "Dreaming");
  await settings.getByRole("switch", { name: "Enable plug-in" }).click();
  await settings.getByRole("button", { name: "Back to plug-ins" }).click();
  await page.getByRole("button", { name: "Details for Coding", exact: true }).click();
  settings = page.getByRole("main");
  await settings.getByRole("switch", { name: "Use long-term memory" }).click();
  await settings.getByRole("combobox", { name: "Memory provider" }).selectOption("builtin:duya-dreaming");
  await settings.getByRole("switch", { name: "Read workspace memory" }).click();
  await settings.getByRole("switch", { name: "Allow session contribution" }).click();
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  if (images) await page.screenshot({ path: join(images, "coding-contribution.png") });
  await settings.getByRole("button", { name: "Back to plug-ins" }).click();
  await page.getByRole("button", { name: "Details for Dreaming", exact: true }).click();
  settings = page.getByRole("main");
  await settings.getByRole("combobox", { name: "Reflection model" }).selectOption({ label: option + " · Reflection smoke" });
  await settings.getByRole("switch", { name: "Automatic reflection" }).click();
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  if (images) await page.screenshot({ path: join(images, "automatic-reflection-settings.png") });

  const idea = "For this synthetic project, the durable release checklist must always be recorded in a purple canoe notebook. The team's unique identifier is CANOE-RELEASE-81. Please confirm the new project convention.";
  const session = await converse(page, idea);
  assert.ok((await readFile(join(data, "dm", "sessions", session + ".json"), "utf8")).includes(workspace));
  console.log("PASS real Desktop permissions and completed real model conversation");
  await settings.getByRole("button", { name: "Open plug-in" }).click();
  const surface = page.getByRole("main", { name: "Memory workbench" });
  await expect(surface.getByRole("combobox", { name: "Memory scope" }).getByRole("option", { name: workspace })).toHaveCount(1);
  await surface.getByRole("combobox", { name: "Memory scope" }).selectOption({ label: workspace });
  await surface.getByRole("tab", { name: "Review and sources" }).click();
  await expect(surface.getByText(session, { exact: true })).toBeVisible();
  if (images) await page.screenshot({ path: join(images, "reflection-workbench.png") });
  // Close only the native window. The main process and durable scheduler
  // must generate a candidate without any renderer or live foreground session.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await expect.poll(async () => {
    const { actors } = await kernel.actors.list({ limit: 100 });
    return actors.some(actor => actor.metadata?.protocol === "duya.dreaming.reflect/v1" &&
      actor.status === "TERMINATED");
  }, { timeout: 360000, intervals: [2000, 4000] }).toBe(true);
  await app.evaluate(({ app }) => app.emit("activate"));
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  settings = await detail(page, "Dreaming");
  await settings.getByRole("button", { name: "Open plug-in" }).click();
  const reopened = page.getByRole("main", { name: "Memory workbench" });
  await expect(reopened.getByRole("combobox", { name: "Memory scope" }).getByRole("option", { name: workspace })).toHaveCount(1);
  await reopened.getByRole("combobox", { name: "Memory scope" }).selectOption({ label: workspace });
  await reopened.getByRole("tab", { name: "Review and sources" }).click();
  await expect(reopened.getByRole("button", { name: "Approve and publish" })).toBeEnabled({ timeout: 30000 });
  if (images) await page.screenshot({ path: join(images, "model-generated-review.png") });
  await reopened.getByRole("button", { name: /View source/ }).first().click();
  await expect(reopened.getByRole("button", { name: "Close source" })).toBeVisible();
  if (images) await page.screenshot({ path: join(images, "review-source-evidence.png") });
  await reopened.getByRole("button", { name: "Approve and publish" }).click();
  await reopened.getByRole("tab", { name: "Memory entries" }).click();
  await expect(reopened.getByText(/purple canoe/i)).toBeVisible();
  console.log("PASS automatic candidate from real model, manual approval, no seeded memory", { calls });
  const reread = await converse(page, "What notebook should I use for the release checklist in this project? Use your workspace memory and give the notebook type. Do not guess.");
  await expect.poll(async () => {
    const { entries } = await kernel.actors.entries({ actor_id: reread, after_seq: 0, limit: 100 });
    return entries.filter(entry => entry.kind === "conversation.assistant_turn").map(entry => JSON.stringify(entry.data)).join(" ");
  }, { timeout: 60000 }).toMatch(/purple canoe/i);
  console.log("PASS fresh Coding session recalled automatically produced memory");
  if (images) await page.screenshot({ path: join(images, "published-workspace-memory.png") });
  await reopened.getByRole("tab", { name: "Review and sources" }).click();
  const originalSource = reopened.locator(".duya-settings-row").filter({ has: reopened.getByText(session, { exact: true }) });
  await originalSource.getByRole("button", { name: "Exclude session", exact: true }).click();
  await reopened.getByRole("button", { name: "Confirm exclusion", exact: true }).click();
  await expect(reopened.getByText(session, { exact: true })).toHaveCount(0);
  console.log("PASS session exclusion recorded from real Workbench UI");
} finally {
  // Normal Electron quit happens even if background mode is enabled.
  await providers?.stop(); kernel?.close(); operator?.close();
  await app?.close();
  proxy.closeAllConnections(); proxy.close();
  if (!process.env.DUYA_MEMORY_KEEP_SMOKE) await rm(root, { recursive: true, force: true });
  else console.log("Private test state retained at", root);
}
