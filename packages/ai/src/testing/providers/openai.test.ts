import { describe, expect, it } from "vitest";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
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

const profile: ModelProfileConfig = {
  id: "gpt",
  protocol: "openai",
  upstreamModel: "gpt-4o",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "test-key",
};

describe("openAiAdapter", () => {
  it("streams text, reasoning, and tool_call deltas and computes costMicrosUsd", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> | null = null;
    const deltas: ModelStreamDelta[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"pa' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    };

    const res = await openAiAdapter.complete(
      profile,
      {
        system: "Be concise.",
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "prev_1", name: "read", input: { path: "x" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolUseId: "prev_1", ok: true, content: "ok" }],
          },
        ],
        tools: [{ name: "read", description: "read file", inputSchema: { type: "object" } }],
      },
      {
        fetchImpl,
        onDelta: (d) => deltas.push(d),
      },
    );

    expect(capturedUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect((capturedBody as Record<string, unknown> & { messages: unknown[] }).messages).toHaveLength(4);
    expect(deltas).toEqual([
      { type: "thinking_delta", text: "think " },
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "tool_call_delta", toolCallId: "call_1", name: "read", argsDelta: '{"pa' },
      { type: "tool_call_delta", toolCallId: "call_1", argsDelta: 'th":"a.ts"}' },
    ]);
    expect(res.stopReason).toBe("tool_use");
    expect(res.content).toEqual([
      { type: "thinking", text: "think ", provider: "openai" },
      { type: "text", text: "Hello" },
      { type: "tool_use", id: "call_1", name: "read", input: { path: "a.ts" } },
    ]);
    expect(res.usage.inputTokens).toBe(1000);
    expect(res.usage.outputTokens).toBe(500);
    expect(res.usage.costMicrosUsd).toBe(7500);
  });

  it("propagates AbortSignal cancellation to fetch", async () => {
    const ac = new AbortController();
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const promise = openAiAdapter.complete(
      profile,
      { messages: [{ role: "user", content: [{ type: "text", text: "wait" }] }] },
      { fetchImpl, signal: ac.signal },
    );
    ac.abort();
    await expect(promise).rejects.toThrow("Aborted");
  });
});
