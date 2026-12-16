import { describe, expect, it } from "vitest";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../../providers/openai/responses.js";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { googleVertexAdapter } from "../../providers/google/vertex.js";

const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }];

describe("reasoning effort request mapping", () => {
  it("sends OpenAI chat effort and rejects unknown compatible providers", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
    };
    const profile = { id: "p", protocol: "openai" as const, upstreamModel: "gpt-5", baseUrl: "https://api.openai.com" };
    await openAiAdapter.complete(profile, { messages, reasoningEffort: "high" }, { fetchImpl });
    expect(body.reasoning_effort).toBe("high");
    await expect(openAiAdapter.complete({ ...profile, baseUrl: "https://example.com" }, { messages, reasoningEffort: "high" }, { fetchImpl })).rejects.toThrow("not supported");
  });

  it("sends effort in a Responses reasoning object", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ id: "r", output: [], status: "completed" });
    };
    await openAiResponsesAdapter.complete({ id: "p", protocol: "openai", upstreamModel: "gpt-5" }, { messages, reasoningEffort: "medium" }, { fetchImpl });
    expect(body.reasoning).toEqual({ effort: "medium" });
  });

  it("maps Claude effort to adaptive settings or a token budget", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    };
    const profile = { id: "p", protocol: "anthropic" as const, upstreamModel: "claude-sonnet-4-5" };
    await anthropicAdapter.complete(profile, { messages, reasoningEffort: "medium" }, { fetchImpl });
    expect(body).toMatchObject({ max_tokens: 12288, thinking: { type: "enabled", budget_tokens: 8192 } });
    await anthropicAdapter.complete({ ...profile, upstreamModel: "claude-opus-4-6" }, { messages, reasoningEffort: "high" }, { fetchImpl });
    expect(body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  });

  it("uses Gemini's model-specific thinking control", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] });
    };
    const profile = { id: "p", protocol: "openai" as const, upstreamModel: "gemini-2.5-flash" };
    const providerOptions = { vertexProject: "p", vertexLocation: "us-central1" };
    await googleVertexAdapter.complete(profile, { messages, reasoningEffort: "high", providerOptions }, { fetchImpl });
    expect(body).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 24576 } } });
    await googleVertexAdapter.complete({ ...profile, upstreamModel: "gemini-3-pro" }, { messages, reasoningEffort: "low", providerOptions }, { fetchImpl });
    expect(body).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } } });
  });
});
