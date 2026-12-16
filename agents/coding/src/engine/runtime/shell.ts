import crypto from "node:crypto";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type {
  BootstrapReply,
  ChannelMessage,
  JsonValue,
  StateEntryDraft,
  StateEntryRecord,
  SyscallSpawnRequest,
  SyscallSpawnReply,
} from "@duya-ai/protocol";
import type { ResourceDiscoveryClient, VirtualFsClient } from "@duya-ai/harness-sdk";
import type {
  AlarmClient,
  AgentCommand,
  AttenuatedSpawnSpec,
  CommitPatch,
  CommitTurnResult,
  DraftEntryInput,
  EphemeralEvent,
  ExecutionStrategy,
  HarnessExtension,
  ParkOptions,
  ParkOutcome,
  ReadEntriesQuery,
  RuntimeHandle,
  TrapBarrierOptions,
} from "../extensions/types.js";
import type { CommonControlState, CommonPendingTrapRef } from "../../protocol.js";
import { createResourceDiscoveryClient, createTrapBarrier, createVirtualFsClient } from "@duya-ai/harness-sdk";
import { dispatchCommand, pendingCommandsEntry } from "./commands.js";

export interface RunHarnessShellOptions<TControl extends CommonControlState> {
  /** Idle receive timeout before attempting cooperative park (ms). Default: 30_000. */
  idleTimeoutMs?: number;
  /** Optional pre-fetched bootstrap reply (used by `runAgent`). */
  boot?: BootstrapReply;
  /** Immutable setup config exposed on `rt.config`. */
  config?: Readonly<Record<string, unknown>>;
  /** Extensions active for this actor lifecycle (provides `beforeCommit` hooks). */
  extensions?: HarnessExtension<TControl>[];
  commands?: AgentCommand<TControl>[];
  fs?: VirtualFsClient;
  resources?: ResourceDiscoveryClient;
  /** Observer sink for best-effort ephemeral events (`rt.emit`); never writes to SQLite. */
  onEphemeralEvent?: (event: EphemeralEvent) => void | Promise<void>;
  /** Optional hook to revoke superseded/zombie traps (`rt.cancelTraps`). */
  onCancelTraps?: (trapIds: ReadonlyArray<string>) => void | Promise<void>;
}

function buildDagDrafts(
  inputs: DraftEntryInput[] | undefined,
  currentHead: string | null,
): { drafts: StateEntryDraft[]; nextHead: string | null } {
  if (!inputs || inputs.length === 0) {
    return { drafts: [], nextHead: currentHead };
  }
  let head = currentHead;
  const drafts: StateEntryDraft[] = [];
  for (const item of inputs) {
    const entryId = item.entryId ?? `e_${crypto.randomUUID()}`;
    const parentId = item.parentId !== undefined ? item.parentId : head;
    drafts.push({
      entry_id: entryId,
      parent_id: parentId,
      kind: item.kind,
      data: item.data as JsonValue,
    });
    head = entryId;
  }
  return { drafts, nextHead: head };
}

function toEntryRecords(
  actorId: string,
  drafts: StateEntryDraft[],
  startSeq: number,
): StateEntryRecord[] {
  const now = Date.now();
  return drafts.map((d, i) => ({
    actor_id: actorId,
    entry_id: d.entry_id,
    entry_seq: startSeq + i + 1,
    parent_id: d.parent_id,
    kind: d.kind,
    data: d.data,
    created_at_ms: now,
  }));
}

function isCasConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "CAS_CONFLICT" ||
    code === "CHECKPOINT_CONFLICT" ||
    code === "CONFLICT"
  );
}

/**
 * Translates an ergonomic `AttenuatedSpawnSpec` into the Kernel Plan 9
 * `SyscallSpawnRequest` with defensive path validation.
 */
