import { describe, expect, it } from "vitest";
import { openAiResponsesAdapter, resolveResponsesUrl } from "../../providers/openai/responses.js";
import type { ModelProfileConfig } from "../../catalog/legacy.js";
import type { ModelStreamDelta } from "../../core/schema.js";

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("openAiResponsesAdapter", () => {
  it.each(["json", "sse"] as const)("distinguishes genuine output limits from other incomplete %s responses", async format => {
    function run(reason: string | undefined) {
      const profile: ModelProfileConfig = { id:"test",protocol:"openai",upstreamModel:"gpt-5.2",apiKey:"fixture" };
      const item = { type:"function_call", id:"item", call_id:"fake", name:"write", arguments:'{"path":"file"}' };
      const response = { status:"incomplete", output:[item], incomplete_details:{reason} };
      return openAiResponsesAdapter.complete(profile, {messages:[]}, {
        fetchImpl: async () => format === "json" ? Response.json(response) : sseResponse([
          `data: ${JSON.stringify({type:"response.output_item.added", output_index:0, item})}\n\n`,
          `data: ${JSON.stringify({type:"response.incomplete", response})}\n\n`,
        ]),
      });
    }
    await expect(run("max_output_tokens")).resolves.toMatchObject({stopReason:"max_tokens"});
    await expect(run("content_filter")).rejects.toMatchObject({code:"protocol_error",retryable:false});
    await expect(run(undefined)).rejects.toMatchObject({code:"protocol_error",retryable:false});
  });

  it("returns and cancels the stream after response.completed without waiting for EOF", async () => {
    const profile: ModelProfileConfig = { id: "test", protocol: "openai", upstreamModel: "gpt-5.2", apiKey: "fixture" };
    let cancelled = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg" } },
          { type: "response.output_text.delta", output_index: 0, delta: "done" },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2 } } },
        ];
        value.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
      },
      cancel() { cancelled = true; },
    });
    // Bound the reproduction if the adapter incorrectly waits for transport closure.
    const rescue = setTimeout(() => { if (!cancelled) controller?.close(); }, 150);
    try {
      const result = await openAiResponsesAdapter.complete(profile, { messages: [] }, {
        fetchImpl: async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
      });
      expect(result.content).toEqual([{ type: "text", text: "done" }]);
      expect(result.usage.outputTokens).toBe(2);
      expect(cancelled).toBe(true);
    } finally { clearTimeout(rescue); }
  });

  it("resolves standard OpenAI and Codex Responses endpoints", () => {
    expect(resolveResponsesUrl(undefined)).toBe("https://api.openai.com/v1/responses");
    expect(resolveResponsesUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/responses");
    expect(resolveResponsesUrl("https://chatgpt.com/backend-api")).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    );
    expect(resolveResponsesUrl("https://chatgpt.com/backend-api/codex/responses")).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    );
  });

  it("streams reasoning, text, and tool_call deltas from Responses SSE and normalizes cached input usage", async () => {
    const profile: ModelProfileConfig = {
      id: "codex",
      protocol: "openai",
      upstreamModel: "gpt-6.2-sol",
      baseUrl: "https://chatgpt.com/backend-api",
      apiKey: "codex-token",
    };

    let capturedUrl = "";
    let capturedHeaders: Headers | undefined;
    let capturedBody: Record<string, unknown> | null = null;
    const deltas: ModelStreamDelta[] = [];

    const res = await openAiResponsesAdapter.complete(
      profile,
      {
        system: "Be concise.",
        messages: [
          { role: "user", content: [{ type: "text", text: "check file" }] },
          {
            role: "assistant",
            content: [
              {
                type: "thinking",
                text: "prior thought",
                signature: JSON.stringify({ type: "reasoning", id: "rs_prev", summary: [] }),
              },
              { type: "tool_use", id: "call_0|fc_0", name: "read", input: { path: "old.ts" } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolUseId: "call_0|fc_0", ok: true, content: "old content" }],
          },
        ],
        tools: [
          {
            name: "read",
            description: "Read file",
            inputSchema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      },
      {
        estimateCost: false,
        onDelta: (d) => deltas.push(d),
        fetchImpl: async (url, init) => {
          capturedUrl = String(url);
          capturedHeaders = new Headers(init?.headers);
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return sseResponse([
            `data: ${JSON.stringify({
              type: "response.output_item.added",
              output_index: 0,
              item: { type: "reasoning", id: "rs_1", summary: [] },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.reasoning_summary_text.delta",
              output_index: 0,
              delta: "Thinking...",
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "reasoning",
                id: "rs_1",
                summary: [{ type: "summary_text", text: "Thinking..." }],
              },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "message", id: "msg_1" },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_text.delta",
              output_index: 1,
              delta: "Reading",
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_text.delta",
              output_index: 1,
              delta: " now.",
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_item.done",
              output_index: 1,
              item: {
                type: "message",
                id: "msg_1",
                content: [{ type: "output_text", text: "Reading now." }],
              },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_item.added",
              output_index: 2,
              item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "read", arguments: "" },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.function_call_arguments.delta",
              output_index: 2,
              delta: '{"path":"a.ts"}',
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.output_item.done",
              output_index: 2,
              item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "read", arguments: '{"path":"a.ts"}' },
            })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.completed",
              response: {
                status: "completed",
                output: [
                  {
                    type: "reasoning",
                    id: "rs_1",
                    encrypted_content: "enc_123",
                    summary: [{ type: "summary_text", text: "Thinking..." }],
                  },
                ],
                usage: {
                  input_tokens: 1500,
                  output_tokens: 200,
                  input_tokens_details: { cached_tokens: 500 },
                  output_tokens_details: { reasoning_tokens: 40 },
                },
              },
            })}\n\n`,
            "data: [DONE]\n\n",
          ]);
        },
      },
    );

    expect(capturedUrl).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(capturedHeaders?.get("openai-beta")).toBe("responses=experimental");
    const input = (capturedBody as { input: Array<Record<string, unknown>> }).input;
    expect(input[0]).toEqual({ role: "developer", content: "Be concise." });
    expect(input[2]).toEqual({ type: "reasoning", id: "rs_prev", summary: [] });
    expect(input[4]).toEqual({ type: "function_call_output", call_id: "call_0", output: "old content" });

    expect(deltas).toEqual([
      { type: "thinking_delta", text: "Thinking..." },
      { type: "text_delta", text: "Reading" },
      { type: "text_delta", text: " now." },
      { type: "tool_call_delta", toolCallId: "call_2|fc_2", name: "read", argsDelta: "" },
      { type: "tool_call_delta", toolCallId: "call_2|fc_2", argsDelta: '{"path":"a.ts"}' },
    ]);

    expect(res.stopReason).toBe("tool_use");
    expect(res.content).toHaveLength(3);
    expect(res.content[0]).toMatchObject({
      type: "thinking",
      text: "Thinking...",
    });
    expect(JSON.parse((res.content[0] as { signature: string }).signature)).toMatchObject({
      id: "rs_1",
      encrypted_content: "enc_123",
    });
    expect(res.content[1]).toEqual({ type: "text", text: "Reading now." });
    expect(res.content[2]).toEqual({
      type: "tool_use",
      id: "call_2|fc_2",
      name: "read",
      input: { path: "a.ts" },
    });
    expect(res.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      reasoningTokens: 40,
    });
  });

  it("maps HTTP 401 and SSE error events into AIError", async () => {
    const profile: ModelProfileConfig = {
      id: "default",
      protocol: "openai",
      upstreamModel: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "bad-key",
    };

    await expect(
      openAiResponsesAdapter.complete(
        profile,
        { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
        { fetchImpl: async () => new Response("nope", { status: 401 }) },
      ),
    ).rejects.toMatchObject({ code: "auth_invalid", status: 401 });

    await expect(
      openAiResponsesAdapter.complete(
        profile,
        { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
        {
          fetchImpl: async () =>
            sseResponse([
              `data: ${JSON.stringify({ type: "error", code: "rate_limit_exceeded", message: "slow down" })}\n\n`,
            ]),
        },
      ),
    ).rejects.toMatchObject({ code: "rate_limited", retryable: true });
  });
});
