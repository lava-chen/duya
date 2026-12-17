// Real Electron IPC and Kernel. The model in this smoke is deterministic and local.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import { _electron, expect } from "@playwright/test";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-protected-shell-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
const modelSocket = join(root, "fixture-model.sock");
const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
  DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(desktopDir, "../../kernel/target/debug/duya-kerneld") };
for (const key of ["DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
let app, kernel, calls = 0, sawBash = false, modelFailure;
const model = createServer(peer => {
  let buffer = "";
  peer.setEncoding("utf8");
  peer.on("error", () => peer.destroy());
  peer.on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes("\n")) return;
    let id;
    try {
      const req = JSON.parse(buffer.split("\n")[0]);
      id = req.id;
      const first = calls++ === 0;
      if (first) {
        sawBash = req.payload.args.tools?.some(t => t.name === "bash") === true;
        assert.ok(sawBash, "bash must appear in the model request of a newly created protected Coding session");
      }
      const output = {
        content: first ? [{ type: "tool_use", id: "shell-probe", name: "bash", input: { command: "pwd" } }]
          : [{ type: "text", text: "Shell checked." }],
        stopReason: first ? "tool_use" : "end_turn", usage: { inputTokens: 2, outputTokens: 2 }, model: "fixture",
      };
      peer.end(JSON.stringify({ frame: "reply", id, ok: true, result: { output } }) + "\n");
    } catch (error) {
      modelFailure = error;
      peer.end(JSON.stringify({ frame: "reply", id, ok: false, error: { code: "DRIVER_ERROR", message: "Fixture assertion failed", retryable: false } }) + "\n");
    }
  });
});

try {
  await mkdir(data, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(join(data, "plugins.json"), JSON.stringify({ disabled: [], settings: {
    "builtin:duya-coding": { revision: 1, value: { memory: { enabled: true, providerId: "builtin:duya-dreaming", readPersonal: true } } },
  } }), { mode: 0o600 });
  await new Promise((ok, fail) => { model.once("error", fail); model.listen(modelSocket, ok); });
  app = await _electron.launch({ args: [join(desktopDir, "dist-electron/main.cjs"), `--user-data-dir=${root}/profile`, "--lang=en-US"],
    env, timeout: 20000 });
  const page = await app.firstWindow();
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  const session = await page.evaluate(cwd => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1",
    environment: { environment: { kind: "local", id: "local:default" },
      workspace: { cwd, alias: "/workspace", roots: [{ path: cwd, mode: "read_write" }] },
      profile: "workspace", overrides: { deny_read: ["**/.env"] } },
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), workspace);
  assert.ok(session?.actor_id);
  const actorId = session.actor_id;
  kernel = await connectClient(join(data, "kernel.sock"));
  const { actor } = await kernel.actors.get(actorId);
  assert.ok(actor.metadata?.duya_memory_session, "Protected Memory binding should still be present");
  assert.equal(actor.environment.profile, "workspace");
  assert.ok(actor.environment.overrides.deny_read.includes(data), "Private Duya data must remain denied");
  const { grants } = await kernel.resources.grants(actorId);
  assert.ok(grants.some(g => g.resource_pattern === "/process" && g.actions.includes("run")));
  assert.ok(!grants.some(g => g.resource_pattern === "/ext/mcp/*"));
  // Replace only the temporary Kernel's empty model provider with this fixture.
  await kernel.resources.unregisterProvider("/models/");
  await kernel.resources.registerProvider({ prefix: "/models/", endpoint: { type: "unix_socket", path: modelSocket },
    descriptors: [{ resource: "/models/default", action: "complete", description: "Local model fixture",
      args_schema: { type: "object" }, result_schema: null, fast_path: false, side_effect: false }] });
  await kernel.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "shell-smoke",
    payload: { kind: "user_msg", content: [{ type: "text", text: "Run pwd in the workspace." }] } });
  let shell;
  await expect.poll(async () => {
    if (modelFailure) throw modelFailure;
    shell = (await kernel.actors.entries({ actor_id: actorId, after_seq: 0, limit: 100 })).entries
      .find(row => row.kind === "conversation.tool_result" && row.data.toolName === "bash")?.data;
    return Boolean(shell);
  }, { timeout: 15000 }).toBe(true);
  assert.equal(shell.ok, true, JSON.stringify(shell));
  assert.ok(sawBash);
  console.log("PASS protected Desktop session exposes and runs Bash without removing Memory isolation");
} finally {
  kernel?.close();
  await app?.close();
  if (model.listening) await new Promise(ok => model.close(ok));
  await rm(root, { recursive: true, force: true });
}
