import { createHash } from "node:crypto";
import type { ContentBlock, ModelCompleteRequest, ModelMessage } from "@duya/ai/schema";

const DEFAULT_MAX_SUMMARY_CHARS = 2400;
const MAX_TOOL_INPUT_PREVIEW_CHARS = 300;
const TRUNCATION_SUFFIX = "\n…[truncated]";

function truncateToMax(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return `${text.slice(0, maxChars - 1)}…`;
  }
  return `${text.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function formatBoundedToolInput(input: Record<string, unknown>, maxChars: number): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(input);
  } catch {
    return "[unserializable input]";
  }
  const limit = Math.min(MAX_TOOL_INPUT_PREVIEW_CHARS, Math.max(0, maxChars));
  if (serialized.length <= limit) return serialized;
  if (limit <= 1) return serialized.slice(0, limit);
  return `${serialized.slice(0, limit - 1)}…`;
}

/**
 * Produces a concise, bounded excerpt of unfinished text and tool-call intent
 * from a preempted assistant response. Skips thinking blocks (including raw
 * signatures), opaque provider payloads, and media payloads so notices never
 * carry unusable or oversized data.
 */
export function summarizeDiscardedResponse(
  blocks: readonly ContentBlock[],
  maxChars = DEFAULT_MAX_SUMMARY_CHARS,
): string | undefined {
  if (maxChars <= 0 || blocks.length === 0) return undefined;

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
    } else if (block.type === "tool_use") {
      const preview = formatBoundedToolInput(block.input, maxChars);
      parts.push(`[pending tool call: ${block.name}(${preview})]`);
    }
    // Intentionally ignore thinking, signature, redactedData, opaque, image, blob_ref, and tool_result.
  }

  if (parts.length === 0) return undefined;
  return truncateToMax(parts.join("\n"), maxChars);
}

export interface PreemptionNoticeInput {
  readonly delivered: boolean;
  readonly discardedSummary?: string;
  readonly wakeReasons?: readonly string[];
}

/**
 * Builds a structured notice describing a preempted model response.
 * Distinguishes undelivered vs partially-delivered output and states
 * explicitly that unexecuted tool calls did not run.
 */
export function buildPreemptionNotice(input: PreemptionNoticeInput): string {
  const lines: string[] = [
    input.delivered
      ? "The previous assistant response was interrupted after partial delivery."
      : "The previous assistant response was interrupted and discarded before delivery.",
    "Any unexecuted tool calls from that response did not run.",
  ];

  const reasons = (input.wakeReasons ?? [])
    .map((reason) => reason.trim())
    .filter((reason) => reason.length > 0);
  if (reasons.length > 0) {
    lines.push(`Interrupt reason(s): ${reasons.join(", ")}.`);
  }

  const summary = input.discardedSummary?.trim();
  if (summary && summary.length > 0) {
    // Neutralize any literal closing tag inside the excerpt to preserve envelope structure.
    const safeSummary = summary.replace(/<\/discarded_response>/gi, "<\\/discarded_response>");
    lines.push(`<discarded_response>\n${safeSummary}\n</discarded_response>`);
  }

  return lines.join("\n");
}

function computeContentSignature(content: readonly ContentBlock[]): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(content);
  } catch {
    // Fallback preserves block types and text without throwing on opaque payloads.
    serialized = content
      .map((block) => (block.type === "text" ? `text:${block.text}` : block.type))
      .join("\u0000");
  }
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

function hasTrailingReminder(message: ModelMessage, content: string): boolean {
  const last = message.content[message.content.length - 1];
  return last !== undefined && last.type === "text" && last.text === content;
}

function findLastUserIndex(messages: ModelCompleteRequest["messages"]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

/**
 * Returns a pure hook that pins a request-only reminder onto the user message
 * that opened the turn. Matches by object reference first and falls back to
 * exact content signature if compaction cloned messages, ensuring mid-turn
 * steered user messages never pull the reminder forward and break prompt cache.
 *
 * Never mutates the input array or any message object.
 */
export function createPinnedTurnReminderHook(
  content: string,
): (messages: ModelCompleteRequest["messages"]) => ModelCompleteRequest["messages"] {
  let pinnedRef: ModelMessage | undefined;
  let pinnedSignature: string | undefined;

  return (messages: ModelCompleteRequest["messages"]): ModelCompleteRequest["messages"] => {
    if (content.length === 0 || messages.length === 0) {
      return messages;
    }

    let targetIndex = -1;

    if (pinnedRef !== undefined) {
      targetIndex = messages.findIndex((msg) => msg === pinnedRef && msg.role === "user");
    }

    if (targetIndex < 0 && pinnedSignature !== undefined) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (msg?.role === "user" && computeContentSignature(msg.content) === pinnedSignature) {
          targetIndex = i;
          // Refresh reference to the cloned message for subsequent fast matches.
          pinnedRef = msg;
          break;
        }
      }
    }

    if (targetIndex < 0) {
      targetIndex = findLastUserIndex(messages);
      if (targetIndex < 0) {
        return messages;
      }
      const target = messages[targetIndex];
      pinnedRef = target;
      pinnedSignature = computeContentSignature(target.content);
    }

    const target = messages[targetIndex];
    if (hasTrailingReminder(target, content)) {
      return messages;
    }

    const updated: ModelMessage = {
      ...target,
      content: [...target.content, { type: "text", text: content }],
    };

    return messages.map((msg, index) => (index === targetIndex ? updated : msg));
  };
}
