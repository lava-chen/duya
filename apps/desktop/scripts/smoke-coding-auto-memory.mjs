// Real Desktop and Kernel, isolated profile and deterministic loopback model.
import { connectClient } from "@duya-ai/client-sdk";
import { _electron, expect } from "@playwright/test";
import { ensureModelProviders } from "@duya/client/host";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-live-reflect-"));
const data = join(root, "data");
const workspace = join(root, "workspace");

const token = randomUUID();
let app, kernel, providers;
const fact = "Use Vitest for unit tests.";
let recalled = false, isolated = false;
function reply({ messages, tools }) {
  const body = messages.map(m => typeof m.content === "string" ? m.content : m.content?.map(part => part.text).join("")).join("\n");
  const refs = body.match(/Evidence refs: (\[.*?\])/);
  if (!refs) {
    if (body.includes("Different project")) isolated = !body.includes("[unit-tests]") && !body.includes(fact);
    if (body.includes("Which test framework")) {
      const note = tools?.find(tool => tool.function.name === "memory_note");
      const entry_id = body.match(/\[unit-tests\].*?note_id: ([a-zA-Z0-9_.:-]+)/)?.[1];
      const binding_id = note?.function.parameters.properties.binding_id?.enum.find(id => id.endsWith(":workspace"));
      if (messages.some(m => m.role === "tool")) recalled = messages.some(m => m.role === "tool" && JSON.stringify(m.content).includes(fact));
      else if (entry_id && binding_id) return { role: "assistant", tool_calls: [{ index: 0, id: "call_note", type: "function",
        function: { name: "memory_note", arguments: JSON.stringify({ entry_id, binding_id }) } }] };
      else console.error("Missing memory route", { note: !!note, summary: body.includes("[unit-tests]"), entry_id, binding_id });
    }
    return "Acknowledged.";
  }
  const ref = JSON.parse(refs[1])[0];
  if (!body.includes(fact)) return JSON.stringify({ action: "read", ...ref });
  return JSON.stringify({ action: "finish", claims: [{ kind: "note", key: "unit-tests", category: "convention",
    value: fact, evidence: [{ ...ref, quote: fact }] }] });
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
    const output = reply(request);
    const message = typeof output === "string" ? { role: "assistant", content: output } : output;
    const finish_reason = message.tool_calls ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 100, completion_tokens: 20 };
    if (request.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ index: 0, delta: message, finish_reason: null }, { index: 0, delta: {}, finish_reason }]) {
        res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", choices: [choice], usage }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "s",
      object: "chat.completion", model: "live-review", choices: [{ index: 0, message, finish_reason }], usage }));
  } catch (error) { console.error("model smoke:", error.message); res.writeHead(502).end(); }
});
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
async function converse(page, prompt, folder = workspace) {
  const session = await page.evaluate(cwd => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
    environment: { environment: { kind: "local", id: "local:default" }, workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
      profile: "workspace", overrides: { network: null, read_roots: [], write_roots: [], deny_read: ["**/.env"], env: null, caches: null, env_vars: {} } },
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), folder);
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
  await writeFile(join(data, "plugins.json"), "{}", { mode: 0o600 });
  const page = await launch();
  providers = await ensureModelProviders({ client: kernel, dataDir: data, profiles: [defaultProfile, profile], ephemeral: true });
  const coding = await detail(page, "Coding");
  await coding.getByRole("switch", { name: "Use long-term memory" }).click();
  const generate = coding.getByRole("switch", { name: "Generate memories automatically" });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(generate).toBeChecked();
  const preferences = async () => JSON.parse(await readFile(join(data, "plugins.json"), "utf8")).settings["builtin:duya-coding"].value.memory;
  await expect.poll(async () => !!(await preferences()).projectAutomation).toBe(true);
  assert.equal((await preferences()).workspace, "");
  await expect(coding.getByText("Waiting for a new session", { exact: true })).toBeVisible();
  await converse(page, fact);
  console.log("PASS new Coding conversation admitted without a folder picker");
  const memory = (operation, payload) => page.evaluate(([op, args]) =>
    window.duyaHost.pluginService("builtin:duya-dreaming", op, args), [operation, payload]);
  const scope = (await memory("scopes")).find(row => row.path === workspace);
  assert.ok(scope);
  await expect.poll(async () => {
    const entries = await memory("list", { scopeId: scope.id });
    return entries.some(row => row.value === fact);
  }, { timeout: 135000, intervals: [3000] }).toBe(true);
  await expect(coding.getByText("Reflection completed", { exact: true })).toBeVisible({ timeout: 15000 });
  console.log("PASS automatic reflection and publication");
  await converse(page, "Which test framework should we use?");
  assert.ok(recalled);
  console.log("PASS fresh Coding session received the published convention");
  const other = join(root, "other");
  await mkdir(other, { mode: 0o700 });
  await converse(page, "Different project", other);
  assert.ok(isolated);
  console.log("PASS another project did not receive the convention");
  await generate.click();
  await expect.poll(async () => (await preferences()).projectAutomation).toBeNull();
  assert.ok((await memory("list", { scopeId: scope.id })).some(row => row.value === fact));
  assert.deepEqual(await memory("sources", { scopeId: scope.id }), []);
  await coding.getByRole("button", { name: "Manage", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Memory overview" })).toBeVisible();
  console.log("PASS disable generation and open memory management");
} finally {
  await providers?.stop();
  kernel?.close();
  await app?.close();
  proxy.closeAllConnections(); proxy.close();
  await rm(root, { recursive: true, force: true });
}
