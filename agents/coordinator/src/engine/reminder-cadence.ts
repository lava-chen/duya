export const DEFAULT_BACKOFF_INTERVALS = [1, 3, 5, 8] as const;

export type ReminderEmitReason =
  | "first"
  | "compaction_self_heal"
  | "interval_elapsed"
  | "throttled";

export interface ReminderCadenceState {
  emitCounts: Record<string, number>;
  lastEmitTurn: Record<string, number>;
  lastSeenCompactionEpoch: number;
}

export interface EvaluateCadencedReminderOptions {
  intervals?: readonly number[];
  selfHealOnCompaction?: boolean;
}

export interface CadencedReminderDecision {
  shouldEmit: boolean;
  reason: ReminderEmitReason;
  nextState: ReminderCadenceState;
}

export interface PeriodicAuditNoticeInput {
  turnCount: number;
  compactionEpoch: number;
  lastAuditEpoch: number;
  interval?: number;
  activeTaskCount: number;
  unclosedReportCount: number;
}

export function createInitialReminderCadenceState(
  compactionEpoch = 0,
): ReminderCadenceState {
  return {
    emitCounts: {},
    lastEmitTurn: {},
    lastSeenCompactionEpoch: compactionEpoch,
  };
}

/**
 * Resolves the turn gap required before re-emitting a reminder.
 * Caps at the final configured interval and clamps to >= 1 so callers
 * can never stall permanently or spin on a zero/negative interval.
 */
export function effectiveBackoffInterval(
  emitCount: number,
  intervals?: readonly number[],
): number {
  const source =
    intervals !== undefined && intervals.length > 0
      ? intervals
      : DEFAULT_BACKOFF_INTERVALS;
  const rawIndex = Number.isFinite(emitCount) ? Math.floor(emitCount) : 0;
  const index = Math.max(0, Math.min(rawIndex, source.length - 1));
  const candidate = source[index];
  if (candidate === undefined || !Number.isFinite(candidate)) {
    return 1;
  }
  return Math.max(1, candidate);
}

/**
 * Pure backoff gate for recurring Coordinator reminders.
 * Allows a single self-heal emission whenever `compactionEpoch` advances
 * so rules evicted by context compaction are re-anchored before resuming
 * normal backoff throttling.
 */
export function evaluateCadencedReminder(
  state: ReminderCadenceState,
  kind: string,
  currentTurn: number,
  compactionEpoch: number,
  options?: EvaluateCadencedReminderOptions,
): CadencedReminderDecision {
  const previousCount = state.emitCounts[kind] ?? 0;
  const previousTurn = state.lastEmitTurn[kind];
  const hasBeenEmitted = previousCount > 0 && previousTurn !== undefined;
  const selfHealOnCompaction = options?.selfHealOnCompaction !== false;

  let reason: ReminderEmitReason;
  if (!hasBeenEmitted) {
    reason = "first";
  } else if (
    selfHealOnCompaction &&
    compactionEpoch > state.lastSeenCompactionEpoch
  ) {
    reason = "compaction_self_heal";
  } else {
    const requiredGap = effectiveBackoffInterval(
      previousCount - 1,
      options?.intervals,
    );
    reason =
      currentTurn - previousTurn >= requiredGap
        ? "interval_elapsed"
        : "throttled";
  }

  if (reason === "throttled") {
    return {
      shouldEmit: false,
      reason,
      nextState: {
        emitCounts: { ...state.emitCounts },
        lastEmitTurn: { ...state.lastEmitTurn },
        lastSeenCompactionEpoch: state.lastSeenCompactionEpoch,
      },
    };
  }

  return {
    shouldEmit: true,
    reason,
    nextState: {
      emitCounts: { ...state.emitCounts, [kind]: previousCount + 1 },
      lastEmitTurn: { ...state.lastEmitTurn, [kind]: currentTurn },
      lastSeenCompactionEpoch: Math.max(
        state.lastSeenCompactionEpoch,
        compactionEpoch,
      ),
    },
  };
}

/**
 * Produces a concise audit reminder after compaction or at periodic turn
 * boundaries while open tasks or unclosed worker reports exist.
 */
export function buildPeriodicAuditNotice(
  input: PeriodicAuditNoticeInput,
): string | undefined {
  const {
    turnCount,
    compactionEpoch,
    lastAuditEpoch,
    activeTaskCount,
    unclosedReportCount,
  } = input;

  if (activeTaskCount === 0 && unclosedReportCount === 0) {
    return undefined;
  }

  if (compactionEpoch > lastAuditEpoch) {
    return (
      `[state-audit:recovery] Context compaction occurred (epoch ${compactionEpoch}). ` +
      `Re-anchor on live authoritative state via list_tasks, list_agents, and active worktrees ` +
      `instead of compacted prose (${activeTaskCount} active task(s), ${unclosedReportCount} unclosed report(s)). ` +
      `Preserve full goal fidelity and do not drop open constraints or verification steps.`
    );
  }

  const interval = input.interval ?? 5;
  if (interval > 0 && turnCount > 0 && turnCount % interval === 0) {
    return (
      `[state-audit:periodic] Turn ${turnCount} check: reconcile ${activeTaskCount} active task(s) ` +
      `and ${unclosedReportCount} unclosed report(s) against live authoritative evidence ` +
      `(list_tasks, list_agents, verification receipts). Never shrink scope or close items on unverified claims.`
    );
  }

  return undefined;
}
