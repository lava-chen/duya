import type { ModelCompleteRequest } from "@duya/ai/schema";

/**
 * Snapshot of the main request prefix so a compaction call can read the
 * provider prompt cache written by the foreground turn.
 */
export interface SharedCompactionPrefix {
  readonly system?: ModelCompleteRequest["system"];
  readonly tools?: ModelCompleteRequest["tools"];
  readonly messages: ModelCompleteRequest["messages"];
  readonly modelId?: string;
}

const PREFIX_BOUND_MODEL_RE = /claude|anthropic/i;

/**
 * True when a model family binds signed thinking blocks to the exact preceding
 * prompt prefix (system prompt, tools, and earlier messages).
 */
export function hasThinkingPrefixBinding(profile: string, modelId?: string): boolean {
  return PREFIX_BOUND_MODEL_RE.test(profile) || (modelId !== undefined && PREFIX_BOUND_MODEL_RE.test(modelId));
}

/**
 * Drops thinking blocks from assistant messages so a rewritten prefix (such as
 * media omission retry or isolated replay) does not fail signature verification.
 */
export function stripUnverifiedThinking(
  messages: ModelCompleteRequest["messages"],
): ModelCompleteRequest["messages"] {
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== "assistant") return message;
    if (!message.content.some((block) => block.type === "thinking")) return message;
    changed = true;
    return {
      ...message,
      content: message.content.filter((block) => block.type !== "thinking"),
    };
  });
  return changed ? result : messages;
}

/**
 * Appends a single checkpoint control message after the main request's exact
 * system prompt, tools, and projected history so the provider can reuse cache.
 */
export function buildSharedPrefixCompactionRequest(
  prefix: SharedCompactionPrefix,
  controlPrompt: string,
  maxTokens: number,
): ModelCompleteRequest {
  return {
    ...(prefix.system !== undefined ? { system: prefix.system } : {}),
    ...(prefix.tools !== undefined ? { tools: prefix.tools } : {}),
    messages: [
      ...prefix.messages,
      {
        role: "user",
        content: [{ type: "text", text: controlPrompt }],
      },
    ],
    maxTokens,
  };
}
