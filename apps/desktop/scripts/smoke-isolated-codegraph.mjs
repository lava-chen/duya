// Real Desktop/Kernel test. Requires Linux, bwrap, and the installed Codegraph npm bundle.
import { _electron, expect } from "@playwright/test";
import { connectClient } from "@duya-ai/client-sdk";
import { createLocalWorkspaceBinding } from "@duya/client";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-codegraph-desktop-"));
const data = join(root, "data"), project = process.env.DUYA_CODEGRAPH_REPO ? resolve(appDir, "../..") : join(root, "project"), unrelated = join(root, "unrelated");
let app, client;
try {
  await Promise.all([data, ...(process.env.DUYA_CODEGRAPH_REPO ? [] : [project]), unrelated].map(path => mkdir(path, { mode: 0o700 })));
  if (!process.env.DUYA_CODEGRAPH_REPO) await writeFile(join(project, "demo.py"), "def workspace_marker_cg():\n    return 17\n");
  await writeFile(join(data, "plugins.json"), JSON.stringify({ settings: { "builtin:duya-coding": {
    revision: 1, value: { memory: { providerId: "builtin:duya-dreaming", enabled: true, readPersonal: true } },
  } } }), { mode: 0o600 });
  await writeFile(join(data, "mcp.json"), JSON.stringify([{ id: "codegraph", enabled: true,
    transport: { type: "stdio", command: "codegraph", args: ["serve", "--mcp"] },
  }]), { mode: 0o600 });
  const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
    DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
  for (const key of ["DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET"]) delete env[key];
  app = await _electron.launch({ args: [join(appDir, "dist-electron/main.cjs"), "--headless", "--ozone-platform=headless",
    `--user-data-dir=${join(root, "profile")}`], env, timeout: 20_000 });
  const page = await app.firstWindow();
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding", { timeout: 15_000 });
  const plugin = "builtin:duya-coding";
  const openSession = () => page.evaluate(environment => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1", environment,
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), createLocalWorkspaceBinding(project));
  assert.equal(await page.evaluate(([id, cwd]) => window.duyaHost.pluginService(id, "workspace-trust-status", cwd), [plugin, project]), "ask");
  const restricted = await openSession();
  assert.ok(restricted, "Declining project tools must not block Dreaming");
  client = await connectClient(join(data, "kernel.sock"));
  assert.ok((await client.resources.grants(restricted.actor_id)).grants.every(g => !g.resource_pattern.startsWith("/ext/mcp/")));
  assert.equal(await page.evaluate(([id, cwd]) => window.duyaHost.pluginService(id, "workspace-trust-decide", { path: cwd, trust: true }), [plugin, project]), "trusted");
  assert.equal(await page.evaluate(([id, cwd]) => window.duyaHost.pluginService(id, "workspace-trust-status", cwd), [plugin, project]), "trusted");
  assert.equal(await page.evaluate(([id, cwd]) => window.duyaHost.pluginService(id, "workspace-trust-status", cwd), [plugin, unrelated]), "ask");
  const created = await openSession();
  assert.ok(created, "No authorized Dreaming session was created");
  const { actor } = await client.actors.get(created.actor_id);
  assert.ok(actor.metadata?.duya_memory_session?.bindings?.some(row => row.scopeKind === "user"));
  const { resources } = await client.resources.list("/ext/mcp/");
  const descriptor = resources.find(row => /^\/ext\/mcp\/codegraph-[a-f0-9]{40}\/tools\/codegraph_explore\/[a-f0-9]{64}$/.test(row.resource));
  assert.ok(descriptor, "The isolated Codegraph query is not registered");
  assert.equal(await page.evaluate(id => window.duyaHost.pluginService(id, "workspace-tool-health", "status"), plugin), "ready");
  const { grants } = await client.resources.grants(created.actor_id);
  assert.ok(grants.some(g => g.resource_pattern === descriptor.resource && g.actions.includes("call")),
    "Protected Coding actor is missing the precise Codegraph grant");
  assert.ok(!grants.some(g => g.resource_pattern === "/ext/mcp/*"), "Unexpected blanket MCP grant");

  const harness = join(root, "mcp-reader.mjs");
  await writeFile(harness, `
    import { connectHarness } from ${JSON.stringify(new URL("../../../sdk/typescript/packages/harness-sdk/index.mjs", import.meta.url).href)};
    const k = await connectHarness(), boot = await k.bootstrap(), msg = await k.receive({timeoutMs:5000});
    let data;
    try { data = (await k.invoke(msg.payload.resource, "call", {query:${JSON.stringify(process.env.DUYA_CODEGRAPH_REPO ? "scopedCodegraphRoot" : "workspace_marker_cg")}}, {idempotencyKey:"query"})).output; }
    catch (error) { data = { error: error.message }; }
    const entry_id = "smoke-" + k.actorId;
    await k.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq ?? 0,controlState:{},ackedSeqs:[msg.seq],
      appendEntries:[{entry_id,parent_id:null,kind:"fixture.result",data}],headEntryId:entry_id,terminal:true});
    await k.close();
  `);
  await client.harnesses.register("codegraph-reader-fixture", { type: "command", program: process.execPath, args: [harness], cwd: null, env: {} });
  const invoke = async (cwd, queryId) => {
    const { actor_id } = await client.actors.spawn({ harness_spec: { type: "template", name: "codegraph-reader-fixture" },
      environment: createLocalWorkspaceBinding(cwd), idempotency_key: queryId,
      grants: [{ resource_pattern: descriptor.resource, actions: ["call"], policy: "allow", constraints: {}, expires_at_ms: null }] });
    await client.channels.send({ actor_id, payload: { resource: descriptor.resource }, idempotency_key: "query", priority: "normal" });
    let entry;
    await expect.poll(async () => !!(entry = (await client.actors.entries({ actor_id })).entries.find(row => row.kind === "fixture.result")), { timeout: 10_000 }).toBe(true);
    return JSON.stringify(entry.data);
  };
  assert.match(await invoke(project, "allowed-cg"), process.env.DUYA_CODEGRAPH_REPO ? /function scopedCodegraphRoot/ : /def workspace_marker_cg/);
  assert.match(await invoke(unrelated, "other-cg"), /only to its authorized workspace/);
  assert.deepEqual(JSON.parse(await readFile(join(data, "mcp.json"), "utf8"))[0].transport,
    { type: "stdio", command: "codegraph", args: ["serve", "--mcp"] });
  assert.equal(await page.evaluate(([id, cwd]) => window.duyaHost.pluginService(id, "workspace-trust-decide",
    { path: cwd, trust: false }), [plugin, project]), "restricted");
  assert.equal((await client.resources.list("/ext/mcp/")).resources.some(row => row.resource === descriptor.resource), false);
  assert.ok(await openSession(), "Revoking project tools must not disable normal memory sessions");
  console.log("PASS same Desktop before and after folder trust, with unchanged MCP config and no restart; Dreaming stays available and real Kernel queries remain scoped.");
} finally {
  client?.close();
  try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
