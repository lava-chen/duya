export type { ContractBindingPlan } from "./resolve-contracts.js";

import type {
  ActorRecord, ActorRewindReply, ActorStatus, BudgetSpec, ClientListActorEntriesReply, EnvironmentBinding,
  CapabilityGrant, GrantPolicy, GrantSpec, HarnessSpec, JournalEvent, JsonValue, MountSpec, PolicyOverrides,
  SecurityProfile, StateEntryRecord, SupervisionPolicy, TrapRecord, TrapStatus, UsageTotals, WireFrame,
} from "@duya-ai/protocol";
import type { UiWidgetPayload } from "./ui-trait.js";

export const ACTOR_PROTOCOL_METADATA_KEY = "protocol";
export const ACTOR_TRAITS_METADATA_KEY = "traits";

export type KernelDeltaPush = Extract<WireFrame, { frame: "push"; kind: "delta" }>;
export type KernelEphemeralPush = Extract<WireFrame, { frame: "push"; kind: "ephemeral" }>;

export interface ActorTreeSnapshot {
  rootId: string;
  nodes: Record<string, { actor: ActorRecord; traps: TrapRecord[]; children: string[] }>;
  budget: BudgetSpec;
  usage: UsageTotals;
  reservedUsage: UsageTotals;
  pendingTraps: TrapRecord[];
}

/** Optional input usage for the latest model request, independent of the UI. */
export interface SessionRequestContext {
  readonly inputTokens: number;
  readonly windowTokens?: number;
  readonly estimated: boolean;
}

/**
 * Accumulated streaming output for one model or process call.
 *
 * Kernel delta and ephemeral pushes are protocol-independent, so every
 * projection — including the host's raw fallback — can maintain this without
 * knowing which agent produced the stream.
 */
export interface EphemeralToolCall {
  id: string;
  name: string;
  argsText: string;
}

export interface EphemeralCallState {
  callId: string;
  actorId: string;
  kind: "model" | "process" | "raw";
  text: string;
  thinking: string;
  toolCalls: Record<string, EphemeralToolCall>;
  stdout: string;
  stderr: string;
  rawChunks: unknown[];
  lastChunkIndex: number;
  displayOrder?: Array<{ kind: "text"; text: string } | { kind: "tool"; id: string }>;
}

export interface SessionProjection {
  actorId: string;
  actor: ActorRecord | null;
  protocol: string | null;
  traits: string[];
  status: ActorStatus;
  pauseRequested?: boolean;
  killRequested?: boolean;
  actorSnapshotJournalSeq?: number;
  cpSeq: number;
  headEntryId: string | null;
  baseEntryId?: string | null;
  hasOlderEntries?: boolean;
  actorLastEntrySeq: number;
  lastJournalSeq: number;
  entries: StateEntryRecord[];
  pendingTraps: TrapRecord[];
  actorTree?: ActorTreeSnapshot;
  actorTreeError?: string;
  requestContext?: SessionRequestContext;
  ephemeralByCallId: Record<string, EphemeralCallState>;
  /**
   * Standard `duya.interaction/v1` UI slots.
   *
   * These are a shared trait rather than an agent protocol, so every
   * projection — including the host's raw fallback — maintains them and no
   * client needs to import an agent to render widgets or statuses.
   */
  widgetsByKey: Record<string, UiWidgetPayload>;
  statusesByKey: Record<string, string>;
}

export type ProjectionAction =
  | { type: "actor_synced"; actor: ActorRecord }
  | { type: "delta"; push: KernelDeltaPush }
  | { type: "ephemeral"; push: KernelEphemeralPush }
  | { type: "entries_synced"; reply: ClientListActorEntriesReply; replace?: boolean }
  | { type: "older_entries_synced"; entries: StateEntryRecord[]; hasOlderEntries: boolean }
  | { type: "journal_event"; event: JournalEvent }
  | { type: "traps_synced"; traps: TrapRecord[] }
  | { type: "actor_tree_synced"; tree: ActorTreeSnapshot }
  | { type: "actor_tree_error"; error: string }
  | { type: "reconnected" };

export interface SnapshotStore<S> {
  getSnapshot(): S;
  subscribe(listener: () => void): () => void;
  /** Agent-declared turn activity; absent when the projection does not define it. */
  activity?(): "running" | "waiting" | "idle";
  /** Agent-declared current turn id, used for optimistic steer validation. */
  currentTurnId?(): string | null;
  /** Whether the host should keep this session observed. */
  keepAlive?(): boolean;
  /** Interaction requests the agent is currently waiting on. */
  pendingInteractions?(): readonly PendingInteractionRequest[];
}

