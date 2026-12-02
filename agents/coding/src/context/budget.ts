import type { ContentBlock, ModelMessage, TokenUsage } from "@duya/ai/schema";
import type { StateEntryRecord } from "@duya/protocol";

/**
 * Conservative chars-per-token ratio. Code and JSON tokenize denser than prose,
 * so we under-count characters per token to trigger slightly early, never late.
 */
export const CHARS_PER_TOKEN = 3.5;

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_WORKING_TOKENS = 100_000;
export const DEFAULT_WORKING_BUDGET_RATIO = 0.65;

export interface WorkingBudgetConfig {
  contextWindow?: number;
  maxWorkingTokens?: number;
  workingBudgetRatio?: number;
}

/**
 * Attention quality degrades well before the advertised window is full, so all
 * thresholds are relative to an effective working budget rather than the raw limit.
 */
export function resolveWorkingBudget(config: WorkingBudgetConfig = {}): number {
  const window = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const ratio = config.workingBudgetRatio ?? DEFAULT_WORKING_BUDGET_RATIO;
  const cap = config.maxWorkingTokens ?? DEFAULT_MAX_WORKING_TOKENS;
  return Math.max(1, Math.floor(Math.min(window * ratio, cap)));
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTextTokens(block.text);
    case "tool_result":
      return estimateTextTokens(block.content) + 8;
    case "tool_use":
      return estimateTextTokens(block.name) + estimateTextTokens(safeJson(block.input)) + 8;
    case "image":
      // Providers bill images at roughly a fixed tile cost; 1.5k is a safe upper bound.
      return 1_500;
    default:
      return estimateTextTokens(safeJson(block));
  }
}

export function estimateMessagesTokens(messages: ReadonlyArray<ModelMessage>): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    for (const block of message.content) total += estimateBlockTokens(block);
  }
  return total;
}

/** Total prompt-side tokens a provider reported for one call, cache reads included. */
export function promptTokensFromUsage(usage: TokenUsage | undefined): number | null {
  if (!usage || typeof usage.inputTokens !== "number") return null;
  const total =
    usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return total > 0 ? total : null;
}

export interface UsageBaseline {
  /** Index (in the active window) of the assistant turn whose usage is the baseline. */
  readonly entryIndex: number;
  /** Prompt tokens + that turn's output tokens: everything up to and including the turn. */
  readonly tokens: number;
}

/**
 * Finds the most recent assistant usage that still describes the current view.
 * Usage recorded before the last view rewrite (mask/snapshot) is stale: it
 * would keep reporting the pre-compaction size and re-trigger compaction forever.
 */
export function findUsageBaseline(
  entries: ReadonlyArray<StateEntryRecord>,
  lastViewRewriteEntryId: string | null | undefined,
): UsageBaseline | null {
  const rewriteIdx = lastViewRewriteEntryId
    ? entries.findIndex((e) => e.entry_id === lastViewRewriteEntryId)
    : -1;
  for (let i = entries.length - 1; i > rewriteIdx; i--) {
    const data = entries[i]?.data as
      | { kind?: string; usage?: TokenUsage }
      | null
      | undefined;
    if (data?.kind !== "conversation.assistant_turn") continue;
    const prompt = promptTokensFromUsage(data.usage);
    if (prompt === null) return null;
    return { entryIndex: i, tokens: prompt + (data.usage?.outputTokens ?? 0) };
  }
  return null;
}
