import type {
  ProjectionAction,
  SessionPresentation,
  SessionProjection,
} from "@duya/plugin/session";
import type { ActorStatus, JournalEvent } from "@duya-ai/protocol";
import {
  GardenerPatchSchema,
  MarginSuggestionSchema,
  NeuralAuditResultSchema,
  SelectionEditResultSchema,
  type NeuralAuditResult,
  type SelectionEditResult,
  type GardenerPatch,
  type MarginSuggestion,
  type WritingMemory,
} from "./protocol.js";

export type GardenerTrackStatus = "idle" | "fast_track" | "slow_track";

export interface NotebookSessionProjection extends SessionProjection {
  readonly trackStatus: GardenerTrackStatus;
  readonly vaultSaves: readonly { id: string; ok: boolean; reason?: string }[];
  readonly vaultFiles: readonly { id: string; ok: boolean; reason?: string }[];
  readonly auditResults: readonly NeuralAuditResult[];
  readonly selectionEditResults: readonly SelectionEditResult[];
  readonly patches: readonly GardenerPatch[];
  readonly marginSuggestions: readonly MarginSuggestion[];
  readonly memory: WritingMemory;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function reduceJournalEvent(
  state: NotebookSessionProjection,
  event: JournalEvent,
): NotebookSessionProjection {
  const p = asObj(event.payload);
  switch (event.event_type) {
    case "notebook.vault.saved": {
      if (typeof p.id !== "string" || typeof p.ok !== "boolean") return state;
      return { ...state, vaultSaves: [...state.vaultSaves.slice(-31), { id: p.id, ok: p.ok, reason: typeof p.reason === "string" ? p.reason : undefined }] };
    }
    case "notebook.vault.file": {
      if (typeof p.id !== "string" || typeof p.ok !== "boolean") return state;
      return { ...state, vaultFiles: [...state.vaultFiles.slice(-31), { id: p.id, ok: p.ok, reason: typeof p.reason === "string" ? p.reason : undefined }] };
    }
    case "notebook.audit.completed": {
      const result = NeuralAuditResultSchema.safeParse(p);
      if (!result.success) return state;
      return {
        ...state,
        auditResults: [...state.auditResults.filter(entry => entry.request_id !== result.data.request_id).slice(-31), result.data],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "notebook.selection_edit.completed": {
      const result = SelectionEditResultSchema.safeParse(p);
      if (!result.success) return state;
      return {
        ...state,
        selectionEditResults: [...state.selectionEditResults.filter(entry => entry.request_id !== result.data.request_id).slice(-15), result.data],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "notebook.status": {
      const status =
        p.status === "fast_track" || p.status === "slow_track" || p.status === "idle"
          ? p.status
          : state.trackStatus;
      return {
        ...state,
        trackStatus: status,
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "notebook.patch.issued": {
      const parsed = GardenerPatchSchema.safeParse(p.patch);
      if (!parsed.success) return state;
      if (state.patches.some((item) => item.patch_id === parsed.data.patch_id)) return state;
      return {
        ...state,
        trackStatus: "idle",
        patches: [...state.patches.slice(-49), parsed.data],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "notebook.margin.added": {
      const parsed = MarginSuggestionSchema.safeParse(p.suggestion);
      if (!parsed.success) return state;
      const filtered = state.marginSuggestions.filter(
        (item) => item.suggestion_id !== parsed.data.suggestion_id,
      );
      return {
        ...state,
        trackStatus: "idle",
        marginSuggestions: [...filtered, parsed.data],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "notebook.memory.updated": {
      const terms = Array.isArray(p.protected_terms)
        ? p.protected_terms.filter((v): v is string => typeof v === "string")
        : state.memory.protected_terms;
      return {
        ...state,
        memory: {
          ...state.memory,
          protected_terms: terms,
        },
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    default:
      return {
        ...state,
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
  }
}

export const notebookPresentation: SessionPresentation<NotebookSessionProjection> = {
  initialize(
    actorId: string,
    protocol: string | null,
    status: ActorStatus = "CREATED",
    traits: string[] = [],
  ): NotebookSessionProjection {
    return {
      actorId,
      actor: null,
      protocol,
      traits,
      status,
      cpSeq: 0,
      headEntryId: null,
      actorLastEntrySeq: 0,
      lastJournalSeq: 0,
      entries: [],
      pendingTraps: [],
      ephemeralByCallId: {},
      widgetsByKey: {},
      statusesByKey: {},
      trackStatus: "idle",
      auditResults: [],
      selectionEditResults: [],
      vaultSaves: [],
      vaultFiles: [],
      patches: [],
      marginSuggestions: [],
      memory: {
        protected_terms: [],
        reverted_pairs: [],
      },
    };
  },
  reduce(
    state: NotebookSessionProjection,
    action: ProjectionAction,
  ): NotebookSessionProjection {
    switch (action.type) {
      case "actor_synced":
        return {
          ...state,
          actor: action.actor,
          status: action.actor.status,
          cpSeq: action.actor.latest_cp_seq,
        };
      case "traps_synced":
        return { ...state, pendingTraps: action.traps };
      case "actor_tree_synced":
        return {
          ...state,
          actorTree: action.tree,
          pendingTraps: action.tree.pendingTraps,
        };
      case "journal_event":
        return reduceJournalEvent(state, action.event);
      default:
        return state;
    }
  },
};
