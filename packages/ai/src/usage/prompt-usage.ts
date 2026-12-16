import type { TokenUsage } from "../core/schema.js";

export function tokenCounter(value: unknown): number | undefined {
  const parsed = typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Providers that report a total input count include reads and writes in that total.
 * Only split it when all supplied components are valid and fit within the total.
 */
export function splitInclusivePromptUsage(total: unknown, read?: unknown, write?: unknown):
  Pick<TokenUsage, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens"> {
  const input = tokenCounter(total);
  if (input === undefined) return { inputTokens: 0 };
  const cached = tokenCounter(read);
  const written = tokenCounter(write);
  const cacheTotal = (cached ?? 0) + (written ?? 0);
  if ((read != null && cached === undefined) || (write != null && written === undefined) || cacheTotal > input) {
    return { inputTokens: input };
  }
  return {
    inputTokens: input - cacheTotal,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    ...(written !== undefined ? { cacheWriteTokens: written } : {}),
  };
}
