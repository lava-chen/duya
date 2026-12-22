// Use an installed public Marketplace manifest, a disposable profile and simulated upstream responses.
// Electron IPC, the OAuth callback, local storage, protected Coding session and Kernel are real.
import { _electron, expect } from "@playwright/test";
import { connectClient } from "@duya-ai/client-sdk";
import { createLocalWorkspaceBinding } from "@duya/client";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "duya-connector-desktop-"));
const data = join(root, "data"), project = join(root, "project");
const plugin = "market-duya-official.github";
const input = process.argv[2] ?? join(homedir(), ".duya/plugins", plugin);
const dest = join(data, "plugins", plugin);
let app, client;
try {
  const online = process.env.DUYA_SMOKE_MARKETPLACE === "1";
  await mkdir(online ? data : dest, { recursive: true, mode: 0o700 });
  await mkdir(project);
  if (!online) for (const file of ["duya-plugin.json", ".duya-marketplace.json"]) await copyFile(join(input, file), join(dest, file));
  await writeFile(join(data, "plugins.json"), JSON.stringify({ settings: { "builtin:duya-coding": {
    revision: 1, value: { memory: { providerId: "builtin:duya-dreaming", enabled: true, readPersonal: true } },
  } } }), { mode: 0o600 });
  const env = { ...process.env, DUYA_DATA_ROOT: data, DUYA_DEV_LOCAL_HARNESSES: "1",
    DUYA_KERNEL_BIN: process.env.DUYA_KERNEL_BIN ?? resolve(appDir, "../../kernel/target/debug/duya-kerneld") };
  for (const key of ["DUYA_KERNEL_WS_URL", "DUYA_KERNEL_WS_TOKEN", "DUYA_KERNEL_SOCKET", "DUYA_WORKBENCH_DEV"]) delete env[key];
  // Playwright forces --password-store=basic. Restore the system keyring before app.ready.
  const launcher = join(root, "test-entry.cjs");
  await writeFile(launcher, 'const {app}=require("electron"); app.commandLine.removeSwitch("password-store"); app.commandLine.appendSwitch("password-store","gnome-libsecret"); require(' +
    JSON.stringify(join(appDir, "dist-electron/main.cjs")) + ');');
  app = await _electron.launch({ args: [launcher, "--headless", "--ozone-platform=headless",
    "--lang=en-US", "--user-data-dir=" + join(root, "profile")], env, timeout: 20_000 });
  const page = await app.firstWindow();
  await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding", { timeout: 15_000 });
  if (online) await page.evaluate(async () => {
    await window.duyaHost.marketplace.list();
    await window.duyaHost.marketplace.install("duya-official.github", "0.3.0");
    await window.duyaHost.marketplace.install("duya-official.clickup", "0.2.0");
    await window.duyaHost.marketplace.install("duya-official.notion", "0.1.0");
  });
  await app.evaluate(({ shell, BrowserWindow }, liveDiscovery) => {
    globalThis.redirects = [];
    let checks = 0;
    let signIns = 0;
    globalThis.focusCount = 0;
    const window = BrowserWindow.getAllWindows()[0];
    const focus = window.focus.bind(window);
    window.focus = () => { globalThis.focusCount++; focus(); };
    const direct = globalThis.fetch;
    const service = "https://api.githubcopilot.com/mcp/";
    const issuer = "https://github.com/login/oauth";
    shell.openExternal = async target => {
      const url = new URL(target);
      if (url.origin !== "https://github.com" || url.searchParams.get("code_challenge_method") !== "S256") throw Error("Expected GitHub PKCE");
      const redirect = new URL(url.searchParams.get("redirect_uri"));
      if (redirect.origin !== "http://127.0.0.1:43131") throw Error("Expected loopback");
      if (++signIns === 3) redirect.searchParams.set("error", "access_denied");
      else redirect.searchParams.set("code", "fixture-code");
      redirect.searchParams.set("state", url.searchParams.get("state"));
      const result = await direct(redirect, { redirect: "manual" });
      globalThis.redirects.push([result.status, result.headers.get("location"), result.headers.get("referrer-policy")]);
    };
    globalThis.fetch = async (input, init) => {
      const url = input.toString();
      if (url === "https://api.github.com/user/installations?per_page=100") {
        if (new Headers(init.headers).get("authorization") !== "Bearer synthetic-test-token" || init.redirect !== "error")
          throw Error("Expected a scoped GitHub API check");
        return Response.json({ installations: ++checks === 1 ? [] : [{ id: 1, app_id: 6126908 }] });
      }
      if (liveDiscovery && init.method === "GET" && !new Headers(init.headers).has("authorization") &&
          [service, "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/",
            "https://github.com/.well-known/oauth-authorization-server/login/oauth"].includes(url)) return direct(input, init);
      if (url === service && init.method === "GET") return new Response(null, { status: 401, headers: {
        "www-authenticate": 'Bearer resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp"',
      } });
      if (url === "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp")
        return Response.json({ resource: service, authorization_servers: [issuer], scopes_supported: ["offline_access"] });
      if (url === "https://github.com/.well-known/oauth-authorization-server/login/oauth")
        return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/access_token" });
      if (url === "https://www.duya.dev/api/connectors/github/token" && JSON.parse(init.body).code === "fixture-code")
        return Response.json({ access_token: "synthetic-test-token", expires_in: 3600, token_type: "Bearer" });
      if (url !== service || new Headers(init.headers).get("authorization") !== "Bearer synthetic-test-token" ||
          new Headers(init.headers).get("X-MCP-Readonly") !== "true") throw Error("Unexpected fixture request");
      const { id, method, params } = JSON.parse(init.body);
      const result = method === "server/discover" ? {
        resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "github-fixture", version: "1" } },
      } : method === "tools/list" ? { resultType: "complete", tools: [
        { name: "get_me", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ] } : method === "tools/call" && params.name === "get_me"
        ? { content: [{ type: "text", text: "fixture-user" }] } : undefined;
      return result ? Response.json({ jsonrpc: "2.0", id, result }) : new Response(null, { status: 204 });
    };
  }, online);
  const createSession = () => page.evaluate(environment => window.duyaHost.protectedSession({
    harnessSpec: { type: "template", name: "duya-coding" }, protocol: "duya.coding/v1", environment,
    idempotencyKey: "new-chat:" + crypto.randomUUID(),
  }), createLocalWorkspaceBinding(project));
  const earlier = await createSession();
  const list = () => page.evaluate(() => window.duyaHost.remoteMcp.list());
  const presets = (await list()).presets.map(row => row.id);
  assert.ok(presets.includes("github"));
  if (online) assert.deepEqual(presets.sort(), ["clickup", "github", "notion"]);
  await page.evaluate(() => window.duyaHost.remoteMcp.connect({ preset: "github", label: "Smoke" }));
  const redirects = () => app.evaluate(() => globalThis.redirects);
  await expect.poll(redirects).toEqual([[303, "https://github.com/apps/duya-github-connector/installations/new", "no-referrer"]]);
  assert.equal(await app.evaluate(() => globalThis.focusCount), 0);
  await expect.poll(() => app.evaluate(() => globalThis.focusCount)).toBe(1);
  const [account] = (await list()).accounts;
  await page.evaluate(id => window.duyaHost.remoteMcp.reconnect(id), account.id);
  await expect.poll(async () => (await redirects())[1]).toEqual([303, "https://www.duya.dev/connectors/github/return#connected", "no-referrer"]);
  await assert.rejects(page.evaluate(() => window.duyaHost.remoteMcp.connect({ preset: "github", label: "Cancelled" })));
  await expect.poll(async () => (await redirects())[2]).toEqual([303, "https://www.duya.dev/connectors/github/return#failed", "no-referrer"]);
  assert.equal((await list()).accounts.length, 1);
  assert.equal(account?.state, "connected");
  assert.deepEqual(account.tools.map(t => t.name), ["get_me"]);
  const nav = page.getByRole("complementary", { name: "Workbench navigation" });
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await nav.getByRole("button", { name: "Plug-ins", exact: true }).click();
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  await expect(page.getByRole("button", { name: "Manage GitHub connector" })).toBeVisible();
  if (online) for (const name of ["ClickUp", "Notion"]) {
    await expect(page.getByRole("button", { name: "Manage " + name + " connector" })).toBeVisible();
  }
  await page.getByRole("button", { name: "Tools for GitHub · Smoke" }).click();
  await expect(page.getByRole("dialog").getByText("get_me", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  const session = await createSession();
  client = await connectClient(join(data, "kernel.sock"));
  const prefix = "/ext/mcp/" + account.id + "/";
  const [descriptor] = (await client.resources.list(prefix)).resources;
  assert.ok(descriptor.resource.startsWith(prefix + "tools/get_me/"));
  const { grants } = await client.resources.grants(session.actor_id);
  assert.deepEqual(grants.filter(g => g.resource_pattern.startsWith("/ext/mcp/")).map(g => g.resource_pattern), [descriptor.resource]);
  const previousApps = async () => (await client.resources.grants(earlier.actor_id)).grants
    .filter(grant => grant.resource_pattern.startsWith("/ext/mcp/"));
  assert.deepEqual(await previousApps(), []);
  const attach = actorId => page.evaluate(([actorId, server]) =>
    window.duyaHost.pluginService("builtin:duya-coding", "attach-app", { actorId, server }), [actorId, account.id]);
  await assert.rejects(attach("act_not_owned_by_this_host"));
  await attach(earlier.actor_id);
  await attach(earlier.actor_id);
  assert.deepEqual((await previousApps()).map(grant => grant.resource_pattern), [descriptor.resource]);
  await page.evaluate(id => window.duyaHost.remoteMcp.disconnect(id), account.id);
  assert.equal((await list()).accounts.length, 0);
  assert.equal((await client.resources.list(prefix)).resources.length, 0);
  process.stdout.write("PASS Desktop OAuth fixture, Kernel binding, protected Coding grant and disconnect.\n");
} finally {
  client?.close();
  try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
