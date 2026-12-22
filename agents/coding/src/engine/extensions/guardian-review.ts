export const DEFAULT_GUARDIAN_TIMEOUT_MS = 10_000;

export type GuardianDecision = "allow" | "deny" | "ask_user";

export interface GuardianUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly [key: string]: unknown;
}

export interface GuardianAssessment {
  readonly decision: GuardianDecision;
  readonly reason: string;
  readonly riskScore?: number;
  readonly usage?: GuardianUsage;
}

export interface GuardianReviewRequest {
  readonly toolName: string;
  readonly command?: string;
  readonly canonicalArgv?: readonly string[];
  readonly args?: Record<string, unknown>;
  readonly risk?: string;
  readonly summary?: string;
  readonly reason?: string;
  readonly workspaceRoot?: string;
  readonly [key: string]: unknown;
}

export interface GuardianReviewContext {
  readonly signal: AbortSignal;
}

export type GuardianReviewer = (
  request: GuardianReviewRequest,
  context: GuardianReviewContext,
) => Promise<GuardianAssessment | null | undefined> | GuardianAssessment | null | undefined;

export interface GuardianReviewOptions {
  readonly timeoutMs?: number;
  readonly onUsage?: (usage: GuardianUsage) => void | Promise<void>;
  readonly signal?: AbortSignal;
}

export type GuardianFallbackReason =
  | "missing_assessment"
  | "invalid_decision"
  | "timeout"
  | "aborted"
  | "error";

export interface GuardianReviewOutcome {
  readonly decision: GuardianDecision;
  readonly reason: string;
  readonly riskScore?: number;
  readonly usage?: GuardianUsage;
  readonly fallbackReason?: GuardianFallbackReason;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidDecision(value: unknown): value is GuardianDecision {
  return value === "allow" || value === "deny" || value === "ask_user";
}

function emitUsageBestEffort(
  onUsage: GuardianReviewOptions["onUsage"],
  usage: unknown,
): GuardianUsage | undefined {
  if (!isRecord(usage)) return undefined;
  const typed = usage as GuardianUsage;
  if (!onUsage) return typed;
  // Never await usage attribution or let callback failures change the verdict.
  try {
    void Promise.resolve(onUsage(typed)).catch(() => {});
  } catch {
    // Best-effort attribution only.
  }
  return typed;
}

function failClosed(
  fallbackReason: GuardianFallbackReason,
  reason: string,
  usage?: GuardianUsage,
): GuardianReviewOutcome {
  return {
    decision: "ask_user",
    reason,
    fallbackReason,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Runs a read-only Guardian reviewer under a linked timeout/abort signal.
 * Strictly fail-closed: missing verdicts, invalid decisions, timeouts, aborts,
 * and thrown errors always fall back to `ask_user` — never implicit `allow`.
 */
export async function decideApprovalWithGuardian(
  request: GuardianReviewRequest,
  reviewer: GuardianReviewer,
  options: GuardianReviewOptions = {},
): Promise<GuardianReviewOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GUARDIAN_TIMEOUT_MS;
  if (options.signal?.aborted) {
    return failClosed("aborted", "Guardian review aborted before start");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return failClosed("timeout", "Guardian review timed out");
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const linkedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  type RaceResult =
    | { readonly kind: "ok"; readonly value: unknown }
    | { readonly kind: "error"; readonly error: unknown }
    | { readonly kind: "aborted" };

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<RaceResult>((resolve) => {
    onAbort = () => resolve({ kind: "aborted" });
    if (linkedSignal.aborted) {
      resolve({ kind: "aborted" });
      return;
    }
    linkedSignal.addEventListener("abort", onAbort, { once: true });
  });

  // Wrap invocation so synchronous throws and late rejections never leak unhandled errors.
  const reviewPromise: Promise<RaceResult> = Promise.resolve()
    .then(() => reviewer(request, { signal: linkedSignal }))
    .then(
      (value): RaceResult => ({ kind: "ok", value }),
      (error: unknown): RaceResult => ({ kind: "error", error }),
    );

  let settled: RaceResult;
  try {
    settled = await Promise.race([reviewPromise, abortPromise]);
  } finally {
    if (onAbort) {
      linkedSignal.removeEventListener("abort", onAbort);
    }
  }

  if (settled.kind === "aborted") {
    if (options.signal?.aborted) {
      return failClosed("aborted", "Guardian review aborted by caller");
    }
    return failClosed("timeout", `Guardian review timed out after ${timeoutMs}ms`);
  }

  if (settled.kind === "error") {
    const message = settled.error instanceof Error && settled.error.message.trim().length > 0
      ? settled.error.message
      : "Guardian review failed";
    return failClosed("error", message);
  }

  const raw = settled.value;
  if (!isRecord(raw)) {
    return failClosed("missing_assessment", "Guardian review returned no assessment");
  }

  // Attribute usage even if the reviewer produced an invalid decision.
  const usage = emitUsageBestEffort(options.onUsage, raw.usage);

  if (!isValidDecision(raw.decision)) {
    return failClosed("invalid_decision", "Guardian review returned a missing or invalid decision", usage);
  }

  const reason = typeof raw.reason === "string" && raw.reason.trim().length > 0
    ? raw.reason
    : "Guardian review completed";
  const riskScore = typeof raw.riskScore === "number" && Number.isFinite(raw.riskScore)
    ? raw.riskScore
    : undefined;

  return {
    decision: raw.decision,
    reason,
    ...(riskScore !== undefined ? { riskScore } : {}),
    ...(usage ? { usage } : {}),
  };
}
