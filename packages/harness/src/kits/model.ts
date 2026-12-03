import type { ModelCompleteRequest, ModelCompleteResponse } from "@duya/ai/schema";
import type { JsonValue } from "@duya/protocol";
import {
  isCancelledError,
  type RuntimeHandle,
} from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";

export interface InvokeModelOptions {
  idempotencyKey?: string | null;
  stream?: boolean;
  timeoutMs?: number | null;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onStart?: (callId: string) => void;
  onDelta?: (data: JsonValue, chunkIndex: number) => void;
  /** Emit ephemeral `model.delta` events to `rt.emit()` while streaming. Default: true. */
  emitDeltas?: boolean;
}

export interface InvokeModelResult {
  readonly callId: string;
  readonly response: ModelCompleteResponse;
}

function isRetryableModelError(err: unknown): boolean {
  if (isCancelledError(err)) return false;
  if (!err || typeof err !== "object") return false;
  const obj = err as { retryable?: unknown; code?: unknown };
  if (obj.retryable === true) return true;
  return (
    obj.code === "RATE_LIMITED" ||
    obj.code === "TIMEOUT" ||
    obj.code === "PROVIDER_UNAVAILABLE" ||
    obj.code === "INTERNAL_ERROR"
  );
}

/**
 * Pure model-invocation primitive (`@duya/harness/kits/model`).
 *
 * Accepts a fully constructed `ModelCompleteRequest` (including any `SystemPart[]`,
 * `cacheHint`, `opaque`, `blob_ref`, and `providerOptions`) so the agent retains
 * 100% ownership over prompt engineering, compaction, and context assembly.
 */
export async function invokeModel<TControl extends CommonControlState>(
  rt: RuntimeHandle<TControl>,
  modelProfile: string,
  request: ModelCompleteRequest,
  options: InvokeModelOptions = {},
): Promise<InvokeModelResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  const emitDeltas = options.emitDeltas !== false;
  const resource = modelProfile.startsWith("/models/")
    ? modelProfile
    : `/models/${modelProfile}`;

  let attempt = 0;
  while (true) {
    attempt++;
    let currentCallId: string | undefined;
    try {
      const reply = await rt.kernel.invoke(
        resource,
        "complete",
        request as unknown as JsonValue,
        {
          idempotencyKey: options.idempotencyKey ?? null,
          stream: options.stream ?? true,
          timeoutMs: options.timeoutMs ?? null,
          signal: rt.abortSignal,
          onStart: (callId) => {
            currentCallId = callId;
            options.onStart?.(callId);
          },
          onDelta: (data, chunkIndex) => {
            options.onDelta?.(data, chunkIndex);
            if (emitDeltas) {
              // Best-effort ephemeral telemetry; never crash the actor on emit rejection.
              void rt.emit({
                topic: "model.delta",
                ...(currentCallId ? { correlationId: currentCallId } : {}),
                coalesce: true,
                payload: data,
              }).catch(() => {});
            }
          },
        },
      );
      return {
        callId: reply.call_id,
        response: reply.output as unknown as ModelCompleteResponse,
      };
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableModelError(err)) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
