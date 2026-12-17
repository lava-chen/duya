/** @vitest-environment jsdom */
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PaneResizeHandle, SplitPane, TabBar, TreeView } from "./index";

afterEach(cleanup);

it("navigates visible files without opening them and keeps context-menu shortcuts", () => {
  const select = vi.fn();
  const menu = vi.fn();
  function Files() {
    const [expanded, setExpanded] = useState<string[]>([]);
    return <TreeView items={[
      { id: "folder", label: "Folder", children: [{ id: "file", label: "File" }] },
      { id: "other", label: "Other" },
    ]} expanded={expanded} onToggle={id => setExpanded(expanded.length ? [] : [id])}
      onSelect={select} onItemMenu={menu} />;
  }
  render(<Files />);
  const folder = screen.getByText("Folder");
  const other = screen.getByText("Other");
  folder.focus();
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  press("ArrowDown");
  expect(document.activeElement).toBe(other);
  press("Home");
  expect(document.activeElement).toBe(folder);
  press("ArrowRight");
  press("ArrowRight");
  const file = screen.getByText("File");
  expect(document.activeElement).toBe(file);
  fireEvent.keyDown(file, { key: "F10", shiftKey: true });
  expect(menu).toHaveBeenCalledWith("file", expect.any(Number), expect.any(Number), file);
  press("End");
  expect(document.activeElement).toBe(other);
  press("ArrowUp");
  expect(document.activeElement).toBe(file);
  press("ArrowLeft");
  expect(document.activeElement).toBe(folder);
  press("ArrowLeft");
  expect(screen.queryByText("File")).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it("does not intercept window shortcuts or reselect the only available tab", () => {
  const select = vi.fn();
  render(<TabBar label="Views" selected="one" onSelect={select}
    items={[{ id: "one", label: "One" }, { id: "two", label: "Two", disabled: true }]} />);
  const tab = screen.getByText("One");
  expect(fireEvent.keyDown(tab, { key: "ArrowLeft", altKey: true })).toBe(true);
  fireEvent.keyDown(tab, { key: "ArrowRight" });
  expect(select).not.toHaveBeenCalled();
});

function drag(handle: HTMLElement, x: number, target: number) {
  Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true });
  fireEvent(handle, new MouseEvent("pointerdown", { bubbles: true, clientX: x }));
  fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: target }));
}

it("measures split ratios from the available width, not the edge of the grip", () => {
  const change = vi.fn();
  render(<SplitPane primary="Main" secondary="Panel" label="Resize" value={50} onChange={change} />);
  const handle = screen.getByRole("separator");
  handle.parentElement!.getBoundingClientRect = () => new DOMRect(100, 0, 408, 200);
  handle.getBoundingClientRect = () => new DOMRect(300, 0, 8, 200);
  drag(handle, 307, 347);
  expect(change).toHaveBeenLastCalledWith(60);
  handle.style.direction = "rtl";
  drag(handle, 307, 347);
  expect(change).toHaveBeenLastCalledWith(40);
});

it("resizes the end drawer without jumping on pickup, with Home restoring its default", () => {
  const change = vi.fn();
  const bounds = { current: document.createElement("div") };
  bounds.current.getBoundingClientRect = () => new DOMRect(100, 0, 800, 200);
  render(<PaneResizeHandle label="Drawer" side="end" bounds={bounds} onResize={change} />);
  const handle = screen.getByRole("separator");
  handle.getBoundingClientRect = () => new DOMRect(596, 0, 8, 200);
  drag(handle, 597, 577);
  expect(change).toHaveBeenLastCalledWith(320);
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  expect(change).toHaveBeenLastCalledWith(332);
  fireEvent.keyDown(handle, { key: "Home" });
  expect(change).toHaveBeenLastCalledWith(undefined);
});
