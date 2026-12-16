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
  expect((await screen.findByText("docs · search")).getAttribute("title")).toBe("docs · search");
  expect(screen.getAllByLabelText("Token usage unavailable")).toHaveLength(2);
  expect(screen.getByText(/not the tools sent in the last request/)).toBeTruthy();
  expect(screen.getByText("/workspace/src/AGENTS.md").closest("details")).toBeTruthy();
});

it("shows the exact request's injected MCP definitions even if none was called", async () => {
  const usage = latestRequestContext([{
    actor_id: "actor", entry_id: "turn", parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn",
      codingContext: { messages: 200, mcpTools: 123, tools: 10, system: 10, window: 10_000, inputLimit: 8_000,
        mcpToolDetails: [{ name: "alias", server: "docs", tool: "search_docs", tokens: 123 }] } },
  }]);
  const load = vi.fn(async () => [{ id: "other", toolNames: ["not_injected"] }]);
  render(<McpInventoryContext.Provider value={load}>
    <ContextUsageDetails usage={usage} locale="en" compactView registeredTools={1} />
  </McpInventoryContext.Provider>);
  fireEvent.click(screen.getByRole("button", { name: "MCP tools" }));
  expect(screen.getByText("docs · search_docs")).toBeTruthy();
  expect(screen.getByTitle("Estimated tokens").textContent).toBe("123");
  expect(screen.queryByText("other · not_injected")).toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it("lists only rule paths recorded in trusted runtime notices, not text from a user message", () => {
  const base = { actor_id: "actor", entry_id: "r", parent_id: null, entry_seq: 1, created_at_ms: 1 };
  const notice = (path: string) => `<system-reminder>\nDirectory-scoped instructions loaded from ${path} (override broader project rules for this path):\nRule content\n</system-reminder>`;
  expect(observedRuleFiles([
    { ...base, kind: "coding.runtime_context", data: { notices: [notice("/workspace/AGENTS.md"), notice("/workspace/AGENTS.md")] } },
    { ...base, kind: "conversation.user_msg", data: { notices: [notice("/untrusted.md")] } },
  ])).toEqual(["/workspace/AGENTS.md"]);
});


it("lets the compact MCP breakdown open its inventory and omits the action for zero tools", async () => {
  const usage = latestRequestContext([{
    actor_id: "actor", entry_id: "turn", parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn",
      codingContext: { messages: 2_000, mcpTools: 1_000, tools: 500, system: 500, window: 10_000, inputLimit: 8_000 } },
  }]);
  const load = vi.fn(async () => [{ id: "docs", toolNames: ["read"] }]);
  const view = (registeredTools: number) => <McpInventoryContext.Provider value={load}>
    <ContextUsageDetails usage={usage} locale="en" compactView registeredTools={registeredTools} />
  </McpInventoryContext.Provider>;
  const { rerender } = render(view(1));
  fireEvent.click(screen.getByRole("button", { name: "MCP tools" }));
  expect(await screen.findByText("docs · read")).toBeTruthy();
  expect(screen.getByRole("button", { name: "MCP tools" }).getAttribute("aria-expanded")).toBe("true");
  rerender(view(0));
  expect(screen.queryByRole("button", { name: "MCP tools" })).toBeNull();
  expect(screen.queryByText("Registered MCP tools")).toBeNull();
});
