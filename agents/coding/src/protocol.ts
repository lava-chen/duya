/**
 * Coding Agent interaction protocol (`@duya/agent-coding/protocol`).
 *
 * Strictly browser-safe: imports only `@duya/harness/protocol`.
 */

import {
  ARTIFACTS_TRAIT_ID,
  CONVERSATION_TRAIT_ID,
  INTERACTION_TRAIT_ID,
  type ArtifactEntry,
  type CommonSystemNoteEntry,
  type ConversationChannelPayload,
  type ConversationCompactionEntry,
  type ConversationControlState,
  type ConversationPendingToolCall,
  type ConversationPendingTrapRef,
  type ConversationStateEntryData,
  type InteractionRequestedEntry,
  type InteractionResponsePayload,
  type PendingInteraction,
} from "@duya/harness/protocol";

export const CODING_PROTOCOL_ID = "duya.coding/v1" as const;

export const CODING_TRAITS = [
  CONVERSATION_TRAIT_ID,
  ARTIFACTS_TRAIT_ID,
  INTERACTION_TRAIT_ID,
] as const;

export interface CodingEditInput {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface CodingEditOutput {
  etag: string;
  bytes_written: number;
}

export interface CodingBashInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface CodingBashOutput {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  sandboxed: boolean;
  duration_ms: number;
}

export type CodingPendingToolCall = ConversationPendingToolCall;
export type CodingPendingTrapRef = ConversationPendingTrapRef;

export interface CodingControlState extends ConversationControlState {
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | null;
  protocol: typeof CODING_PROTOCOL_ID;
  schemaVersion: 1;
  /** Committed model calls in this turn, carried over across traps and restarts. */
  activeTurnSteps?: number;
  /** Multi-trap barrier state owned exclusively by Coding Agent (never in CommonControlState). */
  pendingTraps?: CodingPendingTrapRef[];
  trapBarrierMode?: "all" | "any";
  /** Opaque interaction awaiting client response (`awaiting_input`), owned by generic suspension primitive. */
  pendingInteraction?: PendingInteraction | null;
  /** Coding Agent's own compaction anchor pointer (owned in TControl, never forced on RuntimeHandle). */
  compactionAnchorId?: string | null;
  /**
   * L1 observation-mask watermark: large tool results strictly before this entry
   * are rendered as placeholders. Projection stays a pure function of
   * (entries, watermark), so crash recovery reproduces the same cached prefix.
   */
  observationMaskBeforeEntryId?: string | null;
  /** Monotonic epoch counter, incremented by every L2 snapshot. */
  compactionEpoch?: number;
  /** Wall-clock time of the last committed model call; drives cache-expiry opportunistic compaction. */
  lastModelCallAtMs?: number | null;
  /**
   * Head entry at the last view rewrite (L1 mask or L2 snapshot). Usage reported by
   * assistant turns at or before this entry describes a stale view and is ignored.
   */
  lastViewRewriteEntryId?: string | null;
}

/**
 * Coding Agent's structured snapshot entry. Extends the shared compaction entry
 * with optional fields so generic conversation clients keep rendering `summary`.
 */
export interface CodingCompactionEntry extends ConversationCompactionEntry {
  format?: "structured/v1" | "degraded/v1";
  epoch?: number;
  /** First entry kept verbatim after this snapshot; `null` when everything was folded. */
  tailStartEntryId?: string | null;
  /** Recent user messages carried verbatim, because summaries paraphrase hard constraints. */
  pinnedUserMessages?: string[];
  degraded?: boolean;
}

export type CodingStateEntryData =
  | Exclude<ConversationStateEntryData, ConversationCompactionEntry>
  | CodingCompactionEntry
  | ArtifactEntry
  | InteractionRequestedEntry
  | CommonSystemNoteEntry;

export type CodingChannelPayload = ConversationChannelPayload | InteractionResponsePayload;

export const CODING_QUESTION_UI_KIND = "coding.question" as const;

export interface CodingQuestionOption {
  label: string;
  description?: string;
}

export interface CodingQuestionItem {
  id: string;
  question: string;
  options?: CodingQuestionOption[];
  multiSelect?: boolean;
}

export interface CodingQuestionPayload {
  questions: CodingQuestionItem[];
}
