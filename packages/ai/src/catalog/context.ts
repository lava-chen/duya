import type { ContentBlock, ModelCompleteRequest, ModelMessage } from "../core/schema.js";

/** Public limits advertised on a model completion capability, never credentials. */
export interface ModelContextLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
  /**
   * Provider prompt-cache retention in milliseconds. Agents time opportunistic
   * compaction against it: below this age the cached prefix is still valid and
   * must not be compacted away. Undefined means "unknown, use the 5-minute
   * default".
   */
  cacheTtlMs?: number;
}

export const MODEL_CONTEXT_SCHEMA_KEY = "x-duya-model-context";

/**
 * Provider-level prompt-cache retention, used when a model spec carries no
 * explicit `promptCacheTtlMs`. Only providers whose retention is documented
 * and materially longer than the 5-minute default belong here; anything else
 * falls back to the caller's default.
 *
 * - DeepSeek persists context caches on disk and documents retention of
 *   "usually within a few hours to a few days"; independent black-box probes
 *   confirmed reuse after 6 hours. 6 hours is the conservative, probed floor.
 */
export const PROVIDER_PROMPT_CACHE_TTL_MS: Readonly<Record<string, number>> = {
  deepseek: 6 * 60 * 60 * 1000,
};

/**
 * Resolve the prompt-cache TTL for a provider: an explicit per-model value
 * wins, then the provider default, then undefined (caller default applies).
 */
export function resolvePromptCacheTtlMs(providerId: string | undefined, modelTtlMs?: number): number | undefined {
  if (typeof modelTtlMs === "number" && Number.isSafeInteger(modelTtlMs) && modelTtlMs > 0) return modelTtlMs;
  if (typeof providerId !== "string") return undefined;
  return PROVIDER_PROMPT_CACHE_TTL_MS[providerId.trim().toLowerCase()];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readModelContextLimits(schema: unknown): ModelContextLimits {
  const metadata = record(record(schema)?.[MODEL_CONTEXT_SCHEMA_KEY]);
  const limits: ModelContextLimits = {};
  for (const key of ["contextWindow", "maxOutputTokens", "cacheTtlMs"] as const) {
    const value = metadata?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      limits[key] = value;
    }
  }
  return limits;
}

/** Token estimate until an endpoint reports actual usage; not a provider tokenizer. */
export function estimateTextTokens(text: string): number {
  const ascii = text.replace(/[^\x00-\x7f]/g, "").length;
  // Code-heavy English and non-ASCII text need different weights.
  return Math.ceil(ascii / 3.5) + (text.length - ascii);
}

function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTextTokens(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

export function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
    case "thinking":
      return estimateTextTokens(block.text);
    case "tool_result":
      return estimateTextTokens(block.content) + 8;
    case "tool_use":
      return estimateTextTokens(block.name) + estimateJsonTokens(block.input) + 8;
    case "image":
      return 1_500;
    case "blob_ref":
      return block.mimeType.startsWith("image/") ? 1_500
        : block.uri.startsWith("duya-attachment:") && block.bytes !== undefined ? block.bytes + 24
        : estimateTextTokens(block.uri) + 8;
    case "opaque":
      return estimateJsonTokens(block.payload);
  }
}

export function estimateMessagesTokens(messages: ReadonlyArray<ModelMessage>): number {
  return messages.reduce((total, message) =>
    total + 4 + message.content.reduce((sum, block) => sum + estimateBlockTokens(block), 0), 0);
}

export function estimateRequestTokens(request: ModelCompleteRequest): number {
  const system = request.system;
  const systemTokens = typeof system === "string" ? estimateTextTokens(system)
    : (system ?? []).reduce((sum, part) => sum + estimateTextTokens(part.text) + 4, 0);
  const toolTokens = (request.tools ?? []).reduce((sum, tool) =>
    sum + estimateTextTokens(tool.name) + estimateTextTokens(tool.description) +
      estimateJsonTokens(tool.inputSchema) + 8, 0);
  return systemTokens + toolTokens + estimateMessagesTokens(request.messages);
}
