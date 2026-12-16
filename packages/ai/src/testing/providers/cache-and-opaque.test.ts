import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import type { ModelCompleteRequest } from "../../core/schema.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../../providers/openai/responses.js";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("@duya/ai cache hints, thinking.provider, and opaque escape hatches", () => {
  it("translates SystemPart[], tool cacheHint, message cacheHint, and guards cross-provider thinking/opaque in Anthropic", async () => {
    let sentBody: Record<string, unknown> | null = null;
    const fetchImpl: typeof fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        content: [
          { type: "thinking", thinking: "hmm", signature: "sig_anthropic_1" },
          { type: "text", text: "done" },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    };

    const res = await anthropicAdapter.complete(
      { id: "default", protocol: "anthropic", upstreamModel: "claude-sonnet-4-20250514", apiKey: "k" },
      {
        system: [
          { text: "Pinned rules", cacheHint: "prefix_boundary" },
          { text: "Dynamic tail" },
        ],
        tools: [
          { name: "read", description: "read file", inputSchema: { type: "object" } },
          { name: "edit", description: "edit file", inputSchema: { type: "object" }, cacheHint: "prefix_boundary" },
        ],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", text: "anthropic thought", provider: "anthropic", signature: "sig_a" },
              { type: "thinking", text: "foreign thought", provider: "openai-responses", signature: "{\"type\":\"reasoning\"}" },
              { type: "opaque", provider: "anthropic", payload: { type: "server_tool_use", id: "st_1" } },
              { type: "opaque", provider: "openai-responses", payload: { type: "encrypted_reasoning" } },
              { type: "text", text: "prev reply" },
            ],
            cacheHint: "ephemeral",
          },
          { role: "user", content: [{ type: "text", text: "next" }] },
        ],
      },
      { fetchImpl },
    );

    expect(sentBody).toBeTruthy();
    expect(sentBody!.system).toEqual([
      { type: "text", text: "Pinned rules", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Dynamic tail" },
    ]);
    expect(sentBody!.tools).toEqual([
      { name: "read", description: "read file", input_schema: { type: "object" } },
      {
        name: "edit",
        description: "edit file",
        input_schema: { type: "object" },
        cache_control: { type: "ephemeral" },
      },
    ]);
    const messages = sentBody!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages[0]!.content).toEqual([
      { type: "thinking", thinking: "anthropic thought", signature: "sig_a" },
      { type: "server_tool_use", id: "st_1" },
      { type: "text", text: "prev reply", cache_control: { type: "ephemeral" } },
    ]);
    expect(res.content[0]).toEqual({
      type: "thinking",
      text: "hmm",
      provider: "anthropic",
      signature: "sig_anthropic_1",
    });
  });

  it("caps five layered Anthropic breakpoints without losing the snapshot, rolling tail or static tools", async () => {
    const req: ModelCompleteRequest = {
      system: [
        { text: "Static instructions", cacheHint: "prefix_boundary" },
        { text: "Project rules", cacheHint: "prefix_boundary" },
      ],
      tools: [
        { name: "read", description: "read file", inputSchema: { type: "object" }, cacheHint: "prefix_boundary" },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Snapshot", cacheHint: "prefix_boundary" }] },
        { role: "assistant", cacheHint: "ephemeral", content: [{ type: "text", text: "Cached history" }] },
        { role: "user", content: [{ type: "text", text: "New task" }] },
      ],
    };
    const original = structuredClone(req);
    const bodies: Array<Record<string, unknown>> = [];
    await anthropicAdapter.complete(
      { id: "default", protocol: "anthropic", upstreamModel: "claude-sonnet-4-20250514" },
      req,
      { fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ content: [] });
      } },
    );
    expect(req).toEqual(original);
    const control = { cache_control: { type: "ephemeral" } };
    expect(bodies[0]).toMatchObject({
      tools: [{ name: "read", ...control }],
      system: [
        { type: "text", text: "Static instructions" },
        { type: "text", text: "Project rules", ...control },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Snapshot", ...control }] },
        { role: "assistant", content: [{ type: "text", text: "Cached history", ...control }] },
        { role: "user", content: [{ type: "text", text: "New task" }] },
      ],
    });
    expect((JSON.stringify(bodies[0]).match(/"cache_control":/g) ?? []).length).toBe(4);
  });

  it("honors the Anthropic limit after transforms while leaving frozen replay blocks intact", async () => {
    const native = Object.freeze({ type: "text", text: "Wire replay" });
    let sent = "";
    await anthropicAdapter.complete(
      { id: "default", protocol: "anthropic", upstreamModel: "claude-sonnet-4-20250514" },
      {
        system: [{ text: "System", cacheHint: "prefix_boundary" }],
        tools: [
          { name: "read", description: "read file", inputSchema: { type: "object" }, cacheHint: "prefix_boundary" },
        ],
        messages: [
          { role: "user", content: [{ type: "text", text: "Snapshot", cacheHint: "prefix_boundary" }] },
          { role: "assistant", cacheHint: "ephemeral", content: [{ type: "opaque", provider: "anthropic", payload: native }] },
        ],
      },
      {
        transformBody: (body) => Object.freeze({ ...body, cache_control: Object.freeze({ type: "ephemeral" }) }),
        fetchImpl: async (_url, init) => {
          sent = String(init?.body);
          return jsonResponse({ content: [] });
        },
      },
    );
    expect(native).not.toHaveProperty("cache_control");
    expect((sent.match(/"cache_control":/g) ?? []).length).toBe(4);
    expect(JSON.parse(sent).cache_control).toEqual({ type: "ephemeral" });
  });

  it("drops foreign thinking signatures and opaque blocks cleanly in OpenAI & OpenAI Responses", async () => {
    let sentResponsesBody: Record<string, unknown> | null = null;
    const responsesFetch: typeof fetch = async (_url, init) => {
      sentResponsesBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return jsonResponse({
        output: [
          { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "reasoned" }] },
          { type: "message", content: [{ type: "output_text", text: "ok" }] },
        ],
        status: "completed",
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    };

    const respRes = await openAiResponsesAdapter.complete(
      { id: "default", protocol: "openai", upstreamModel: "o3", apiKey: "k" },
      {
        system: [{ text: "Part A", cacheHint: "prefix_boundary" }, { text: "Part B" }],
        providerOptions: { previousResponseId: "resp_prev_1" },
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", text: "claude thought", provider: "anthropic", signature: "{\"type\":\"reasoning\"}" },
              { type: "thinking", text: "o3 thought", provider: "openai-responses", signature: "{\"type\":\"reasoning\",\"id\":\"rs_old\"}" },
              { type: "opaque", provider: "anthropic", payload: { type: "server_tool_use" } },
              { type: "opaque", provider: "openai-responses", payload: { type: "custom_item", id: "ci_1" } },
              { type: "text", text: "hi" },
            ],
          },
        ],
      },
      { fetchImpl: responsesFetch },
    );

    expect(sentResponsesBody!.previous_response_id).toBe("resp_prev_1");
    const input = sentResponsesBody!.input as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({ role: "developer", content: "Part A\n\nPart B" });
    expect(input.some((item) => item.id === "rs_old")).toBe(true);
    expect(input.some((item) => item.id === "ci_1")).toBe(true);
    expect(input.some((item) => item.type === "server_tool_use")).toBe(false);
    expect(respRes.content[0]).toMatchObject({
      type: "thinking",
      provider: "openai-responses",
      text: "reasoned",
    });

    let sentChatBody: Record<string, unknown> | null = null;
    await openAiAdapter.complete(
      { id: "default", protocol: "openai", upstreamModel: "gpt-4o", apiKey: "k" },
      {
        system: [{ text: "Sys 1", cacheHint: "prefix_boundary" }, { text: "Sys 2" }],
        messages: [{ role: "user", content: [{ type: "text", text: "hello", cacheHint: "ephemeral" }] }],
      },
      {
        fetchImpl: async (_url, init) => {
          sentChatBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return jsonResponse({
            choices: [{ finish_reason: "stop", message: { content: "world" } }],
            usage: { prompt_tokens: 5, completion_tokens: 3 },
          });
        },
      },
    );
    expect((sentChatBody!.messages as Array<Record<string, unknown>>)[0]).toEqual({
      role: "system",
      content: "Sys 1\n\nSys 2",
    });
  });
});
