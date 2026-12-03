import type { ModelCompleteRequest, ModelToolDef } from "@duya/ai/schema";
import type { HarnessConnection, InvokeResult } from "@duya/harness-sdk";
import type {
  AlarmRecord,
  AlarmTrigger,
  BudgetSpec,
  ChannelMessage,
  EffectIntentRecord,
  GrantSpec,
  JsonValue,
  MountMode,
  ResourceDescriptor,
  StateEntryRecord,
  SupervisionPolicy,
  SyscallSpawnRequest,
  UserJournalEventDraft,
  VisibleMount,
  VisibleWorkspace,
  WaitTrapsBarrier,
} from "@duya/protocol";
import type { AgentCommandDescriptor } from "../commands.js";
import type { CommonControlState, CommonPendingTrapRef } from "../protocol.js";

// ---------------------------------------------------------------------------
// Virtual Filesystem & Resource Discovery (Kernel-confined capability clients)
// ---------------------------------------------------------------------------

export interface VirtualFsReadOptions {
  offset?: number | null;
  maxBytes?: number | null;
  encoding?: "utf8" | "base64";
}

export interface VirtualFsReadResult {
  data: string;
  encoding: string;
  bytesRead: number;
  totalSize: number;
  eof: boolean;
  etag: string | null;
}

export interface VirtualFsWriteOptions {
  encoding?: "utf8" | "base64";
  precondition?:
    | { mode: "any" }
    | { mode: "if_match"; etag: string }
    | { mode: "if_absent" };
  createParents?: boolean;
}

export interface VirtualFsWriteResult {
  etag: string;
  bytesWritten: number;
}

export interface VirtualFsDirEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number | null;
}

export interface VirtualFsStatResult {
  exists: boolean;
  kind: "file" | "dir" | "symlink" | "other" | null;
  size: number | null;
  mtimeMs: number | null;
  etag: string | null;
}

export interface VirtualFsClient {
  read(path: string, options?: VirtualFsReadOptions): Promise<VirtualFsReadResult>;
  readText(path: string, maxBytes?: number): Promise<string | null>;
  write(
    path: string,
    data: string,
    options?: VirtualFsWriteOptions,
  ): Promise<VirtualFsWriteResult>;
  readdir(path: string): Promise<VirtualFsDirEntry[]>;
  stat(path: string, computeEtag?: boolean): Promise<VirtualFsStatResult>;
}

export interface ResourceDiscoveryClient {
  list(prefix?: string): Promise<ResourceDescriptor[]>;
}

// ---------------------------------------------------------------------------
// Durable Causal DAG, Ephemeral Bus, Multi-Trap Barrier & Capability Attenuation
// ---------------------------------------------------------------------------

export interface DraftEntryInput {
  entryId?: string;
  /**
   * Optional explicit causal parent entry id. When omitted, chains linearly off
   * the previous entry in the batch (or current `headEntryId`).
   */
  parentId?: string | null;
  kind: string;
  data: unknown;
}

export interface ReadEntriesQuery {
  /** Starting leaf entry id to walk backwards via `parent_id` (defaults to `headEntryId`). */
  fromEntryId?: string | null;
  /** Stop walking once this entry id is reached (inclusive). */
  stopAtEntryId?: string | null;
  /** Maximum number of entries to return (from the tail of the matched chain). */
  limit?: number;
}

export interface EphemeralEvent {
  /** Event topic such as `model.delta`, `tool.stdout`, or `agent.progress`. */
  topic: string;
  /** Correlates ephemeral stream chunks with a committed entry's `sourceCallId`. */
  correlationId?: string;
  /** Hint allowing observers/UI to coalesce adjacent frames under backpressure. */
  coalesce?: boolean;
  payload: JsonValue;
}

export type TrapBarrierMode = "all" | "any";

export type ParkOutcome =
  | { status: "parked" }
  | { status: "inbox_non_empty"; unreadCount: number; messages: ChannelMessage[] }
  | { status: "cas_conflict" }
  | { status: "traps_already_settled" };

