/**
 * @deprecated Retired wave-scheduler state machine kept only for legacy tests.
 * Native Coordinator runtime lives in `engine/native-coordinator.ts` and `engine/project-store.ts`.
 */
import type { JsonValue } from "@duya-ai/protocol";
import {
  COORDINATOR_PROTOCOL_ID,
  type ActiveWaitState,
  type ProjectControlState,
  type ProjectPhase,
  type ProjectResolveMessage,
  type TaskQuestionPayload,
  type TaskRecord,
  type TaskResultPayload,
  type TaskSpecInput,
  taskCorrelationId,
  waitCorrelationId,
} from "./protocol.js";

export function toTaskRecord(spec: TaskSpecInput): TaskRecord {
  return {
    id: spec.id,
    title: spec.title,
    ...(spec.prompt !== undefined ? { prompt: spec.prompt } : {}),
    worker_template: spec.worker_template ?? "duya-coordinator-worker",
    depends_on: [...(spec.depends_on ?? [])],
    status: "pending",
    active_attempt: 1,
    max_attempts: spec.max_attempts ?? 2,
    ...(spec.isolate_worktree !== undefined ? { isolate_worktree: spec.isolate_worktree } : {}),
    ...(spec.allow_process !== undefined ? { allow_process: spec.allow_process } : {}),
    actions: structuredClone(spec.actions ?? []),
    verify_rules: structuredClone(spec.verify_rules ?? []),
    grants: structuredClone(spec.grants ?? []),
  };
}

export function createProjectControlState(
  projectId: string,
  goal: string,
  tasks: readonly TaskSpecInput[],
  memoryNotes: readonly string[] = [],
  decisionNotes: readonly string[] = [],
): ProjectControlState {
  const taskMap: Record<string, TaskRecord> = {};
  for (const spec of tasks) {
    if (taskMap[spec.id]) {
      throw new Error(`Duplicate task id: ${spec.id}`);
    }
    taskMap[spec.id] = toTaskRecord(spec);
  }
  const state: ProjectControlState = {
    protocol: COORDINATOR_PROTOCOL_ID,
    project_id: projectId,
    goal,
    phase: "idle",
    wave: 0,
    projection_version: 1,
    active_wait: null,
    pending_human_question: null,
    recent_turns: [],
    memory_notes: [...memoryNotes],
    decision_notes: [...decisionNotes],
    tasks: taskMap,
  };
  state.phase = computeProjectPhase(state);
  return state;
}

export function appendConversationTurn(
  state: ProjectControlState,
  role: "human" | "coordinator",
  text: string,
  maxTurns = 12,
): ProjectControlState {
  const trimmed = text.trim();
  if (!trimmed) return state;
  const next = structuredClone(state);
  const turns = [...(next.recent_turns ?? []), { role, text: trimmed.slice(0, 1200) }];
  next.recent_turns = turns.slice(-maxTurns);
  return next;
}

export function computeProjectPhase(state: ProjectControlState): ProjectPhase {
  const all = Object.values(state.tasks);
  const hasRunning = all.some((t) => t.status === "running" || t.status === "verifying");
  const hasReady = findReadyTasks(state).length > 0;
  if (hasRunning || hasReady) return "active";
  if (state.pending_human_question) return "waiting_human";
  const needsHuman = all.some(
    (t) =>
      t.status === "needs_human_reconcile" ||
      t.status === "blocked" ||
      t.pending_question !== undefined,
  );
  if (needsHuman) return "waiting_human";
  return "idle";
}

