import { AIError } from "../errors.js";
import type { ModelProfileConfig } from "../registry.js";
import type { ModelCompleteRequest, ModelCompleteResponse, ModelStreamDelta } from "../schema.js";

export interface ModelAdapterOptions {
  signal?: AbortSignal;
  onDelta?: (delta: ModelStreamDelta) => void;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  transformBody?: (body: Record<string, unknown>, request: ModelCompleteRequest) => Record<string, unknown>;
}

export interface ModelAdapter {
  complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse>;
}

/** Legacy constructor retained for callers while all HTTP paths use structured errors. */
export class ModelUpstreamError extends AIError {
  constructor(message: string, status: number) {
    super(status === 429 ? "rate_limited" : status >= 500 ? "overloaded" : "invalid_request",
      message, status === 429 || status >= 500, status);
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
    throw new AIError("protocol_error", "Model tool arguments must be a JSON object");
  } catch (error) {
    if (error instanceof AIError) throw error;
    throw new AIError("protocol_error", "Model tool arguments contain incomplete or invalid JSON");
  }
}
