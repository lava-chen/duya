import type { ProjectConstraintLedger } from "./project-constraints.js";
import { z } from "zod";
import type { ChannelMessage, JsonValue } from "@duya-ai/protocol";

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
  status: string; modelProfile?: string; worktree?: string; lastJobId?: string; workspaceScope?: string;
};
export type Project = {
  runtime: "coding"; projectId: string; tasks: Task[]; agents: ProjectAgent[];
  documents: Array<{path:string;content:string}>;
  inputSeq?: number;
  constraints?: ProjectConstraintLedger;
  phase: "idle" | "active" | "waiting_human";
  waitingForAnswer: boolean;
  needsVisibleReply: boolean;
  endTurn: boolean;
  endingToolCallId?: string;
  summary?: string;
  deferred: ChannelMessage[];
  toolBatch?: {
    assistantId: string;
    results: Record<string, JsonValue>;
    preparedWrite?: {key:string;kind:"replace";args:JsonValue};
    preparedEdit?: {key:string;args:JsonValue;replacements?:number};
    stopIntents?: string[];
    constraintPrefixes?: Record<string,string>;
  };
};
export const j = (value: unknown) => value as JsonValue;
export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function restoreProject(raw: unknown, actorId: string): Project {
  const record = object(raw);
  if (record.runtime === "coding" && typeof record.projectId === "string"
    && Array.isArray(record.tasks) && Array.isArray(record.agents) && Array.isArray(record.documents)
    && Array.isArray(record.deferred)) return structuredClone(raw) as Project;
  return {runtime:"coding",projectId:`project-${actorId}`,tasks:[],agents:[],documents:[],
    phase:"idle",waitingForAnswer:false,needsVisibleReply:false,endTurn:false,deferred:[]};
}
