/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Menu, MenuItem, MenuSearch, MenuSubmenu } from "./menu";
import { Tooltip } from "./tooltip";

afterEach(cleanup);

it("keeps search editing and IME keys local, but lets arrows enter the enabled rows", async () => {
  render(<Menu label="Models">
    <MenuSearch label="Filter" value="model" onChange={() => {}} />
    <MenuItem disabled>Disabled</MenuItem>
    <MenuItem checked>First</MenuItem>
    <MenuItem>Last</MenuItem>
  </Menu>);
  fireEvent.click(screen.getByRole("button", { name: "Models" }));
  const input = await screen.findByRole("searchbox");
  input.focus();
  for (const init of [{ key: "Home" }, { key: "End", shiftKey: true }, { key: "ArrowDown", isComposing: true }]) {
    expect(fireEvent.keyDown(input, init)).toBe(true);
    expect(document.activeElement).toBe(input);
  }
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const first = screen.getByRole("menuitemcheckbox", { name: "First" });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: "End" });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Last" }));
});

it.each([false, true])("notifies the owner once when choosing an action (nested: %s)", async nested => {
  const onOpenChange = vi.fn();
  const action = <MenuItem>Apply</MenuItem>;
  render(<Menu label="Actions" onOpenChange={onOpenChange}>
    <MenuItem keepOpen checked>Keep</MenuItem>
    {nested ? <MenuSubmenu label="More">{action}</MenuSubmenu> : action}
  </Menu>);
  fireEvent.click(screen.getByRole("button", { name: "Actions" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Keep" }));
  expect(onOpenChange.mock.calls).toEqual([[true]]);
  if (nested) fireEvent.keyDown(screen.getByRole("menuitem", { name: "More" }), { key: "ArrowRight" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Apply" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
});

it("keeps keyboard tooltips in the active dialog's top layer", async () => {
  render(<div data-duya-shell><dialog open>
    <Tooltip text="Keyboard hint">{id => <button aria-describedby={id}>Hint</button>}</Tooltip>
  </dialog></div>);
  const trigger = screen.getByRole("button", { name: "Hint" });
  fireEvent.focus(trigger);
  const tip = await screen.findByRole("tooltip");
  expect(tip.closest("dialog")).toBe(screen.getByRole("dialog"));
  expect(trigger.getAttribute("aria-describedby")).toBe(tip.id);
});
