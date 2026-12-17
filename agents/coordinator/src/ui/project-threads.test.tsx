/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CoordinatorAgentView, CoordinatorJobView } from "../presentation.js";
import { ProjectThreads } from "./project-threads.js";

const t = (en: string) => en;
afterEach(cleanup);

function thread(id: string, status: CoordinatorJobView["status"], actorStatus = "PARKED"): CoordinatorAgentView {
  return { id, label: id, harness: "test", mode: "worker", status: actorStatus,
    jobs: [{ jobId: id, goal: id, status, updatedAtMs: 1, doneWhen: [], changedFiles: [],
      verification: [], artifacts: [], openQuestions: [] }] };
}

it("distinguishes a worker report, checked receipt, accepted work, and failed run", () => {
  const open = vi.fn();
  render(<ProjectThreads agents={[
    thread("raw report", "reported"), thread("receipt", "verified"),
    thread("accepted", "closed"), thread("broken", "failed", "FAILED"),
  ]} traps={[]} question={null} approval={() => null} open={open} statusOf={agent => agent.status} t={t} />);
  const group = (name: string) => within(screen.getByText(name, { exact: true }).closest("details")!);
  expect(group("Idle").getByRole("button", { name: "Conversation with raw report" })).toBeTruthy();
  expect(group("Ready for acceptance").getByRole("button", { name: "Conversation with receipt" })).toBeTruthy();
  expect(group("Resolved").getByRole("button", { name: "Conversation with accepted" })).toBeTruthy();
  fireEvent.click(group("Waiting on you").getByRole("button", { name: "Conversation with broken" }));
  expect(open).toHaveBeenCalledWith("broken");
});

it("does not hide project actions when a search matches no threads", () => {
  render(<ProjectThreads agents={[thread("busy", "running")]} query="unrelated" traps={[]}
    question={<button>Answer question</button>} approval={() => null} open={() => {}} statusOf={agent => agent.status} t={t} />);
  expect(screen.getByText("No matching threads")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Answer question" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Conversation with busy" })).toBeNull();
});

it("places only provider-confirmed PR states in their own groups", () => {
  render(<ProjectThreads agents={[thread("review", "reported"), thread("landing", "verified"), thread("working", "running")]}
    traps={[]} question={null} approval={() => null} open={() => {}} statusOf={agent => agent.status} t={t}
    pullOf={id => ({ kind: id === "review" ? "review" : "landing", repo: "owner/repo", number: 7 })} />);
  for (const [name, group] of [["review", "pr-review"], ["landing", "landing"], ["working", "working"]]) {
    expect(screen.getByRole("button", { name: "Conversation with " + name }).closest("details")?.dataset.group).toBe(group);
  }
});
