import type { ContentBlock, ModelCompleteRequest, ModelMessage } from "../schema.js";

/** Public limits advertised on a model completion capability, never credentials. */
export interface ModelContextLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
}

export const MODEL_CONTEXT_SCHEMA_KEY = "x-duya-model-context";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readModelContextLimits(schema: unknown): ModelContextLimits {
  const metadata = record(record(schema)?.[MODEL_CONTEXT_SCHEMA_KEY]);
  const limits: ModelContextLimits = {};
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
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
