import { createHash } from "node:crypto";
import type { GrantSpec, JsonValue } from "@duya-ai/protocol";

export const COORDINATOR_PROTOCOL_ID = "duya.coordinator/v1" as const;

export const COORDINATOR_DIR = "/workspace/coordinator" as const;
export const COORDINATOR_PLAN_PATH = `${COORDINATOR_DIR}/plan.md` as const;
export const COORDINATOR_STATUS_PATH = `${COORDINATOR_DIR}/status.md` as const;
export const COORDINATOR_MEMORY_DIR = `${COORDINATOR_DIR}/memory` as const;
export const COORDINATOR_CONTEXT_PATH = `${COORDINATOR_MEMORY_DIR}/context.md` as const;
export const COORDINATOR_DECISIONS_PATH = `${COORDINATOR_MEMORY_DIR}/decisions.md` as const;
export const WORKER_MEMORY_MOUNT_PATH = "/memory" as const;

export type ProjectPhase = "idle" | "active" | "waiting_human";

export type WorkerTemplate =
  | "duya-coordinator-worker"
  | "duya-coding"
  | "duya-cli-worker";

export type TaskStatus =
  | "pending"
  | "running"
  | "verifying"
  | "done"
  | "needs_human_reconcile"
  | "blocked";

export type HumanResolutionDecision = "accept_existing" | "retry" | "abort";

export interface TaskActionWriteFile {
  kind: "write_file";
  op?: string;
  path: string;
  content: string;
  create_parents?: boolean;
  /** Optional SHA-256 of expected pre-existing content; mismatches fail closed. */
  expected_base_sha256?: string;
  /** If true, an already-existing file whose content differs from target fails closed. */
  fail_if_exists_mismatch?: boolean;
}

export interface TaskActionInvokeProvider {
  kind: "invoke_provider";
  op: string;
  resource: string;
  action: string;
  args: JsonValue;
  side_effect: boolean;
  reconcile?: {
    resource: string;
    action: string;
    args: JsonValue;
    expected_digest?: string;
  };
}

export interface TaskActionRunCli {
  kind: "run_cli";
  op: string;
  program: string;
  args: string[];
  cwd?: string;
  side_effect?: boolean;
}

export type WorkerTaskAction = TaskActionWriteFile | TaskActionInvokeProvider | TaskActionRunCli;

export interface VerificationRule {
  kind: "file_sha256" | "file_contains" | "path_allowlist" | "command_exit_zero";
  path?: string;
  expected_sha256?: string;
  expected_substring?: string;
  allowed_prefixes?: string[];
  program?: string;
  args?: string[];
  cwd?: string;
}

export interface WorktreeDiffSummary {
  worktree_path: string;
  changed_files: string[];
  diff_stat: string;
  diff_summary: string;
}

export interface ConversationTurn {
  role: "human" | "coordinator";
  text: string;
}

export interface PendingHumanQuestion {
  question: string;
  options?: string[];
}

export interface TaskSpecInput {
  id: string;
  title: string;
  prompt?: string;
  worker_template?: WorkerTemplate;
  depends_on?: string[];
  max_attempts?: number;
  isolate_worktree?: boolean;
  allow_process?: boolean;
  actions?: WorkerTaskAction[];
  verify_rules?: VerificationRule[];
  grants?: GrantSpec[];
}

export interface TaskProgressPayload {
  kind: "task.progress";
  project_id: string;
  task_id: string;
  attempt: number;
  message: string;
  percent?: number;
}

export interface TaskQuestionPayload {
  kind: "task.question";
  project_id: string;
  task_id: string;
  attempt: number;
  question: string;
  options?: string[];
}

export interface TaskResultPayload {
  kind: "task.result";
  project_id: string;
  task_id: string;
  attempt: number;
  status: "completed" | "failed" | "needs_human_reconcile";
  summary: string;
  outputs?: JsonValue;
  modified_paths?: string[];
  evidence?: JsonValue;
  error?: string;
}

