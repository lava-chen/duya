import type { Project } from "./project-store.js";

export const ROUND_REMIND_AT = 3;
export const ROUND_STRONG_NUDGE_AT = 6;

/**
 * Pure orchestration, inspection, closure, and messaging tools cost zero direct
 * execution rounds. Only direct repo/shell/extension execution tools consume rounds.
 */
export const ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  "send_message",
  "ask_question",
  "create_agent",
  "suggest_thread",
  "send_to_agent",
  "stop_agent",
  "archive_agent",
  "list_agents",
  "get_agent_status",
  "list_agent_harnesses",
  "list_worker_models",
  "verify_worker_result",
  "review_agent_result",
  "audit_project_completion",
  "close_job",
  "list_constraints",
  "list_tasks",
  "create_tasks",
  "update_tasks",
  "delete_tasks",
  "list_project_documents",
  "read_project_memory",
  "propose_project_memory",
  "read_project_document",
  "write_project_document",
  "inspect_agent_worktree",
  "read_agent_worktree_diff",
  "apply_agent_worktree",
  "cleanup_agent_worktree",
  "read_agent_transcript",
  "search_project_transcript",
  "conversation_history",
  "discover_tools",
  "bash_status",
  "bash_stop",
  "bash_wait",
]);

export function isDirectExecutionTool(toolName: string): boolean {
  return !ORCHESTRATION_TOOLS.has(toolName);
}

/**
 * Record one direct execution round per distinct assistant step (`assistantId`),
 * so parallel calls inside the same model step share a single round.
 */
export function recordCoordinatorToolRound(
  project: Project,
  toolName: string,
  assistantId: string,
): string | undefined {
  if (!isDirectExecutionTool(toolName)) {
    return currentRoundReminder(project);
  }
  if (project.turnDirectStepId !== assistantId) {
    project.turnDirectStepId = assistantId;
    project.turnDirectRounds = (project.turnDirectRounds ?? 0) + 1;
  }
  return currentRoundReminder(project);
}

export function resetTurnRoundBudget(project: Project): void {
  project.turnDirectRounds = 0;
  delete project.turnDirectStepId;
}

export function currentRoundReminder(project: Project): string | undefined {
  const rounds = project.turnDirectRounds ?? 0;
  if (rounds >= ROUND_STRONG_NUDGE_AT) {
    return `You have used ${rounds} direct execution rounds in this turn. Delegate remaining investigation or implementation via create_agent (with done_when and user_words) to protect main-thread context and cost.`;
  }
  if (rounds >= ROUND_REMIND_AT) {
    return `Direct execution round ${rounds}/${ROUND_STRONG_NUDGE_AT}: consider delegating multi-step exploration or edits to a Worker via create_agent.`;
  }
  return undefined;
}
