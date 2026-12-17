/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Select, Switch } from "@duya/ui/primitives";
import { SettingsRow } from "@duya/ui/settings";

afterEach(cleanup);

it("exposes the relevant row guidance on each focused control without changing its label", () => {
  render(<>
    <SettingsRow title="Read personal memory" description="New sessions can use published memory."
      control={<Switch aria-label="Read personal memory" />} />
    <SettingsRow title={<label htmlFor="title-model">Title model</label>} description="Only the first excerpt is sent."
      control={<Select id="title-model"><option>Auto</option></Select>} />
  </>);
  expect(screen.getByRole("switch", { name: "Read personal memory", description: "New sessions can use published memory." })).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Title model", description: "Only the first excerpt is sent." })).toBeTruthy();
});

it("preserves caller-provided descriptions when row guidance changes or disappears", () => {
  const row = (description?: string) => <>
    <p id="hint">Private.</p>
    <SettingsRow title="Scope" description={description} control={<input aria-label="Scope" aria-describedby="hint" />} />
  </>;
  const { rerender } = render(row("Read only."));
  const field = screen.getByRole("textbox", { description: "Private. Read only." });
  field.focus();
  rerender(row("Write allowed."));
  expect(screen.getByRole("textbox", { description: "Private. Write allowed." })).toBe(field);
  rerender(row());
  expect(document.activeElement).toBe(field);
  expect(field.getAttribute("aria-describedby")).toBe("hint");
});

it("does not inject properties into arbitrary plug-in widgets", () => {
  const Widget = (props: React.AriaAttributes) => <button {...props}>Configure</button>;
  render(<SettingsRow title="Model" description="Choose a model." control={<Widget />} />);
  expect(screen.getByRole("button").hasAttribute("aria-describedby")).toBe(false);
});
