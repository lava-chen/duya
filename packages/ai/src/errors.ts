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
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  const delay = Number.isFinite(seconds) ? seconds * 1000
    : retryAfter === null ? NaN : Date.parse(retryAfter) - Date.now();
  return new AIError(code, `Model upstream HTTP ${status}`, status === 429 || status >= 500,
    status, Number.isFinite(delay) ? Math.max(0, delay) : undefined);
}
