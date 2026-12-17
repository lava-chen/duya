/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Disclosure } from "./disclosure";

afterEach(cleanup);

it("places the toggle after the label and metadata and remains operable", () => {
  render(<Disclosure label="Registered MCP tools" meta={1}>Tool list</Disclosure>);
  const summary = screen.getByText("Registered MCP tools").closest("summary")!;
  expect(Array.from(summary.children).map(element => element.textContent)).toEqual(["Registered MCP tools", "1", ""]);
  const details = summary.parentElement as HTMLDetailsElement;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
});
