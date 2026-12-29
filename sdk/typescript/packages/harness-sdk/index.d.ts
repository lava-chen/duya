import type {
  ActorWaitMode,
  ActorExitReason,
  AlarmRecord,
  AlarmTrigger,
  BootstrapReply,
  BudgetSpec,
  CapabilityGrant,
  ChannelMessage,
  ChildMountSpec,
  ClientListActorEntriesRequest,
  ClientListActorEntriesReply,
  ContractSlotBindingRecord,
  EffectIntentRecord,
  EffectResolution,
  GrantSpec,
  InvokeReply,
  JsonValue,
  MessageStage,
  OnTrapMode,
  OutOfBandSignal,
  ResourceDescriptor,
  SecurityProfile,
  StateEntryDraft,
  SupervisionPolicy,
  SyscallSpawnRequest,
  SyscallSpawnReply,
  SyscallListActorsRequest,
  SyscallListActorsReply,
  SyscallCancelActorRequest,
  SyscallCancelActorReply,
  SyscallWaitActorsReply,
  TrapBarrierMode,
  UsageTotals,
  UserJournalEventDraft,
  WaitTrapsBarrier,
} from "@duya-ai/protocol";

export interface HarnessError extends Error {
  code?: string;
  retryable?: boolean;
  details?: JsonValue | null;
  callId?: string;
}

export interface ConnectHarnessOptions {
  socketPath?: string;
  actorId?: string;
  leaseToken?: string;
}

export interface InvokeOptions {
  idempotencyKey?: string | null;
  sideEffect?: boolean | null;
  budgetEstimate?: UsageTotals | null;
  stream?: boolean;
  onTrap?: OnTrapMode;
  timeoutMs?: number | null;
  signal?: AbortSignal;
  onStart?: (callId: string) => void;
  onDelta?: (data: JsonValue, chunkIndex: number) => void;
}

export type InvokeResult = InvokeReply & {
  call_id: string;
};

export interface ResolveEffectInput {
  idempotencyKey: string;
  resolution: EffectResolution;
  evidence?: JsonValue | null;
  result?: JsonValue | null;
  actualUsage?: UsageTotals | null;
}

export interface CommitInput {
  expectedCheckpointSeq: number;
  controlState?: JsonValue;
  appendEntries?: StateEntryDraft[];
  headEntryId?: string | null;
  baseEntryId?: string | null;
  ackedSeqs?: number[];
  events?: UserJournalEventDraft[];
  terminal?: boolean;
  terminalResult?: JsonValue;
}

export interface CommitResult {
  cp_seq: number;
  journal_seq: number;
}

export interface ParkInput {
  expectedCheckpointSeq: number;
  controlState?: JsonValue;
  appendEntries?: StateEntryDraft[];
  headEntryId?: string | null;
  baseEntryId?: string | null;
  ackedSeqs?: number[];
  wakeAtMs?: number | null;
  waitTraps?: WaitTrapsBarrier | null;
  reason?: string | null;
}

export interface EmitInput {
  topic: string;
  correlationId?: string | null;
  coalesce?: boolean;
  payload: JsonValue;
}

export interface ScheduleAlarmInput {
  key: string;
  trigger: AlarmTrigger;
  payload?: JsonValue;
}

export interface ParkResult {
  parked: boolean;
  terminated?: boolean;
  cp_seq: number;
  next_messages?: ChannelMessage[];
}

export interface SignalPushFrame {
  frame: "push";
  kind: "signal";
  signal: OutOfBandSignal;
  cancel_gen: number | null;
  reason: string | null;
}

export interface WaitActorsInput {
  childActorIds: readonly string[];
  mode: ActorWaitMode;
  correlationId: string;
  messageCorrelations?: Readonly<Record<string, string>>;
  park: ParkInput;
}

