import { createHash } from "node:crypto";

export type ReplyFingerprintComparison = "exact" | "numbers_only" | "different";

export interface CoordinatorProgressState {
  totalTurns: number;
  lastReplyFingerprint?: string;
  repeatReplyStreak: number;
  lastReadOnlyPollFingerprint?: string;
  repeatReadOnlyPollStreak: number;
  consecutiveBlockers?: Record<string, number>;
}

export interface CoordinatorToolPollCall {
  name: string;
  args: unknown;
  result: string;
}

export interface EvaluateBlockedThresholdOptions {
  isSafetyRefusal?: boolean;
  threshold?: number;
}

export type BlockedThresholdReason = "safety_refusal" | "threshold_met" | "keep_working";

const DEFAULT_BLOCKER_THRESHOLD = 3;
const REPEAT_REPLY_NUDGE_STREAK = 1;
const REPEAT_POLL_NUDGE_STREAK = 2;

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseReplyFingerprint(
  fingerprint: string | null | undefined,
): { digitInsensitive: string; exact: string } | undefined {
  if (!fingerprint) {
    return undefined;
  }
  const separatorIndex = fingerprint.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex === fingerprint.length - 1) {
    return undefined;
  }
  const digitInsensitive = fingerprint.slice(0, separatorIndex);
  const exact = fingerprint.slice(separatorIndex + 1);
  if (!digitInsensitive || !exact || exact.includes(":")) {
    return undefined;
  }
  return { digitInsensitive, exact };
}

