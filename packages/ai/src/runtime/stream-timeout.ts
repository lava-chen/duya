export type StreamTimeoutKind = "first_event" | "idle" | "resume_stall";

export const DEFAULT_RESUME_STALL_MS = 20_000;

/**
 * Retryable timeout error emitted when a model stream fails to deliver its
 * first event, stalls between events, or fails to recover after system resume.
 */
export class StreamTimeoutError extends Error {
  readonly code = "TIMEOUT" as const;
  readonly retryable = true as const;

  constructor(
    readonly kind: StreamTimeoutKind,
    readonly timeoutMs: number,
  ) {
    super(streamTimeoutMessage(kind, timeoutMs));
    this.name = "StreamTimeoutError";
  }
}

function streamTimeoutMessage(kind: StreamTimeoutKind, timeoutMs: number): string {
  switch (kind) {
    case "first_event":
      return `Model stream timed out waiting for the first event after ${timeoutMs}ms.`;
    case "idle":
      return `Model stream stalled without receiving events for ${timeoutMs}ms.`;
    case "resume_stall":
      return `Model stream stalled after system resume without receiving events for ${timeoutMs}ms.`;
  }
}

/** Host hook that notifies active streams after OS sleep/wake resume. */
export interface StreamResumeGuard {
  /** Subscribe to resume notifications and return an unsubscribe callback. */
  readonly onResume: (listener: () => void) => () => void;
  /** Maximum wait for the next stream event after resume. Default: 20_000ms. */
  readonly stallMs?: number;
}

export interface StreamWatchdogOptions {
  readonly firstEventTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly resumeGuard?: StreamResumeGuard;
  readonly signal?: AbortSignal;
}

export interface StreamWatchdog {
  readonly signal: AbortSignal;
  markEvent(): void;
  dispose(): void;
  getTimeoutError(): StreamTimeoutError | undefined;
}

function normalizePositiveMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
}

/**
 * Tracks liveness of a single model stream attempt using a linked AbortController.
 *
 * Caller aborts are forwarded without recording a `StreamTimeoutError` so explicit
 * cancellations are never classified or retried as timeouts.
 */
export function createStreamWatchdog(options: StreamWatchdogOptions = {}): StreamWatchdog {
  const controller = new AbortController();
  const callerSignal = options.signal;
  const firstEventMs = normalizePositiveMs(options.firstEventTimeoutMs);
  const idleMs = normalizePositiveMs(options.idleTimeoutMs);
  const resumeGuard = options.resumeGuard;
  const resumeStallMs = resumeGuard
    ? resumeGuard.stallMs === undefined
      ? DEFAULT_RESUME_STALL_MS
      : normalizePositiveMs(resumeGuard.stallMs)
    : undefined;

  let disposed = false;
  let sawEvent = false;
  let timeoutError: StreamTimeoutError | undefined;
  let firstEventTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeResume: (() => void) | undefined;

  const clearAllTimers = () => {
    if (firstEventTimer !== undefined) {
      clearTimeout(firstEventTimer);
      firstEventTimer = undefined;
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (resumeTimer !== undefined) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
  };

  const onCallerAbort = () => {
    if (disposed || controller.signal.aborted) return;
    clearAllTimers();
    unsubscribe();
    controller.abort(callerSignal?.reason);
  };

  const unsubscribe = () => {
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    const unsub = unsubscribeResume;
    unsubscribeResume = undefined;
    unsub?.();
  };

  const fireTimeout = (kind: StreamTimeoutKind, timeoutMs: number) => {
    if (disposed || controller.signal.aborted) return;
    const err = new StreamTimeoutError(kind, timeoutMs);
    timeoutError = err;
    clearAllTimers();
    unsubscribe();
    controller.abort(err);
  };

  const armIdleTimer = () => {
    if (idleMs === undefined || disposed || controller.signal.aborted) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fireTimeout("idle", idleMs), idleMs);
  };

  const armResumeTimer = () => {
    if (resumeStallMs === undefined || disposed || controller.signal.aborted) return;
    if (resumeTimer !== undefined) clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => fireTimeout("resume_stall", resumeStallMs), resumeStallMs);
  };

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    if (callerSignal) {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    if (firstEventMs !== undefined) {
      firstEventTimer = setTimeout(() => fireTimeout("first_event", firstEventMs), firstEventMs);
    }
    if (resumeGuard && resumeStallMs !== undefined) {
      const unsub = resumeGuard.onResume(armResumeTimer);
      // Guard against synchronous onResume notifications that abort during subscription.
      if (disposed || controller.signal.aborted) {
        unsub();
      } else {
        unsubscribeResume = unsub;
      }
    }
  }

  return {
    signal: controller.signal,
    markEvent() {
      if (disposed || controller.signal.aborted) return;
      if (!sawEvent) {
        sawEvent = true;
        if (firstEventTimer !== undefined) {
          clearTimeout(firstEventTimer);
          firstEventTimer = undefined;
        }
      }
      // Once an event arrives after wake, clear the resume-stall deadline so normal
      // idleTimeoutMs governs the remainder of the stream.
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer);
        resumeTimer = undefined;
      }
      armIdleTimer();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearAllTimers();
      unsubscribe();
    },
    getTimeoutError() {
      return timeoutError;
    },
  };
}

/**
 * Runs an async streaming operation under a watchdog and converts aborts caused
 * by watchdog expiration into the recorded `StreamTimeoutError`.
 */
export async function withStreamWatchdog<T>(
  run: (ctx: { signal: AbortSignal; markEvent: () => void }) => Promise<T>,
  options: StreamWatchdogOptions = {},
): Promise<T> {
  const watchdog = createStreamWatchdog(options);
  try {
    return await run({
      signal: watchdog.signal,
      markEvent: () => watchdog.markEvent(),
    });
  } catch (err) {
    const timeoutError = watchdog.getTimeoutError();
    if (timeoutError) throw timeoutError;
    throw err;
  } finally {
    watchdog.dispose();
  }
}
