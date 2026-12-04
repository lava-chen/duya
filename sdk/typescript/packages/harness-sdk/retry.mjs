const TRANSIENT_CODES = new Set(["RATE_LIMITED", "TIMEOUT", "UNAVAILABLE", "INTERNAL", "PROVIDER_UNAVAILABLE", "OVERLOADED"]);
const NON_REPLAYABLE_CODES = new Set(["EFFECT_UNKNOWN", "EFFECT_CONFLICT", "CHECKPOINT_CONFLICT", "STALE_EPOCH", "LEASE_EXPIRED"]);

export function classifyError(error) {
  if (error?.code === "CANCELLED" || error?.name === "AbortError") return "cancelled";
  if (NON_REPLAYABLE_CODES.has(error?.code)) return "fatal";
  return error?.retryable === true || TRANSIENT_CODES.has(error?.code) ? "retryable" : "fatal";
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function retryProtocolOperation(operation, replay, options = {}) {
  if (replay !== "read" && !replay?.idempotencyKey?.trim()) {
    throw new TypeError("Retry requires a read or an operation with a stable idempotency key");
  }
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive integer");
  }
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 5_000);
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || classifyError(error) !== "retryable") throw error;
      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exponential * 0.25)));
      const delay = Math.min(maxDelayMs, exponential + jitter);
      if (delay > 0) await sleepWithAbort(delay, options.signal);
    }
  }
}
