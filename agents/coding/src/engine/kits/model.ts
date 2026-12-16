import { isModelStreamDelta, type ModelCompleteRequest, type ModelCompleteResponse, type ModelStreamDelta } from "@duya/ai/schema";
import type { JsonValue } from "@duya-ai/protocol";
import { invokeModelWithRetry } from "@duya/ai/model-call";
import type { RuntimeHandle } from "../extensions/types.js";
import { requirePinnedModelGrant } from "../subagents/model-profile.js";
import type { CodingControlState, CommonControlState } from "../../protocol.js";

const DELTA_COALESCE_MS = 16;

type CoalescableDelta = Exclude<ModelStreamDelta, { type: "signature_delta" }>;

function asCoalescableDelta(data: unknown): CoalescableDelta | null {
  if (!isModelStreamDelta(data) || data.type === "signature_delta") return null;
  return data;
}

function canCoalesceDelta(prev: CoalescableDelta, next: CoalescableDelta): boolean {
  if (prev.type !== next.type) return false;
  if (prev.type === "tool_call_delta" && next.type === "tool_call_delta") {
    return prev.toolCallId === next.toolCallId;
  }
  return true;
}

function mergeDelta(prev: CoalescableDelta, next: CoalescableDelta): CoalescableDelta {
  if (prev.type === "text_delta" && next.type === "text_delta") {
    return { type: "text_delta", text: prev.text + next.text };
  }
  if (prev.type === "thinking_delta" && next.type === "thinking_delta") {
    return { type: "thinking_delta", text: prev.text + next.text };
  }
  if (prev.type === "tool_call_delta" && next.type === "tool_call_delta") {
    const name = next.name ?? prev.name;
    return {
      type: "tool_call_delta",
      toolCallId: prev.toolCallId,
      ...(name !== undefined ? { name } : {}),
      argsDelta: prev.argsDelta + next.argsDelta,
    };
  }
  return next;
}

export interface InvokeModelOptions {
  idempotencyKey?: string | null;
  stream?: boolean;
  timeoutMs?: number | null;
  signal?: AbortSignal;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onStart?: (callId: string) => void;
  onDelta?: (data: JsonValue, chunkIndex: number) => void;
  /** Emit ephemeral `model.delta` events to `rt.emit()` while streaming. Default: true. */
  emitDeltas?: boolean;
  /** Provider billing may have occurred before the Kernel observed a disconnect. */
  requireReconciliation?: boolean;
}

export interface InvokeModelResult {
  readonly callId: string;
  readonly response: ModelCompleteResponse;
}

/**
 * Pure model-invocation primitive.
 *
 * Accepts a fully constructed `ModelCompleteRequest` (including any `SystemPart[]`,
 * `cacheHint`, `opaque`, `blob_ref`, and `providerOptions`) so the agent retains
 * 100% ownership over prompt engineering, compaction, and context assembly.
 */
export async function invokeModel<TControl extends CommonControlState & Pick<CodingControlState, "delegatedTask">>(
  rt: RuntimeHandle<TControl>,
  modelProfile: string,
  request: ModelCompleteRequest,
  options: InvokeModelOptions = {},
): Promise<InvokeModelResult> {
  const emitDeltas = options.emitDeltas !== false;
  const resource = modelProfile.startsWith("/models/")
    ? modelProfile
    : `/models/${modelProfile}`;

  return invokeModelWithRetry(async () => {
    if (rt.state.delegatedTask?.modelProfileRejected) throw new Error("Invalid explicit delegated model profile at spawn.");
    const pinned = rt.state.delegatedTask?.modelProfile;
    if (pinned) {
      if (resource !== `/models/${pinned}`) throw new Error("Delegated worker cannot use a different model profile.");
      requirePinnedModelGrant(pinned, await rt.kernel.actors.capabilities());
    }
    let currentCallId: string | undefined;
    let hasEmittedFirst = false;
    let pending: CoalescableDelta | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const emitRaw = (payload: JsonValue) => {
      // Best-effort ephemeral telemetry; never crash the actor on emit rejection.
      void rt.emit({
        topic: "model.delta",
        ...(currentCallId ? { correlationId: currentCallId } : {}),
        coalesce: true,
        payload,
      }).catch(() => {});
    };

    const flushPending = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (pending !== null) {
        const payload = pending as unknown as JsonValue;
        pending = null;
        emitRaw(payload);
      }
    };

    try {
      const reply = await rt.kernel.invoke(
        resource,
        "complete",
        request as unknown as JsonValue,
        {
          idempotencyKey: options.idempotencyKey ?? null,
          sideEffect: options.requireReconciliation ?? null,
          stream: options.stream ?? true,
          timeoutMs: options.timeoutMs ?? null,
          signal: options.signal ? AbortSignal.any([rt.abortSignal, options.signal]) : rt.abortSignal,
          onStart: (callId) => {
            currentCallId = callId;
            options.onStart?.(callId);
          },
          onDelta: (data, chunkIndex) => {
            options.onDelta?.(data, chunkIndex);
            if (!emitDeltas) return;
            // Emit the very first delta immediately so TTFT is unaffected.
            if (!hasEmittedFirst) {
              hasEmittedFirst = true;
              emitRaw(data);
              return;
            }
            const next = asCoalescableDelta(data);
            if (!next) {
              flushPending();
              emitRaw(data);
              return;
            }
            if (pending !== null) {
              if (canCoalesceDelta(pending, next)) {
                pending = mergeDelta(pending, next);
                return;
              }
              flushPending();
            }
            pending = { ...next };
            flushTimer = setTimeout(flushPending, DELTA_COALESCE_MS);
          },
        },
      );
      return {
        callId: reply.call_id,
        response: reply.output as unknown as ModelCompleteResponse,
      };
    } finally {
      flushPending();
    }
  }, options);
}
