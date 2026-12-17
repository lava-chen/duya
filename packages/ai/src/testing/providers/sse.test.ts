import { describe, expect, it } from "vitest";
import { readSseEvents } from "../../transport/sse.js";
import { safeJsonParseObject } from "../../providers/shared/adapter.js";
import { httpError } from "../../core/errors.js";

describe("protocol edge cases", () => {
  it("parses CRLF boundaries even when each byte arrives separately", async () => {
    const bytes = new TextEncoder().encode('data: {"text":"汉字"}\r\n\r\ndata: [DONE]\r\n\r\n');
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    } });
    const events = [];
    for await (const event of readSseEvents(body)) events.push(event.data);
    expect(events).toEqual(['{"text":"汉字"}', '[DONE]']);
  });
  it("rejects broken tool JSON instead of inventing a tool argument", () => {
    expect(() => safeJsonParseObject('{"path":')).toThrow("invalid JSON");
    expect(() => safeJsonParseObject('[]')).toThrow("JSON object");
  });
  it("classifies errors and retains Retry-After without exposing upstream bodies", () => {
    expect(httpError(429, "2")).toMatchObject({ code: "rate_limited", retryable: true, retryAfterMs: 2000 });
    expect(httpError(401)).toMatchObject({ code: "auth_invalid", retryable: false });
  });
});
