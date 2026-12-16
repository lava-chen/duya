/** Coding Agent's private persisted records, messages and presentation events. */
import type { JsonValue } from "@duya-ai/protocol";
import {
  CODING_PERMISSION_STATE_ENTRY,
  type CodingPermissionState,
} from "./permissions/types.js";
export * from "./permissions/types.js";
import { ARTIFACTS_TRAIT_ID, type ArtifactEntry } from "./wire/artifacts.js";
import {
  CONVERSATION_TRAIT_ID,
  type ConversationChannelPayload,
  type ConversationCompactionEntry,
  type ConversationControlState,
  type ConversationPendingToolCall,
  type ConversationPendingTrapRef,
  type ConversationStateEntryData,
} from "./wire/conversation.js";
import {
  INTERACTION_TRAIT_ID,
  type BackgroundInteractionResolvedEntry,
  type InteractionRequestedEntry,
  type InteractionResponsePayload,
  type PendingInteraction,
} from "./wire/interaction.js";

export interface CommonPendingTrapRef {
  trapId: string;
  idempotencyKey: string;
  resource: string;
  action: string;
  args: Record<string, unknown>;
}

export interface CommonControlState {
  /** Self-describing protocol identifier matching ActorRecord.metadata.protocol (e.g. "duya.coding/v1"). */
  protocol: string;
  /** Standard composable trait identifiers matching ActorRecord.metadata.traits (e.g. ["duya.conversation/v1"]). */
  traits?: string[];
  schemaVersion: number;
  phase: "idle" | "running" | "awaiting_trap" | "awaiting_input";
  pendingTrap: CommonPendingTrapRef | null;
}

export interface CommonEntryEnvelope {
  kind: string;
  /** Correlates persisted entries with Kernel Push(Delta).call_id for flicker-free projection deduplication. */
  sourceCallId?: string;
}

export type CommonSystemNoteReason =
  | "cancelled"
  | "unknown_effect"
  | "trap_denied"
  | "error"
  | "config_changed"
  | "stale_steer";

export interface CommonSystemNoteEntry extends CommonEntryEnvelope {
  kind: "common.system_note";
  sourceCallId?: string;
  reason: CommonSystemNoteReason;
  detail: unknown;
}

export interface CommonTrapResolvedPayload {
  kind: "trap_resolved";
  trap_id: string;
  decision: "approve" | "deny";
}

export const ACTOR_PROTOCOL_METADATA_KEY = "protocol" as const;
export const ACTOR_TRAITS_METADATA_KEY = "traits" as const;

export function extractSourceCallId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const sc = (data as Record<string, unknown>).sourceCallId;
  return typeof sc === "string" && sc.length > 0 ? sc : undefined;
}

export * from "./wire/artifacts.js";
export * from "./wire/conversation.js";
export * from "./wire/interaction.js";
export * from "./wire/mcp-install.js";
export { isCodingModelContextEntryKind } from "./wire/model-context.js";

export * from "./wire/commands.js";
export { CODING_MCP_INSTALL_KIND, parseMcpInstallProposal } from "./wire/mcp-install.js";

export const CODING_PROTOCOL_ID = "duya.coding/v1" as const;

export const CODING_TRAITS = [
  CONVERSATION_TRAIT_ID,
  ARTIFACTS_TRAIT_ID,
  INTERACTION_TRAIT_ID,
] as const;

export interface CodingEditInput {
  path: string;
  version: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  edits?: Array<{oldText:string;newText:string}>;
}

export interface CodingEditOutput {
  etag?: string;
  bytes_written?: number;
  changed?: boolean;
  replacements?: number;
}

export interface CodingBashInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  waitMs?: number;
  background?: boolean;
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

/** Coding turn lifecycle, independent of the Kernel actor lifecycle. */
export type TurnStatus =
  | "idle" | "streaming" | "executing_tools" | "waiting_for_actors"
  | "waiting_for_interaction" | "waiting_for_approval"
  | "completed" | "cancelled" | "failed";

export interface CodingTurnStateEntry extends CommonEntryEnvelope {
  kind: "coding.turn_state";
  turnId: string | null;
  status: TurnStatus;
}

/** Persisted by the first inbox version; retained for existing session checkpoints. */
export interface CodingSubagentReceipt {
  status: "completed" | "failed" | "stopped";
  summary?: string;
}
export interface CodingSubagentInbox {
  taskActorId?: string;
  children?: Record<string, string>;
  results?: Record<string, CodingSubagentReceipt>;
  wait?: { actorId: string; turnId: string; toolCallId: string };
}

export interface CodingCompactionStage {
  version: 1;
  epoch: number;
  modelProfile: string;
  sourceHeadId: string;
  startEntryId: string;
  endEntryId: string;
  tailStartEntryId: string;
  sourceDigest: string;
  estimatedSavedTokens: number;
  attempt?: number;
  triggerTokens?: number;
  generatedTokens?: number;
  state: "running" | "ready" | "discarded";
  entryId?: string;
}

export interface McpDisclosureWindow {
  anchor: string | null;
  inline: Array<{ name: string; resource: string; binding: string; signature: string }>;
}

