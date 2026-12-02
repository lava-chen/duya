import type { ModelProfileConfig } from "../registry.js";
import type { ModelCompleteRequest, ModelCompleteResponse, ModelStreamDelta } from "../schema.js";

export interface ModelAdapterOptions {
  signal?: AbortSignal;
  onDelta?: (delta: ModelStreamDelta) => void;
  fetchImpl?: typeof fetch;
}

export interface ModelAdapter {
  complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse>;
}

export class ModelUpstreamError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ModelUpstreamError";
    this.status = status;
    this.retryable = status === 429 || status >= 500;
  }
}

export function safeJsonParseObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}
