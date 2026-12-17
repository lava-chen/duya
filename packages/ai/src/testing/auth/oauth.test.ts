import { describe, expect, it } from "vitest";
import { InMemoryCatalogCacheStore } from "../../catalog/cache.js";
import { discoverGitHubCopilotModels } from "../../catalog/discovery.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import { anthropicOAuth } from "../../auth/anthropic.js";
import { githubCopilotOAuth } from "../../auth/github-copilot.js";
import { kimiCodingOAuth } from "../../auth/kimi-coding.js";
import { metaOAuth } from "../../auth/meta.js";
import { openAIChatGPTOAuth } from "../../auth/openai-chatgpt.js";
import type { AccountStore, AuthAccount, OAuthDeviceCodeInfo } from "../../auth/types.js";
import { xaiOAuth } from "../../auth/xai.js";

function memoryAccountStore(): AccountStore {
  const map = new Map<string, AuthAccount>();
  return {
    async read(id) {
      return map.get(id);
    },
    async list() {
      return [...map.values()].map((a) => ({ ...a.meta }));
    },
    async modify(id, fn) {
      const next = await fn(map.get(id));
      if (next) map.set(id, next);
      else map.delete(id);
      return next;
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

describe("Third-party OAuth strategies", () => {
  it("logs in via Anthropic Claude Pro/Max PKCE OAuth, refreshes, and sends Bearer + beta headers", async () => {
    const accounts = memoryAccountStore();
    const oauth = anthropicOAuth(async (url, init) => {
      expect(String(url)).toBe("https://platform.claude.com/v1/oauth/token");
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      if (body.grant_type === "authorization_code") {
        expect(body.code).toBe("ant-code");
        return Response.json({
          access_token: "ant-oauth-access",
          refresh_token: "ant-oauth-refresh",
          expires_in: 3600,
        });
      }
      expect(body.grant_type).toBe("refresh_token");
      return Response.json({
        access_token: "ant-oauth-access-2",
        refresh_token: "ant-oauth-refresh-2",
        expires_in: 3600,
      });
    });

    const runtime = new ModelRuntime(accounts, [
      {
        id: "anthropic",
        family: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        oauth,
        buildHeaders: (token, authType) =>
          authType === "oauth"
            ? { "x-api-key": null, authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }
            : {},
      },
    ]);

    const meta = await runtime.login(
      "ant-pro",
      "anthropic",
      "Claude Max",
      {
        async authorize(authUrl, callbackUrl) {
          const parsed = new URL(authUrl);
          expect(parsed.origin).toBe("https://claude.ai");
          const cb = new URL(callbackUrl);
          cb.searchParams.set("code", "ant-code");
          cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
          return cb.href;
        },
      },
      "http://127.0.0.1:53692/callback",
    );
    expect(meta.authType).toBe("oauth");

    await runtime.complete(
      { id: "c", providerId: "anthropic", modelId: "claude-sonnet-4-5-20250929", accountId: "ant-pro" },
      { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      {
        fetchImpl: async (_url, init) => {
          const h = new Headers(init?.headers);
          expect(h.has("x-api-key")).toBe(false);
          expect(h.get("authorization")).toBe("Bearer ant-oauth-access");
          expect(h.get("anthropic-beta")).toBe("oauth-2025-04-20");
          return Response.json({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        },
      },
    );

    const refreshed = await oauth.refresh!({
      type: "oauth",
      accessToken: "ant-oauth-access",
      refreshToken: "ant-oauth-refresh",
      expiresAt: 1,
    });
    expect(refreshed).toMatchObject({ type: "oauth", accessToken: "ant-oauth-access-2" });
  });

  it("logs in via GitHub Copilot device code, discovers Copilot models, and refreshes token", async () => {
    const devices: OAuthDeviceCodeInfo[] = [];
    let pollStep = 0;
    const copilotOAuth = githubCopilotOAuth(async (url) => {
      const target = String(url);
      if (target.endsWith("/login/device/code")) {
        return Response.json({
          device_code: "dev_123",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          interval: 0.001,
          expires_in: 60,
        });
      }
      if (target.endsWith("/login/oauth/access_token")) {
        pollStep++;
        if (pollStep === 1) return Response.json({ error: "authorization_pending" });
        return Response.json({ access_token: "ghu_oauth_token" });
      }
      if (target.endsWith("/copilot_internal/v2/token")) {
        return Response.json({
          token: "tid=1;proxy-ep=proxy.enterprise.githubcopilot.com",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const accounts = memoryAccountStore();
    const runtime = new ModelRuntime(
      accounts,
      [
        {
          id: "github-copilot",
          family: "openai-chat",
          baseUrl: "https://api.individual.githubcopilot.com",
          oauth: copilotOAuth,
          discoverModels: discoverGitHubCopilotModels,
        },
      ],
      { catalogStore: new InMemoryCatalogCacheStore() },
    );

    await runtime.login("gh", "github-copilot", "GitHub Copilot", {
      async authorize() {
        throw new Error("should use onDeviceCode");
      },
      onDeviceCode(info) {
        devices.push(info);
      },
    });
    expect(devices[0]).toMatchObject({ providerId: "github-copilot", userCode: "ABCD-1234" });

    await runtime.refreshModels({
      providerIds: ["github-copilot"],
      accountId: "gh",
      force: true,
      fetchImpl: async (url) => {
        expect(String(url)).toBe("https://api.enterprise.githubcopilot.com/models");
        return Response.json({
          data: [
            { id: "gpt-6-sol", name: "GPT-6 Sol", policy: { state: "enabled" }, capabilities: { supports: { tool_calls: true } } },
            { id: "disabled-m", policy: { state: "disabled" } },
          ],
        });
      },
    });
    const list = await runtime.listModels({ providerId: "github-copilot", accountId: "gh" });
    expect(list.map((m) => m.modelId)).toEqual(["gpt-6-sol"]);
  });

  it("supports Kimi Coding, Meta, xAI device-code flows and OpenAI ChatGPT direct OAuth", async () => {
    const kimi = kimiCodingOAuth(async (url) => {
      const target = String(url);
      if (target.endsWith("/device_authorization")) {
        return Response.json({
          device_code: "kc_1",
          user_code: "KIMI-1",
          verification_uri: "https://auth.kimi.com/verify",
          verification_uri_complete: "https://auth.kimi.com/verify?c=1",
          interval: 0.001,
          expires_in: 60,
        });
      }
      return Response.json({ access_token: "kc_access", refresh_token: "kc_refresh", expires_in: 3600 });
    });
    const kcCred = await kimi.login(
      { async authorize() { return ""; }, onDeviceCode() {} },
      "http://127.0.0.1/cb",
    );
    expect(kcCred).toMatchObject({ type: "oauth", accessToken: "kc_access" });

    const meta = metaOAuth(async (url) => {
      const target = String(url);
      if (target.endsWith("/device/authorization/")) {
        return Response.json({
          device_code: "m_1",
          user_code: "META-1",
          verification_uri: "https://auth.meta.com/device",
          interval: 0.001,
          expires_in: 60,
        });
      }
      if (target.endsWith("/device/token/")) {
        return Response.json({ access_token: "meta_identity_jwt" });
      }
      return Response.json({ api_key: "meta_minted_api_key" });
    });
    const metaCred = await meta.login(
      { async authorize() { return ""; }, onDeviceCode() {} },
      "http://127.0.0.1/cb",
    );
    expect(metaCred).toMatchObject({ type: "oauth", accessToken: "meta_minted_api_key", refreshToken: "meta_identity_jwt" });

    const xai = xaiOAuth(async (url) => {
      const target = String(url);
      if (target.endsWith("/device/code")) {
        return Response.json({
          device_code: "x_1",
          user_code: "XAI-1",
          verification_uri: "https://auth.x.ai/device",
          interval: 0.001,
          expires_in: 60,
        });
      }
      return Response.json({ access_token: "xai_access", refresh_token: "xai_refresh", expires_in: 3600 });
    });
    const xaiCred = await xai.login(
      { async authorize() { return ""; }, onDeviceCode() {} },
      "http://127.0.0.1/cb",
    );
    expect(xaiCred).toMatchObject({ type: "oauth", accessToken: "xai_access" });

    const chatgpt = openAIChatGPTOAuth(async () =>
      Response.json({
        access_token: "chatgpt_direct_token",
        refresh_token: "chatgpt_refresh",
        scope: "openid profile chatgpt.tokens.use.direct",
        expires_in: 3600,
      }),
    );
    const chatgptCred = await chatgpt.login(
      {
        async authorize(url, cb) {
          const parsed = new URL(url);
          const out = new URL(cb);
          out.searchParams.set("code", "cg_code");
          out.searchParams.set("state", parsed.searchParams.get("state") ?? "");
          out.searchParams.set("client_id", "issued_client_1");
          return out.href;
        },
      },
      "http://127.0.0.1:1455/auth/callback",
    );
    expect(chatgptCred).toMatchObject({ type: "oauth", accessToken: "chatgpt_direct_token" });
  });
});