export interface DelegateActorInput {
  /** Initial message delivered to the delegated child actor. */
  initialMessage?: JsonValue | null;
  /** Optional explicit child mounts; defaults to attenuated copies of the parent's workspace/mounts. */
  mounts?: ChildMountSpec[];
  /** When true (or required by the slot's authority ceiling), attenuates default mounts to `read_only`. */
  readOnlyWorkspace?: boolean;
  /**
   * Optional explicit grants for the child. When omitted, derives attenuated child grants
   * from active parent grants intersected with the slot's `authority.max_grants` ceiling,
   * plus the supervising parent receipt channel `/actors/<parent_actor_id>` (`send`).
   */
  grants?: GrantSpec[];
  /** Whether to automatically include `/actors/<parent_actor_id>` `send` receipt grant (default true). */
  includeReceiptGrant?: boolean;
  securityProfile?: SecurityProfile;
  budget?: BudgetSpec | null;
  budgetRatioBps?: number;
  supervision?: SupervisionPolicy;
  metadata?: JsonValue;
  /** Stable idempotency key; auto-generated when omitted. */
  idempotencyKey?: string;
}

export interface DelegateActorResult extends SyscallSpawnReply {
  readonly slot: string;
  readonly harness_template: string;
  readonly capability: string;
}

export interface HarnessContracts {
  /** Returns all Kernel-trusted contract slot bindings populated by `bootstrap()`. */
  list(): Readonly<Record<string, ContractSlotBindingRecord>>;
  /** Looks up one trusted contract slot binding by slot name. */
  get(slot: string): ContractSlotBindingRecord | null;
  /** Invokes a bound non-harness resource/service contract slot through Kernel `invoke`. */
  invoke(
    slot: string,
    action: string,
    args: JsonValue,
    options?: InvokeOptions,
  ): Promise<InvokeResult>;
}

export interface HarnessActors {
  spawn(input: SyscallSpawnRequest, retry?: RetryOptions): Promise<SyscallSpawnReply>;
  /**
   * Delegates work to a bound harness contract slot resolved from Kernel-trusted
   * `bootstrap().contract_slots`, automatically attenuating mounts and grants.
   */
  delegate(
    slot: string,
    input?: DelegateActorInput,
    retry?: RetryOptions,
  ): Promise<DelegateActorResult>;
  send(input: ActorSendInput, retry?: RetryOptions): Promise<ActorSendResult>;
  wait(input: WaitActorsInput): Promise<SyscallWaitActorsReply>;
  list(input?: Partial<SyscallListActorsRequest>, retry?: RetryOptions): Promise<SyscallListActorsReply["actors"]>;
  entries(input: ClientListActorEntriesRequest): Promise<ClientListActorEntriesReply>;
  cancel(input: Omit<SyscallCancelActorRequest, "force" | "reason"> & {
    force?: boolean;
    reason?: string | null;
  }): Promise<SyscallCancelActorReply>;
  capabilities(retry?: RetryOptions): Promise<CapabilityGrant[]>;
}

export interface ActorSendInput {
  target_actor_id: string;
  payload: JsonValue;
  idempotency_key: string;
  priority?: ChannelMessage["priority"] | null;
  correlation_id?: string | null;
}

export interface ActorSendResult {
  seq: number;
  stage: MessageStage;
}

export type ProcessJobStatus = "running" | "succeeded" | "failed" | "timed_out" | "cancelled" | "unknown";

export interface ProcessJobSnapshot {
  status: ProcessJobStatus;
  detached: boolean;
  next_seq: number;
  log_gap: boolean;
  earliest_seq: number;
  chunks: ReadonlyArray<{ seq: number; stream: "stdout" | "stderr"; text: string }>;
  output?: JsonValue;
  error?: string;
  truncated?: boolean;
}

