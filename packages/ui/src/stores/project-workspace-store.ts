/**
 * project-workspace-store.ts — the renderer cache for the Project-first view.
 *
 * ## What this store is
 *
 * One project, seen as one thing: its coordinator conversation, its tasks,
 * continuity (state, decisions, memory candidates, activity), and its working
 * sessions, plus who currently holds each working session.
 *
 * The data comes from ONE Host read (`projects:state`) paired with the
 * continuity projection (`projects:continuity`) and real-time push events
 * (`project:state-changed`).
 *
 * ## The lease is the arbitration authority
 *
 * A working session belongs to the project, but the USER may take one over to
 * work in it directly. While the user holds the lease, the Coordinator may
 * watch the session but may not instruct it. So the lease — not a local flag —
 * decides who may direct a session, and this store asks the Host about it on
 * every load and refresh, and renews held leases before TTL expiry.
 */

import { create } from 'zustand';
import { useConversationStore } from '@/stores/conversation-store';
import { useProjectsStore } from '@/stores/projects-store';
import type {
  HostProjectRecord,
  HostProjectTaskState,
  HostProjectWorkSession,
  ProjectContinuitySnapshot,
  ProjectDecision,
  ProjectMemory,
  SessionControlLease,
} from '@duya/agent-protocol';

export interface ProjectWorkspaceSnapshot {
  project: HostProjectRecord;
  coordinatorSessionId: string | null;
  tasks: readonly HostProjectTaskState[];
  workSessions: readonly HostProjectWorkSession[];
  observedAt: number;
}

/**
 * Whether the lease is the LOCAL user's.
 *
 * A lease says "this session has an owner", not "the user has this session".
 * The Desktop grants leases to the local user, so a lease held by another
 * holder is one this surface does not own — and the UI must not tell the user
 * it is holding a session that somebody else holds.
 */
export function isLocalUserLease(lease: SessionControlLease | null | undefined): boolean {
  return lease?.holder.kind === 'user';
}

interface ProjectWorkspaceState {
  /** The project this view is showing. Null when no project is open. */
  activeProjectId: string | null;
  /** The last observed project state. Null until the first read lands. */
  snapshot: ProjectWorkspaceSnapshot | null;
  /** Durable continuity projection (state, decisions, memories, activity). */
  continuity: ProjectContinuitySnapshot | null;
  /** The live state of each working session, keyed by session id. */
  sessionStatuses: Record<string, string>;
  /** The control lease of each working session, keyed by session id. */
  leases: Record<string, SessionControlLease | null>;
  loading: boolean;
  error: string | null;

  /** Open a project: read its state, continuity, statuses and control leases. */
  openProject: (projectId: string) => Promise<void>;
  /**
   * Open a project and return its coordinator conversation.
   *
   * The coordinator is created on first use, so a project the user has never
   * entered still opens onto a conversation instead of an empty page.
   */
  enterProject: (projectId: string) => Promise<string | null>;
  /** Re-read the project state, continuity, live session states and leases. */
  refresh: () => Promise<void>;
  /** The project's coordinator conversation, created on first use. */
  ensureCoordinator: () => Promise<string | null>;
  /** Read the live state of the given working sessions. */
  refreshSessionStatuses: (sessionIds: readonly string[]) => Promise<void>;
  /** Read control leases for all given working sessions without taking them. */
  refreshLeases: (sessionIds: readonly string[]) => Promise<void>;
  /** Read the control lease of a working session, without taking it. */
  readLease: (sessionId: string) => Promise<SessionControlLease | null>;
  /** Take a working session over. False means somebody else holds it. */
  acquireLease: (sessionId: string) => Promise<boolean>;
  /** Renew an already-held local user lease before TTL expiry. */
  renewLease: (sessionId: string) => Promise<boolean>;
  /** Give a working session back to the project. */
  releaseLease: (sessionId: string) => Promise<boolean>;
  /** Explicit user acceptance or rejection of a project task. */
  setTaskAcceptance: (taskId: string, status: 'accepted' | 'rejected') => Promise<boolean>;
  /** Explicit user review of a project decision (accept / supersede / propose). */
  updateDecision: (input: {
    key: string;
    content: string;
    status: ProjectDecision['status'];
    expectedRevision: number;
  }) => Promise<boolean>;
  /** Explicit user review of a project memory entry (activate / retire / supersede / candidate). */
  updateMemory: (input: {
    key: string;
    content: string;
    status: ProjectMemory['status'];
    expectedRevision: number;
  }) => Promise<boolean>;
  /** Update the project's durable current state and next step. */
  updateProjectState: (input: {
    expectedRevision: number;
    currentState: string;
    nextStep: string;
  }) => Promise<boolean>;
  /** Clear any transient error banner. */
  clearError: () => void;
}

