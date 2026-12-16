import { parseProjectAgent, parseTrackedTask, type CoordinatorAgentView, type CoordinatorConstraintView, type CoordinatorWorktreeDiffView } from "../presentation.js";
import type { ActorRecord, JournalEvent, JsonValue, TrapRecord } from "@duya-ai/protocol";
import {
  COORDINATOR_CONTEXT_PATH,
  COORDINATOR_DECISIONS_PATH,
  COORDINATOR_PLAN_PATH,
  COORDINATOR_PROTOCOL_ID,
  COORDINATOR_STATUS_PATH,
  sha256Hex,
  type ProjectPhase,
  type TaskStatus,
} from "../protocol.js";

export {
  COORDINATOR_CONTEXT_PATH,
  COORDINATOR_DECISIONS_PATH,
  COORDINATOR_PLAN_PATH,
  COORDINATOR_PROTOCOL_ID,
  COORDINATOR_STATUS_PATH,
};

export type CoordinatorInspectorTab = "tasks" | "outputs" | "memory";
export type CoordinatorFocusArea = "composer" | "tasks" | "blocker";
export type CoordinatorConnectionState = "connected" | "reconnecting" | "disconnected";

export interface CoordinatorTaskVerification {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly passedChecks: readonly string[];
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface CoordinatorTaskVm {
  readonly id: string;
  readonly title: string;
  readonly workerTemplate: string;
  readonly status: TaskStatus;
  readonly dependsOn: readonly string[];
  readonly trackedStatus?: string;
  readonly agentIds?: readonly string[];
  readonly priority?: string;
  readonly description?: string;
  readonly notes?: readonly string[];
  readonly references?: readonly string[];
  readonly activeAttempt: number;
  readonly maxAttempts: number;
  readonly childActorId?: string;
  readonly worktreePath?: string;
  readonly worktreeApplied?: boolean;
  readonly worktreeCleaned?: boolean;
  readonly changedFiles: readonly string[];
  readonly diffStat?: string;
  readonly diffSummary?: string;
  readonly lastError?: string;
  readonly reconcileEvidence?: JsonValue;
  readonly pendingQuestion?: {
    readonly question: string;
    readonly options: readonly string[];
    readonly attempt: number;
  };
  readonly verification?: CoordinatorTaskVerification;
  readonly startedAtMs?: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
  readonly lastProgressMessage?: string;
}

export interface CoordinatorTrapVm {
  readonly trapId: string;
  readonly actorId: string;
  readonly taskId?: string;
  readonly resource: string;
  readonly action: string;
  readonly program?: string;
  readonly args?: readonly string[];
  readonly prompt: JsonValue;
  readonly payloadHash: string;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface CoordinatorTimelineItem {
  readonly id: string;
  readonly seq: number;
  readonly actorId: string;
  readonly createdAtMs: number;
  readonly tier: "foreground" | "background";
  readonly kind:
    | "human_message"
    | "coordinator_reply"
    | "question"
    | "reconcile"
    | "trap"
    | "error"
    | "task_spawned"
    | "task_progress"
    | "reconciled"
    | "task_verified"
    | "memory_updated"
    | "phase"
    | "worktree";
  readonly title: string;
  readonly body?: string;
  readonly taskId?: string;
  readonly trapId?: string;
  readonly options?: readonly string[];
  readonly evidence?: JsonValue;
  readonly payloadHash?: string;
  readonly verboseDetails: readonly string[];
  readonly durationMs?: number;
}

export interface CoordinatorTaskGroups {
  readonly actionNeeded: readonly CoordinatorTaskVm[];
  readonly readyForReview: readonly CoordinatorTaskVm[];
  readonly inProgress: readonly CoordinatorTaskVm[];
  readonly done: readonly CoordinatorTaskVm[];
}

export interface CoordinatorPendingAction {
  readonly id: string;
  readonly kind: "trap" | "reconcile" | "question" | "blocked" | "review";
  readonly priority: number;
  readonly taskId?: string;
  readonly trapId?: string;
  readonly actorId?: string;
  readonly title: string;
  readonly detail: string;
  readonly hint: string;
  readonly payloadHash?: string;
  readonly options?: readonly string[];
  readonly evidence?: JsonValue;
}

export interface CoordinatorMemoryState {
  readonly decisions: readonly string[];
  readonly context: readonly string[];
}

export interface CoordinatorBudgetState {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicrosUsd: number;
  readonly invocations: number;
  readonly readBytes: number;
  readonly maxCostMicrosUsd: number | null;
  readonly maxInputTokens: number | null;
  readonly maxInvocations: number | null;
  readonly checkpointSeq: number;
}

export interface CoordinatorDiffViewerState {
  readonly taskId: string;
  readonly worktreePath?: string;
  readonly verification?: CoordinatorTaskVerification;
  readonly files: readonly {
    readonly path: string;
    readonly status: string;
    readonly additions: number | null;
    readonly removals: number | null;
  }[];
  readonly patchLines: readonly string[];
  readonly scrollOffset: number;
  readonly loading: boolean;
  readonly error?: string;
}

export interface CoordinatorChildPeekTarget {
  readonly actorId: string;
  readonly taskId?: string;
  readonly title?: string;
  readonly workerTemplate?: string;
}

export interface CoordinatorViewState {
  readonly actorId: string;
  readonly actor: ActorRecord | null;
  readonly projectId: string | null;
  readonly goal: string;
  readonly phase: ProjectPhase;
  readonly wave: number;
  readonly native: boolean;
  readonly agents: Readonly<Record<string, CoordinatorAgentView>>;
  readonly childActors: Readonly<Record<string, ActorRecord>>;
  readonly documents: Readonly<Record<string, string>>;
  readonly constraints: readonly CoordinatorConstraintView[];
  readonly agentWorktreeDiffs: Readonly<Record<string, CoordinatorWorktreeDiffView>>;
  readonly selectedDocument?: string;
  readonly tasks: Readonly<Record<string, CoordinatorTaskVm>>;
  readonly taskGroups: CoordinatorTaskGroups;
  readonly orderedTaskIds: readonly string[];
  readonly openTraps: readonly CoordinatorTrapVm[];
  readonly pendingProjectQuestion: {
    readonly seq: number;
    readonly question: string;
    readonly options: readonly string[];
  } | null;
  readonly pendingActions: readonly CoordinatorPendingAction[];
  readonly timeline: readonly CoordinatorTimelineItem[];
  readonly memory: CoordinatorMemoryState;
  readonly budget: CoordinatorBudgetState;
  readonly worktreePatches: Readonly<Record<string, string>>;
  readonly activeTab: CoordinatorInspectorTab;
  readonly drawerOpen: boolean;
  readonly verbose: boolean;
  readonly selectedTaskId: string | null;
  readonly focusedArea: CoordinatorFocusArea;
  readonly focusedActionId: string | null;
  readonly scrollOffset: number;
  readonly unreadUpdates: number;
  readonly submittingIds: readonly string[];
  readonly connectionState: CoordinatorConnectionState;
  readonly diffViewer: CoordinatorDiffViewerState | null;
  readonly activeChildPeek: CoordinatorChildPeekTarget | null;
  readonly seenEventKeys: readonly string[];
  readonly lastError: string | null;
}

export interface CoordinatorWorkspaceFilesInput {
  readonly planMd?: string | null;
  readonly statusMd?: string | null;
  readonly contextMd?: string | null;
  readonly decisionsMd?: string | null;
}

export type CoordinatorViewAction =
  | { type: "select_document"; path: string; openDrawer: boolean }
  | {
      type: "hydrate";
      actor: ActorRecord;
      childActors?: readonly ActorRecord[];
      traps?: readonly TrapRecord[];
      workspaceFiles?: CoordinatorWorkspaceFilesInput;
      events?: readonly JournalEvent[];
    }
  | { type: "actor_synced"; actor: ActorRecord }
  | { type: "traps_synced"; traps: readonly TrapRecord[]; childActors?: readonly ActorRecord[] }
  | { type: "workspace_synced"; files: CoordinatorWorkspaceFilesInput }
  | { type: "journal_event"; event: JournalEvent }
  | { type: "set_connection_state"; state: CoordinatorConnectionState; error?: string | null }
  | { type: "set_tab"; tab: CoordinatorInspectorTab; openDrawer?: boolean }
  | { type: "toggle_drawer"; open?: boolean }
  | { type: "toggle_verbose"; verbose?: boolean }
  | { type: "select_task"; taskId: string | null }
  | { type: "select_task_delta"; delta: number }
  | { type: "set_focus"; area: CoordinatorFocusArea; actionId?: string | null }
  | { type: "jump_next_action" }
  | { type: "scroll_timeline"; delta: number; maxOffset?: number }
  | { type: "jump_timeline_bottom" }
  | { type: "begin_submit"; id: string }
  | { type: "end_submit"; id: string; error?: string | null }
  | { type: "open_diff"; state: CoordinatorDiffViewerState }
  | { type: "scroll_diff"; delta: number }
  | { type: "close_diff" }
  | { type: "set_child_peek"; target: CoordinatorChildPeekTarget | null };

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function normalizeTaskStatus(raw: unknown): TaskStatus {
  if (
    raw === "pending" ||
    raw === "running" ||
    raw === "verifying" ||
    raw === "done" ||
    raw === "needs_human_reconcile" ||
    raw === "blocked"
  ) {
    return raw;
  }
  return "pending";
}

function computePayloadHash(value: unknown): string {
  const serialized = JSON.stringify(value ?? null) ?? "null";
  return sha256Hex(serialized).slice(0, 16);
}

function appendUniqueLines(existing: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const item of additions) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    next.push(trimmed);
  }
  return next;
}

