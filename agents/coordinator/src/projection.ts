/**
 * @deprecated Retired wave-scheduler workspace Markdown projector kept only for legacy tests.
 * Native Coordinator documents use `write_project_document` and Kernel entries.
 */
import type { VirtualFsClient } from "@duya-ai/harness-sdk";
import {
  COORDINATOR_CONTEXT_PATH,
  COORDINATOR_DECISIONS_PATH,
  COORDINATOR_PLAN_PATH,
  COORDINATOR_STATUS_PATH,
  type CoordinatorProjectionFile,
  type ProjectControlState,
  projectionKey,
  sha256Hex,
} from "./protocol.js";

export function renderPlanMarkdown(state: ProjectControlState): string {
  const tasks = Object.values(state.tasks).sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = [
    `# Project Plan: ${state.project_id}`,
    "",
    `- **Goal**: ${state.goal}`,
    `- **Phase**: \`${state.phase}\``,
    `- **Wave**: \`${state.wave}\``,
    "",
    "## Tasks",
    "",
  ];
  if (tasks.length === 0) {
    lines.push("_No tasks scheduled._");
  } else {
    for (const task of tasks) {
      const check = task.status === "done" ? "x" : " ";
      const deps = task.depends_on.length > 0 ? ` (depends on: ${task.depends_on.join(", ")})` : "";
      lines.push(
        `- [${check}] **${task.id}**: ${task.title} — \`${task.status}\` (attempt ${task.active_attempt}/${task.max_attempts}, worker: \`${task.worker_template}\`)${deps}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderStatusMarkdown(state: ProjectControlState): string {
  const tasks = Object.values(state.tasks).sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = [
    `# Project Status: ${state.project_id}`,
    "",
    `- **Phase**: \`${state.phase}\``,
    `- **Wave**: \`${state.wave}\``,
    `- **Active Wait**: ${state.active_wait ? `\`${state.active_wait.correlation_id}\` (${state.active_wait.child_actor_ids.length} worker(s))` : "_none_"}`,
    "",
    "## Task Summary",
    "",
    "| Task | Status | Attempt | Child Actor | Summary / Error |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const task of tasks) {
    const child = task.child_actor_id ? `\`${task.child_actor_id}\`` : "-";
    const detail = task.last_error
      ? task.last_error.replace(/\|/g, "\\|")
      : (task.last_receipt?.summary ?? "-").replace(/\|/g, "\\|");
    lines.push(
      `| \`${task.id}\` | \`${task.status}\` | ${task.active_attempt}/${task.max_attempts} | ${child} | ${detail} |`,
    );
  }

  const attention = tasks.filter(
    (t) =>
      t.status === "needs_human_reconcile" ||
      t.status === "blocked" ||
      t.pending_question !== undefined,
  );
  if (attention.length > 0) {
    lines.push("", "## Needs Human Attention", "");
    for (const task of attention) {
      lines.push(`### ${task.id} (\`${task.status}\`)`, "");
      if (task.last_error) {
        lines.push(`- **Reason**: ${task.last_error}`);
      }
      if (task.pending_question) {
        lines.push(`- **Question**: ${task.pending_question.question}`);
      }
      if (task.reconcile_evidence !== undefined) {
        lines.push(
          "- **Evidence**:",
          "```json",
          JSON.stringify(task.reconcile_evidence, null, 2),
          "```",
        );
      }
      lines.push("");
    }
  }
  const withDiffs = tasks.filter((t) => t.diff_summary !== undefined);
  if (withDiffs.length > 0) {
    lines.push("", "## Worktree Diff Summaries (Pending Human Review)", "");
    for (const task of withDiffs) {
      const diff = task.diff_summary!;
      lines.push(`### ${task.id} (\`${diff.worktree_path}\`)`, "");
      lines.push(
        `- **Changed Files**: ${diff.changed_files.length > 0 ? diff.changed_files.map((f) => `\`${f}\``).join(", ") : "_none_"}`,
      );
      lines.push(`- **Diff Stat**: \`${diff.diff_stat.replace(/\n/g, " | ")}\``);
      if (diff.diff_summary) {
        lines.push("```diff", diff.diff_summary, "```");
      }
      lines.push("");
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderContextMarkdown(state: ProjectControlState): string {
  const lines: string[] = [
    `# Project Memory: ${state.project_id}`,
    "",
    `- **Goal**: ${state.goal}`,
    "",
    "## Shared Notes",
    "",
  ];
  if (state.memory_notes.length === 0) {
    lines.push("_No shared notes recorded yet._");
  } else {
    for (const note of state.memory_notes) {
      lines.push(`- ${note}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderDecisionsMarkdown(state: ProjectControlState): string {
  const decisions = state.decision_notes ?? [];
  const lines: string[] = [
    `# Project Decisions: ${state.project_id}`,
    "",
    `- **Goal**: ${state.goal}`,
    "",
    "## Append-Only Decision Log",
    "",
  ];
  if (decisions.length === 0) {
    lines.push("_No decisions recorded yet._");
  } else {
    for (const entry of decisions) {
      lines.push(`- ${entry}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export interface ProjectionTarget {
  file: CoordinatorProjectionFile;
  path: string;
  content: string;
}

export function buildProjectionTargets(state: ProjectControlState): ProjectionTarget[] {
  return [
    { file: "plan.md", path: COORDINATOR_PLAN_PATH, content: renderPlanMarkdown(state) },
    { file: "status.md", path: COORDINATOR_STATUS_PATH, content: renderStatusMarkdown(state) },
    { file: "context.md", path: COORDINATOR_CONTEXT_PATH, content: renderContextMarkdown(state) },
    { file: "decisions.md", path: COORDINATOR_DECISIONS_PATH, content: renderDecisionsMarkdown(state) },
  ];
}

export async function projectWorkspace(
  fs: Pick<VirtualFsClient, "write">,
  state: ProjectControlState,
): Promise<void> {
  for (const target of buildProjectionTargets(state)) {
    const hashPrefix = sha256Hex(target.content).slice(0, 12);
    await fs.write(target.path, target.content, {
      idempotencyKey: projectionKey(state.project_id, target.file, state.projection_version, hashPrefix),
      createParents: true,
    });
  }
}
