/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SubagentTasks } from "./subagent-tasks";

afterEach(cleanup);
it("renders a structured task report and opens the existing child session navigation", () => {
  const openSession = vi.fn();
  render(<SubagentTasks chinese={false} openSession={openSession} tasks={[{
    actorId: "child", role: "explorer", mode: "reusable", taskId: "task", status: "PARKED", state: "completed",
    report: { status: "completed", summary: "Found the call site.", changedFiles: [], verification: ["Checked imports"], artifacts: [], openQuestions: [] },
  }]} />);
  expect(screen.getByText("Reusable")).toBeTruthy();
  expect(screen.getByText("Done")).toBeTruthy();
  expect(screen.getByText("Found the call site.")).toBeTruthy();
  const details = screen.getByText("Result details");
  fireEvent.click(details);
  expect(details.closest("details")?.open).toBe(true);
  expect(screen.getByText("Checked imports")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open explorer child session" }));
  expect(openSession).toHaveBeenCalledExactlyOnceWith("child");
});
