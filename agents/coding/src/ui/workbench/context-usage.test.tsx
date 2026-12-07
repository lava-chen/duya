/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { latestRequestContext } from "../../presentation/context-usage";
import { ContextUsageDetails, McpInventoryContext, observedRuleFiles } from "./context-usage";

afterEach(cleanup);

it("uses the full window for flat category totals and expands only detail lists", async () => {
  const usage = latestRequestContext([{
    actor_id: "actor", entry_id: "turn", parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn",
      codingContext: { messages: 2_000, mcpTools: 1_000, tools: 500, system: 500, window: 10_000, inputLimit: 8_000 } },
  }]);
  const load = vi.fn(async () => [{ id: "docs", toolNames: ["search", "read"] }]);
  render(<McpInventoryContext.Provider value={load}>
    <ContextUsageDetails usage={usage} locale="en-US" ruleFiles={["/workspace/src/AGENTS.md"]} />
  </McpInventoryContext.Provider>);
  const mcp = screen.getByText("MCP tool definitions");
  expect(mcp.closest("div")?.textContent).toContain("10%");
  expect(mcp.querySelector('[data-category="mcpTools"]')).toBeTruthy();
  expect(mcp.closest("details")).toBeNull();
  expect(screen.getByText("Available input space").closest("div")?.textContent).toContain("40%");
  expect(screen.getByText("Reserved capacity").closest("div")?.textContent).toContain("20%");
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Registered MCP tools"));
  expect(await screen.findByText("docs · search")).toBeTruthy();
  expect(screen.getByText(/not the tools sent in the last request/)).toBeTruthy();
  expect(screen.getByText("/workspace/src/AGENTS.md").closest("details")).toBeTruthy();
});

it("lists only rule paths recorded in trusted runtime notices, not text from a user message", () => {
  const base = { actor_id: "actor", entry_id: "r", parent_id: null, entry_seq: 1, created_at_ms: 1 };
  const notice = (path: string) => `<system-reminder>\nDirectory-scoped instructions loaded from ${path} (override broader project rules for this path):\nRule content\n</system-reminder>`;
  expect(observedRuleFiles([
    { ...base, kind: "coding.runtime_context", data: { notices: [notice("/workspace/AGENTS.md"), notice("/workspace/AGENTS.md")] } },
    { ...base, kind: "conversation.user_msg", data: { notices: [notice("/untrusted.md")] } },
  ])).toEqual(["/workspace/AGENTS.md"]);
});
