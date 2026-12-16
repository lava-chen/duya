import type { CodeModeHost } from "./code-mode/types.js";
import type { ModelCompleteRequest, ModelToolDef } from "@duya/ai/schema";
import type { ToolCapability } from "../tools/capability.js";
import type { HarnessConnection, InvokeResult, ResourceDiscoveryClient, VirtualFsClient } from "@duya-ai/harness-sdk";
import type {
  AlarmRecord,
  AlarmTrigger,
  BudgetSpec,
  CapabilityGrant,
  ChannelMessage,
  EffectIntentRecord,
  GrantSpec,
  JsonValue,
  MountMode,
  StateEntryRecord,
  SupervisionPolicy,
  SyscallSpawnRequest,
  SyscallSpawnReply,
  UserJournalEventDraft,
  VisibleMount,
  VisibleWorkspace,
  WaitTrapsBarrier,
} from "@duya-ai/protocol";
import type { AgentCommandDescriptor } from "../../wire/commands.js";
import type { CommonControlState, CommonPendingTrapRef } from "../../protocol.js";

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
  waitForChild?: { actorId: string; correlationId: string };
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
  slot?: string;
  mounts: ReadonlyArray<AttenuatedMountSpec>;
  grants: ReadonlyArray<GrantSpec>;
  budget?: BudgetSpec | null;
  budgetRatioBps?: number;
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
  terminalResult?: JsonValue;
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
  drainInbox(
    predicate?: (msg: ChannelMessage) => boolean,
    options?: { includeReady?: boolean; maxReady?: number },
  ): Promise<ChannelMessage[]>;

  /** Backwards-compatible alias for `drainInbox((m) => m.priority === "steer")`. */
  drainSteers(): Promise<ChannelMessage[]>;

  /** Atomically commits controlState + causal DAG state_entries using cp_seq CAS. */
  commit(patch: CommitPatch<TControl>): Promise<CommitTurnResult>;

  /** Backwards-compatible alias for `commit(patch)`. */
  commitTurn(patch: CommitPatch<TControl>): Promise<CommitTurnResult>;

  /** End the actor normally after its final checkpoint has been committed. */
  exitNormally(reason: "completed" | "cancelled"): Promise<void>;

  /** Best-effort ephemeral broadcast to observers/UI (never writes to SQLite or Effect Ledger). */
  emit(event: EphemeralEvent): Promise<void>;

  /** Cooperatively parks with structured `ParkOutcome` (never loses raced inbox messages). */
  parkWithOutcome(options?: ParkOptions<TControl>): Promise<ParkOutcome>;

  /** Parks awaiting a barrier of one or more pending traps (`all` or `any`). */
  parkForTraps(
    traps: ReadonlyArray<CommonPendingTrapRef>,
    options: TrapBarrierOptions<TControl>,
  ): Promise<ParkOutcome>;

  /** Atomically persist a checkpoint and wait for supervised child actors. */
  parkForActors(options: {
    childActorIds: readonly string[];
    mode: "all" | "any";
    correlationId: string;
    messageCorrelations?: Readonly<Record<string, string>>;
    patch?: CommitPatch<TControl>;
  }): Promise<import("@duya-ai/protocol").SyscallWaitActorsReply>;

  /** Revokes superseded/zombie traps (e.g. after preemption or cancellation). */
  cancelTraps(trapIds: ReadonlyArray<string>): Promise<void>;

  /** Backwards-compatible boolean wrapper around `parkWithOutcome({ reason: "awaiting_trap", patch })`. */
  parkForTrap(patch: CommitPatch<TControl>): Promise<boolean>;

  /** Backwards-compatible boolean wrapper around `parkWithOutcome({ reason, patch })`. */
  park(reason: string, patch?: CommitPatch<TControl>): Promise<boolean>;

  /** Spawns a child actor with explicit Plan 9 mount & capability attenuation. */
  spawnAttenuated(spec: AttenuatedSpawnSpec): Promise<{ actorId: string }>;

  /** Raw Kernel syscall spawn. */
  spawn(input: SyscallSpawnRequest): Promise<SyscallSpawnReply>;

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
  readonly startupGrants?: readonly CapabilityGrant[];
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
  /** Finish optional, process-local work before the idle checkpoint releases the lease. */
  onBeforeIdlePark?(rt: RuntimeHandle<TControl>): Promise<void>;
  hasIdleWork?(rt: RuntimeHandle<TControl>): boolean;
  runIdleWork?(rt: RuntimeHandle<TControl>, inboxStillEmpty: () => Promise<boolean>): Promise<boolean>;
  /** Invoked on each channel message (`user_msg` / `steer` / `trap_resolved` / `child_exited` / custom). */
  onMessage(msg: ChannelMessage, rt: RuntimeHandle<TControl>): Promise<void>;
}

export type ActorLifecycle<TControl extends CommonControlState = CommonControlState> =
  ExecutionStrategy<TControl>;

export type AgentCommand<TControl extends CommonControlState = CommonControlState> = AgentCommandDescriptor & { readonly internal?: true } & (
  | { clientAction: string; execute?: never }
  | { clientAction?: never; execute(argument: string, rt: RuntimeHandle<TControl>, message: ChannelMessage): Promise<string | void> }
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
  readonly controlState?: CommonControlState;
  /** Narrow host port given only to the registered built-in Code Mode implementation. */
  readonly codeMode?: CodeModeHost;
  /** Current Actor history; supplied only to the built-in history tool. */
  readonly conversationHistory?: Pick<RuntimeHandle, "actorId" | "headEntryId" | "baseEntryId" | "readEntries">;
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
      mcpTarget?: { server: string; tool: string };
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
      background?: true;
      uiKind: string;
      id?: string;
      payload: JsonValue;
    };

export interface ToolExecResult {
  mcpTarget?: { server: string; tool: string };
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
  readonly capability?: ToolCapability;
  /** Marks tools that have no side effects and can safely execute in parallel batches. */
  readonly readOnly?: boolean;
  /** Optional MCP/permission metadata exposed to the Coding Harness policy gate. */
  readonly permissionMeta?: {
    readonly mcp?: { readonly server: string; readonly tool: string; readonly readOnly: boolean };
  };
  /** Whether resuming an approved trap for this tool should request streaming deltas. */
  readonly streamOnTrapResume?: boolean;
  /** Retry an idempotent compound tool after its nested Kernel effect is approved. */
  readonly retryOnApproval?: boolean;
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
  /** A turn-scoped restriction; extensions can only narrow the registry. */
  toolPolicy?(state: TControl): ((tool: ToolDefinition) => boolean) | undefined;
  hooks?: {
    /** Suggest one internal continuation, not a synthetic user inbox message. */
    hasIdleWork?(state: TControl): boolean;
    nextIdleTurn?(rt: RuntimeHandle<TControl>, turnId: string): Promise<{
      state: TControl;
      entries?: DraftEntryInput[];
      maxModelSteps: number;
    } | undefined>;
    /** Prepare state and entries for the same atomic commit as an authenticated user turn. */
    admitUserInput?(message: ChannelMessage, state: TControl, rt: RuntimeHandle<TControl>): Promise<{
      state: TControl;
      entries?: DraftEntryInput[];
    } | undefined>;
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