export interface TaskRecord {
  id: string;
  title: string;
  prompt?: string;
  worker_template: WorkerTemplate;
  depends_on: string[];
  status: TaskStatus;
  active_attempt: number;
  max_attempts: number;
  isolate_worktree?: boolean;
  allow_process?: boolean;
  actions: WorkerTaskAction[];
  verify_rules: VerificationRule[];
  grants: GrantSpec[];
  child_actor_id?: string;
  worktree_path?: string;
  worktree_applied?: boolean;
  worktree_cleaned?: boolean;
  diff_summary?: WorktreeDiffSummary;
  spawn_args_snapshot?: JsonValue;
  last_receipt?: TaskResultPayload;
  last_error?: string;
  reconcile_evidence?: JsonValue;
  pending_question?: TaskQuestionPayload;
}

export interface ActiveWaitState {
  correlation_id: string;
  child_actor_ids: string[];
  message_correlations: Record<string, string>;
}

export interface DelegationContext {
  parent_actor_id: string;
  task_id: string;
  mode: "one_shot" | "reusable";
  reported?: boolean;
}

export interface ProjectControlState {
  protocol: typeof COORDINATOR_PROTOCOL_ID;
  project_id: string;
  goal: string;
  phase: ProjectPhase;
  wave: number;
  projection_version: number;
  active_wait: ActiveWaitState | null;
  pending_human_question?: PendingHumanQuestion | null;
  recent_turns?: ConversationTurn[];
  memory_notes: string[];
  decision_notes?: string[];
  tasks: Record<string, TaskRecord>;
  delegation?: DelegationContext | null;
}

export interface ProjectStartMessage {
  kind: "project.start";
  project_id: string;
  goal: string;
  memory_notes?: string[];
  decision_notes?: string[];
  tasks: TaskSpecInput[];
}

export interface ProjectMessage {
  kind: "project.message";
  text?: string;
  add_tasks?: TaskSpecInput[];
  cancel_task_ids?: string[];
  add_memory_notes?: string[];
  add_decision_notes?: string[];
}

export interface ProjectResolveMessage {
  kind: "project.resolve";
  task_id: string;
  decision: HumanResolutionDecision;
  note?: string;
  updated_actions?: WorkerTaskAction[];
  updated_verify_rules?: VerificationRule[];
}

export interface ProjectWorktreeMessage {
  kind: "project.worktree";
  task_id: string;
  action: "diff" | "apply" | "cleanup";
}

export type CoordinatorInboundMessage =
  | ProjectStartMessage
  | ProjectMessage
  | ProjectResolveMessage
  | ProjectWorktreeMessage
  | TaskProgressPayload
  | TaskQuestionPayload
  | TaskResultPayload;

export interface WorkerTaskAssignment {
  kind: "task.assign";
  protocol: typeof COORDINATOR_PROTOCOL_ID;
  project_id: string;
  task_id: string;
  attempt: number;
  title: string;
  parent_actor_id: string;
  correlation_id: string;
  actions: WorkerTaskAction[];
}

export interface WorkerControlState {
  assignment: WorkerTaskAssignment;
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function assertNonEmptySegment(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes(":")) {
    throw new TypeError(`Invalid keyspace segment for ${label}: ${String(value)}`);
  }
  return value;
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`Expected positive integer for ${label}, got ${String(value)}`);
  }
  return value;
}

export function spawnKey(projectId: string, taskId: string, attempt: number): string {
  return `spawn:${assertNonEmptySegment(projectId, "project_id")}:${assertNonEmptySegment(taskId, "task_id")}:a${assertPositiveInt(attempt, "attempt")}`;
}

export function waitCorrelationId(projectId: string, wave: number): string {
  if (!Number.isInteger(wave) || wave < 0) {
    throw new TypeError(`Expected non-negative integer for wave, got ${String(wave)}`);
  }
  return `wait:${assertNonEmptySegment(projectId, "project_id")}:w${wave}`;
}

export function taskCorrelationId(taskId: string, attempt: number): string {
  return `task:${assertNonEmptySegment(taskId, "task_id")}:a${assertPositiveInt(attempt, "attempt")}`;
}

export function receiptKey(projectId: string, taskId: string, attempt: number): string {
  return `receipt:${assertNonEmptySegment(projectId, "project_id")}:${assertNonEmptySegment(taskId, "task_id")}:a${assertPositiveInt(attempt, "attempt")}`;
}

export function effectKey(projectId: string, taskId: string, attempt: number, op: string): string {
  return `effect:${assertNonEmptySegment(projectId, "project_id")}:${assertNonEmptySegment(taskId, "task_id")}:a${assertPositiveInt(attempt, "attempt")}:${assertNonEmptySegment(op, "op")}`;
}

