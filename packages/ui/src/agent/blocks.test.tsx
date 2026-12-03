/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AnsiOutput, Composer, DiffView, ModelPicker } from "./index";
afterEach(cleanup);

it("keeps input controlled and ignores IME composition and Shift+Enter", () => {
  const send = vi.fn(), change = vi.fn(), stop = vi.fn();
  render(<Composer value="  hello  " onChange={change} onSubmit={send} onStop={stop} label="Prompt" submitLabel="Send" stopLabel="Stop" />);
  const input = screen.getByRole("textbox", { name: "Prompt" });
  fireEvent.change(input, { target: { value: "new" } });
  expect(change).toHaveBeenCalledWith("new");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(send).toHaveBeenCalledWith("hello");
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(stop).toHaveBeenCalledOnce();
});

it("categorizes unified diffs and renders log text without HTML or escape sequences", () => {
  const rendered = render(<>
    <DiffView patch={"--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new"} label="Diff" />
    <AnsiOutput text={"\x1b[31m<img>\x1b[0m\x1b[2J done"} label="Output" />
  </>);
  expect(rendered.container.querySelector('[data-diff="add"]')?.textContent).toBe("+new");
  expect(rendered.container.querySelector('[data-diff="file"]')?.textContent).toContain("a/x");
  expect(screen.getByLabelText("Output").textContent).toBe("<img> done");
  expect(rendered.container.querySelector('[data-ansi-tone="1"]')?.textContent).toBe("<img>");
  expect(rendered.container.querySelector("img")).toBeNull();
});

it("emits model selection without mutating application state", () => {
  const select = vi.fn();
  render(<ModelPicker label="Model" value="a" options={[{ id: "a", name: "One" }, { id: "b", name: "Two" }]} onChange={select} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Model" }), { target: { value: "b" } });
  expect(select).toHaveBeenCalledWith("b");
});
