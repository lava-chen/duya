import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeModelWithRetry } from "./model-call.js";
import {
  DEFAULT_RESUME_STALL_MS,
  StreamTimeoutError,
  createStreamWatchdog,
  withStreamWatchdog,
  type StreamResumeGuard,
} from "./stream-timeout.js";

function createFakeResumeGuard(stallMs?: number): {
  guard: StreamResumeGuard;
  emit: () => void;
  unsubscribeCount: () => number;
  listenerCount: () => number;
} {
  const listeners = new Set<() => void>();
  let unsubscribes = 0;
  return {
    guard: {
      ...(stallMs !== undefined ? { stallMs } : {}),
      onResume(listener) {
        listeners.add(listener);
        return () => {
          if (listeners.delete(listener)) {
            unsubscribes += 1;
          }
        };
      },
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    unsubscribeCount: () => unsubscribes,
    listenerCount: () => listeners.size,
  };
}

describe("stream-timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires first_event timeout when no event arrives in time", () => {
    const watchdog = createStreamWatchdog({ firstEventTimeoutMs: 500 });
    vi.advanceTimersByTime(499);
    expect(watchdog.signal.aborted).toBe(false);
    expect(watchdog.getTimeoutError()).toBeUndefined();

    vi.advanceTimersByTime(1);
    expect(watchdog.signal.aborted).toBe(true);
    const err = watchdog.getTimeoutError();
    expect(err).toBeInstanceOf(StreamTimeoutError);
    expect(err?.code).toBe("TIMEOUT");
    expect(err?.retryable).toBe(true);
    expect(err?.kind).toBe("first_event");
    expect(err?.timeoutMs).toBe(500);
    expect(watchdog.signal.reason).toBe(err);
    watchdog.dispose();
  });

  it("cancels first_event timeout on markEvent and ignores non-positive timeouts", () => {
    const watchdog = createStreamWatchdog({
      firstEventTimeoutMs: 500,
      idleTimeoutMs: 0,
    });
    vi.advanceTimersByTime(300);
    watchdog.markEvent();
    vi.advanceTimersByTime(5_000);
    expect(watchdog.signal.aborted).toBe(false);
    expect(watchdog.getTimeoutError()).toBeUndefined();
    watchdog.dispose();

    const disabled = createStreamWatchdog({
      firstEventTimeoutMs: -10,
      idleTimeoutMs: Number.NaN,
    });
    vi.advanceTimersByTime(60_000);
    expect(disabled.signal.aborted).toBe(false);
    disabled.dispose();
  });

  it("arms idle timeout only after the first event and resets on each markEvent", () => {
    const watchdog = createStreamWatchdog({ idleTimeoutMs: 1_000 });
    vi.advanceTimersByTime(10_000);
    expect(watchdog.signal.aborted).toBe(false);

    watchdog.markEvent();
    vi.advanceTimersByTime(800);
    expect(watchdog.signal.aborted).toBe(false);

    watchdog.markEvent();
    vi.advanceTimersByTime(999);
    expect(watchdog.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(watchdog.signal.aborted).toBe(true);
    const err = watchdog.getTimeoutError();
    expect(err).toBeInstanceOf(StreamTimeoutError);
    expect(err?.kind).toBe("idle");
    expect(err?.timeoutMs).toBe(1_000);
    watchdog.dispose();
  });

  it("arms resume_stall timeout on resume using default 20_000ms and clears on markEvent", () => {
    const fakeResume = createFakeResumeGuard();
    const watchdog = createStreamWatchdog({ resumeGuard: fakeResume.guard });
    expect(fakeResume.listenerCount()).toBe(1);

    // No timer armed until a resume notification arrives.
    vi.advanceTimersByTime(DEFAULT_RESUME_STALL_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);

    fakeResume.emit();
    vi.advanceTimersByTime(DEFAULT_RESUME_STALL_MS - 1);
    expect(watchdog.signal.aborted).toBe(false);

    // Incoming event proves the stream recovered after wake.
    watchdog.markEvent();
    vi.advanceTimersByTime(DEFAULT_RESUME_STALL_MS * 2);
    expect(watchdog.signal.aborted).toBe(false);

    // A second resume re-arms the guard and times out if stalled.
    fakeResume.emit();
    vi.advanceTimersByTime(DEFAULT_RESUME_STALL_MS);
    expect(watchdog.signal.aborted).toBe(true);
    const err = watchdog.getTimeoutError();
    expect(err).toBeInstanceOf(StreamTimeoutError);
    expect(err?.kind).toBe("resume_stall");
    expect(err?.timeoutMs).toBe(DEFAULT_RESUME_STALL_MS);
    expect(fakeResume.unsubscribeCount()).toBe(1);
  });

  it("respects custom resumeGuard stallMs and resets deadline on repeated resume", () => {
    const fakeResume = createFakeResumeGuard(2_000);
    const watchdog = createStreamWatchdog({ resumeGuard: fakeResume.guard });

    fakeResume.emit();
    vi.advanceTimersByTime(1_500);
    fakeResume.emit();
    vi.advanceTimersByTime(1_999);
    expect(watchdog.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(watchdog.getTimeoutError()?.kind).toBe("resume_stall");
    expect(watchdog.getTimeoutError()?.timeoutMs).toBe(2_000);
  });

  it("propagates caller abort without setting StreamTimeoutError", () => {
    const fakeResume = createFakeResumeGuard(5_000);
    const caller = new AbortController();
    const watchdog = createStreamWatchdog({
      firstEventTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      resumeGuard: fakeResume.guard,
      signal: caller.signal,
    });

    const reason = new Error("user cancelled");
    caller.abort(reason);

    expect(watchdog.signal.aborted).toBe(true);
    expect(watchdog.signal.reason).toBe(reason);
    expect(watchdog.getTimeoutError()).toBeUndefined();
    expect(fakeResume.unsubscribeCount()).toBe(1);

    vi.advanceTimersByTime(10_000);
    expect(watchdog.getTimeoutError()).toBeUndefined();
    watchdog.dispose();
  });

  it("handles an already-aborted caller signal without arming timers or subscribing", () => {
    const fakeResume = createFakeResumeGuard(1_000);
    const caller = new AbortController();
    const reason = new Error("already aborted");
    caller.abort(reason);

    const watchdog = createStreamWatchdog({
      firstEventTimeoutMs: 100,
      resumeGuard: fakeResume.guard,
      signal: caller.signal,
    });

    expect(watchdog.signal.aborted).toBe(true);
    expect(watchdog.signal.reason).toBe(reason);
    expect(watchdog.getTimeoutError()).toBeUndefined();
    expect(fakeResume.listenerCount()).toBe(0);
    watchdog.dispose();
  });

  it("clears all timers and unsubscribes idempotently on dispose", () => {
    const fakeResume = createFakeResumeGuard(1_000);
    const watchdog = createStreamWatchdog({
      firstEventTimeoutMs: 500,
      idleTimeoutMs: 500,
      resumeGuard: fakeResume.guard,
    });
    watchdog.markEvent();
    fakeResume.emit();

    watchdog.dispose();
    watchdog.dispose();
    expect(fakeResume.unsubscribeCount()).toBe(1);
    expect(fakeResume.listenerCount()).toBe(0);

    vi.advanceTimersByTime(10_000);
    expect(watchdog.signal.aborted).toBe(false);
    expect(watchdog.getTimeoutError()).toBeUndefined();
  });

  it("withStreamWatchdog converts timeout aborts into StreamTimeoutError and passes caller aborts through", async () => {
    const timeoutPromise = withStreamWatchdog(
      ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("transport aborted")), { once: true });
        }),
      { firstEventTimeoutMs: 250 },
    );
    const assertion = expect(timeoutPromise).rejects.toMatchObject({
      name: "StreamTimeoutError",
      code: "TIMEOUT",
      retryable: true,
      kind: "first_event",
    });
    await vi.advanceTimersByTimeAsync(250);
    await assertion;

    const caller = new AbortController();
    const abortError = new Error("cancelled by user");
    const cancelPromise = withStreamWatchdog(
      ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(abortError), { once: true });
        }),
      { firstEventTimeoutMs: 1_000, signal: caller.signal },
    );
    caller.abort(abortError);
    await expect(cancelPromise).rejects.toBe(abortError);
  });

  it("retries StreamTimeoutError in invokeModelWithRetry", async () => {
    let attempts = 0;
    const resultPromise = invokeModelWithRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new StreamTimeoutError("idle", 100);
        }
        return "ok";
      },
      { maxAttempts: 2, baseDelayMs: 10 },
    );
    await vi.advanceTimersByTimeAsync(10);
    await expect(resultPromise).resolves.toBe("ok");
    expect(attempts).toBe(2);
  });
});