export interface ParkOptions<TControl extends CommonControlState = CommonControlState> {
  reason?: string;
  patch?: CommitPatch<TControl>;
  wakeAtMs?: number | null;
  waitTraps?: WaitTrapsBarrier | null;
}

export interface AlarmClient {
  schedule(key: string, trigger: AlarmTrigger, payload?: JsonValue): Promise<AlarmRecord>;
  cancel(key: string): Promise<boolean>;
  list(): Promise<AlarmRecord[]>;
}

export interface TrapBarrierOptions<TControl extends CommonControlState = CommonControlState> {
  mode: TrapBarrierMode;
  patch?: CommitPatch<TControl>;
  reason?: string;
}

export interface AttenuatedMountSpec {
  fromParentPath: string;
  asChildPath: string;
  mode: MountMode;
}

export interface AttenuatedSpawnSpec {
  harnessTemplate: string;
  mounts: ReadonlyArray<AttenuatedMountSpec>;
  grants: ReadonlyArray<GrantSpec>;
  budget?: BudgetSpec | null;
  supervision: SupervisionPolicy;
  metadata?: JsonValue;
  initialMessage?: JsonValue | null;
  idempotencyKey: string;
}

export interface CommitPatch<TControl extends CommonControlState = CommonControlState> {
  /** Optional optimistic guard on the current headEntryId before committing. */
  expectedHeadId?: string | null;
  controlState?: TControl;
  appendEntries?: DraftEntryInput[];
  /** Explicit headEntryId override (e.g. for Pi-style branch switch / rollback). */
  headEntryId?: string | null;
  /** Optional Kernel GC hint (kept optional so compaction policy lives in Agent TControl). */
  baseEntryId?: string | null;
  /** Per-message selective ack sequences (Kernel marks only `seq IN ackedSeqs` as acked). */
  ackedSeqs?: number[];
  events?: UserJournalEventDraft[];
  terminal?: boolean;
}

export interface CommitTurnResult {
  cpSeq: number;
  journalSeq: number;
  headEntryId: string | null;
  baseEntryId: string | null;
  entryIds: string[];
}

export interface RuntimeHandle<TControl extends CommonControlState = CommonControlState> {
  readonly actorId: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly kernel: HarnessConnection;
  readonly abortSignal: AbortSignal;
  readonly fs: VirtualFsClient;
  readonly resources: ResourceDiscoveryClient;
  readonly alarms: AlarmClient;
  readonly state: TControl;
  readonly checkpointSeq: number;
  /** Full in-memory snapshot (prefer `readEntries()` for O(window) lazy DAG reads). */
  readonly entries: ReadonlyArray<StateEntryRecord>;
  readonly headEntryId: string | null;
  readonly baseEntryId: string | null;
  readonly mounts: ReadonlyArray<VisibleMount>;
  readonly workspace?: VisibleWorkspace | null;
  readonly extensions: ReadonlyArray<HarnessExtension<TControl>>;

  /** Lazily walks the causal DAG from `fromEntryId ?? headEntryId` back to `stopAtEntryId`. */
  readEntries(query?: ReadEntriesQuery): Promise<ReadonlyArray<StateEntryRecord>>;

  /**
   * Selectively drains unacked messages from the local pending inbox + Kernel steer queue
   * matching `predicate` (non-matching messages stay buffered and unacked).
   */
  drainInbox(predicate?: (msg: ChannelMessage) => boolean): Promise<ChannelMessage[]>;

  /** Backwards-compatible alias for `drainInbox((m) => m.priority === "steer")`. */
  drainSteers(): Promise<ChannelMessage[]>;

  /** Atomically commits controlState + causal DAG state_entries using cp_seq CAS. */
  commit(patch: CommitPatch<TControl>): Promise<CommitTurnResult>;

