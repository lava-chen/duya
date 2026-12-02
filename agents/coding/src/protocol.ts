/**
 * Coding Agent interaction protocol (`@duya/agent-coding/protocol`).
 *
 * Strictly browser-safe: imports only `@duya/harness/protocol` and `@duya/harness/traits/*`.
 */

import type { CommonSystemNoteEntry } from "@duya/harness/protocol";
import {
  ARTIFACTS_TRAIT_ID,
  type ArtifactEntry,
} from "@duya/harness/traits/artifacts";
import {
  CONVERSATION_TRAIT_ID,
  type ConversationChannelPayload,
  type ConversationControlState,
  type ConversationPendingToolCall,
  type ConversationPendingTrapRef,
  type ConversationStateEntryData,
} from "@duya/harness/traits/conversation";

export const CODING_PROTOCOL_ID = "duya.coding/v1" as const;

export const CODING_TRAITS = [
  CONVERSATION_TRAIT_ID,
  ARTIFACTS_TRAIT_ID,
] as const;

export type CodingPendingToolCall = ConversationPendingToolCall;
export type CodingPendingTrapRef = ConversationPendingTrapRef;

export interface CodingControlState extends ConversationControlState {
  protocol: typeof CODING_PROTOCOL_ID;
  schemaVersion: 1;
}

export type CodingStateEntryData =
  | ConversationStateEntryData
  | ArtifactEntry
  | CommonSystemNoteEntry;

export type CodingChannelPayload = ConversationChannelPayload;