function canonicalizeForJson(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      return canonicalizeForJson((value as { toJSON: () => unknown }).toJSON(), seen);
    }
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = canonicalizeForJson(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = canonicalizeForJson((value as Record<string, unknown>)[key], seen);
      if (normalized !== undefined) {
        sorted[key] = normalized;
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

function canonicalJsonStringify(value: unknown): string {
  const normalized = canonicalizeForJson(value, new WeakSet());
  return normalized === undefined ? "undefined" : JSON.stringify(normalized);
}

/**
 * Computes a dual SHA-256 fingerprint for a Coordinator reply so status updates
 * that only advance counters or timestamps can be detected as near-duplicates.
 */
export function fingerprintCoordinatorReply(text: string | undefined): string | undefined {
  if (typeof text !== "string") {
    return undefined;
  }
  const normalized = normalizeText(text);
  if (!normalized) {
    return undefined;
  }
  // Collapse Unicode decimal digit runs so advancing timers/counts map to the same shape.
  const digitInsensitive = normalized.replace(/\p{Nd}+/gu, "#");
  return `${sha256Hex(digitInsensitive)}:${sha256Hex(normalized)}`;
}

/**
 * Compares two Coordinator reply fingerprints produced by `fingerprintCoordinatorReply`.
 */
export function compareReplyFingerprints(
  previous: string | null | undefined,
  next: string,
): ReplyFingerprintComparison {
  const prevParts = parseReplyFingerprint(previous);
  const nextParts = parseReplyFingerprint(next);
  if (!prevParts || !nextParts) {
    return "different";
  }
  if (prevParts.exact === nextParts.exact) {
    return "exact";
  }
  if (prevParts.digitInsensitive === nextParts.digitInsensitive) {
    return "numbers_only";
  }
  return "different";
}

/**
 * Computes a deterministic SHA-256 fingerprint for a Coordinator tool poll using
 * the tool name, key-sorted JSON arguments, and normalized result text.
 */
export function fingerprintCoordinatorToolPoll(call: CoordinatorToolPollCall): string {
  const payload = JSON.stringify([
    call.name,
    canonicalJsonStringify(call.args),
    normalizeText(call.result),
  ]);
  return sha256Hex(payload);
}

export function createInitialProgressState(): CoordinatorProgressState {
  return {
    totalTurns: 0,
    repeatReplyStreak: 0,
    repeatReadOnlyPollStreak: 0,
    consecutiveBlockers: {},
  };
}

/**
 * Records a Coordinator reply and detects repeated or numbers-only status updates.
 */
export function recordCoordinatorReply(
  state: CoordinatorProgressState,
  text: string | undefined,
): { state: CoordinatorProgressState; comparison: ReplyFingerprintComparison; nudge?: string } {
  const nextFingerprint = fingerprintCoordinatorReply(text);
  if (!nextFingerprint) {
    return { state, comparison: "different" };
  }

  const comparison = compareReplyFingerprints(state.lastReplyFingerprint, nextFingerprint);
  const repeatReplyStreak =
    comparison === "exact" || comparison === "numbers_only" ? state.repeatReplyStreak + 1 : 0;

  const nextState: CoordinatorProgressState = {
    ...state,
    totalTurns: state.totalTurns + 1,
    lastReplyFingerprint: nextFingerprint,
    repeatReplyStreak,
  };

  if (repeatReplyStreak >= REPEAT_REPLY_NUDGE_STREAK) {
    const detail =
      comparison === "numbers_only"
        ? "only numeric counters changed"
        : "no new progress was reported";
    return {
      state: nextState,
      comparison,
      nudge: `Avoid repeating status updates (${detail}). Take a concrete next action or wait for worker notifications.`,
    };
  }

  return { state: nextState, comparison };
}

/**
 * Tracks read-only tool polling loops and resets the streak when a mutating
 * action occurs or when the poll signature changes.
 */
export function recordCoordinatorToolPoll(
  state: CoordinatorProgressState,
  call: CoordinatorToolPollCall,
  isReadOnlyPoll: boolean,
): { state: CoordinatorProgressState; nudge?: string } {
  if (!isReadOnlyPoll) {
    const { lastReadOnlyPollFingerprint: _cleared, ...rest } = state;
    return {
      state: {
        ...rest,
        repeatReadOnlyPollStreak: 0,
      },
    };
  }

  const fingerprint = fingerprintCoordinatorToolPoll(call);
  const isRepeat = state.lastReadOnlyPollFingerprint === fingerprint;
  const repeatReadOnlyPollStreak = isRepeat ? state.repeatReadOnlyPollStreak + 1 : 0;

  const nextState: CoordinatorProgressState = {
    ...state,
    lastReadOnlyPollFingerprint: fingerprint,
    repeatReadOnlyPollStreak,
  };

  if (repeatReadOnlyPollStreak >= REPEAT_POLL_NUDGE_STREAK) {
    return {
      state: nextState,
      nudge:
        "Repeated identical read-only poll detected. Change strategy or stop polling and wait for notifications.",
    };
  }

  return { state: nextState };
}

/**
 * Evaluates whether a blocker may escalate to a blocked state. Safety refusals
 * escalate immediately; ordinary blockers require reaching the repeat threshold.
 */
export function evaluateBlockedThreshold(
  state: CoordinatorProgressState,
  blockerKey: string,
  options?: EvaluateBlockedThresholdOptions,
): {
  state: CoordinatorProgressState;
  canEscalateAsBlocked: boolean;
  count: number;
  reason: BlockedThresholdReason;
} {
  const existing = state.consecutiveBlockers ?? {};
  const previousCount = Object.prototype.hasOwnProperty.call(existing, blockerKey)
    ? existing[blockerKey]
    : 0;

  if (options?.isSafetyRefusal) {
    return {
      state,
      canEscalateAsBlocked: true,
      count: previousCount,
      reason: "safety_refusal",
    };
  }

  const threshold = options?.threshold ?? DEFAULT_BLOCKER_THRESHOLD;
  const nextCount = previousCount + 1;
  const nextState: CoordinatorProgressState = {
    ...state,
    consecutiveBlockers: {
      ...existing,
      [blockerKey]: nextCount,
    },
  };

  const thresholdMet = nextCount >= threshold;
  return {
    state: nextState,
    canEscalateAsBlocked: thresholdMet,
    count: nextCount,
    reason: thresholdMet ? "threshold_met" : "keep_working",
  };
}
