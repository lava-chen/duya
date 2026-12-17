import { AIError, httpError } from "../../core/errors.js";
import type { PromptCacheDiagnostics } from "../../usage/prompt-cache-diagnostics.js";
import type { ModelProfileConfig } from "../../catalog/legacy.js";
import type { ModelCompleteRequest, ModelCompleteResponse, ModelStreamDelta } from "../../core/schema.js";

export interface ModelAdapterOptions {
  signal?: AbortSignal;
  onDelta?: (delta: ModelStreamDelta) => void;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string | null>;
  /** Opaque, stable affinity hint from the hosting runtime; never a model input. */
  sessionAffinityKey?: string;
  promptCacheDiagnostics?: PromptCacheDiagnostics;
  transformBody?: (body: Record<string, unknown>, request: ModelCompleteRequest) => Record<string, unknown>;
  /**
   * When false (set by `ModelRuntime`), adapters return raw token usage and any
   * upstream-reported cost without running legacy profile-level cost fallback.
   */
  estimateCost?: boolean;
}

export interface ModelAdapter {
  complete(
    profile: ModelProfileConfig,
    req: ModelCompleteRequest,
    opts?: ModelAdapterOptions,
  ): Promise<ModelCompleteResponse>;
}

/** Accept only image sources supported by the upstream APIs; never read local files here. */
export function imageSource(url: string): { type: "url"; url: string } | { type: "base64"; media_type: string; data: string } {
  const data = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (data) return { type: "base64", media_type: data[1].toLowerCase(), data: data[2] };
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return { type: "url", url };
  } catch { /* reported below */ }
  throw new AIError("invalid_request", "Image must be an HTTPS URL or a supported base64 data URL");
}

/** Legacy constructor retained for callers while all HTTP paths use structured errors. */
export class ModelUpstreamError extends AIError {
  constructor(message: string, status: number) {
    const classified = httpError(status);
    super(classified.code, message, classified.retryable, status);
    this.name = "ModelUpstreamError";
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

/** Merge case-insensitively; null removes lower-level defaults, including auth headers. */
export function mergeHeaders(...layers: Array<Record<string, string | null> | undefined>): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const layer of layers) for (const [name, value] of Object.entries(layer ?? {})) result[name.toLowerCase()] = value;
  return result;
}

export function requestHeaders(defaults: Record<string, string>, overrides?: Record<string, string | null>): Headers {
  const headers = new Headers(defaults);
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return headers;
}
