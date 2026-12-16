import { expect, it, vi } from "vitest";
import type { ChannelMessage, JournalEvent, UserJournalEventDraft } from "@duya-ai/protocol";
import type { CodingRuntime } from "@duya/agent-coding";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { coordinatorPresentation, parseProjectAgent } from "../presentation.js";
import { restoreProject, type ProjectAgent } from "./project-store.js";
import { processWorkerMessage } from "./native-coordinator.js";
import { actionsByName, event } from "./native-tools.js";

it("replays a job from assignment through receipt inspection and closure, even after a late worker exit", async () => {
  const project = restoreProject(null, "parent");
  const worker: ProjectAgent = {
    id: "worker", label: "Writer", harness: "coding", mode: "worker", status: "ACTIVE",
    lastJobId: "j1", activeJobIds: ["j1"], jobs: {
      j1: { jobId: "j1", goal: "Write report", doneWhen: ["Include a table"], userWords: "private source",
        status: "running", startedAtMs: 1, updatedAtMs: 1 },
    },
  };
  project.agents.push(worker);
  const events: UserJournalEventDraft[] = [event("coordinator.agent.updated", { agent: worker })];
  const notify = (payload: unknown, system = false) => processWorkerMessage({} as CodingRuntime, project, {
    sender: system ? { kind: "system" } : { kind: "actor", id: "worker" }, payload, created_at_ms: 2,
  } as ChannelMessage, events);
  const result = { task_id: "j1", status: "completed", summary: "Report ready", artifacts: ["report.md"],
    verification: ["Table present"], open_questions: ["Which appendix?"], changed_files: ["report.md"] };
  await notify({ kind: "progress", message: "Checking" });
  expect(worker.jobs?.j1.status).toBe("running");
  await notify({ kind: "coding.subagent_result", result: { ...result, task_id: "unknown" } });
  expect(worker.status).toBe("ACTIVE");
  await notify({ kind: "coding.subagent_result", result });
  const conn = { actors: { entries: vi.fn(async () => ({ entries: [
    { entry_id: "receipt", kind: "coding.subagent_result", data: result },
  ] })) } } as unknown as HarnessConnection;
  const ctx = { conn, project, events, history: [], key: "c1", checkpoint: async () => {} };
  const args = { agent_id: "worker", job_id: "j1" };
  await actionsByName.get("verify_worker_result")!.run(args, ctx);
  await actionsByName.get("verify_worker_result")!.run(args, ctx);
  await actionsByName.get("close_job")!.run({ ...args, status: "accepted", note: "Approved" }, ctx);
  await notify({ kind: "child_exited", child_actor_id: "worker", status: "TERMINATED" }, true);
  let state = coordinatorPresentation.initialize("parent", "duya.coordinator/v1");
  const observed = [];
  for (const [i, draft] of events.entries()) {
    const entry = { ...draft, actor_id: "parent", seq: i + 1 } as JournalEvent;
    state = coordinatorPresentation.reduce(state, { type: "journal_event", event: entry });
    if (draft.event_type === "coordinator.agent.updated") {
      const view = state.agents.worker!;
      observed.push([view.jobs?.[0]?.status, view.unverifiedJobsCount]);
    }
  }
  expect(observed).toEqual([["running", 0], ["running", 0], ["reported", 1], ["verified", 0], ["closed", 0], ["closed", 0]]);
  expect(state.agents.worker).toMatchObject({ status: "TERMINATED", jobs: [{
    goal: "Write report", doneWhen: ["Include a table"], artifacts: ["report.md"], summary: "Report ready",
    verification: ["Table present"], openQuestions: ["Which appendix?"], closeNote: "Approved",
  }] });
  expect(JSON.stringify(state.agents.worker)).not.toContain("private source");
});