export function toSyscallSpawnRequest(spec: AttenuatedSpawnSpec): SyscallSpawnRequest {
  const mounts = spec.mounts.map((m) => {
    if (!m.fromParentPath.startsWith("/") || !m.asChildPath.startsWith("/")) {
      throw new Error(
        `Attenuated mount paths must be absolute virtual paths: ${m.fromParentPath} -> ${m.asChildPath}`,
      );
    }
    if (m.fromParentPath.includes("..") || m.asChildPath.includes("..")) {
      throw new Error(
        `Attenuated mount paths must not contain '..': ${m.fromParentPath} -> ${m.asChildPath}`,
      );
    }
    return {
      virtual_path: m.asChildPath,
      from_parent_path: m.fromParentPath,
      mode: m.mode,
    };
  });

  return {
    harness_template: spec.harnessTemplate,
    ...(spec.slot ? { slot: spec.slot } : {}),
    mounts,
    grants: [...spec.grants],
    budget: spec.budget ?? null,
    ...(spec.budgetRatioBps !== undefined ? { budget_ratio_bps: spec.budgetRatioBps } : {}),
    supervision: spec.supervision,
    metadata: spec.metadata ?? {},
    initial_message: spec.initialMessage ?? null,
    idempotency_key: spec.idempotencyKey,
  };
}

function sortShellExtensions<TControl extends CommonControlState>(
  extensions: ReadonlyArray<HarnessExtension<TControl>>,
): HarnessExtension<TControl>[] {
  return [...extensions].sort((a, b) => {
    const orderDiff = (a.order ?? 100) - (b.order ?? 100);
    return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
  });
}

/**
 * Shared Lifecycle Shell for all Duya harnesses.
 *
 * Strictly zero conversation/ReAct assumptions: owns bootstrap, causal DAG
 * checkpointing, selective inbox draining, best-effort ephemeral emission,
 * unresolved effect reconciliation, crash resume, and structured cooperative park.
 */