/**
 * The bridge, or null when the surface has no Desktop bridge.
 */
function bridge(): Window['electronAPI']['projectWorkspace'] | null {
  return window.electronAPI?.projectWorkspace ?? null;
}

export const useProjectWorkspaceStore = create<ProjectWorkspaceState>((set, get) => ({
  activeProjectId: null,
  snapshot: null,
  continuity: null,
  sessionStatuses: {},
  leases: {},
  loading: false,
  error: null,

  clearError: () => set({ error: null }),

  openProject: async (projectId: string) => {
    const switchingProject = get().activeProjectId !== projectId;
    useConversationStore.getState().setActiveProject(projectId);
    set((prev) => ({
      activeProjectId: projectId,
      loading: true,
      error: null,
      ...(switchingProject ? { sessionStatuses: {}, leases: {}, continuity: null } : {
        sessionStatuses: prev.sessionStatuses,
        leases: prev.leases,
      }),
    }));
    const api = bridge();
    if (!api) {
      set({ loading: false, error: 'This surface cannot reach the project workspace.' });
      return;
    }
    try {
      const [result, continuityResult] = await Promise.all([
        api.state(projectId),
        typeof api.continuity === 'function'
          ? api.continuity(projectId, { limit: 50 }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!result.success) {
        set({ loading: false, error: result.error });
        return;
      }
      if (!result.state) {
        set({ snapshot: null, continuity: null, loading: false, error: `Project "${projectId}" no longer exists.` });
        return;
      }
      const nextContinuity =
        continuityResult && continuityResult.success
          ? continuityResult.continuity
          : switchingProject
            ? null
            : get().continuity;
      set({
        snapshot: {
          project: result.state.project,
          coordinatorSessionId: result.state.coordinatorSessionId,
          tasks: result.state.tasks,
          workSessions: result.state.workSessions,
          observedAt: result.state.observedAt,
        },
        continuity: nextContinuity,
        loading: false,
        error: null,
      });
      const sessionIds = result.state.workSessions.map((s) => s.sessionId);
      await Promise.all([
        get().refreshSessionStatuses(sessionIds),
        get().refreshLeases(sessionIds),
      ]);
    } catch (error) {
      set({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  },

  enterProject: async (projectId: string) => {
    await get().openProject(projectId);
    return get().ensureCoordinator();
  },

  refresh: async () => {
    const projectId = get().activeProjectId;
    if (!projectId) return;
    await get().openProject(projectId);
  },

  ensureCoordinator: async () => {
    const projectId = get().activeProjectId;
    const api = bridge();
    if (!projectId || !api) return null;
    try {
      const result = await api.ensureCoordinator(projectId);
      if (!result.success) {
        set({ error: result.error });
        return null;
      }
      useProjectsStore.setState(({ projects }) => ({
        projects: projects.map((project) => project.project_id === projectId
          ? { ...project, coordinator_session_id: result.sessionId }
          : project),
      }));
      // The coordinator binding changed, so the state we hold is stale.
      await get().refresh();
      return result.sessionId;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  },

  refreshSessionStatuses: async (sessionIds: readonly string[]) => {
    const api = bridge();
    if (!api || sessionIds.length === 0) return;
    try {
      const result = await api.workSessionStatus(sessionIds);
      if (!result.success) return;
      set((state) => ({ sessionStatuses: { ...state.sessionStatuses, ...result.statuses } }));
    } catch {
      // Leave previous statuses intact on transient read errors.
    }
  },

  refreshLeases: async (sessionIds: readonly string[]) => {
    const api = bridge();
    if (!api || sessionIds.length === 0) return;
    try {
      const entries = await Promise.all(
        sessionIds.map(async (sessionId) => {
          try {
            const res = await api.lease.get(sessionId);
            return [sessionId, res.success ? res.lease : undefined] as const;
          } catch {
            return [sessionId, undefined] as const;
          }
        }),
      );
      set((state) => {
        const nextLeases = { ...state.leases };
        for (const [sessionId, lease] of entries) {
          if (lease !== undefined) nextLeases[sessionId] = lease;
        }
        return { leases: nextLeases };
      });
    } catch {
      // Best-effort lease refresh.
    }
  },

  readLease: async (sessionId: string) => {
    const api = bridge();
    if (!api) return null;
    try {
      const result = await api.lease.get(sessionId);
      if (!result.success) return null;
      set((state) => ({ leases: { ...state.leases, [sessionId]: result.lease } }));
      return result.lease;
    } catch {
      return null;
    }
  },

  acquireLease: async (sessionId: string) => {
    const api = bridge();
    if (!api) return false;
    try {
      const result = await api.lease.acquire(sessionId, crypto.randomUUID());
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      if (!result.lease) {
        // Re-read the active lease so the UI can show who holds it.
        const current = await get().readLease(sessionId);
        const holder = current ? `${current.holder.kind}:${current.holder.id}` : 'another client';
        set({ error: `Cannot take over session: control is currently held by ${holder}.` });
        return false;
      }
      set((state) => ({ leases: { ...state.leases, [sessionId]: result.lease }, error: null }));
      return true;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  renewLease: async (sessionId: string) => {
    const api = bridge();
    const existing = get().leases[sessionId];
    if (!api || !isLocalUserLease(existing)) return false;
    try {
      const result = await api.lease.acquire(sessionId, crypto.randomUUID());
      if (!result.success || !result.lease) {
        await get().readLease(sessionId);
        return false;
      }
      set((state) => ({ leases: { ...state.leases, [sessionId]: result.lease } }));
      return true;
    } catch {
      return false;
    }
  },

  releaseLease: async (sessionId: string) => {
    const api = bridge();
    const lease = get().leases[sessionId];
    if (!api || !lease) return false;
    try {
      const result = await api.lease.release(sessionId, lease.revision);
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      set((state) => ({ leases: { ...state.leases, [sessionId]: null }, error: null }));
      return result.released;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  setTaskAcceptance: async (taskId, status) => {
    const projectId = get().activeProjectId;
    const api = bridge();
    if (!projectId || !api?.setTaskAcceptance) return false;
    try {
      const result = await api.setTaskAcceptance({ projectId, taskId, status });
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      await get().refresh();
      return result.link !== null;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  updateDecision: async (input) => {
    const projectId = get().activeProjectId;
    const api = bridge();
    if (!projectId || !api?.updateDecision) return false;
    try {
      const result = await api.updateDecision({ projectId, ...input });
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      if (!result.decision) {
        set({ error: 'Decision revision changed; refreshed latest state.' });
        await get().refresh();
        return false;
      }
      await get().refresh();
      return true;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  updateMemory: async (input) => {
    const projectId = get().activeProjectId;
    const api = bridge();
    if (!projectId || !api?.updateMemory) return false;
    try {
      const result = await api.updateMemory({ projectId, ...input });
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      if (!result.memory) {
        set({ error: 'Memory revision changed; refreshed latest state.' });
        await get().refresh();
        return false;
      }
      await get().refresh();
      return true;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  updateProjectState: async (input) => {
    const projectId = get().activeProjectId;
    const api = bridge();
    if (!projectId || !api?.updateState) return false;
    try {
      const result = await api.updateState({ projectId, ...input });
      if (!result.success) {
        set({ error: result.error });
        return false;
      }
      if (!result.state) {
        set({ error: 'Project state revision changed; refreshed latest state.' });
        await get().refresh();
        return false;
      }
      await get().refresh();
      return true;
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },
}));
