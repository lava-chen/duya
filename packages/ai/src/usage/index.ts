import type { TokenUsage } from "../core/schema.js";

type PromptCounters = Partial<Record<"inputTokens" | "cacheReadTokens" | "cacheWriteTokens", unknown>>;

export interface PromptCacheUsage {
  totalInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Fraction of all input tokens served from cache, from 0 to 1. */
  hitRate?: number;
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Interpret normalized usage (the three input counters are disjoint).
 * A missing read counter means unknown, not a measured miss. Cache writes
 * count towards input, but don't count as hits.
 */
export function measurePromptCache(usage?: PromptCounters | null): PromptCacheUsage {
  const input = count(usage?.inputTokens);
  const read = count(usage?.cacheReadTokens);
  const write = count(usage?.cacheWriteTokens);
  const output: PromptCacheUsage = {
    ...(read !== undefined ? { cacheReadTokens: read } : {}),
    ...(write !== undefined ? { cacheWriteTokens: write } : {}),
  };
  if (input === undefined || (usage?.cacheReadTokens != null && read === undefined)
    || (usage?.cacheWriteTokens != null && write === undefined)) return output;
  const total = input + (read ?? 0) + (write ?? 0);
  if (!Number.isSafeInteger(total)) return output;
  output.totalInputTokens = total;
  if (total > 0 && read !== undefined) output.hitRate = read / total;
  return output;
}

/**
 * Token-weighted hit rate covering only requests whose cache counters are known.
 * Keep the coverage next to the aggregate when some requests omit counters.
 */
export function summarizePromptCache(requests: Iterable<Partial<TokenUsage> | null | undefined>) {
  let totalInputTokens = 0;
  let cacheReadTokens = 0;
  let measuredRequests = 0;
  let requestsSeen = 0;
  for (const usage of requests) {
    requestsSeen++;
    const result = measurePromptCache(usage);
    if (result.hitRate === undefined) continue;
    measuredRequests++;
    totalInputTokens += result.totalInputTokens!;
    cacheReadTokens += result.cacheReadTokens!;
  }
  const hitRate = totalInputTokens > 0 && Number.isSafeInteger(totalInputTokens) && Number.isSafeInteger(cacheReadTokens)
    ? cacheReadTokens / totalInputTokens : undefined;
  return { totalInputTokens, cacheReadTokens, measuredRequests, requestsSeen, hitRate };
}
