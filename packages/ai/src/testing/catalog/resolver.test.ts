import { describe, expect, it } from "vitest";
import type { AccountStore, AuthAccount } from "../../auth/types.js";
import { openAICodexOAuth } from "../../auth/openai-codex.js";
import { InMemoryCatalogCacheStore } from "../../catalog/cache.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import type { ModelProfile } from "../../core/schema.js";

function makeAccountStore(initial: AuthAccount[]): AccountStore {
  const map = new Map<string, AuthAccount>(initial.map((a) => [a.meta.accountId, a]));
  return {
    async read(id) {
      return map.get(id);
    },
    async modify(id, update) {
      const next = await update(map.get(id));
      if (next) map.set(id, next);
      else map.delete(id);
      return next;
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

describe("ModelCatalogResolver & ModelRuntime catalog integration", () => {
  it("merges builtin < provider_discovered < account_discovered < user_override and isolates accounts", async () => {
    const accounts = makeAccountStore([
      {
        meta: { accountId: "acc_1", providerId: "openrouter", authType: "api_key", label: "Work", status: "ready" },
        credential: { type: "api_key", key: "or-key-1" },
      },
      {
        meta: { accountId: "acc_2", providerId: "openrouter", authType: "api_key", label: "Personal", status: "ready" },
        credential: { type: "api_key", key: "or-key-2" },
      },
    ]);
    const cacheStore = new InMemoryCatalogCacheStore();
    let nowMs = 1_000;
    const runtime = new ModelRuntime(accounts, {
      catalogStore: cacheStore,
      now: () => nowMs,
    });

    // 1. Provider-global OpenRouter /models with ETag
    let globalCalls = 0;
    const globalRes = await runtime.refreshModels({
      providerIds: ["openrouter"],
      fetchImpl: async (url, init) => {
        globalCalls++;
        expect(String(url)).toBe("https://openrouter.ai/api/v1/models");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return Response.json(
          {
            data: [
              {
                id: "anthropic/claude-sonnet-4",
                name: "Claude Sonnet 4 (OR)",
                context_length: 200_000,
                top_provider: { context_length: 250_000, max_completion_tokens: 32_000 },
                architecture: { input_modalities: ["text", "image"] },
                supported_parameters: ["tools", "reasoning"],
                pricing: {
                  prompt: "0.0000035",
                  completion: "0.000016",
                  input_cache_read: "0.0000004",
                  input_cache_write: "0.000004",
                },
              },
              {
                id: "meta-llama/llama-4-maverick",
                context_length: 128_000,
                pricing: { prompt: "0.0000002", completion: "0.0000006" },
              },
            ],
          },
          { headers: { etag: '"or-v1"' } },
        );
      },
    });
    expect(globalRes.errors.size).toBe(0);
    expect(globalCalls).toBe(1);

    // 2. TTL cache hit avoids network call; force + 304 preserves cached entries
    await runtime.refreshModels({
      providerIds: ["openrouter"],
      fetchImpl: async () => {
        throw new Error("should not hit network within TTL");
      },
    });
    nowMs += 25 * 60 * 60 * 1000; // expire TTL
    const notModRes = await runtime.refreshModels({
      providerIds: ["openrouter"],
      fetchImpl: async (_url, init) => {
        expect(new Headers(init?.headers).get("if-none-match")).toBe('"or-v1"');
        return new Response(null, { status: 304 });
      },
    });
    expect(notModRes.notModifiedScopes).toHaveLength(1);

    // 3. Account-scoped OpenRouter /models/user isolated per account
    await runtime.refreshModels({
      providerIds: ["openrouter"],
      accountId: "acc_1",
      force: true,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://openrouter.ai/api/v1/models/user");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer or-key-1");
        return Response.json({
          data: [
            {
              id: "anthropic/claude-sonnet-4",
              top_provider: { context_length: 1_000_000 },
              pricing: { prompt: "0.000004", completion: "0.000020" },
            },
          ],
        });
      },
    });

    const acc1Spec = await runtime.resolveModelSpec({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "acc_1",
    });
    expect(acc1Spec.source).toBe("account_discovered");
    expect(acc1Spec.capabilities?.contextWindow).toBe(1_000_000);
    expect(acc1Spec.pricing?.inputMicrosUsdPerMTok).toBe(4_000_000);

    // acc_2 must NOT inherit acc_1's account-scoped catalog
    const acc2Spec = await runtime.resolveModelSpec({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "acc_2",
    });
    expect(acc2Spec.source).toBe("provider_discovered");
    expect(acc2Spec.capabilities?.contextWindow).toBe(250_000);
    expect(acc2Spec.pricing?.inputMicrosUsdPerMTok).toBe(3_500_000);

    // acc_1 listModels is restricted to account-permitted models, while acc_2 sees global
    const acc1Models = await runtime.listModels({ providerId: "openrouter", accountId: "acc_1" });
    expect(acc1Models.map((m) => m.modelId)).toEqual(["anthropic/claude-sonnet-4"]);
    const acc2Models = await runtime.listModels({ providerId: "openrouter", accountId: "acc_2" });
    expect(acc2Models.map((m) => m.modelId)).toContain("meta-llama/llama-4-maverick");

    // 4. Logout deletes account-scoped catalog cache
    await runtime.logout("acc_1");
    const afterLogout = await runtime.resolveModelSpec({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "acc_1",
    });
    expect(afterLogout.source).toBe("provider_discovered");

    // 5. User override wins over discovered & builtin while preserving un-overridden fields
    const userSpec = await runtime.resolveModelSpec({
      id: "custom-or",
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "acc_2",
      contextWindow: 123_456,
    });
    expect(userSpec.source).toBe("user_override");
    expect(userSpec.capabilities?.contextWindow).toBe(123_456);
    expect(userSpec.pricing?.inputMicrosUsdPerMTok).toBe(3_500_000);
  });

  it("discovers Anthropic, OpenAI, and Ollama models", async () => {
    const accounts = makeAccountStore([
      {
        meta: { accountId: "ant", providerId: "anthropic", authType: "api_key", label: "Ant", status: "ready" },
        credential: { type: "api_key", key: "ant-key" },
      },
      {
        meta: { accountId: "oai", providerId: "openai", authType: "api_key", label: "OAI", status: "ready" },
        credential: { type: "api_key", key: "oai-key" },
      },
    ]);
    const runtime = new ModelRuntime(accounts, { catalogStore: new InMemoryCatalogCacheStore() });

    await runtime.refreshModels({
      providerIds: ["anthropic"],
      accountId: "ant",
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://api.anthropic.com/v1/models");
        expect(new Headers(init?.headers).get("x-api-key")).toBe("ant-key");
        return Response.json({
          data: [{ id: "claude-sonnet-4-20250514", display_name: "Sonnet 4 Live" }],
        });
      },
    });
    const antSpec = await runtime.resolveModelSpec({
      providerId: "anthropic",
      modelId: "claude-sonnet-4-20250514",
      accountId: "ant",
    });
    expect(antSpec.displayName).toBe("Sonnet 4 Live");
    // Builtin pricing is preserved after field-level merge with Anthropic /v1/models
    expect(antSpec.pricing?.inputMicrosUsdPerMTok).toBe(3_000_000);

    await runtime.refreshModels({
      providerIds: ["openai"],
      accountId: "oai",
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://api.openai.com/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oai-key");
        return Response.json({ data: [{ id: "gpt-4.1-mini" }] });
      },
    });
    const oaiSpec = await runtime.resolveModelSpec({
      providerId: "openai",
      modelId: "gpt-4.1-mini",
      accountId: "oai",
    });
    expect(oaiSpec.pricing?.inputMicrosUsdPerMTok).toBe(400_000);

    await runtime.refreshModels({
      providerIds: ["ollama"],
      fetchImpl: async (url) => {
        expect(String(url)).toBe("http://127.0.0.1:11434/api/tags");
        return Response.json({ models: [{ model: "qwen2.5-coder:7b" }] });
      },
    });
    const ollamaModels = await runtime.listModels({ providerId: "ollama" });
    expect(ollamaModels).toHaveLength(1);
    expect(ollamaModels[0]?.modelId).toBe("qwen2.5-coder:7b");
    expect(ollamaModels[0]?.pricing?.inputMicrosUsdPerMTok).toBe(0);
  });

  it("computes usage cost in ModelRuntime.complete with provenance for override, upstream cost, builtin, and unknown", async () => {
    const accounts = makeAccountStore([
      {
        meta: { accountId: "or_acc", providerId: "openrouter", authType: "api_key", label: "OR", status: "ready" },
        credential: { type: "api_key", key: "k" },
      },
      {
        meta: { accountId: "ant_acc", providerId: "anthropic", authType: "api_key", label: "Ant", status: "ready" },
        credential: { type: "api_key", key: "k" },
      },
    ]);
    const runtime = new ModelRuntime(accounts);
    const req = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }] };

    // 1. Upstream OpenRouter usage.cost takes precedence over static fallback
    const upstreamCostProfile: ModelProfile = {
      id: "or-upstream",
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "or_acc",
    };
    const res1 = await runtime.complete(upstreamCostProfile, req, {
      fetchImpl: async () =>
        Response.json({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 500,
            prompt_tokens_details: { cached_tokens: 200 },
            cost: 0.012345,
          },
        }),
    });
    expect(res1.usage).toMatchObject({
      inputTokens: 800,
      outputTokens: 500,
      cacheReadTokens: 200,
      costMicrosUsd: 12_345,
      costSource: "provider_discovered",
      costApproximate: false,
    });

    // 2. Explicit user pricing override beats upstream/builtin
    const overrideProfile: ModelProfile = {
      id: "or-override",
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4",
      accountId: "or_acc",
      inputMicrosUsdPerMTok: 10_000_000,
      outputMicrosUsdPerMTok: 20_000_000,
    };
    const res2 = await runtime.complete(overrideProfile, req, {
      fetchImpl: async () =>
        Response.json({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100_000, completion_tokens: 50_000, cost: 0.001 },
        }),
    });
    expect(res2.usage).toMatchObject({
      costMicrosUsd: 2_000_000,
      costSource: "user_override",
      costApproximate: false,
    });

    // 3. Anthropic builtin pricing with cacheRead & cacheWrite
    const antProfile: ModelProfile = {
      id: "ant-builtin",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-20250514",
      accountId: "ant_acc",
    };
    const res3 = await runtime.complete(antProfile, req, {
      fetchImpl: async () =>
        Response.json({
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_input_tokens: 1_000_000,
            cache_creation_input_tokens: 100_000,
          },
        }),
    });
    // 3_000_000 + 1_500_000 + 300_000 + 375_000 = 5_175_000
    expect(res3.usage).toMatchObject({
      costMicrosUsd: 5_175_000,
      costSource: "builtin",
      costApproximate: false,
    });

    // 4. Unknown model returns costMicrosUsd: undefined + costSource: "unknown"
    const unknownProfile: ModelProfile = {
      id: "or-unknown",
      providerId: "openrouter",
      modelId: "vendor/totally-unknown-model",
      accountId: "or_acc",
    };
    const res4 = await runtime.complete(unknownProfile, req, {
      fetchImpl: async () =>
        Response.json({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 500, completion_tokens: 100 },
        }),
    });
    expect(res4.usage.costMicrosUsd).toBeUndefined();
    expect(res4.usage.costSource).toBe("unknown");
    expect(res4.usage.costApproximate).toBe(true);
  });

  it("logs in with OpenAI Codex OAuth, refreshes rotating tokens, and discovers Codex models", async () => {
    const jwtPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "chatgpt_acc_42" } }),
    ).toString("base64url");
    const accessJwt = `hdr.${jwtPayload}.sig`;
    const refreshedJwt = `hdr.${Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "chatgpt_acc_42" } }),
    ).toString("base64url")}.sig2`;

    const accounts = makeAccountStore([]);
    const cacheStore = new InMemoryCatalogCacheStore();
    let authorizeUrl = "";

    const codexOAuth = openAICodexOAuth(async (url, init) => {
      expect(String(url)).toBe("https://auth.openai.com/oauth/token");
      const params = new URLSearchParams(String(init?.body));
      if (params.get("grant_type") === "authorization_code") {
        expect(params.get("code")).toBe("codex-auth-code");
        expect(params.get("code_verifier")).toHaveLength(43);
        return Response.json({
          access_token: accessJwt,
          refresh_token: "codex-refresh-1",
          expires_in: 3600,
        });
      }
      expect(params.get("grant_type")).toBe("refresh_token");
      expect(params.get("refresh_token")).toBe("codex-refresh-1");
      return Response.json({
        access_token: refreshedJwt,
        refresh_token: "codex-refresh-2",
        expires_in: 3600,
      });
    });

    const runtime = new ModelRuntime(
      accounts,
      [
        {
          id: "openai-codex",
          family: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api",
          oauth: codexOAuth,
          discoverModels: async (ctx) => {
            const { discoverOpenAICodexModels } = await import("../../catalog/discovery.js");
            return discoverOpenAICodexModels(ctx);
          },
        },
      ],
      { catalogStore: cacheStore },
    );

    const meta = await runtime.login(
      "codex-user",
      "openai-codex",
      "ChatGPT Pro",
      {
        async authorize(url, callback) {
          authorizeUrl = url;
          const parsed = new URL(url);
          const cb = new URL(callback);
          cb.searchParams.set("code", "codex-auth-code");
          cb.searchParams.set("state", parsed.searchParams.get("state") ?? "");
          return cb.href;
        },
      },
      "http://localhost:1455/auth/callback",
    );
    expect(authorizeUrl).toContain("https://auth.openai.com/oauth/authorize");
    expect(meta).toMatchObject({
      accountId: "codex-user",
      providerId: "openai-codex",
      authType: "oauth",
      status: "ready",
    });

    await runtime.refreshModels({
      providerIds: ["openai-codex"],
      accountId: "codex-user",
      force: true,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/models");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${accessJwt}`);
        expect(headers.get("chatgpt-account-id")).toBe("chatgpt_acc_42");
        return Response.json({
          models: [
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", context_window: 500_000, max_output_tokens: 128_000 },
            { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", context_window: 272_000 },
            { slug: "disabled-model", supported_in_api: false },
          ],
        });
      },
    });

    const codexModels = await runtime.listModels({
      providerId: "openai-codex",
      accountId: "codex-user",
    });
    expect(codexModels.map((m) => m.modelId)).toEqual(["gpt-6.2-astra", "gpt-6.2-sol"]);
    const codexSol = codexModels.find((m) => m.modelId === "gpt-6.2-sol");
    expect(codexSol?.source).toBe("account_discovered");
    expect(codexSol?.pricing?.inputMicrosUsdPerMTok).toBe(2_000_000);

    // Verify Codex rotating OAuth refresh path
    const refreshedCred = await codexOAuth.refresh!(
      { type: "oauth", accessToken: accessJwt, refreshToken: "codex-refresh-1", expiresAt: 1 },
    );
    expect(refreshedCred).toMatchObject({
      type: "oauth",
      accessToken: refreshedJwt,
      refreshToken: "codex-refresh-2",
    });

    // Complete via registered openai-responses adapter against Codex backend
    let completeUrl = "";
    let completeHeaders: Headers | undefined;
    const res = await runtime.complete(
      { id: "codex", providerId: "openai-codex", modelId: "gpt-6.2-sol", accountId: "codex-user" },
      { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      {
        fetchImpl: async (url, init) => {
          completeUrl = String(url);
          completeHeaders = new Headers(init?.headers);
          return new Response(
            [
              `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } })}\n\n`,
              `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "Codex ready" })}\n\n`,
              `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: "Codex ready" }] } })}\n\n`,
              `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                  status: "completed",
                  usage: { input_tokens: 1_000, output_tokens: 100 },
                },
              })}\n\n`,
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    );
    expect(completeUrl).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(completeHeaders?.get("authorization")).toBe(`Bearer ${accessJwt}`);
    expect(res.content).toEqual([{ type: "text", text: "Codex ready" }]);
    expect(res.usage.costSource).toBe("account_discovered");
    expect(res.usage.costMicrosUsd).toBe(3_000);
  });

  it("filters listAvailableModels to ready and refreshable OAuth accounts while excluding unauthenticated and needs_reauth accounts", async () => {
    const accounts = makeAccountStore([
      {
        meta: { accountId: "ant_ready", providerId: "anthropic", authType: "api_key", label: "Ant", status: "ready" },
        credential: { type: "api_key", key: "k" },
      },
      {
        meta: { accountId: "codex_expired", providerId: "openai-codex", authType: "oauth", label: "Codex", status: "ready" },
        credential: { type: "oauth", accessToken: "a", refreshToken: "r", expiresAt: 1 },
      },
      {
        meta: { accountId: "or_dead", providerId: "openrouter", authType: "api_key", label: "OR", status: "needs_reauth" },
        credential: { type: "api_key", key: "k2" },
      },
    ]);
    accounts.list = async () => [
      (await accounts.read("ant_ready"))!.meta,
      (await accounts.read("codex_expired"))!.meta,
      (await accounts.read("or_dead"))!.meta,
    ];

    const runtime = new ModelRuntime(accounts);
    const available = await runtime.listAvailableModels();
    const providers = new Set(available.map((m) => m.providerId));
    expect(providers).toEqual(new Set(["anthropic", "openai-codex"]));
    expect(providers.has("openrouter")).toBe(false);
    expect(providers.has("openai")).toBe(false);
  });
});
