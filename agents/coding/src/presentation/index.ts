import type { CodingPlanInput } from "../wire/plan.js";
export { readPlanReview, type CodingPlanInput } from "../wire/plan.js";
import type { ContentBlock } from "@duya/ai/schema";
import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import { parseMentionBindings, type MentionBinding } from "@duya/plugin/session";
import type { SessionCodec } from "@duya/plugin/session";
import { isConversationEntryData, validateCommandArgument } from "../protocol.js";
import { isCodingTurnState } from "../turn-state.js";

export * from "./projection.js";
export * from "./commands.js";
export { blockedMcpServers, CODING_SET_MCP_ACCESS } from "../permissions/types.js";
export { validateCommandArgument };
export type { AgentCommandDescriptor, PendingInteraction } from "../protocol.js";

export function encodeCodingInput(text: string, options?: {
  mentions?: readonly MentionBinding[];
  plan?: CodingPlanInput;
  steer?: boolean; expectedTurnId?: string; attachments?: readonly Extract<ContentBlock, { type: "blob_ref" }>[];
}): JsonValue {
  const content = [...(text.length ? [{ type: "text" as const, text }] : []), ...(options?.attachments ?? [])];
  const mentions = parseMentionBindings(options?.mentions,text);
  const references = mentions.length ? {mentions: mentions as unknown as JsonValue} : {};
  return options?.steer
    ? { kind: "steer", content, ...references, ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}) }
    : { kind: "user_msg", content, ...references, ...(options?.plan ? { plan: options.plan } : {}) };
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

/** Match the submitted channel message to its durable turn and terminal record. */
export function readSubmittedTurn(entries: readonly StateEntryRecord[], channelSeq: number) {
  const user = entries.find(entry => {
    const data = entry.data;
    return entry.kind === "conversation.user_msg" && isConversationEntryData(data) &&
      data.kind === "conversation.user_msg" && data.channelSeq === channelSeq;
  });
  const userData = user?.data;
  if (!user || !isConversationEntryData(userData) || userData.kind !== "conversation.user_msg" || !userData.turnId) return undefined;
  const turnId = userData.turnId;
  const terminal = entries.find(entry => entry.kind === "coding.turn_state" && isCodingTurnState(entry.data) &&
    entry.data.turnId === turnId && ["completed", "cancelled", "failed"].includes(entry.data.status));
  if (!terminal || !isCodingTurnState(terminal.data)) return undefined;
  const assistant = entries.map(readTurnCompletion).reverse().find(completion =>
    completion?.kind === "assistant" && completion.data.turnId === turnId);
  const note = entries.slice(entries.indexOf(user) + 1).map(readTurnCompletion).find(completion => completion?.kind === "note");
  return { turnId, status: terminal.data.status, assistant, note };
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
export { projectSubagentTasks, type SubagentTaskView } from "./subagents.js";
export { displayViewImageResult, VIEW_IMAGE_TOOL, viewImageReceipt, type ViewImageReceipt } from "../wire/view-image.js";
