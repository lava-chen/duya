import crypto from "node:crypto";
import type { HarnessConnection } from "@duya/harness-sdk";
import type {
  BootstrapReply,
  ChannelMessage,
  JsonValue,
  StateEntryDraft,
  StateEntryRecord,
  SyscallSpawnRequest,
} from "@duya/protocol";
import type {
  CommitPatch,
  CommitTurnResult,
  DraftEntryInput,
  ExecutionStrategy,
  HarnessExtension,
  ResourceDiscoveryClient,
  RuntimeHandle,
  VirtualFsClient,
} from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";
import { createResourceDiscoveryClient, createVirtualFsClient } from "./fs-client.js";
import { reconcileUnresolvedEffects } from "./recovery.js";

export interface RunHarnessShellOptions<TControl extends CommonControlState> {
  /** Idle receive timeout before attempting cooperative park (ms). Default: 30_000. */
  idleTimeoutMs?: number;
  /** Optional pre-fetched bootstrap reply (used by `runAgent`). */
  boot?: BootstrapReply;
  /** Extensions active for this actor lifecycle (provides `beforeCommit` hooks). */
  extensions?: HarnessExtension<TControl>[];
  fs?: VirtualFsClient;
  resources?: ResourceDiscoveryClient;
}

function buildChainedDrafts(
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
    drafts.push({
      entry_id: entryId,
      parent_id: head,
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

/**
 * Shared Lifecycle Shell for all Duya harnesses.
 *
 * Strictly zero conversation/ReAct assumptions: owns bootstrap, unresolved effect
 * reconciliation, crash resume, steer queue draining, `beforeCommit` hooks, and
 * cooperative `park(false)` `next_messages` re-queuing (R1).
 */
export async function runHarnessShell<TControl extends CommonControlState>(
  kernel: HarnessConnection,
  strategy: ExecutionStrategy<TControl>,
  options: RunHarnessShellOptions<TControl> = {},
): Promise<void> {
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const boot = options.boot ?? (await kernel.bootstrap());
  const extensions = options.extensions ?? [];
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
  let localEntrySeq = entries.reduce(
    (max, e) => (e.actor_id === kernel.actorId && e.entry_seq > max ? e.entry_seq : max),
    0,
  );
  const pendingQueue: ChannelMessage[] = [];
  let exited = false;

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

  const rt: RuntimeHandle<TControl> = {
    actorId: kernel.actorId,
    kernel,
    fs,
    resources,
    get state() {
      return state;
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
    extensions,

    async drainSteers(): Promise<ChannelMessage[]> {
      const steers: ChannelMessage[] = [];
      if (pendingQueue.length > 0) {
        const remaining: ChannelMessage[] = [];
        for (const item of pendingQueue) {
          if (item.priority === "steer") steers.push(item);
          else remaining.push(item);
        }
        pendingQueue.length = 0;
        pendingQueue.push(...remaining);
      }
      const polled = await kernel.pollSteer();
      if (polled.length > 0) steers.push(...polled);
      return steers;
    },

    async commitTurn(patch: CommitPatch<TControl>): Promise<CommitTurnResult> {
      const nextState = patch.controlState ?? state;
      const hookedDrafts = await applyBeforeCommitHooks(patch.appendEntries, rt);
      const { drafts, nextHead } = buildChainedDrafts(hookedDrafts, headEntryId);
      const res = await kernel.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: nextState as unknown as JsonValue,
        appendEntries: drafts,
        ...(drafts.length > 0 ? { headEntryId: nextHead } : {}),
        ...(patch.baseEntryId !== undefined ? { baseEntryId: patch.baseEntryId } : {}),
        ackedSeqs: patch.ackedSeqs ?? [],
        events: patch.events ?? [],
        terminal: Boolean(patch.terminal),
      });
      cpSeq = res.cp_seq;
      state = nextState;
      if (patch.baseEntryId !== undefined) {
        baseEntryId = patch.baseEntryId;
      }
      if (drafts.length > 0) {
        const appended = toEntryRecords(kernel.actorId, drafts, localEntrySeq);
        localEntrySeq += appended.length;
        entries.push(...appended);
        headEntryId = nextHead;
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

    async park(reason: string, patch: CommitPatch<TControl> = {}): Promise<boolean> {
      const nextState = patch.controlState ?? state;
      const hookedDrafts = await applyBeforeCommitHooks(patch.appendEntries, rt);
      const { drafts, nextHead } = buildChainedDrafts(hookedDrafts, headEntryId);
      const res = await kernel.park({
        expectedCheckpointSeq: cpSeq,
        controlState: nextState as unknown as JsonValue,
        appendEntries: drafts,
        ...(drafts.length > 0 ? { headEntryId: nextHead } : {}),
        ...(patch.baseEntryId !== undefined ? { baseEntryId: patch.baseEntryId } : {}),
        ackedSeqs: patch.ackedSeqs ?? [],
        reason,
      });
      cpSeq = res.cp_seq;
      state = nextState;
      if (patch.baseEntryId !== undefined) {
        baseEntryId = patch.baseEntryId;
      }
      if (drafts.length > 0) {
        const appended = toEntryRecords(kernel.actorId, drafts, localEntrySeq);
        localEntrySeq += appended.length;
        entries.push(...appended);
        headEntryId = nextHead;
      }
      if (res.parked) {
        exited = true;
        await kernel.close();
        return true;
      }
      if (res.next_messages && res.next_messages.length > 0) {
        pendingQueue.push(...res.next_messages);
      }
      return false;
    },

    parkForTrap(patch: CommitPatch<TControl>): Promise<boolean> {
      return this.park("awaiting_trap", patch);
    },

    spawn(input: SyscallSpawnRequest): Promise<{ actor_id: string }> {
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

  if (boot.unresolved_effects.length > 0) {
    await reconcileUnresolvedEffects(boot.unresolved_effects, rt, strategy);
  }
  if (!exited && strategy.onResume) {
    await strategy.onResume(rt);
  }

  while (!exited) {
    if (pendingQueue.length > 0) {
      const nextMsg = pendingQueue.shift()!;
      await strategy.onMessage(nextMsg, rt);
      continue;
    }

    const steers = await kernel.pollSteer();
    if (steers.length > 0) {
      pendingQueue.push(...steers);
      continue;
    }

    const msg = await kernel.receive({ timeoutMs: idleTimeoutMs });
    if (msg) {
      await strategy.onMessage(msg, rt);
      continue;
    }

    const parked = await rt.park("idle");
    if (parked) return;
  }
}
