/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownView } from "@duya/ui/agent";
import { coordinatorPresentation } from "../presentation.js";
import { resolveThreadLink } from "./project-thread-links.js";
afterEach(cleanup);

it("renders a known actor/job pair as an internal button and never activates unknown references", () => {
  const project = {
    ...coordinatorPresentation.initialize("project", "duya.coordinator/v1"),
    native: true,
    agents: {
      act_reader: { id: "act_reader", label: "Reader", harness: "test", mode: "worker", status: "PARKED",
        jobs: [{ jobId: "job_known", goal: "Check README", status: "closed" as const, updatedAtMs: 1,
          doneWhen: [], changedFiles: [], verification: [], artifacts: [], openQuestions: [] }] },
    },
  };
  const open = vi.fn();
  render(<MarkdownView source={"[Finding](duya-thread:act_reader/job_known) [Unknown](duya-thread:act_reader/job_wrong) [External](https://example.com)"}
    resolveFileLink={href => resolveThreadLink(href, project, open)} />);
  fireEvent.click(screen.getByRole("button", { name: "Finding" }));
  expect(open).toHaveBeenCalledExactlyOnceWith("act_reader", "job_known");
  expect(screen.getByText("Unknown").tagName).toBe("SPAN");
  expect(screen.getByRole("link", { name: "External" }).getAttribute("href")).toBe("https://example.com");
  expect(resolveThreadLink("duya-thread:act_reader/job_known", null, open)).toBeNull();
  expect(resolveThreadLink("duya-thread:__proto__/job_known", project, open)).toBeNull();
});
