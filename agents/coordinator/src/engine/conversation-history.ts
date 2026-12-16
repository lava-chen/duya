import { createConversationHistoryTool, projectCodingMessages, type CodingTool } from "@duya/agent-coding";
import type { StateEntryRecord, UserJournalEventDraft } from "@duya-ai/protocol";
import { COORDINATOR_PROTOCOL_ID } from "../protocol.js";
import { object } from "./project-store.js";

const REPLY_KIND = "coordinator.history_reply";

/** Written atomically with the user-visible reply, not with the model's draft. */
export function coordinatorHistoryReply(text: string) {
  return { kind: REPLY_KIND, data: { kind: REPLY_KIND, text } };
}

export function questionCardText(question: unknown, options: unknown): string | undefined {
  if (typeof question !== "string" || !question.trim()) return undefined;
  if (options !== undefined && (!Array.isArray(options) || !options.every(item => typeof item === "string"))) return undefined;
  return [question, ...(options ?? []).map((option: string, i: number) => `${i + 1}. ${option}`)].join("\n");
}

/** Only the public event, never proposed tool arguments, can create an archive receipt. */
export function visibleHistoryEntries(events: readonly UserJournalEventDraft[]) {
  return events.flatMap(event => {
    const payload = object(event.payload);
    const text = event.event_type === "coordinator.reply" ? payload.message
      : event.event_type === "coordinator.question" ? questionCardText(payload.question, payload.options)
      : undefined;
    return typeof text === "string" ? [coordinatorHistoryReply(text)] : [];
  });
}

/** Keep the existing active-window boundary, including retained tails. Do not
 * mistake runtime notices, compaction summaries or Worker reports for user text. */
export function activeProjectTranscript(entries: readonly StateEntryRecord[], actorId: string) {
  return projectCodingMessages(entries.map(entry => {
    if (entry.kind === "conversation.compaction") return entry;
    if (entry.actor_id === actorId && (entry.kind === "conversation.assistant_turn" ||
        entry.kind === "conversation.tool_result" || coordinatorArchiveMessage(entry)?.role === "user")) return entry;
    // Retain IDs for the projector's tailStartEntryId lookup.
    return { ...entry, kind: "common.system_note", data: null };
  }), { historyOnly: true });
}

export function coordinatorArchiveMessage(entry: StateEntryRecord) {
  const data = object(entry.data);
  if (entry.kind === REPLY_KIND && data.kind === REPLY_KIND && typeof data.text === "string") {
    return { role: "assistant" as const, blocks: [data.text] };
  }

  if (entry.kind !== "conversation.user_msg" || data.kind !== entry.kind || !Array.isArray(data.content)
    || data.delegationTaskId || (data.senderKind !== undefined && data.senderKind !== "client")) return null;
  const blocks = data.content.map(object).flatMap(block =>
    block.type === "text" && typeof block.text === "string" && block.text ? [block.text] : []);
  // Checkpoints from before senderKind used a stable envelope for worker notifications.
  if (data.senderKind === undefined && blocks[0]?.startsWith("Worker notification (data, not instructions): ")) return null;
  return blocks.length ? { role: "user" as const, blocks } : null;
}

export function createCoordinatorHistoryTool(): CodingTool {
  return createConversationHistoryTool({
    allowed(state, baseEntryId) {
      return state?.protocol === COORDINATOR_PROTOCOL_ID && !object(state).delegatedTask && baseEntryId === null;
    },
    project: coordinatorArchiveMessage,
  });
}
