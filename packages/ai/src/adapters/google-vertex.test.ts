import { describe, expect, it } from "vitest";
import { googleVertexAdapter } from "./google-vertex.js";
import type { ModelMessage, ModelStreamDelta } from "../schema.js";

const profile = { id: "vertex", protocol: "openai" as const, upstreamModel: "gemini-3-pro", apiKey: "token" };
const providerOptions = { vertexProject: "project-123", vertexLocation: "us-central1" };

describe("Vertex Gemini adapter", () => {
  it("streams a signed tool call and replays it with its result", async () => {
    let url = "";
    let body: Record<string, any> = {};
    const deltas: ModelStreamDelta[] = [];
    const first = await googleVertexAdapter.complete(profile, {
      messages: [{ role: "user", content: [{ type: "text", text: "weather?" }] }],
      tools: [{ name: "weather", description: "weather", inputSchema: { type: "object" } }], providerOptions,
    }, { onDelta: (delta) => deltas.push(delta), fetchImpl: async (input, init) => {
      url = String(input);
      body = JSON.parse(String(init?.body));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      const events = [
        { candidates: [{ content: { parts: [{ functionCall: { name: "weather", args: { city: "Paris" } }, thoughtSignature: "signature" }] } }] },
        { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 2 } },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    } });
    expect(url).toBe("https://us-central1-aiplatform.googleapis.com/v1beta1/projects/project-123/locations/us-central1/publishers/google/models/gemini-3-pro:streamGenerateContent?alt=sse");
    expect(body.tools[0].functionDeclarations[0].name).toBe("weather");
    expect(first.stopReason).toBe("tool_use");
    expect(first.usage).toEqual({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 7, reasoningTokens: 2 });
    const call = first.content[0];
    if (call.type !== "tool_use") throw new Error("Expected tool call");
    expect(deltas[0]).toMatchObject({ type: "tool_call_delta", toolCallId: call.id, name: "weather" });
    const messages: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: "weather?" }] },
      { role: "assistant", content: first.content },
      { role: "user", content: [{ type: "tool_result", toolUseId: call.id, ok: true, content: "sunny" }] },
    ];
    await googleVertexAdapter.complete(profile, { messages, providerOptions }, { fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Sunny" }] } }] });
    } });
    expect(body.contents[1].parts[0]).toEqual({ functionCall: { name: "weather", args: { city: "Paris" } }, thoughtSignature: "signature" });
    expect(body.contents[2].parts[0]).toEqual({ functionResponse: { name: "weather", response: { output: "sunny" } } });
  });

  it("rejects an unfinished stream and missing project configuration", async () => {
    await expect(googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => new Response('data: {"candidates":[]}\n\n', { headers: { "content-type": "text/event-stream" } }) })).rejects.toMatchObject({ code: "protocol_error" });
    await expect(googleVertexAdapter.complete(profile, { messages: [] })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("requires a MIME type for remote images and sends it with the file URL", async () => {
    let body: Record<string, any> = {};
    const messages: ModelMessage[] = [{ role: "user", content: [{ type: "image", url: "https://example.com/a.png", mimeType: "image/png" }] }];
    await googleVertexAdapter.complete(profile, { messages, providerOptions }, { fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ candidates: [{ finishReason: "STOP" }] });
    } });
    expect(body.contents[0].parts[0]).toEqual({ fileData: { fileUri: "https://example.com/a.png", mimeType: "image/png" } });
    await expect(googleVertexAdapter.complete(profile, { messages: [{ role: "user", content: [{ type: "image", url: "https://example.com/a.png" }] }], providerOptions })).rejects.toMatchObject({ code: "invalid_request" });
  });
});
