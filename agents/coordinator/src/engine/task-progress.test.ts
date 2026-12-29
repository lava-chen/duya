import { describe, expect, it } from "vitest";
import { restoreProject, type ProjectAgent, type Task } from "./project-store.js";
import {
  buildTaskCompletionReminder,
  formatTaskProgressLines,
  summarizeProjectTasks,
} from "./task-progress.js";

function makeTask(overrides: Partial<Task> & Pick<Task, "id" | "title">): Task {
  return {
    description: "",
    status: "open",
    priority: "normal",
    agentIds: [],
    notes: [],
    references: [],
    dependsOn: [],
    ...overrides,
  };
}

function makeAgent(overrides: Partial<ProjectAgent> & Pick<ProjectAgent, "id" | "label">): ProjectAgent {
  return {
    harness: "duya-coding",
    mode: "worker",
    status: "PARKED",
    ...overrides,
  };
}

describe("task-progress", () => {
  it("returns empty summary and no formatted lines when project has no tasks", () => {
    const project = restoreProject(null, "root");
    const summary = summarizeProjectTasks(project);
    expect(summary).toEqual({
      total: 0,
      open: 0,
      inProgress: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      readyTasks: [],
      waitingOnDeps: [],
      staleLinkedTasks: [],
    });
    expect(formatTaskProgressLines(summary)).toEqual([]);
    expect(buildTaskCompletionReminder(summary)).toBeUndefined();
  });

  it("omits formatted lines and reminder when all tasks are terminal", () => {
    const project = restoreProject(null, "root");
    project.tasks.push(
      makeTask({ id: "t1", title: "Done task", status: "done" }),
      makeTask({ id: "t2", title: "Cancelled task", status: "cancelled" }),
    );
    const summary = summarizeProjectTasks(project);
    expect(summary.total).toBe(2);
    expect(summary.done).toBe(1);
    expect(summary.cancelled).toBe(1);
    expect(formatTaskProgressLines(summary)).toEqual([]);
    expect(buildTaskCompletionReminder(summary)).toBeUndefined();
  });

  it("classifies counts, ready tasks, waiting dependencies, and stale-linked tasks", () => {
    const project = restoreProject(null, "root");
    project.agents.push(
      makeAgent({
        id: "w-settled",
        label: "Settled",
        status: "PARKED",
        jobs: {
          j1: { jobId: "j1", goal: "Build", status: "reported", startedAtMs: 1, updatedAtMs: 2 },
        },
      }),
      makeAgent({
        id: "w-archived",
        label: "Archived",
        status: "TERMINATED",
        archived: true,
      }),
      makeAgent({
        id: "w-active",
        label: "Active",
        status: "ACTIVE",
      }),
      makeAgent({
        id: "w-active-jobs",
        label: "HasActiveJobId",
        status: "PARKED",
        activeJobIds: ["j2"],
      }),
      makeAgent({
        id: "w-running-job",
        label: "HasRunningJob",
        status: "PARKED",
        jobs: {
          j3: { jobId: "j3", goal: "Run", status: "running", startedAtMs: 1, updatedAtMs: 2 },
        },
      }),
    );

    project.tasks.push(
      makeTask({ id: "done-1", title: "Schema", status: "done" }),
      makeTask({
        id: "ready-1",
        title: "API endpoint",
        status: "open",
        priority: "high",
        dependsOn: ["done-1"],
      }),
      makeTask({
        id: "stale-1",
        title: "Forgetful task",
        status: "in_progress",
        agentIds: ["w-settled", "w-archived"],
      }),
      makeTask({
        id: "live-active",
        title: "Still active",
        status: "in_progress",
        agentIds: ["w-settled", "w-active"],
      }),
      makeTask({
        id: "live-job-id",
        title: "Active job ID",
        status: "open",
        agentIds: ["w-active-jobs"],
      }),
      makeTask({
        id: "live-running",
        title: "Running job",
        status: "open",
        agentIds: ["w-running-job"],
      }),
      makeTask({
        id: "missing-agent",
        title: "Unknown agent",
        status: "open",
        agentIds: ["w-missing"],
      }),
      makeTask({
        id: "wait-1",
        title: "Deploy",
        status: "open",
        dependsOn: ["ready-1", "unknown-dep"],
      }),
      makeTask({
        id: "blocked-1",
        title: "External approval",
        status: "blocked",
      }),
      makeTask({
        id: "cancel-1",
        title: "Dropped idea",
        status: "cancelled",
      }),
    );

    const summary = summarizeProjectTasks(project);
    expect(summary.total).toBe(10);
    expect(summary.open).toBe(5);
    expect(summary.inProgress).toBe(2);
    expect(summary.blocked).toBe(1);
    expect(summary.done).toBe(1);
    expect(summary.cancelled).toBe(1);

    expect(summary.readyTasks.map((t) => t.id)).toEqual([
      "ready-1",
      "stale-1",
      "live-active",
      "live-job-id",
      "live-running",
      "missing-agent",
    ]);
    expect(summary.waitingOnDeps).toEqual([
      { id: "wait-1", title: "Deploy", unmetDeps: ["ready-1", "unknown-dep"] },
    ]);
    expect(summary.staleLinkedTasks).toEqual([
      { id: "stale-1", title: "Forgetful task", settledAgentIds: ["w-settled", "w-archived"] },
    ]);
  });

  it("formats bounded [tasks] lines with stale_linked prioritized over the cap", () => {
    const project = restoreProject(null, "root");
    project.agents.push(makeAgent({ id: "w1", label: "Worker", status: "READY" }));
    project.tasks.push(
      makeTask({ id: "r1", title: "Ready 1", status: "open", priority: "low" }),
      makeTask({ id: "r2", title: "Ready 2", status: "open", priority: "normal" }),
      makeTask({ id: "s1", title: "Stale 1", status: "in_progress", agentIds: ["w1"] }),
      makeTask({ id: "w1-task", title: "Waiting 1", status: "open", dependsOn: ["r1"] }),
    );

    const summary = summarizeProjectTasks(project);
    const lines = formatTaskProgressLines(summary, 2);
    expect(lines[0]).toBe("[tasks] open=3 in_progress=1 blocked=0 done=0");
    expect(lines[1]).toBe("- stale_linked: s1 (Stale 1) settled=w1");
    expect(lines[2]).toBe("- ready: r1 (Ready 1) [low]");
    expect(lines[3]).toBe("- ... (+3 more task items)");
  });

  it("builds completion reminder only when open or in_progress tasks remain and calls out stale links", () => {
    const blockedOnly = restoreProject(null, "root");
    blockedOnly.tasks.push(makeTask({ id: "b1", title: "Blocked", status: "blocked" }));
    expect(buildTaskCompletionReminder(summarizeProjectTasks(blockedOnly))).toBeUndefined();

    const active = restoreProject(null, "root");
    active.agents.push(makeAgent({ id: "w1", label: "DoneWorker", status: "PARKED" }));
    active.tasks.push(
      makeTask({ id: "t1", title: "Still open", status: "open" }),
      makeTask({ id: "t2", title: "Needs closeout", status: "in_progress", agentIds: ["w1"] }),
    );
    const reminder = buildTaskCompletionReminder(summarizeProjectTasks(active));
    expect(reminder).toBeDefined();
    expect(reminder).toContain("2 task(s) still open/in_progress");
    expect(reminder).toContain("Do not claim final completion");
    expect(reminder).toContain("t2");
  });
});
