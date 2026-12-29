import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { StreamResumeGuard } from "@duya/ai/stream-timeout";
import type { JsonValue } from "@duya-ai/protocol";
import type { RuntimeHandle } from "../extensions/types.js";
import type { CodingControlState, CommonControlState } from "../../protocol.js";
import { invokeModel } from "./model.js";
import { ReplyLoopError } from "./reply-loop-guard.js";

type TestControl = CommonControlState & Pick<CodingControlState, "delegatedTask">;

interface InvokeCallOptions {
  signal?: AbortSignal;
  onStart?: (callId: string) => void;
  onDelta?: (data: JsonValue, chunkIndex: number) => void;
}

const SAMPLE_REQUEST: ModelCompleteRequest = {
  model: "test-model",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

function makeRuntime(
  invokeImpl: (opts: InvokeCallOptions) => Promise<{ call_id: string; output: JsonValue }>,
  rtAbortSignal?: AbortSignal,
): RuntimeHandle<TestControl> {
  return {
    state: {} as TestControl,
    abortSignal: rtAbortSignal ?? new AbortController().signal,
    emit: vi.fn(async () => {}),
    kernel: {
      actors: {
        capabilities: vi.fn(async () => []),
      },
      invoke: vi.fn((_resource: string, _op: string, _input: JsonValue, opts: InvokeCallOptions) =>
        invokeImpl(opts),
      ),
    },
  } as unknown as RuntimeHandle<TestControl>;
}

describe("invokeModel stream watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries when first_event timeout fires (even after onStart) and succeeds on next attempt", async () => {
    let attempts = 0;
    const rt = makeRuntime(async (opts) => {
      attempts += 1;
      opts.onStart?.(`call-${attempts}`);
      if (attempts === 1) {
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(new Error("kernel stream aborted")),
            { once: true },
          );
        });
      }
      opts.onDelta?.({ type: "text_delta", text: "hello" }, 0);
      return {
        call_id: "call-2",
        output: { content: [{ type: "text", text: "hello" }], stopReason: "end_turn" },
      };
    });

    const promise = invokeModel(rt, "test-model", SAMPLE_REQUEST, {
      firstEventTimeoutMs: 500,
      maxAttempts: 2,
      baseDelayMs: 10,
      emitDeltas: false,
    });

    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(10);
    const result = await promise;
    expect(result.callId).toBe("call-2");
    expect(attempts).toBe(2);
  });

  it("throws StreamTimeoutError(first_event) when retries are exhausted", async () => {
    const rt = makeRuntime(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.onStart?.("call-1");
          opts.signal?.addEventListener(
            "abort",
            () => reject(new Error("wrapped abort")),
            { once: true },
          );
        }),
    );

    const promise = invokeModel(rt, "test-model", SAMPLE_REQUEST, {
      firstEventTimeoutMs: 300,
      maxAttempts: 1,
      emitDeltas: false,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      name: "StreamTimeoutError",
      code: "TIMEOUT",
      retryable: true,
      kind: "first_event",
    });
    await vi.advanceTimersByTimeAsync(300);
    await assertion;
  });

  it("resets idle timeout on deltas and throws StreamTimeoutError(idle) when stalled", async () => {
    const rt = makeRuntime(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.onStart?.("call-1");
          opts.onDelta?.({ type: "text_delta", text: "a" }, 0);
          setTimeout(() => opts.onDelta?.({ type: "text_delta", text: "b" }, 1), 400);
          opts.signal?.addEventListener(
            "abort",
            () => reject(new Error("wrapped abort")),
            { once: true },
          );
        }),
    );

    const promise = invokeModel(rt, "test-model", SAMPLE_REQUEST, {
      streamIdleTimeoutMs: 500,
      maxAttempts: 1,
      emitDeltas: false,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      name: "StreamTimeoutError",
      code: "TIMEOUT",
      kind: "idle",
      timeoutMs: 500,
    });
    // At 400ms the second delta resets the 500ms idle timer, so it must fire at 900ms.
    await vi.advanceTimersByTimeAsync(899);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it("fires resume_stall timeout via resumeGuard and unsubscribes on completion", async () => {
    const listeners = new Set<() => void>();
    let unsubscribed = 0;
    const resumeGuard: StreamResumeGuard = {
      stallMs: 1_000,
      onResume(listener) {
        listeners.add(listener);
        return () => {
          if (listeners.delete(listener)) unsubscribed += 1;
        };
      },
    };

    const rt = makeRuntime(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.onStart?.("call-1");
          opts.onDelta?.({ type: "text_delta", text: "hi" }, 0);
          opts.signal?.addEventListener(
            "abort",
            () => reject(new Error("resume abort")),
            { once: true },
          );
        }),
    );

    const promise = invokeModel(rt, "test-model", SAMPLE_REQUEST, {
      resumeGuard,
      maxAttempts: 1,
      emitDeltas: false,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      name: "StreamTimeoutError",
      code: "TIMEOUT",
      kind: "resume_stall",
      timeoutMs: 1_000,
    });
    for (const listener of [...listeners]) listener();
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(unsubscribed).toBe(1);
  });

  it("passes caller abort through cleanly without retrying or throwing StreamTimeoutError", async () => {
    const caller = new AbortController();
    const cancelError = new Error("caller aborted");
    let attempts = 0;
    const rt = makeRuntime(async (opts) => {
      attempts += 1;
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => reject(cancelError), { once: true });
      });
    });

    const promise = invokeModel(rt, "test-model", SAMPLE_REQUEST, {
      firstEventTimeoutMs: 5_000,
      signal: caller.signal,
      maxAttempts: 3,
      emitDeltas: false,
    });
    caller.abort(cancelError);
    await expect(promise).rejects.toBe(cancelError);
    expect(attempts).toBe(1);
  });

  it("preserves ReplyLoopError behavior when watchdog is configured", async () => {
    const rt = makeRuntime(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.onStart?.("call-loop");
          for (let i = 0; i < 260; i++) {
            opts.onDelta?.({ type: "text_delta", text: "OK.\n" }, i);
            if (opts.signal?.aborted) break;
          }
          if (opts.signal?.aborted) {
            reject(opts.signal.reason);
          }
        }),
    );

    await expect(
      invokeModel(rt, "test-model", SAMPLE_REQUEST, {
        firstEventTimeoutMs: 5_000,
        streamIdleTimeoutMs: 5_000,
        emitDeltas: false,
      }),
    ).rejects.toBeInstanceOf(ReplyLoopError);
  });
});
