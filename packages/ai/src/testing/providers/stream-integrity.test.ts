import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../../providers/openai/responses.js";
import type { ModelAdapter } from "../../providers/shared/adapter.js";

const request = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] };

describe("stream integrity", () => {
  for (const [name, adapter, chunk] of [
    ["chat", openAiAdapter, { choices: [{ delta: { content: "partial" } }] }],
    ["responses", openAiResponsesAdapter, { type: "response.output_item.added", output_index: 0, item: { type: "message" } }],
    ["anthropic", anthropicAdapter, { type: "message_start", message: {} }],
  ] as Array<[string, ModelAdapter, object]>) {
    it(`rejects a truncated ${name} stream`, async () => {
      await expect(adapter.complete(
        { id: "test", protocol: name === "anthropic" ? "anthropic" : "openai", upstreamModel: "test" }, request,
        { fetchImpl: async () => new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } }) },
      )).rejects.toMatchObject({ code: "protocol_error" });
    });
  }

  it("preserves completed native tool items for replay", async () => {
    const item = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "weather" } };
    let body: Record<string, unknown> = {};
    const result = await openAiResponsesAdapter.complete(
      { id: "test", protocol: "openai", upstreamModel: "test" },
      { ...request, providerOptions: { responsesTools: [{ type: "web_search" }] } },
      { fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { status: "completed", output: [item] } },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      } },
    );
    expect(body.tools).toEqual([{ type: "web_search" }]);
    expect(result.content).toEqual([{ type: "opaque", provider: "openai-responses", payload: item }]);
  });
  it("preserves streamed Anthropic server tool blocks", async () => {
    const events = [
      { type: "message_start", message: {} },
      { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"weather"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
    const result = await anthropicAdapter.complete(
      { id: "test", protocol: "anthropic", upstreamModel: "test" }, request,
      { fetchImpl: async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }) },
    );
    expect(result.content).toEqual([{ type: "opaque", provider: "anthropic", payload: { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "weather" } } }]);
  });
});
