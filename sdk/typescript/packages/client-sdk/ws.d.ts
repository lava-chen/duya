import type {
  ActorRecord,
  ActorRewindReply,
  ActorStatus,
  BudgetSpec,
  UsageTotals,
  WireFrame,
  CapabilityGrant,
  ClientForkActorRequest,
  ClientListActorEntriesReply,
  ClientListActorEntriesRequest,
  ClientRewindActorRequest,
  ClientSpawnActorRequest,
  ContractSlotBindingRecord,
  EffectIntentRecord,
  EffectResolution,
  EffectStatus,
  GrantPolicy,
  GrantSpec,
  HarnessSpec,
  JournalEvent,
  JsonValue,
  KernelHealthReply,
  MessagePriority,
  MessageStage,
  RegisterProviderRequest,
  ResourceDescriptor,
  ResolveTrapRequest,
  TrapRecord,
  TrapStatus,
} from "@duya-ai/protocol";

export interface KernelClientError extends Error {
  code?: string;
  retryable?: boolean;
  details?: JsonValue | null;
}

export interface KernelDeltaPush {
  frame: "push";
  kind: "delta";
  actor_id: string;
  call_id: string;
  chunk_index: number;
  data: JsonValue;
}

export interface KernelEphemeralPush {
  frame: "push";
  kind: "ephemeral";
  actor_id: string;
  topic: string;
  correlation_id: string | null;
  coalesce: boolean;
  payload: JsonValue;
}

export interface ListActorEntriesArgs {
  actor_id: string;
  head_entry_id?: string | null;
  after_seq?: number | null;
  limit?: number | null;
}

export interface WatchJournalArgs {
  actor_id: string;
  from_seq: number;
  include_ephemeral?: boolean;
  include_children?: boolean;
}

export interface WatchHandle {
  subscriptionId: string;
  unwatch(): Promise<void>;
}

export type { KernelHealthReply } from "@duya-ai/protocol";

export interface ActorBudgetSnapshot {
  budget: BudgetSpec;
  usage: UsageTotals;
  reservedUsage: UsageTotals;
  createdAtMs: number;
  checkpointSeq: number;
}

export interface ActorSnapshot {
  actor: ActorRecord;
  entries: ClientListActorEntriesReply;
  traps: TrapRecord[];
}

export interface ActorTreeNode {
  actor: ActorRecord;
  traps: TrapRecord[];
  children: string[];
}

export interface ActorTreeSnapshot {
  rootId: string;
  nodes: Record<string, ActorTreeNode>;
  budget: BudgetSpec;
  usage: UsageTotals;
  reservedUsage: UsageTotals;
  pendingTraps: TrapRecord[];
}

