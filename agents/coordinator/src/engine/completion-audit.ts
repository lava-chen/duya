import type { Project, ProjectJobStatus } from "./project-store.js";

const UNCLOSED_JOB_STATUSES: ReadonlySet<ProjectJobStatus> = new Set<ProjectJobStatus>([
  "running",
  "reported",
  "verified",
]);

export interface ProjectCompletionAudit {
  readonly readyToConclude: boolean;
  readonly openTasks: Array<{ id: string; title: string; status: string }>;
  readonly unclosedJobs: Array<{ agentId: string; label: string; jobId: string; status: string }>;
  readonly unappliedWorktrees: Array<{ agentId: string; label: string; worktree: string }>;
  readonly summary: string;
}

/**
 * Produces an objective completion check against live project state so the
 * Coordinator cannot declare a project finished while tasks, jobs, or
 * worktree diffs remain open. Archived agents are excluded because their
 * lifecycle has already been retired from active coordination.
 */
export function auditProjectCompletion(
  project: Pick<Project, "tasks" | "agents">,
): ProjectCompletionAudit {
  const openTasks = project.tasks
    .filter((task) => task.status !== "done" && task.status !== "cancelled")
    .map((task) => ({ id: task.id, title: task.title, status: task.status }));

  const unclosedJobs: ProjectCompletionAudit["unclosedJobs"] = [];
  const unappliedWorktrees: ProjectCompletionAudit["unappliedWorktrees"] = [];

  for (const agent of project.agents) {
    if (agent.archived) continue;

    for (const job of Object.values(agent.jobs ?? {})) {
      if (UNCLOSED_JOB_STATUSES.has(job.status)) {
        unclosedJobs.push({
          agentId: agent.id,
          label: agent.label,
          jobId: job.jobId,
          status: job.status,
        });
      }
    }

    if (agent.worktree && !agent.worktreeApplied && !agent.worktreeCleaned) {
      unappliedWorktrees.push({
        agentId: agent.id,
        label: agent.label,
        worktree: agent.worktree,
      });
    }
  }

  const readyToConclude =
    openTasks.length === 0 && unclosedJobs.length === 0 && unappliedWorktrees.length === 0;

  if (readyToConclude) {
    return {
      readyToConclude: true,
      openTasks,
      unclosedJobs,
      unappliedWorktrees,
      summary: "Ready to conclude: no open tasks, unclosed jobs, or unapplied worktrees.",
    };
  }

  const blockers: string[] = [];
  if (openTasks.length > 0) {
    const noun = openTasks.length === 1 ? "task" : "tasks";
    const ids = openTasks.map((task) => task.id).join(", ");
    blockers.push(`${openTasks.length} open ${noun}: ${ids}`);
  }
  if (unclosedJobs.length > 0) {
    const noun = unclosedJobs.length === 1 ? "job" : "jobs";
    const ids = unclosedJobs.map((job) => `${job.jobId} (${job.agentId}, ${job.status})`).join(", ");
    blockers.push(`${unclosedJobs.length} unclosed ${noun}: ${ids}`);
  }
  if (unappliedWorktrees.length > 0) {
    const noun = unappliedWorktrees.length === 1 ? "worktree" : "worktrees";
    const ids = unappliedWorktrees
      .map((item) => `${item.agentId} (${item.worktree})`)
      .join(", ");
    blockers.push(`${unappliedWorktrees.length} unapplied ${noun}: ${ids}`);
  }

  return {
    readyToConclude: false,
    openTasks,
    unclosedJobs,
    unappliedWorktrees,
    summary: `Not ready to conclude: ${blockers.join("; ")}.`,
  };
}
