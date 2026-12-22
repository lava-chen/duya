import { expect, test, vi } from "vitest";
import { githubAccess, inspectGithubLoopbackCallback } from "./github-connector";
import { connectorBrokerFetch } from "./connector-registry";
const officialClientId = "fixture-public-app-id";

const endpoint = "https://github.com/login/oauth/access_token";
const broker = { id: "github", clientId: officialClientId, tokenEndpoint: endpoint };
const request = (body: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(body).toString() });

test("forwards only the official app's code and PKCE proof to the fixed broker", async () => {
  const direct = vi.fn<typeof fetch>();
  const exchange = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  await connectorBrokerFetch(broker, direct, exchange)(endpoint, request({ client_id: officialClientId, grant_type: "authorization_code",
    code: "test-code", code_verifier: "test-proof", resource: "https://example.org", redirect_uri: "http://127.0.0.1:43131/mcp/oauth-callback" }));
  expect(direct).not.toHaveBeenCalled();
  const [url, options] = exchange.mock.calls[0]!;
  expect(url).toBe("https://www.duya.dev/api/connectors/github/token");
  expect(options?.redirect).toBe("error");
  expect(JSON.parse(options?.body as string)).toEqual({ grant_type: "authorization_code", code: "test-code", code_verifier: "test-proof" });
});

test("exchanges only the official client's refresh against the fixed endpoint", async () => {
  const direct = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const exchange = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const fetcher = connectorBrokerFetch(broker, direct, exchange);
  const refresh = (client_id: string) => request({ client_id, grant_type: "refresh_token", refresh_token: "synthetic" });
  await fetcher(endpoint, refresh(officialClientId));
  await expect(fetcher(endpoint, refresh("old-client"))).rejects.toThrow("Sign in again");
  await expect(fetcher("https://github.com/other", refresh(officialClientId))).rejects.toThrow("Unapproved");
  expect(direct).not.toHaveBeenCalled();
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(JSON.parse(exchange.mock.calls[0]![1]?.body as string)).toEqual({ grant_type: "refresh_token", refresh_token: "synthetic" });
});

test("only the exact loopback callback can consume a unique matching state", () => {
  const target = new URL("http://127.0.0.1:43131/mcp/oauth-callback");
  const valid = { method: "GET", host: target.host, target: target.pathname + "?state=valid&code=test-code" };
  expect(inspectGithubLoopbackCallback(valid, target, "valid")).toEqual({ code: "test-code" });
  expect(inspectGithubLoopbackCallback({ ...valid, method: "POST" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, host: "elsewhere.example" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&state=valid" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&iss=https://elsewhere.example" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&code=other" }, target, "valid")).toEqual({});
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&error=access_denied" }, target, "valid")).toEqual({});
});

test("loads three installed auth profiles from the official catalog without a host provider enum", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMarketplaceService, OFFICIAL_MARKETPLACE_URL } = await import("@duya/plugin/node");
  const { loadDesktopConnectorPresets } = await import("./connector-registry");
  const dataDir = await mkdtemp(join(tmpdir(), "duya-registry-"));
  try {
    const profiles = [
      { id: "github", url: "https://api.githubcopilot.com/mcp/",
        auth: { registration: "broker", clientId: officialClientId, tokenEndpoint: endpoint }, oauthOrigins: ["https://github.com"],
        readOnly: { headers: { "X-MCP-Readonly": "true" }, writePolicyVersion: 3 } },
      { id: "clickup", url: "https://mcp.clickup.com/mcp", auth: { registration: "cimd" }, readTools: ["clickup_get_user"] },
      { id: "notion", url: "https://mcp.notion.com/mcp", auth: { registration: "auto" } },
    ];
    const bodies = new Map<string, string>();
    const plugins = profiles.map(({ id, ...declaration }) => {
      const pluginId = "duya-official." + id;
      const manifest = { schemaVersion: 1, id: pluginId, name: id, version: "1.0.0",
        marketplace: { publisher: "duya-official", kind: "connector" },
        contributes: { connector: { transport: "streamable-http", ...declaration } } };
      const path = id + ".json";
      const body = JSON.stringify({ schemaVersion: 1, manifest, files: [] });
      bodies.set(path, body);
      return { id: pluginId, version: manifest.version, name: id, description: id, publisher: "duya-official", kind: "connector",
        availability: "installable", contributions: ["mcp"],
        artifact: { path, bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") } };
    });
    const catalog = new URL("marketplace-v4.json", OFFICIAL_MARKETPLACE_URL).href;
    const service = createMarketplaceService({ dataDir, catalogUrl: catalog, fetch: async input => String(input) === catalog
      ? Response.json({ schemaVersion: 3, id: "duya-official", name: "Official", plugins })
      : new Response(bodies.get(new URL(String(input)).pathname.split("/").at(-1)!)!) });
    for (const plugin of plugins) await service.install(plugin.id, plugin.version);
    const presets = await loadDesktopConnectorPresets(dataDir);
    expect(presets).toHaveLength(3);
    const profile = (id: string) => presets.find(entry => entry.id === id);
    expect(profile("github")).toMatchObject({ clientId: officialClientId, write: { version: 3, readOnlyTransport: true } });
    expect(profile("github")?.oauthFetch).toBeTypeOf("function");
    expect(profile("clickup")).toMatchObject({ tools: ["clickup_get_user"], dynamicRegistration: false });
    expect(profile("clickup")?.write).toBeUndefined();
    expect(profile("clickup")?.clientMetadataDocument?.url).toBe("https://www.duya.dev/oauth/desktop-client.json");
    expect(profile("notion")).toMatchObject({ dynamicRegistration: true, write: { readOnlyTransport: false } });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("GitHub routes first sign-in to installation and keeps consent separate from repository access", async () => {
  const signal = new AbortController().signal;
  const check = (installations: unknown[]) => githubAccess(async (url) => {
    expect(url).toBe("https://api.github.com/user/installations?per_page=100");
    return { installations };
  }, signal);
  expect(await check([])).toBe("choose");
  expect(await check([{ id: 1, app_id: 42 }, { id: 2, app_id: 6126908, suspended_at: "pending" }])).toBe("choose");
  expect(await check([{ id: 3, app_id: 6126908, suspended_at: null }])).toBe("installed");
  expect(await githubAccess(async () => ({}), signal)).toBe("unknown");
  expect(await githubAccess(async () => { throw Error("offline"); }, signal)).toBe("unknown");
});