export interface HarnessConnection {
  readonly actors: HarnessActors;
  readonly contracts: HarnessContracts;
  readonly actorId: string;
  readonly epoch: number;
  readonly connectionId: string;
  readonly protocolVersion: string;
  readonly serverVersion: string;
  readonly negotiatedFeatures: readonly string[];
  readonly leaseLost: boolean;
  readonly abortSignal: AbortSignal;
  resetAbortSignal(): void;
  onSignal(listener: (frame: SignalPushFrame) => void): () => void;
  onLeaseLost(listener: (err: HarnessError) => void): () => void;
  bootstrap(): Promise<BootstrapReply>;
  listResources(prefix?: string): Promise<ResourceDescriptor[]>;
  receive(options?: { timeoutMs?: number }): Promise<ChannelMessage | null>;
  pollSteer(options?: { limit?: number }): Promise<ChannelMessage[]>;
  invoke(
    resource: string,
    action: string,
    args: JsonValue,
    options?: InvokeOptions,
  ): Promise<InvokeResult>;
  resolveEffect(input: ResolveEffectInput): Promise<EffectIntentRecord>;
  commit(input: CommitInput): Promise<CommitResult>;
  exit(input: { expectedCheckpointSeq: number; reason: ActorExitReason }): Promise<CommitResult>;
  park(input: ParkInput): Promise<ParkResult>;
  emit?(input: EmitInput): Promise<{ ok: boolean }>;
  cancelTraps?(trapIds: string[]): Promise<string[]>;
  readProcessJob?(jobId: string, afterSeq?: number): Promise<ProcessJobSnapshot>;
  cancelProcessJob?(jobId: string): Promise<Pick<ProcessJobSnapshot, "status" | "detached">>;
  scheduleAlarm?(input: ScheduleAlarmInput): Promise<AlarmRecord>;
  cancelAlarm?(key: string): Promise<boolean>;
  listAlarms?(): Promise<AlarmRecord[]>;
  spawn(input: SyscallSpawnRequest): Promise<SyscallSpawnReply>;
  send(input: ActorSendInput): Promise<ActorSendResult>;
  close(): Promise<void>;
}

export declare function connectHarness(
  overrides?: ConnectHarnessOptions,
): Promise<HarnessConnection>;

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
  idempotencyKey?: string;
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

export function createVirtualFsClient(kernel: Pick<HarnessConnection, "invoke">): VirtualFsClient;

export function createResourceDiscoveryClient(kernel: Pick<HarnessConnection, "listResources">): ResourceDiscoveryClient;

export type ErrorClassification = "cancelled" | "retryable" | "fatal";

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
}

export function classifyError(error: unknown): ErrorClassification;

export function retryProtocolOperation<T>(
  operation: () => Promise<T>,
  replay: "read" | { idempotencyKey: string },
  options?: RetryOptions,
): Promise<T>;

export function queryUnresolvedEffects(
  kernel: Pick<HarnessConnection, "bootstrap">,
): Promise<EffectIntentRecord[]>;

export function recoverEffect(
  kernel: Pick<HarnessConnection, "resolveEffect">,
  input: ResolveEffectInput & { evidence: NonNullable<JsonValue> },
): Promise<EffectIntentRecord>;

export function createTrapBarrier(trapIds: readonly string[], mode: TrapBarrierMode): WaitTrapsBarrier;

export function parkForTraps(
  kernel: Pick<HarnessConnection, "park">,
  input: Omit<ParkInput, "waitTraps">,
  barrier: WaitTrapsBarrier,
): Promise<{
  status: "parked" | "traps_already_settled" | "inbox_non_empty";
  result: ParkResult;
}>;

export interface ToolCapabilityDeclaration {
  resource: string;
  action: string;
}

export function filterGrantedTools<T extends ToolCapabilityDeclaration>(
  declared: readonly T[],
  grants: readonly CapabilityGrant[],
  nowMs?: number,
): T[];

export {
  createDeterministicIdempotencyKey,
  createTurnTracker,
  isLeaseLostError,
  reconcileOnBootstrap,
  type ReconcileBootstrapResult,
  type TurnTracker,
} from "./safety.js";
