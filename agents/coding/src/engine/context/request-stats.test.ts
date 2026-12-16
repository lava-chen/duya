import { expect, it } from "vitest";
import { estimateRequestTokens } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import { captureRequestContext } from "./request-stats.js";
import { resolveContextBudget } from "./budget.js";

it("accounts for every estimated input token and only reports known model windows", () => {
  const request: ModelCompleteRequest = {
    system: [{ text: "Be accurate." }],
    messages: [{ role: "user", content: [{ type: "text", text: "Show the stats." }] }],
    tools: [
      { name: "read", description: "Read a file", inputSchema: {} },
      { name: "catalog", description: "Search the MCP catalog", inputSchema: {} },
    ],
  };
  const total = estimateRequestTokens(request);
  const stats = captureRequestContext(request, resolveContextBudget({ contextWindow: 200_000 }), total, 1000, name => name === "catalog");
  expect(stats).toMatchObject({ window: 200_000, outputLimit: 1000 });
  expect(stats.mcpTools).toBeGreaterThan(0);
  expect(stats.mcpToolDetails).toEqual([{ name: "catalog", tokens: stats.mcpTools }]);
  const identified = captureRequestContext(request, resolveContextBudget(), total, undefined,
    name => name === "catalog", [], undefined, () => ({ server: "docs", tool: "search" }));
  expect(identified.mcpToolDetails).toEqual([{ name: "catalog", server: "docs", tool: "search", tokens: stats.mcpTools }]);
  expect(stats.messages + stats.system + stats.tools + stats.mcpTools).toBe(total);
  expect(captureRequestContext(request, resolveContextBudget(), total, undefined, () => false)).not.toHaveProperty("window");
});

it("sums every injected MCP definition independently of tool calls", () => {
  const request: ModelCompleteRequest = { messages: [], tools: [
    { name: "one", description: "First", inputSchema: { type: "object" } },
    { name: "two", description: "Second", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  ] };
  const stats = captureRequestContext(request, resolveContextBudget(), estimateRequestTokens(request), undefined, () => true);
  expect(stats.mcpToolDetails).toHaveLength(2);
  expect(stats.mcpToolDetails!.reduce((sum, item) => sum + item.tokens, 0)).toBe(stats.mcpTools);
});

it("attributes live context and attachments without double-counting request totals", () => {
  const request: ModelCompleteRequest = {
    system: [{ text: "Base\n\nRules\n\nSkills\n\nMemory\n\nExtension" }],
    messages: [{ role: "user", content: [
      { type: "text", text: "Inspect this" },
      { type: "blob_ref", uri: "duya-attachment:test", mimeType: "text/plain", bytes: 12 },
      { type: "text", text: "<coding_runtime_update>\nNew workspace notice\n</coding_runtime_update>" },
    ] }],
  };
  const total = estimateRequestTokens(request);
  const stats = captureRequestContext(request, resolveContextBudget(), total, undefined, () => false, [
    { text: "Rules", category: "projectRules" }, { text: "Skills", category: "skills" },
    { text: "Memory", category: "memory" }, { text: "Extension", category: "runtimeContext" },
  ]);
  for (const key of ["projectRules", "skills", "memory", "runtimeContext", "attachments", "conversation"] as const) {
    expect(stats.breakdown?.[key]).toBeGreaterThan(0);
  }
  expect(Object.values(stats.breakdown!).reduce((sum, value) => sum + value, 0)).toBe(total);
});