export type CoordinatorProjectionFile = "plan.md" | "status.md" | "context.md" | "decisions.md";

export function projectionKey(
  projectId: string,
  file: CoordinatorProjectionFile,
  version: number,
  contentHash?: string,
): string {
  if (!Number.isInteger(version) || version < 0) {
    throw new TypeError(`Expected non-negative integer for version, got ${String(version)}`);
  }
  const base = `proj:${assertNonEmptySegment(projectId, "project_id")}:${file}:v${version}`;
  return contentHash ? `${base}:${assertNonEmptySegment(contentHash, "content_hash")}` : base;
}

export function actionOpName(action: WorkerTaskAction, index: number): string {
  if (action.kind === "invoke_provider" || action.kind === "run_cli") return action.op;
  return action.op ?? `write_${index}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Expected non-empty string for ${label}`);
  }
  return value;
}

function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`Expected string for ${label}`);
  }
  return value;
}

function asStringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new TypeError(`Expected string array for ${label}`);
  }
  return [...value];
}

function asPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`Expected positive integer for ${label}`);
  }
  return value;
}

const VALID_TEMPLATES = new Set<WorkerTemplate>([
  "duya-coordinator-worker",
  "duya-coding",
  "duya-cli-worker",
]);

function parseWorkerAction(raw: unknown, index: number): WorkerTaskAction {
  if (!isRecord(raw)) {
    throw new TypeError(`Action #${index} must be an object`);
  }
  if (raw.kind === "write_file") {
    return {
      kind: "write_file",
      op: asOptionalString(raw.op, `actions[${index}].op`),
      path: asString(raw.path, `actions[${index}].path`),
      content: typeof raw.content === "string" ? raw.content : (() => { throw new TypeError(`actions[${index}].content must be a string`); })(),
      create_parents: typeof raw.create_parents === "boolean" ? raw.create_parents : true,
      expected_base_sha256: asOptionalString(raw.expected_base_sha256, `actions[${index}].expected_base_sha256`),
      fail_if_exists_mismatch: typeof raw.fail_if_exists_mismatch === "boolean" ? raw.fail_if_exists_mismatch : false,
    };
  }
  if (raw.kind === "invoke_provider") {
    let reconcile: TaskActionInvokeProvider["reconcile"];
    if (raw.reconcile !== undefined && raw.reconcile !== null) {
      if (!isRecord(raw.reconcile)) {
        throw new TypeError(`actions[${index}].reconcile must be an object`);
      }
      reconcile = {
        resource: asString(raw.reconcile.resource, `actions[${index}].reconcile.resource`),
        action: asString(raw.reconcile.action, `actions[${index}].reconcile.action`),
        args: (raw.reconcile.args ?? {}) as JsonValue,
        expected_digest: asOptionalString(raw.reconcile.expected_digest, `actions[${index}].reconcile.expected_digest`),
      };
    }
    return {
      kind: "invoke_provider",
      op: asString(raw.op, `actions[${index}].op`),
      resource: asString(raw.resource, `actions[${index}].resource`),
      action: asString(raw.action, `actions[${index}].action`),
      args: (raw.args ?? {}) as JsonValue,
      side_effect: typeof raw.side_effect === "boolean" ? raw.side_effect : true,
      reconcile,
    };
  }
  if (raw.kind === "run_cli") {
    return {
      kind: "run_cli",
      op: asString(raw.op, `actions[${index}].op`),
      program: asString(raw.program, `actions[${index}].program`),
      args: asStringArray(raw.args, `actions[${index}].args`),
      cwd: asOptionalString(raw.cwd, `actions[${index}].cwd`),
      side_effect: typeof raw.side_effect === "boolean" ? raw.side_effect : true,
    };
  }
  throw new TypeError(`Unsupported worker action kind at index ${index}: ${String(raw.kind)}`);
}

