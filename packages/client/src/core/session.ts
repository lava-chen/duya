import type { KernelClient, WatchHandle } from "@duya/client-sdk/ws";
import {
  ACTOR_PROTOCOL_METADATA_KEY,
  ACTOR_TRAITS_METADATA_KEY,
} from "@duya/harness/protocol";
import type {
  ActorRecord,
  ActorStatus,
  BudgetSpec,
  EnvironmentBinding,
  GrantSpec,
  HarnessSpec,
  JournalEvent,
  JsonValue,
  MountSpec,
  SecurityProfile,
  SupervisionPolicy,
  TrapStatus,
} from "@duya/protocol";
import { SessionStore } from "./store.js";
import { approveTrap as resolveApproveTrap, denyTrap as resolveDenyTrap } from "./traps.js";

function makeIdempotencyKey(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${rand}`;
}

export function extractActorProtocol(actor: ActorRecord): string | null {
  const meta = actor.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const val = (meta as Record<string, unknown>)[ACTOR_PROTOCOL_METADATA_KEY];
  return typeof val === "string" && val.length > 0 ? val : null;
}

export function extractActorTraits(actor: ActorRecord): string[] {
  const meta = actor.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const val = (meta as Record<string, unknown>)[ACTOR_TRAITS_METADATA_KEY];
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function extractActorTitle(actor: ActorRecord): string | null {
  const meta = actor.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const val = (meta as Record<string, unknown>).title;
  return typeof val === "string" && val.length > 0 ? val : null;
}

export interface SessionSummary {
  actorId: string;
  protocol: string | null;
  traits: string[];
  status: ActorStatus;
  title: string | null;
  workspace: string | null;
  cpSeq: number;
  parentActorId: string | null;
  forkedFromActorId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export function createLocalWorkspaceBinding(
  cwd: string,
  profile: SecurityProfile = "workspace",
  extraRoots: readonly string[] = [],
): EnvironmentBinding {
  return {
    environment: { kind: "local", id: "local:default" },
    workspace: {
      roots: [...new Set([cwd, ...extraRoots])].map((path) => ({ path, mode: "read_write" })),
      cwd,
      alias: "/workspace",
    },
    profile,
    overrides: {
      network: null,
      read_roots: [],
      write_roots: [],
      deny_read: ["**/.env", "**/.env.*"],
      env: null,
      caches: null,
      env_vars: {},
    },
  };
}

export function toSessionSummary(actor: ActorRecord): SessionSummary {
  const envWs =
    actor.environment?.workspace.cwd ?? actor.environment?.workspace.roots[0]?.path ?? null;
  const wsMount = actor.mounts.find((m) => m.virtual_path === "/workspace") ?? actor.mounts[0];
  return {
    actorId: actor.actor_id,
    protocol: extractActorProtocol(actor),
    traits: extractActorTraits(actor),
    status: actor.status,
    title: extractActorTitle(actor),
    workspace: envWs ?? (wsMount ? wsMount.host_path : null),
    cpSeq: actor.latest_cp_seq,
    parentActorId: actor.parent_actor_id,
    forkedFromActorId: actor.fork_source?.actor_id ?? null,
    createdAtMs: actor.created_at_ms,
    updatedAtMs: actor.updated_at_ms,
  };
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

export interface OpenSessionHandle {
  readonly actorId: string;
  readonly protocol: string | null;
  readonly traits: string[];
  readonly store: SessionStore;
  readonly environment?: EnvironmentBinding | null;
  send(payload: JsonValue, idempotencyKey?: string): Promise<{ seq: number; actor_woken: boolean }>;
  steer(payload: JsonValue, idempotencyKey?: string): Promise<{ seq: number; actor_woken: boolean }>;
  respondInteraction(
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ): Promise<{ seq: number; actor_woken: boolean }>;
  cancel(reason?: string): Promise<{ status: ActorStatus; cancel_gen: number }>;
  approveTrap(trapId: string): Promise<{ trap_status: TrapStatus }>;
  denyTrap(trapId: string): Promise<{ trap_status: TrapStatus }>;
  fork(opts?: { atCpSeq?: number | null }): Promise<{
    actor_id: string;
    status: ActorStatus;
    cp_seq: number;
  }>;
  resync(nextClient?: KernelClient): Promise<void>;
  syncEntries(): Promise<void>;
  syncTraps(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_BUDGET: BudgetSpec = {
  max_spawn_depth: null,
  max_input_tokens: null,
  max_output_tokens: null,
  max_cost_micros_usd: null,
  max_invocations: null,
  max_read_bytes: null,
};

const DEFAULT_SUPERVISION: SupervisionPolicy = {
  on_parent_terminate: "cascade_kill",
  on_parent_cancel: "propagate_cancel",
  on_child_failure: "notify_parent",
};

export class DuyaSessionClient {
  constructor(readonly kernel: KernelClient) {}

  async listWorkspaceFiles(actorId: string, path: string, cursor?: string) {
    return await this.kernel.call("workspace.files.list", { actor_id: actorId, path, cursor: cursor ?? null }) as {
      entries: { name: string; kind: "file" | "dir" | "other" }[];
      next_cursor: string | null;
    };
  }

  async readWorkspaceFile(actorId: string, path: string): Promise<string> {
    const result = await this.kernel.call("workspace.files.read", { actor_id: actorId, path }) as { content: string };
    return result.content;
  }


  async createSession(
    input: CreateSessionInput,
  ): Promise<{ actor_id: string; status: ActorStatus; cp_seq: number }> {
    const metadata: Record<string, JsonValue> = {
      ...(input.metadata ?? {}),
      ...(typeof input.protocol === "string" && input.protocol.length > 0
        ? { [ACTOR_PROTOCOL_METADATA_KEY]: input.protocol }
        : {}),
      ...(input.traits && input.traits.length > 0
        ? { [ACTOR_TRAITS_METADATA_KEY]: input.traits }
        : {}),
    };
    return this.kernel.actors.spawn({
      harness_spec: input.harnessSpec,
      mounts: input.mounts ?? [],
      ...(input.environment ? { environment: input.environment } : {}),
      grants: input.grants ?? [],
      budget: { ...DEFAULT_BUDGET, ...(input.budget ?? {}) },
      supervision: { ...DEFAULT_SUPERVISION, ...(input.supervision ?? {}) },
      metadata,
      correlation_id: input.correlationId ?? null,
      idempotency_key: input.idempotencyKey ?? makeIdempotencyKey("spawn"),
    });
  }

  async listSessions(opts?: {
    status?: ActorStatus;
    parentActorId?: string;
    limit?: number;
  }): Promise<ActorRecord[]> {
    const res = await this.kernel.actors.list({
      ...(opts?.status ? { status: opts.status } : {}),
      ...(opts?.parentActorId ? { parent_actor_id: opts.parentActorId } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    });
    return res.actors;
  }

  async listSessionSummaries(opts?: {
    status?: ActorStatus;
    parentActorId?: string;
    limit?: number;
  }): Promise<SessionSummary[]> {
    const actors = await this.listSessions(opts);
    return actors
      .map(toSessionSummary)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  async forkSession(
    sourceActorId: string,
    opts?: { atCpSeq?: number | null; idempotencyKey?: string },
  ): Promise<{ actor_id: string; status: ActorStatus; cp_seq: number }> {
    return this.kernel.actors.fork({
      source_actor_id: sourceActorId,
      at_cp_seq: opts?.atCpSeq ?? null,
      idempotency_key: opts?.idempotencyKey ?? makeIdempotencyKey("fork"),
    });
  }

  async openSession(actorId: string): Promise<OpenSessionHandle> {
    let activeClient: KernelClient = this.kernel;
    const [{ actor }, entriesReply, trapsReply] = await Promise.all([
      activeClient.actors.get(actorId),
      activeClient.actors.entries({ actor_id: actorId }),
      activeClient.traps.list(actorId, "OPEN"),
    ]);

    const protocol = extractActorProtocol(actor);
    const traits = extractActorTraits(actor);
    const store = new SessionStore(actorId, protocol, actor.status, traits);
    store.dispatch({ type: "entries_synced", reply: entriesReply });
    store.dispatch({ type: "traps_synced", traps: trapsReply.traps });

    let syncChain = Promise.resolve();
    const syncEntries = (): Promise<void> => {
      syncChain = syncChain.then(async () => {
        const afterSeq = store.getSnapshot().actorLastEntrySeq;
        const reply = await activeClient.actors.entries({
          actor_id: actorId,
          after_seq: afterSeq,
        });
        store.dispatch({ type: "entries_synced", reply });
      });
      return syncChain;
    };

    const syncTraps = async (): Promise<void> => {
      const res = await activeClient.traps.list(actorId, "OPEN");
      store.dispatch({ type: "traps_synced", traps: res.traps });
    };

    const startWatch = (fromSeq: number): Promise<WatchHandle> =>
      activeClient.journal.watch(
        {
          actor_id: actorId,
          from_seq: fromSeq,
          include_ephemeral: true,
          include_children: false,
        },
        {
          onDelta: (push) => {
            if (push.actor_id && push.actor_id !== actorId) return;
            store.dispatch({ type: "delta", push });
          },
          onEphemeral: (push) => {
            if (push.actor_id && push.actor_id !== actorId) return;
            store.dispatch({ type: "ephemeral", push });
          },
          onEvent: (event: JournalEvent) => {
            store.dispatch({ type: "journal_event", event });
            if (event.actor_id !== actorId) return;
            if (event.event_type === "CHECKPOINT_COMMITTED") {
              void syncEntries().catch(() => {});
            } else if (
              event.event_type === "TRAP_RAISED" ||
              event.event_type === "TRAP_RESOLVED"
            ) {
              void syncTraps().catch(() => {});
            }
          },
        },
      );

    let watch = await startWatch(0);

    return {
      actorId,
      protocol,
      traits,
      store,
      environment: actor.environment ?? null,
      send: (payload: JsonValue, idempotencyKey?: string) =>
        activeClient.channels.send({
          actor_id: actorId,
          payload,
          priority: "normal",
          correlation_id: null,
          idempotency_key: idempotencyKey ?? makeIdempotencyKey("msg"),
        }),
      steer: (payload: JsonValue, idempotencyKey?: string) =>
        activeClient.channels.send({
          actor_id: actorId,
          payload,
          priority: "steer",
          correlation_id: null,
          idempotency_key: idempotencyKey ?? makeIdempotencyKey("steer"),
        }),
      respondInteraction: (id: string, value: JsonValue, cancelled?: boolean) =>
        activeClient.channels.send({
          actor_id: actorId,
          payload: {
            kind: "interaction_response",
            id,
            value,
            ...(cancelled ? { cancelled: true } : {}),
          },
          priority: "normal",
          correlation_id: null,
          idempotency_key: makeIdempotencyKey("interaction"),
        }),
      cancel: (reason?: string) =>
        activeClient.actors.signal(actorId, "CANCEL", reason ?? null),
      approveTrap: async (trapId: string) => {
        const res = await resolveApproveTrap(activeClient, trapId);
        await syncTraps();
        return res;
      },
      denyTrap: async (trapId: string) => {
        const res = await resolveDenyTrap(activeClient, trapId);
        await syncTraps();
        return res;
      },
      fork: (opts?: { atCpSeq?: number | null }) =>
        activeClient.actors.fork({
          source_actor_id: actorId,
          at_cp_seq: opts?.atCpSeq ?? null,
          idempotency_key: makeIdempotencyKey("fork"),
        }),
      resync: async (nextClient?: KernelClient) => {
        await watch.unwatch().catch(() => {});
        if (nextClient) {
          activeClient = nextClient;
        }
        store.dispatch({ type: "reconnected" });
        const snap = store.getSnapshot();
        const [, nextEntries, nextTraps] = await Promise.all([
          activeClient.actors.get(actorId),
          activeClient.actors.entries({
            actor_id: actorId,
            after_seq: snap.actorLastEntrySeq,
          }),
          activeClient.traps.list(actorId, "OPEN"),
        ]);
        store.dispatch({ type: "entries_synced", reply: nextEntries });
        store.dispatch({ type: "traps_synced", traps: nextTraps.traps });
        watch = await startWatch(store.getSnapshot().lastJournalSeq);
      },
      syncEntries,
      syncTraps,
      close: () => watch.unwatch(),
    };
  }
}
