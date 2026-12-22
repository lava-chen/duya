import { parseMcpResourceUri } from "@duya/mcp/schema";
import { observeActor, observeActorTree, readActorSnapshot, type KernelClient } from "@duya-ai/client-sdk/ws";
import {
  ACTOR_PROTOCOL_METADATA_KEY, ACTOR_TRAITS_METADATA_KEY,
  type CreateSessionInput, type OpenSessionHandle as SessionHandlePort,
  type SessionPort, type SessionPresentation, type SessionProjection, type SessionSummary,
  type ProcessJobSnapshot, type SessionMcpTarget, type WorkspaceReviewList, type WorkspaceReviewPatch, type WorkspaceReviewQuery,
} from "@duya/plugin/session";
import { rawPresentation } from "./projection.js";
import type {
  ActorRecord,
  ActorStatus,
  BudgetSpec,
  EnvironmentBinding,
  JsonValue,
  SecurityProfile,
  StateEntryRecord,
  SupervisionPolicy,
} from "@duya-ai/protocol";
import { SessionStore } from "./store.js";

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
    harnessName: actor.harness_spec?.type === "template" ? actor.harness_spec.name : undefined,
    protocol: extractActorProtocol(actor),
    traits: extractActorTraits(actor),
    status: actor.status,
    title: extractActorTitle(actor),
    workspace: envWs ?? (wsMount ? wsMount.host_path : null),
    environmentKind: actor.environment?.environment.kind ?? (wsMount ? "local" : undefined),
    cpSeq: actor.latest_cp_seq,
    parentActorId: actor.parent_actor_id,
    forkedFromActorId: actor.fork_source?.actor_id ?? null,
    createdAtMs: actor.created_at_ms,
    updatedAtMs: actor.updated_at_ms,
  };
}

export type { CreateSessionInput, SessionSummary } from "@duya/plugin/session";
export type OpenSessionHandle<S extends SessionProjection = SessionProjection> =
  Omit<SessionHandlePort<S>, "store" | "resync"> & {
    readonly store: SessionStore<S>;
    readonly keepAlive?: () => boolean;
    resync(nextClient?: KernelClient): Promise<void>;
  };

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

export class DuyaSessionClient<S extends SessionProjection = SessionProjection> {
  constructor(
    readonly kernel: KernelClient,
    private readonly presentation = rawPresentation as SessionPresentation<S>,
    private readonly presentationsByProtocol?: ReadonlyMap<string, SessionPresentation<S>>,
  ) {}

  withPresentation<T extends SessionProjection>(presentation: SessionPresentation<T>): DuyaSessionClient<T> {
    return new DuyaSessionClient(this.kernel, presentation);
  }

  /**
   * Returns a client that picks each session's projection from the Actor's
   * declared protocol, falling back to `fallback` for protocols with no
   * agent-supplied presentation.
   */
  withPresentationsByProtocol(
    presentations: ReadonlyMap<string, SessionPresentation<S>>,
    fallback: SessionPresentation<S> = this.presentation,
  ): DuyaSessionClient<S> {
    return new DuyaSessionClient(this.kernel, fallback, presentations);
  }

  private presentationFor(protocol: string | null): SessionPresentation<S> {
    if (!protocol || !this.presentationsByProtocol) return this.presentation;
    return this.presentationsByProtocol.get(protocol) ?? this.presentation;
  }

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


  async readWorkspaceArtifact(actorId: string, entryId: string, signal?: AbortSignal): Promise<Uint8Array> {
    let offset = 0;
    let etag: string | undefined;
    let bytes: Uint8Array | undefined;
    do {
      signal?.throwIfAborted();
      const result = await this.kernel.call("workspace.artifacts.read", { actor_id: actorId, entry_id: entryId, offset }) as {
        data: string; encoding: string; bytes_read: number; total_size: number; eof: boolean; etag: string;
      };
      signal?.throwIfAborted();
      if (result.encoding !== "base64" || typeof result.etag !== "string" ||
          !Number.isSafeInteger(result.total_size) || result.total_size < 0 || result.total_size > 16 * 1024 * 1024) {
        throw new Error("Invalid artifact payload");
      }
      if (!bytes) { bytes = new Uint8Array(result.total_size); etag = result.etag; }
      const part = atob(result.data);
      if (etag !== result.etag || bytes.length !== result.total_size || part.length !== result.bytes_read ||
          offset + part.length > bytes.length || result.eof !== (offset + part.length === bytes.length) ||
          (!result.eof && part.length === 0)) throw new Error("Artifact changed during preview");
      for (let index = 0; index < part.length; index++) bytes[offset + index] = part.charCodeAt(index);
      offset += part.length;
      if (result.eof) return bytes;
    } while (true);
  }