function parseVerificationRule(raw: unknown, index: number): VerificationRule {
  if (!isRecord(raw)) {
    throw new TypeError(`verify_rules[${index}] must be an object`);
  }
  if (
    raw.kind !== "file_sha256" &&
    raw.kind !== "file_contains" &&
    raw.kind !== "path_allowlist" &&
    raw.kind !== "command_exit_zero"
  ) {
    throw new TypeError(`Unsupported verify rule kind at index ${index}: ${String(raw.kind)}`);
  }
  return {
    kind: raw.kind,
    path: asOptionalString(raw.path, `verify_rules[${index}].path`),
    expected_sha256: asOptionalString(raw.expected_sha256, `verify_rules[${index}].expected_sha256`),
    expected_substring: asOptionalString(raw.expected_substring, `verify_rules[${index}].expected_substring`),
    allowed_prefixes: raw.allowed_prefixes !== undefined
      ? asStringArray(raw.allowed_prefixes, `verify_rules[${index}].allowed_prefixes`)
      : undefined,
    program: asOptionalString(raw.program, `verify_rules[${index}].program`),
    args: raw.args !== undefined ? asStringArray(raw.args, `verify_rules[${index}].args`) : undefined,
    cwd: asOptionalString(raw.cwd, `verify_rules[${index}].cwd`),
  };
}

function parseTaskSpecInput(raw: unknown, index: number): TaskSpecInput {
  if (!isRecord(raw)) {
    throw new TypeError(`tasks[${index}] must be an object`);
  }
  const templateRaw = raw.worker_template ?? "duya-coordinator-worker";
  if (typeof templateRaw !== "string" || !VALID_TEMPLATES.has(templateRaw as WorkerTemplate)) {
    throw new TypeError(`Invalid worker_template at tasks[${index}]: ${String(templateRaw)}`);
  }
  const actionsRaw = raw.actions ?? [];
  if (!Array.isArray(actionsRaw)) {
    throw new TypeError(`tasks[${index}].actions must be an array`);
  }
  const verifyRulesRaw = raw.verify_rules ?? [];
  if (!Array.isArray(verifyRulesRaw)) {
    throw new TypeError(`tasks[${index}].verify_rules must be an array`);
  }
  const grantsRaw = raw.grants ?? [];
  if (!Array.isArray(grantsRaw)) {
    throw new TypeError(`tasks[${index}].grants must be an array`);
  }
  return {
    id: asString(raw.id, `tasks[${index}].id`),
    title: asString(raw.title, `tasks[${index}].title`),
    prompt: asOptionalString(raw.prompt, `tasks[${index}].prompt`),
    worker_template: templateRaw as WorkerTemplate,
    depends_on: asStringArray(raw.depends_on, `tasks[${index}].depends_on`),
    max_attempts: raw.max_attempts !== undefined ? asPositiveInt(raw.max_attempts, `tasks[${index}].max_attempts`) : 2,
    isolate_worktree: typeof raw.isolate_worktree === "boolean" ? raw.isolate_worktree : undefined,
    allow_process: typeof raw.allow_process === "boolean" ? raw.allow_process : undefined,
    actions: actionsRaw.map((a, idx) => parseWorkerAction(a, idx)),
    verify_rules: verifyRulesRaw.map((r, idx) => parseVerificationRule(r, idx)),
    grants: grantsRaw as GrantSpec[],
  };
}

