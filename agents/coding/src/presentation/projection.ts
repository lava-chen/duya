import { isModelStreamDelta } from "@duya/ai/schema";
import type {
  EphemeralCallState, EphemeralToolCall, KernelDeltaPush, KernelEphemeralPush, ProjectionAction,
  SessionProjection as KernelSessionProjection, SessionPresentation,
} from "@duya/plugin/session";
import { applyUiSlotPush } from "@duya/plugin/session";
import {
  AGENT_COMMAND_COMPLETED_EVENT,
  CODING_PERMISSION_STATE_ENTRY,
  extractSourceCallId,
  isInteractionRequestedEntry,
  parseCodingPermissionState,
  UI_EVENTS,
  type CodingPermissionState,
  type CodingTurnStateEntry,
  type PendingInteraction,
  type UiNotifyPayload,
  type UiWidgetPayload,
} from "../protocol.js";
import { CONVERSATION_EVENTS } from "../wire/conversation.js";
import { isCodingTurnState, isTurnActive } from "../turn-state.js";
import type { TurnStatus } from "../protocol.js";
import type {
  ActorRecord,
  ActorStatus,
  ClientListActorEntriesReply,
  JournalEvent,
  StateEntryRecord,
  TrapRecord,
} from "@duya-ai/protocol";

import { latestRequestContext } from "./context-usage.js";

const MAX_NOTIFICATIONS = 20;

export type { EphemeralCallState, EphemeralToolCall };

export interface SessionNotification extends UiNotifyPayload {
  seq: number;
}

export interface SessionProjection extends KernelSessionProjection {
  /** True while the actor is actively processing a turn (used to switch Send -> Steer). */
  running: boolean;
  turnId: string | null;
  turnStatus: TurnStatus;
  /** Legacy histories need journal projection until their first durable turn record. */
  durableTurnSeen?: boolean;
  ephemeralByCallId: Record<string, EphemeralCallState>;
  unknownCallIds?: readonly string[];
  widgetsByKey: Record<string, UiWidgetPayload>;
  statusesByKey: Record<string, string>;
  notifications: ReadonlyArray<SessionNotification>;
  nextNotifySeq: number;
  pendingInteraction: PendingInteraction | null;
  backgroundInteraction?: PendingInteraction | null;
  permissionState?: CodingPermissionState;
}

export function isSessionRunning(proj: SessionProjection): boolean {
  return isTurnActive(proj.turnStatus);
}

export function createInitialProjection(
  actorId: string,
  protocol: string | null,
  status: ActorStatus = "CREATED",
  traits: string[] = [],
): SessionProjection {
  return {
    actorId,
    protocol,
    traits,
    status,
    actor: null,
    running: false,
    turnId: null,
    turnStatus: "idle",
    cpSeq: 0,
    headEntryId: null,
    actorLastEntrySeq: 0,
    lastJournalSeq: 0,
    entries: [],
    ephemeralByCallId: {},
    pendingTraps: [],
    widgetsByKey: {},
    statusesByKey: {},
    notifications: [],
    nextNotifySeq: 1,
    pendingInteraction: null,
  };
}

function isProcessDelta(
  data: unknown,
): data is { stream: "stdout" | "stderr"; chunk: string } {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return (
    (obj.stream === "stdout" || obj.stream === "stderr") &&
    typeof obj.chunk === "string"
  );
}

