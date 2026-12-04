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
