import { createConversationHistoryTool, type CodingTool } from "@duya/agent-coding";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { COORDINATOR_PROTOCOL_ID } from "../protocol.js";
import { object } from "./project-store.js";

const REPLY_KIND = "coordinator.history_reply";

/** Written atomically with the user-visible reply, not with the model's draft. */
export function coordinatorHistoryReply(text: string) {
  return { kind: REPLY_KIND, data: { kind: REPLY_KIND, text } };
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
