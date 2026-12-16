/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectThreads } from "./project-threads.js";

afterEach(cleanup);
it("shows the exact read-only assignment and sends only a decision; suggestions are searchable, not active jobs", () => {
  const decide = vi.fn();
  const item = { id: "a".repeat(32), title: "Inspect tests", prompt: "Find missing coverage." };
  const view = (query: string, busy = false) => <ProjectThreads agents={[]} suggestions={[item]} t={en => en} decide={decide} busy={busy}
    query={query} traps={[]} question={null} approval={() => null} open={() => {}} statusOf={() => ""} />;
  const { rerender } = render(view("missing"));
  expect(screen.getByText(item.prompt)).toBeTruthy();
  expect(screen.queryByText("No matching threads")).toBeNull();
  expect(screen.queryByText("Working")).toBeNull();
  expect(decide).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Start read-only" }));
  expect(decide).toHaveBeenCalledWith(item.id, "start");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(decide).toHaveBeenCalledWith(item.id, "dismiss");
  rerender(view("", true));
  fireEvent.click(screen.getByRole("button", { name: "Start read-only" }));
  expect(decide).toHaveBeenCalledTimes(2);
  rerender(view("unrelated"));
  expect(screen.queryByText(item.title)).toBeNull();
});
