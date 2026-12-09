/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SubagentTasks } from "./subagent-tasks";

afterEach(cleanup);
it("renders a structured task report and opens the existing child session navigation", () => {
  const openSession = vi.fn();
  render(<SubagentTasks chinese={false} openSession={openSession} tasks={[{
    actorId: "child", role: "explorer", mode: "reusable", taskId: "task", status: "PARKED", state: "completed",
    report: { status: "completed", summary: "Found the call site.", changedFiles: [], verification: ["Checked imports"], artifacts: [], openQuestions: [] },
  }]} />);
  expect(screen.getByText("Reported")).toBeTruthy();
  const details = screen.getByText("Found the call site.", {selector: "summary span"});
  fireEvent.click(details);
  expect(details.closest("details")?.open).toBe(true);
  expect(screen.getByText("Reusable").closest("details")?.open).toBe(true);
  expect(screen.getByText("Checked imports")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open explorer child session" }));
  expect(openSession).toHaveBeenCalledExactlyOnceWith("child");
});

it("keeps the backend diagnostic in disclosure while explaining the interrupted action", () => {
  const diagnostic = "effect is UNKNOWN and must be reconciled via resolve_effect";
  render(<SubagentTasks chinese={false} tasks={[{
    actorId: "worker", role: "explorer", name: "Architecture review", mode: "one_shot",
    taskId: "task", status: "FAILED", state: "failed", taskBrief: "Review the connector boundaries.",
    report: { status: "failed", summary: diagnostic, changedFiles: [], verification: [], artifacts: [], openQuestions: [] },
  }]} />);
  expect(screen.getByText("Architecture review")).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
  expect(screen.getByText("Review the connector boundaries.")).toBeTruthy();
  expect(screen.getByText("Last action’s outcome unconfirmed")).toBeTruthy();
  const details = screen.getByText(diagnostic).closest("details");
  expect(details?.open).toBe(false);
  fireEvent.click(screen.getByText("Last action’s outcome unconfirmed"));
  expect(details?.open).toBe(true);
});

it("expands a long report in place without duplicating its summary", async () => {
  const summary = "Findings about the connector. ".repeat(20).trim();
  render(<SubagentTasks chinese={false} tasks={[{
    actorId: "worker", role: "explorer", mode: "reusable",
    taskId: "task", status: "PARKED", state: "completed",
    report: { status: "completed", summary, changedFiles: ["connector.ts"], verification: ["Build passed"], artifacts: [], openQuestions: [] },
  }]} />);
  const card = screen.getByText("explorer").closest("li")!;
  expect(card.children).toHaveLength(2);
  const details = card.querySelector("details")!;
  const disclosure = details.querySelector("summary")!;
  expect(details.open).toBe(false);
  expect(disclosure.textContent).toBe(summary);
  fireEvent.click(disclosure);
  expect(details.open).toBe(true);
  await waitFor(() => expect(disclosure.textContent).toBe("Task details"));
  expect(screen.getAllByText(summary)).toHaveLength(1);
  expect(screen.getByText(summary).closest("summary")).toBeNull();
  fireEvent.click(disclosure);
  await waitFor(() => expect(disclosure.textContent).toBe(summary));
  expect(details.open).toBe(false);
  expect(screen.getByText("Changed files")).toBeTruthy();
  expect(screen.getByText("Verification")).toBeTruthy();
});

it("keeps a running task brief in the disclosure row and opens details if navigation fails", async () => {
  render(<SubagentTasks chinese={false} openSession={vi.fn().mockRejectedValue(new Error("Session unavailable"))} tasks={[{
    actorId: "worker", role: "explorer", name: "Review worker", mode: "reusable",
    taskId: "task", status: "RUNNING", state: "running", taskBrief: "Review the notebook.",
  }]} />);
  const details = screen.getByText("Review the notebook.", {selector: "summary span"}).closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Open Review worker child session" }));
  await waitFor(() => expect(details.open).toBe(true));
  expect(screen.getByRole("alert").textContent).toBe("Session unavailable");
});
