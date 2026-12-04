import type { ContentBlock } from "@duya/ai/schema";
import type { JsonValue, StateEntryRecord } from "@duya/protocol";
import type { SessionCodec } from "@duya/plugin/session";
import { isConversationEntryData, validateCommandArgument } from "../protocol.js";

export * from "./projection.js";
export * from "./commands.js";
export { validateCommandArgument };
export type { AgentCommandDescriptor, PendingInteraction } from "../protocol.js";

export function encodeCodingInput(text: string, options?: {
  steer?: boolean; expectedTurnId?: string; attachments?: readonly Extract<ContentBlock, { type: "blob_ref" }>[];
}): JsonValue {
  const content = [...(text.length ? [{ type: "text" as const, text }] : []), ...(options?.attachments ?? [])];
  return options?.steer
    ? { kind: "steer", content, ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}) }
    : { kind: "user_msg", content };
}

export function readTurnCompletion(entry: StateEntryRecord) {
  const data = entry.data;
  if (!isConversationEntryData(data) || entry.kind !== data.kind) return undefined;
  if (data.kind === "conversation.assistant_turn" && data.stopReason !== "tool_use") {
    return { kind: "assistant" as const, data };
  }
  if (data.kind === "common.system_note" && (data.reason === "cancelled" || data.reason === "error")) {
    const detail = data.detail;
    const message = detail && typeof detail === "object" && "message" in detail && typeof detail.message === "string"
      ? detail.message : undefined;
    return { kind: "note" as const, reason: data.reason, message };
  }
  return undefined;
}

export const codingCodec: SessionCodec = {
  encodeInput: encodeCodingInput,
  projectEntries(entries) {
    return entries.flatMap(entry => {
      const data = entry.data;
      if (!isConversationEntryData(data) || entry.kind !== data.kind ||
          (data.kind !== "conversation.user_msg" && data.kind !== "conversation.assistant_turn") ||
          !Array.isArray(data.content)) return [];
      const role = data.kind === "conversation.user_msg" ? "user" : "assistant";
      const text = data.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
      return text ? [{ seq: entry.entry_seq, role, text }] : [];
    });
  },
};
