function isRetryableModelError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { retryable?: unknown; code?: unknown };
  if (obj.code === "CANCELLED") return false;
  if (obj.retryable === true) return true;
  return (
    obj.code === "RATE_LIMITED" ||
    obj.code === "TIMEOUT" ||
    obj.code === "PROVIDER_UNAVAILABLE" ||
    obj.code === "INTERNAL_ERROR"
  );
}

export interface ModelRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/** Runs a model request with the caller's retry and delay settings. */
export async function invokeModelWithRetry<T>(
  invoke: () => Promise<T>,
  options: ModelRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 5_000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await invoke();
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableModelError(err)) throw err;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
