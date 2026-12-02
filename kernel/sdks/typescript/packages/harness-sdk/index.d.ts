import type {
  AlarmRecord,
  AlarmTrigger,
  BootstrapReply,
  BudgetSpec,
  ChannelMessage,
  EffectIntentRecord,
  InvokeReply,
  JsonValue,
  OnTrapMode,
  OutOfBandSignal,
  ResourceDescriptor,
  StateEntryDraft,
  SyscallSpawnRequest,
  UsageTotals,
  UserJournalEventDraft,
  WaitTrapsBarrier,
} from "@duya/protocol";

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
  budgetEstimate?: BudgetSpec | null;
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
  resolution: "CONFIRMED" | "NOT_EXECUTED";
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

export interface HarnessConnection {
  readonly actorId: string;
  readonly epoch: number;
  readonly connectionId: string;
  readonly abortSignal: AbortSignal;
  resetAbortSignal(): void;
  onSignal(listener: (frame: SignalPushFrame) => void): () => void;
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
  park(input: ParkInput): Promise<ParkResult>;
  emit?(input: EmitInput): Promise<{ ok: boolean }>;
  cancelTraps?(trapIds: string[]): Promise<string[]>;
  scheduleAlarm?(input: ScheduleAlarmInput): Promise<AlarmRecord>;
  cancelAlarm?(key: string): Promise<boolean>;
  listAlarms?(): Promise<AlarmRecord[]>;
  spawn(input: SyscallSpawnRequest): Promise<{ actor_id: string }>;
  send(input: {
    target_actor_id: string;
    payload: JsonValue;
    idempotency_key: string;
  }): Promise<{ seq: number }>;
  close(): Promise<void>;
}

export declare function connectHarness(
  overrides?: ConnectHarnessOptions,
): Promise<HarnessConnection>;

export interface StateMachineStepResult<TState = JsonValue> {
  nextState: TState;
  parkAfter?: boolean;
  wakeAtMs?: number | null;
}

export declare function runStateMachineHarness<TState = JsonValue>(
  step: (
    state: TState | null,
    msg: ChannelMessage,
    kernel: HarnessConnection,
  ) => Promise<StateMachineStepResult<TState>>,
): Promise<void>;
