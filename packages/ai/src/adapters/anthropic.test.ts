import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "./anthropic.js";
import type { ModelProfileConfig } from "../registry.js";
import type { ModelStreamDelta } from "../schema.js";

function sseResponse(chunks: Array<{ event: string; data: unknown }>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(
          encoder.encode(`event: ${c.event}\ndata: ${JSON.stringify(c.data)}\n\n`),
        );
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const profile: ModelProfileConfig = {
  id: "claude",
  protocol: "anthropic",
  upstreamModel: "claude-sonnet-4-20250514",
  apiKey: "ant-test",
};

describe("anthropicAdapter", () => {
  it("streams thinking_delta + signature_delta (R8) + text + tool_use and reassembles full blocks", async () => {
    const deltas: ModelStreamDelta[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      expect(String(input)).toBe("https://api.anthropic.com/v1/messages");
      return sseResponse([
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: { usage: { input_tokens: 2000, cache_read_input_tokens: 400 } },
          },
        },
        {
          event: "content_block_start",
          data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1." } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "_123" } },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        {
          event: "content_block_start",
          data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading file." } },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 2,
            content_block: { type: "tool_use", id: "toolu_1", name: "read" },
          },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } },
        },
        {
          event: "content_block_delta",
          data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"/workspace/a.ts"}' } },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
        {
          event: "message_delta",
          data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 100 } },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    };

    const res = await anthropicAdapter.complete(
      profile,
      {
        messages: [{ role: "user", content: [{ type: "text", text: "read a.ts" }] }],
      },
      { fetchImpl, onDelta: (d) => deltas.push(d) },
    );

    expect(deltas).toEqual([
      { type: "thinking_delta", text: "Step 1." },
      { type: "signature_delta", signature: "sig_abc" },
      { type: "signature_delta", signature: "_123" },
      { type: "text_delta", text: "Reading file." },
      { type: "tool_call_delta", toolCallId: "toolu_1", name: "read", argsDelta: "" },
      { type: "tool_call_delta", toolCallId: "toolu_1", argsDelta: '{"path":' },
      { type: "tool_call_delta", toolCallId: "toolu_1", argsDelta: '"/workspace/a.ts"}' },
    ]);
    expect(res.stopReason).toBe("tool_use");
    expect(res.content).toEqual([
      { type: "thinking", text: "Step 1.", provider: "anthropic", signature: "sig_abc_123" },
      { type: "text", text: "Reading file." },
      { type: "tool_use", id: "toolu_1", name: "read", input: { path: "/workspace/a.ts" } },
    ]);
    expect(res.usage).toEqual({
      inputTokens: 2000,
      outputTokens: 100,
      cacheReadTokens: 400,
      costMicrosUsd: 7620,
    });
  });
});

it("updates cache counters from cumulative Anthropic message_delta usage and preserves explicit zeros", async () => {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 20 } },
    { type: "message_delta", usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  const reply = await anthropicAdapter.complete(
    { id: "cache", protocol: "anthropic", upstreamModel: "claude-test", apiKey: "test-only" },
    { messages: [] },
    { onDelta() {}, fetchImpl: async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } }) },
  );
  expect(reply.usage).toMatchObject({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 20, outputTokens: 7 });
});
