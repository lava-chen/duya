import { describe, expect, it } from "vitest";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import type { ModelMessage } from "../../core/schema.js";

describe("DeepSeek thinking and tools", () => {
  it("replays DeepSeek reasoning with tools but keeps it out of other providers", async () => {
    const profile = { id: "x", providerId: "deepseek", protocol: "openai" as const, upstreamModel: "deepseek-flash", baseUrl: "https://api.deepseek.com" };
    const messages: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "Read" }] }];
    const tools = [{ name: "read", description: "Read", inputSchema: { type: "object" } }];
    const first = await openAiAdapter.complete(profile, { messages, tools }, { fetchImpl: async () => Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: "", reasoning_content: "plan", tool_calls: [{ id: "call1", type: "function", function: { name: "read", arguments: "{}" } }] } }] }) });
    expect(first.content[0]).toEqual({ type: "thinking", text: "plan", provider: "deepseek" });
    const history: ModelMessage[] = [...messages, { role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", toolUseId: "call1", ok: true, content: "ok" }] }];
    let captured: Record<string, any> = {};
    const fetchImpl: typeof fetch = async (_url, init) => { captured = JSON.parse(String(init?.body)); return Response.json({ choices: [{ finish_reason: "stop", message: { content: "done" } }] }); };
    await openAiAdapter.complete(profile, { messages: history, tools, providerOptions: { thinking: { type: "enabled" }, reasoningEffort: "high" } }, { fetchImpl });
    expect(captured.messages[1]).toMatchObject({ reasoning_content: "plan", tool_calls: [{ id: "call1" }] });
    expect(captured).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "high" });
    await openAiAdapter.complete({ ...profile, providerId: "other", baseUrl: "https://example.com/v1" }, { messages: history, tools }, { fetchImpl });
    expect(captured.messages[1]).not.toHaveProperty("reasoning_content");
  });
});
