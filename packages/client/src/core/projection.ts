import { isModelStreamDelta } from "@duya/ai/schema";
import type { KernelDeltaPush } from "@duya/client-sdk/ws";
import { AGENT_COMMAND_COMPLETED_EVENT, extractSourceCallId } from "@duya/harness/protocol";
import { CONVERSATION_EVENTS } from "@duya/harness/traits/conversation";
import type {
  ActorStatus,
  ClientListActorEntriesReply,
  JournalEvent,
  StateEntryRecord,
  TrapRecord,
} from "@duya/protocol";

export interface EphemeralToolCall {
  id: string;
  name: string;
  argsText: string;
}

export interface EphemeralCallState {
  callId: string;
  actorId: string;
  kind: "model" | "process" | "raw";
  text: string;
  thinking: string;
  toolCalls: Record<string, EphemeralToolCall>;
  stdout: string;
  stderr: string;
  rawChunks: unknown[];
  lastChunkIndex: number;
}

export interface SessionProjection {
  actorId: string;
  /** Self-describing protocol id from ActorRecord.metadata.protocol; null triggers Raw Inspector fallback. */
  protocol: string | null;
  /** Standard composable trait ids from ActorRecord.metadata.traits (e.g. ["duya.conversation/v1"]). */
  traits: string[];
  status: ActorStatus;
  /** True while the actor is actively processing a turn (used to switch Send -> Steer). */
  running: boolean;
  cpSeq: number;
  headEntryId: string | null;
  /** Monotonic entry_seq written by this actor itself (R4 fork-safe cursor). */
  actorLastEntrySeq: number;
  lastJournalSeq: number;
  entries: StateEntryRecord[];
  ephemeralByCallId: Record<string, EphemeralCallState>;
  pendingTraps: TrapRecord[];
}

export function isSessionRunning(proj: SessionProjection): boolean {
  return proj.running || Object.keys(proj.ephemeralByCallId).length > 0;
}

export type ProjectionAction =
  | { type: "delta"; push: KernelDeltaPush }
  | { type: "entries_synced"; reply: ClientListActorEntriesReply }
  | { type: "journal_event"; event: JournalEvent }
  | { type: "traps_synced"; traps: TrapRecord[] }
  | { type: "reconnected" };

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
    running: false,
    cpSeq: 0,
    headEntryId: null,
    actorLastEntrySeq: 0,
    lastJournalSeq: 0,
    entries: [],
    ephemeralByCallId: {},
    pendingTraps: [],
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

function applyEntriesSynced(
  state: SessionProjection,
  reply: ClientListActorEntriesReply,
): SessionProjection {
  const seen = new Set(state.entries.map((e) => e.entry_id));
  const merged = [...state.entries];
  for (const entry of reply.entries) {
    if (!seen.has(entry.entry_id)) {
      seen.add(entry.entry_id);
      merged.push(entry);
    }
  }

  let nextEphemeral = state.ephemeralByCallId;
  let copied = false;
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

  return {
    ...state,
    cpSeq: Math.max(state.cpSeq, reply.cp_seq),
    headEntryId: reply.head_entry_id ?? state.headEntryId,
    actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
    entries: merged,
    ephemeralByCallId: nextEphemeral,
  };
}

function mapEventToStatus(eventType: string): ActorStatus | null {
  switch (eventType) {
    case "ACTOR_LEASE_GRANTED":
    case "ACTOR_ACTIVE":
    case "ACTOR_RESUMED":
      return "ACTIVE";
    case "ACTOR_PARKED":
    case "ACTOR_CRASH_BACKOFF":
      return "PARKED";
    case "ACTOR_PAUSED":
    case "ACTOR_STOPPING":
      return "STOPPING";
    case "ACTOR_TERMINATED":
      return "TERMINATED";
    case "ACTOR_FAILED":
      return "FAILED";
    default:
      return null;
  }
}

function applyJournalEvent(
  state: SessionProjection,
  event: JournalEvent,
): SessionProjection {
  const lastJournalSeq = Math.max(state.lastJournalSeq, event.seq);
  const nextStatus =
    event.actor_id === state.actorId
      ? mapEventToStatus(event.event_type) ?? state.status
      : state.status;

  let nextEphemeral = state.ephemeralByCallId;
  if (
    event.event_type === "EFFECT_FAILED" ||
    event.event_type === "EFFECT_CANCELLED"
  ) {
    const payload = event.payload as Record<string, unknown> | null;
    const callId = payload && typeof payload.call_id === "string" ? payload.call_id : null;
    if (callId && callId in nextEphemeral) {
      nextEphemeral = { ...nextEphemeral };
      delete nextEphemeral[callId];
    }
  } else if (
    event.actor_id === state.actorId &&
    (event.event_type === "ACTOR_CANCELLED" ||
      event.event_type === "ACTOR_FAILED" ||
      event.event_type === "ACTOR_PARKED" ||
      event.event_type === "ACTOR_TERMINATED")
  ) {
    if (Object.keys(nextEphemeral).length > 0) {
      nextEphemeral = {};
    }
  }

  let nextRunning = state.running;
  if (event.actor_id === state.actorId) {
    if (
      event.event_type === "MSG_ADMITTED" ||
      event.event_type === "EFFECT_INTENT" ||
      event.event_type === "ACTOR_RESUMED"
    ) {
      nextRunning = true;
    } else if (
      event.event_type === "ACTOR_PARKED" ||
      event.event_type === "ACTOR_FAILED" ||
      event.event_type === "ACTOR_TERMINATED" ||
      event.event_type === "ACTOR_CANCELLED" ||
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
    status: nextStatus,
    running: nextRunning,
    lastJournalSeq,
    ephemeralByCallId: nextEphemeral,
  };
}

/**
 * Pure, protocol-agnostic state projection reducer (R4, R5, C2).
 * Atomically deduplicates ephemeral deltas into authoritative entries via `sourceCallId`.
 */
export function reduceSessionProjection(
  state: SessionProjection,
  action: ProjectionAction,
): SessionProjection {
  switch (action.type) {
    case "delta":
      return applyDelta(state, action.push);
    case "entries_synced":
      return applyEntriesSynced(state, action.reply);
    case "journal_event":
      return applyJournalEvent(state, action.event);
    case "traps_synced":
      return {
        ...state,
        pendingTraps: action.traps,
        ...(action.traps.length > 0 ? { running: false } : {}),
      };
    case "reconnected":
      return Object.keys(state.ephemeralByCallId).length === 0
        ? state
        : { ...state, ephemeralByCallId: {} };
  }
}
