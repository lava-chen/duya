import type { ActorStatus } from "@duya-ai/protocol";
import type { ProjectionAction, SessionPresentation, SessionProjection } from "@duya/plugin/session";

export type { ProjectionAction, SessionProjection } from "@duya/plugin/session";

export function createInitialProjection(
  actorId: string, protocol: string | null, status: ActorStatus = "CREATED", traits: string[] = [],
): SessionProjection {
  return {
    actorId, actor: null, protocol, traits, status, cpSeq: 0, headEntryId: null,
    actorLastEntrySeq: 0, lastJournalSeq: 0, entries: [], pendingTraps: [],
  };
}

export function reduceSessionProjection(state: SessionProjection, action: ProjectionAction): SessionProjection {
  switch (action.type) {
    case "actor_synced":
      return {
        ...state, actor: action.actor, status: action.actor.status,
        pauseRequested: action.actor.pause_requested, killRequested: action.actor.kill_requested,
        actorSnapshotJournalSeq: action.actor.last_journal_seq,
      };
    case "entries_synced": {
      const { reply } = action;
      const ids = new Set(state.entries.map(entry => entry.entry_id));
      return {
        ...state,
        cpSeq: Math.max(state.cpSeq, reply.cp_seq),
        headEntryId: reply.cp_seq >= state.cpSeq ? reply.head_entry_id : state.headEntryId,
        actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
        entries: [...state.entries, ...reply.entries.filter(entry => !ids.has(entry.entry_id))],
      };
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