function applyDelta(
  state: SessionProjection,
  push: KernelDeltaPush,
): SessionProjection {
  if (push.actor_id === state.actorId && state.unknownCallIds?.includes(push.call_id)) return state;
  const prev = state.ephemeralByCallId[push.call_id] ?? {
    callId: push.call_id,
    actorId: push.actor_id,
    kind: "raw" as const,
    text: "",
    thinking: "",
    toolCalls: {},
    stdout: "",
    stderr: "",
    rawChunks: [],
    lastChunkIndex: -1,
  };

  if (push.chunk_index <= prev.lastChunkIndex) {
    return state;
  }

  let next: EphemeralCallState = { ...prev, lastChunkIndex: push.chunk_index };
  if (isProcessDelta(push.data)) {
    next.kind = "process";
    if (push.data.stream === "stdout") {
      next.stdout = prev.stdout + push.data.chunk;
    } else {
      next.stderr = prev.stderr + push.data.chunk;
    }
  } else if (isModelStreamDelta(push.data)) {
    next.kind = "model";
    const d = push.data;
    if (d.type === "text_delta") {
      next.text = prev.text + d.text;
      const order = prev.displayOrder ?? [];
      const last = order.at(-1);
      next.displayOrder = last?.kind === "text"
        ? [...order.slice(0, -1), { kind: "text", text: last.text + d.text }]
        : [...order, { kind: "text", text: d.text }];
    } else if (d.type === "thinking_delta") {
      next.thinking = prev.thinking + d.text;
    } else if (d.type === "tool_call_delta") {
      const existing = prev.toolCalls[d.toolCallId] ?? {
        id: d.toolCallId,
        name: d.name ?? "",
        argsText: "",
      };
      next = {
        ...next,
        ...(Object.hasOwn(prev.toolCalls, d.toolCallId) ? {} : {
          displayOrder: [...(prev.displayOrder ?? []), { kind: "tool" as const, id: d.toolCallId }],
        }),
        toolCalls: {
          ...prev.toolCalls,
          [d.toolCallId]: {
            id: d.toolCallId,
            name: d.name ?? existing.name,
            argsText: existing.argsText + d.argsDelta,
          },
        },
      };
    }
    // signature_delta is internal verification metadata; nothing to render.
  } else {
    next = {
      ...next,
      kind: prev.kind === "raw" ? "raw" : prev.kind,
      rawChunks: [...prev.rawChunks, push.data],
    };
  }

  return {
    ...state,
    running: true,
    ephemeralByCallId: {
      ...state.ephemeralByCallId,
      [push.call_id]: next,
    },
  };
}

interface EntryIdChain {
  ids: Map<string, number>;
  tip: readonly StateEntryRecord[];
}

// Track append-only entry IDs and highest seen turn_state seq per projection chain
// so incremental syncs stay O(delta) without mutating snapshots on divergent branches.
const entryIdIndex = new WeakMap<readonly StateEntryRecord[], EntryIdChain>();
const turnEntrySeqIndex = new WeakMap<readonly StateEntryRecord[], number>();

