/**
 * Project workspace IPC handlers — the Desktop's Project-first surface.
 *
 * ## What this surface is
 *
 * Entering a project shows the user ONE project state: the coordinator
 * conversation, the project tasks, and the working sessions. This file is the
 * only way the renderer gets any of it, and it answers in three shapes:
 *
 *   - `projects:state` — the whole project state, in one read.
 *   - `projects:coordinator:ensure` — the project's coordinator conversation,
 *     created on first use and durable afterwards.
 *   - `session:control:lease:*` — the per-session control lease, which is what
 *     decides who may direct a working session right now.
 *
 * ## Why the state is ONE read
 *
 * The project view shows a coordinator, a task list and a working-session
 * list side by side. If those came from three calls, the view could show a
 * coordinator that disagrees with the task bound to it — a picture that never
 * existed. So the Host projects them together and the renderer reads one
 * thing.
 *
 * ## Why the coordinator is created here
 *
 * The coordinator conversation is a normal Session that the PROJECT owns. It is
 * created through the Host's own session API (so the workspace binding, the
 * permission profile and the session row all come from the one authority), and
 * then bound to the project. Creating it anywhere else — in the renderer, in
 * the Agent Server — would put a second session authority next to the Host's.
 *
 * The binding is durable: the next call finds the session and says
 * `created: false`. Replacing the coordinator later does not change the
 * project's identity, its tasks or its memory.
 */

import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain } from 'electron';

import type {
  ProjectWorkspaceContinuityResult,
  ProjectWorkspaceCoordinatorResult,
  ProjectWorkspaceDecisionUpdateResult,
  ProjectWorkspaceLeaseResult,
  ProjectWorkspaceMemoryUpdateResult,
  ProjectWorkspaceReleaseResult,
  ProjectWorkspaceStateChangedEvent,
  ProjectWorkspaceStateResult,
  ProjectWorkspaceStateUpdateResult,
  ProjectWorkspaceStatusResult,
  ProjectWorkspaceTaskAcceptanceResult,
} from '../../contracts/project-workspace';
import {
  getDesktopHostProjectApi,
  getDesktopHostSessionApi,
  getDesktopHostSessionInputApi,
} from '../cli/desktop-host-api';
import { getCoreStoresOrNull } from '../db/core-connection';
import { getAgentServerPort } from '../agents/agent-server-lifecycle';
import { getLogger, LogComponent } from '../logging/logger';

/** Push a real-time project state change notification to all open renderer windows. */
export function broadcastProjectStateChanged(
  projectId: string,
  reason: string,
  sessionId?: string,
): void {
  if (!projectId) return;
  const payload: ProjectWorkspaceStateChangedEvent = {
    projectId,
    reason,
    ...(sessionId ? { sessionId } : {}),
  };
  try {
    const windows = BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send('project:state-changed', payload);
      }
    }
  } catch {
    // Headless / test environments without BrowserWindow ignore broadcasts.
  }
}

function projectIdForSession(sessionId: string): string | null {
  try {
    const stores = getCoreStoresOrNull();
    if (!stores) return null;
    const coord = stores.projects.getByCoordinatorSession(sessionId);
    if (coord) return coord.project_id;
    const link = stores.projects.getTaskLinkByWorkSession(sessionId);
    return link?.project_id ?? null;
  } catch {
    return null;
  }
}

let registered = false;

const logger = getLogger();
const pendingCoordinatorSessions = new Map<string, ReturnType<typeof ensureCoordinatorSession>>();

/** The lease the Desktop asks for when the user takes a session over. */
const DEFAULT_LEASE_TTL_MS = 5 * 60_000;

/** How many working sessions one status read may cover. */
const MAX_STATUS_SESSIONS = 64;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The live state of one session, as the Agent Server reports it.
 *
 * The Agent Server is the only surface that knows whether a session is
 * running right now — the session row records that a session exists, not
 * what it is doing. So the progress column reads the Agent Server, and a
 * session it has never seen is `null` rather than a guess.
 */
