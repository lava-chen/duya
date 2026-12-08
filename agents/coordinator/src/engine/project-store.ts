import { z } from "zod";
import type { ContentBlock, ModelMessage } from "@duya/ai/schema";
import type { JsonValue } from "@duya-ai/protocol";
import { parseProjectControlState } from "../protocol.js";

export const spec = {
  id: z.string().regex(/^[a-zA-Z0-9._:-]{1,96}$/),
  title: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(32_000),
  agent: z.string().min(1).max(128),
  refs: z.array(z.string().min(1).max(1024)).max(16),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  status: z.enum(["open", "in_progress", "blocked", "done", "cancelled"]),
};
export const taskFields = {
  title: spec.title,
  description: z.string().max(4000).optional(),
  status: spec.status.optional(),
  priority: spec.priority.optional(),
  agentIds: z.array(spec.agent).max(16).optional(),
  notes: spec.refs.optional(),
  references: spec.refs.optional(),
  dependsOn: z.array(spec.id).max(16).optional(),
};
export type Task = {
  id: string; title: string; description: string; status: string; priority: string;
  agentIds: string[]; notes: string[]; references: string[]; dependsOn: string[];
};
export type ProjectAgent = {
  id: string; label: string; harness: string; mode: "worker" | "subagent";
  status: string; modelProfile?: string; worktree?: string; lastJobId?: string;
};
export type Call = Extract<ContentBlock, { type: "tool_use" }>;
export type ActiveTurn = {
  seq: number; step: number; calls: Call[]; index: number; halted?: boolean; needsVisibleReply?: boolean; stopIntentKey?: string;
  // Collected tool outputs are committed as one user message, preserving Native Tool Calling order.
  outputs: Extract<ContentBlock, {type:"tool_result"}>[];
  direct?: {actorId:string; text:string};
  preparedEdit?: {key:string;args:JsonValue};
};
export type Project = {
  runtime: "native"; projectId: string; tasks: Task[]; agents: ProjectAgent[];
  documents: Array<{path:string;content:string}>; active: ActiveTurn | null;
  legacy?: JsonValue;
  awaitingAnswer?: boolean;
  delegated?: {parentId:string;taskId:string;mode:"one_shot"|"reusable";summary?:string;question?:string;receipt?:JsonValue;reported?:boolean};
};
export const j = (value: unknown) => value as JsonValue;
export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export const textMessage = (text: string): ModelMessage => ({ role: "user", content: [{ type: "text", text }] });

export function restoreProject(raw: unknown, actorId: string): Project {
  const record = object(raw);
  if (record.runtime === "native" && typeof record.projectId === "string"
    && Array.isArray(record.tasks) && Array.isArray(record.agents) && Array.isArray(record.documents)) return raw as Project;
  const old = parseProjectControlState(raw);
  const project: Project = {runtime:"native", projectId: old?.project_id ?? `project-${actorId}`,
    tasks: [], agents: [], documents: [], active: null};
  if (!old) return project;
  project.legacy = j(raw);
  for (const task of Object.values(old.tasks)) {
    if (task.child_actor_id && !project.agents.some(agent => agent.id === task.child_actor_id)) project.agents.push({
      id: task.child_actor_id, label: task.title, harness: task.worker_template, mode: "subagent", status: "UNKNOWN",
      ...(task.worktree_path && {worktree: task.worktree_path}),
    });
    project.tasks.push({id:task.id,title:task.title,description:task.prompt ?? "",
      status:task.status === "pending" ? "open" : task.status === "done" ? "done" : "blocked", priority:"normal",
      agentIds:task.child_actor_id ? [task.child_actor_id] : [], notes:[`Migrated legacy status: ${task.status}`],
      references:task.worktree_path ? [task.worktree_path] : [],dependsOn:task.depends_on});
  }
  if (old.memory_notes.length) project.documents.push({path:"legacy/notes.md",content:old.memory_notes.join("\n\n")});
  if (old.decision_notes?.length) project.documents.push({path:"legacy/decisions.md",content:old.decision_notes.join("\n\n")});
  return project;
}

/** Preserve provider turn boundaries when dropping old context; transcript stays in the Kernel entries. */
export function contextWindow(history: readonly ModelMessage[], chars = 100_000): ModelMessage[] {
  let start: number | undefined;
  let rest = chars;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    rest -= JSON.stringify(msg).length;
    if (msg.role === "user" && msg.content.every(block => block.type !== "tool_result")) {
      if (rest < 0 && start !== undefined) return history.slice(start);
      start = i;
    }
  }
  return history.slice(start ?? 0);
}