export function findReadyTasks(state: ProjectControlState): TaskRecord[] {
  return Object.values(state.tasks)
    .filter((task) => {
      if (task.status !== "pending") return false;
      return task.depends_on.every((depId) => state.tasks[depId]?.status === "done");
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function getRunningTasks(state: ProjectControlState): TaskRecord[] {
  return Object.values(state.tasks)
    .filter((task) => task.status === "running" && typeof task.child_actor_id === "string")
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function isFencedAttempt(task: TaskRecord, attempt: number): boolean {
  return task.active_attempt === attempt;
}

export function addTasksToState(
  state: ProjectControlState,
  specs: readonly TaskSpecInput[],
): ProjectControlState {
  const next = structuredClone(state);
  for (const spec of specs) {
    if (next.tasks[spec.id]) {
      throw new Error(`Task id already exists: ${spec.id}`);
    }
    next.tasks[spec.id] = toTaskRecord(spec);
  }
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return next;
}

export function markTaskSpawning(
  state: ProjectControlState,
  taskId: string,
  spawnArgsSnapshot: JsonValue,
  worktreePath?: string,
): ProjectControlState {
  const next = structuredClone(state);
  const task = next.tasks[taskId];
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  task.status = "running";
  task.spawn_args_snapshot = spawnArgsSnapshot;
  if (worktreePath !== undefined) {
    task.worktree_path = worktreePath;
  }
  next.phase = computeProjectPhase(next);
  return next;
}

export function attachChildActorId(
  state: ProjectControlState,
  taskId: string,
  childActorId: string,
): ProjectControlState {
  const next = structuredClone(state);
  const task = next.tasks[taskId];
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  task.child_actor_id = childActorId;
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return next;
}

/**
 * Reuses an existing active_wait across crashes so `actors.wait` keeps the exact
 * same correlationId until the wait actually resolves and advances state.
 */
export function ensureActiveWait(state: ProjectControlState): {
  state: ProjectControlState;
  wait: ActiveWaitState | null;
} {
  if (state.active_wait && state.active_wait.child_actor_ids.length > 0) {
    return { state, wait: state.active_wait };
  }
  const running = getRunningTasks(state);
  if (running.length === 0) {
    return { state, wait: null };
  }
  const childActorIds = running.map((t) => t.child_actor_id as string);
  const messageCorrelations: Record<string, string> = {};
  for (const task of running) {
    messageCorrelations[task.child_actor_id as string] = taskCorrelationId(
      task.id,
      task.active_attempt,
    );
  }
  const wait: ActiveWaitState = {
    correlation_id: waitCorrelationId(state.project_id, state.wave),
    child_actor_ids: childActorIds,
    message_correlations: messageCorrelations,
  };
  const next = structuredClone(state);
  next.active_wait = wait;
  return { state: next, wait };
}

/**
 * Clears active_wait and increments wave ONLY after a wait completes or is
 * interrupted and produces state progress.
 */
export function advanceWaveAfterWait(state: ProjectControlState): ProjectControlState {
  if (!state.active_wait) return state;
  const next = structuredClone(state);
  next.active_wait = null;
  next.wave += 1;
  return next;
}

export interface ReceiptApplicationResult {
  state: ProjectControlState;
  ignored: boolean;
  reason?: string;
  needsVerification?: string;
}

export function applyTaskQuestion(
  state: ProjectControlState,
  question: TaskQuestionPayload,
): { state: ProjectControlState; ignored: boolean } {
  const task = state.tasks[question.task_id];
  if (!task || !isFencedAttempt(task, question.attempt)) {
    return { state, ignored: true };
  }
  const next = structuredClone(state);
  next.tasks[question.task_id].pending_question = question;
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return { state: next, ignored: false };
}

export function applyTaskReceipt(
  state: ProjectControlState,
  receipt: TaskResultPayload,
): ReceiptApplicationResult {
  const existing = state.tasks[receipt.task_id];
  if (!existing) {
    return { state, ignored: true, reason: "unknown_task" };
  }
  if (!isFencedAttempt(existing, receipt.attempt)) {
    return { state, ignored: true, reason: "stale_attempt" };
  }
  if (existing.status === "done") {
    return { state, ignored: true, reason: "already_done" };
  }

  const next = structuredClone(state);
  const task = next.tasks[receipt.task_id];
  task.last_receipt = receipt;
  task.pending_question = undefined;

  if (receipt.status === "needs_human_reconcile") {
    task.status = "needs_human_reconcile";
    task.reconcile_evidence = receipt.evidence ?? { summary: receipt.summary };
    task.last_error = receipt.error ?? receipt.summary;
    next.projection_version += 1;
    next.phase = computeProjectPhase(next);
    return { state: next, ignored: false };
  }

  if (receipt.status === "failed") {
    task.last_error = receipt.error ?? receipt.summary;
    if (task.active_attempt < task.max_attempts) {
      task.active_attempt += 1;
      task.status = "pending";
      task.child_actor_id = undefined;
      task.spawn_args_snapshot = undefined;
    } else {
      task.status = "blocked";
    }
    next.projection_version += 1;
    next.phase = computeProjectPhase(next);
    return { state: next, ignored: false };
  }

  task.status = "verifying";
  task.last_error = undefined;
  task.reconcile_evidence = undefined;
  next.phase = computeProjectPhase(next);
  return { state: next, ignored: false, needsVerification: task.id };
}

export function applyVerificationOutcome(
  state: ProjectControlState,
  taskId: string,
  outcome: {
    ok: boolean;
    failures: string[];
    summaryNote?: string;
    diffSummary?: TaskRecord["diff_summary"];
  },
): ProjectControlState {
  const next = structuredClone(state);
  const task = next.tasks[taskId];
  if (!task) throw new Error(`Unknown task for verification: ${taskId}`);

  if (outcome.ok) {
    task.status = "done";
    task.last_error = undefined;
    task.reconcile_evidence = undefined;
    if (outcome.diffSummary) {
      task.diff_summary = outcome.diffSummary;
    }
    if (outcome.summaryNote) {
      next.memory_notes.push(outcome.summaryNote);
    }
  } else {
    task.last_error = outcome.failures.join("; ");
    if (task.active_attempt < task.max_attempts) {
      task.active_attempt += 1;
      task.status = "pending";
      task.child_actor_id = undefined;
      task.spawn_args_snapshot = undefined;
    } else {
      task.status = "blocked";
    }
  }
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return next;
}

export function applyHumanResolution(
  state: ProjectControlState,
  resolution: ProjectResolveMessage,
): ProjectControlState {
  const next = structuredClone(state);
  const task = next.tasks[resolution.task_id];
  if (!task) {
    throw new Error(`Unknown task in project.resolve: ${resolution.task_id}`);
  }
  next.decision_notes = [
    ...(next.decision_notes ?? []),
    `[resolve:${task.id}:${resolution.decision}] ${resolution.note ?? "confirmed"}`,
  ];
  if (resolution.decision === "accept_existing") {
    task.status = "done";
    task.reconcile_evidence = undefined;
    task.last_error = undefined;
    task.pending_question = undefined;
    if (resolution.note) {
      next.memory_notes.push(`[resolved:${task.id}] ${resolution.note}`);
    }
  } else if (resolution.decision === "retry") {
    task.active_attempt += 1;
    if (task.active_attempt > task.max_attempts) {
      task.max_attempts = task.active_attempt;
    }
    task.status = "pending";
    task.child_actor_id = undefined;
    task.spawn_args_snapshot = undefined;
    task.reconcile_evidence = undefined;
    task.last_error = undefined;
    task.pending_question = undefined;
    if (resolution.updated_actions) {
      task.actions = structuredClone(resolution.updated_actions);
    }
    if (resolution.updated_verify_rules) {
      task.verify_rules = structuredClone(resolution.updated_verify_rules);
    }
  } else {
    task.status = "blocked";
    task.last_error = resolution.note ?? "Aborted by human operator";
  }
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return next;
}

export function handleUnexpectedChildTermination(
  state: ProjectControlState,
  childActorId: string,
  childStatus: string,
): ProjectControlState {
  const task = Object.values(state.tasks).find(
    (t) => t.status === "running" && t.child_actor_id === childActorId,
  );
  if (!task) return state;
  const next = structuredClone(state);
  const target = next.tasks[task.id];
  target.last_error = `Child actor ${childActorId} terminated (${childStatus}) without receipt`;
  if (target.active_attempt < target.max_attempts) {
    target.active_attempt += 1;
    target.status = "pending";
    target.child_actor_id = undefined;
    target.spawn_args_snapshot = undefined;
  } else {
    target.status = "blocked";
  }
  next.projection_version += 1;
  next.phase = computeProjectPhase(next);
  return next;
}