  async listWorkspaceReview(actorId: string, query: WorkspaceReviewQuery = {}): Promise<WorkspaceReviewList> {
    return await this.kernel.call("workspace.review.list", {
      actor_id: actorId, base: query.base ?? null, ignore_whitespace: query.ignoreWhitespace ?? false,
    }) as WorkspaceReviewList;
  }

  async readWorkspaceReview(actorId: string, path: string, query: WorkspaceReviewQuery = {}): Promise<WorkspaceReviewPatch> {
    return await this.kernel.call("workspace.review.diff", {
      actor_id: actorId, path, base: query.base ?? null, ignore_whitespace: query.ignoreWhitespace ?? false,
    }) as WorkspaceReviewPatch;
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

  async listEntries(
    actorId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<StateEntryRecord[]> {
    const res = await this.kernel.actors.entries({
      actor_id: actorId,
      after_seq: opts?.afterSeq ?? 0,
      limit: opts?.limit ?? 16,
    });
    return res.entries;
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

  async rewindSession(
    actorId: string,
    opts: { toCpSeq: number; expectedCheckpointSeq?: number; idempotencyKey?: string },
  ) {
    return this.kernel.actors.rewind({
      actor_id: actorId,
      to_cp_seq: opts.toCpSeq,
      ...(opts.expectedCheckpointSeq !== undefined ? { expected_checkpoint_seq: opts.expectedCheckpointSeq } : {}),
      idempotency_key: opts.idempotencyKey ?? makeIdempotencyKey("rewind"),
    });
  }

  async openSession(actorId: string): Promise<OpenSessionHandle<S>> {
    const initial = await readActorSnapshot(this.kernel, actorId);
    const { actor } = initial;
    const protocol = extractActorProtocol(actor);
    const traits = extractActorTraits(actor);
    const presentation = this.presentationFor(protocol);
    const store = new SessionStore(actorId, protocol, actor.status, traits, presentation);
    const observation = await observeActor(this.kernel, actorId, {
      onActor: actor => store.dispatch({ type: "actor_synced", actor }),
      onEntries: (reply, opts) => store.dispatch({ type: "entries_synced", reply, replace: opts?.replace }),
      onTraps: traps => {
        if (!store.getSnapshot().actorTree) store.dispatch({ type: "traps_synced", traps });
      },
      onEvent: event => store.dispatch({ type: "journal_event", event }),
      onDelta: push => store.dispatch({ type: "delta", push }),
      onEphemeral: push => store.dispatch({ type: "ephemeral", push }),
      onReconnect: () => store.dispatch({ type: "reconnected" }),
    }, { initial, replayJournal: presentation !== rawPresentation });

    let tree: Awaited<ReturnType<typeof observeActorTree>>;
    try {
      tree = await observeActorTree(this.kernel, actorId, {
        onSnapshot: snapshot => store.dispatch({ type: "actor_tree_synced", tree: snapshot }),
        onError: error => store.dispatch({ type: "actor_tree_error", error: error instanceof Error ? error.message : String(error) }),
      }, { initialActor: initial.actor, initialOpenTraps: initial.traps });
    } catch (error) {
      await observation.close().catch(() => {});
      throw error;
    }

    let olderRequest: Promise<void> | undefined;
    let closed = false;
    const loadOlderEntries = (): Promise<void> => {
      if (olderRequest) return olderRequest;
      const snapshot = store.getSnapshot();
      const first = snapshot.entries[0];
      const head = first?.parent_id;
      if (closed || !snapshot.hasOlderEntries || !head || first.entry_id === snapshot.baseEntryId) return Promise.resolve();
      olderRequest = (async () => {
        const page = await observation.client.actors.entries({ actor_id: actorId, head_entry_id: head, limit: 150 });
        if (closed || store.getSnapshot().entries[0]?.entry_id !== first.entry_id) return;
        if (page.entries.at(-1)?.entry_id !== head) throw new Error("The older conversation page could not be read");
        const oldest = page.entries[0];
        store.dispatch({ type: "older_entries_synced", entries: page.entries,
          hasOlderEntries: Boolean(oldest?.parent_id && oldest.entry_id !== page.base_entry_id) });
      })().finally(() => { olderRequest = undefined; });
      return olderRequest;
    };

    return {
      actorId,
      protocol,
      traits,
      store,
      get environment() { return observation.actor.environment ?? null; },
      async readMcpCallTargets(effectKeys) {
        if (closed || !effectKeys.length || effectKeys.length > 256) return {};
        const allowed = new Set(effectKeys);
        const observationClient = observation.client;
        const { effects } = await observationClient.effects.list(actorId);
        if (closed || observation.client !== observationClient) return {};
        return Object.fromEntries(effects.flatMap(effect => {
          if (effect.actor_id !== actorId || effect.action !== "call" || !allowed.has(effect.idempotency_key)) return [];
          const target = parseMcpResourceUri(effect.resource);
          return target?.kind === "tool" ? [[effect.idempotency_key, { server: target.serverId, tool: target.toolName } satisfies SessionMcpTarget] as const] : [];
        }));
      },
      processJobs: {
        read: async (jobId, afterSeq) => await observation.client.call("process.jobs.read", {
          actor_id: actorId, job_id: jobId, ...(afterSeq === undefined ? {} : { after_seq: afterSeq }),
        }) as ProcessJobSnapshot,
        cancel: async jobId => { await observation.client.call("process.jobs.cancel", { actor_id: actorId, job_id: jobId }); },
        detach: async jobId => {
          const state = await observation.client.call("process.jobs.detach", {
            actor_id: actorId, job_id: jobId,
          }) as { detached: boolean };
          if (!state.detached) throw new Error("The process finished before it could be moved to the background.");
        },
      },
      send: (payload: JsonValue, idempotencyKey?: string) =>
        observation.client.channels.send({
          actor_id: actorId,
          payload,
          priority: "normal",
          correlation_id: null,
          idempotency_key: idempotencyKey ?? makeIdempotencyKey("msg"),
        }),
      steer: (payload: JsonValue, idempotencyKey?: string) =>
        observation.client.channels.send({
          actor_id: actorId,
          payload,
          priority: "steer",
          correlation_id: null,
          idempotency_key: idempotencyKey ?? makeIdempotencyKey("steer"),
        }),
      respondInteraction: (id: string, value: JsonValue, cancelled?: boolean) => {
        const encode = this.presentation.interactionPayload;
        if (!encode) return Promise.reject(new Error("This session has no interaction codec"));
        return observation.client.channels.send({
          actor_id: actorId, payload: encode(id, value, cancelled), priority: "normal",
          correlation_id: null, idempotency_key: makeIdempotencyKey("interaction"),
        });
      },
      keepAlive: () => Boolean(this.presentation.keepAlive?.(store.getSnapshot())),
      cancel: observation.cancel,
      kill: observation.kill,
      readGrantPolicies: async () => {
        const client = observation.client;
        const [{ grants }, health] = await Promise.all([client.resources.grants(actorId), client.health()]);
        return { grants, editable: health.capabilities?.includes("grant-policy-update-v1") ?? false };
      },
      setGrantPolicies: policies => observation.client.resources.setGrantPolicies(actorId, policies),
      allowSelectedModel: async profileId => {
        if (store.getSnapshot().actor?.parent_actor_id !== null ||
            !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(profileId)) {
          throw new Error("Select a configured model on a root session.");
        }
        const client = observation.client;
        const resource = `/models/${profileId}`;
        const [{ grants }, { resources }] = await Promise.all([
          client.resources.grants(actorId), client.resources.list(resource),
        ]);
        if (!resources.some(row => row.resource === resource && row.action === "complete")) {
          throw new Error("This model profile is not mounted on the connected Kernel.");
        }
        const live = grants.filter(row => row.revoked_at_ms == null &&
          (row.expires_at_ms == null || row.expires_at_ms > Date.now()) &&
          (row.actions.includes("complete") || row.actions.includes("*")));
        const current = [resource, "/models/*", "*"].map(pattern =>
          live.filter(row => row.resource_pattern === pattern)).find(rows => rows.length);
        if (current?.some(row => row.policy === "deny")) throw new Error("This model is denied for the current session.");
        if (current) return;
        if (grants.some(row => row.resource_pattern === resource &&
          (row.actions.includes("complete") || row.actions.includes("*")) &&
          (row.revoked_at_ms != null || (row.expires_at_ms != null && row.expires_at_ms <= Date.now())))) {
          throw new Error("The previous model grant is no longer valid. Reauthorize it separately.");
        }
        await client.resources.grant(actorId, {
          resource_pattern: resource, actions: ["complete"], policy: "allow", expires_at_ms: null,
          constraints: {
            path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
            allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null,
            extra: { mainSessionModel: true },
          },
        });
      },
      approveTrap: async (trapId: string) => {
        const res = await observation.approve(trapId);
        await tree.sync();
        return res;
      },
      denyTrap: async (trapId: string) => {
        const res = await observation.deny(trapId);
        await tree.sync();
        return res;
      },
      fork: (opts?: { atCpSeq?: number | null }) =>
        observation.client.actors.fork({
          source_actor_id: actorId,
          at_cp_seq: opts?.atCpSeq ?? null,
          idempotency_key: makeIdempotencyKey("fork"),
        }),
      rewind: async (opts: { toCpSeq: number; expectedCheckpointSeq?: number; idempotencyKey?: string }) => {
        const reply = await observation.client.actors.rewind({
          actor_id: actorId,
          to_cp_seq: opts.toCpSeq,
          ...(opts.expectedCheckpointSeq !== undefined ? { expected_checkpoint_seq: opts.expectedCheckpointSeq } : {}),
          idempotency_key: opts.idempotencyKey ?? makeIdempotencyKey("rewind"),
        });
        await Promise.all([
          observation.syncActor(),
          observation.syncEntries({ replace: true }),
          tree.sync(),
        ]);
        return reply;
      },
      resync: async nextClient => {
        await observation.reconnect(nextClient);
        await tree.reconnect(nextClient);
      },
      syncEntries: observation.syncEntries,
      loadOlderEntries,
      syncTraps: tree.sync,
      close: async () => { closed = true; await Promise.all([observation.close(), tree.close()]); },
    };
  }
}

/** Expose session operations without the transport or writable projection store. */
export function sessionPort<S extends SessionProjection>(client: DuyaSessionClient<S>): SessionPort<S> {
  return {
    createSession: input => client.createSession(input),
    listSessionSummaries: options => client.listSessionSummaries(options),
    listEntries: (id, opts) => client.listEntries(id, opts),
    listWorkspaceFiles: (id, path, cursor) => client.listWorkspaceFiles(id, path, cursor),
    readWorkspaceFile: (id, path) => client.readWorkspaceFile(id, path),
    readWorkspaceArtifact: (id, entryId, signal) => client.readWorkspaceArtifact(id, entryId, signal),
    listWorkspaceReview: (id, query) => client.listWorkspaceReview(id, query),
    readWorkspaceReview: (id, path, query) => client.readWorkspaceReview(id, path, query),
    async openSession(actorId) {
      const handle = await client.openSession(actorId);
      return {
        ...handle,
        get environment() { return handle.environment; },
        store: {
          getSnapshot: handle.store.getSnapshot,
          subscribe: handle.store.subscribe,
          activity: () => handle.store.activity(),
          currentTurnId: () => handle.store.currentTurnId(),
          keepAlive: () => handle.store.keepAlive(),
          pendingInteractions: () => handle.store.pendingInteractions(),
        },
        resync: () => handle.resync(),
      };
    },
  };
}