export function parseMarkdownBulletList(markdown: string | null | undefined): string[] {
  if (!markdown) return [];
  const items: string[] = [];
  for (const line of markdown.split("\n")) {
    const match = /^\s*-\s+(.+)$/.exec(line);
    if (!match) continue;
    const body = match[1]!.trim();
    if (!body || body.startsWith("**Goal**:")) continue;
    items.push(body);
  }
  return items;
}

export function parsePlanMarkdown(markdown: string | null | undefined): {
  projectId: string | null;
  goal: string | null;
  phase: ProjectPhase | null;
  wave: number | null;
  tasks: Record<string, CoordinatorTaskVm>;
} {
  if (!markdown) {
    return { projectId: null, goal: null, phase: null, wave: null, tasks: {} };
  }
  let projectId: string | null = null;
  let goal: string | null = null;
  let phase: ProjectPhase | null = null;
  let wave: number | null = null;
  const tasks: Record<string, CoordinatorTaskVm> = {};

  for (const line of markdown.split("\n")) {
    const titleMatch = /^#\s+Project Plan:\s+(.+)$/.exec(line.trim());
    if (titleMatch) {
      projectId = titleMatch[1]!.trim();
      continue;
    }
    const goalMatch = /^-\s+\*\*Goal\*\*:\s+(.+)$/.exec(line.trim());
    if (goalMatch) {
      goal = goalMatch[1]!.trim();
      continue;
    }
    const phaseMatch = /^-\s+\*\*Phase\*\*:\s+`([^`]+)`/.exec(line.trim());
    if (phaseMatch) {
      const p = phaseMatch[1]!.trim();
      if (p === "idle" || p === "active" || p === "waiting_human") phase = p;
      continue;
    }
    const waveMatch = /^-\s+\*\*Wave\*\*:\s+`(\d+)`/.exec(line.trim());
    if (waveMatch) {
      wave = Number.parseInt(waveMatch[1]!, 10);
      continue;
    }
    const taskMatch =
      /^-\s+\[[ x]\]\s+\*\*([^*]+)\*\*:\s+(.+?)\s+—\s+`([^`]+)`\s+\(attempt\s+(\d+)\/(\d+),\s+worker:\s+`([^`]+)`\)(?:\s+\(depends on:\s+([^)]+)\))?/.exec(
        line.trim(),
      );
    if (taskMatch) {
      const id = taskMatch[1]!.trim();
      const title = taskMatch[2]!.trim();
      const status = normalizeTaskStatus(taskMatch[3]!.trim());
      const activeAttempt = Number.parseInt(taskMatch[4]!, 10) || 1;
      const maxAttempts = Number.parseInt(taskMatch[5]!, 10) || 2;
      const workerTemplate = taskMatch[6]!.trim();
      const dependsOn = taskMatch[7]
        ? taskMatch[7].split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      tasks[id] = {
        id,
        title,
        status,
        activeAttempt,
        maxAttempts,
        workerTemplate,
        dependsOn,
        changedFiles: [],
      };
    }
  }

  return { projectId, goal, phase, wave, tasks };
}

export function parseStatusMarkdown(markdown: string | null | undefined): {
  tasks: Record<string, Partial<CoordinatorTaskVm>>;
} {
  if (!markdown) return { tasks: {} };
  const tasks: Record<string, Partial<CoordinatorTaskVm>> = {};
  const lines = markdown.split("\n");
  let currentSection: "none" | "attention" | "diffs" = "none";
  let currentTaskId: string | null = null;
  let inJson = false;
  let jsonBuf: string[] = [];
  let inDiff = false;
  let diffBuf: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.startsWith("## Needs Human Attention")) {
      currentSection = "attention";
      currentTaskId = null;
      continue;
    }
    if (line.startsWith("## Worktree Diff Summaries")) {
      currentSection = "diffs";
      currentTaskId = null;
      continue;
    }
    if (line.startsWith("| `")) {
      const cols = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      if (cols.length >= 5) {
        const id = cols[0]!.replace(/^`|`$/g, "");
        const status = normalizeTaskStatus(cols[1]!.replace(/^`|`$/g, ""));
        const attemptParts = cols[2]!.split("/");
        const activeAttempt = Number.parseInt(attemptParts[0] ?? "1", 10) || 1;
        const maxAttempts = Number.parseInt(attemptParts[1] ?? "2", 10) || 2;
        const rawChild = cols[3]!.replace(/^`|`$/g, "");
        const childActorId = rawChild && rawChild !== "-" ? rawChild : undefined;
        const detail = cols[4] && cols[4] !== "-" ? cols[4].replace(/\\\|/g, "|") : undefined;
        tasks[id] = {
          ...tasks[id],
          id,
          status,
          activeAttempt,
          maxAttempts,
          ...(childActorId ? { childActorId } : {}),
          ...(status === "needs_human_reconcile" || status === "blocked"
            ? { lastError: detail }
            : {}),
        };
      }
      continue;
    }
    if (currentSection === "attention") {
      const h3 = /^###\s+([^\s(]+)\s+\(`([^`]+)`\)/.exec(line);
      if (h3) {
        currentTaskId = h3[1]!;
        inJson = false;
        jsonBuf = [];
        continue;
      }
      if (!currentTaskId) continue;
      if (line.startsWith("```json")) {
        inJson = true;
        jsonBuf = [];
        continue;
      }
      if (inJson && line.startsWith("```")) {
        inJson = false;
        try {
          const parsed = JSON.parse(jsonBuf.join("\n")) as JsonValue;
          tasks[currentTaskId] = { ...tasks[currentTaskId], reconcileEvidence: parsed };
        } catch {
          // Ignore malformed evidence snippet
        }
        continue;
      }
      if (inJson) {
        jsonBuf.push(line);
        continue;
      }
      const reason = /^-\s+\*\*Reason\*\*:\s+(.+)$/.exec(line);
      if (reason) {
        tasks[currentTaskId] = { ...tasks[currentTaskId], lastError: reason[1]!.trim() };
      }
      const q = /^-\s+\*\*Question\*\*:\s+(.+)$/.exec(line);
      if (q) {
        tasks[currentTaskId] = {
          ...tasks[currentTaskId],
          pendingQuestion: {
            question: q[1]!.trim(),
            options: [],
            attempt: tasks[currentTaskId]?.activeAttempt ?? 1,
          },
        };
      }
    } else if (currentSection === "diffs") {
      const h3 = /^###\s+([^\s(]+)\s+\(`([^`]+)`\)/.exec(line);
      if (h3) {
        currentTaskId = h3[1]!;
        tasks[currentTaskId] = { ...tasks[currentTaskId], worktreePath: h3[2]! };
        inDiff = false;
        diffBuf = [];
        continue;
      }
      if (!currentTaskId) continue;
      if (line.startsWith("```diff")) {
        inDiff = true;
        diffBuf = [];
        continue;
      }
      if (inDiff && line.startsWith("```")) {
        inDiff = false;
        tasks[currentTaskId] = { ...tasks[currentTaskId], diffSummary: diffBuf.join("\n") };
        continue;
      }
      if (inDiff) {
        diffBuf.push(rawLine);
        continue;
      }
      const changed = /^-\s+\*\*Changed Files\*\*:\s+(.+)$/.exec(line);
      if (changed && changed[1] !== "_none_") {
        const files = changed[1]!
          .split(",")
          .map((s) => s.trim().replace(/^`|`$/g, ""))
          .filter(Boolean);
        tasks[currentTaskId] = { ...tasks[currentTaskId], changedFiles: files };
      }
      const stat = /^-\s+\*\*Diff Stat\*\*:\s+`([^`]+)`/.exec(line);
      if (stat) {
        tasks[currentTaskId] = { ...tasks[currentTaskId], diffStat: stat[1]!.replace(/ \| /g, "\n") };
      }
    }
  }

  return { tasks };
}

function buildVerificationChecks(
  ok: boolean,
  failures: readonly string[],
  evidence: Readonly<Record<string, unknown>>,
): CoordinatorTaskVerification {
  const passedChecks: string[] = [];
  for (const [key, val] of Object.entries(evidence)) {
    const rec = asObj(val);
    const kind = typeof rec.kind === "string" ? rec.kind : key;
    if (kind === "file_sha256") {
      if (rec.exists !== false && rec.expected === rec.actual) {
        passedChecks.push(`file_sha256: ${String(rec.path ?? key)}`);
      }
    } else if (kind === "file_contains") {
      if (rec.matched === true) {
        passedChecks.push(`file_contains: ${String(rec.path ?? key)}`);
      }
    } else if (kind === "path_allowlist") {
      if (Array.isArray(rec.violations) && rec.violations.length === 0) {
        passedChecks.push("path_allowlist: ok");
      }
    } else if (kind === "command_exit_zero") {
      if (rec.exit_code === 0) {
        passedChecks.push(`command_exit_zero: ${String(rec.program ?? key)}`);
      }
    }
  }
  if (ok && passedChecks.length === 0 && failures.length === 0) {
    passedChecks.push("verification_gate: passed");
  }
  return { ok, failures, passedChecks, evidence };
}

export function deriveTaskGroups(
  tasks: Readonly<Record<string, CoordinatorTaskVm>>,
  openTraps: readonly CoordinatorTrapVm[],
): {
  taskGroups: CoordinatorTaskGroups;
  orderedTaskIds: string[];
} {
  const trapActorIds = new Set(openTraps.map((t) => t.actorId));
  const trapTaskIds = new Set(openTraps.map((t) => t.taskId).filter((v): v is string => Boolean(v)));
  const all = Object.values(tasks).sort((a, b) => a.id.localeCompare(b.id));

  const actionNeeded: CoordinatorTaskVm[] = [];
  const readyForReview: CoordinatorTaskVm[] = [];
  const inProgress: CoordinatorTaskVm[] = [];
  const done: CoordinatorTaskVm[] = [];

  for (const task of all) {
    const hasTrap =
      trapTaskIds.has(task.id) || (task.childActorId ? trapActorIds.has(task.childActorId) : false);
    if (
      hasTrap ||
      task.status === "needs_human_reconcile" ||
      task.status === "blocked" ||
      task.pendingQuestion !== undefined
    ) {
      actionNeeded.push(task);
    } else if (
      task.status === "done" &&
      !task.worktreeApplied &&
      !task.worktreeCleaned &&
      (Boolean(task.worktreePath) || task.changedFiles.length > 0)
    ) {
      readyForReview.push(task);
    } else if (task.status === "running" || task.status === "verifying" || task.status === "pending") {
      inProgress.push(task);
    } else {
      done.push(task);
    }
  }

  return {
    taskGroups: { actionNeeded, readyForReview, inProgress, done },
    orderedTaskIds: [
      ...actionNeeded.map((t) => t.id),
      ...readyForReview.map((t) => t.id),
      ...inProgress.map((t) => t.id),
      ...done.map((t) => t.id),
    ],
  };
}

export function derivePendingActions(
  tasks: Readonly<Record<string, CoordinatorTaskVm>>,
  openTraps: readonly CoordinatorTrapVm[],
  pendingProjectQuestion: CoordinatorViewState["pendingProjectQuestion"],
  taskGroups: CoordinatorTaskGroups,
): CoordinatorPendingAction[] {
  const actions: CoordinatorPendingAction[] = [];

  // Priority 0: AWAITING_TRAP
  for (const trap of openTraps) {
    const cmdText = trap.program
      ? `${trap.program}${trap.args?.length ? " " + trap.args.join(" ") : ""}`
      : `${trap.resource}.${trap.action}`;
    actions.push({
      id: `trap:${trap.trapId}`,
      kind: "trap",
      priority: 0,
      trapId: trap.trapId,
      taskId: trap.taskId,
      actorId: trap.actorId,
      title: `Approval Required${trap.taskId ? ` (${trap.taskId})` : ""}`,
      detail: cmdText,
      hint: "[Shift+Y] Approve · [n] Reject",
      payloadHash: trap.payloadHash,
    });
  }

  // Priority 1: needs_human_reconcile
  for (const task of taskGroups.actionNeeded) {
    if (task.status !== "needs_human_reconcile") continue;
    actions.push({
      id: `reconcile:${task.id}`,
      kind: "reconcile",
      priority: 1,
      taskId: task.id,
      actorId: task.childActorId,
      title: `Conflict Reconcile (${task.id})`,
      detail: task.lastError ?? "External conflict requires manual resolution",
      hint: "[a] Accept · [r] Retry · [x] Abort (Enter disabled)",
      evidence: task.reconcileEvidence,
    });
  }

  // Priority 2: task.question & coordinator.question
  for (const task of Object.values(tasks)) {
    if (!task.pendingQuestion) continue;
    actions.push({
      id: `question:task:${task.id}`,
      kind: "question",
      priority: 2,
      taskId: task.id,
      actorId: task.childActorId,
      title: `Task Question (${task.id})`,
      detail: task.pendingQuestion.question,
      hint:
        task.pendingQuestion.options.length > 0
          ? "[1-9] Pick option or type reply in composer"
          : "Type reply in composer",
      options: task.pendingQuestion.options,
    });
  }
  if (pendingProjectQuestion) {
    actions.push({
      id: `question:project:${pendingProjectQuestion.seq}`,
      kind: "question",
      priority: 2,
      title: "Coordinator Question",
      detail: pendingProjectQuestion.question,
      hint:
        pendingProjectQuestion.options.length > 0
          ? "[1-9] Pick option or type reply in composer"
          : "Type reply in composer",
      options: pendingProjectQuestion.options,
    });
  }

  // Priority 3: blocked tasks
  for (const task of taskGroups.actionNeeded) {
    if (task.status !== "blocked") continue;
    actions.push({
      id: `blocked:${task.id}`,
      kind: "blocked",
      priority: 3,
      taskId: task.id,
      actorId: task.childActorId,
      title: `Task Blocked (${task.id})`,
      detail: task.lastError ?? "Circuit breaker tripped",
      hint: "[r] Retry · [x] Abort · or /resolve",
    });
  }

  // Priority 4: readyForReview
  for (const task of taskGroups.readyForReview) {
    actions.push({
      id: `review:${task.id}`,
      kind: "review",
      priority: 4,
      taskId: task.id,
      actorId: task.childActorId,
      title: `Ready for Review (${task.id})`,
      detail: `${task.changedFiles.length} changed file(s)${task.worktreePath ? ` · ${task.worktreePath}` : ""}`,
      hint: "[d] Diff · [a] Apply",
    });
  }

  actions.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return actions;
}

function deriveBudgetState(
  actor: ActorRecord | null,
  childActors: readonly ActorRecord[] = [],
): CoordinatorBudgetState {
  const all = actor ? [actor, ...childActors] : [...childActors];
  let inputTokens = 0;
  let outputTokens = 0;
  let costMicrosUsd = 0;
  let invocations = 0;
  let readBytes = 0;
  for (const a of all) {
    inputTokens += a.usage.input_tokens;
    outputTokens += a.usage.output_tokens;
    costMicrosUsd += a.usage.cost_micros_usd;
    invocations += a.usage.invocations;
    readBytes += a.usage.read_bytes;
  }
  return {
    inputTokens,
    outputTokens,
    costMicrosUsd,
    invocations,
    readBytes,
    maxCostMicrosUsd: actor?.budget.max_cost_micros_usd ?? null,
    maxInputTokens: actor?.budget.max_input_tokens ?? null,
    maxInvocations: actor?.budget.max_invocations ?? null,
    checkpointSeq: actor?.latest_cp_seq ?? 0,
  };
}

function mapTrapsToVm(
  traps: readonly TrapRecord[],
  tasks: Readonly<Record<string, CoordinatorTaskVm>>,
  timeline: readonly CoordinatorTimelineItem[],
): CoordinatorTrapVm[] {
  const taskByChild = new Map<string, string>();
  for (const task of Object.values(tasks)) {
    if (task.childActorId) taskByChild.set(task.childActorId, task.id);
  }
  const cliInfoByTrap = new Map<
    string,
    { taskId?: string; program?: string; args?: readonly string[] }
  >();
  for (const item of timeline) {
    if (item.kind === "trap" && item.trapId) {
      const ev = asObj(item.evidence);
      cliInfoByTrap.set(item.trapId, {
        taskId: item.taskId,
        program: typeof ev.program === "string" ? ev.program : undefined,
        args: Array.isArray(ev.args) ? asStringArray(ev.args) : undefined,
      });
    }
  }
  return traps
    .filter((t) => t.status === "OPEN")
    .map((t) => {
      const cliInfo = cliInfoByTrap.get(t.trap_id);
      const promptObj = asObj(t.prompt);
      const program =
        cliInfo?.program ??
        (typeof promptObj.program === "string" ? promptObj.program : undefined);
      const args =
        cliInfo?.args ??
        (Array.isArray(promptObj.args) ? asStringArray(promptObj.args) : undefined);
      return {
        trapId: t.trap_id,
        actorId: t.actor_id,
        taskId: cliInfo?.taskId ?? taskByChild.get(t.actor_id),
        resource: t.resource,
        action: t.action,
        program,
        args,
        prompt: t.prompt,
        payloadHash:
          t.request_hash ||
          computePayloadHash({
            resource: t.resource,
            action: t.action,
            prompt: t.prompt,
          }),
        reason: t.kind || "policy:ask",
        createdAtMs: t.created_at_ms,
      };
    });
}

function deriveNativePendingActions(
  agents: Readonly<Record<string, CoordinatorAgentView>>,
  openTraps: readonly CoordinatorTrapVm[],
  pendingProjectQuestion: CoordinatorViewState["pendingProjectQuestion"],
): CoordinatorPendingAction[] {
  const base = derivePendingActions({}, openTraps, pendingProjectQuestion, {
    actionNeeded: [], readyForReview: [], inProgress: [], done: [],
  });
  for (const agent of Object.values(agents)) {
    if (agent.archived) continue;
    if (agent.status === "FAILED" || agent.stallReason) {
      base.push({
        id: `agent-blocked:${agent.id}`,
        kind: "blocked",
        priority: 3,
        taskId: agent.id,
        actorId: agent.id,
        title: `Agent Attention (${agent.label})`,
        detail: agent.stallReason ? `Stalled: ${agent.stallReason}` : `Status: ${agent.status}`,
        hint: `/peek ${agent.id} · /steer ${agent.id} · /stop ${agent.id}`,
      });
    } else if (agent.worktree && !agent.worktreeApplied && !agent.worktreeCleaned) {
      const filesCount = agent.changedFiles?.length ?? 0;
      base.push({
        id: `agent-review:${agent.id}`,
        kind: "review",
        priority: 4,
        taskId: agent.id,
        actorId: agent.id,
        title: `Worktree Ready (${agent.label})`,
        detail: `${filesCount > 0 ? `${filesCount} changed file(s) · ` : ""}${agent.worktree}`,
        hint: "[d] Diff · [a] Apply",
      });
    }
  }
  base.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return base;
}

function finalizeDerived(state: CoordinatorViewState): CoordinatorViewState {
  const { taskGroups, orderedTaskIds } = deriveTaskGroups(state.tasks, state.openTraps);
  const pendingActions = state.native
    ? deriveNativePendingActions(state.agents, state.openTraps, state.pendingProjectQuestion)
    : derivePendingActions(state.tasks, state.openTraps, state.pendingProjectQuestion, taskGroups);
  const selectedTaskId =
    state.selectedTaskId && state.tasks[state.selectedTaskId]
      ? state.selectedTaskId
      : orderedTaskIds[0] ?? null;
  const focusedActionId =
    state.focusedActionId && pendingActions.some((a) => a.id === state.focusedActionId)
      ? state.focusedActionId
      : pendingActions[0]?.id ?? null;
  const focusedArea =
    state.focusedArea === "blocker" && pendingActions.length === 0
      ? "composer"
      : state.focusedArea;

  return {
    ...state,
    taskGroups,
    orderedTaskIds,
    pendingActions,
    selectedTaskId,
    focusedActionId,
    focusedArea,
  };
}

export function createInitialCoordinatorViewState(actorId: string): CoordinatorViewState {
  return {
    actorId,
    actor: null,
    projectId: null,
    goal: "",
    phase: "idle",
    wave: 0,
    native: false,
    agents: {},
    childActors: {},
    documents: {},
    constraints: [],
    agentWorktreeDiffs: {},
    tasks: {},
    taskGroups: { actionNeeded: [], readyForReview: [], inProgress: [], done: [] },
    orderedTaskIds: [],
    openTraps: [],
    pendingProjectQuestion: null,
    pendingActions: [],
    timeline: [],
    memory: { decisions: [], context: [] },
    budget: deriveBudgetState(null),
    worktreePatches: {},
    activeTab: "tasks",
    drawerOpen: false,
    verbose: false,
    selectedTaskId: null,
    focusedArea: "composer",
    focusedActionId: null,
    scrollOffset: 0,
    unreadUpdates: 0,
    submittingIds: [],
    connectionState: "connected",
    diffViewer: null,
    activeChildPeek: null,
    seenEventKeys: [],
    lastError: null,
  };
}

function applyWorkspaceFiles(
  state: CoordinatorViewState,
  files: CoordinatorWorkspaceFilesInput,
): CoordinatorViewState {
  if (state.native) return state;
  const plan = parsePlanMarkdown(files.planMd);
  const status = parseStatusMarkdown(files.statusMd);
  const nextTasks: Record<string, CoordinatorTaskVm> = { ...state.tasks };

  for (const [id, parsedTask] of Object.entries(plan.tasks)) {
    const prev = nextTasks[id];
    nextTasks[id] = {
      ...parsedTask,
      ...prev,
      title: parsedTask.title || prev?.title || id,
      status: prev?.status ?? parsedTask.status,
      activeAttempt: Math.max(prev?.activeAttempt ?? 1, parsedTask.activeAttempt),
      maxAttempts: Math.max(prev?.maxAttempts ?? 2, parsedTask.maxAttempts),
      workerTemplate: prev?.workerTemplate ?? parsedTask.workerTemplate,
      dependsOn: prev?.dependsOn.length ? prev.dependsOn : parsedTask.dependsOn,
    };
  }
  for (const [id, st] of Object.entries(status.tasks)) {
    const prev = nextTasks[id];
    nextTasks[id] = {
      id,
      title: prev?.title ?? id,
      workerTemplate: prev?.workerTemplate ?? "duya-coordinator-worker",
      dependsOn: prev?.dependsOn ?? [],
      status: st.status ?? prev?.status ?? "pending",
      activeAttempt: st.activeAttempt ?? prev?.activeAttempt ?? 1,
      maxAttempts: st.maxAttempts ?? prev?.maxAttempts ?? 2,
      childActorId: st.childActorId ?? prev?.childActorId,
      worktreePath: st.worktreePath ?? prev?.worktreePath,
      worktreeApplied: prev?.worktreeApplied,
      worktreeCleaned: prev?.worktreeCleaned,
      changedFiles: st.changedFiles?.length ? st.changedFiles : prev?.changedFiles ?? [],
      diffStat: st.diffStat ?? prev?.diffStat,
      diffSummary: st.diffSummary ?? prev?.diffSummary,
      lastError: st.lastError ?? prev?.lastError,
      reconcileEvidence: st.reconcileEvidence ?? prev?.reconcileEvidence,
      pendingQuestion: prev?.pendingQuestion ?? st.pendingQuestion,
      verification: prev?.verification,
      startedAtMs: prev?.startedAtMs,
      finishedAtMs: prev?.finishedAtMs,
      durationMs: prev?.durationMs,
      lastProgressMessage: prev?.lastProgressMessage,
    };
  }

  const contextBullets = parseMarkdownBulletList(files.contextMd);
  const decisionBullets = parseMarkdownBulletList(files.decisionsMd);

  return {
    ...state,
    projectId: state.projectId ?? plan.projectId,
    goal: state.goal || plan.goal || "",
    phase: plan.phase ?? state.phase,
    wave: plan.wave ?? state.wave,
    tasks: nextTasks,
    memory: {
      context: contextBullets.length > 0 ? appendUniqueLines(state.memory.context, contextBullets) : state.memory.context,
      decisions:
        decisionBullets.length > 0
          ? appendUniqueLines(state.memory.decisions, decisionBullets)
          : state.memory.decisions,
    },
  };
}

function appendTimeline(
  state: CoordinatorViewState,
  item: CoordinatorTimelineItem,
  countAsUnread: boolean,
): CoordinatorViewState {
  const nextUnread =
    countAsUnread && state.scrollOffset > 0 ? state.unreadUpdates + 1 : state.unreadUpdates;
  return {
    ...state,
    timeline: [...state.timeline, item],
    unreadUpdates: nextUnread,
  };
}

function reduceJournalEvent(
  state: CoordinatorViewState,
  event: JournalEvent,
  countAsUnread: boolean,
): CoordinatorViewState {
  if (state.native && event.actor_id !== state.actorId && event.event_type.startsWith("coordinator.")
      && event.event_type !== "coordinator.cli_worker.awaiting_trap") return state;
  const eventKey = `${event.actor_id}:${event.seq}`;
  if (state.seenEventKeys.includes(eventKey)) {
    return state;
  }
  const seenEventKeys = [...state.seenEventKeys, eventKey];
  let next: CoordinatorViewState = { ...state, seenEventKeys };
  const p = asObj(event.payload);
  const itemId = `${event.actor_id}:${event.seq}:${event.event_type}`;

  switch (event.event_type) {
    case "coordinator.started": {
      const projectId = typeof p.project_id === "string" ? p.project_id : next.projectId;
      const phase =
        p.phase === "active" || p.phase === "waiting_human" || p.phase === "idle"
          ? p.phase
          : next.phase;
      const wave = typeof p.wave === "number" ? p.wave : next.wave;
      next = { ...next, projectId, phase, wave, native: next.native || (event.actor_id === state.actorId && p.runtime === "native") };
      break;
    }
    case "coordinator.user_message": {
      const message = typeof p.message === "string" ? p.message : "";
      if (message) {
        next = { ...next, pendingProjectQuestion: null };
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "foreground",
            kind: "human_message",
            title: "You",
            body: message,
            verboseDetails: [`actor=${event.actor_id} seq=${event.seq}`],
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.reply": {
      const message = typeof p.message === "string" ? p.message : "";
      if (message) {
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "foreground",
            kind: "coordinator_reply",
            title: "Coordinator",
            body: message,
            verboseDetails: [`actor=${event.actor_id} seq=${event.seq}`],
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.question": {
      const question = typeof p.question === "string" ? p.question : "";
      if (question) {
        const options = asStringArray(p.options);
        next = {
          ...next,
          phase: "waiting_human",
          pendingProjectQuestion: { seq: event.seq, question, options },
        };
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "foreground",
            kind: "question",
            title: "Coordinator Question",
            body: question,
            options,
            verboseDetails: [`seq=${event.seq} options=${options.length}`],
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.task.updated": {
      if (event.actor_id !== state.actorId) break;
      const task = parseTrackedTask(p.task);
      if (!task) break;
      next = { ...next, native: true, tasks: { ...next.tasks, [task.id]: {
        ...task, title: task.title ?? task.id, workerTemplate: "", activeAttempt: 0, maxAttempts: 0,
        status: normalizeTaskStatus(task.status), trackedStatus: task.status, dependsOn: task.dependsOn ?? [],
      } } };
      break;
    }
    case "coordinator.task.deleted": {
      if (event.actor_id !== state.actorId || typeof p.id !== "string") break;
      const tasks = { ...next.tasks };
      delete tasks[p.id];
      next = { ...next, native: true, tasks };
      break;
    }
    case "coordinator.agent.updated": {
      if (event.actor_id !== state.actorId) break;
      const agent = parseProjectAgent(p.agent);
      if (agent) next = { ...next, native: true, agents: { ...next.agents, [agent.id]: agent } };
      break;
    }
    case "coordinator.document.updated": {
      if (event.actor_id !== state.actorId || typeof p.path !== "string" || typeof p.content !== "string") break;
      next = { ...next, native: true, documents: { ...next.documents, [p.path]: p.content } };
      break;
    }
    case "coordinator.constraints.synced": {
      if (event.actor_id !== state.actorId) break;
      const entries = Array.isArray(p.entries)
        ? p.entries.map(asObj).flatMap((row) =>
            typeof row.key === "string" && typeof row.scope === "string" && typeof row.text === "string"
              && typeof row.expiresAt === "number" && typeof row.revision === "number"
              ? [{ key: row.key, scope: row.scope, text: row.text, expiresAt: row.expiresAt, revision: row.revision }]
              : [],
          )
        : next.constraints;
      next = { ...next, native: true, constraints: entries };
      break;
    }
    case "coordinator.agent.worktree_diff": {
      if (event.actor_id !== state.actorId || typeof p.actor_id !== "string") break;
      const diffView: CoordinatorWorktreeDiffView = {
        changedFiles: asStringArray(p.changed_files),
        diffStat: typeof p.diff_stat === "string" ? p.diff_stat : "",
        patch: typeof p.patch === "string" ? p.patch : "",
        ...(typeof p.worktree_path === "string" ? { worktreePath: p.worktree_path } : {}),
      };
      next = {
        ...next,
        native: true,
        agentWorktreeDiffs: { ...next.agentWorktreeDiffs, [p.actor_id]: diffView },
        ...(next.diffViewer?.taskId === p.actor_id ? {
          diffViewer: {
            ...next.diffViewer,
            worktreePath: diffView.worktreePath ?? next.diffViewer.worktreePath,
            files: diffView.changedFiles.map((file) => ({ path: file, status: "modified", additions: null, removals: null })),
            patchLines: diffView.patch ? diffView.patch.split("\n") : [],
            loading: false,
          },
        } : {}),
      };
      break;
    }
    case "coordinator.worker.message": {
      if (event.actor_id !== state.actorId || typeof p.actor_id !== "string" || typeof p.message !== "string") break;
      next = appendTimeline(next, {
        id: itemId, seq: event.seq, actorId: p.actor_id, createdAtMs: event.created_at_ms,
        tier: "foreground", kind: "coordinator_reply",
        title: `${next.agents[p.actor_id]?.label ?? p.actor_id} · ${String(p.status ?? "")}`, body: p.message, verboseDetails: [],
      }, countAsUnread);
      break;
    }
    case "coordinator.tasks.updated": {
      const projectId = typeof p.project_id === "string" ? p.project_id : next.projectId;
      const goal = typeof p.goal === "string" ? p.goal : next.goal;
      const rawTasks = Array.isArray(p.tasks) ? p.tasks : [];
      const tasks = { ...next.tasks };
      for (const rawTask of rawTasks) {
        const rec = asObj(rawTask);
        const id = typeof rec.id === "string" ? rec.id : "";
        if (!id) continue;
        const prev = tasks[id];
        tasks[id] = {
          id,
          title: typeof rec.title === "string" ? rec.title : prev?.title ?? id,
          workerTemplate:
            typeof rec.worker_template === "string"
              ? rec.worker_template
              : prev?.workerTemplate ?? "duya-coordinator-worker",
          status: normalizeTaskStatus(rec.status ?? prev?.status),
          dependsOn: asStringArray(rec.depends_on).length
            ? asStringArray(rec.depends_on)
            : prev?.dependsOn ?? [],
          activeAttempt:
            typeof rec.active_attempt === "number" ? rec.active_attempt : prev?.activeAttempt ?? 1,
          maxAttempts:
            typeof rec.max_attempts === "number" ? rec.max_attempts : prev?.maxAttempts ?? 2,
          worktreePath:
            typeof rec.worktree_path === "string" ? rec.worktree_path : prev?.worktreePath,
          childActorId:
            typeof rec.child_actor_id === "string" ? rec.child_actor_id : prev?.childActorId,
          lastError:
            typeof rec.last_error === "string"
              ? rec.last_error
              : rec.last_error === null
                ? undefined
                : prev?.lastError,
          worktreeApplied: prev?.worktreeApplied,
          worktreeCleaned: prev?.worktreeCleaned,
          changedFiles: prev?.changedFiles ?? [],
          diffStat: prev?.diffStat,
          diffSummary: prev?.diffSummary,
          reconcileEvidence: prev?.reconcileEvidence,
          pendingQuestion: prev?.pendingQuestion,
          verification: prev?.verification,
          startedAtMs: prev?.startedAtMs,
          finishedAtMs: prev?.finishedAtMs,
          durationMs: prev?.durationMs,
          lastProgressMessage: prev?.lastProgressMessage,
        };
      }
      next = { ...next, projectId, goal, tasks };
      break;
    }
    case "coordinator.task.spawned": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (!taskId) break;
      const prev = next.tasks[taskId];
      const workerTemplate =
        typeof p.worker_template === "string"
          ? p.worker_template
          : prev?.workerTemplate ?? "duya-coordinator-worker";
      const childActorId =
        typeof p.child_actor_id === "string" ? p.child_actor_id : prev?.childActorId;
      const worktreePath =
        typeof p.worktree_path === "string" ? p.worktree_path : prev?.worktreePath;
      const attempt = typeof p.attempt === "number" ? p.attempt : prev?.activeAttempt ?? 1;
      const startedAtMs = prev?.startedAtMs ?? event.created_at_ms;
      next = {
        ...next,
        phase: "active",
        tasks: {
          ...next.tasks,
          [taskId]: {
            id: taskId,
            title: prev?.title ?? taskId,
            workerTemplate,
            status: "running",
            dependsOn: prev?.dependsOn ?? [],
            activeAttempt: attempt,
            maxAttempts: prev?.maxAttempts ?? 2,
            childActorId,
            worktreePath,
            worktreeApplied: prev?.worktreeApplied,
            worktreeCleaned: prev?.worktreeCleaned,
            changedFiles: prev?.changedFiles ?? [],
            diffStat: prev?.diffStat,
            diffSummary: prev?.diffSummary,
            startedAtMs,
          },
        },
      };
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "background",
          kind: "task_spawned",
          taskId,
          title: `↗ Spawned ${taskId} (${workerTemplate}, attempt #${attempt})`,
          verboseDetails: [
            ...(childActorId ? [`child_actor=${childActorId}`] : []),
            ...(worktreePath ? [`worktree=${worktreePath}`] : []),
            `recovered=${String(Boolean(p.recovered_spawn))}`,
          ],
        },
        countAsUnread,
      );
      break;
    }
    case "coordinator.task.progress": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const message = typeof p.message === "string" ? p.message : "";
      if (taskId && next.tasks[taskId]) {
        next = {
          ...next,
          tasks: {
            ...next.tasks,
            [taskId]: { ...next.tasks[taskId], lastProgressMessage: message },
          },
        };
      }
      if (taskId && message) {
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "background",
            kind: "task_progress",
            taskId,
            title: `⋯ ${taskId}: ${message}`,
            verboseDetails: [
              ...(typeof p.percent === "number" ? [`percent=${p.percent}%`] : []),
            ],
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.task.question": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const question = typeof p.question === "string" ? p.question : "";
      const options = asStringArray(p.options);
      const attempt = typeof p.attempt === "number" ? p.attempt : 1;
      if (taskId && question) {
        const prev = next.tasks[taskId];
        next = {
          ...next,
          phase: "waiting_human",
          tasks: {
            ...next.tasks,
            [taskId]: {
              id: taskId,
              title: prev?.title ?? taskId,
              workerTemplate: prev?.workerTemplate ?? "duya-coordinator-worker",
              status: prev?.status ?? "running",
              dependsOn: prev?.dependsOn ?? [],
              activeAttempt: attempt,
              maxAttempts: prev?.maxAttempts ?? 2,
              childActorId: prev?.childActorId,
              worktreePath: prev?.worktreePath,
              changedFiles: prev?.changedFiles ?? [],
              pendingQuestion: { question, options, attempt },
            },
          },
        };
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "foreground",
            kind: "question",
            taskId,
            title: `Question from ${taskId}`,
            body: question,
            options,
            verboseDetails: [`attempt=${attempt} options=${options.length}`],
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.task.receipt": {
      if (p.ignored === true) break;
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const receiptStatus = p.status;
      if (!taskId) break;
      const prev = next.tasks[taskId];
      if (receiptStatus === "needs_human_reconcile") {
        const summary =
          typeof p.summary === "string" ? p.summary : "Reconciliation conflict detected";
        const evidence = (p.evidence ?? null) as JsonValue;
        const errMsg = typeof p.error === "string" ? p.error : summary;
        next = {
          ...next,
          phase: "waiting_human",
          tasks: {
            ...next.tasks,
            [taskId]: {
              id: taskId,
              title: prev?.title ?? taskId,
              workerTemplate: prev?.workerTemplate ?? "duya-coordinator-worker",
              status: "needs_human_reconcile",
              dependsOn: prev?.dependsOn ?? [],
              activeAttempt: typeof p.attempt === "number" ? p.attempt : prev?.activeAttempt ?? 1,
              maxAttempts: prev?.maxAttempts ?? 2,
              childActorId: prev?.childActorId,
              worktreePath: prev?.worktreePath,
              changedFiles: prev?.changedFiles ?? [],
              lastError: errMsg,
              reconcileEvidence: evidence,
              pendingQuestion: undefined,
            },
          },
        };
        const evObj = asObj(evidence);
        const conflictDetails = [
          ...(typeof evObj.target === "string" ? [`target=${evObj.target}`] : []),
          ...(typeof evObj.expected === "string" ? [`expected=${evObj.expected}`] : []),
          ...(typeof evObj.actual === "string" ? [`actual=${evObj.actual}`] : []),
        ];
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "foreground",
            kind: "reconcile",
            taskId,
            title: `Human Reconcile Required (${taskId})`,
            body: summary,
            evidence,
            verboseDetails: conflictDetails.length
              ? conflictDetails
              : [`evidence=${JSON.stringify(evidence)}`],
          },
          countAsUnread,
        );
      } else if (receiptStatus === "failed") {
        const errMsg = typeof p.error === "string" ? p.error : typeof p.summary === "string" ? p.summary : "Task failed";
        if (prev) {
          const nextAttempt =
            prev.activeAttempt < prev.maxAttempts ? prev.activeAttempt + 1 : prev.activeAttempt;
          const nextStatus: TaskStatus =
            prev.activeAttempt < prev.maxAttempts ? "pending" : "blocked";
          next = {
            ...next,
            tasks: {
              ...next.tasks,
              [taskId]: {
                ...prev,
                status: nextStatus,
                activeAttempt: nextAttempt,
                lastError: errMsg,
                pendingQuestion: undefined,
              },
            },
          };
          if (nextStatus === "blocked") {
            next = appendTimeline(
              next,
              {
                id: itemId,
                seq: event.seq,
                actorId: event.actor_id,
                createdAtMs: event.created_at_ms,
                tier: "foreground",
                kind: "error",
                taskId,
                title: `Task Blocked (${taskId})`,
                body: errMsg,
                verboseDetails: [`attempt=${prev.activeAttempt}/${prev.maxAttempts}`],
              },
              countAsUnread,
            );
          }
        }
      }
      break;
    }
    case "coordinator.task.verified": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (!taskId) break;
      const prev = next.tasks[taskId];
      const ok = p.ok === true;
      const failures = asStringArray(p.failures);
      const evidence = asObj(p.evidence);
      const changedFiles = asStringArray(p.changed_files);
      const nextStatus = normalizeTaskStatus(p.next_status ?? (ok ? "done" : "pending"));
      const worktreePath =
        typeof p.worktree_path === "string" ? p.worktree_path : prev?.worktreePath;
      const diffStat = typeof p.diff_stat === "string" ? p.diff_stat : prev?.diffStat;
      const diffSummary = typeof p.diff_summary === "string" ? p.diff_summary : prev?.diffSummary;
      const verification = buildVerificationChecks(ok, failures, evidence);
      const durationMs =
        prev?.startedAtMs !== undefined
          ? Math.max(0, event.created_at_ms - prev.startedAtMs)
          : undefined;
      next = {
        ...next,
        tasks: {
          ...next.tasks,
          [taskId]: {
            id: taskId,
            title: prev?.title ?? taskId,
            workerTemplate: prev?.workerTemplate ?? "duya-coordinator-worker",
            status: nextStatus,
            dependsOn: prev?.dependsOn ?? [],
            activeAttempt: prev?.activeAttempt ?? 1,
            maxAttempts: prev?.maxAttempts ?? 2,
            childActorId: prev?.childActorId,
            worktreePath,
            worktreeApplied: prev?.worktreeApplied,
            worktreeCleaned: prev?.worktreeCleaned,
            changedFiles: changedFiles.length ? changedFiles : prev?.changedFiles ?? [],
            diffStat,
            diffSummary,
            lastError: ok ? undefined : failures.join("; "),
            reconcileEvidence: ok ? undefined : prev?.reconcileEvidence,
            pendingQuestion: undefined,
            verification,
            startedAtMs: prev?.startedAtMs,
            finishedAtMs: event.created_at_ms,
            durationMs,
          },
        },
      };
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: ok ? "background" : "foreground",
          kind: ok ? "task_verified" : "error",
          taskId,
          title: ok
            ? `✓ Verified ${taskId}${changedFiles.length ? ` (${changedFiles.length} file(s))` : ""}`
            : `✗ Verification failed for ${taskId}`,
          body: ok ? undefined : failures.join("; "),
          durationMs,
          verboseDetails: [
            ...verification.passedChecks.map((c) => `pass: ${c}`),
            ...failures.map((f) => `fail: ${f}`),
            ...(worktreePath ? [`worktree=${worktreePath}`] : []),
            ...(durationMs !== undefined ? [`duration=${durationMs}ms`] : []),
          ],
        },
        countAsUnread,
      );
      break;
    }
    case "coordinator.task.resolved": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const decision = typeof p.decision === "string" ? p.decision : "";
      const note = typeof p.note === "string" ? p.note : undefined;
      if (taskId && next.tasks[taskId]) {
        const prev = next.tasks[taskId];
        const nextStatus: TaskStatus =
          decision === "accept_existing"
            ? "done"
            : decision === "retry"
              ? "pending"
              : "blocked";
        next = {
          ...next,
          tasks: {
            ...next.tasks,
            [taskId]: {
              ...prev,
              status: nextStatus,
              reconcileEvidence: undefined,
              pendingQuestion: undefined,
              lastError: decision === "abort" ? note ?? "Aborted by human operator" : undefined,
              activeAttempt: decision === "retry" ? prev.activeAttempt + 1 : prev.activeAttempt,
            },
          },
          memory: {
            ...next.memory,
            decisions: appendUniqueLines(next.memory.decisions, [
              `[resolve:${taskId}:${decision}] ${note ?? "confirmed"}`,
            ]),
          },
        };
      }
      break;
    }
    case "coordinator.reconciled":
    case "EFFECT_RECONCILED": {
      const items = Array.isArray(p.reconciled) ? p.reconciled : [];
      const count = items.length || 1;
      const summaryParts = items.map((r) => {
        const rec = asObj(r);
        return `${String(rec.idempotency_key ?? "effect")} -> ${String(rec.resolution ?? "confirmed_settled")}`;
      });
      const firstRec = items[0] ? asObj(items[0]) : {};
      const resolution =
        typeof p.resolution === "string"
          ? p.resolution
          : typeof firstRec.resolution === "string"
            ? firstRec.resolution
            : "confirmed_settled";
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "background",
          kind: "reconciled",
          title: `↺ Reconciled ${count} effect(s): UNKNOWN → ${resolution}`,
          verboseDetails: summaryParts.length ? summaryParts : [JSON.stringify(p)],
        },
        countAsUnread,
      );
      break;
    }
    case "coordinator.memory.updated": {
      const partition = p.partition === "decisions" ? "decisions" : "context";
      const notes = asStringArray(p.notes);
      if (notes.length > 0) {
        next = {
          ...next,
          memory:
            partition === "decisions"
              ? { ...next.memory, decisions: appendUniqueLines(next.memory.decisions, notes) }
              : { ...next.memory, context: appendUniqueLines(next.memory.context, notes) },
        };
        next = appendTimeline(
          next,
          {
            id: itemId,
            seq: event.seq,
            actorId: event.actor_id,
            createdAtMs: event.created_at_ms,
            tier: "background",
            kind: "memory_updated",
            title: `✎ Memory (${partition}): ${notes[0]}`,
            verboseDetails: notes,
          },
          countAsUnread,
        );
      }
      break;
    }
    case "coordinator.worktree.diff": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const patch = typeof p.patch === "string" ? p.patch : "";
      if (taskId) {
        next = {
          ...next,
          worktreePatches: { ...next.worktreePatches, [taskId]: patch },
        };
      }
      break;
    }
    case "coordinator.worktree.applied": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (taskId && next.tasks[taskId]) {
        next = {
          ...next,
          tasks: {
            ...next.tasks,
            [taskId]: { ...next.tasks[taskId], worktreeApplied: true },
          },
        };
      }
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "background",
          kind: "worktree",
          taskId,
          title: `✓ Applied worktree ${taskId} to main workspace`,
          verboseDetails: asStringArray(p.applied_files),
        },
        countAsUnread,
      );
      break;
    }
    case "coordinator.worktree.cleaned": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (taskId && next.tasks[taskId]) {
        next = {
          ...next,
          tasks: {
            ...next.tasks,
            [taskId]: { ...next.tasks[taskId], worktreeCleaned: true },
          },
        };
      }
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "background",
          kind: "worktree",
          taskId,
          title: `✓ Cleaned worktree for ${taskId}`,
          verboseDetails: typeof p.worktree_path === "string" ? [`worktree=${p.worktree_path}`] : [],
        },
        countAsUnread,
      );
      break;
    }
    case "coordinator.cli_worker.awaiting_trap": {
      const trapId = typeof p.trap_id === "string" ? p.trap_id : "";
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      const program = typeof p.program === "string" ? p.program : "";
      const args = asStringArray(p.args);
      const existing = next.openTraps.find((t) => t.trapId === trapId);
      const payloadHash = computePayloadHash({ program, args });
      const trapVm: CoordinatorTrapVm = existing ?? {
        trapId,
        actorId: event.actor_id,
        taskId: taskId || undefined,
        resource: "/process",
        action: "run",
        program,
        args,
        prompt: { program, args },
        payloadHash,
        reason: "policy:ask",
        createdAtMs: event.created_at_ms,
      };
      const updatedTraps = existing
        ? next.openTraps.map((t) =>
            t.trapId === trapId ? { ...t, taskId: taskId || t.taskId, program, args } : t,
          )
        : [...next.openTraps, trapVm];
      next = { ...next, phase: "waiting_human", openTraps: updatedTraps };
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "foreground",
          kind: "trap",
          taskId: taskId || undefined,
          trapId,
          payloadHash,
          title: `AWAITING_TRAP (${taskId || event.actor_id.slice(0, 10)})`,
          body: `${program} ${args.join(" ")}`.trim(),
          evidence: { program, args, trap_id: trapId },
          verboseDetails: [`trap_id=${trapId}`, `hash=${payloadHash}`, `actor=${event.actor_id}`],
        },
        countAsUnread,
      );
      break;
    }
    case "TRAP_RESOLVED": {
      const trapId = typeof p.trap_id === "string" ? p.trap_id : "";
      if (trapId) {
        next = {
          ...next,
          openTraps: next.openTraps.filter((t) => t.trapId !== trapId),
        };
      }
      break;
    }
    case "coordinator.phase": {
      const phase =
        p.phase === "active" || p.phase === "waiting_human" || p.phase === "idle"
          ? p.phase
          : next.phase;
      const wave = typeof p.wave === "number" ? p.wave : next.wave;
      const projectId = typeof p.project_id === "string" ? p.project_id : next.projectId;
      next = { ...next, projectId, phase, wave };
      next = appendTimeline(
        next,
        {
          id: itemId,
          seq: event.seq,
          actorId: event.actor_id,
          createdAtMs: event.created_at_ms,
          tier: "background",
          kind: "phase",
          title: next.native ? `◆ Phase → ${phase}` : `◆ Phase → ${phase} (wave ${wave})`,
          verboseDetails: [`pid=${String(p.pid ?? "-")}`],
        },
        countAsUnread,
      );
      break;
    }
  }

  return next;
}

