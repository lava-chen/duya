import { describe, expect, it } from "vitest";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";

describe("OpenAI Chat compatibility", () => {
  it("uses current OpenAI parameters and preserves refusals and cached usage", async () => {
    let body: Record<string, unknown> = {};
    const result = await openAiAdapter.complete(
      { id: "test", protocol: "openai", upstreamModel: "o3", apiKey: "key" },
      { system: "Follow instructions", messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], maxTokens: 100 },
      { fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: null, refusal: "Cannot help." } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } });
      } },
    );
    expect(body.max_completion_tokens).toBe(100);
    expect(body.max_tokens).toBeUndefined();
    expect((body.messages as Array<{ role: string }>)[0].role).toBe("developer");
    expect(result.content).toEqual([{ type: "text", text: "Cannot help." }]);
    expect(result.usage).toMatchObject({ inputTokens: 60, cacheReadTokens: 40 });
  });

  it("keeps compatible provider parameters and streams refusal text", async () => {
    let body: Record<string, unknown> = {};
    const deltas: unknown[] = [];
    const result = await openAiAdapter.complete(
      { id: "test", protocol: "openai", upstreamModel: "o3", baseUrl: "https://example.com/v1" },
      { system: "Instructions", messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], maxTokens: 10 },
      { onDelta: (delta) => deltas.push(delta), fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response('data: {"choices":[{"delta":{"refusal":"No."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      } },
    );
    expect(body.max_tokens).toBe(10);
    expect((body.messages as Array<{ role: string }>)[0].role).toBe("system");
    expect(deltas).toEqual([{ type: "text_delta", text: "No." }]);
    expect(result.content).toEqual([{ type: "text", text: "No." }]);
  });

  it("preserves a provider's versioned compatibility path", async () => {
    let url = "";
    await openAiAdapter.complete(
      { id: "google", protocol: "openai", upstreamModel: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
      { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] },
      { fetchImpl: async (input) => { url = String(input); return Response.json({ choices: [] }); } },
    );
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  });
});

describe("Chat Completions cache telemetry", () => {
  const profile = { id: "test", protocol: "openai" as const, upstreamModel: "deepseek-chat", baseUrl: "https://example.test/v1" };
  const request = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "test" }] }] };
  const stopped = { finish_reason: "stop", message: { content: "ok" } };

  it("reads DeepSeek cache hit counters and can reconstruct the total from native hit and miss fields", async () => {
    for (const total of [100, undefined]) {
      const reply = await openAiAdapter.complete(profile, request, { fetchImpl: async () => Response.json({
        choices: [stopped],
        usage: { prompt_tokens: total, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, completion_tokens: 4 },
      }) });
      expect(reply.usage).toMatchObject({ inputTokens: 40, cacheReadTokens: 60, outputTokens: 4 });
      expect(reply.usage).not.toHaveProperty("cacheWriteTokens");
    }
  });

  it("uses cumulative, sparse stream snapshots without summing repeated cache hits", async () => {
    const events = [
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 } },
      { choices: [], usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 6 } },
    ];
    const reply = await openAiAdapter.complete(profile, request, {
      onDelta() {},
      fetchImpl: async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }),
    });
    expect(reply.usage).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 6 });
  });

  it("does not pick whichever cache field produces a nicer rate when upstream fields conflict", async () => {
    for (const fields of [
      { prompt_tokens_details: { cached_tokens: 500 } },
      { prompt_tokens_details: { cached_tokens: 40 }, prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 50 },
      { prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 30 },
    ]) {
      const reply = await openAiAdapter.complete(profile, request, { fetchImpl: async () => Response.json({
        choices: [stopped], usage: { prompt_tokens: 100, ...fields },
      }) });
      expect(reply.usage.inputTokens).toBe(100);
      expect(reply.usage).not.toHaveProperty("cacheReadTokens");
    }
  });
});
