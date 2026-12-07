/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { latestRequestContext } from "../../presentation/context-usage";
import { ContextUsageDetails } from "./context-usage";

afterEach(cleanup);

it("uses the full window for breakdown shares and does not invent per-tool counts", () => {
  const usage = latestRequestContext([{
    actor_id: "actor", entry_id: "turn", parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn",
      codingContext: { messages: 2_000, mcpTools: 1_000, tools: 500, system: 500, window: 10_000, inputLimit: 8_000 } },
  }]);
  render(<ContextUsageDetails usage={usage} locale="en-US" />);
  const mcp = screen.getByText("MCP tool definitions").closest("summary")!;
  expect(mcp.textContent).toContain("10%");
  expect(mcp.querySelector('[data-category="mcpTools"]')).toBeTruthy();
  fireEvent.click(mcp);
  expect(mcp.closest("details")?.open).toBe(true);
  expect(screen.getByText(/MCP definitions sent with the last request/)).toBeTruthy();
  expect(screen.getByText("Available input space").closest("summary")?.textContent).toContain("40%");
  expect(screen.getByText("Reserved capacity").closest("summary")?.textContent).toContain("20%");
});