function applyEntriesSynced(
  state: SessionProjection,
  reply: ClientListActorEntriesReply,
  replace = false,
): SessionProjection {
  if (
    !replace &&
    reply.entries.length === 0 &&
    reply.cp_seq <= state.cpSeq &&
    reply.actor_last_entry_seq <= state.actorLastEntrySeq &&
    (reply.head_entry_id ?? state.headEntryId) === state.headEntryId
  ) {
    return state;
  }

  let chain: EntryIdChain;
  let newEntries: StateEntryRecord[];
  if (replace) {
    const ids = new Map<string, number>();
    newEntries = [];
    for (const entry of reply.entries) {
      if (!ids.has(entry.entry_id)) {
        ids.set(entry.entry_id, newEntries.length);
        newEntries.push(entry);
      }
    }
    chain = { ids, tip: newEntries };
  } else {
    const existing = entryIdIndex.get(state.entries);
    if (existing && existing.tip === state.entries) {
      chain = existing;
    } else {
      const ids = new Map<string, number>();
      for (let i = 0; i < state.entries.length; i++) {
        ids.set(state.entries[i]!.entry_id, i);
      }
      chain = { ids, tip: state.entries };
      entryIdIndex.set(state.entries, chain);
    }
    newEntries = [];
    for (const entry of reply.entries) {
      if (!chain.ids.has(entry.entry_id)) {
        chain.ids.set(entry.entry_id, state.entries.length + newEntries.length);
        newEntries.push(entry);
      }
    }
  }

  const merged = replace
    ? newEntries
    : (newEntries.length > 0 ? [...state.entries, ...newEntries] : state.entries);
  if (replace || newEntries.length > 0) {
    chain.tip = merged;
    entryIdIndex.set(merged, chain);
  }

  let nextEphemeral = replace ? {} : state.ephemeralByCallId;
  let copied = false;
  if (!replace) {
    for (const entry of reply.entries) {
      const sourceCallId = extractSourceCallId(entry.data);
      if (sourceCallId && sourceCallId in nextEphemeral) {
        if (!copied) {
          nextEphemeral = { ...nextEphemeral };
          copied = true;
        }
        delete nextEphemeral[sourceCallId];
      }
    }
  }

  let prevTurnSeq = -Infinity;
  if (!replace) {
    const cachedTurnSeq = turnEntrySeqIndex.get(state.entries);
    if (cachedTurnSeq !== undefined) {
      prevTurnSeq = cachedTurnSeq;
    } else if (state.entries.length > 0) {
      for (const entry of state.entries) {
        if (entry.actor_id === state.actorId && entry.kind === "coding.turn_state" && isCodingTurnState(entry.data)) {
          if (entry.entry_seq > prevTurnSeq) prevTurnSeq = entry.entry_seq;
        }
      }
    }
  }

  let nextTurnSeq = prevTurnSeq;
  let turn: CodingTurnStateEntry | undefined;
  const deltaEntries = replace ? merged : newEntries;
  for (const entry of deltaEntries) {
    if (
      entry.actor_id === state.actorId &&
      entry.kind === "coding.turn_state" &&
      isCodingTurnState(entry.data) &&
      entry.entry_seq >= nextTurnSeq
    ) {
      nextTurnSeq = entry.entry_seq;
      turn = entry.data;
    }
  }
  if (replace || merged !== state.entries || !turnEntrySeqIndex.has(merged)) {
    turnEntrySeqIndex.set(merged, nextTurnSeq);
  }

  let nextInteraction = replace ? null : state.pendingInteraction;
  for (const entry of deltaEntries) {
    if (isInteractionRequestedEntry(entry.data) && entry.data.background !== true) {
      let assistantEntryId = entry.data.assistantEntryId;
      if (assistantEntryId === undefined) {
        assistantEntryId = "";
        for (let i = merged.length - 1; i >= 0; i--) {
          const item = merged[i]!;
          if (item.entry_seq < entry.entry_seq && item.kind === "conversation.assistant_turn") {
            assistantEntryId = item.entry_id;
            break;
          }
        }
      }
      nextInteraction = {
        id: entry.data.id,
        uiKind: entry.data.uiKind,
        assistantEntryId,
        toolCallId: entry.data.toolCallId,
        toolName: entry.data.toolName,
        payload: entry.data.payload,
      };
    } else if (entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
      const rec = entry.data as Record<string, unknown>;
      if (
        rec.kind === "conversation.tool_result" &&
        typeof rec.toolCallId === "string" &&
        nextInteraction?.toolCallId === rec.toolCallId
      ) {
        nextInteraction = null;
      }
    }
  }

  let backgroundInteraction = replace ? null : (state.backgroundInteraction ?? null);
  for (let i = deltaEntries.length - 1; i >= 0; i--) {
    const { actor_id, data } = deltaEntries[i]!;
    if (actor_id !== state.actorId || !data || typeof data !== "object" || Array.isArray(data)) continue;
    if (data.background === true && (data.kind === "interaction.requested" || data.kind === "interaction.resolved")) {
      backgroundInteraction = isInteractionRequestedEntry(data) ? {
        id: data.id, uiKind: data.uiKind, assistantEntryId: data.assistantEntryId ?? "",
        toolCallId: data.toolCallId, toolName: data.toolName, payload: data.payload, background: true,
      } : null;
      break;
    }
  }

  let permissionState = replace ? undefined : state.permissionState;
  for (let i = deltaEntries.length - 1; i >= 0; i--) {
    const entry = deltaEntries[i]!;
    if (entry.actor_id === state.actorId && entry.kind === CODING_PERMISSION_STATE_ENTRY &&
        entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) {
      const parsed = parseCodingPermissionState((entry.data as Record<string, unknown>).state);
      if (parsed) {
        permissionState = parsed;
        break;
      }
    }
  }

  const context = replace
    ? latestRequestContext(merged)
    : (newEntries.length > 0 ? latestRequestContext(newEntries) : null);
  const requestContext = context !== null
    ? (context.input === undefined ? undefined : {
      inputTokens: context.input, windowTokens: context.window, estimated: context.reportedInput === undefined,
    })
    : (replace ? undefined : state.requestContext);
  const base = replace || reply.cp_seq >= state.cpSeq ? reply.base_entry_id : state.baseEntryId;
  const first = merged[0];
  return {
    ...state,
    permissionState,
    cpSeq: Math.max(state.cpSeq, reply.cp_seq),
    headEntryId: replace ? reply.head_entry_id : (reply.head_entry_id ?? state.headEntryId),
    baseEntryId: base,
    hasOlderEntries: Boolean(first?.parent_id && first.entry_id !== base),
    actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
    entries: merged,
    requestContext,
    ephemeralByCallId: nextEphemeral,
    pendingInteraction: nextInteraction,
    backgroundInteraction,
    ...(turn
      ? { turnId: turn.turnId, turnStatus: turn.status, durableTurnSeen: true }
      : replace ? { turnId: null, turnStatus: "idle" as const, durableTurnSeen: false } : {}),
    ...(replace ? { running: false } : {}),
    ...(nextInteraction !== null ? { running: false } : {}),
  };
}

