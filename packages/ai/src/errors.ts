import type { AIErrorCode } from "./schema.js";

/** Safe error envelope: upstream response bodies can contain secrets or prompts. */
export class AIError extends Error {
  constructor(
    readonly code: AIErrorCode,
    message: string,
    readonly retryable = false,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AIError";
  }
}

export function httpError(status: number, retryAfter: string | null = null): AIError {
  const code: AIErrorCode = status === 401 ? "auth_invalid"
    : status === 403 ? "auth_invalid" : status === 429 ? "rate_limited"
    : status === 413 ? "context_overflow" : status >= 500 ? "overloaded" : "invalid_request";
  retryAfter = retryAfter?.trim() || null;
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  const delay = Number.isFinite(seconds) ? seconds * 1000
    : retryAfter === null ? NaN : Date.parse(retryAfter) - Date.now();
  return new AIError(code, `Model upstream HTTP ${status}`, status === 429 || status >= 500,
    status, Number.isFinite(delay) ? Math.max(0, delay) : undefined);
}

/** Discard failed bodies without exposing their contents or retaining pooled connections. */
export async function responseError(response: Response): Promise<AIError> {
  await response.body?.cancel().catch(() => {});
  return httpError(response.status, response.headers.get("retry-after"));
}

export function streamError(value: unknown): AIError {
  const error = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const kind = error.type ?? error.code;
  if (["overloaded_error", "server_error", "overloaded"].includes(String(kind))) return new AIError("overloaded", "Model upstream is overloaded", true);
  if (["rate_limit_error", "rate_limit_exceeded", "rate_limited"].includes(String(kind))) return new AIError("rate_limited", "Model upstream rate limited", true);
  return new AIError("protocol_error", "Model stream reported an error");
}

/** Classify transport failures without retaining URLs or upstream exception messages. */
export async function fetchResponse(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try { return await fetchImpl(url, init); }
  catch {
    if (init.signal?.aborted) throw new AIError("aborted", "Aborted");
    throw new AIError("overloaded", "Model upstream connection failed", true);
  }
}
