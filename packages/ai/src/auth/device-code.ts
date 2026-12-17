import { AIError } from "../core/errors.js";

export type DeviceCodePollResult<T> =
  | { status: "pending" }
  | { status: "slow_down"; intervalSeconds?: number }
  | { status: "failed"; message: string }
  | { status: "complete"; value: T };

export interface DeviceCodePollOptions<T> {
  intervalSeconds?: number;
  expiresInSeconds?: number;
  waitBeforeFirstPoll?: boolean;
  signal?: AbortSignal;
  poll: () => Promise<DeviceCodePollResult<T>>;
}

const DEFAULT_INTERVAL_SECONDS = 5;
const MIN_INTERVAL_MS = 1000;
const SLOW_DOWN_INCREMENT_MS = 5000;

export function trustedHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AIError("aborted", "Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AIError("aborted", "Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollDeviceCodeFlow<T>(options: DeviceCodePollOptions<T>): Promise<T> {
  const deadline =
    typeof options.expiresInSeconds === "number" && Number.isFinite(options.expiresInSeconds)
      ? Date.now() + options.expiresInSeconds * 1000
      : Number.POSITIVE_INFINITY;

  let intervalMs = Math.max(
    MIN_INTERVAL_MS,
    Math.floor((options.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000),
  );

  if (options.waitBeforeFirstPoll) {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await abortableSleep(Math.min(intervalMs, remaining), options.signal);
    }
  }

  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    const res = await options.poll();
    if (res.status === "complete") return res.value;
    if (res.status === "failed") {
      throw new AIError("auth_invalid", res.message);
    }
    if (res.status === "slow_down") {
      intervalMs =
        typeof res.intervalSeconds === "number" &&
        Number.isFinite(res.intervalSeconds) &&
        res.intervalSeconds > 0
          ? Math.max(MIN_INTERVAL_MS, Math.floor(res.intervalSeconds * 1000))
          : Math.max(MIN_INTERVAL_MS, intervalMs + SLOW_DOWN_INCREMENT_MS);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await abortableSleep(Math.min(intervalMs, remaining), options.signal);
  }

  throw new AIError("auth_expired", "OAuth device authorization timed out");
}
