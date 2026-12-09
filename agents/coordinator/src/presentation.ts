import type {
  ProjectionAction,
  SessionPresentation,
  SessionProjection,
} from "@duya/plugin/session";
import type { ActorStatus, JournalEvent } from "@duya-ai/protocol";

export interface CoordinatorTaskView {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly priority?: string;
  readonly agentIds?: readonly string[];
  readonly notes?: readonly string[];
  readonly references?: readonly string[];
  readonly dependsOn?: readonly string[];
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

export interface CoordinatorAgentView {
  readonly id: string;
  readonly label: string;
  readonly harness: string;
  readonly mode: string;
  readonly worktree?: string;
  readonly modelProfile?: string;
  readonly status: string;
}
export interface CoordinatorWorkerNotice {
  readonly seq: number;
  readonly actorId: string;
  readonly status: string;
  readonly message: string;
}

export interface CoordinatorSessionProjection extends SessionProjection {
  readonly projectId: string | null;
  readonly phase: "idle" | "active" | "waiting_human";
  readonly wave: number;
  readonly native: boolean;
  readonly userMessages: readonly CoordinatorReplyItem[];
  readonly agents: Readonly<Record<string, CoordinatorAgentView>>;
  readonly documents: Readonly<Record<string, string>>;
  readonly workerNotices: readonly CoordinatorWorkerNotice[];
  readonly replies: readonly CoordinatorReplyItem[];
  readonly notice?: CoordinatorReplyItem;
  readonly questions: readonly CoordinatorQuestionItem[];
  readonly tasks: Readonly<Record<string, CoordinatorTaskView>>;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function parseTrackedTask(value: unknown): CoordinatorTaskView | null {
  const task = asObj(value);
  if (typeof task.id !== "string" || typeof task.title !== "string" || typeof task.status !== "string") return null;
  return {
    id: task.id, title: task.title, status: task.status, changedFiles: [],
    description: typeof task.description === "string" ? task.description : undefined,
    priority: typeof task.priority === "string" ? task.priority : undefined,
    agentIds: stringList(task.agentIds), notes: stringList(task.notes),
    references: stringList(task.references), dependsOn: stringList(task.dependsOn),
  };
}

export function parseProjectAgent(value: unknown): CoordinatorAgentView | null {
  const { id, label, harness, mode, status, worktree, modelProfile } = asObj(value);
  if (typeof id !== "string" || typeof label !== "string" || typeof harness !== "string" ||
      typeof mode !== "string" || typeof status !== "string") return null;
  return { id, label, harness, mode, status, ...(typeof worktree === "string" && { worktree }),
    ...(typeof modelProfile === "string" && { modelProfile }) };
}

function reduceJournalEvent(
  state: CoordinatorSessionProjection,
  event: JournalEvent,
): CoordinatorSessionProjection {
  if (event.actor_id !== state.actorId || event.seq <= state.lastJournalSeq) return state;
  const p = asObj(event.payload);
  const lastJournalSeq = event.seq;
  switch (event.event_type) {
    case "coordinator.started": {
      const projectId = typeof p.project_id === "string" ? p.project_id : state.projectId;
      const phase =
        p.phase === "active" || p.phase === "waiting_human" || p.phase === "idle"
          ? p.phase
          : state.phase;
      const wave = typeof p.wave === "number" ? p.wave : state.wave;
      return { ...state, projectId, phase, wave, native: state.native || p.runtime === "native", lastJournalSeq };
    }
    case "coordinator.user_message": {
      const message = typeof p.message === "string" ? p.message : "";
      return { ...state, lastJournalSeq, notice: undefined, userMessages: message
        ? [...state.userMessages, { seq: event.seq, message }] : state.userMessages };
    }
    case "coordinator.task.updated": {
      const task = parseTrackedTask(p.task);
      return { ...state, lastJournalSeq, native: true, tasks: task ? { ...state.tasks, [task.id]: task } : state.tasks };
    }
    case "coordinator.task.deleted": {
      const tasks = { ...state.tasks };
      if (typeof p.id === "string") delete tasks[p.id];
      return { ...state, lastJournalSeq, native: true, tasks };
    }
    case "coordinator.agent.updated": {
      const agent = parseProjectAgent(p.agent);
      return { ...state, lastJournalSeq, native: true, agents: agent ? { ...state.agents, [agent.id]: agent } : state.agents };
    }
    case "coordinator.document.updated":
      return { ...state, lastJournalSeq, native: true,
        documents: typeof p.path === "string" && typeof p.content === "string"
          ? { ...state.documents, [p.path]: p.content } : state.documents };
    case "coordinator.worker.message": {
      if (typeof p.actor_id !== "string" || typeof p.status !== "string" || typeof p.message !== "string") return { ...state, lastJournalSeq };
      return { ...state, lastJournalSeq, native: true, workerNotices: [...state.workerNotices, {
        seq: event.seq, actorId: p.actor_id, status: p.status, message: p.message,
      }] };
    }
    case "coordinator.notice":
      return { ...state, lastJournalSeq, notice: typeof p.message === "string" && p.message
        ? { seq: event.seq, message: p.message } : state.notice };
    case "coordinator.reply": {
      const message = typeof p.message === "string" ? p.message : "";
      if (!message) return state;
      // Older native sessions recorded runtime fallbacks as replies.
      if (state.native && p.source !== "send_message" && (message.startsWith("Could not send to agent: ")
        || message === "The current turn was stopped."
        || message === "The turn failed. Check the project model or retry your message."
        || message === "The model finished without sending a reply. Send a message to retry.")) {
        return { ...state, lastJournalSeq, notice: { seq: event.seq, message } };
      }
      if (state.replies.some((r) => r.seq === event.seq)) return state;
      const projectId = typeof p.project_id === "string" ? p.project_id : state.projectId;
      return {
        ...state,
        projectId,
        replies: [...state.replies, { seq: event.seq, message }],
        notice: undefined,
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
      ephemeralByCallId: {},
      widgetsByKey: {},
      statusesByKey: {},
      projectId: null,
      phase: "idle",
      wave: 0,
      native: false,
      userMessages: [],
      agents: {},
      documents: {},
      workerNotices: [],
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
      case "entries_synced": {
        const { reply } = action;
        const ids = new Set(state.entries.map(entry => entry.entry_id));
        return {
          ...state, cpSeq: Math.max(state.cpSeq, reply.cp_seq),
          headEntryId: reply.cp_seq >= state.cpSeq ? reply.head_entry_id : state.headEntryId,
          actorLastEntrySeq: Math.max(state.actorLastEntrySeq, reply.actor_last_entry_seq),
          entries: [...state.entries, ...reply.entries.filter(entry => !ids.has(entry.entry_id))],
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
