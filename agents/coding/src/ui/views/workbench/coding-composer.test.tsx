/** @vitest-environment jsdom */
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CodingComposer } from "./coding-composer";

afterEach(cleanup);

it("moves multiline drafts above the controls without remounting the editor", () => {
  const onSubmit = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState("");
    return <CodingComposer value={draft} onChange={setDraft} onSubmit={onSubmit}
      label="Draft" submitLabel="Send" leading={<button type="button">Add</button>} />;
  }
  render(<Harness />);
  const field = screen.getByRole("textbox", { name: "Draft" });
  field.focus();
  fireEvent.change(field, { target: { value: "first\nsecond" } });
  expect(field.closest("form")?.dataset.variant).toBe("multiline");
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(field);
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "first" } });
  expect(field.closest("form")?.dataset.variant).toBe("compact");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith("first");
});

it("distinguishes account grants from the per-chat app switch", () => {
  const refresh = vi.fn(), toggle = vi.fn(), attach = vi.fn();
  const app = { mounted: true, toolNames: ["get_me"] };
  render(<CodingComposer value="" onChange={vi.fn()} onSubmit={vi.fn()} label="Draft" submitLabel="Send"
    structured={{ draft: { text: "", mentions: [] }, onChange: vi.fn(), onSubmit: vi.fn(),
      sources: [], commands: [], selectCommand: vi.fn(), zh: false }}
    contextMenu={{ mcp: { refresh, toggle, attach, services: [
      { ...app, id: "duya-connection-a", displayName: "GitHub A", sessionDisabled: true },
      { ...app, id: "duya-connection-b", displayName: "GitHub B", unavailable: true },
    ] } }} />);
  fireEvent.click(screen.getByRole("button", { name: "Add context" }));
  fireEvent.click(screen.getByText("Apps and MCP"));
  expect(refresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("switch", { name: "Use in this chat GitHub A" }));
  expect(toggle).toHaveBeenCalledExactlyOnceWith("duya-connection-a", true);
  expect(screen.getAllByRole("switch")).toHaveLength(1);
  fireEvent.click(screen.getByText("Add to this chat"));
  expect(attach).toHaveBeenCalledExactlyOnceWith("duya-connection-b");
});