export interface ActorTreeObservation {
  readonly snapshot: ActorTreeSnapshot;
  sync(): Promise<void>;
  approve(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
  deny(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
  reconnect(client?: KernelClient): Promise<void>;
  close(): Promise<void>;
}

export declare function observeActorTree(client: KernelClient, rootId: string, handlers?: {
  onSnapshot?(snapshot: ActorTreeSnapshot): void;
  onError?(error: unknown): void;
}, options?: {
  initialActor?: ActorRecord;
  initialOpenTraps?: TrapRecord[];
}): Promise<ActorTreeObservation>;

export interface ActorObservationHandlers {
  onActor?(actor: ActorRecord): void;
  onEntries?(entries: ClientListActorEntriesReply, opts?: { replace?: boolean }): void;
  onTraps?(traps: TrapRecord[]): void;
  onEvent?(event: JournalEvent): void;
  onDelta?(push: KernelDeltaPush): void;
  onEphemeral?(push: KernelEphemeralPush): void;
  onReconnect?(): void;
  onSyncError?(error: unknown): void;
}

export interface TrapDecisionOptions {
  payload?: JsonValue | null;
  idempotencyKey?: string;
}

export interface ActorSignalResult {
  status: ActorStatus;
  cancel_gen: number;
}

export interface ActorObservation {
  readonly client: KernelClient;
  readonly actor: ActorRecord;
  readonly budget: ActorBudgetSnapshot;
  syncActor(): Promise<void>;
  syncEntries(opts?: { replace?: boolean }): Promise<void>;
  syncTraps(): Promise<void>;
  cancel(reason?: string | null): Promise<ActorSignalResult>;
  kill(reason?: string | null): Promise<ActorSignalResult>;
  approve(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
  deny(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
  reconnect(client?: KernelClient): Promise<void>;
  close(): Promise<void>;
}

export declare function approveTrap(client: KernelClient, trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
export declare function denyTrap(client: KernelClient, trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
export declare function actorBudget(actor: ActorRecord): ActorBudgetSnapshot;
export declare function readActorSnapshot(client: KernelClient, actorId: string, afterSeq?: number): Promise<ActorSnapshot>;
export declare function observeActor(
  client: KernelClient,
  actorId: string,
  handlers?: ActorObservationHandlers,
  options?: { initial?: ActorSnapshot; replayJournal?: boolean },
): Promise<ActorObservation>;

export declare class KernelClient {
  call<T = JsonValue>(op: string, payload?: JsonValue | Record<string, unknown>): Promise<T>;

  harnesses: {
    register(
      name: string,
      spec: HarnessSpec,
      options?: { contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>> },
    ): Promise<{ registered: boolean }>;
    unregister(name: string): Promise<{ unregistered: boolean }>;
  };

  actors: {
    spawn(req: Partial<ClientSpawnActorRequest> & {
      harness_spec: HarnessSpec;
      idempotency_key: string;
    }): Promise<{ actor_id: string; status: ActorStatus; cp_seq: number }>;
    fork(req: Partial<ClientForkActorRequest> & {
      source_actor_id: string;
      idempotency_key: string;
    }): Promise<{ actor_id: string; status: ActorStatus; cp_seq: number }>;
    rewind(req: ClientRewindActorRequest): Promise<ActorRewindReply>;
    get(actorId: string): Promise<{ actor: ActorRecord }>;
    entries(
      req: ClientListActorEntriesRequest | ListActorEntriesArgs,
    ): Promise<ClientListActorEntriesReply>;
    list(opts?: {
      status?: ActorStatus;
      parent_actor_id?: string;
      limit?: number;
      before_created_at_ms?: number;
      before_actor_id?: string;
    }): Promise<{ actors: ActorRecord[] }>;
    signal(
      actorId: string,
      signal: "CANCEL" | "PAUSE" | "RESUME" | "KILL",
      reason?: string | null,
    ): Promise<{ status: ActorStatus; cancel_gen: number }>;
    cancel(actorId: string, reason?: string | null): Promise<ActorSignalResult>;
    kill(actorId: string, reason?: string | null): Promise<ActorSignalResult>;
    budget(actorId: string): Promise<ActorBudgetSnapshot>;
  };

  channels: {
    send(req: {
      actor_id: string;
      payload: JsonValue;
      priority?: MessagePriority;
      correlation_id?: string | null;
      idempotency_key: string;
    }): Promise<{ seq: number; stage: MessageStage; actor_woken: boolean }>;
  };

  resources: {
    registerProvider(req: RegisterProviderRequest): Promise<{ registered: boolean }>;
    unregisterProvider(prefix: string): Promise<{ unregistered: boolean }>;
    list(prefix?: string | null): Promise<{ resources: ResourceDescriptor[] }>;
    grants(actorId: string): Promise<{ grants: CapabilityGrant[] }>;
    setGrantPolicies(actorId: string, policies: Readonly<Record<string, GrantPolicy>>): Promise<{ updated: boolean }>;
    grant(actorId: string, grant: GrantSpec): Promise<{ grant: CapabilityGrant }>;
    revoke(actorId: string, grantId: string): Promise<{ revoked: boolean }>;
  };

  secrets: {
    set(
      name: string,
      value: string,
      allowedTargets: string[],
    ): Promise<{ set: boolean }>;
    delete(name: string): Promise<{ deleted: boolean }>;
  };

  effects: {
    list(
      actorId: string,
      status?: EffectStatus | null,
    ): Promise<{ effects: EffectIntentRecord[] }>;
    resolve(req: {
      actor_id: string;
      idempotency_key: string;
      resolution: EffectResolution;
      evidence?: JsonValue | null;
      result?: JsonValue | null;
    }): Promise<{ effect: EffectIntentRecord }>;
    approve(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
    deny(trapId: string, opts?: TrapDecisionOptions): Promise<{ trap_status: TrapStatus }>;
  };

  workspaceAuto: {
    prepareApply(req: {
      actor_id: string;
      workspace_id: string;
      digest: string;
    }): Promise<{ trap_id: string }>;
    consumeApply(req: {
      trap_id: string;
      workspace_id: string;
      digest: string;
    }): Promise<{ ok: true }>;
  };

  traps: {
    list(
      actorId?: string | null,
      status?: TrapStatus | null,
    ): Promise<{ traps: TrapRecord[] }>;
    resolve(req: ResolveTrapRequest): Promise<{ trap_status: TrapStatus }>;
  };

  journal: {
    watch(
      req: WatchJournalArgs,
      handlers?: {
        onEvent?: (event: JournalEvent) => void;
        onDelta?: (delta: KernelDeltaPush) => void;
        onEphemeral?: (event: KernelEphemeralPush) => void;
      },
    ): Promise<WatchHandle>;
  };

  onClose(listener: () => void): () => void;
  health(): Promise<KernelHealthReply>;
  close(): void;
}

export declare function connectWsClient(wsUrl: string, options?: { token?: string }): Promise<KernelClient>;

/** A host-established connection. This interface does not authorize the peer. */
export interface KernelWireTransport {
  connect(onFrame: (frame: WireFrame) => void, onClose: () => void): Promise<void>;
  send(frame: WireFrame): Promise<void>;
  close(): void;
}
export declare function connectWireTransport(transport: KernelWireTransport): Promise<KernelClient>;
