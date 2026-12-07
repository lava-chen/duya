import type { ActorStatus } from "@duya-ai/protocol";
import type { SessionProjection } from "./projection.js";

export type SubagentTaskMode = "one_shot" | "reusable";
export type SubagentResultStatus = "completed" | "failed" | "cancelled" | "budget_exhausted";
export type SubagentTaskState = SubagentResultStatus | "running" | "waiting" | "ended";

export interface SubagentTaskReport {
  readonly summary: string;
  readonly status: SubagentResultStatus;
  readonly changedFiles: readonly string[];
  readonly verification: readonly string[];
  readonly artifacts: readonly string[];
  readonly openQuestions: readonly string[];
}

export interface SubagentTaskView {
  readonly actorId: string;
  readonly role: string;
  readonly mode: SubagentTaskMode;
  taskId: string | null;
  readonly status: ActorStatus;
  state: SubagentTaskState;
  report: SubagentTaskReport | null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : null;
}

export function parseSubagentTaskReport(input: unknown): SubagentTaskReport | null {
  const value = record(input);
  if (!value || typeof value.summary !== "string"
    || (value.status !== "completed" && value.status !== "failed" && value.status !== "cancelled" && value.status !== "budget_exhausted")) return null;
  const strings = (key: string): string[] => {
    const data = value[key];
    return Array.isArray(data) ? data.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
  };
  return { summary: value.summary, status: value.status, changedFiles: strings("changed_files"),
    verification: strings("verification"), artifacts: strings("artifacts"), openQuestions: strings("open_questions") };
}

export function subagentReportGroups(report: SubagentTaskReport) {
  return [
    { key: "changedFiles", en: "Changed files", zh: "变更文件", values: report.changedFiles },
    { key: "verification", en: "Verification", zh: "验证", values: report.verification },
    { key: "artifacts", en: "Artifacts", zh: "产物", values: report.artifacts },
    { key: "openQuestions", en: "Open questions", zh: "待确认问题", values: report.openQuestions },
  ] as const;
}

function actorState(status: ActorStatus): SubagentTaskState {
  switch (status) {
    case "FAILED": return "failed";
    case "TERMINATED": return "ended";
    // A reusable actor may park between tasks. Only a result proves completion.
    case "CREATED":
    case "PARKED": return "waiting";
    default: return "running";
  }
}

/** Join the generic actor tree to Coding tool receipts for exact child/task pairs. */
export function projectSubagentTasks(projection: SessionProjection): SubagentTaskView[] {
  const tree = projection.actorTree;
  if (!tree) return [];
  const root = tree.nodes[projection.actorId];
  if (!root) return [];
  const tasks = root.children.flatMap((id): SubagentTaskView[] => {
    const actor = tree.nodes[id]?.actor;
    const meta = record(actor?.metadata);
    if (!actor || !meta || typeof meta.role !== "string" || (meta.mode !== "one_shot" && meta.mode !== "reusable")) return [];
    return [{ actorId: id, role: meta.role, mode: meta.mode,
      taskId: typeof meta.task_id === "string" ? meta.task_id : null, status: actor.status,
      state: actorState(actor.status), report: null }];
  });
  const byId = new Map(tasks.map(task => [task.actorId, task]));
  const entries = projection.entries.filter(entry => entry.actor_id === projection.actorId && entry.kind === "conversation.tool_result")
    .sort((a, b) => a.entry_seq - b.entry_seq);
  for (const entry of entries) {
    const data = record(entry.data);
    const output = record(data?.output);
    if (!output || data?.ok !== true) continue;
    if (data.toolName === "send_input" && typeof output.child_actor_id === "string" && typeof output.task_id === "string") {
      const task = byId.get(output.child_actor_id);
      if (task && task.mode === "reusable" && task.taskId !== output.task_id) {
        task.taskId = output.task_id;
        task.report = null;
        task.state = actorState(task.status);
      }
    } else if (data.toolName === "wait_agent" && Array.isArray(output.results)) {
      for (const entry of output.results) {
        const value = record(entry);
        const task = typeof value?.child_actor_id === "string" ? byId.get(value.child_actor_id) : undefined;
        if (!task?.taskId || value?.task_id !== task.taskId) continue;
        const report = parseSubagentTaskReport(value);
        if (report) {
          task.report = report;
          task.state = report.status;
        }
      }
    }
  }
  return tasks;
}