function applyEphemeral(
  state: SessionProjection,
  push: KernelEphemeralPush,
): SessionProjection {
  const payload = push.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return state;
  }
  const obj = payload as Record<string, unknown>;

  // `ui.widget` and `ui.status` are the shared `duya.interaction/v1` trait, so
  // the SDK owns their projection instead of every agent reimplementing it.
  const slotted = applyUiSlotPush(state, push.topic, payload);
  if (slotted !== state) return slotted;

  if (push.topic === UI_EVENTS.NOTIFY) {
    const message = typeof obj.message === "string" ? obj.message : "";
    if (!message) return state;
    const level =
      obj.level === "info" || obj.level === "warning" || obj.level === "error"
        ? obj.level
        : undefined;
    const entry: SessionNotification = {
      seq: state.nextNotifySeq,
      message,
      ...(level ? { level } : {}),
    };
    const nextNotifications = [...state.notifications, entry].slice(-MAX_NOTIFICATIONS);
    return {
      ...state,
      notifications: nextNotifications,
      nextNotifySeq: state.nextNotifySeq + 1,
    };
  }

  if (push.topic === UI_EVENTS.INTERACTION_REQUESTED) {
    if (
      typeof obj.id === "string" &&
      typeof obj.uiKind === "string" &&
      typeof obj.toolCallId === "string" &&
      typeof obj.toolName === "string"
    ) {
      return {
        ...state,
        running: false,
        pendingInteraction: {
          id: obj.id,
          uiKind: obj.uiKind,
          assistantEntryId: typeof obj.assistantEntryId === "string" ? obj.assistantEntryId : "",
          toolCallId: obj.toolCallId,
          toolName: obj.toolName,
          payload: (obj.payload ?? null) as PendingInteraction["payload"],
        },
      };
    }
  }

  return state;
}

function applyJournalEvent(
  state: SessionProjection,
  event: JournalEvent,
): SessionProjection {
  const lastJournalSeq = Math.max(state.lastJournalSeq, event.seq);
  let nextEphemeral = state.ephemeralByCallId;
  let unknownCallIds = state.unknownCallIds;
  if (event.actor_id === state.actorId && event.event_type === "ACTOR_LEASE_GRANTED") unknownCallIds = undefined;
  if (
    event.event_type === "EFFECT_FAILED" ||
    event.event_type === "EFFECT_CANCELLED" ||
    (event.actor_id === state.actorId && event.event_type === "EFFECT_UNKNOWN")
  ) {
    const payload = event.payload as Record<string, unknown> | null;
    const callId = payload && typeof payload.call_id === "string" ? payload.call_id : null;
    if (callId && event.event_type === "EFFECT_UNKNOWN") {
      unknownCallIds = [...(unknownCallIds ?? []).filter(id => id !== callId), callId].slice(-64);
    }
    if (callId && callId in nextEphemeral) {
      nextEphemeral = { ...nextEphemeral };
      delete nextEphemeral[callId];
    }
  } else if (
    event.actor_id === state.actorId &&
    (event.event_type === "ACTOR_CANCELLED" ||
      event.event_type === "ACTOR_CRASH_BACKOFF" ||
      event.event_type === "ACTOR_FAILED" ||
      event.event_type === "ACTOR_PARKED" ||
      event.event_type === "ACTOR_TERMINATED" ||
      event.event_type === "CHECKPOINT_REWOUND")
  ) {
    if (Object.keys(nextEphemeral).length > 0) {
      nextEphemeral = {};
    }
  }

  let nextRunning = state.running;
  if (event.actor_id === state.actorId) {
    if (
      event.event_type === "MSG_ADMITTED" ||
      event.event_type === "EFFECT_INTENT"
    ) {
      nextRunning = true;
    } else if (
      event.event_type === "ACTOR_PARKED" ||
      event.event_type === "ACTOR_FAILED" ||
      event.event_type === "ACTOR_TERMINATED" ||
      event.event_type === "ACTOR_CANCELLED" ||
      event.event_type === "CHECKPOINT_REWOUND" ||
      event.event_type === "TRAP_RAISED" ||
      event.event_type === CONVERSATION_EVENTS.TURN_CANCELLED ||
      event.event_type === CONVERSATION_EVENTS.TURN_FAILED
    ) {
      nextRunning = false;
    } else if (event.event_type === AGENT_COMMAND_COMPLETED_EVENT) {
      const payload = event.payload as { phase?: unknown } | null;
      nextRunning = payload?.phase === "running";
    } else if (event.event_type === CONVERSATION_EVENTS.ASSISTANT_TURN_COMMITTED) {
      const payload = event.payload as { stop_reason?: unknown } | null;
      nextRunning = payload?.stop_reason === "tool_use";
    }
  }

  return {
    ...state,
    running: nextRunning,
    lastJournalSeq,
    ephemeralByCallId: nextEphemeral,
    unknownCallIds,
  };
}

