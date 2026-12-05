/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommandPalette } from "./command-palette";

afterEach(cleanup);

it("searches titles and workspace paths and executes the highlighted result with Enter", () => {
  const first = vi.fn();
  const second = vi.fn();
  const close = vi.fn();
  render(<CommandPalette title="Commands" search="Search" empty="No results" closeLabel="Close" onClose={close} items={[
    { key: "one", label: "Review PR", icon: "coding", description: "Alpha", keywords: "/home/demo/projects/alpha", run: first },
    { key: "two", label: "Review another PR", icon: "coding", description: "Alpha", run: second },
  ]} />);
  const input = screen.getByRole("combobox", { name: "Search" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("Review another PR");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(second).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { value: "projects review" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(first).toHaveBeenCalledOnce();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});