export interface CodingControlState extends ConversationControlState {
  /** Model presentation only. Execution always resolves current grants and tools. */
  mcpDisclosureWindow?: McpDisclosureWindow;
  modelContextVersion?: string | null;
  pendingModelRequest?: string | null;
  subagentInbox?: CodingSubagentInbox;
  /** Identity and lifecycle mode of the currently delegated child task. */
  delegatedTask?: {
    parentActorId: string; taskId: string; mode: "one_shot" | "reusable";
    /** Explicit grant-checked profile pinned by the Kernel-stamped spawn envelope. */
    modelProfile?: string;
    /** Failed closed at spawn: future jobs must not fall back to the default profile. */
    modelProfileRejected?: true;
  } | null;
  /** Direct children managed by each turn, retained until cancellation or completion. */
  managedChildren?: Record<string, string[]>;
  childAgents?: Record<string, { role: string; mode: "one_shot" | "reusable"; taskId: string; name?: string; taskBrief?: string; reportedTaskId?: string; triageAssignment?: true }>;
  /** An unhandled child failure that reached the supervisor while idle. */
  pendingSubagentTriage?: boolean;
  /** Durable turn identity remains available after the turn terminates. */
  turnId?: string | null;
  turnStatus?: TurnStatus;
  /** Fingerprint of the capability snapshot used for the last model request. */
  capabilityFingerprint?: string;
  /** Shell preview budget for the current turn, checkpointed beside tool results. */
  shellPreview?: { turnId: string; chars: number };
  /** Opt-in process continuation associated with one pending tool in this turn. */
  shellWait?: { turnId: string; jobId: string; toolCallId: string };
  /** Most recent change notice, retained across actor leases. */
  capabilityNotice?: string;
  /** Startup guidance remains pinned across leases of the same provider binding. */
  startupMemory?: { resource: string; summary?: string; prompt?: string };
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | null;
  protocol: string;
  /** Namespaced, opaque state for a composed Harness, checkpointed with the turn. */
  extensionState?: Record<string, JsonValue>;
  schemaVersion: 1;
  /** Committed model calls in this turn, carried over across traps and restarts. */
  activeTurnSteps?: number;
  /** At most one length recovery per turn; checkpointed before another model request. */
  outputRecovery?: { turnId: string; pending: boolean } | null;
  /** Model-call ceiling for a durable internal continuation, bound to its turn ID. */
  internalTurn?: { id: string; maxModelSteps: number; kind?: "subagent_triage" };
  /** Multi-trap barrier state owned exclusively by Coding Agent (never in CommonControlState). */
  pendingTraps?: CodingPendingTrapRef[];
  trapBarrierMode?: "all" | "any";
  /** Opaque interaction awaiting client response (`awaiting_input`), owned by generic suspension primitive. */
  pendingInteraction?: PendingInteraction | null;
  /** Coding Harness-owned permission mode and remembered rules. */
  permissions?: CodingPermissionState;
  /** Single toolCallId pre-approved once by the user for immediate execution after resume. */
  approvedOnceToolCallId?: string | null;
  /** A background question is independent of the active turn and its blocking interactions. */
  backgroundInteraction?: PendingInteraction | null;
  deferredQuestionAnswer?: { id: string; channelSeq: number; text: string };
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
  /** Provisional summary metadata only; never read by the prompt projection. */
  stagedCompaction?: CodingCompactionStage;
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
  /** Absolute path claims passed the source-history check. */
  groundedPaths?: true;
  /** Validated references into this Actor's folded, model-visible conversation. */
  recallHints?: { entryId: string; topic: string; keywords: string[] }[];
  delivery?: "staged_ready" | "staged_join" | "synchronous";
  blockingMs?: number;
  format?: "structured/v1" | "degraded/v1";
  epoch?: number;
  /** First entry kept verbatim after this snapshot; `null` when everything was folded. */
  tailStartEntryId?: string | null;
  /** Recent user messages carried verbatim, because summaries paraphrase hard constraints. */
  pinnedUserMessages?: string[];
  degraded?: boolean;
}

export interface CodingInboxItem extends CommonEntryEnvelope {
  kind: "coding.inbox.item";
  id: string;
  source: "bash" | "subagent";
  status: "running" | "succeeded" | "failed" | "cancelled" | "unknown" | "timed_out";
  label: string;
  detail?: string;
  command?: string;
  jobId?: string;
  detached?: boolean;
  durationMs?: number;
  atMs: number;
}

export const CODING_RUNTIME_CONTEXT_ENTRY = "coding.runtime_context" as const;

/** Immutable model input. Not a user message or a visible timeline event. */
export interface CodingRuntimeContextEntry extends CommonEntryEnvelope {
  kind: typeof CODING_RUNTIME_CONTEXT_ENTRY;
  notices: string[];
  capabilityFingerprint?: string;
}

export interface CodingPermissionStateEntry extends CommonEntryEnvelope {
  kind: typeof CODING_PERMISSION_STATE_ENTRY;
  state: CodingPermissionState;
}

export type CodingStateEntryData =
  | Exclude<ConversationStateEntryData, ConversationCompactionEntry>
  | CodingCompactionEntry
  | ArtifactEntry
  | InteractionRequestedEntry
  | BackgroundInteractionResolvedEntry
  | CodingTurnStateEntry
  | CommonSystemNoteEntry
  | CodingInboxItem
  | CodingRuntimeContextEntry
  | CodingPermissionStateEntry;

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
