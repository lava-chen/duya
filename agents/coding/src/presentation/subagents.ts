import type { ActorStatus, StateEntryRecord } from "@duya-ai/protocol";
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
  readonly name?: string;
  taskBrief?: string;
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
      ...(typeof meta.title === "string" ? { name: meta.title } : {}),
      ...(typeof meta.task_brief === "string" ? { taskBrief: meta.task_brief } : {}),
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
        task.taskBrief = typeof output.taskBrief === "string" ? output.taskBrief : undefined;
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
  for (const entry of projection.entries) {
    if (entry.actor_id !== projection.actorId || entry.kind !== "coding.subagent_report") continue;
    const data = record(entry.data);
    const task = typeof data?.child_actor_id === "string" ? byId.get(data.child_actor_id) : undefined;
    const report = parseSubagentTaskReport(data);
    if (task && task.taskId === data?.task_id && report) {
      task.report = report;
      task.state = report.status;
    }
  }
  return tasks;
}

export function readSubagentReportView(entry: StateEntryRecord): SubagentTaskView | undefined {
  const data = record(entry.data);
  const report = parseSubagentTaskReport(data);
  if (!data || !report || typeof data.task_id !== "string") return;
  return {
    actorId: typeof data.child_actor_id === "string" ? data.child_actor_id : entry.actor_id,
    role: typeof data.role === "string" ? data.role : "Subagent",
    ...(typeof data.name === "string" && data.name.trim() ? { name: data.name } : {}),
    ...(typeof data.taskBrief === "string" && data.taskBrief.trim() ? { taskBrief: data.taskBrief } : {}),
    taskId: data.task_id, mode: data.mode === "reusable" ? "reusable" : "one_shot",
    status: "PARKED", state: report.status, report,
  };
}

/** Keep debug history intact. In the normal view, present exactly one result per child/task. */
export function subagentTimelineEntries(entries: readonly StateEntryRecord[]): readonly StateEntryRecord[] {
  if (!entries.some(entry => ["coding.subagent_result", "coding.subagent_report", "conversation.tool_result"].includes(entry.kind))) return entries;
  const visible: StateEntryRecord[] = [];
  const delivered = new Set<string>();
  const assignments = new Map<string, NonNullable<ReturnType<typeof record>>>();
  function report(entry: StateEntryRecord) {
    const task = readSubagentReportView(entry);
    if (!task) return;
    const key = JSON.stringify([task.actorId,task.taskId]);
    if (delivered.has(key)) return;
    delivered.add(key);
    visible.push(entry);
  }
  for (const entry of entries) {
    const data = record(entry.data);
    if (entry.kind === "coding.subagent_report") {
      report(entry);
      continue;
    }
    if (entry.kind === "coding.subagent_result") {
      const task = readSubagentReportView(entry);
      if (task?.report) {
        // The result immediately follows the delegated turn's textual answer. Hide
        // only a matching report body, leaving thinking and other tool blocks intact.
        for (let index=visible.length-1; index>=0; index--) {
          const prior=visible[index]!;
          if (prior.actor_id !== entry.actor_id) continue;
          if (prior.kind === "conversation.user_msg" || prior.kind === "coding.subagent_result") break;
          if (prior.kind !== "conversation.assistant_turn") continue;
          const meta=record(prior.data);
          if (!Array.isArray(meta?.content)) break;
          const blocks=meta.content.map(record);
          const text=blocks.flatMap(block=>block?.type==="text" && typeof block.text==="string" ? [block.text] : []).join("\n").trim();
          if (!text) continue;
          let summary=text;
          try {
            const fenced=/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
            const parsed=record(JSON.parse(fenced?.[1] ?? text));
            if (typeof parsed?.summary==="string") summary=parsed.summary;
          } catch { /* Plain-text reports are valid. */ }
          if (summary.slice(0,4000).trim() === task.report.summary.trim()) {
            const remaining=meta.content.filter(block=>record(block)?.type!=="text");
            if (remaining.length) visible[index] = { ...prior, data: { ...prior.data as object, content: remaining } };
            else visible.splice(index,1);
          }
          break;
        }
      }
      report(entry);
      continue;
    }
    if (entry.kind === "conversation.tool_result" && data?.ok === true) {
      const output=record(data.output);
      if (typeof output?.child_actor_id === "string" && typeof output.task_id === "string") {
        const prior = assignments.get(output.child_actor_id);
        if (data.toolName === "spawn_agent" || data.toolName === "send_input") {
          assignments.set(output.child_actor_id,{...prior,...output});
        }
      }
      visible.push(entry);
      if (data.toolName === "wait_agent" && Array.isArray(output?.results)) {
        for (const [index, value] of output.results.entries()) {
          const result=record(value);
          if (typeof result?.child_actor_id !== "string") continue;
          const assignment=assignments.get(result.child_actor_id);
          const info=assignment?.task_id===result.task_id ? assignment : undefined;
          report({ ...entry, entry_id: `${entry.entry_id}:report:${index}`, kind: "coding.subagent_report",
            data: { ...info, ...value as object } as StateEntryRecord["data"] });
        }
      }
      continue;
    }
    visible.push(entry);
  }
  return visible;
}
