import { isCancelledError } from "../extensions/types.js";

export type ErrorClassification = "cancelled" | "retryable" | "fatal";

const TRANSIENT_ERROR_CODES = new Set<string>([
  "RATE_LIMITED",
  "TIMEOUT",
  "UNAVAILABLE",
  "INTERNAL",
  "PROVIDER_UNAVAILABLE",
  "OVERLOADED",
]);

/**
 * Classifies Kernel / model / tool errors into cancellation, transient retryable,
 * or non-retryable fatal failures.
 */
export function classifyError(err: unknown): ErrorClassification {
  if (isCancelledError(err)) return "cancelled";
  if (err && typeof err === "object") {
    const rec = err as { retryable?: unknown; code?: unknown };
    if (rec.retryable === true) return "retryable";
    if (typeof rec.code === "string" && TRANSIENT_ERROR_CODES.has(rec.code)) {
      return "retryable";
    }
  }
  return "fatal";
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  classify?: (err: unknown) => ErrorClassification;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes `fn` with exponential backoff + jitter for transient errors.
 * Immediately rethrows `cancelled` and `fatal` errors without retrying.
 */
export async function withExponentialBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 5_000);
  const classify = options.classify ?? classifyError;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const kind = classify(err);
      if (kind !== "retryable" || attempt >= maxAttempts) {
        throw err;
      }
      const exp = baseDelayMs * 2 ** (attempt - 1);
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
      const delayMs = Math.min(maxDelayMs, exp + jitter);
      await sleepWithAbort(delayMs, options.signal);
    }
  }
  throw lastError;
}
