import { describe, expect, it } from "vitest";
import { auditProjectCompletion } from "./completion-audit.js";
import type {
  Project,
  ProjectAgent,
  ProjectJobRecord,
  ProjectJobStatus,
  Task,
} from "./project-store.js";

function makeTask(overrides: Partial<Task> & Pick<Task, "id" | "status">): Task {
  return {
    title: `Task ${overrides.id}`,
    description: "",
    priority: "normal",
    agentIds: [],
    notes: [],
    references: [],
    dependsOn: [],
    ...overrides,
  };
}

function makeJob(jobId: string, status: ProjectJobStatus): ProjectJobRecord {
  return {
    jobId,
    goal: `Goal for ${jobId}`,
    status,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
  };
}

function makeAgent(
  overrides: Partial<ProjectAgent> & Pick<ProjectAgent, "id">,
): ProjectAgent {
  return {
    label: `Agent ${overrides.id}`,
    harness: "worker",
    mode: "worker",
    status: "idle",
    ...overrides,
  };
}

describe("auditProjectCompletion", () => {
  it("reports readyToConclude for an empty project", () => {
    const result = auditProjectCompletion({ tasks: [], agents: [] });

    expect(result).toEqual({
      readyToConclude: true,
      openTasks: [],
      unclosedJobs: [],
      unappliedWorktrees: [],
      summary: "Ready to conclude: no open tasks, unclosed jobs, or unapplied worktrees.",
    });
  });

  it("ignores done/cancelled tasks, terminal jobs, handled worktrees, and archived agents", () => {
    const project: Pick<Project, "tasks" | "agents"> = {
      tasks: [
        makeTask({ id: "t-done", status: "done" }),
        makeTask({ id: "t-cancelled", status: "cancelled" }),
      ],
      agents: [
        makeAgent({
          id: "a-clean",
          worktree: "/tmp/wt-applied",
          worktreeApplied: true,
          jobs: {
            "j-closed": makeJob("j-closed", "closed"),
            "j-failed": makeJob("j-failed", "failed"),
            "j-cancelled": makeJob("j-cancelled", "cancelled"),
          },
        }),
        makeAgent({
          id: "a-removed",
          worktree: "/tmp/wt-cleaned",
          worktreeCleaned: true,
        }),
        makeAgent({
          id: "a-no-wt",
          worktree: "",
        }),
        makeAgent({
          id: "a-archived",
          archived: true,
          worktree: "/tmp/wt-archived",
          jobs: {
            "j-arch-running": makeJob("j-arch-running", "running"),
            "j-arch-reported": makeJob("j-arch-reported", "reported"),
            "j-arch-verified": makeJob("j-arch-verified", "verified"),
          },
        }),
      ],
    };

    const result = auditProjectCompletion(project);

    expect(result.readyToConclude).toBe(true);
    expect(result.openTasks).toEqual([]);
    expect(result.unclosedJobs).toEqual([]);
    expect(result.unappliedWorktrees).toEqual([]);
    expect(result.summary).toContain("Ready to conclude");
  });

  it("reports open, in_progress, and blocked tasks", () => {
    const result = auditProjectCompletion({
      tasks: [
        makeTask({ id: "t-1", title: "Draft spec", status: "open" }),
        makeTask({ id: "t-2", title: "Implement", status: "in_progress" }),
        makeTask({ id: "t-3", title: "Wait review", status: "blocked" }),
        makeTask({ id: "t-4", title: "Shipped", status: "done" }),
      ],
      agents: [],
    });

    expect(result.readyToConclude).toBe(false);
    expect(result.openTasks).toEqual([
      { id: "t-1", title: "Draft spec", status: "open" },
      { id: "t-2", title: "Implement", status: "in_progress" },
      { id: "t-3", title: "Wait review", status: "blocked" },
    ]);
    expect(result.unclosedJobs).toEqual([]);
    expect(result.unappliedWorktrees).toEqual([]);
    expect(result.summary).toContain("3 open tasks: t-1, t-2, t-3");
  });

  it("reports running, reported, and verified jobs on non-archived agents only", () => {
    const result = auditProjectCompletion({
      tasks: [],
      agents: [
        makeAgent({
          id: "worker-1",
          label: "Builder",
          jobs: {
            j1: makeJob("j1", "running"),
            j2: makeJob("j2", "reported"),
            j3: makeJob("j3", "verified"),
            j4: makeJob("j4", "closed"),
            j5: makeJob("j5", "failed"),
            j6: makeJob("j6", "cancelled"),
          },
        }),
        makeAgent({
          id: "worker-2",
          label: "Archived",
          archived: true,
          jobs: {
            j7: makeJob("j7", "running"),
          },
        }),
        makeAgent({
          id: "worker-3",
          label: "No jobs",
        }),
      ],
    });

    expect(result.readyToConclude).toBe(false);
    expect(result.unclosedJobs).toEqual([
      { agentId: "worker-1", label: "Builder", jobId: "j1", status: "running" },
      { agentId: "worker-1", label: "Builder", jobId: "j2", status: "reported" },
      { agentId: "worker-1", label: "Builder", jobId: "j3", status: "verified" },
    ]);
    expect(result.summary).toContain("3 unclosed jobs");
    expect(result.summary).toContain("j1");
    expect(result.summary).toContain("j2");
    expect(result.summary).toContain("j3");
    expect(result.summary).not.toContain("j4");
    expect(result.summary).not.toContain("j7");
  });

  it("reports unapplied worktrees and summarizes all remaining blockers with counts and IDs", () => {
    const result = auditProjectCompletion({
      tasks: [makeTask({ id: "task-a", status: "in_progress" })],
      agents: [
        makeAgent({
          id: "agent-wt",
          label: "Refactorer",
          worktree: "/repo/.worktrees/wt-1",
          worktreeApplied: false,
          worktreeCleaned: false,
          jobs: {
            "job-x": makeJob("job-x", "reported"),
          },
        }),
        makeAgent({
          id: "agent-applied",
          worktree: "/repo/.worktrees/wt-2",
          worktreeApplied: true,
        }),
      ],
    });

    expect(result.readyToConclude).toBe(false);
    expect(result.unappliedWorktrees).toEqual([
      { agentId: "agent-wt", label: "Refactorer", worktree: "/repo/.worktrees/wt-1" },
    ]);
    expect(result.summary).toBe(
      "Not ready to conclude: 1 open task: task-a; 1 unclosed job: job-x (agent-wt, reported); 1 unapplied worktree: agent-wt (/repo/.worktrees/wt-1).",
    );
  });
});
