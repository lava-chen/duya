/** @vitest-environment jsdom */
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SplitPane, TabBar, TreeView } from "./index";
afterEach(cleanup);

it("resizes a controlled split with the keyboard", () => {
  function Layout() {
    const [value, set] = useState(65);
    return <SplitPane value={value} onChange={set} label="Workspace" primary="Main" secondary="Panel" max={80} />;
  }
  render(<Layout />);
  const separator = screen.getByRole("separator", { name: "Workspace" });
  fireEvent.keyDown(separator, { key: "ArrowLeft" });
  expect(separator.getAttribute("aria-valuenow")).toBe("60");
  fireEvent.keyDown(separator, { key: "End" });
  expect(separator.getAttribute("aria-valuenow")).toBe("80");
});

it("switches tabs with the keyboard and skips disabled targets", () => {
  function Tabs() {
    const [tab, set] = useState("one");
    return <TabBar label="Views" selected={tab} onSelect={set}
      items={[{ id: "one", label: "One" }, { id: "two", label: "Two", disabled: true }, { id: "three", label: "Three" }]} />;
  }
  render(<Tabs />);
  fireEvent.keyDown(screen.getByRole("tab", { name: "One" }), { key: "ArrowRight" });
  const next = screen.getByRole("tab", { name: "Three" });
  expect(next.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(next);
});

it("expands controlled groups and selects leaves", () => {
  const select = vi.fn();
  function Tree() {
    const [expanded, set] = useState<string[]>([]);
    return <TreeView items={[{ id: "folder", label: "Folder", children: [{ id: "a", label: "A" }] }]}
      expanded={expanded} onToggle={id => set(open => open.includes(id) ? [] : [id])} onSelect={select} />;
  }
  render(<Tree />);
  expect(screen.queryByRole("button", { name: "A" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Folder" }));
  fireEvent.click(screen.getByRole("button", { name: "A" }));
  expect(select).toHaveBeenCalledWith("a");
});
