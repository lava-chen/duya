import { describe, expect, it } from "vitest";
import { googleVertexAdapter } from "../../providers/google/vertex.js";
import type { ModelMessage, ModelStreamDelta } from "../../core/schema.js";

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
    expect(body.tools[0].functionDeclarations[0].parametersJsonSchema).toEqual({ type: "object" });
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

  it("keeps an explicit zero cache counter without inventing omitted telemetry", async () => {
    const response = (usageMetadata: object) => Response.json({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }],
      usageMetadata,
    });
    const invoke = (cache: object) => googleVertexAdapter.complete(profile, { messages: [], providerOptions },
      { fetchImpl: async () => response({ promptTokenCount: 20, candidatesTokenCount: 3, ...cache }) });
    expect((await invoke({ cachedContentTokenCount: 0 })).usage).toMatchObject({ inputTokens: 20, cacheReadTokens: 0 });
    expect((await invoke({})).usage).not.toHaveProperty("cacheReadTokens");
  });

  it("rejects an unfinished stream and missing project configuration", async () => {
    await expect(googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => new Response('data: {"candidates":[]}\n\n', { headers: { "content-type": "text/event-stream" } }) })).rejects.toMatchObject({ code: "protocol_error" });
    await expect(googleVertexAdapter.complete(profile, { messages: [] })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("never executes a partially streamed function call as empty arguments", async () => {
    const deltas: ModelStreamDelta[] = [];
    await expect(googleVertexAdapter.complete(profile, { messages: [], providerOptions }, {
      onDelta: (delta) => deltas.push(delta),
      fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "read", partialArgs: [{ jsonPath: "$.path", stringValue: "a" }], willContinue: true } }] }, finishReason: "STOP" }] }),
    })).rejects.toMatchObject({ code: "protocol_error" });
    expect(deltas).toEqual([]);
  });

  it("assembles streamed nested arguments and replays their thought signature", async () => {
    let body: Record<string, any> = {};
    const deltas: ModelStreamDelta[] = [];
    const chunks = [
      { functionCall: { name: "read", partialArgs: [{ jsonPath: "$.files[0].path", stringValue: "src/", willContinue: true }], willContinue: true }, thoughtSignature: "sig" },
      { functionCall: { partialArgs: [{ jsonPath: "$['files'][0]['path']", stringValue: "main.ts" }, { jsonPath: "$.files[0].line", numberValue: 4 }, { jsonPath: "$.verbose", boolValue: true }, { jsonPath: "$.extra", nullValue: null }], willContinue: false } },
    ];
    const result = await googleVertexAdapter.complete(profile, { messages: [], providerOptions: { ...providerOptions, vertexStreamFunctionCallArguments: true } }, { onDelta: (delta) => deltas.push(delta), fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response([...chunks.map((part) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [part] } }] })}\n\n`), 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n'].join(""), { headers: { "content-type": "text/event-stream" } });
    } });
    expect(body.toolConfig.functionCallingConfig.streamFunctionCallArguments).toBe(true);
    const call = result.content[0];
    if (call.type !== "tool_use") throw new Error("Expected tool call");
    expect(call.input).toEqual({ files: [{ path: "src/main.ts", line: 4 }], verbose: true, extra: null });
    expect(deltas).toEqual([{ type: "tool_call_delta", toolCallId: call.id, name: "read", argsDelta: JSON.stringify(call.input) }]);
    await googleVertexAdapter.complete(profile, { messages: [{ role: "assistant", content: result.content }, { role: "user", content: [{ type: "tool_result", toolUseId: call.id, ok: true, content: "ok" }] }], providerOptions }, { fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ candidates: [{ finishReason: "STOP" }] });
    } });
    expect(body.contents[0].parts[0]).toEqual({ functionCall: { name: "read", args: call.input }, thoughtSignature: "sig" });
  });

  it("assembles interleaved calls by their upstream IDs", async () => {
    const parts = [
      { id: "a", name: "read", partialArgs: [{ jsonPath: "$.path", stringValue: "one", willContinue: true }], willContinue: true },
      { id: "b", name: "read", partialArgs: [{ jsonPath: "$.path", stringValue: "two", willContinue: true }], willContinue: true },
      { id: "b", partialArgs: [{ jsonPath: "$.path", stringValue: ".txt" }] },
      { id: "a", partialArgs: [{ jsonPath: "$.path", stringValue: ".md" }] },
    ];
    const result = await googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => Response.json([
      ...parts.map((call) => ({ candidates: [{ content: { parts: [{ functionCall: call }] } }] })),
      { candidates: [{ finishReason: "STOP" }] },
    ]) });
    expect(result.content).toMatchObject([
      { type: "tool_use", id: "a", input: { path: "one.md" } },
      { type: "tool_use", id: "b", input: { path: "two.txt" } },
    ]);
  });

  it("accepts the omitted empty final string fragment in the documented stream", async () => {
    const calls = [
      { name: "controlLight", partialArgs: [{ jsonPath: "$.brightness", numberValue: 50 }], willContinue: true },
      { partialArgs: [{ jsonPath: "$.colorTemperature", stringValue: "warm", willContinue: true }], willContinue: true },
      { partialArgs: [{ jsonPath: "$.colorTemperature" }], willContinue: true },
      {},
    ];
    const result = await googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => Response.json([
      ...calls.map((call) => ({ candidates: [{ content: { parts: [{ functionCall: call }] } }] })),
      { candidates: [{ finishReason: "STOP" }] },
    ]) });
    expect(result.content).toMatchObject([{ type: "tool_use", name: "controlLight", input: { brightness: 50, colorTemperature: "warm" } }]);
  });

  it("accepts the documented empty continuing delta followed by an empty final call", async () => {
    const calls = [
      { name: "weather", willContinue: true },
      { partialArgs: [{ jsonPath: "$.location", stringValue: "Paris", willContinue: true }], willContinue: true },
      { partialArgs: [{ jsonPath: "$.location", stringValue: "", willContinue: true }], willContinue: true },
      {},
    ];
    const result = await googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => Response.json([
      ...calls.map((call) => ({ candidates: [{ content: { parts: [{ functionCall: call }] } }] })),
      { candidates: [{ finishReason: "STOP" }] },
    ]) });
    expect(result.content).toMatchObject([{ type: "tool_use", name: "weather", input: { location: "Paris" } }]);
  });

  it("rejects incomplete strings, sparse arrays, and unsafe path expressions", async () => {
    const call = async (partialArgs: unknown[]) => googleVertexAdapter.complete(profile, { messages: [], providerOptions }, { fetchImpl: async () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "read", partialArgs } }] } }] }) });
    await expect(call([{ jsonPath: "$.name", stringValue: "a", willContinue: true }])).rejects.toMatchObject({ code: "protocol_error" });
    await expect(call([{ jsonPath: "$.files[1]", stringValue: "a" }])).rejects.toMatchObject({ code: "protocol_error" });
    await expect(call([{ jsonPath: "$..name", stringValue: "a" }])).rejects.toMatchObject({ code: "protocol_error" });
    const result = await call([{ jsonPath: "$['__proto__'].polluted", boolValue: true }]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(result.content[0]).toMatchObject({ type: "tool_use" });
  });

  it.each([["global", "aiplatform.googleapis.com"], ["eu", "aiplatform.eu.rep.googleapis.com"], ["us", "aiplatform.us.rep.googleapis.com"]])("uses the documented %s endpoint", async (location, hostname) => {
    await googleVertexAdapter.complete(profile, { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], providerOptions: { vertexProject: "project-123", vertexLocation: location } }, { fetchImpl: async (url) => {
      expect(new URL(String(url)).hostname).toBe(hostname);
      return Response.json({ candidates: [{ finishReason: "STOP" }] });
    } });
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