  /** Backwards-compatible alias for `commit(patch)`. */
  commitTurn(patch: CommitPatch<TControl>): Promise<CommitTurnResult>;

  /** Best-effort ephemeral broadcast to observers/UI (never writes to SQLite or Effect Ledger). */
  emit(event: EphemeralEvent): Promise<void>;

  /** Cooperatively parks with structured `ParkOutcome` (never loses raced inbox messages). */
  parkWithOutcome(options?: ParkOptions<TControl>): Promise<ParkOutcome>;

  /** Parks awaiting a barrier of one or more pending traps (`all` or `any`). */
  parkForTraps(
    traps: ReadonlyArray<CommonPendingTrapRef>,
    options: TrapBarrierOptions<TControl>,
  ): Promise<ParkOutcome>;

  /** Revokes superseded/zombie traps (e.g. after preemption or cancellation). */
  cancelTraps(trapIds: ReadonlyArray<string>): Promise<void>;

  /** Backwards-compatible boolean wrapper around `parkWithOutcome({ reason: "awaiting_trap", patch })`. */
  parkForTrap(patch: CommitPatch<TControl>): Promise<boolean>;

  /** Backwards-compatible boolean wrapper around `parkWithOutcome({ reason, patch })`. */
  park(reason: string, patch?: CommitPatch<TControl>): Promise<boolean>;

  /** Spawns a child actor with explicit Plan 9 mount & capability attenuation. */
  spawnAttenuated(spec: AttenuatedSpawnSpec): Promise<{ actorId: string }>;

  /** Raw Kernel syscall spawn. */
  spawn(input: SyscallSpawnRequest): Promise<{ actor_id: string }>;

  /** Sends a channel message to another actor via Kernel syscall. */
  send(input: {
    target_actor_id: string;
    payload: JsonValue;
    idempotency_key: string;
  }): Promise<{ seq: number }>;
}

export interface SetupContext<TControl extends CommonControlState = CommonControlState> {
  readonly actorId: string;
  readonly config: Record<string, unknown>;
  readonly fs: VirtualFsClient;
  readonly resources: ResourceDiscoveryClient;
  readonly mounts: ReadonlyArray<VisibleMount>;
  readonly workspace?: VisibleWorkspace | null;
  readonly initialState: TControl | null;
}

export interface ExecutionStrategy<TControl extends CommonControlState = CommonControlState> {
  initialState(): TControl;
  /** Invoked at startup when Kernel reports unresolved side-effect intents (`EFFECT_UNKNOWN`). */
  onUnresolvedEffects?(
    effects: EffectIntentRecord[],
    rt: RuntimeHandle<TControl>,
  ): Promise<void>;
  /** Invoked at startup after bootstrap/recovery when an in-flight turn should resume. */
  onResume?(rt: RuntimeHandle<TControl>): Promise<void>;
  /** Invoked on each channel message (`user_msg` / `steer` / `trap_resolved` / `child_exited` / custom). */
  onMessage(msg: ChannelMessage, rt: RuntimeHandle<TControl>): Promise<void>;
}

export type ActorLifecycle<TControl extends CommonControlState = CommonControlState> =
  ExecutionStrategy<TControl>;

export type AgentCommand<TControl extends CommonControlState = CommonControlState> = AgentCommandDescriptor & (
  | { clientAction: string; execute?: never }
  | { clientAction?: never; execute(argument: string, rt: RuntimeHandle<TControl>): Promise<string | void> }
);

export interface AgentDefinition<TControl extends CommonControlState = CommonControlState> {
  protocol: string;
  traits?: string[];
  strategy: ExecutionStrategy<TControl>;
  extensions?: HarnessExtension<TControl>[];
  commands?: AgentCommand<TControl>[];
  idleParkMs?: number;
}

// ---------------------------------------------------------------------------
// Tool & Extension Contracts
// ---------------------------------------------------------------------------