it("orders valid jobs by latest change and never projects an unrelated job under the wrong key", () => {
  const old = { goal: "old", updatedAtMs: 2, status: "closed", jobId: "j1" };
  const view = parseProjectAgent({ id: "w", label: "w", harness: "coding", mode: "worker", status: "PARKED",
    jobs: { j1: old, j2: { ...old, jobId: "j2", updatedAtMs: 3, status: "reported", reviewAgentId: "r" },
      bad: { ...old, status: "reported" }, j3: { ...old, jobId: "j3", status: "invented" } } });
  expect(view?.unverifiedJobsCount).toBe(1);
  expect(view?.jobs?.map(job => job.jobId)).toEqual(["j2", "j1"]);
  expect(view?.jobs?.[0]?.reviewAgentId).toBe("r");
});

function closureFixture(status: "running" | "reported" | "verified" | "closed" | "failed" | "cancelled" | "legacy") {
  const project = restoreProject(null, "parent");
  const worker: ProjectAgent = {
    id: "worker", label: "Writer", harness: "coding", mode: "worker", status: "PARKED", lastJobId: "j1",
    jobs: status === "legacy" ? {} : {
      j1: { jobId: "j1", goal: "Write report", status, startedAtMs: 1, updatedAtMs: 2 },
    },
  };
  project.agents.push(worker);
  const events: UserJournalEventDraft[] = [];
  const ctx = { conn: {} as HarnessConnection, project, events, history: [], key: "c1", checkpoint: async () => {} };
  const args = { agent_id: "worker", job_id: "j1" };
  const close = (outcome = "accepted") =>
    actionsByName.get("close_job")!.run({ ...args, status: outcome, note: "new note" }, ctx);
  return { ctx, worker, close, args };
}

it.each(["running", "reported", "failed", "cancelled", "legacy"] as const)(
  "prevents premature acceptance of a %s job without mutating state", async status => {
    const { ctx, worker, close } = closureFixture(status);
    const before = structuredClone(worker);
    await expect(close()).rejects.toThrow(/accept/i);
    expect(worker).toEqual(before);
    expect(ctx.events).toEqual([]);
  },
);

it("replays acceptance without replacing the prior note, timestamp or repeating a journal event", async () => {
  const { ctx, worker, close } = closureFixture("closed");
  const before = structuredClone(worker);
  await expect(close()).resolves.toMatchObject({ closed: true, outcome: "accepted" });
  expect(worker).toEqual(before);
  expect(ctx.events).toEqual([]);
});

it.each(["rejected", "superseded"])("allows %s without a verified receipt", async outcome => {
  const { worker, close } = closureFixture("running");
  await expect(close(outcome)).resolves.toMatchObject({ closed: true, outcome });
  expect(worker.jobs?.j1.status).toBe(outcome === "rejected" ? "failed" : "cancelled");
});

it.each(["failed", "cancelled", "budget_exhausted"])("does not promote a %s receipt into acceptance", async status => {
  const { ctx, args, close } = closureFixture("reported");
  ctx.conn = { actors: { entries: async () => ({ entries: [
    { entry_id: "r", kind: "coding.subagent_result", data: { task_id: "j1", status, summary: "Not completed" } },
  ] }) } } as unknown as HarnessConnection;
  await actionsByName.get("verify_worker_result")!.run(args, ctx);
  await expect(close()).rejects.toThrow(/Cannot accept/);
});

it.each(["STARTING", "PARKED", "FAILED", "STOPPING"])("does not accept an unresolved %s reviewer", async status => {
  const { ctx, worker, close } = closureFixture("verified");
  worker.jobs!.j1.reviewAgentId = "reviewer";
  ctx.project.agents.push({ id: "reviewer", label: "Reviewer", harness: "coding", mode: "subagent", status });
  ctx.conn = { actors: { list: async () => [{ child_actor_id: "reviewer", status }] } } as unknown as HarnessConnection;
  await expect(close()).rejects.toThrow(/review/i);
  expect(ctx.events).toEqual([]);
});