export function reduceCoordinatorViewState(
  state: CoordinatorViewState,
  action: CoordinatorViewAction,
): CoordinatorViewState {
  switch (action.type) {
    case "hydrate": {
      const childActors = action.childActors
        ? Object.fromEntries(action.childActors.map((child) => [child.actor_id, child]))
        : state.childActors;
      let next: CoordinatorViewState = {
        ...state,
        actor: action.actor,
        childActors,
        budget: deriveBudgetState(action.actor, action.childActors),
        connectionState: "connected",
        lastError: null,
      };
      const meta = asObj(action.actor.metadata);
      if (typeof meta.project_id === "string" && !next.projectId) {
        next = { ...next, projectId: meta.project_id };
      }
      if (action.workspaceFiles) {
        next = applyWorkspaceFiles(next, action.workspaceFiles);
      }
      if (action.events) {
        for (const ev of action.events) {
          next = reduceJournalEvent(next, ev, false);
        }
      }
      if (action.traps) {
        next = {
          ...next,
          openTraps: mapTrapsToVm(action.traps, next.tasks, next.timeline),
        };
      }
      return finalizeDerived(next);
    }
    case "actor_synced": {
      return finalizeDerived({
        ...state,
        actor: action.actor,
        budget: deriveBudgetState(action.actor),
      });
    }
    case "traps_synced": {
      const childActors = action.childActors
        ? Object.fromEntries(action.childActors.map((child) => [child.actor_id, child]))
        : state.childActors;
      return finalizeDerived({
        ...state,
        childActors,
        openTraps: mapTrapsToVm(action.traps, state.tasks, state.timeline),
        ...(action.childActors && state.actor
          ? { budget: deriveBudgetState(state.actor, action.childActors) }
          : {}),
      });
    }
    case "workspace_synced": {
      return finalizeDerived(applyWorkspaceFiles(state, action.files));
    }
    case "journal_event": {
      return finalizeDerived(reduceJournalEvent(state, action.event, true));
    }
    case "set_connection_state": {
      return {
        ...state,
        connectionState: action.state,
        lastError: action.error !== undefined ? action.error : state.lastError,
      };
    }
    case "select_document":
      return { ...state, activeTab: "memory", selectedDocument: action.path, drawerOpen: action.openDrawer || state.drawerOpen };
    case "set_tab": {
      return {
        ...state,
        activeTab: action.tab,
        ...(action.openDrawer !== undefined ? { drawerOpen: action.openDrawer } : {}),
      };
    }
    case "toggle_drawer": {
      return {
        ...state,
        drawerOpen: action.open !== undefined ? action.open : !state.drawerOpen,
      };
    }
    case "toggle_verbose": {
      return {
        ...state,
        verbose: action.verbose !== undefined ? action.verbose : !state.verbose,
      };
    }
    case "select_task": {
      return {
        ...state,
        selectedTaskId: action.taskId,
      };
    }
    case "select_task_delta": {
      const ids = state.orderedTaskIds;
      if (ids.length === 0) return state;
      const curIdx = state.selectedTaskId ? ids.indexOf(state.selectedTaskId) : 0;
      const base = curIdx >= 0 ? curIdx : 0;
      const nextIdx = Math.max(0, Math.min(ids.length - 1, base + action.delta));
      return { ...state, selectedTaskId: ids[nextIdx]! };
    }
    case "set_focus": {
      return {
        ...state,
        focusedArea: action.area,
        ...(action.actionId !== undefined ? { focusedActionId: action.actionId } : {}),
      };
    }
    case "jump_next_action": {
      if (state.pendingActions.length === 0) {
        return { ...state, focusedArea: "composer", focusedActionId: null };
      }
      const curIdx = state.focusedActionId
        ? state.pendingActions.findIndex((a) => a.id === state.focusedActionId)
        : -1;
      const nextIdx =
        state.focusedArea === "blocker" && curIdx >= 0
          ? (curIdx + 1) % state.pendingActions.length
          : 0;
      const target = state.pendingActions[nextIdx]!;
      return {
        ...state,
        focusedArea: "blocker",
        focusedActionId: target.id,
        ...(target.taskId ? { selectedTaskId: target.taskId } : {}),
      };
    }
    case "scroll_timeline": {
      const nextOffset = Math.max(
        0,
        action.maxOffset !== undefined
          ? Math.min(action.maxOffset, state.scrollOffset + action.delta)
          : state.scrollOffset + action.delta,
      );
      return {
        ...state,
        scrollOffset: nextOffset,
        unreadUpdates: nextOffset === 0 ? 0 : state.unreadUpdates,
      };
    }
    case "jump_timeline_bottom": {
      return {
        ...state,
        scrollOffset: 0,
        unreadUpdates: 0,
      };
    }
    case "begin_submit": {
      if (state.submittingIds.includes(action.id)) return state;
      return {
        ...state,
        submittingIds: [...state.submittingIds, action.id],
      };
    }
    case "end_submit": {
      return {
        ...state,
        submittingIds: state.submittingIds.filter((id) => id !== action.id),
        ...(action.error !== undefined ? { lastError: action.error } : {}),
      };
    }
    case "open_diff": {
      return {
        ...state,
        diffViewer: action.state,
      };
    }
    case "scroll_diff": {
      if (!state.diffViewer) return state;
      const maxOff = Math.max(0, state.diffViewer.patchLines.length - 1);
      const nextOff = Math.max(0, Math.min(maxOff, state.diffViewer.scrollOffset + action.delta));
      return {
        ...state,
        diffViewer: { ...state.diffViewer, scrollOffset: nextOff },
      };
    }
    case "close_diff": {
      return {
        ...state,
        diffViewer: null,
      };
    }
    case "set_child_peek": {
      return {
        ...state,
        activeChildPeek: action.target,
      };
    }
  }
}

