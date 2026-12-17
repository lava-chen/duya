import type { ActorStatus } from "@duya-ai/protocol";
import type {
  EphemeralCallState, KernelDeltaPush, ProjectionAction, SessionPresentation, SessionProjection,
} from "@duya/plugin/session";
import { applyUiSlotPush } from "@duya/plugin/session";

export type { ProjectionAction, SessionProjection } from "@duya/plugin/session";

export function createInitialProjection(
  actorId: string, protocol: string | null, status: ActorStatus = "CREATED", traits: string[] = [],
): SessionProjection {
  return {
    actorId, actor: null, protocol, traits, status, cpSeq: 0, headEntryId: null,
    actorLastEntrySeq: 0, lastJournalSeq: 0, entries: [], pendingTraps: [],
    ephemeralByCallId: {}, widgetsByKey: {}, statusesByKey: {},
  };
}

function isProcessDelta(data: unknown): data is { stream: "stdout" | "stderr"; chunk: string } {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return (obj.stream === "stdout" || obj.stream === "stderr") && typeof obj.chunk === "string";
}

function isModelStreamDelta(data: unknown): data is {
  type: string; text?: string; toolCallId?: string; name?: string; argsDelta?: string;
} {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return typeof obj.type === "string" && obj.type.endsWith("_delta");
}

function applyDelta(state: SessionProjection, push: KernelDeltaPush): SessionProjection {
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
  if (push.chunk_index <= prev.lastChunkIndex) return state;

  let next: EphemeralCallState = { ...prev, lastChunkIndex: push.chunk_index };
  if (isProcessDelta(push.data)) {
    next.kind = "process";
    if (push.data.stream === "stdout") next.stdout = prev.stdout + push.data.chunk;
    else next.stderr = prev.stderr + push.data.chunk;
  } else if (isModelStreamDelta(push.data)) {
    const d = push.data;
    next.kind = "model";
    if (d.type === "text_delta" && typeof d.text === "string") {
      next.text = prev.text + d.text;
      const order = prev.displayOrder ?? [];
      const last = order.at(-1);
      next.displayOrder = last?.kind === "text"
        ? [...order.slice(0, -1), { kind: "text", text: last.text + d.text }]
        : [...order, { kind: "text", text: d.text }];
    } else if (d.type === "thinking_delta" && typeof d.text === "string") {
      next.thinking = prev.thinking + d.text;
    } else if (d.type === "tool_call_delta" && typeof d.toolCallId === "string") {
      const existing = prev.toolCalls[d.toolCallId] ?? { id: d.toolCallId, name: "", argsText: "" };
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
            argsText: existing.argsText + (d.argsDelta ?? ""),
          },
        },
      };
    }
  } else {
    next.rawChunks = [...prev.rawChunks, push.data];
  }

  return { ...state, ephemeralByCallId: { ...state.ephemeralByCallId, [push.call_id]: next } };
}

export function reduceSessionProjection(state: SessionProjection, action: ProjectionAction): SessionProjection {
  switch (action.type) {
    case "actor_synced":
      return {
        ...state, actor: action.actor, status: action.actor.status,
        pauseRequested: action.actor.pause_requested, killRequested: action.actor.kill_requested,
        actorSnapshotJournalSeq: action.actor.last_journal_seq,
      };
    case "delta":
      return applyDelta(state, action.push);
    case "ephemeral":
      return applyUiSlotPush(state, action.push.topic, action.push.payload);
    case "entries_synced": {
      const { reply, replace } = action;
      if (replace) {
        const first = reply.entries[0];
        const base = reply.base_entry_id;
        return {
          ...state,
          cpSeq: Math.max(state.cpSeq, reply.cp_seq),
          headEntryId: reply.head_entry_id,
          baseEntryId: base,
          hasOlderEntries: Boolean(first?.parent_id && first.entry_id !== base),
          actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
          ephemeralByCallId: {},
          entries: [...reply.entries],
        };
      }
      const ids = new Set(state.entries.map(entry => entry.entry_id));
      const first = state.entries[0] ?? reply.entries[0];
      const base = reply.cp_seq >= state.cpSeq ? reply.base_entry_id : state.baseEntryId;
      return {
        ...state,
        cpSeq: Math.max(state.cpSeq, reply.cp_seq),
        headEntryId: reply.cp_seq >= state.cpSeq ? reply.head_entry_id : state.headEntryId,
        baseEntryId: base,
        hasOlderEntries: Boolean(first?.parent_id && first.entry_id !== base),
        actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
        entries: [...state.entries, ...reply.entries.filter(entry => !ids.has(entry.entry_id))],
      };
    }
    case "older_entries_synced": {
      const ids = new Set(state.entries.map(entry => entry.entry_id));
      return { ...state, hasOlderEntries: action.hasOlderEntries,
        entries: [...action.entries.filter(entry => !ids.has(entry.entry_id)), ...state.entries] };
    }
    case "journal_event":
      return { ...state, lastJournalSeq: Math.max(state.lastJournalSeq, action.event.seq) };
    case "traps_synced":
      return { ...state, pendingTraps: action.traps };
    case "actor_tree_synced":
      return { ...state, actorTree: action.tree, actorTreeError: undefined, pendingTraps: action.tree.pendingTraps };
    case "actor_tree_error":
      return { ...state, actorTreeError: action.error };
    default:
      return state;
  }
}

export const rawPresentation: SessionPresentation<SessionProjection> = {
  initialize: createInitialProjection,
  reduce: reduceSessionProjection,
};
