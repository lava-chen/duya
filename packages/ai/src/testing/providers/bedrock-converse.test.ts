import { describe, expect, it } from "vitest";
import { bedrockConverseAdapter } from "../../providers/bedrock/converse.js";
import { ModelRuntime } from "../../runtime/model-runtime.js";
import type { ModelStreamDelta } from "../../core/schema.js";

const encoder = new TextEncoder();
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function event(type: string, payload: object, messageType = "event", extraHeader: number[] = []): Uint8Array {
  const header = (name: string, value: string) => {
    const n = encoder.encode(name); const v = encoder.encode(value);
    return Uint8Array.from([n.length, ...n, 7, v.length >>> 8, v.length & 255, ...v]);
  };
  const headers = [...header(":message-type", messageType), ...header(messageType === "event" ? ":event-type" : ":exception-type", type), ...extraHeader];
  const data = encoder.encode(JSON.stringify(payload));
  const bytes = new Uint8Array(16 + headers.length + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, bytes.length); view.setUint32(4, headers.length); view.setUint32(8, crc32(bytes.subarray(0, 8)));
  bytes.set(headers, 12); bytes.set(data, 12 + headers.length); view.setUint32(bytes.length - 4, crc32(bytes.subarray(0, bytes.length - 4)));
  return bytes;
}
function stream(events: Uint8Array[]): Response {
  const bytes = Uint8Array.from(events.flatMap((value) => [...value]));
  return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } }), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
}
const profile = { id: "bedrock", protocol: "openai" as const, upstreamModel: "anthropic.claude-v1:0", apiKey: "token" };
const request = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] };

describe("Bedrock Converse adapter", () => {
  it("streams signed reasoning and tool arguments and replays them", async () => {
    let sent: Record<string, any> = {};
    const deltas: ModelStreamDelta[] = [];
    const result = await bedrockConverseAdapter.complete(profile, { ...request, tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }] }, {
      onDelta: (delta) => deltas.push(delta), fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-v1%3A0/converse-stream");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
        sent = JSON.parse(String(init?.body));
        return stream([
          event("messageStart", { role: "assistant" }),
          event("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "thinking" } } }),
          event("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "signed" } } }),
          event("contentBlockStop", { contentBlockIndex: 0 }),
          event("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "t1", name: "read" } } }),
          event("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"path":"a"}' } } }),
          event("contentBlockStop", { contentBlockIndex: 1 }),
          event("messageStop", { stopReason: "tool_use" }),
          event("metadata", { usage: { inputTokens: 60, outputTokens: 5, cacheReadInputTokens: 40 } }),
        ]);
      },
    });
    expect(sent.toolConfig.tools[0].toolSpec.name).toBe("read");
    expect(result.stopReason).toBe("tool_use");
    expect(result.usage).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 5 });
    expect(result.content).toEqual([{ type: "thinking", provider: "bedrock-converse", text: "thinking", signature: "signed" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a" } }]);
    expect(deltas).toContainEqual({ type: "tool_call_delta", toolCallId: "t1", argsDelta: '{"path":"a"}' });
    await bedrockConverseAdapter.complete(profile, { messages: [...request.messages, { role: "assistant", content: result.content }, { role: "user", content: [{ type: "tool_result", toolUseId: "t1", ok: true, content: "found" }] }] }, { fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return stream([event("messageStop", { stopReason: "end_turn" })]);
    } });
    expect(sent.messages[1].content[0]).toEqual({ reasoningContent: { reasoningText: { text: "thinking", signature: "signed" } } });
    expect(sent.messages[2].content[0]).toEqual({ toolResult: { toolUseId: "t1", content: [{ text: "found" }], status: "success" } });
  });
  it("rejects corrupted and truncated frames", async () => {
    const corrupt = event("messageStop", { stopReason: "end_turn" }); corrupt[corrupt.length - 5] ^= 1;
    await expect(bedrockConverseAdapter.complete(profile, request, { fetchImpl: async () => stream([corrupt]) })).rejects.toMatchObject({ code: "protocol_error" });
    await expect(bedrockConverseAdapter.complete(profile, request, { fetchImpl: async () => stream([event("messageStart", { role: "assistant" })]) })).rejects.toMatchObject({ code: "protocol_error" });
  });
  it("joins separately encoded redacted reasoning chunks", async () => {
    const result = await bedrockConverseAdapter.complete(profile, request, { fetchImpl: async () => stream([
      event("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "YQ==" } } }),
      event("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "Yg==" } } }),
      event("contentBlockStop", { contentBlockIndex: 0 }),
      event("messageStop", { stopReason: "end_turn" }),
    ]) });
    expect(result.content).toEqual([{ type: "thinking", provider: "bedrock-converse", text: "", redactedData: "YWI=" }]);
  });
  it("accepts extra typed EventStream headers", async () => {
    const headerName = [...encoder.encode("flag")];
    const result = await bedrockConverseAdapter.complete(profile, request, { fetchImpl: async () => stream([
      event("messageStop", { stopReason: "end_turn" }, "event", [headerName.length, ...headerName, 0]),
    ]) });
    expect(result.stopReason).toBe("end_turn");
  });
  it("routes an account profile and surfaces Bedrock throttling", async () => {
    const account = { meta: { accountId: "account", providerId: "amazon-bedrock", authType: "api_key" as const, label: "Bedrock", status: "ready" as const }, credential: { type: "api_key" as const, key: "bedrock-key" } };
    const runtime = new ModelRuntime({ async read() { return account; }, async modify(_id, update) { return update(account); }, async delete() {} });
    await expect(runtime.complete({ id: "b", providerId: "amazon-bedrock", modelId: "amazon.nova", accountId: "account" }, request, { fetchImpl: async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer bedrock-key");
      return stream([event("throttlingException", { message: "limited" }, "exception")]);
    } })).rejects.toMatchObject({ code: "rate_limited", retryable: true });
  });
});
