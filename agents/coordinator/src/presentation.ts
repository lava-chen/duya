import type {
  ProjectionAction,
  SessionPresentation,
  SessionProjection,
} from "@duya/plugin/session";
import type { ActorStatus, JournalEvent } from "@duya-ai/protocol";

export interface CoordinatorTaskView {
  readonly id: string;
  readonly workerTemplate?: string;
  readonly childActorId?: string;
  readonly worktreePath?: string;
  readonly status: string;
  readonly changedFiles: readonly string[];
  readonly lastFailures?: readonly string[];
}

export interface CoordinatorReplyItem {
  readonly seq: number;
  readonly message: string;
}

export interface CoordinatorQuestionItem {
  readonly seq: number;
  readonly question: string;
  readonly options: readonly string[];
}

export interface CoordinatorSessionProjection extends SessionProjection {
  readonly projectId: string | null;
  readonly phase: "idle" | "active" | "waiting_human";
  readonly wave: number;
  readonly replies: readonly CoordinatorReplyItem[];
  readonly questions: readonly CoordinatorQuestionItem[];
  readonly tasks: Readonly<Record<string, CoordinatorTaskView>>;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function reduceJournalEvent(
  state: CoordinatorSessionProjection,
  event: JournalEvent,
): CoordinatorSessionProjection {
  const p = asObj(event.payload);
  switch (event.event_type) {
    case "coordinator.started": {
      const projectId = typeof p.project_id === "string" ? p.project_id : state.projectId;
      const phase =
        p.phase === "active" || p.phase === "waiting_human" || p.phase === "idle"
          ? p.phase
          : state.phase;
      const wave = typeof p.wave === "number" ? p.wave : state.wave;
      return { ...state, projectId, phase, wave, lastJournalSeq: Math.max(state.lastJournalSeq, event.seq) };
    }
    case "coordinator.reply": {
      const message = typeof p.message === "string" ? p.message : "";
      if (!message) return state;
      if (state.replies.some((r) => r.seq === event.seq)) return state;
      const projectId = typeof p.project_id === "string" ? p.project_id : state.projectId;
      return {
        ...state,
        projectId,
        replies: [...state.replies, { seq: event.seq, message }],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "coordinator.question": {
      const question = typeof p.question === "string" ? p.question : "";
      if (!question) return state;
      if (state.questions.some((q) => q.seq === event.seq)) return state;
      const options = Array.isArray(p.options)
        ? p.options.filter((v): v is string => typeof v === "string")
        : [];
      return {
        ...state,
        phase: "waiting_human",
        questions: [...state.questions, { seq: event.seq, question, options }],
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "coordinator.task.spawned": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (!taskId) return state;
      const prev = state.tasks[taskId];
      const nextTask: CoordinatorTaskView = {
        id: taskId,
        workerTemplate: typeof p.worker_template === "string" ? p.worker_template : prev?.workerTemplate,
        childActorId: typeof p.child_actor_id === "string" ? p.child_actor_id : prev?.childActorId,
        worktreePath: typeof p.worktree_path === "string" ? p.worktree_path : prev?.worktreePath,
        status: "running",
        changedFiles: prev?.changedFiles ?? [],
      };
      return {
        ...state,
        phase: "active",
        tasks: { ...state.tasks, [taskId]: nextTask },
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "coordinator.task.verified": {
      const taskId = typeof p.task_id === "string" ? p.task_id : "";
      if (!taskId) return state;
      const prev = state.tasks[taskId];
      const changedFiles = Array.isArray(p.changed_files)
        ? p.changed_files.filter((v): v is string => typeof v === "string")
        : prev?.changedFiles ?? [];
      const failures = Array.isArray(p.failures)
        ? p.failures.filter((v): v is string => typeof v === "string")
        : undefined;
      const nextTask: CoordinatorTaskView = {
        id: taskId,
        workerTemplate: prev?.workerTemplate,
        childActorId: prev?.childActorId,
        worktreePath: typeof p.worktree_path === "string" ? p.worktree_path : prev?.worktreePath,
        status: typeof p.next_status === "string" ? p.next_status : p.ok === true ? "done" : "pending",
        changedFiles,
        ...(failures && failures.length > 0 ? { lastFailures: failures } : {}),
      };
      return {
        ...state,
        tasks: { ...state.tasks, [taskId]: nextTask },
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    case "coordinator.phase": {
      const phase =
        p.phase === "active" || p.phase === "waiting_human" || p.phase === "idle"
          ? p.phase
          : state.phase;
      const wave = typeof p.wave === "number" ? p.wave : state.wave;
      const projectId = typeof p.project_id === "string" ? p.project_id : state.projectId;
      return {
        ...state,
        projectId,
        phase,
        wave,
        lastJournalSeq: Math.max(state.lastJournalSeq, event.seq),
      };
    }
    default:
      return { ...state, lastJournalSeq: Math.max(state.lastJournalSeq, event.seq) };
  }
}

/**
 * Pure, browser-safe SessionPresentation projecting `duya.coordinator/v1`
 * Kernel Journal events into UI state with zero shadow persistence.
 */
export const coordinatorPresentation: SessionPresentation<CoordinatorSessionProjection> = {
  initialize(
    actorId: string,
    protocol: string | null,
    status: ActorStatus = "CREATED",
    traits: string[] = [],
  ): CoordinatorSessionProjection {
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
      projectId: null,
      phase: "idle",
      wave: 0,
      replies: [],
      questions: [],
      tasks: {},
    };
  },

  reduce(
    state: CoordinatorSessionProjection,
    action: ProjectionAction,
  ): CoordinatorSessionProjection {
    switch (action.type) {
      case "actor_synced": {
        const meta = asObj(action.actor.metadata);
        return {
          ...state,
          actor: action.actor,
          status: action.actor.status,
          cpSeq: action.actor.latest_cp_seq,
          projectId: typeof meta.project_id === "string" ? meta.project_id : state.projectId,
        };
      }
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
