import { describe, expect, it } from "vitest";
import { McpError } from "../schema/errors.js";
import { StreamableHttpTransport } from "../transports/streamable-http.js";
import {
  InMemoryMcpTokenStore,
  McpOAuthCoordinator,
  parseWwwAuthenticateResourceMetadata,
  validateOAuthEndpointUrl,
  validateProtectedResourceMatch,
} from "./oauth.js";
import type { McpOAuthClientConfig } from "./types.js";

describe("@duya/mcp/auth OAuth 2.1 & SSRF protection", () => {
  it("blocks SSRF private/metadata IPs, plain HTTP, and RFC 8707 resource phishing", () => {
    expect(() => validateOAuthEndpointUrl("http://169.254.169.254/latest/meta-data", "srv")).toThrow(
      McpError,
    );
    expect(() => validateOAuthEndpointUrl("https://169.254.169.254/meta", "srv")).toThrow(McpError);
    expect(() => validateOAuthEndpointUrl("https://10.0.0.1/oauth", "srv")).toThrow(McpError);
    expect(() => validateOAuthEndpointUrl("https://192.168.1.10/oauth", "srv")).toThrow(McpError);
    expect(() => validateOAuthEndpointUrl("http://auth.example.com/token", "srv")).toThrow(McpError);
    expect(() => validateOAuthEndpointUrl("http://127.0.0.1:8080/oauth", "srv", false)).toThrow(
      McpError,
    );
    expect(validateOAuthEndpointUrl("http://127.0.0.1:8080/oauth", "srv", true).hostname).toBe(
      "127.0.0.1",
    );
    expect(validateOAuthEndpointUrl("https://auth.example.com/token", "srv").hostname).toBe(
      "auth.example.com",
    );

    // RFC 8707 resource mismatch (token phishing).
    expect(() =>
      validateProtectedResourceMatch(
        "https://evil.example.com/mcp",
        "https://mcp.example.com/v1",
        "srv",
      ),
    ).toThrow(McpError);
    expect(() =>
      validateProtectedResourceMatch(
        "https://mcp.example.com",
        "https://mcp.example.com/v1",
        "srv",
      ),
    ).not.toThrow();

    expect(
      parseWwwAuthenticateResourceMetadata(
        'Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe("https://mcp.example.com/.well-known/oauth-protected-resource");
  });

  it("performs PKCE S256 login with DCR, single-flight concurrent refresh, and bounded 401 retry", async () => {
    let nowMs = 1_000_000;
    let refreshHits = 0;
    let currentValidToken = "tok_initial";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        return new Response(
          JSON.stringify({
            resource: "https://mcp.example.com/api",
            authorization_servers: ["https://auth.example.com"],
            scopes_supported: ["mcp:tools"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            token_endpoint: "https://auth.example.com/token",
            registration_endpoint: "https://auth.example.com/register",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://auth.example.com/register") {
        return new Response(JSON.stringify({ client_id: "dcr-client-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://auth.example.com/token") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        if (body.get("grant_type") === "authorization_code") {
          expect(body.get("code_verifier")).toBeTruthy();
          expect(body.get("resource")).toBe("https://mcp.example.com/api");
          return new Response(
            JSON.stringify({
              access_token: currentValidToken,
              refresh_token: "rt_1",
              expires_in: 600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.get("grant_type") === "refresh_token") {
          refreshHits++;
          await new Promise((r) => setTimeout(r, 15));
          currentValidToken = `tok_refreshed_${refreshHits}`;
          return new Response(
            JSON.stringify({
              access_token: currentValidToken,
              refresh_token: `rt_${refreshHits + 1}`,
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (url === "https://mcp.example.com/api") {
        const auth = (init?.headers as Record<string, string>)?.authorization;
        if (auth !== `Bearer ${currentValidToken}`) {
          return new Response(null, { status: 401 });
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const store = new InMemoryMcpTokenStore();
    const coordinator = new McpOAuthCoordinator({
      store,
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });
    const cfg: McpOAuthClientConfig = {
      serverId: "remote-mcp",
      serverUrl: "https://mcp.example.com/api",
    };

    // 1. Login via PKCE + DCR.
    const loggedIn = await coordinator.login(cfg, {
      redirectUri: "http://127.0.0.1:43210/callback",
      async authorize(req) {
        const u = new URL(req.authorizationUrl);
        expect(u.searchParams.get("code_challenge_method")).toBe("S256");
        expect(u.searchParams.get("resource")).toBe("https://mcp.example.com/api");
        return { code: "auth_code_1", state: req.state };
      },
    });
    expect(loggedIn.accessToken).toBe("tok_initial");

    // 2. Advance clock into the 5-min refresh window -> 10 concurrent callers coalesce into 1 refresh!
    nowMs += 400_000;
    const tokens = await Promise.all(
      Array.from({ length: 10 }, () => coordinator.resolveAccessToken(cfg)),
    );
    expect(refreshHits).toBe(1);
    expect(new Set(tokens)).toEqual(new Set(["tok_refreshed_1"]));

    // 3. Server rotates/rejects tok_refreshed_1 -> StreamableHttpTransport refreshes once and retries!
    currentValidToken = "tok_expected_after_401";
    const received: unknown[] = [];
    const transport = new StreamableHttpTransport({
      serverId: "remote-mcp",
      config: { type: "streamable-http", url: "https://mcp.example.com/api" },
      oauth: { coordinator, config: cfg },
      fetchImpl: fakeFetch,
    });
    await transport.start({
      onMessage: (m) => received.push(m),
      onError: () => {},
      onClose: () => {},
    });
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    expect(refreshHits).toBe(2);
    expect(received).toHaveLength(1);
  });
});

it.each([
  { advertised: true, explicit: undefined, result: "cimd", allowDcr: true },
  { advertised: true, explicit: "registered-client", result: "registered-client", allowDcr: true },
  { advertised: false, explicit: undefined, result: "dcr-client", allowDcr: true },
  { advertised: false, explicit: undefined, result: "blocked", allowDcr: false },
  { advertised: true, explicit: undefined, result: "blocked", mismatch: true },
])("selects the supported client identity ($result)", async ({ advertised, explicit, result, allowDcr, mismatch }) => {
  const redirectUri = "http://127.0.0.1:43131/mcp/oauth-callback";
  const idUrl = "https://www.duya.dev/oauth/desktop-client.json";
  const loginCalls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] });
    }
    if (url.endsWith("/.well-known/oauth-authorization-server")) {
      return Response.json({ issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token", registration_endpoint: "https://auth.example.com/register",
        client_id_metadata_document_supported: advertised });
    }
    loginCalls.push(url);
    if (url.endsWith("/register")) return Response.json({ client_id: "dcr-client" });
    if (url.endsWith("/token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      expect(form.get("client_id")).toBe(result === "cimd" ? idUrl : result);
      expect(form.get("client_secret")).toBeNull();
      return Response.json({ access_token: "fixture-access" });
    }
    throw Error("Unexpected endpoint");
  };
  const coordinator = new McpOAuthCoordinator({ store: new InMemoryMcpTokenStore(), fetchImpl: transport });
  const task = coordinator.login({
    serverId: "fixture", serverUrl: "https://mcp.example.com/mcp", clientId: explicit,
    clientMetadataDocument: { url: idUrl, redirectUris: [mismatch ? "http://127.0.0.1:1234/other" : redirectUri] },
    allowDynamicRegistration: allowDcr,
  }, { redirectUri, async authorize(req) {
    const url = new URL(req.authorizationUrl);
    expect(url.searchParams.get("client_id")).toBe(result === "cimd" ? idUrl : result);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    return { code: "fixture-code", state: req.state };
  } });
  if (result === "blocked") {
    await expect(task).rejects.toThrow();
    expect(loginCalls).toEqual([]);
  } else {
    expect((await task).clientId).toBe(result === "cimd" ? idUrl : result);
    expect(loginCalls.some(url => url.endsWith("/register"))).toBe(result === "dcr-client");
  }
});