export function parseCoordinatorInboundMessage(raw: unknown): CoordinatorInboundMessage {
  if (!isRecord(raw) || typeof raw.kind !== "string") {
    throw new TypeError("Coordinator message must be an object with a string 'kind'");
  }
  switch (raw.kind) {
    case "project.start": {
      if (!Array.isArray(raw.tasks)) {
        throw new TypeError("project.start.tasks must be an array");
      }
      return {
        kind: "project.start",
        project_id: asString(raw.project_id, "project_id"),
        goal: asString(raw.goal, "goal"),
        memory_notes: asStringArray(raw.memory_notes, "memory_notes"),
        ...(raw.decision_notes !== undefined
          ? { decision_notes: asStringArray(raw.decision_notes, "decision_notes") }
          : {}),
        tasks: raw.tasks.map((t, i) => parseTaskSpecInput(t, i)),
      };
    }
    case "project.message": {
      const addTasksRaw = raw.add_tasks ?? [];
      if (!Array.isArray(addTasksRaw)) {
        throw new TypeError("project.message.add_tasks must be an array");
      }
      return {
        kind: "project.message",
        text: asOptionalString(raw.text, "text"),
        add_tasks: addTasksRaw.map((t, i) => parseTaskSpecInput(t, i)),
        cancel_task_ids: asStringArray(raw.cancel_task_ids, "cancel_task_ids"),
        add_memory_notes: asStringArray(raw.add_memory_notes, "add_memory_notes"),
        ...(raw.add_decision_notes !== undefined
          ? { add_decision_notes: asStringArray(raw.add_decision_notes, "add_decision_notes") }
          : {}),
      };
    }
    case "project.resolve": {
      const decision = raw.decision;
      if (decision !== "accept_existing" && decision !== "retry" && decision !== "abort") {
        throw new TypeError(`Invalid project.resolve decision: ${String(decision)}`);
      }
      return {
        kind: "project.resolve",
        task_id: asString(raw.task_id, "task_id"),
        decision,
        note: asOptionalString(raw.note, "note"),
        updated_actions: Array.isArray(raw.updated_actions)
          ? raw.updated_actions.map((a, idx) => parseWorkerAction(a, idx))
          : undefined,
        updated_verify_rules: Array.isArray(raw.updated_verify_rules)
          ? raw.updated_verify_rules.map((r, idx) => parseVerificationRule(r, idx))
          : undefined,
      };
    }
    case "project.worktree": {
      const action = raw.action;
      if (action !== "diff" && action !== "apply" && action !== "cleanup") {
        throw new TypeError(`Invalid project.worktree action: ${String(action)}`);
      }
      return {
        kind: "project.worktree",
        task_id: asString(raw.task_id, "task_id"),
        action,
      };
    }
    case "task.progress": {
      return {
        kind: "task.progress",
        project_id: asString(raw.project_id, "project_id"),
        task_id: asString(raw.task_id, "task_id"),
        attempt: asPositiveInt(raw.attempt, "attempt"),
        message: asString(raw.message, "message"),
        percent: typeof raw.percent === "number" ? raw.percent : undefined,
      };
    }
    case "task.question": {
      return {
        kind: "task.question",
        project_id: asString(raw.project_id, "project_id"),
        task_id: asString(raw.task_id, "task_id"),
        attempt: asPositiveInt(raw.attempt, "attempt"),
        question: asString(raw.question, "question"),
        options: raw.options !== undefined ? asStringArray(raw.options, "options") : undefined,
      };
    }
    case "task.result": {
      const status = raw.status;
      if (status !== "completed" && status !== "failed" && status !== "needs_human_reconcile") {
        throw new TypeError(`Invalid task.result status: ${String(status)}`);
      }
      return {
        kind: "task.result",
        project_id: asString(raw.project_id, "project_id"),
        task_id: asString(raw.task_id, "task_id"),
        attempt: asPositiveInt(raw.attempt, "attempt"),
        status,
        summary: asString(raw.summary, "summary"),
        outputs: (raw.outputs ?? undefined) as JsonValue | undefined,
        modified_paths: raw.modified_paths !== undefined
          ? asStringArray(raw.modified_paths, "modified_paths")
          : undefined,
        evidence: (raw.evidence ?? undefined) as JsonValue | undefined,
        error: asOptionalString(raw.error, "error"),
      };
    }
    default:
      throw new TypeError(`Unknown coordinator message kind: ${raw.kind}`);
  }
}

export function parseWorkerTaskAssignment(raw: unknown): WorkerTaskAssignment {
  if (!isRecord(raw) || raw.kind !== "task.assign" || raw.protocol !== COORDINATOR_PROTOCOL_ID) {
    throw new TypeError("Invalid WorkerTaskAssignment payload");
  }
  if (!Array.isArray(raw.actions)) {
    throw new TypeError("WorkerTaskAssignment.actions must be an array");
  }
  return {
    kind: "task.assign",
    protocol: COORDINATOR_PROTOCOL_ID,
    project_id: asString(raw.project_id, "project_id"),
    task_id: asString(raw.task_id, "task_id"),
    attempt: asPositiveInt(raw.attempt, "attempt"),
    title: asString(raw.title, "title"),
    parent_actor_id: asString(raw.parent_actor_id, "parent_actor_id"),
    correlation_id: asString(raw.correlation_id, "correlation_id"),
    actions: raw.actions.map((a, idx) => parseWorkerAction(a, idx)),
  };
}

export function parseProjectControlState(raw: unknown): ProjectControlState | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || raw.protocol !== COORDINATOR_PROTOCOL_ID) {
    throw new TypeError("Invalid ProjectControlState in checkpoint");
  }
  return raw as unknown as ProjectControlState;
}