export interface ToolUiContext {
  setWidget(
    key: string,
    content: string[] | JsonValue | null,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): Promise<void>;
  setStatus(key: string, text: string | null): Promise<void>;
  notify(message: string, level?: "info" | "warning" | "error"): Promise<void>;
}

export interface ToolInvokeContext {
  readonly kernel: HarnessConnection;
  readonly idempotencyKey: string;
  readonly actorId?: string;
  readonly toolCallId?: string;
  readonly fs?: VirtualFsClient;
  readonly resources?: ResourceDiscoveryClient;
  readonly abortSignal?: AbortSignal;
  readonly mounts?: ReadonlyArray<VisibleMount>;
  readonly workspace?: VisibleWorkspace | null;
  readonly spawnAttenuated?: (spec: AttenuatedSpawnSpec) => Promise<{ actorId: string }>;
  readonly ui?: ToolUiContext;
  readonly onStart?: (callId: string) => void;
  readonly onDelta?: (data: JsonValue, chunkIndex: number) => void;
  readonly emit?: (event: EphemeralEvent) => Promise<void>;
}

export type ToolExecOutcome =
  | {
      kind: "done";
      callId?: string;
      ok: boolean;
      output: unknown;
      error?: string;
    }
  | {
      kind: "trap_pending";
      callId: string;
      trapId: string;
      idempotencyKey: string;
      resource: string;
      action: string;
      args: Record<string, unknown>;
    }
  | {
      kind: "suspend";
      reason: string;
      uiKind: string;
      id?: string;
      payload: JsonValue;
    };

export interface ToolExecResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly callId?: string;
  ok: boolean;
  output: unknown;
  error?: string;
  offloadedPath?: string;
}

export interface ToolDefinition {
  readonly definition: ModelToolDef;
  /** Marks tools that have no side effects and can safely execute in parallel batches. */
  readonly readOnly?: boolean;
  /** Whether resuming an approved trap for this tool should request streaming deltas. */
  readonly streamOnTrapResume?: boolean;
  execute(
    input: Record<string, unknown>,
    ctx: ToolInvokeContext,
  ): Promise<ToolExecOutcome>;
  /** Normalizes a resumed trap invocation reply without leaking resource checks into strategies. */
  normalizeTrapResult?(reply: InvokeResult): {
    ok: boolean;
    output: unknown;
    error?: string;
  };
}

export interface ContextSlotInput<TControl extends CommonControlState = CommonControlState> {
  readonly state: TControl;
  readonly entries: ReadonlyArray<StateEntryRecord>;
  readonly mounts: ReadonlyArray<VisibleMount>;
}

export interface ContextSlotPatch {
  pinnedPrefix?: string[];
  dynamicTail?: string[];
}

export interface HarnessExtension<TControl extends CommonControlState = CommonControlState> {
  name: string;
  /** Deterministic sort weight (defaults to 100) to preserve KV-cache tool/prefix stability. */
  order?: number;
  commands?: AgentCommand<TControl>[];
  tools?: ToolDefinition[];
  contextSlots?(ctx: ContextSlotInput<TControl>): Promise<ContextSlotPatch>;
  hooks?: {
    beforeModelCall?(
      req: ModelCompleteRequest,
      rt: RuntimeHandle<TControl>,
    ): Promise<ModelCompleteRequest>;
    afterToolResult?(
      res: ToolExecResult,
      rt: RuntimeHandle<TControl>,
    ): Promise<ToolExecResult>;
    beforeCommit?(
      entries: DraftEntryInput[],
      rt: RuntimeHandle<TControl>,
    ): Promise<DraftEntryInput[]>;
  };
  dispose?(): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Small Type Guards & Helpers
// ---------------------------------------------------------------------------

export function isCancelledError(
  err: unknown,
): err is Error & { code: "CANCELLED"; callId?: string } {
  return (
    Boolean(err) &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "CANCELLED"
  );
}

export function asJsonRecord(value: unknown): Record<string, JsonValue> {
  return (value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {}) as Record<string, JsonValue>;
}
