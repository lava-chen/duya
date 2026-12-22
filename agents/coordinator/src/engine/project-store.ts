import type { ProjectDocument } from "./project-document.js";
import type { ProjectBrief } from "../project-brief.js";
import type { ProjectConstraintLedger } from "./project-constraints.js";
import type { ProjectBudgetState } from "./project-budget.js";
import type { ProjectRoleDefinition } from "./role-config.js";
import type { CoordinatorProgressState } from "./progress-guard.js";
import type { ReminderCadenceState } from "./reminder-cadence.js";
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

export type ProjectJobStatus = "running" | "reported" | "verified" | "closed" | "failed" | "cancelled";
export type ProjectJobUsage = {
  input_tokens: number;
  output_tokens: number;
  cost_micros_usd: number;
  invocations: number;
  read_bytes: number;
};
export type ProjectJobRecord = {
  /** Coordinator inbox seq, not journal seq. Never inferred for legacy jobs. */
  sourceMessageSeq?: number;
  jobId: string;
  goal: string;
  doneWhen?: string[];
  userWords?: string;
  status: ProjectJobStatus;
  startedAtMs: number;
  updatedAtMs: number;
  reportedAtMs?: number;
  closedAtMs?: number;
  summary?: string;
  changedFiles?: string[];
  verification?: string[];
  artifacts?: string[];
  artifactEvidence?: import("../artifact-evidence.js").ArtifactEvidence;
  openQuestions?: string[];
  failureCode?: string;
  usage?: ProjectJobUsage;
  reviewAgentId?: string;
  reviewJobId?: string;
  reviewVerdict?: string;
  closeNote?: string;
};

export type QueuedAgentRequest = {
  sourceMessageSeq?: number;
  key: string;
  name: string;
  mode: "worker" | "subagent";
  prompt: string;
  scope?: "read_only" | "worktree";
  slot?: "coding_worker" | "reviewer";
  modelProfile?: string;
  workspaceScope?: string;
  goal?: string;
  doneWhen?: string[];
  userWords?: string;
  ownedPaths?: string[];
  contextDocPaths?: string[];
  enqueuedAtMs: number;
};

export type ProjectAgent = {
  id: string; label: string; harness: string; mode: "worker" | "subagent";
  status: string; modelProfile?: string; worktree?: string; lastJobId?: string; workspaceScope?: string;
  activeJobIds?: string[];
  jobs?: Record<string, ProjectJobRecord>;
  startedAtMs?: number;
  lastActivityAtMs?: number;
  consecutiveErrors?: number;
  lastErrorFingerprint?: string;
  stallReason?: string;
  archived?: boolean;
  worktreeApplied?: boolean;
  worktreeCleaned?: boolean;
  lastDiffStat?: string;
  changedFiles?: string[];
  ownedPaths?: string[];
};

export type Project = {
  runtime: "coding"; projectId: string; tasks: Task[]; agents: ProjectAgent[];
  documents: ProjectDocument[];
  inputSeq?: number;
  /** Only a published human input can originate new assignments. A worker
   * notification may carry provenance for a reply, not for unrelated work. */
  sourceMessageSeq?: number;
  replySourceMessageSeq?: number;
  brief?: ProjectBrief;
  memory?: import("../project-memory.js").ProjectMemoryState;
  suggestedThreads?: import("../suggested-thread.js").SuggestedThread[];
  constraints?: ProjectConstraintLedger;
  budget?: ProjectBudgetState;
  roles?: ProjectRoleDefinition[];
  progress?: CoordinatorProgressState;
  reminderCadence?: ReminderCadenceState;
  lastAuditEpoch?: number;
  phase: "idle" | "active" | "waiting_human";
  waitingForAnswer: boolean;
  needsVisibleReply: boolean;
  endTurn: boolean;
  endingToolCallId?: string;
  summary?: string;
  deferred: ChannelMessage[];
  defaultWorkerModelProfile?: string;
  maxConcurrentAgents?: number;
  pendingQueue?: QueuedAgentRequest[];
  frozenTools?: { epoch: number; names: string[] };
  turnDirectRounds?: number;
  turnDirectStepId?: string;
  documentIndex?: Array<{ path: string; bytes: number; sha256: string }>;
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