async function readAgentServerSessionStatus(port: number, sessionId: string): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/sessions/${encodeURIComponent(sessionId)}/status`);
    if (!response.ok) return null;
    const data = (await response.json()) as { status?: unknown };
    return typeof data.status === 'string' ? data.status : null;
  } catch {
    return null;
  }
}

/**
 * The project's coordinator conversation, created on first use.
 *
 * Three cases, and they are different:
 *
 *   - the project has no coordinator yet → create one and bind it;
 *   - the project has one and the session still exists → return it;
 *   - the project has one but the session is gone → the binding is stale, so
 *     it is replaced. A project whose coordinator row was deleted should not
 *     be permanently unusable, and a stale id would otherwise fail every
 *     later read of the project state.
 */
async function ensureCoordinatorSession(projectId: string): Promise<{ sessionId: string; created: boolean }> {
  const projectApi = getDesktopHostProjectApi();
  const sessionApi = getDesktopHostSessionApi();

  const project = await projectApi.getProject(projectId);
  if (!project) throw new Error(`Project "${projectId}" does not exist`);

  const boundSessionId = project.coordinator_session_id;
  if (isNonEmptyString(boundSessionId)) {
    const existing = await sessionApi.get(boundSessionId, { includeAllSessions: true });
    if (existing) return { sessionId: boundSessionId, created: false };
  }

  // The coordinator works in the project's own directory, so the workspace
  // binding is registered through the Host first — the Desktop never persists
  // a raw path on a session row.
  const workspace = await sessionApi.registerLocalDirectory(project.canonical_root);
  const created = await sessionApi.create({
    ...(workspace?.state === 'bound'
      ? {
          workspaceId: workspace.workspaceId,
          workspaceRootId: workspace.rootId,
          workspaceRelativePath: workspace.relativePath,
        }
      : {}),
    title: project.name ? `${project.name} 协调` : '项目协调',
    projectName: project.name,
    agentProfileId: 'project-coordinator',
  });
  await projectApi.bindCoordinatorSession(projectId, created.id);
  return { sessionId: created.id, created: true };
}

export function registerProjectWorkspaceHandlers(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle('projects:state', async (_event, rawProjectId: unknown): Promise<ProjectWorkspaceStateResult> => {
    if (!isNonEmptyString(rawProjectId)) {
      return { success: false, error: 'Invalid projectId: must be a non-empty string' };
    }
    try {
      const state = await getDesktopHostProjectApi().getProjectState(rawProjectId);
      return { success: true, state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('projects:state failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    'projects:continuity',
    async (_event, rawProjectId: unknown, rawOptions: unknown): Promise<ProjectWorkspaceContinuityResult> => {
      if (!isNonEmptyString(rawProjectId)) {
        return { success: false, error: 'Invalid projectId: must be a non-empty string' };
      }
      const opts = rawOptions && typeof rawOptions === 'object' ? (rawOptions as Record<string, unknown>) : {};
      const afterCursor = typeof opts.afterCursor === 'number' && Number.isSafeInteger(opts.afterCursor) && opts.afterCursor >= 0
        ? opts.afterCursor
        : undefined;
      const limit = typeof opts.limit === 'number' && Number.isSafeInteger(opts.limit) && opts.limit >= 1 && opts.limit <= 100
        ? opts.limit
        : 50;
      try {
        const continuity = await getDesktopHostProjectApi().getProjectContinuity(rawProjectId, {
          ...(afterCursor === undefined ? {} : { afterCursor }),
          limit,
        });
        return { success: true, continuity };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('projects:continuity failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'projects:continuity:updateState',
    async (_event, rawInput: unknown): Promise<ProjectWorkspaceStateUpdateResult> => {
      const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : null;
      if (!input || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.currentState)
          || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        return { success: false, error: 'Invalid project state update payload' };
      }
      const nextStep = typeof input.nextStep === 'string' ? input.nextStep : '';
      try {
        const state = await getDesktopHostProjectApi().updateProjectState({
          projectId: input.projectId,
          expectedRevision: input.expectedRevision,
          currentState: input.currentState,
          nextStep,
          source: { type: 'user_message', id: `desktop-ui:${randomUUID()}` },
        });
        if (state) broadcastProjectStateChanged(input.projectId, 'state-updated');
        return { success: true, state };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('projects:continuity:updateState failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'projects:tasks:acceptance',
    async (_event, rawInput: unknown): Promise<ProjectWorkspaceTaskAcceptanceResult> => {
      const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : null;
      if (!input || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.taskId)
          || (input.status !== 'accepted' && input.status !== 'rejected')) {
        return { success: false, error: 'Invalid task acceptance payload' };
      }
      try {
        const link = await getDesktopHostProjectApi().updateProjectTaskAcceptance({
          projectId: input.projectId,
          taskId: input.taskId,
          status: input.status,
          source: { type: 'user_message', id: `desktop-ui:${randomUUID()}` },
        });
        if (link) broadcastProjectStateChanged(input.projectId, `task-${input.status}`);
        return { success: true, link };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('projects:tasks:acceptance failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'projects:decisions:update',
    async (_event, rawInput: unknown): Promise<ProjectWorkspaceDecisionUpdateResult> => {
      const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : null;
      if (!input || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.key) || !isNonEmptyString(input.content)
          || (input.status !== 'proposed' && input.status !== 'accepted' && input.status !== 'superseded')
          || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        return { success: false, error: 'Invalid decision update payload' };
      }
      try {
        const decision = await getDesktopHostProjectApi().updateProjectDecision({
          projectId: input.projectId,
          key: input.key,
          content: input.content,
          status: input.status,
          expectedRevision: input.expectedRevision,
          source: { type: 'user_message', id: `desktop-ui:${randomUUID()}` },
        });
        if (decision) broadcastProjectStateChanged(input.projectId, `decision-${input.status}`);
        return { success: true, decision };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('projects:decisions:update failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'projects:memory:update',
    async (_event, rawInput: unknown): Promise<ProjectWorkspaceMemoryUpdateResult> => {
      const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : null;
      if (!input || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.key) || !isNonEmptyString(input.content)
          || (input.status !== 'candidate' && input.status !== 'active' && input.status !== 'superseded' && input.status !== 'retired')
          || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        return { success: false, error: 'Invalid memory update payload' };
      }
      try {
        const memory = await getDesktopHostProjectApi().updateProjectMemory({
          projectId: input.projectId,
          key: input.key,
          content: input.content,
          status: input.status,
          expectedRevision: input.expectedRevision,
          source: { type: 'user_message', id: `desktop-ui:${randomUUID()}` },
        });
        if (memory) broadcastProjectStateChanged(input.projectId, `memory-${input.status}`);
        return { success: true, memory };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('projects:memory:update failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle('projects:coordinator:ensure', async (_event, rawProjectId: unknown): Promise<ProjectWorkspaceCoordinatorResult> => {
    if (!isNonEmptyString(rawProjectId)) {
      return { success: false, error: 'Invalid projectId: must be a non-empty string' };
    }
    try {
      const pending = pendingCoordinatorSessions.get(rawProjectId);
      if (pending) {
        return { success: true, sessionId: (await pending).sessionId, created: false };
      }
      const creation = ensureCoordinatorSession(rawProjectId).finally(() => {
        pendingCoordinatorSessions.delete(rawProjectId);
      });
      pendingCoordinatorSessions.set(rawProjectId, creation);
      const { sessionId, created } = await creation;
      return { success: true, sessionId, created };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        'projects:coordinator:ensure failed',
        error instanceof Error ? error : new Error(message),
        undefined,
        LogComponent.DB,
      );
      return { success: false, error: message };
    }
  });

  ipcMain.handle('projects:workSessionStatus', async (_event, rawSessionIds: unknown): Promise<ProjectWorkspaceStatusResult> => {
    if (!Array.isArray(rawSessionIds)) {
      return { success: false, error: 'Invalid sessionIds: expected an array' };
    }
    const sessionIds = rawSessionIds.filter(isNonEmptyString).slice(0, MAX_STATUS_SESSIONS);
    if (sessionIds.length === 0) return { success: true, statuses: {} };
    try {
      const port = getAgentServerPort();
      if (port === null) return { success: true, statuses: {} };
      const entries = await Promise.all(
        sessionIds.map(async (sessionId) => {
          const status = await readAgentServerSessionStatus(port, sessionId);
          return [sessionId, status] as const;
        }),
      );
      const statuses: Record<string, string> = {};
      for (const [sessionId, status] of entries) {
        if (status !== null) statuses[sessionId] = status;
      }
      return { success: true, statuses };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        'projects:workSessionStatus failed',
        error instanceof Error ? error : new Error(message),
        undefined,
        LogComponent.DB,
      );
      return { success: false, error: message };
    }
  });

  ipcMain.handle('session:control:lease:get', async (_event, rawSessionId: unknown): Promise<ProjectWorkspaceLeaseResult> => {
    if (!isNonEmptyString(rawSessionId)) {
      return { success: false, error: 'Invalid sessionId: must be a non-empty string' };
    }
    try {
      const lease = await getDesktopHostSessionInputApi().readControlLease(rawSessionId);
      return { success: true, lease };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        'session:control:lease:get failed',
        error instanceof Error ? error : new Error(message),
        undefined,
        LogComponent.DB,
      );
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    'session:control:lease:acquire',
    async (_event, rawSessionId: unknown, rawRequestId: unknown, rawTtlMs: unknown): Promise<ProjectWorkspaceLeaseResult> => {
      if (!isNonEmptyString(rawSessionId)) {
        return { success: false, error: 'Invalid sessionId: must be a non-empty string' };
      }
      if (!isNonEmptyString(rawRequestId)) {
        return { success: false, error: 'Invalid requestId: must be a non-empty string' };
      }
      const ttlMs = typeof rawTtlMs === 'number' && Number.isSafeInteger(rawTtlMs) && rawTtlMs > 0
        ? rawTtlMs
        : DEFAULT_LEASE_TTL_MS;
      try {
        // A `null` lease is the ordinary answer to "somebody else holds this
        // session", not an error: the user simply may not take it over right
        // now, and the UI says so.
        const lease = await getDesktopHostSessionInputApi().acquireControlLease({
          sessionId: rawSessionId,
          requestId: rawRequestId,
          ttlMs,
        });
        if (lease) {
          const pid = projectIdForSession(rawSessionId);
          if (pid) broadcastProjectStateChanged(pid, 'lease-acquired', rawSessionId);
        }
        return { success: true, lease };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(
          'session:control:lease:acquire failed',
          error instanceof Error ? error : new Error(message),
          undefined,
          LogComponent.DB,
        );
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'session:control:lease:release',
    async (_event, rawSessionId: unknown, rawRevision: unknown): Promise<ProjectWorkspaceReleaseResult> => {
      if (!isNonEmptyString(rawSessionId)) {
        return { success: false, error: 'Invalid sessionId: must be a non-empty string' };
      }
      if (typeof rawRevision !== 'number' || !Number.isSafeInteger(rawRevision) || rawRevision < 1) {
        return { success: false, error: 'Invalid revision: must be a positive integer' };
      }
      try {
        const released = await getDesktopHostSessionInputApi().releaseControlLease(rawSessionId, rawRevision);
        if (released) {
          const pid = projectIdForSession(rawSessionId);
          if (pid) broadcastProjectStateChanged(pid, 'lease-released', rawSessionId);
        }
        return { success: true, released };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(
          'session:control:lease:release failed',
          error instanceof Error ? error : new Error(message),
          undefined,
          LogComponent.DB,
        );
        return { success: false, error: message };
      }
    },
  );
}
