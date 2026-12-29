import type { Project, ProjectAgent } from "./project-store.js";

export interface ProjectTaskSummary {
  readonly total: number;
  readonly open: number;
  readonly inProgress: number;
  readonly blocked: number;
  readonly done: number;
  readonly cancelled: number;
  readonly readyTasks: Array<{ id: string; title: string; priority: string }>;
  readonly waitingOnDeps: Array<{ id: string; title: string; unmetDeps: string[] }>;
  readonly staleLinkedTasks: Array<{ id: string; title: string; settledAgentIds: string[] }>;
}

function isAgentSettled(agent: ProjectAgent | undefined): boolean {
  // Missing agent records are treated as unknown rather than settled so we avoid
  // falsely flagging tasks linked to external or not-yet-synced IDs.
  if (!agent) return false;
  if (agent.status === "ACTIVE") return false;
  if (agent.activeJobIds?.length) return false;
  if (agent.jobs && Object.values(agent.jobs).some((job) => job.status === "running")) {
    return false;
  }
  return true;
}

/**
 * Compute status counts and actionable task signals (ready, dependency-blocked,
 * and stale agent links) from a project snapshot without mutating it.
 */
export function summarizeProjectTasks(
  project: Pick<Project, "tasks" | "agents">,
): ProjectTaskSummary {
  let open = 0;
  let inProgress = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;

  const statusById = new Map<string, string>();
  for (const task of project.tasks) {
    statusById.set(task.id, task.status);
    switch (task.status) {
      case "open":
        open += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "done":
        done += 1;
        break;
      case "cancelled":
        cancelled += 1;
        break;
      default:
        break;
    }
  }

  const agentById = new Map<string, ProjectAgent>();
  for (const agent of project.agents) {
    agentById.set(agent.id, agent);
  }

  const readyTasks: Array<{ id: string; title: string; priority: string }> = [];
  const waitingOnDeps: Array<{ id: string; title: string; unmetDeps: string[] }> = [];
  const staleLinkedTasks: Array<{ id: string; title: string; settledAgentIds: string[] }> = [];

  for (const task of project.tasks) {
    if (task.status !== "open" && task.status !== "in_progress") continue;

    const unmetDeps = task.dependsOn.filter((depId) => statusById.get(depId) !== "done");
    if (unmetDeps.length > 0) {
      waitingOnDeps.push({ id: task.id, title: task.title, unmetDeps });
    } else {
      readyTasks.push({ id: task.id, title: task.title, priority: task.priority });
    }

    if (
      task.agentIds.length > 0 &&
      task.agentIds.every((agentId) => isAgentSettled(agentById.get(agentId)))
    ) {
      staleLinkedTasks.push({
        id: task.id,
        title: task.title,
        settledAgentIds: [...task.agentIds],
      });
    }
  }

  return {
    total: project.tasks.length,
    open,
    inProgress,
    blocked,
    done,
    cancelled,
    readyTasks,
    waitingOnDeps,
    staleLinkedTasks,
  };
}

/**
 * Format compact `[tasks]` progress lines for the Coordinator state block.
 * Returns an empty array when there are no tasks or all tasks are terminal.
 */
export function formatTaskProgressLines(summary: ProjectTaskSummary, maxItems = 6): string[] {
  const nonTerminal = summary.open + summary.inProgress + summary.blocked;
  if (summary.total === 0 || nonTerminal === 0) return [];

  const headerParts = [
    `open=${summary.open}`,
    `in_progress=${summary.inProgress}`,
    `blocked=${summary.blocked}`,
    `done=${summary.done}`,
    ...(summary.cancelled > 0 ? [`cancelled=${summary.cancelled}`] : []),
  ];
  const lines = [`[tasks] ${headerParts.join(" ")}`];

  // Prioritize stale links so forgotten task updates are never hidden by the cap.
  const bullets: string[] = [
    ...summary.staleLinkedTasks.map(
      (task) => `- stale_linked: ${task.id} (${task.title}) settled=${task.settledAgentIds.join(",")}`,
    ),
    ...summary.readyTasks.map(
      (task) => `- ready: ${task.id} (${task.title}) [${task.priority}]`,
    ),
    ...summary.waitingOnDeps.map(
      (task) => `- waiting: ${task.id} (${task.title}) deps=${task.unmetDeps.join(",")}`,
    ),
  ];

  const cap = Math.max(0, maxItems);
  lines.push(...bullets.slice(0, cap));
  if (bullets.length > cap) {
    lines.push(`- ... (+${bullets.length - cap} more task items)`);
  }

  return lines;
}

/**
 * Produce a concise guard reminder when open or in-progress tasks remain.
 */
export function buildTaskCompletionReminder(summary: ProjectTaskSummary): string | undefined {
  const remaining = summary.open + summary.inProgress;
  if (remaining === 0) return undefined;

  const parts = [
    `${remaining} task(s) still open/in_progress (${summary.open} open, ${summary.inProgress} in_progress). Do not claim final completion until these tasks are resolved or explicitly deferred.`,
  ];
  if (summary.staleLinkedTasks.length > 0) {
    const ids = summary.staleLinkedTasks.map((task) => task.id).join(", ");
    parts.push(`Stale linked task(s) with settled agents: ${ids}.`);
  }
  return parts.join(" ");
}
