/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "../../workbench/runtime/activation";

afterEach(cleanup);

it("projects an active session's durable results into an independent inbox", () => {
  const projection = createInitialProjection("active", null);
  projection.entries = [
    { actor_id: "active", entry_id: "one", entry_seq: 1, parent_id: null, kind: "coding.inbox.item", created_at_ms: 1,
      data: { kind: "coding.inbox.item", id: "job1", label: "Compiled workspace", source: "bash", status: "succeeded", detail: "Build complete", atMs: 1 } },
    { actor_id: "another", entry_id: "two", entry_seq: 2, parent_id: null, kind: "coding.inbox.item", created_at_ms: 2,
      data: { kind: "coding.inbox.item", id: "job2", label: "Other actor result", source: "subagent", status: "failed", atMs: 2 } },
  ];
  const view = render(<UiShellHost activated={activateUi({})} projection={projection} />);
  expect(screen.queryByText("Compiled workspace")).toBeNull();
  const button = screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false });
  expect(button.parentElement?.textContent).toContain("1");
  fireEvent.click(button);
  const inbox = screen.getByRole("region", { name: "Background tasks" });
  expect(within(inbox).getByText("Compiled workspace")).toBeTruthy();
  expect(within(inbox).getByText("Succeeded")).toBeTruthy();
  expect(within(inbox).queryByText("Other actor result")).toBeNull();
  expect(within(inbox).getByText("Build complete").closest("details")?.open).toBe(false);
  fireEvent.click(within(inbox).getByText("Compiled workspace"));
  expect(within(inbox).getByText("Build complete").closest("details")?.open).toBe(true);
  view.rerender(<UiShellHost activated={activateUi({})} projection={createInitialProjection("new", null)} />);
  expect(screen.getByText("No background tasks yet.")).toBeTruthy();
});

it("moves a running task into Finished and retains its command", () => {
  const started = createInitialProjection("active", null);
  const viewEntry = (status: "running" | "succeeded", seq: number) => ({
    actor_id: "active", entry_id: String(seq), entry_seq: seq, parent_id: null, kind: "coding.inbox.item", created_at_ms: seq,
    data: { kind: "coding.inbox.item", id: "job", label: "Build", source: "bash", status, atMs: seq,
      ...(status === "running" ? { command: "npm run build" } : { durationMs: 2400, detail: "Complete" }) },
  });
  started.entries = [viewEntry("running", 1)];
  const activated = activateUi({});
  const view = render(<UiShellHost activated={activated} projection={started} />);
  fireEvent.click(screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false }));
  expect(screen.getByRole("heading", { name: "Running 1" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Finished 1" })).toBeNull();
  view.rerender(<UiShellHost activated={activated} projection={{ ...started, entries: [...started.entries, viewEntry("succeeded", 2)] }} />);
  expect(screen.getByRole("heading", { name: "Finished 1" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Running 1" })).toBeNull();
  const row = screen.getByText("npm run build", { selector: "summary span" });
  expect(screen.getByText("2s")).toBeTruthy();
  fireEvent.click(row);
  expect(screen.getByText("npm run build", { selector: "pre" }).closest("details")?.open).toBe(true);
  expect(screen.getByText("Complete")).toBeTruthy();
});
