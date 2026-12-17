/**
 * Standard Conversation Trait.
 *
 * Strictly browser-safe: imports only `../protocol.js` and `@duya/ai/schema`.
 * Defines `duya.conversation/v1` entry payloads, control state, and journal events
 * shared by ReAct agents and protocol-agnostic UI/client projections.
 */

import type { MentionBinding } from "@duya/plugin/session";
import type { ContentBlock, ModelStopReason, TokenUsage } from "@duya/ai/schema";
export type { AttachmentOrigin, ContentBlock } from "@duya/ai/schema";
import type {
  CommonControlState,
  CommonEntryEnvelope,
  CommonPendingTrapRef,
  CommonSystemNoteEntry,
  CommonTrapResolvedPayload,
} from "../protocol.js";

export const CONVERSATION_TRAIT_ID = "duya.conversation/v1" as const;

export const CONVERSATION_EVENTS = {
  ASSISTANT_TURN_COMMITTED: "conversation.assistant_turn_committed",
  TURN_CANCELLED: "conversation.turn_cancelled",
  TURN_FAILED: "conversation.turn_failed",
} as const;

export interface ConversationPendingToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface ConversationPendingTrapRef extends CommonPendingTrapRef {
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
}

export interface ConversationControlState extends CommonControlState {
  modelProfile: string;
  turnCount: number;
  activeTurnId: string | null;
  activeAssistantEntryId: string | null;
  pendingToolCalls: ConversationPendingToolCall[];
  pendingTrap: ConversationPendingTrapRef | null;
}

export interface ConversationUserMsgEntry extends CommonEntryEnvelope {
  kind: "conversation.user_msg";
  channelSeq: number;
  content: ContentBlock[];
  mentions?: MentionBinding[];
  turnId?: string;
  /** Durable link from this child turn to its supervised task. */
  delegationTaskId?: string;
  isSteer?: boolean;
  expectedTurnId?: string;
  /** Same-actor idle checkpoint before this plain user message. Omitted if unsuitable for editing. */
  editForkCheckpoint?: number;
}

/** Advisory estimates from the exact request sent by Coding, separate from provider usage. */
export type CodingRequestContext = {
  messages: number;
  system: number;
  tools: number;
  mcpTools: number;
  /** Estimated tool-definition costs in the exact model request, including MCP meta tools. */
  mcpToolDetails?: Array<{ name: string; server?: string; tool?: string; tokens: number }>;
  inputTokens?: number;
  guardedInput?: number;
  breakdown?: {
    systemPrompt: number;
    projectRules: number;
    skills: number;
    memory: number;
    conversation: number;
    runtimeContext: number;
    attachments: number;
  };
  window?: number;
  inputLimit?: number;
  outputLimit?: number;
  safetyTokens?: number;
};

export interface ConversationAssistantTurnEntry extends CommonEntryEnvelope {
  kind: "conversation.assistant_turn";
  sourceCallId: string;
  modelProfile: string;
  turnId?: string;
  content: ContentBlock[];
  stopReason: ModelStopReason | "cancelled";
  usage?: TokenUsage;
  codingContext?: CodingRequestContext;
  modelRequestId?: string;
  /** Same-actor idle checkpoint committed with this completed assistant reply. */
  forkCheckpoint?: number;
}

export interface ConversationToolResultEntry extends CommonEntryEnvelope {
  kind: "conversation.tool_result";
  sourceCallId?: string;
  mcpTarget?: { server: string; tool: string };
  toolCallId: string;
  toolName: string;
  ok: boolean;
  output: unknown;
  error?: string;
  offloadedPath?: string;
}

export interface ConversationCompactionEntry extends CommonEntryEnvelope {
  kind: "conversation.compaction";
  summary: string;
  compactedUpToEntryId: string;
}

export type ConversationStateEntryData =
  | ConversationUserMsgEntry
  | ConversationAssistantTurnEntry
  | ConversationToolResultEntry
  | ConversationCompactionEntry
  | CommonSystemNoteEntry;

export type ConversationChannelPayload =
  | { kind: "user_msg"; content: ContentBlock[]; mentions?: MentionBinding[] }
  | { kind: "steer"; content: ContentBlock[]; mentions?: MentionBinding[]; expectedTurnId?: string }
  | CommonTrapResolvedPayload;

const CONVERSATION_ENTRY_KINDS = new Set<string>([
  "conversation.user_msg",
  "conversation.assistant_turn",
  "conversation.tool_result",
  "conversation.compaction",
  "common.system_note",
]);

export function isConversationEntryData(
  data: unknown,
): data is ConversationStateEntryData {
  if (!data || typeof data !== "object") return false;
  const kind = (data as Record<string, unknown>).kind;
  return typeof kind === "string" && CONVERSATION_ENTRY_KINDS.has(kind);
}
