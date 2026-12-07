import { measurePromptCache } from "@duya/ai/usage";
import type { StateEntryRecord } from "@duya-ai/protocol";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function latestRequestContext(entries: readonly StateEntryRecord[]) {
  let data: Record<string, unknown> | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.kind !== "conversation.assistant_turn") continue;
    const payload = record(entry.data);
    if (payload?.kind === entry.kind) { data = payload; break; }
  }
  if (!data) return null;
  const estimate = record(data?.codingContext);
  const usage = record(data?.usage);
  const cache = measurePromptCache(usage);
  const reportedInput = cache.totalInputTokens || undefined;
  const reportedOutput = reportedInput === undefined && !count(usage?.outputTokens) ? undefined : count(usage?.outputTokens);
  const categories = (["messages", "mcpTools", "tools", "system"] as const)
    .flatMap(key => {
      const tokens = count(estimate?.[key]);
      return tokens ? [{ key, tokens }] : [];
    });
  const estimatedInput = categories.length ? categories.reduce((total, item) => total + item.tokens, 0) : undefined;
  const input = reportedInput ?? estimatedInput;
  const window = count(estimate?.window) || undefined;
  const inputLimit = count(estimate?.inputLimit);
  return {
    input,
    reportedInput,
    reportedOutput,
    estimatedInput,
    cache,
    categories,
    window,
    inputLimit,
    outputLimit: count(estimate?.outputLimit),
    safetyTokens: count(estimate?.safetyTokens),
    percent: input !== undefined && window ? Math.round(100 * input / window) : undefined,
  };
}
