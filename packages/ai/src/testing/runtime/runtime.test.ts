import { describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import { RefreshCoordinator } from "../../auth/coordinator.js";
import { openRouterOAuth } from "../../auth/openrouter.js";
import type { AccountStore, AuthAccount } from "../../auth/types.js";
import type { ModelProfile } from "../../core/schema.js";

function store(initial: AuthAccount): AccountStore {
  let account: AuthAccount | undefined = initial;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    async read() { return account; },
    modify(_id, update) {
      const operation = tail.then(async () => { account = await update(account); return account; });
      tail = operation.catch(() => {});
      return operation;
    },
    async delete() { await tail; account = undefined; },
  };
}
const profile: ModelProfile = { id: "chat", providerId: "openrouter", modelId: "test/model", accountId: "account" };
const req = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] };
const success = () => Response.json({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
const meta = { accountId: "account", providerId: "openrouter", authType: "api_key" as const, label: "Personal", status: "ready" as const };

describe("Host model runtime", () => {
  it("uses a custom API key only for its registered origin and disables redirects", async () => {
    const account = store({
      meta: { ...meta, providerId: "openai-compatible", endpointOrigin: "https://model.example.invalid" },
      credential: { type: "api_key", key: "fixture-key" },
    });
    const runtime = new ModelRuntime(account);
    const custom = { ...profile, providerId: "openai-compatible", baseUrlOverride: "https://model.example.invalid/v1" };
    const fetchImpl = vi.fn<typeof fetch>(async () => success());
    await runtime.complete(custom, req, { fetchImpl });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://model.example.invalid/v1/chat/completions");
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("error");
    await expect(runtime.complete({ ...custom, baseUrlOverride: "https://other.example.invalid" }, req, { fetchImpl }))
      .rejects.toThrow(/match the account origin/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retains DeepSeek protocol identity when a profile overrides the URL", async () => {
    const accounts = store({ meta: { ...meta, providerId: "deepseek" }, credential: { type: "api_key", key: "key" } });
    const runtime = new ModelRuntime(accounts);
    await runtime.complete({ id: "d", providerId: "deepseek", modelId: "deepseek-flash", accountId: "account", baseUrlOverride: "https://example.com/v1" }, {
      messages: [{ role: "assistant", content: [{ type: "thinking", provider: "deepseek", text: "plan" }, { type: "tool_use", id: "call1", name: "read", input: {} }] }],
      tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }],
    }, { fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.messages[0]).toMatchObject({ reasoning_content: "plan", content: "" });
      return success();
    } });
  });
  it("routes a Vertex profile with profile options and request overrides", async () => {
    const accounts = store({ meta: { ...meta, providerId: "google-vertex" }, credential: { type: "api_key", key: "access-token" } });
    const runtime = new ModelRuntime(accounts);
    const vertex: ModelProfile = { id: "v", providerId: "google-vertex", modelId: "gemini-3-flash-preview", accountId: "account", providerOptions: { vertexProject: "project-a", vertexLocation: "us-central1" } };
    const result = await runtime.complete(vertex, { ...req, providerOptions: { vertexLocation: "europe-west4" } }, { fetchImpl: async (url, init) => {
      expect(String(url)).toContain("europe-west4-aiplatform.googleapis.com/v1beta1/projects/project-a/locations/europe-west4/");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-token");
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hello" }] } }] });
    } });
    expect(result.content).toEqual([{ type: "text", text: "hello" }]);
  });
  it("runs PKCE login, stores its key, resolves an account profile, calls the protocol and logs out", async () => {
    let authorizeUrl = "";
    const oauth = openRouterOAuth(async (_url, init) => {
      const exchange = JSON.parse(String(init?.body));
      expect(exchange.code_verifier).toHaveLength(43);
      const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exchange.code_verifier))).toString("base64url");
      expect(new URL(authorizeUrl).searchParams.get("code_challenge")).toBe(challenge);
      expect(exchange.code).toBe("authorization-code");
      return Response.json({ key: "private-key" });
    });
    const accounts = store({ meta, credential: { type: "api_key", key: "previous" } });
    const runtime = new ModelRuntime(accounts, [{ id: "openrouter", family: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", oauth }]);
    const loginMeta = await runtime.login("account", "openrouter", "Personal", { async authorize(url, callback) {
      authorizeUrl = url;
      const result = new URL(callback); result.searchParams.set("code", "authorization-code");
      return result.href;
    } }, "http://127.0.0.1:3210/callback");
    expect(loginMeta).toMatchObject({ accountId: "account", authType: "api_key", status: "ready" });
    expect(JSON.stringify(await runtime.status("account"))).not.toContain("private-key");
    await runtime.complete(profile, req, { fetchImpl: async (url, init) => {
      expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-key");
      return success();
    } });
    expect(JSON.stringify(profile)).not.toContain("private-key");
    await runtime.logout("account");
    await expect(runtime.complete(profile, req)).rejects.toMatchObject({ code: "auth_invalid" });
  });

  it("rejects a callback from another login before exchanging credentials", async () => {
    let requests = 0;
    const oauth = openRouterOAuth(async () => { requests++; return Response.json({ key: "wrong" }); });
    await expect(oauth.login({ async authorize() { return "http://127.0.0.1:3210/callback?code=x&duya_state=other"; } },
      "http://127.0.0.1:3210/callback")).rejects.toMatchObject({ code: "auth_invalid" });
    expect(requests).toBe(0);
  });

  it("coalesces expired-token refresh and reuses a rotated token after a stale 401", async () => {
    const accounts = store({ meta: { ...meta, authType: "oauth" }, credential: { type: "oauth", accessToken: "old", refreshToken: "rotation-1", expiresAt: 1 } });
    let refreshes = 0;
    const strategy = { async login() { throw new Error("unused"); }, async refresh() {
      refreshes++;
      await Promise.resolve();
      return { type: "oauth" as const, accessToken: "new", refreshToken: "rotation-2", expiresAt: Date.now() + 3_600_000 };
    } };
    const coordinator = new RefreshCoordinator(accounts);
    const results = await Promise.all(Array.from({ length: 20 }, () => coordinator.resolve("account", "openrouter", strategy)));
    expect(refreshes).toBe(1);
    expect(results.every(result => result.credential.type === "oauth" && result.credential.refreshToken === "rotation-2")).toBe(true);
    await coordinator.resolve("account", "openrouter", strategy, "old");
    expect(refreshes).toBe(1);
  });

  it("recovers one 401 and never loops on a second 401", async () => {
    const accounts = store({ meta: { ...meta, authType: "oauth" }, credential: { type: "oauth", accessToken: "old", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } });
    let refreshes = 0;
    const runtime = new ModelRuntime(accounts, [{ id: "openrouter", family: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", oauth: {
      async login() { throw new Error("unused"); }, async refresh() { refreshes++; return { type: "oauth", accessToken: "new", refreshToken: "r2", expiresAt: Date.now() + 3_600_000 }; },
    } }]);
    let calls = 0;
    await expect(runtime.complete(profile, req, { fetchImpl: async () => { calls++; return new Response("secret-token", { status: 401 }); } }))
      .rejects.toMatchObject({ code: "auth_invalid", message: "Model upstream HTTP 401" });
    expect(calls).toBe(2); expect(refreshes).toBe(1);
  });

  it("preserves stored credentials after refresh failure and releases the flight", async () => {
    const account: AuthAccount = { meta: { ...meta, authType: "oauth" }, credential: { type: "oauth", accessToken: "old", refreshToken: "r", expiresAt: 0 } };
    const accounts = store(account);
    const coordinator = new RefreshCoordinator(accounts);
    const strategy = { async login() { throw new Error("unused"); }, async refresh() { throw new Error("refresh failed"); } };
    await expect(coordinator.resolve("account", "openrouter", strategy)).rejects.toThrow("refresh failed");
    expect(await accounts.read("account")).toEqual(account);
    await expect(coordinator.resolve("account", "another-provider", strategy)).rejects.toMatchObject({ code: "auth_invalid" });
  });
});
