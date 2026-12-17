import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "../../providers/anthropic/messages.js";
import { openAiAdapter } from "../../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../../providers/openai/responses.js";
import type { ModelAdapter } from "../../providers/shared/adapter.js";

describe("image and tool options", () => {
  const image = "data:image/png;base64,aGVsbG8=";
  for (const [name, adapter] of [["chat", openAiAdapter], ["responses", openAiResponsesAdapter], ["anthropic", anthropicAdapter]] as Array<[string, ModelAdapter]>) {
    it(`encodes ordered images and tool controls for ${name}`, async () => {
      let body: Record<string, any> = {};
      await adapter.complete(
        { id: "test", protocol: name === "anthropic" ? "anthropic" : "openai", upstreamModel: "test" },
        { messages: [{ role: "user", content: [{ type: "text", text: "Look" }, { type: "image", url: image }, { type: "text", text: "Here" }] }], tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, strict: true }], toolChoice: { name: "read" }, parallelToolCalls: false },
        { fetchImpl: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return Response.json(name === "chat" ? { choices: [{ message: { content: "ok" } }] } : name === "responses" ? { status: "completed", output: [] } : { content: [] });
        } },
      );
      const parts = name === "responses" ? body.input[0].content : body.messages[0].content;
      expect(parts.map((part: { type: string }) => part.type)).toEqual(name === "chat" ? ["text", "image_url", "text"] : name === "responses" ? ["input_text", "input_image", "input_text"] : ["text", "image", "text"]);
      if (name === "anthropic") {
        expect(parts[1].source).toEqual({ type: "base64", media_type: "image/png", data: "aGVsbG8=" });
        expect(body.tool_choice).toEqual({ type: "tool", name: "read", disable_parallel_tool_use: true });
      } else {
        expect(body.parallel_tool_calls).toBe(false);
      }
      expect(name === "chat" ? body.tools[0].function.strict : body.tools[0].strict).toBe(true);
    });
  }
  it("rejects local image paths before sending a request", async () => {
    let called = false;
    await expect(openAiAdapter.complete({ id: "x", protocol: "openai", upstreamModel: "x" }, { messages: [{ role: "user", content: [{ type: "image", url: "/tmp/image.png" }] }] }, { fetchImpl: async () => { called = true; return new Response(); } })).rejects.toMatchObject({ code: "invalid_request" });
    expect(called).toBe(false);
  });
  it("sends an image blob reference and rejects unsupported references", async () => {
    let body: Record<string, any> = {};
    const profile = { id: "test", protocol: "openai" as const, upstreamModel: "test" };
    await openAiAdapter.complete(profile, { messages: [{ role: "user", content: [{ type: "blob_ref", uri: "https://example.com/image.png", mimeType: "image/png" }] }] }, {
      fetchImpl: async (_url, init) => { body = JSON.parse(String(init?.body)); return Response.json({ choices: [] }); },
    });
    expect(body.messages[0].content[0]).toEqual({ type: "image_url", image_url: { url: "https://example.com/image.png" } });
    await expect(openAiAdapter.complete(profile, { messages: [{ role: "user", content: [{ type: "blob_ref", uri: "blob:local", mimeType: "application/pdf" }] }] })).rejects.toMatchObject({ code: "invalid_request" });
  });
  it("preserves Responses message phase and response id for later turns", async () => {
    let body: Record<string, any> = {};
    const result = await openAiResponsesAdapter.complete(
      { id: "test", protocol: "openai", upstreamModel: "test" },
      { messages: [{ role: "assistant", content: [{ type: "text", text: "Working", phase: "commentary" }] }], providerOptions: { store: true } },
      { fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ id: "resp_123", status: "completed", output: [{ type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Done" }] }] });
      } },
    );
    expect(body.store).toBe(true);
    expect(body.input[0].phase).toBe("commentary");
    expect(result.responseId).toBe("resp_123");
    expect(result.content).toEqual([{ type: "text", text: "Done", phase: "final_answer" }]);
  });
});