export interface SessionPresentation<S extends SessionProjection> {
  initialize(actorId: string, protocol: string | null, status?: ActorStatus, traits?: string[]): S;
  reduce(state: S, action: ProjectionAction): S;
  keepAlive?(state: S): boolean;
  interactionPayload?(id: string, value: JsonValue, cancelled?: boolean): JsonValue;
  /**
   * Whether the agent is processing a turn. Hosts use this to choose between
   * sending a new turn and steering the active one, so an agent owns the
   * definition of "running" instead of the host guessing from entry kinds.
   */
  activity?(state: S): "running" | "waiting" | "idle";
  /** The agent's current turn id, used for optimistic steer validation. */
  currentTurnId?(state: S): string | null;
  /**
   * Interaction requests the agent is currently waiting on.
   *
   * `interaction.requested` entries are a shared trait, but which of them is
   * still pending is agent semantics, so the projection owns the extraction.
   */
  pendingInteractions?(state: S): readonly PendingInteractionRequest[];
}

export interface PendingInteractionRequest {
  readonly id: string;
  readonly uiKind: string;
  readonly assistantEntryId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly payload: JsonValue;
  readonly background?: true;
}

export interface SessionSummary {
  actorId: string;
  harnessName?: string;
  protocol: string | null;
  traits: string[];
  status: ActorStatus;
  title: string | null;
  workspace: string | null;
  environmentKind?: EnvironmentBinding["environment"]["kind"];
  cpSeq: number;
  parentActorId: string | null;
  forkedFromActorId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CreateSessionInput {
  harnessSpec: HarnessSpec;
  protocol?: string | null;
  traits?: string[];
  mounts?: MountSpec[];
  environment?: EnvironmentBinding | null;
  grants?: GrantSpec[];
  budget?: Partial<BudgetSpec>;
  supervision?: Partial<SupervisionPolicy>;
  metadata?: Record<string, JsonValue>;
  correlationId?: string | null;
  idempotencyKey?: string;
}

export type ProcessJobStatus = "running" | "succeeded" | "failed" | "timed_out" | "cancelled" | "unknown";

export interface ProcessJobSnapshot {
  status: ProcessJobStatus;
  detached: boolean;
  next_seq: number;
  chunks: { seq: number; stream: "stdout" | "stderr"; text: string }[];
  output?: unknown;
  error?: string;
  truncated?: boolean;
}

export interface SessionProcessJobs {
  read(jobId: string, afterSeq?: number): Promise<ProcessJobSnapshot>;
  cancel(jobId: string): Promise<void>;
  detach(jobId: string): Promise<void>;
}

/** Label for session-only model grants; consuming Harnesses exclude them from Worker delegation. */
export function isSessionOnlyModelGrant(grant: Pick<CapabilityGrant, "constraints">): boolean {
  const { extra } = grant.constraints;
  return extra !== null && typeof extra === "object" && !Array.isArray(extra) && extra.mainSessionModel === true;
}

/** Inventory hint only. The Kernel checks constraints and approval again at invocation. */
export function hasSessionCallGrant(grants: readonly CapabilityGrant[], resource: string, now = Date.now()): boolean {
  let found = false;
  for (const grant of grants) {
    if (grant.revoked_at_ms != null || (grant.expires_at_ms != null && grant.expires_at_ms <= now)) continue;
    if (!grant.actions.includes("call") && !grant.actions.includes("*")) continue;
    const pattern = grant.resource_pattern;
    if (pattern.endsWith("*") ? !resource.startsWith(pattern.slice(0, -1)) : pattern !== resource) continue;
    if (grant.policy === "deny") return false;
    found = true;
  }
  return found;
}

export type SessionMcpTarget = Readonly<{ server: string; tool: string }>;
export type ReadMcpCallTargets = (effectKeys: readonly string[]) => Promise<Readonly<Record<string, SessionMcpTarget>>>;

export interface OpenSessionHandle<S extends SessionProjection = SessionProjection> {
  readonly actorId: string;
  readonly protocol: string | null;
  readonly traits: string[];
  readonly store: SnapshotStore<S>;
  readonly environment?: EnvironmentBinding | null;
  readonly processJobs?: SessionProcessJobs;
  /** Read names for legacy MCP calls from this session only. Never returns arguments or results. */
  readonly readMcpCallTargets?: ReadMcpCallTargets;
  send(payload: JsonValue, idempotencyKey?: string): Promise<{ seq: number; actor_woken: boolean }>;
  steer(payload: JsonValue, idempotencyKey?: string): Promise<{ seq: number; actor_woken: boolean }>;
  respondInteraction(
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ): Promise<{ seq: number; actor_woken: boolean }>;
  cancel(reason?: string): Promise<{ status: ActorStatus; cancel_gen: number }>;
  kill(reason?: string): Promise<{ status: ActorStatus; cancel_gen: number }>;
  /** The host may expose grant policy updates for existing grants on this session. */
  readGrantPolicies?(): Promise<{ grants: CapabilityGrant[]; editable: boolean }>;
  setGrantPolicies?(policies: Readonly<Record<string, GrantPolicy>>): Promise<{ updated: boolean }>;
  /** Explicit user selection. Grants only completion on this named, mounted model for the root session. */
  allowSelectedModel?(profileId: string): Promise<void>;
  approveTrap(trapId: string): Promise<{ trap_status: TrapStatus }>;
  denyTrap(trapId: string): Promise<{ trap_status: TrapStatus }>;
  fork(opts?: { atCpSeq?: number | null }): Promise<{
    actor_id: string;
    status: ActorStatus;
    cp_seq: number;
  }>;
  rewind?(opts: {
    toCpSeq: number;
    expectedCheckpointSeq?: number;
    idempotencyKey?: string;
  }): Promise<ActorRewindReply>;
  resync(): Promise<void>;
  syncEntries(): Promise<void>;
  loadOlderEntries?(): Promise<void>;
  syncTraps(): Promise<void>;
  close(): Promise<void>;
}

export type WorkspaceReviewQuery = { base?: string; ignoreWhitespace?: boolean };
export type WorkspaceReviewFile = {
  path: string;
  status: string;
  additions: number | null;
  removals: number | null;
};
export type WorkspaceReviewList = {
  isGitRepo: boolean;
  branch?: string | null;
  branches?: readonly string[];
  files: readonly WorkspaceReviewFile[];
  truncated?: boolean;
};
export type WorkspaceReviewPatch = { patch: string; binary?: boolean; truncated?: boolean };

export interface SessionPort<S extends SessionProjection = SessionProjection> {
  createSession(input: CreateSessionInput): Promise<{ actor_id: string; status: ActorStatus; cp_seq: number }>;
  listSessionSummaries(opts?: { status?: ActorStatus; parentActorId?: string; limit?: number }): Promise<SessionSummary[]>;
  openSession(actorId: string): Promise<OpenSessionHandle<S>>;
  listEntries?(actorId: string, opts?: { afterSeq?: number; limit?: number }): Promise<StateEntryRecord[]>;
  listWorkspaceFiles(actorId: string, path: string, cursor?: string): Promise<{
    entries: { name: string; kind: "file" | "dir" | "other" }[];
    next_cursor: string | null;
  }>;
  readWorkspaceFile(actorId: string, path: string): Promise<string>;
  readWorkspaceArtifact?(actorId: string, entryId: string, signal?: AbortSignal): Promise<Uint8Array>;
  listWorkspaceReview?(actorId: string, query?: WorkspaceReviewQuery): Promise<WorkspaceReviewList>;
  readWorkspaceReview?(actorId: string, path: string, query?: WorkspaceReviewQuery): Promise<WorkspaceReviewPatch>;
}

export interface SessionHubPort<S extends SessionProjection = SessionProjection> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): { activeActorId: string | null; activeProjection: S | null; summaries: readonly SessionSummary[] };
  getActive(): OpenSessionHandle<S> | null;
  getHandle(actorId: string): OpenSessionHandle<S> | null;
  listOpenActorIds(): string[];
  pin(actorId: string): void;
  unpin(actorId: string): void;
  refreshSummaries(): Promise<SessionSummary[]>;
  openOrFocus(actorId: string): Promise<OpenSessionHandle<S>>;
  createAndFocus(input: CreateSessionInput): Promise<string>;
  dispose(): Promise<void>;
}

export interface SessionHostPort {
  withPresentation<S extends SessionProjection>(presentation: SessionPresentation<S>): SessionPort<S>;
  createHub<S extends SessionProjection>(
    presentation: SessionPresentation<S>,
    options?: { includeSession?: (session: SessionSummary) => boolean; maxIdleHandles?: number },
  ): SessionHubPort<S>;
  workspaceBinding(cwd: string, profile?: SecurityProfile): EnvironmentBinding;
  parseSandboxConfig(value: unknown, resolveRoot: (root: string) => string): Partial<PolicyOverrides>;
  hasCapability(name: string): Promise<boolean>;
}

export interface SessionCodec {
  encodeInput(text: string): JsonValue;
  projectEntries(entries: readonly StateEntryRecord[]): JsonValue[];
}

export * from "./mentions.js";
export * from "./ui-trait.js";