export async function runHarnessShell<TControl extends CommonControlState>(
  kernel: HarnessConnection,
  strategy: ExecutionStrategy<TControl>,
  options: RunHarnessShellOptions<TControl> = {},
): Promise<void> {
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const boot = options.boot ?? (await kernel.bootstrap());
  const config: Readonly<Record<string, unknown>> = Object.freeze({ ...(options.config ?? {}) });
  const extensions = sortShellExtensions(options.extensions ?? []);
  const fs = options.fs ?? createVirtualFsClient(kernel);
  const resources = options.resources ?? createResourceDiscoveryClient(kernel);

  let cpSeq = boot.checkpoint?.cp_seq ?? 0;
  let headEntryId = boot.checkpoint?.head_entry_id ?? null;
  let baseEntryId = boot.checkpoint?.base_entry_id ?? null;
  let state: TControl =
    boot.checkpoint?.control_state &&
    typeof boot.checkpoint.control_state === "object" &&
    !Array.isArray(boot.checkpoint.control_state)
      ? (boot.checkpoint.control_state as unknown as TControl)
      : strategy.initialState();

  const entries: StateEntryRecord[] = [...boot.entries];
  const entriesById = new Map<string, StateEntryRecord>();
  for (const entry of entries) {
    entriesById.set(entry.entry_id, entry);
  }
  let localEntrySeq = entries.reduce(
    (max, e) => (e.actor_id === kernel.actorId && e.entry_seq > max ? e.entry_seq : max),
    0,
  );
  const pendingQueue: ChannelMessage[] = [];
  let pendingCommandCatalog: DraftEntryInput | null = null;
  let exited = false;

  function takePendingCommandCatalog(hasExplicitHead: boolean): DraftEntryInput | null {
    if (!pendingCommandCatalog || hasExplicitHead) return null;
    const entry = pendingCommandCatalog;
    pendingCommandCatalog = null;
    return entry;
  }

  function appendLocalEntries(drafts: StateEntryDraft[], nextHead: string | null): void {
    if (drafts.length > 0) {
      const appended = toEntryRecords(kernel.actorId, drafts, localEntrySeq);
      localEntrySeq += appended.length;
      for (const rec of appended) {
        entries.push(rec);
        entriesById.set(rec.entry_id, rec);
      }
      headEntryId = nextHead;
    }
  }

  async function applyBeforeCommitHooks(
    inputs: DraftEntryInput[] | undefined,
    rt: RuntimeHandle<TControl>,
  ): Promise<DraftEntryInput[]> {
    if (!inputs || inputs.length === 0) return [];
    let current = inputs;
    for (const ext of extensions) {
      if (ext.hooks?.beforeCommit) {
        current = await ext.hooks.beforeCommit(current, rt);
      }
    }
    return current;
  }

  const alarms: AlarmClient = {
    async schedule(key, trigger, payload = null) {
      if (typeof kernel.scheduleAlarm !== "function") {
        throw new Error("Kernel connection does not support alarm.schedule");
      }
      return kernel.scheduleAlarm({ key, trigger, payload });
    },
    async cancel(key) {
      if (typeof kernel.cancelAlarm !== "function") {
        throw new Error("Kernel connection does not support alarm.cancel");
      }
      return kernel.cancelAlarm(key);
    },
    async list() {
      if (typeof kernel.listAlarms !== "function") {
        throw new Error("Kernel connection does not support alarm.list");
      }
      return kernel.listAlarms();
    },
  };

  const rt: RuntimeHandle<TControl> = {
    actorId: kernel.actorId,
    config,
    kernel,
    get abortSignal() {
      return kernel.abortSignal;
    },
    fs,
    resources,
    alarms,
    get state() {
      return state;
    },
    get checkpointSeq() {
      return cpSeq;
    },
    get entries() {
      return entries;
    },
    get headEntryId() {
      return headEntryId;
    },
    get baseEntryId() {
      return baseEntryId;
    },
    mounts: boot.mounts,
    workspace: boot.workspace ?? null,
    extensions,

    async readEntries(query: ReadEntriesQuery = {}): Promise<ReadonlyArray<StateEntryRecord>> {
      const startId = query.fromEntryId !== undefined ? query.fromEntryId : headEntryId;
      const limit = query.limit !== undefined && query.limit >= 0 ? query.limit : Number.POSITIVE_INFINITY;
      if (limit === 0) return [];

      // If no head exists or startId is absent from the causal map, fall back to linear slice.
      if (!startId || !entriesById.has(startId)) {
        if (!query.stopAtEntryId) {
          return Number.isFinite(limit) ? entries.slice(-limit) : [...entries];
        }
        const stopIdx = entries.findIndex((e) => e.entry_id === query.stopAtEntryId);
        const sliced = stopIdx >= 0 ? entries.slice(stopIdx) : [...entries];
        return Number.isFinite(limit) ? sliced.slice(-limit) : sliced;
      }

      const chainReversed: StateEntryRecord[] = [];
      const visited = new Set<string>();
      let cursor: string | null = startId;
      while (cursor && chainReversed.length < limit) {
        if (visited.has(cursor)) break;
        visited.add(cursor);
        const rec = entriesById.get(cursor);
        if (!rec) break;
        chainReversed.push(rec);
        if (query.stopAtEntryId && rec.entry_id === query.stopAtEntryId) {
          break;
        }
        cursor = rec.parent_id;
      }
      chainReversed.reverse();
      return chainReversed;
    },

    async drainInbox(
      predicate?: (msg: ChannelMessage) => boolean,
      options?: { includeReady?: boolean; maxReady?: number },
    ): Promise<ChannelMessage[]> {
      // Pull any queued high-priority steers from Kernel into local buffer first.
      const polled = await kernel.pollSteer();
      if (polled.length > 0) {
        pendingQueue.push(...polled);
      }

      if (options?.includeReady && predicate) {
        if (typeof options.maxReady === "number" && options.maxReady > 0) {
          // Bounded non-blocking batch probe to coalesce already-queued inbox items.
          for (let i = 0; i < options.maxReady; i++) {
            const ready = await kernel.receive({ timeoutMs: 0 });
            if (!ready) break;
            pendingQueue.push(ready);
            if (ready.priority === "steer" || (ready.priority !== "normal" && !predicate(ready))) break;
          }
        } else if (!pendingQueue.some(predicate)) {
          // Bounded non-blocking probes. Preserve unmatched messages for normal dispatch.
          for (let i = 0; i < 4; i++) {
            const ready = await kernel.receive({ timeoutMs: 0 });
            if (!ready) break;
            pendingQueue.push(ready);
            if (predicate(ready) || ready.priority !== "normal") break;
          }
        }
      }
      if (!predicate) {
        return pendingQueue.splice(0, pendingQueue.length);
      }

      const matched: ChannelMessage[] = [];
      const remaining: ChannelMessage[] = [];
      for (const item of pendingQueue) {
        if (predicate(item)) matched.push(item);
        else remaining.push(item);
      }
      pendingQueue.length = 0;
      pendingQueue.push(...remaining);
      return matched;
    },

    drainSteers(): Promise<ChannelMessage[]> {
      return this.drainInbox((item) => item.priority === "steer");
    },

    async commit(patch: CommitPatch<TControl>): Promise<CommitTurnResult> {
      if (patch.expectedHeadId !== undefined && patch.expectedHeadId !== headEntryId) {
        throw Object.assign(
          new Error(
            `Optimistic head mismatch: expected ${String(patch.expectedHeadId)}, actual ${String(headEntryId)}`,
          ),
          { code: "CAS_CONFLICT" },
        );
      }
      const nextState = patch.controlState ?? state;
      const commandCatalog = takePendingCommandCatalog(patch.headEntryId !== undefined);
      const hookedDrafts = await applyBeforeCommitHooks(
        commandCatalog ? [commandCatalog, ...(patch.appendEntries ?? [])] : patch.appendEntries,
        rt,
      );
      const { drafts, nextHead: chainedHead } = buildDagDrafts(hookedDrafts, headEntryId);
      const resolvedHead = patch.headEntryId !== undefined ? patch.headEntryId : chainedHead;
      const shouldSendHead = drafts.length > 0 || patch.headEntryId !== undefined;

      let res;
      try {
        res = await kernel.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: nextState as unknown as JsonValue,
          appendEntries: drafts,
          ...(shouldSendHead ? { headEntryId: resolvedHead } : {}),
          ...(patch.baseEntryId !== undefined ? { baseEntryId: patch.baseEntryId } : {}),
          ackedSeqs: patch.ackedSeqs ?? [],
          events: patch.events ?? [],
          terminal: Boolean(patch.terminal),
          ...(patch.terminalResult !== undefined ? { terminalResult: patch.terminalResult } : {}),
        });
      } catch (err) {
        if (commandCatalog && !pendingCommandCatalog) pendingCommandCatalog = commandCatalog;
        throw err;
      }
      cpSeq = res.cp_seq;
      state = nextState;
      if (patch.baseEntryId !== undefined) {
        baseEntryId = patch.baseEntryId;
      }
      appendLocalEntries(drafts, resolvedHead);
      if (drafts.length === 0 && patch.headEntryId !== undefined) {
        headEntryId = resolvedHead;
      }
      if (patch.terminal) {
        exited = true;
        await kernel.close();
      }
      return {
        cpSeq,
        journalSeq: res.journal_seq,
        headEntryId,
        baseEntryId,
        entryIds: drafts.map((d) => d.entry_id),
      };
    },

    commitTurn(patch: CommitPatch<TControl>): Promise<CommitTurnResult> {
      return this.commit(patch);
    },

    async exitNormally(reason) {
      const result = await kernel.exit({ expectedCheckpointSeq: cpSeq, reason });
      cpSeq = result.cp_seq;
      exited = true;
      await kernel.close();
    },

    async emit(event: EphemeralEvent): Promise<void> {
      if (typeof kernel.emit === "function") {
        await kernel.emit({
          topic: event.topic,
          correlationId: event.correlationId ?? null,
          coalesce: Boolean(event.coalesce),
          payload: event.payload,
        });
      }
      if (options.onEphemeralEvent) {
        await options.onEphemeralEvent(event);
      }
    },

    async parkWithOutcome(parkOptions: ParkOptions<TControl> = {}): Promise<ParkOutcome> {
      const patch = parkOptions.patch ?? {};
      if (patch.expectedHeadId !== undefined && patch.expectedHeadId !== headEntryId) {
        return { status: "cas_conflict" };
      }

      const nextState = patch.controlState ?? state;
      const commandCatalog = takePendingCommandCatalog(patch.headEntryId !== undefined);
      const hookedDrafts = await applyBeforeCommitHooks(
        commandCatalog ? [commandCatalog, ...(patch.appendEntries ?? [])] : patch.appendEntries,
        rt,
      );
      const { drafts, nextHead: chainedHead } = buildDagDrafts(hookedDrafts, headEntryId);
      const resolvedHead = patch.headEntryId !== undefined ? patch.headEntryId : chainedHead;
      const shouldSendHead = drafts.length > 0 || patch.headEntryId !== undefined;

      try {
        const input = {
          expectedCheckpointSeq: cpSeq,
          controlState: nextState as unknown as JsonValue,
          appendEntries: drafts,
          ...(shouldSendHead ? { headEntryId: resolvedHead } : {}),
          ...(patch.baseEntryId !== undefined ? { baseEntryId: patch.baseEntryId } : {}),
          ackedSeqs: patch.ackedSeqs ?? [],
          ...(parkOptions.wakeAtMs !== undefined ? { wakeAtMs: parkOptions.wakeAtMs } : {}),
          ...(parkOptions.waitTraps !== undefined ? { waitTraps: parkOptions.waitTraps } : {}),
          reason: parkOptions.reason ?? "idle",
        };
        const child = parkOptions.waitForChild;
        const waited = child ? await kernel.actors.wait({
          childActorIds: [child.actorId], mode: "all", correlationId: child.correlationId, park: input,
        }) : undefined;
        const res = waited ? {
          cp_seq: waited.cp_seq, parked: waited.status === "parked",
          next_messages: waited.status === "interrupted" ? waited.next_messages : [],
        } : await kernel.park(input);

        cpSeq = res.cp_seq;
        state = nextState;
        if (patch.baseEntryId !== undefined) {
          baseEntryId = patch.baseEntryId;
        }
        appendLocalEntries(drafts, resolvedHead);
        if (drafts.length === 0 && patch.headEntryId !== undefined) {
          headEntryId = resolvedHead;
        }
        if (res.parked) {
          exited = true;
          await kernel.close();
          return { status: "parked" };
        }
        const raced = res.next_messages ?? [];
        if (raced.length > 0) {
          pendingQueue.push(...raced);
        }
        return {
          status: "inbox_non_empty",
          unreadCount: raced.length,
          messages: raced,
        };
      } catch (err) {
        if (commandCatalog && !pendingCommandCatalog) pendingCommandCatalog = commandCatalog;
        if (isCasConflictError(err)) {
          return { status: "cas_conflict" };
        }
        throw err;
      }
    },

    async parkForActors(actorOptions) {
      const patch = actorOptions.patch ?? {};
      if (patch.expectedHeadId !== undefined && patch.expectedHeadId !== headEntryId) {
        throw Object.assign(new Error("Optimistic head mismatch"), { code: "CAS_CONFLICT" });
      }
      const nextState = patch.controlState ?? state;
      const hookedDrafts = await applyBeforeCommitHooks(patch.appendEntries, rt);
      const { drafts, nextHead: chainedHead } = buildDagDrafts(hookedDrafts, headEntryId);
      const resolvedHead = patch.headEntryId !== undefined ? patch.headEntryId : chainedHead;
      const res = await kernel.actors.wait({
        childActorIds: actorOptions.childActorIds,
        mode: actorOptions.mode,
        correlationId: actorOptions.correlationId,
        messageCorrelations: actorOptions.messageCorrelations,
        park: {
          expectedCheckpointSeq: cpSeq,
          controlState: nextState as unknown as JsonValue,
          appendEntries: drafts,
          ...(drafts.length > 0 || patch.headEntryId !== undefined ? { headEntryId: resolvedHead } : {}),
          ...(patch.baseEntryId !== undefined ? { baseEntryId: patch.baseEntryId } : {}),
          ackedSeqs: patch.ackedSeqs ?? [],
          reason: "waiting_for_actors",
        },
      });
      cpSeq = res.cp_seq;
      state = nextState;
      if (patch.baseEntryId !== undefined) baseEntryId = patch.baseEntryId;
      appendLocalEntries(drafts, resolvedHead);
      if (drafts.length === 0 && patch.headEntryId !== undefined) headEntryId = resolvedHead;
      if (res.status === "parked") {
        exited = true;
        await kernel.close();
      } else if (res.status === "interrupted") {
        pendingQueue.push(...res.next_messages);
      }
      return res;
    },

    async parkForTraps(
      traps: ReadonlyArray<CommonPendingTrapRef>,
      trapOptions: TrapBarrierOptions<TControl>,
    ): Promise<ParkOutcome> {
      if (traps.length === 0) {
        return { status: "traps_already_settled" };
      }
      const trapIds = traps.map((t) => t.trapId);
      await this.emit({
        topic: "traps.pending",
        payload: {
          mode: trapOptions.mode,
          trapIds,
        },
      });
      const outcome = await this.parkWithOutcome({
        reason: trapOptions.reason ?? (traps.length === 1 ? "awaiting_trap" : "awaiting_traps"),
        patch: trapOptions.patch,
        waitTraps: createTrapBarrier(trapIds, trapOptions.mode),
      });
      if (outcome.status === "inbox_non_empty" && outcome.unreadCount === 0) {
        return { status: "traps_already_settled" };
      }
      return outcome;
    },

    async cancelTraps(trapIds: ReadonlyArray<string>): Promise<void> {
      if (trapIds.length === 0) return;
      if (typeof kernel.cancelTraps === "function") {
        await kernel.cancelTraps([...trapIds]);
      }
      if (options.onCancelTraps) {
        await options.onCancelTraps(trapIds);
      }
      await this.emit({
        topic: "traps.cancelled",
        payload: { trapIds: [...trapIds] },
      });
    },

    async park(reason: string, patch: CommitPatch<TControl> = {}): Promise<boolean> {
      const outcome = await this.parkWithOutcome({ reason, patch });
      return outcome.status === "parked";
    },

    async parkForTrap(patch: CommitPatch<TControl>): Promise<boolean> {
      const outcome = await this.parkWithOutcome({ reason: "awaiting_trap", patch });
      return outcome.status === "parked";
    },

    async spawnAttenuated(spec: AttenuatedSpawnSpec): Promise<{ actorId: string }> {
      const reply = await kernel.spawn(toSyscallSpawnRequest(spec));
      return { actorId: reply.child_actor_id };
    },

    spawn(input: SyscallSpawnRequest): Promise<SyscallSpawnReply> {
      return kernel.spawn(input);
    },

    send(input: {
      target_actor_id: string;
      payload: JsonValue;
      idempotency_key: string;
    }): Promise<{ seq: number }> {
      return kernel.send(input);
    },
  };

  const commands = options.commands ?? [];
  const handleMessage = async (msg: ChannelMessage) => {
    if (!(await dispatchCommand(msg, rt, commands))) await strategy.onMessage(msg, rt);
  };

  try {
    if (boot.unresolved_effects.length > 0) {
      await strategy.onUnresolvedEffects?.(boot.unresolved_effects, rt);
    }
    if (!exited && options.commands !== undefined) {
      pendingCommandCatalog = pendingCommandsEntry(entries, commands);
    }
    if (!exited && strategy.onResume) {
      await strategy.onResume(rt);
    }

    while (!exited) {
      if (pendingQueue.length > 0) {
        const nextMsg = pendingQueue.shift()!;
        await handleMessage(nextMsg);
        continue;
      }

      const steers = await kernel.pollSteer();
      if (steers.length > 0) {
        pendingQueue.push(...steers);
        continue;
      }

      if (strategy.hasIdleWork?.(rt) && strategy.runIdleWork) {
        const inboxStillEmpty = async () => {
          const steers = await kernel.pollSteer();
          if (steers.length) pendingQueue.push(...steers);
          const ready = await kernel.receive({ timeoutMs: 0 });
          if (ready) pendingQueue.push(ready);
          return pendingQueue.length === 0;
        };
        if (!await inboxStillEmpty()) continue;
        const ran = await strategy.runIdleWork(rt, inboxStillEmpty);
        if (ran || pendingQueue.length || exited) continue;
      }

      const msg = await kernel.receive({ timeoutMs: idleTimeoutMs });
      if (msg) {
        await handleMessage(msg);
        continue;
      }

      await strategy.onBeforeIdlePark?.(rt);
      const outcome = await rt.parkWithOutcome({ reason: "idle" });
      if (outcome.status === "parked") return;
    }
  } finally {
    for (const ext of extensions) {
      if (!ext.dispose) continue;
      try {
        await ext.dispose();
      } catch {
        // Best-effort extension cleanup so all extensions get disposed.
      }
    }
  }
}
