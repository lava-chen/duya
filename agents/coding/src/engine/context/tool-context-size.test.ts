import { describe, expect, it } from "vitest";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import { measureToolContextBreakdown } from "./tool-context-size.js";

describe("measureToolContextBreakdown", () => {
  it("correlates tool results back to tool_use names and falls back to unknown", () => {
    const messages: ModelCompleteRequest["messages"] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call-1", name: "read_file", input: { path: "src/a.ts" } },
          { type: "tool_use", id: "call-2", name: "grep", input: { query: "你好" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "call-1", ok: true, content: "const x = 1;\n".repeat(10) },
          { type: "tool_result", toolUseId: "call-2", ok: true, content: "hit" },
          { type: "tool_result", toolUseId: "orphan-id", ok: false, content: "missing" },
        ],
      },
    ];

    const breakdown = measureToolContextBreakdown(messages, (text) => Math.ceil(text.length / 4));

    const expectedReadArgs = Buffer.byteLength(JSON.stringify({ path: "src/a.ts" }), "utf8");
    const expectedReadRes = Buffer.byteLength("const x = 1;\n".repeat(10), "utf8");
    const expectedGrepArgs = Buffer.byteLength(JSON.stringify({ query: "你好" }), "utf8");
    const expectedGrepRes = Buffer.byteLength("hit", "utf8");
    const expectedUnknownRes = Buffer.byteLength("missing", "utf8");

    expect(breakdown.itemCount).toBe(5);
    expect(breakdown.argumentBytes).toBe(expectedReadArgs + expectedGrepArgs);
    expect(breakdown.resultBytes).toBe(expectedReadRes + expectedGrepRes + expectedUnknownRes);
    expect(breakdown.argumentTokens).toBeDefined();
    expect(breakdown.resultTokens).toBeDefined();

    // Sorted descending by total bytes.
    expect(breakdown.tools.map((t) => t.toolName)).toEqual(["read_file", "grep", "unknown"]);
    expect(breakdown.tools[0]).toMatchObject({
      toolName: "read_file",
      argumentBytes: expectedReadArgs,
      resultBytes: expectedReadRes,
      itemCount: 2,
    });
    expect(breakdown.tools[2]).toMatchObject({
      toolName: "unknown",
      argumentBytes: 0,
      resultBytes: expectedUnknownRes,
      itemCount: 1,
    });
    expect(breakdown.largest).toMatchObject({
      kind: "result",
      toolName: "read_file",
      bytes: expectedReadRes,
    });
    expect(breakdown.largest?.tokens).toBeDefined();
  });

  it("omits token counts when no estimator is supplied", () => {
    const messages: ModelCompleteRequest["messages"] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "ls -la" } }],
      },
    ];
    const breakdown = measureToolContextBreakdown(messages);
    expect(breakdown.argumentBytes).toBe(Buffer.byteLength(JSON.stringify({ command: "ls -la" }), "utf8"));
    expect(breakdown.argumentTokens).toBeUndefined();
    expect(breakdown.resultTokens).toBeUndefined();
    expect(breakdown.tools[0]).not.toHaveProperty("argumentTokens");
    expect(breakdown.largest).toEqual({
      kind: "arguments",
      toolName: "bash",
      bytes: breakdown.argumentBytes,
    });
  });

  it("fails open on unserializable arguments and retains readable byte counts", () => {
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;

    const messages: ModelCompleteRequest["messages"] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c-bad", name: "broken", input: cyclic },
          { type: "tool_use", id: "c-ok", name: "good", input: { a: 1 } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "c-bad", ok: true, content: "recovered" }],
      },
    ];

    const breakdown = measureToolContextBreakdown(messages, (t) => t.length);
    expect(breakdown.itemCount).toBe(3);
    expect(breakdown.argumentBytes).toBe(Buffer.byteLength(JSON.stringify({ a: 1 }), "utf8"));
    expect(breakdown.resultBytes).toBe(Buffer.byteLength("recovered", "utf8"));
    expect(breakdown.argumentTokens).toBeUndefined();
    expect(breakdown.resultTokens).toBe("recovered".length);

    const broken = breakdown.tools.find((t) => t.toolName === "broken");
    expect(broken).toMatchObject({ argumentBytes: 0, resultBytes: 9, itemCount: 2 });
    expect(broken).not.toHaveProperty("argumentTokens");
    expect(broken?.resultTokens).toBe(9);
  });

  it("fails open on a throwing estimator while keeping byte counts", () => {
    const messages: ModelCompleteRequest["messages"] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "write", input: { text: "hello" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "c1", ok: true, content: "done" }],
      },
    ];

    const breakdown = measureToolContextBreakdown(messages, (text) => {
      if (text.includes("hello")) throw new Error("tokenizer boom");
      return text.length;
    });

    expect(breakdown.argumentBytes).toBe(Buffer.byteLength(JSON.stringify({ text: "hello" }), "utf8"));
    expect(breakdown.resultBytes).toBe(4);
    expect(breakdown.argumentTokens).toBeUndefined();
    expect(breakdown.resultTokens).toBe(4);
    expect(breakdown.largest).toEqual({
      kind: "arguments",
      toolName: "write",
      bytes: breakdown.argumentBytes,
    });
  });

  it("returns zeroes and no largest item for empty input", () => {
    const breakdown = measureToolContextBreakdown([]);
    expect(breakdown).toEqual({
      argumentBytes: 0,
      resultBytes: 0,
      itemCount: 0,
      tools: [],
    });
  });
});
