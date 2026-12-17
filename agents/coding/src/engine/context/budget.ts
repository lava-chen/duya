import { readModelContextLimits, type ModelContextLimits } from "@duya/ai/catalog";
import { measurePromptCache } from "@duya/ai/usage";
import type { TokenUsage } from "@duya/ai/schema";
import type { ResourceDescriptor, StateEntryRecord } from "@duya-ai/protocol";

export { estimateBlockTokens, estimateMessagesTokens, estimateTextTokens } from "@duya/ai/catalog";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_WORKING_BUDGET_RATIO = 1;

export interface WorkingBudgetConfig extends ModelContextLimits {
  /** Optional Agent-side cap on the prompt budget, not a default model limit. */
  maxWorkingTokens?: number;
  workingBudgetRatio?: number;
  /** Desired output allotment; clamped to the model and context window. */
  outputReserveTokens?: number;
}

function positiveTokens(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function resolveContextBudget(config: WorkingBudgetConfig = {}) {
  const knownWindow = positiveTokens(config.contextWindow);
  const window = knownWindow ?? DEFAULT_CONTEXT_WINDOW;
  const safetyTokens = Math.min(16_384, Math.floor(window * 0.05));
  const defaultOutput = Math.max(1, Math.min(32_768, Math.floor(window / 5)));
  const outputReserve = Math.min(
    positiveTokens(config.outputReserveTokens) ?? defaultOutput,
    positiveTokens(config.maxOutputTokens) ?? Number.POSITIVE_INFINITY,
    Math.max(1, window - safetyTokens - 1),
  );
  const inputLimit = Math.max(1, window - safetyTokens - outputReserve);
  const configuredRatio = config.workingBudgetRatio;
  const ratio = configuredRatio !== undefined && Number.isFinite(configuredRatio) && configuredRatio > 0
    ? Math.min(configuredRatio, 1) : DEFAULT_WORKING_BUDGET_RATIO;
  const budget = Math.max(1, Math.floor(Math.min(
    window * ratio,
    inputLimit,
    positiveTokens(config.maxWorkingTokens) ?? Number.POSITIVE_INFINITY,
  )));
  return { window, knownWindow, safetyTokens, outputReserve, inputLimit, budget };
}

export function resolveWorkingBudget(config: WorkingBudgetConfig = {}): number {
  return resolveContextBudget(config).budget;
}

/** Look up the current profile through the actor's granted capabilities, not Host state. */
export async function resolveProfileBudget<T extends WorkingBudgetConfig>(
  resources: { list(prefix?: string): Promise<ResourceDescriptor[]> },
  modelProfile: string,
  overrides?: T,
  preFetchedResources?: readonly ResourceDescriptor[],
): Promise<T & ModelContextLimits> {
  const resource = modelProfile.startsWith("/models/") ? modelProfile : `/models/${modelProfile}`;
  let limits: ModelContextLimits = {};
  try {
    const descriptors = preFetchedResources ?? (await resources.list(resource));
    const match = descriptors.find((entry) => entry.resource === resource && entry.action === "complete");
    limits = readModelContextLimits(match?.args_schema);
  } catch {
    // Older or restricted providers may not expose discovery metadata.
  }
  return { ...limits, ...overrides } as T & ModelContextLimits;
}

/** Total prompt-side tokens a provider reported for one call, cache reads included. */
export function promptTokensFromUsage(usage: TokenUsage | undefined): number | null {
  const total = measurePromptCache(usage).totalInputTokens;
  return total ? total : null;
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
  modelProfile?: string,
): UsageBaseline | null {
  const rewriteIdx = lastViewRewriteEntryId
    ? entries.findIndex((e) => e.entry_id === lastViewRewriteEntryId)
    : -1;
  for (let i = entries.length - 1; i > rewriteIdx; i--) {
    const data = entries[i]?.data as
      | { kind?: string; usage?: TokenUsage; modelProfile?: string }
      | null
      | undefined;
    if (data?.kind !== "conversation.assistant_turn") continue;
    if (modelProfile !== undefined && data.modelProfile !== modelProfile) return null;
    const prompt = promptTokensFromUsage(data.usage);
    if (prompt === null) return null;
    return { entryIndex: i, tokens: prompt + (data.usage?.outputTokens ?? 0) };
  }
  return null;
}


/** Learn the tokenizer bias for this model from recent real requests, even across a view rewrite. */
export function estimatePromptDensity(entries: readonly StateEntryRecord[], modelProfile?: string): number {
  if (modelProfile === undefined) return 1;
  let density = 1;
  let samples = 0;
  for (let i = entries.length - 1; i >= 0 && samples < 4; i--) {
    const data = entries[i]?.data as { kind?: string; modelProfile?: string; usage?: TokenUsage;
      codingContext?: { messages: number; system: number; tools: number; mcpTools: number } } | null;
    if (data?.kind !== "conversation.assistant_turn") continue;
    if (data.modelProfile !== modelProfile) break;
    const actual = promptTokensFromUsage(data.usage);
    const ctx = data.codingContext;
    const estimate = ctx ? ctx.messages + ctx.system + ctx.tools + ctx.mcpTools : 0;
    if (actual && Number.isFinite(estimate) && estimate >= 512) {
      density = Math.max(density, actual / estimate);
      samples++;
    }
  }
  return density;
}