export interface KeyDispatchInput {
  readonly name?: string;
  readonly sequence: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

export type CoordinatorKeyIntent =
  | { readonly type: "noop_safety_guard"; readonly reason: string }
  | { readonly type: "jump_next_action" }
  | { readonly type: "focus_composer" }
  | { readonly type: "focus_tasks" }
  | { readonly type: "toggle_drawer" }
  | { readonly type: "toggle_verbose" }
  | { readonly type: "set_tab"; readonly tab: CoordinatorInspectorTab }
  | { readonly type: "select_task_delta"; readonly delta: number }
  | { readonly type: "open_child_peek"; readonly taskId: string }
  | { readonly type: "close_child_peek" }
  | { readonly type: "prefill_task"; readonly taskId: string }
  | { readonly type: "open_diff"; readonly taskId: string }
  | { readonly type: "close_diff" }
  | { readonly type: "scroll_diff"; readonly delta: number }
  | { readonly type: "resolve_trap"; readonly trapId: string; readonly decision: "approve" | "deny" }
  | {
      readonly type: "resolve_reconcile";
      readonly taskId: string;
      readonly decision: "accept_existing" | "retry" | "abort";
    }
  | { readonly type: "answer_question"; readonly taskId?: string; readonly answer: string }
  | { readonly type: "worktree_action"; readonly taskId: string; readonly action: "apply" | "cleanup" };

/**
 * Pure anti-misoperation key dispatcher for `duya.coordinator/v1`.
 * Enforces explicit confirmation keys (`Shift+Y` / `n` for Traps, `[a]`/`[r]`/`[x]`
 * for Reconcile) and disables bare `Enter` on destructive/approval cards.
 */
export function resolveCoordinatorKeyIntent(
  state: CoordinatorViewState,
  key: KeyDispatchInput,
  options: { readonly narrow: boolean; readonly composerEmpty: boolean },
): CoordinatorKeyIntent | null {
  if (key.ctrl && key.name === "g") {
    return { type: "jump_next_action" };
  }
  if ((key.ctrl || key.meta) && key.name === "v") {
    return { type: "toggle_verbose" };
  }

  if (state.diffViewer) {
    if (key.name === "escape") return { type: "close_diff" };
    if (key.sequence === "i") return { type: "prefill_task", taskId: state.diffViewer.taskId };
    if (key.name === "up" || key.sequence === "k") return { type: "scroll_diff", delta: -1 };
    if (key.name === "down" || key.sequence === "j") return { type: "scroll_diff", delta: 1 };
    if (key.name === "pageup") return { type: "scroll_diff", delta: -10 };
    if (key.name === "pagedown") return { type: "scroll_diff", delta: 10 };
    if (key.sequence === "a") {
      return { type: "worktree_action", taskId: state.diffViewer.taskId, action: "apply" };
    }
    return null;
  }

  if (state.activeChildPeek) {
    if (key.name === "escape") return { type: "close_child_peek" };
    if (key.sequence === "i" && state.activeChildPeek.taskId) {
      return { type: "prefill_task", taskId: state.activeChildPeek.taskId };
    }
  }

  if (state.focusedArea === "blocker") {
    const active = state.pendingActions.find((a) => a.id === state.focusedActionId) ?? state.pendingActions[0];
    if (key.name === "escape" || (options.composerEmpty && key.sequence === "i" && !key.ctrl && !key.meta)) {
      return { type: "focus_composer" };
    }
    if (active) {
      if (active.kind === "trap" && active.trapId) {
        if (key.shift && key.sequence === "Y") {
          return { type: "resolve_trap", trapId: active.trapId, decision: "approve" };
        }
        if (options.composerEmpty) {
          if (!key.ctrl && !key.meta && !key.shift && key.sequence === "n") {
            return { type: "resolve_trap", trapId: active.trapId, decision: "deny" };
          }
          if (key.name === "return" || key.name === "enter" || key.sequence === "y") {
            return {
              type: "noop_safety_guard",
              reason: "Safety guard: press Shift+Y to approve trap or n to reject.",
            };
          }
        }
      } else if (options.composerEmpty && (active.kind === "reconcile" || active.kind === "blocked") && active.taskId) {
        if (active.kind === "reconcile" && key.sequence === "a") {
          return { type: "resolve_reconcile", taskId: active.taskId, decision: "accept_existing" };
        }
        if (key.sequence === "r") {
          return { type: "resolve_reconcile", taskId: active.taskId, decision: "retry" };
        }
        if (key.sequence === "x") {
          return { type: "resolve_reconcile", taskId: active.taskId, decision: "abort" };
        }
        if (key.name === "return" || key.name === "enter") {
          return {
            type: "noop_safety_guard",
            reason:
              active.kind === "reconcile"
                ? "Safety guard: bare Enter disabled; press [a] Accept, [r] Retry, or [x] Abort."
                : "Safety guard: bare Enter disabled; press [r] Retry or [x] Abort.",
          };
        }
      } else if (options.composerEmpty && active.kind === "question") {
        if (/^[1-9]$/.test(key.sequence) && active.options && active.options.length > 0) {
          const idx = Number.parseInt(key.sequence, 10) - 1;
          const choice = active.options[idx];
          if (choice) {
            return { type: "answer_question", taskId: active.taskId, answer: choice };
          }
        }
      } else if (options.composerEmpty && active.kind === "review" && active.taskId) {
        if (key.sequence === "d") return { type: "open_diff", taskId: active.taskId };
        if (key.sequence === "a") {
          return { type: "worktree_action", taskId: active.taskId, action: "apply" };
        }
      }
    }
    if (options.composerEmpty && key.sequence === "v") return { type: "toggle_verbose" };
  }

  if (key.name === "tab" && !key.ctrl && !key.meta) {
    if (options.narrow) return { type: "toggle_drawer" };
    if (options.composerEmpty) {
      return state.focusedArea === "tasks"
        ? { type: "focus_composer" }
        : { type: "focus_tasks" };
    }
  }

  if (state.focusedArea === "tasks" || (options.narrow && state.drawerOpen)) {
    if (key.name === "escape" || key.sequence === "i") return { type: "focus_composer" };
    if (key.name === "up" || key.sequence === "k") return { type: "select_task_delta", delta: -1 };
    if (key.name === "down" || key.sequence === "j") return { type: "select_task_delta", delta: 1 };
    if (key.sequence === "1") return { type: "set_tab", tab: "tasks" };
    if (key.sequence === "2") return { type: "set_tab", tab: "outputs" };
    if (key.sequence === "3") return { type: "set_tab", tab: "memory" };
    if (key.sequence === "v") return { type: "toggle_verbose" };
    if (!state.native && (key.name === "return" || key.name === "enter") && state.selectedTaskId) {
      return { type: "open_child_peek", taskId: state.selectedTaskId };
    }
    if (!state.native && key.sequence === "d" && state.selectedTaskId) {
      return { type: "open_diff", taskId: state.selectedTaskId };
    }
    if (!state.native && key.sequence === "a" && state.selectedTaskId) {
      return { type: "worktree_action", taskId: state.selectedTaskId, action: "apply" };
    }
    if (!state.native && key.sequence === "c" && state.selectedTaskId) {
      return { type: "worktree_action", taskId: state.selectedTaskId, action: "cleanup" };
    }
  }

  return null;
}
