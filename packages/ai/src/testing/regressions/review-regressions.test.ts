import { describe, expect, it } from "vitest";
import { RefreshCoordinator } from "../../auth/coordinator.js";
import type { AuthAccount, AccountStore } from "../../auth/types.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { openRouterOAuth } from "../../auth/openrouter.js";
import { readSseEvents } from "../../transport/sse.js";
import { fetchResponse, httpError, streamError } from "../../core/errors.js";
import { resolveLegacyBuiltinModelSpec } from "../../catalog/builtin.js";
const initial: AuthAccount = { meta: { accountId: "a", providerId: "p", authType: "oauth", status: "ready", label: "Account" }, credential: { type: "oauth", accessToken: "old", refreshToken: "r", expiresAt: Date.now() + 3600000 } };
describe("review regressions", () => {
  it("keeps fresh resolution read-only and refreshes a concurrent rejected token", async () => {
    let current = initial, writes = 0;
    const store: AccountStore = { async read() { return current; }, async modify(_id, fn) { writes++; current = (await fn(current))!; return current; }, async delete() {} };
    const coordinator = new RefreshCoordinator(store);
    let refreshes = 0;
    const strategy = { async login() { throw Error(); }, async refresh() { refreshes++; return { type: "oauth" as const, accessToken: "new", refreshToken: "r2", expiresAt: Date.now() + 3600000 }; } };
    await Promise.all([coordinator.resolve("a", "p", strategy), coordinator.resolve("a", "p", strategy, "old")]);
    expect(refreshes).toBe(1); expect(writes).toBe(1);
    await coordinator.resolve("a", "p", strategy); expect(writes).toBe(1);
  });
  it("cancels one waiter without cancelling shared refresh", async () => {
    let finish!: () => void, started!: () => void;
    const gate = new Promise<void>(r => { finish = r; }), entered = new Promise<void>(r => { started = r; });
    const store: AccountStore = { async read() { return initial; }, async modify(_id, fn) { return fn(initial); }, async delete() {} };
    const coordinator = new RefreshCoordinator(store);
    let sharedSignal: AbortSignal | undefined;
    const strategy = { async login() { throw Error(); }, async refresh(_c: unknown, signal?: AbortSignal) { sharedSignal = signal; started(); await gate; return { type: "api_key" as const, key: "new" }; } };
    const first = coordinator.resolve("a", "p", strategy, "old"); await entered;
    const abort = new AbortController(), second = coordinator.resolve("a", "p", strategy, "old", abort.signal);
    abort.abort(new Error("wait cancelled")); await expect(second).rejects.toThrow("wait cancelled");
    expect(sharedSignal?.aborted).toBe(false); finish(); await first;
  });
  it.each([openAiAdapter, anthropicAdapter])("releases failed bodies and replaces authentication headers", async adapter => {
    let cancelled = false;
    await expect(adapter.complete({ id: "a", protocol: "openai", upstreamModel: "test", apiKey: "default" }, { messages: [] }, { headers: { Authorization: "Bearer custom", "x-api-key": null }, fetchImpl: async (_url, init) => {
      const headers = new Headers(init?.headers); expect(headers.get("authorization")).toBe("Bearer custom"); expect(headers.has("x-api-key")).toBe(false);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 429 });
    } })).rejects.toMatchObject({ code: "rate_limited" }); expect(cancelled).toBe(true);
  });
  it("composes provider and caller hooks", async () => {
    const runtime = new ModelRuntime({ async read() { return { ...initial, credential: { type: "api_key", key: "key" } }; }, async modify() { throw Error("unexpected write"); }, async delete() {} }, [{ id: "p", family: "openai-chat", baseUrl: "https://example.com/v1", buildHeaders: () => ({ Authorization: "provider" }), transformBody: b => ({ ...b, vendor: true }) }]);
    await runtime.complete({ id: "p", providerId: "p", modelId: "m", accountId: "a" }, { messages: [] }, { headers: { authorization: "caller" }, transformBody: b => ({ ...b, caller: b.vendor }), fetchImpl: async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("caller"); expect(JSON.parse(String(init?.body))).toMatchObject({ vendor: true, caller: true }); return Response.json({ choices: [] });
    } });
  });
  it("handles event and multiline data CRLF split at each byte", async () => {
    const events = [];
    for await (const event of readSseEvents(new ReadableStream({ start(c) { for (const byte of new TextEncoder().encode('event: message_start\r\ndata: first\r\ndata: second\r\n\r\n')) c.enqueue(new Uint8Array([byte])); c.close(); } }))) events.push(event);
    expect(events).toEqual([{ event: "message_start", data: "first\nsecond" }]);
  });
  it("redacts invalid OAuth JSON and URLs", async () => {
    const driver = { async authorize(_url: string, callback: string) { return `${callback}&code=c`; } };
    await expect(openRouterOAuth(async () => new Response("SECRET HTML")).login(driver, "http://localhost/callback")).rejects.toMatchObject({ message: "OAuth key exchange returned invalid JSON" });
    await expect(openRouterOAuth().login(driver, "SECRET URL")).rejects.toMatchObject({ message: "OAuth callback URL is invalid" });
  });
  it("avoids blank retry delays and parent prices, and classifies transient errors", () => {
    expect(httpError(429, "  ").retryAfterMs).toBeUndefined(); expect(streamError({ type: "overloaded_error" })).toMatchObject({ code: "overloaded", retryable: true });
    expect(resolveLegacyBuiltinModelSpec("openai", "openai/gpt-4o").pricing).toEqual(resolveLegacyBuiltinModelSpec("openai", "gpt-4o").pricing);
    expect(resolveLegacyBuiltinModelSpec("openai", "gpt-4.1-mini").pricing?.inputMicrosUsdPerMTok).toBe(400_000);
    expect(resolveLegacyBuiltinModelSpec("openai", "o3-mini").pricing?.inputMicrosUsdPerMTok).toBe(1_100_000);
    expect(resolveLegacyBuiltinModelSpec("openai", "o3-unknown-variant").pricing).toBeUndefined();
  });
  it("redacts transport errors while preserving retry classification", async () => {
    await expect(fetchResponse(async () => { throw new TypeError("SECRET URL"); }, "https://example.com", {}))
      .rejects.toMatchObject({ message: "Model upstream connection failed", retryable: true });
  });

});