/**
 * Coding presentation reducer for persisted and transient records.
 * Atomically deduplicates ephemeral deltas into authoritative entries via `sourceCallId`.
 */
function reduceProjection(
  state: SessionProjection,
  action: ProjectionAction,
): SessionProjection {
  switch (action.type) {
    case "actor_synced":
      if (action.actor.last_journal_seq < (state.actorSnapshotJournalSeq ?? 0)) return state;
      return {
        ...state,
        actor: action.actor,
        status: action.actor.status,
        pauseRequested: action.actor.pause_requested,
        killRequested: action.actor.kill_requested,
        actorSnapshotJournalSeq: action.actor.last_journal_seq,
      };
    case "delta":
      return applyDelta(state, action.push);
    case "ephemeral":
      return applyEphemeral(state, action.push);
    case "entries_synced":
      return applyEntriesSynced(state, action.reply, Boolean(action.replace));
    case "older_entries_synced": {
      const ids = new Set(state.entries.map(entry => entry.entry_id));
      // Older entries are only for presentation, never replay live interaction state.
      return { ...state, hasOlderEntries: action.hasOlderEntries,
        entries: [...action.entries.filter(entry => !ids.has(entry.entry_id)), ...state.entries] };
    }
    case "journal_event":
      return applyJournalEvent(state, action.event);
    case "traps_synced":
      return {
        ...state,
        pendingTraps: action.traps,
        ...(action.traps.length > 0 ? { running: false } : {}),
      };
    case "actor_tree_synced":
      return { ...state, actorTree: action.tree, actorTreeError: undefined, pendingTraps: action.tree.pendingTraps };
    case "actor_tree_error":
      return { ...state, actorTreeError: action.error };
    case "reconnected":
      return Object.keys(state.ephemeralByCallId).length === 0
        ? state
        : { ...state, ephemeralByCallId: {} };
  }
}

export function reduceSessionProjection(state: SessionProjection, action: ProjectionAction): SessionProjection {
  let next = reduceProjection(state, action);
  if (!next.durableTurnSeen && next.running !== state.running) {
    next = { ...next, turnStatus: next.running ? "streaming" : "idle" };
  }
  const running = isTurnActive(next.turnStatus);
  return next.running === running ? next : { ...next, running };
}


export function codingSessionActivity(proj: SessionProjection): "running" | "waiting" | "idle" {
  if (proj.pendingTraps.length || proj.pendingInteraction
    || proj.turnStatus === "waiting_for_approval" || proj.turnStatus === "waiting_for_interaction"
    || proj.turnStatus === "waiting_for_actors") return "waiting";
  return isSessionRunning(proj) ? "running" : "idle";
}

export const codingPresentation: SessionPresentation<SessionProjection> = {
  initialize: createInitialProjection,
  reduce: reduceSessionProjection,
  keepAlive: state => isSessionRunning(state) || state.pendingInteraction !== null || !!state.backgroundInteraction,
  activity: codingSessionActivity,
  currentTurnId: state => state.turnId,
  pendingInteractions: state => [state.pendingInteraction, state.backgroundInteraction]
    .filter((request): request is PendingInteraction => request !== null && request !== undefined),
  interactionPayload(id, value, cancelled) {
    return { kind: "interaction_response", id, value, ...(cancelled ? { cancelled: true } : {}) };
  },
};
