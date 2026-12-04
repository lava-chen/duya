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
  expect(stats.messages + stats.system + stats.tools + stats.mcpTools).toBe(total);
  expect(captureRequestContext(request, resolveContextBudget(), total, undefined, () => false)).not.toHaveProperty("window");
});
