import type {
  ActorRecord,
  ActorStatus,
  CapabilityGrant,
  ClientForkActorRequest,
  ClientListActorEntriesReply,
  ClientListActorEntriesRequest,
  ClientSpawnActorRequest,
  EffectIntentRecord,
  EffectStatus,
  GrantPolicy,
  GrantSpec,
  HarnessSpec,
  JournalEvent,
  JsonValue,
  MessagePriority,
  MessageStage,
  RegisterProviderRequest,
  ResourceDescriptor,
  ResolveTrapRequest,
  TrapRecord,
  TrapStatus,
} from "@duya/protocol";

export interface KernelClientError extends Error {
  code?: string;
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

export interface KernelHealthReply {
  version: string;
  durability_mode: string;
  active_actors: number;
  mounted_providers: number;
  uptime_ms: number;
}

export declare class KernelClient {
  call<T = JsonValue>(op: string, payload?: JsonValue | Record<string, unknown>): Promise<T>;

  harnesses: {
    register(name: string, spec: HarnessSpec): Promise<{ registered: boolean }>;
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
    get(actorId: string): Promise<{ actor: ActorRecord }>;
    entries(
      req: ClientListActorEntriesRequest | ListActorEntriesArgs,
    ): Promise<ClientListActorEntriesReply>;
    list(opts?: {
      status?: ActorStatus;
      parent_actor_id?: string;
      limit?: number;
    }): Promise<{ actors: ActorRecord[] }>;
    signal(
      actorId: string,
      signal: "CANCEL" | "PAUSE" | "RESUME" | "KILL",
      reason?: string | null,
    ): Promise<{ status: ActorStatus; cancel_gen: number }>;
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
      resolution: "CONFIRMED" | "NOT_EXECUTED";
      evidence?: JsonValue | null;
      result?: JsonValue | null;
    }): Promise<{ effect: EffectIntentRecord }>;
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

  health(): Promise<KernelHealthReply>;
  close(): void;
}

export declare function connectWsClient(wsUrl: string, options?: { token?: string }): Promise<KernelClient>;
