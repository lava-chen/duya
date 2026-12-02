// conversation-store.ts - Zustand store for conversation/thread management

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Message, FileAttachment, MessageDelivery } from '@/types/message';
import {
  listThreadsIPC,
  getThreadIPC,
  createThreadIPC,
  deleteThreadIPC,
  archiveThreadIPC,
  unarchiveThreadIPC,
  listArchivedThreadsIPC,
  getProjectGroupsIPC,
  getNoProjectWorkspaceIPC,
  addRecentFolderIPC,
  addMessageIPC,
  getActiveProviderIPC,
  getAllSettingsIPC,
  listProvidersIPC,
  updateThreadIPC,
  truncateMessagesAfterIPC,
  truncateMessagesFromInclusiveIPC,
  type Message as IpcMessage,
} from '@/lib/ipc-client';
import { getAgentServerClient } from '@/lib/agent-http-client';
import { toast } from '@/components/ui/toast';
// Plan 582: stores live outside the React tree, so they cannot use the
// `useTranslation` hook. `t` reads the locale `I18nProvider` mirrors here.
import { t } from '@/i18n';
import { useContextUsageStore } from '@/stores/context-usage-store';
import { registerLoadedMessages, isSessionBusy } from '@/lib/stream-session-manager';
import { isPlaceholderThreadId } from '@/components/layout/sidebar/section-system';
import { peekUiServices } from '@/services';

// Thread interface - uses camelCase for frontend consistency
// generation is optional since older threads may not have it
export interface Thread {
  id: string;
  title: string;
  workingDirectory: string | null;
  projectName: string | null;
  createdAt: number;
  updatedAt: number;
  generation?: number;
  /** Provider ID for this thread */
  providerId?: string;
  /** Model name for this thread */
  model?: string;
  /** Parent session ID for sub-agent sessions */
  parentId?: string | null;
  /** Agent profile id (matches db: chat_sessions.agent_profile_id) */
  agentProfileId?: string | null;
  /** Agent type: 'main' | 'sub-agent' */
  agentType?: string;
  /** Agent name for display */
  agentName?: string;
  /** Plan 413e: 1 = plan-task session toggle on (persisted to sessions.extensions.plan_mode_enabled), 0 = off */
  planModeEnabled?: number;
  /** Plan 413e: 1 = goal mode session toggle on (persisted to sessions.extensions.goal_mode_enabled), 0 = off */
  goalModeEnabled?: number;
  /** Plan 331 Phase 4: 1 = pinned to sidebar top, 0 = normal. */
  pinned?: number;
  /**
   * Plan 549 (Track A/B): archive lifecycle. `archivedAt` is set when the
   * session row reaches status='archived'; `archivedPath` is the
   * rollout-relative destination of the JSONL after the rename. Both
   * fields are renderer-only — they shadow the SQL columns and are not
   * persisted to any localStorage snapshot. UI uses `archivedAt` to
   * render "归档于 X 天前" in the sidebar section.
   */
  archivedAt?: number | null;
  archivedPath?: string | null;
  rolloutPath?: string | null;
  /**
   * Plan 582 (G4): when the user last USED this session. Distinct from
   * `updatedAt`, which also moves on archiving, pinning and renaming — the
   * sidebar sorts on this so housekeeping does not reorder the list.
   */
  recencyAt?: number | null;
  /** Plan 582 (G4): start of the most recent turn. */
  lastTurnStartedAt?: number | null;
  runStatus?: 'draft' | 'running' | 'awaiting' | 'error' | 'done';
  source?: 'desktop' | 'cli' | 'web' | 'automations' | 'gateway' | 'wakeup' | 'subagent' | 'api';
  environment?: 'local' | 'worktree' | 'cloud';
  unreadAt?: number | null;
}

// Project group for sidebar display
export interface ProjectGroup {
  workingDirectory: string;
  projectName: string;
  threadCount: number;
  lastActivity: number;
  createdAt: number;
  isExpanded: boolean;
}

export type ProjectSortBy = 'priority' | 'lastActivity' | 'manual';
/**
 * Sidebar grouping modes.
 *
 * Claude parity (2026-10-26): Claude Code's sidebar is ALWAYS a list of
 * groups — there is no flat "all sessions" view. duya's old third mode
 * (`singleList`, labelled 「不分组」/「会话」) had no counterpart in the
 * reference product, so it is gone: two modes only, folder and date.
 */
export type ProjectGroupBy = 'byProject' | 'byDate';

// View types for state-driven UI
//
// `project` is the Project-first surface: the project's coordinator
// conversation in the middle, with the project's tasks and working sessions
// beside it. It is a view of its own and not a chat mode, because a project
// is not a session — the coordinator is one session inside it.
export type ViewType = 'home' | 'chat' | 'settings' | 'skills' | 'automation' | 'agents' | 'apps' | 'extensions' | 'project' | 'workflow';
// Plan 205: sub-views inside the `providers` settings tab.
// `provider-picker` lists the preset cards; `provider-edit` shows
// the inline edit form for the chosen preset (create) or existing
// provider (edit). Both are pages inside the settings tab, not
// modals.
export type SettingsTab =
  | 'general' | 'appearance' | 'providers'
  | 'provider-picker' | 'provider-edit'
  | 'extensions' | 'channels' | 'browser' | 'security'
  | 'usage' | 'data' | 'agents' | 'support' | 'memory' | 'hooks' | 'voice' | 'performance'
  | 'worktrees' | 'wake';

/**
 * Plan 205: the target of the `provider-edit` page. Either
 * `presetKey` is set (new provider) or `providerId` is set (edit
 * existing). The page reads this from the store and dispatches
 * the right flow.
 */
export interface ProviderEditTarget {
  /** New provider flow: which preset to prefill. */
  presetKey?: string;
  /** Edit existing provider flow. */
  providerId?: string;
}

/**
 * Persisted draft for a not-yet-created new chat. The user can type text
 * and attach files/images in the "new chat" composer without sending; the
 * draft survives navigation and app restarts (stored via zustand persist).
 * A real thread is only created when the user sends the message.
 */
export interface NewChatDraft {
  text: string;
  attachments: FileAttachment[];
  /** Whether the draft has any content (text or attachments). */
  hasContent: boolean;
}

/** Empty new-chat draft reused as the initial / cleared value. */
export const EMPTY_NEW_CHAT_DRAFT: NewChatDraft = {
  text: '',
  attachments: [],
  hasContent: false,
};

interface ConversationState {
  // View state for zero-router UI
  currentView: ViewType;
  settingsTab: SettingsTab;
  // View to restore when leaving settings; null when no snapshot was taken.
  previousView: ViewType | null;
  // Plan 205: the current provider edit target. Cleared on
  // navigation away from `provider-edit`.
  providerEditTarget: ProviderEditTarget | null;

  // Existing state
  threads: Thread[];
  /**
   * Plan 549 (Track B): cached copy of the archived-session roster
   * returned by `db:session:listArchived`. Kept separate from `threads`
   * so active and archived never mix in the same render path. Populated
   * lazily by `loadArchivedThreads` after first mount; the sidebar
   * section only renders when this is non-empty.
   */
  archivedThreads: Thread[];
  activeThreadId: string | null;
  /**
   * The project the user is inside, when the current view is the project
   * workspace.
   *
   * Navigation state, and it lives here rather than in the project store
   * because this store is the one that is persisted: a restart must land the
   * user back in the project they were in, with the coordinator conversation
   * and the project's work beside it.
   */
  activeProjectId: string | null;
  messages: Record<string, Message[]>;
  isHydrated: boolean;
  projects: ProjectGroup[];
  collapsedProjects: Set<string>;
  lastSyncAt: number; // Timestamp of last sync with database
  expandedThreads: Set<string>; // Thread IDs whose children are visible in sidebar
  parentSessionId: string | null; // Parent session ID when viewing a sub-agent
  projectSortBy: ProjectSortBy; // Sidebar project sort order
  projectGroupBy: ProjectGroupBy; // Sidebar project grouping mode
  /** Canonical path of the shared no-project workspace (~/.duya/workspace).
   *  Empty string until loaded from the backend. Sessions whose
   *  workingDirectory equals this value are grouped under "无项目". */
  noProjectWorkspace: string;

  // Plan: lazy new-chat draft. Clicking "new chat" only opens an empty
  // composer (no real thread). Text + attachments are kept in a global
  // draft that survives navigation and restarts (persisted below). A real
  // thread is created and shown in the sidebar only when the user sends.
  newChatDraft: NewChatDraft;
  /** True while the "new chat" composer is open with no backing thread. */
  isNewChatDrafting: boolean;
  /** Host session whose trusted workspace binding may be reused by the draft. */
  newChatSourceSessionId: string | null;
  /** Project preselected for the next new-chat composer (from a project-group
   *  "new thread" entry). Consumed by NewChatView as its initial project. */
  newChatPresetProject: { workingDirectory: string; projectName: string } | null;

  // Plan 491 P0.1: message delivery phase tracking (renderer-only, not persisted).
  // Keyed by threadId, then messageId. Tracks sending → sent/failed lifecycle.
  messageDelivery: Record<string, Record<string, MessageDelivery>>;

  // Actions
  setCurrentView: (view: ViewType) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  /** Plan 205: enter the provider edit page with the given target. */
  enterProviderEdit: (target: ProviderEditTarget) => void;
  /** Plan 205: clear the provider edit target on navigation away. */
  clearProviderEdit: () => void;
  enterSettings: () => void;
  exitSettings: () => void;
  createThread: (options?: { workingDirectory?: string; projectName?: string; providerId?: string; model?: string; noProject?: boolean; agentProfileId?: string | null }) => Promise<Thread | null>;
  deleteThread: (id: string) => void;
  /** Plan 506 (C2): archive a session — drops it from the active list and
   *  moves its rollout files under the archive tree. Plan 582 (G2): also
   *  covers the session's whole spawn subtree, resolves only after the main
   *  process has committed, surfaces a toast when it refuses because a turn
   *  is still running somewhere in that subtree, and returns whether the
   *  archive actually happened so batch callers can count honestly. */
  archiveThread: (id: string) => Promise<boolean>;
  /** Plan 549 (Track A/B): unarchive — restores a session to the active
   *  list. Backend also reverses the file rename; the row disappears
   *  from `archivedThreads` and re-appears on the next `loadThreads`
   *  (we don't synthesize a row here to avoid divergent state). */
  unarchiveThread: (id: string) => Promise<void>;
  /** Plan 549 (Track B): fetch the archived roster from the main process
   *  and stash it in `archivedThreads`. Idempotent; safe to call on
   *  mount and after any archive/unarchive round-trip. */
  loadArchivedThreads: () => Promise<void>;
  setActiveThread: (id: string) => void;
  /** The project the user is inside, or null when they are not. */
  setActiveProject: (projectId: string | null) => void;
  goToParentSession: () => void;
  addMessage: (threadId: string, message: Message, options?: { persist?: boolean; syncTitle?: boolean; updateTitle?: boolean }) => void;
  clearMessages: (threadId: string) => void;
  rewindToMessage: (threadId: string, messageId: string) => Promise<{ restoredFiles?: string[] }>;
  /**
   * Edit-and-resend: delete the target user message AND everything after it
   * (inclusive), then reload. The caller is responsible for sending the new
   * (edited) message after this resolves.
   */
  deleteMessageAndAfter: (threadId: string, messageId: string) => Promise<{ restoredFiles?: string[] }>;
  updateThreadTitle: (id: string, title: string, options?: { sync?: boolean }) => void;
  setThreadWorkingDirectory: (id: string, workingDirectory: string, projectName: string) => void;
  setThreadModel: (id: string, model: string, providerId?: string) => void;
  /** Plan 413e: update the plan-task session toggle on the thread (local state only; DB persistence via session.setPlanMode IPC). */
  setThreadPlanMode: (id: string, enabled: boolean) => void;
  /** Plan 413e: update the goal mode session toggle on the thread (local state only; DB persistence via session.setGoalMode IPC). */
  setThreadGoalMode: (id: string, enabled: boolean) => void;
  /** Plan 331 Phase 4: pin/unpin a thread (local + DB IPC). Pinned threads
   *  surface to the top of the sidebar across restarts. */
  setThreadPinned: (id: string, pinned: boolean) => void;
  addProjectFolder: (workingDirectory: string) => Promise<ProjectGroup | null>;
  toggleProjectExpanded: (workingDirectory: string) => void;
  collapseAllProjects: () => void;
  expandAllProjects: () => void;
  setProjectSortBy: (sortBy: ProjectSortBy) => void;
  setProjectGroupBy: (groupBy: ProjectGroupBy) => void;
  toggleThreadExpanded: (threadId: string) => void;
  loadFromDatabase: (options?: { hydrateActiveTranscript?: boolean }) => Promise<void>;
  loadThreadMessages: (
    threadId: string,
    options?: {
      force?: boolean;
      /**
       * A transcript that has ALREADY been read for this navigation.
       *
       * The type is the reader's own, so the two can never drift apart.
       */
      transcript?: Awaited<ReturnType<typeof getThreadIPC>>;
    },
  ) => Promise<void>;
  syncThreadToDatabase: (thread: Thread) => Promise<void>;
  /** @deprecated Plan 317: frontend no longer writes chat messages; the Agent worker is the authoritative writer. */
  syncMessageToDatabase: (threadId: string, message: Message) => Promise<void>;
  syncThreadTitleToDatabase: (id: string, title: string) => Promise<void>;
  forceSync: () => Promise<void>; // Force immediate sync with database

  // Lazy new-chat draft actions.
  /** Open the blank "new chat" composer (no thread yet). Restores any
   *  previously saved draft. */
  startNewChat: (project?: { workingDirectory: string; projectName: string } | null) => void;
  /** Consume (and clear) the preset project after NewChatView applied it. */
  clearNewChatPresetProject: () => void;
  /** Persist the in-progress draft (text + attachments). */
  updateNewChatDraft: (draft: NewChatDraft) => void;
  /** Clear the saved draft after a successful send. */
  clearNewChatDraft: () => void;
  /** Leave the new-chat composer without clearing the draft (e.g. the user
   *  navigated to an existing session). */
  exitNewChatDraft: () => void;

  // Plan 491 P0.1: message delivery phase actions.
  /** Set the delivery phase for a message. */
  setMessageDelivery: (threadId: string, messageId: string, delivery: MessageDelivery) => void;
  /** Get the delivery phase for a message. */
  getMessageDelivery: (threadId: string, messageId: string) => MessageDelivery | undefined;
  /** Clear all delivery state for a thread (on thread switch / unload). */
  clearThreadDelivery: (threadId: string) => void;
}

// BroadcastChannel for cross-tab synchronization
const SYNC_CHANNEL_NAME = 'duya-sync';
let syncChannel: BroadcastChannel | null = null;

// Initialize BroadcastChannel for browser environments
function getSyncChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined') return null;
  if (!syncChannel) {
    try {
      syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      console.log('[Sync] BroadcastChannel initialized');
    } catch (error) {
      // BroadcastChannel not supported
      console.log('[Sync] BroadcastChannel not supported:', error);
      return null;
    }
  }
  return syncChannel;
}

// Check if running in Electron
function isElectron(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI;
}

// Notify other windows/tabs about thread changes
function notifyThreadsChanged() {
  if (isElectron()) {
    // In Electron: use IPC for cross-window sync (BroadcastChannel causes duplicates in Electron)
    if (window.electronAPI?.sync?.notifyThreadsChanged) {
      window.electronAPI.sync.notifyThreadsChanged();
    }
  } else {
    // In browser: use BroadcastChannel for cross-tab sync
    const channel = getSyncChannel();
    if (channel) {
      channel.postMessage({ type: 'THREADS_CHANGED', timestamp: Date.now() });
    }
  }
}

/**
 * Window size used to bucket message timestamps for equality. Two user
 * messages sent within the same window that share role + content are
 * treated as the same logical message (id-independent). Smaller than a
 * second so sub-second SSE timing skew never produces a false miss;
 * larger than a second so a legitimate retry by the user seconds later
 * is preserved as a separate entry.
 */
export const OPTIMISTIC_DEDUPE_WINDOW_MS = 5_000;

/**
 * True when `id` is a *placeholder* bot thread id (`bot:<agentId>` —
 * one colon), as opposed to a real bot session (`bot:<agentId>:<sessionId>`
 * — two colons) or any other thread kind.
 *
 * Placeholder ids are UI-only state produced by `resolveBotOpenThreadId`
 * (sidebar/sidebar/bot-contacts.ts) when the user opens a bot that has
 * never sent a message. They never correspond to a row in
 * `chat_sessions`, and two consumers must keep this in mind:
 *
 *   - `partialize` must NOT write them to localStorage; they would
 *     resurrect as orphan ids on next boot and the welcome screen
 *     would not recover.
 *   - `loadFromDatabase`'s "orphan cleanup" branch must NOT clear an
 *     active placeholder; doing so makes the click that opened the bot
 *     look like a no-op (the view briefly flashes the bot chat shell
 *     then snaps back to the welcome screen).
 *
 * Room placeholder ids (`room:<roomId>`) are not currently produced, but the
 * predicate is written generally in `section-system.ts` in case future
 * sections adopt the same shape. This is a thin delegation to the single
 * source of truth `isPlaceholderThreadId` (plan 505).
 */
export function isPlaceholderBotThreadId(
  id: string | null | undefined,
): boolean {
  return isPlaceholderThreadId(id, 'bot');
}

/**
 * Pure function form of the persist `partialize` selector for the
 * conversation store. Plan 491 P2.5: drop placeholder bot ids
 * (`bot:<agentId>`) from persistence. They are in-memory UI state —
 * the bot has never sent a message, there is no chat_sessions row
 * for it, and resurrecting it on next boot would just be cleared
 * again by `loadFromDatabase`'s orphan cleanup, leaving the user
 * stranded on the welcome screen.
 *
 * Exported separately so unit tests can lock in the placeholder
 * round-trip without spinning up localStorage / jsdom — the
 * persistence layer just delegates to this function.
 */
export function partializeConversationState<T extends Pick<ConversationState, 'activeThreadId'>>(state: T): T {
  if (isPlaceholderBotThreadId(state.activeThreadId)) {
    return { ...state, activeThreadId: null };
  }
  return state;
}

/**
 * The state persistence hands back: the store state, except that the two
 * `Set` fields arrive as JSON arrays.
 */
type HydratedConversationInput = Omit<ConversationState, 'collapsedProjects' | 'expandedThreads'> & {
  collapsedProjects: Set<string> | string[];
  expandedThreads: Set<string> | string[];
};

/** Coerce a persisted array (or an already-restored Set) back into a Set. */
function toStringSet(value: unknown): Set<string> {
  if (value instanceof Set) {
    return value as Set<string>;
  }
  if (Array.isArray(value)) {
    return new Set(value.filter((entry): entry is string => typeof entry === 'string'));
  }
  return new Set<string>();
}

/**
 * Normalise the state persistence just restored, and publish "hydration
 * is complete" through it.
 *
 * WHY THIS EXISTS
 *
 * `zustand/persist` restores the saved state with a single write:
 * `set(merge(persistedState, currentState), true)`. Everything the merge
 * returns is therefore visible to every subscriber.
 *
 * The previous implementation did the normalisation in
 * `onRehydrateStorage`, whose callback runs AFTER that write and mutates
 * the state object in place. The field values changed, but no subscriber
 * was ever told — the write had already happened.
 *
 * `isHydrated` was set that way, so the UI kept rendering
 * `isHydrated === false` after persistence had already finished. The
 * consequences were all user-visible:
 *
 *   - the boot splash waited for the 5s watchdog instead of for the
 *     store,
 *   - the sidebar waited for `isHydrated` before loading the session
 *     list from SQLite,
 *   - the welcome-screen project dropdown and composer waited for
 *     `isHydrated` before accepting input.
 *
 * Doing the normalisation inside `merge` puts every restored value into
 * the single write persistence already performs, so subscribers see the
 * hydrated state — `isHydrated: true` included — on the same tick.
 */
export function normalizeHydratedConversationState(
  state: HydratedConversationInput,
): ConversationState {
  const next = { ...state } as unknown as ConversationState;
  next.isHydrated = true;
  // Older snapshots may point at the removed project list page.
  if ((state.currentView as unknown) === 'projects') next.currentView = 'home';
  next.collapsedProjects = toStringSet(next.collapsedProjects);
  next.expandedThreads = toStringSet(next.expandedThreads);
  next.lastSyncAt = typeof next.lastSyncAt === 'number' ? next.lastSyncAt : 0;
  next.newChatDraft = normalizePersistedDraft(next.newChatDraft);
  next.projectSortBy = migratePersistedSort(next.projectSortBy);
  next.projectGroupBy = migratePersistedGroup(next.projectGroupBy, state);
  return next;
}

/**
 * Normalise a persisted draft (older saves may lack `hasContent` or
 * `attachments`). `hasContent` is derived so the composer can detect a
 * non-empty draft reliably.
 */
function normalizePersistedDraft(value: unknown): NewChatDraft {
  if (!value || typeof value !== 'object') {
    return EMPTY_NEW_CHAT_DRAFT;
  }
  const draft = value as Partial<NewChatDraft>;
  const text = typeof draft.text === 'string' ? draft.text : '';
  const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  return { text, attachments, hasContent: text.trim().length > 0 || attachments.length > 0 };
}

/** Migrate old sort state to the new model. */
function migratePersistedSort(value: unknown): ProjectSortBy {
  if (value === 'createdAt') return 'priority';
  if (value === 'name') return 'manual';
  if (value === 'priority' || value === 'lastActivity' || value === 'manual') return value;
  return 'lastActivity';
}

/** Migrate old group state to the new model. */
function migratePersistedGroup(value: unknown, state: HydratedConversationInput): ProjectGroupBy {
  const legacyGroup = (state as unknown as Record<string, unknown>).projectFilter as string | undefined;
  if (legacyGroup && !value) return 'byDate';
  if (value === 'byProject' || value === 'byDate') return value;
  // 'singleList' was removed on 2026-10-26 (Claude Code has no flat session
  // list). Existing saves land on date groups, which is what Claude shows
  // by default.
  return 'byDate';
}

/**
 * Stable identity for the optimistic-dedupe bucket: (role, content
 * shape, time-window). Two user messages that land in the same bucket
 * are the same logical send — the renderer and the agent worker may
 * have given them different UUIDs (renderer-side optimistic vs.
 * DB-assigned), but the user only typed once.
 *
 * Exported so both `mergeInFlightOptimisticMessages` (post-DB-load
 * merge) and `addMessage` (write-time dedupe) can share one definition
 * and never drift.
 */
export function optimisticBucketKey(m: Pick<Message, 'role' | 'content' | 'timestamp'>): string {
  const ts = typeof m.timestamp === 'number' ? m.timestamp : 0;
  return `${m.role}|${typeof m.content === 'string' ? m.content : 'blocks'}|${Math.round(ts / OPTIMISTIC_DEDUPE_WINDOW_MS)}`;
}

/**
 * True when a local user row and a persisted user row are the same logical
 * send. Content must match exactly; the timestamps only need to be within
 * `OPTIMISTIC_DEDUPE_WINDOW_MS` of each other.
 *
 * This is a real distance check rather than the bucket-index comparison that
 * `optimisticBucketKey` performs. Bucketing on `Math.round(ts / WINDOW)` has a
 * discontinuity at every window edge, so a DB row 1 ms away from its optimistic
 * twin lands in a *different* bucket whenever the pair straddles a multiple of
 * the window — and the optimistic copy then survives as a visible duplicate.
 */
function isSameLogicalUserSend(a: Message, b: Message): boolean {
  if (a.role !== 'user' || b.role !== 'user') return false;
  const ac = typeof a.content === 'string' ? a.content : null;
  const bc = typeof b.content === 'string' ? b.content : null;
  // Block-shaped content has no cheap structural identity; fall back to the
  // shared bucket key so behaviour is unchanged for that rare case.
  if (ac === null || bc === null) return optimisticBucketKey(a) === optimisticBucketKey(b);
  if (ac !== bc) return false;
  const at = typeof a.timestamp === 'number' ? a.timestamp : 0;
  const bt = typeof b.timestamp === 'number' ? b.timestamp : 0;
  return Math.abs(at - bt) <= OPTIMISTIC_DEDUPE_WINDOW_MS;
}

/**
 * Journal boundary events (plan 441) persist message rows under a
 * deterministic event id `journal:<sourceMsgId>:<kind>`; the original
 * message id — the renderer's clientMsgId — only survives embedded inside
 * that string. The optimistic-dedupe contract ("persisted user row reuses
 * the clientMsgId, so id matching is timestamp-independent") therefore
 * needs both sides unwrapped before comparing ids, or a worker cold start
 * (> OPTIMISTIC_DEDUPE_WINDOW_MS) re-renders the user message twice.
 *
 * Message ids never contain colons (crypto.randomUUID()), so this pattern
 * cannot false-positive on real ids. `journal-rebase:...` fallback ids
 * deliberately do NOT match (no colon right after "journal"). Mirrors
 * `deterministicEventId` in packages/agent/src/journal/Journal.ts — keep
 * the two in sync.
 */
export function unwrapJournalMessageId(id: string | null | undefined): string {
  if (!id) return '';
  const match = /^journal:(.+):([a-z_]+)$/.exec(id);
  return match ? match[1] : id;
}

/**
 * Pure helper for `loadThreadMessages`'s streaming-session merge branch.
 *
 * Returns the merged list (DB rows + any user message that is genuinely still
 * local-only) plus counts for diagnostics. The DB rows always win.
 *
 * IMPORTANT — `local` is the WHOLE store transcript (`messages[threadId]`),
 * not just the in-flight optimistic send. Every row in it that the DB already
 * has must therefore be dropped, or the merge re-appends the conversation to
 * itself. Only user rows can legitimately be local-only: `addMessage` has
 * exactly two call sites (App.tsx send + tool-timeout retry) and both push a
 * user message, while assistant / tool / system content reaches the store
 * solely through DB rows and live assistant output renders from
 * StreamSessionManager's event cache instead of from here.
 *
 * Exported for unit testing; see conversation-store.mergeInFlight.test.ts.
 */
export function mergeInFlightOptimisticMessages(
  persisted: Message[],
  local: Message[],
): { merged: Message[]; droppedOptimistic: number; keptOptimistic: number } {
  const persistedUsers = persisted.filter((m) => m.role === 'user');
  /**
   * Id-based dedupe. The renderer mints the optimistic message id and threads
   * it through to the worker, which persists the user row with that SAME id.
   * When the persistent row is echoed back, its id equals the local optimistic
   * bubble's id, so the optimistic copy is dropped by id alone. This is
   * timestamp-independent — it stays correct even when the queued-turn
   * pipeline persists the row seconds/minutes after the client send (the 5s
   * window mis-matches and would otherwise leak a duplicate).
   */
  const persistedIds = new Set(persisted.map((p) => unwrapJournalMessageId(p.id)));
  const merged = [...persisted];
  let droppedOptimistic = 0;
  let keptOptimistic = 0;
  for (const m of local) {
    // Non-user local rows are always echoes of rows `persisted` already
    // contains. Appending them duplicated the entire transcript on every
    // forced reload of a streaming session, growing by one full copy per
    // reload until the run ended.
    if (m.role !== 'user') continue;
    if ((m.id && persistedIds.has(unwrapJournalMessageId(m.id))) || persistedUsers.some((p) => isSameLogicalUserSend(p, m))) {
      droppedOptimistic++;
      continue;
    }
    keptOptimistic++;
    merged.push(m);
  }
  return { merged, droppedOptimistic, keptOptimistic };
}

/**
 * Pure write-time guard used by `addMessage`: returns true when
 * `candidate` should be dropped because `existing` already contains an
 * optimistic user message in the same content window. Mirrors the
 * dedupe rule used by `mergeInFlightOptimisticMessages` (DB rows win)
 * so both layers agree on what counts as "the same send".
 *
 * Non-user candidates and candidates without `metadata.optimistic` are
 * always considered unique (caller still wants to write them).
 */
export function isDuplicateOptimisticUser(
  existing: ReadonlyArray<Message>,
  candidate: Message,
): boolean {
  if (candidate.role !== 'user' || candidate.metadata?.optimistic !== true) return false;
  const newKey = optimisticBucketKey(candidate);
  return existing.some(
    (m) => m.role === 'user' && m.metadata?.optimistic === true && optimisticBucketKey(m) === newKey,
  );
}

/**
 * Memory hygiene decision for `setActiveThread`: the transcripts of sessions
 * the user navigated away from are dropped — `loadThreadMessages` reloads
 * them from the DB on demand, so the renderer no longer accumulates every
 * opened session's history for its lifetime.
 *
 * A session with a live turn must be kept: `useStreamingActions` subtracts
 * DB-covered events from the stream timeline using the in-memory rows, and
 * the stream may still append optimistic entries to them.
 */
export function isThreadEvictable(
  prevThreadId: string | null,
  nextThreadId: string,
  isBusy: (threadId: string) => boolean,
): boolean {
  return !!prevThreadId
    && prevThreadId !== nextThreadId
    && !isBusy(prevThreadId);
}

export function mapIpcMessagesToStore(messages: IpcMessage[]): Message[] {
  return messages.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    displayContent: m.displayContent ?? undefined,
    name: m.name ?? undefined,
    tool_call_id: m.toolCallId ?? undefined,
    timestamp: m.createdAt,
    ...(m.runId === undefined ? {} : { runId: m.runId }),
    tokenUsage: m.tokenUsage
      ? (typeof m.tokenUsage === 'string'
          ? JSON.parse(m.tokenUsage)
          : m.tokenUsage)
      : undefined,
    msgType: (m.msgType || undefined) as Message['msgType'],
    thinking: m.thinking ?? undefined,
    toolName: m.toolName ?? undefined,
    toolInput: m.toolInput ?? undefined,
    parentToolCallId: m.parentToolCallId ?? undefined,
    vizSpec: m.vizSpec ?? undefined,
    status: m.status ?? undefined,
    seqIndex: m.seqIndex ?? undefined,
    durationMs: m.durationMs ?? undefined,
    subAgentId: m.subAgentId ?? undefined,
    attachments: m.attachments ?? undefined,
    source: m.source ?? undefined,
    sendMessageMeta: m.sendMessageMeta ?? undefined,
    // Compaction markers must survive the reload so MessageItem picks the
    // CompactSummary branch after persistence (dbMessageToMessage feeds them).
    isCompactSummary: m.isCompactSummary ?? undefined,
    compactBoundaryId: m.compactBoundaryId ?? undefined,
    compactedMessageCount: m.compactedMessageCount ?? undefined,
  }));
}

/**
 * Plan 582 (G7): apply a patch to a thread in BOTH the active list and the
 * archived roster.
 *
 * The store keeps `threads` (active) and `archivedThreads` (Plan 549 Track B)
 * as two separate arrays, but several per-thread actions used to map only
 * `threads`. For a row living in the archived section that meant the local
 * state silently diverged from the DB: rename showed no effect, pin left no
 * visual trace, and delete left the row on screen until some later
 * archive/unarchive happened to refetch the roster.
 *
 * Mapping both arrays keeps the UI truthful regardless of which section the
 * row is rendered in.
 */
function patchThreadLocal(
  state: { threads: Thread[]; archivedThreads: Thread[] },
  id: string,
  patch: (t: Thread) => Thread,
): Pick<{ threads: Thread[]; archivedThreads: Thread[] }, 'threads' | 'archivedThreads'> {
  const apply = (list: Thread[]) => list.map((t) => (t.id === id ? patch(t) : t));
  return { threads: apply(state.threads), archivedThreads: apply(state.archivedThreads) };
}

/**
 * Plan 582 (G7): look a thread up in either roster. Actions that persist to
 * the DB used to read `threads` only, so a rename on an archived row updated
 * local state but skipped the DB write entirely.
 */
function findThreadLocal(state: { threads: Thread[]; archivedThreads: Thread[] }, id: string): Thread | undefined {
  return state.threads.find((t) => t.id === id) ?? state.archivedThreads.find((t) => t.id === id);
}

export const useConversationStore = create<ConversationState>()(
  persist(
    (set, get) => ({
      // View state
      currentView: 'home',
      settingsTab: 'general',
      previousView: null,
      providerEditTarget: null,

      // Existing state
      threads: [],
      // Plan 549 (Track B): empty until `loadArchivedThreads` resolves;
      // the sidebar section hides itself when this is empty.
      archivedThreads: [],
      activeThreadId: null,
      activeProjectId: null,
      messages: {},
      isHydrated: false,
      projects: [],
      collapsedProjects: new Set<string>(),
      expandedThreads: new Set<string>(),
      parentSessionId: null,
      projectSortBy: 'lastActivity',
      // Claude parity (2026-10-26): Claude Code's sidebar opens on date
      // groups (Today / Yesterday / Previous 7 days / Older), so duya does
      // the same for fresh installs.
      projectGroupBy: 'byDate',
      noProjectWorkspace: '',
      newChatDraft: EMPTY_NEW_CHAT_DRAFT,
      isNewChatDrafting: false,
      newChatSourceSessionId: null,
      newChatPresetProject: null,
      // Plan 491 P0.1: message delivery phase tracking (renderer-only, not persisted)
      messageDelivery: {},
      lastSyncAt: 0, // Initialize to 0 to force first sync

      setCurrentView: (view) => {
        // Navigating to another view (settings, skills, bridge, ...) while the
        // lazy new-chat composer is open should leave draft mode so the target
        // view actually renders. The unsent draft content is kept — it is
        // restored when the user clicks "new chat" again.
        set({ currentView: view, isNewChatDrafting: false });
      },
      setSettingsTab: (tab) => {
        // Legacy ids (plugins/skills/mcp) used to funnel into the extensions
        // page, and `extensions` itself was a settings tab before it was
        // promoted to a top-level view. None of them are settings tabs any
        // more, so map them to the default tab — otherwise a stale caller
        // (or restored persisted state) lands on a pane that renders nothing.
        const legacy: Record<string, SettingsTab> = {
          plugins: 'general',
          skills: 'general',
          mcp: 'general',
          extensions: 'general',
        };
        set({ settingsTab: legacy[tab] ?? tab });
      },
      enterProviderEdit: (target) =>
        set({ settingsTab: 'provider-edit', providerEditTarget: target }),
      clearProviderEdit: () => set({ providerEditTarget: null }),
      enterSettings: () => {
        const { currentView } = get();
        // Don't overwrite a still-valid snapshot if the user re-enters settings
        // from somewhere else (e.g. a settings link inside another view).
        if (currentView === 'settings') return;
        // Leaving the lazy new-chat composer must exit draft mode (same as
        // setCurrentView), otherwise App keeps rendering NewChatView over the
        // settings page. The unsent draft content is kept and restored when
        // the user clicks "new chat" again.
        set({ previousView: currentView, currentView: 'settings', isNewChatDrafting: false });
      },
      exitSettings: () => {
        const { previousView, activeThreadId } = get();
        // Default fallback: if no snapshot was taken, prefer 'chat' (which will
        // show WelcomeView when no thread is active) over the bare 'home' shell.
        const restored = previousView ?? (activeThreadId ? 'chat' : 'home');
        set({ currentView: restored, previousView: null });
      },

      createThread: async (options) => {
        const { threads, activeThreadId, noProjectWorkspace, newChatSourceSessionId } = get();
        const sourceSessionId = activeThreadId ?? newChatSourceSessionId;
        const uiServices = peekUiServices();
        const hostManagedWeb = uiServices?.platform === 'web';

        // Determine working directory: use provided, or fall back to active thread's
        let workingDirectory: string | null | undefined = options?.workingDirectory;
        let projectName: string | null | undefined = options?.projectName;

        // No-project session: pin to the shared ~/.duya/workspace.
        if (options?.noProject && !hostManagedWeb) {
          workingDirectory = noProjectWorkspace || (await getNoProjectWorkspaceIPC());
          projectName = null;
        }

        if (!workingDirectory && activeThreadId) {
          const activeThread = threads.find(t => t.id === activeThreadId);
          if (activeThread?.workingDirectory) {
            workingDirectory = activeThread.workingDirectory;
            projectName = activeThread.projectName;
          }
        }

        // A Host-backed surface that CAN register a directory starts a session
        // in a folder the user named. One that cannot reuses the binding an
        // existing Host session already holds — the worker still needs a
        // workspace to run in, and inventing one is not an option.
        if (hostManagedWeb && !sourceSessionId && !workingDirectory) {
          return null;
        }
        // If still no workingDirectory, return null to signal caller to prompt for folder selection.
        // A Web session uses its selected Host session's binding instead.
        if (!workingDirectory && !hostManagedWeb) {
          return null;
        }

        // Use provided providerId and model, or fall back to active provider.
        // Treat empty strings as "not provided" so the fallback triggers.
        let providerId = options?.providerId || undefined;
        let model = options?.model || undefined;
        const agentProfileId = options?.agentProfileId || null;

        // If the caller gave neither provider nor model, prefer the model the
        // user last picked in a composer (settings.lastSelectedModel, stored
        // as "[ProviderName] modelId") so new threads carry the user's choice
        // instead of silently resetting to the provider default. Falls back
        // to the active provider below when the remembered provider is gone.
        if (!providerId && !model) {
          try {
            const rawSettings = await getAllSettingsIPC();
            const remembered = rawSettings.lastSelectedModel;
            const match = remembered?.match(/^\[([^\]]+)\]\s*(.+)$/);
            if (match) {
              const providers = await listProvidersIPC();
              const provider = providers.find((p) => p.name === match[1]);
              if (provider) {
                providerId = provider.id;
                model = match[2].replace(/^"|"$/g, '');
              }
            }
          } catch {
            // Ignore; fall through to the active provider default.
          }
        }

        // If not provided, get from active provider
        if (!providerId) {
          try {
            const activeProvider = await getActiveProviderIPC();
            if (activeProvider) {
              providerId = activeProvider.id;
              // Try to get default model from provider options.
              // Plan 209: prefer enabled_models[0], then defaultModel, then model.
              if (!model && activeProvider.options) {
                try {
                  const providerOptions = JSON.parse(activeProvider.options);
                  if (Array.isArray(providerOptions.enabled_models) && providerOptions.enabled_models.length > 0) {
                    model = providerOptions.enabled_models[0];
                  } else {
                    model = providerOptions.defaultModel || providerOptions.model;
                  }
                } catch {
                  // Ignore parse error
                }
              }
            }
          } catch {
            // Ignore error, will use defaults
          }
        }

        const now = Date.now();
        const thread: Thread = {
          id: crypto.randomUUID(),
          title: 'New Thread',
          workingDirectory: workingDirectory ?? null,
          projectName: projectName ?? null,
          createdAt: now,
          updatedAt: now,
          providerId,
          model,
          agentProfileId,
        };

        if (hostManagedWeb) {
          try {
            // A directory the user named becomes a workspace BINDING the Host
            // issues; a session with no directory of its own reuses the
            // binding the selected Host session already holds. Either way the
            // session carries a binding, never a raw path.
            const hostThread = await createThreadIPC({
              id: thread.id,
              title: thread.title,
              model: thread.model,
              providerId: thread.providerId,
              ...(workingDirectory ? { registerDirectory: workingDirectory } : {}),
              ...(sourceSessionId ? { sourceSessionId } : {}),
            });
            if (!hostThread) return null;
            set((state) => ({
              threads: [hostThread, ...state.threads],
              activeThreadId: hostThread.id,
              newChatSourceSessionId: null,
              messages: { ...state.messages, [hostThread.id]: [] },
            }));
            notifyThreadsChanged();
            return hostThread;
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Workspace binding unavailable';
            toast.error('无法创建 Web 对话', { description: message });
            return null;
          }
        }

        set((state) => ({
          threads: [thread, ...state.threads],
          activeThreadId: thread.id,
          messages: {
            ...state.messages,
            [thread.id]: [],
          },
        }));

        // Sync to database asynchronously
        get().syncThreadToDatabase(thread);

        return thread;
      },

      deleteThread: (id) => {
        set((state) => {
          const { [id]: _, ...remainingMessages } = state.messages;
          const newThreads = state.threads.filter((t) => t.id !== id);
          // Plan 582 (G7): the archived roster is a second array — deleting
          // an archived row used to leave it on screen until some later
          // archive/unarchive happened to refetch the roster.
          const newArchived = state.archivedThreads.filter((t) => t.id !== id);
          const newActiveId =
            state.activeThreadId === id
              ? newThreads[0]?.id ?? null
              : state.activeThreadId;

          return {
            threads: newThreads,
            archivedThreads: newArchived,
            activeThreadId: newActiveId,
            messages: remainingMessages,
          };
        });

        // Sync deletion to database and notify other windows/tabs
        deleteThreadIPC(id)
          .then(() => {
            notifyThreadsChanged();
            // Plan 582 (G7): keep the archived-section roster fresh so a
            // deletion made from anywhere is reflected in both sections.
            void get().loadArchivedThreads();
          })
          .catch(console.error);
      },

      archiveThread: async (id) => {
        // Plan 582 (G2): the local removal is no longer optimistic. The
        // backend archives the session's whole spawn subtree and refuses
        // outright when a turn is still running anywhere in it, so removing
        // the row first would leave the sidebar showing a state the database
        // never reached. Awaiting costs one IPC round-trip on a click that is
        // already a deliberate action, and it is the only way a failure can
        // be reported honestly instead of silently swallowed.
        let result: Awaited<ReturnType<typeof archiveThreadIPC>>;
        try {
          result = await archiveThreadIPC(id);
        } catch (err) {
          console.error('[Store] archiveThread failed', err);
          toast.error(t('thread.archiveFailedTitle'), { description: String(err) });
          return false;
        }

        if (!result.ok) {
          // Nothing was changed on disk or in SQL, so there is nothing to
          // roll back locally either — just say why.
          if (result.reason === 'session_busy') {
            toast.warning(t('thread.archiveBusyTitle'), {
              description:
                result.blockedId && result.blockedId !== id
                  ? t('thread.archiveBusyChildren')
                  : t('thread.archiveBusyHint'),
            });
          } else if (result.reason === 'not_found') {
            toast.error(t('thread.archiveMissingTitle'));
          } else {
            toast.error(t('thread.archiveFailedTitle'), {
              description: t('thread.archiveFailedHint'),
            });
          }
          return false;
        }

        set((state) => {
          const { [id]: _, ...remainingMessages } = state.messages;
          const newThreads = state.threads.filter((t) => t.id !== id);
          const newActiveId =
            state.activeThreadId === id
              ? newThreads[0]?.id ?? null
              : state.activeThreadId;

          return {
            threads: newThreads,
            activeThreadId: newActiveId,
            messages: remainingMessages,
          };
        });

        notifyThreadsChanged();
        // Plan 549 (Track B): keep the archived-section roster fresh after
        // every archive. Fire-and-forget — a stale cache is less bad than
        // blocking the UI on a sidebar refetch.
        void get().loadArchivedThreads();

        // Plan 582 (G6): offer undo on the way out. Archiving is a batch over
        // the whole spawn subtree, so "which rows just moved" is a question
        // the user cannot answer by looking at the sidebar after the fact —
        // but the backend already told us exactly which ids it committed.
        const rootTitle = get().threads.find((t) => t.id === id)?.title ?? id;
        toast({
          title: t('thread.archivedToastTitle'),
          description:
            result.archivedSessionIds.length > 1
              ? t('thread.archivedToastWithChildren', {
                  count: result.archivedSessionIds.length - 1,
                })
              : t('thread.archivedToastHint', { title: rootTitle }),
          action: {
            label: t('thread.archivedToastUndo'),
            onClick: () => {
              // Restore the root only. The children ride along on their own
              // spawn edges, so restoring the root and then the children is
              // the honest inverse of what archive did.
              for (const sid of result.archivedSessionIds) {
                void get().unarchiveThread(sid);
              }
            },
          },
        });
        return true;
      },

      unarchiveThread: async (id) => {
        // Plan 549 (Track A/B): reverse the archive. The backend reverses
        // the file rename and clears `archived_at`/`archived_path`. We
        // optimistically drop the row from the local archive cache, then
        // re-fetch so the active list reflects the freshly-restored
        // session without us having to fabricate a Thread row here
        // (which would drift from the SQL truth).
        set((state) => ({
          archivedThreads: state.archivedThreads.filter((t) => t.id !== id),
        }));
        try {
          const ok = await unarchiveThreadIPC(id);
          if (!ok) {
            console.error('[Store] unarchiveThreadIPC returned false for', id);
          }
        } catch (err) {
          console.error('[Store] unarchiveThreadIPC threw', err);
        }
        // Refresh the active list so the restored session appears; refresh
        // the archive cache so a failed unarchive re-surfaces the row.
        await get().loadFromDatabase();
        await get().loadArchivedThreads();
      },

      loadArchivedThreads: async () => {
        // Plan 549 (Track B): cache the archived-session roster. We
        // catch+log rather than rethrow so a transient IPC failure
        // doesn't take the whole sidebar down with it.
        try {
          const rows = await listArchivedThreadsIPC();
          set({ archivedThreads: rows });
        } catch (err) {
          console.error('[Store] loadArchivedThreads failed', err);
        }
      },

      setActiveProject: (projectId) => {
        set({ activeProjectId: projectId });
      },

      setActiveThread: async (id) => {
        const startTime = performance.now();
        console.log(`[Store] setActiveThread START: ${id.slice(0, 8)}`);
        const prevThreadId = get().activeThreadId;
        // Leaving the new-chat composer to open an existing session: keep the
        // draft (so the user can resume it later) but exit draft mode.
        set({ isNewChatDrafting: false });
        let thread = get().threads.find(t => t.id === id);
        console.log('[Store] Found in local threads:', !!thread, 'parentId:', thread?.parentId);

        // Plan 582 (G5): a thread that lives in the archived roster must
        // never be promoted into `threads`. `db:session:list` excludes
        // archived rows (session-store: `status NOT IN ('deleted','archived')`),
        // so anything we injected here would fall out of `dbThreadIds` and
        // be re-accepted by the pending-merge below on every refetch — the
        // row would sit in the active sidebar until an app restart.
        // The archived copy is the authoritative one; reuse it read-only.
        if (!thread) {
          thread = get().archivedThreads.find((t) => t.id === id);
        }

        // If thread not in local state, try to fetch from DB
        if (!thread) {
          console.log('[Store] Thread not in local, fetching from DB...');
          try {
            const result = await getThreadIPC(id);
            console.log('[Store] getThreadIPC result:', !!result);
            if (result) {
              thread = result.thread;
              console.log('[Store] Fetched thread parentId:', thread.parentId);
              // Plan 582 (G5): only promote non-archived rows into the
              // active list. An archived row is routed to the archived
              // roster instead of the active sidebar.
              if (result.thread.archivedAt != null) {
                set((state) => ({
                  archivedThreads: [
                    result.thread,
                    ...state.archivedThreads.filter((t) => t.id !== id),
                  ],
                }));
              } else {
                set((state) => ({
                  threads: [result.thread, ...state.threads.filter(t => t.id !== id)]
                }));
              }
            }
          } catch (err) {
            console.error('[Store] Failed to fetch thread from DB:', err);
          }
        }

        const parentId = thread?.parentId || null;
        console.log('[Store] Final parentId:', parentId);
        const updates: Partial<ConversationState> = { activeThreadId: id, currentView: 'chat', parentSessionId: parentId };

        // Auto-expand parent thread in sidebar when opening a sub-agent
        if (parentId) {
          const newExpanded = new Set(get().expandedThreads);
          newExpanded.add(parentId);
          updates.expandedThreads = newExpanded;
        }

        // Force reload threads from DB to show newly created sub-agent sessions in sidebar
        updates.lastSyncAt = 0;
        set(updates);

        // Drop the transcript of the session we just left. It is reloaded
        // from the DB on the next visit; keeping it made renderer memory
        // grow with every session opened. Sessions with a live stream are
        // kept (their rows feed the durable-subtraction path).
        if (isThreadEvictable(prevThreadId, id, isSessionBusy)) {
          const evictedThreadId = prevThreadId as string;
          const { [evictedThreadId]: _evicted, ...remainingMessages } = get().messages;
          set({ messages: remainingMessages });
        }

        // Refresh thread metadata first, then force-load the selected
        // session's transcript. Keeping this ordered avoids a race where
        // the broad DB refresh overwrites the active session messages with
        // an empty/stale map after loadThreadMessages has already finished.
        //
        // The transcript is read ONCE for this navigation. It used to be
        // read three times: once by the metadata refresh below, once by the
        // forced message load, and once more when the chat view mounted.
        // On a long session each of those is the whole history, so a single
        // switch read the entire transcript three times over.
        //
        // The read starts BEFORE the metadata refresh, because the two do
        // not depend on each other and the transcript is the slow one.
        const transcriptPromise = getThreadIPC(id).catch((err) => {
          console.error('[Store] Failed to read the transcript:', err);
          return null;
        });
        await get().loadFromDatabase({ hydrateActiveTranscript: false });
        const transcript = await transcriptPromise;
        await get().loadThreadMessages(id, { force: true, transcript });
        console.log(`[Store] setActiveThread DONE: ${id.slice(0, 8)}, total=${(performance.now() - startTime).toFixed(1)}ms`);
      },

      goToParentSession: () => {
        const { parentSessionId } = get();
        if (parentSessionId) {
          set({ activeThreadId: parentSessionId, currentView: 'chat', parentSessionId: null });
          get().loadThreadMessages(parentSessionId);
        }
      },

      loadThreadMessages: async (threadId, options) => {
        const startTime = performance.now();
        console.log(`[Store] loadThreadMessages START: ${threadId.slice(0, 8)}`);
        try {
          // Detect whether the session is currently streaming. While streaming,
          // the Agent worker persists the user's message only after the turn
          // completes (appendMessages at stream end), so a forced DB reload
          // would otherwise drop the optimistic in-flight user message.
          let isStreaming = false;
          try {
            const status = await getAgentServerClient().getSessionStatus(threadId);
            if (status && status.status === 'STREAMING') {
              console.log(`[Store] Session is STREAMING: ${threadId.slice(0, 8)}`);
              isStreaming = true;
            }
          } catch {
            // Ignore - Agent Server may not be running
          }

          // For non-forced loads, skip the DB entirely for streaming sessions
          // to avoid duplicates from SSE events.
          if (isStreaming && !options?.force) {
            console.log(`[Store] Skipping DB load for STREAMING session: ${threadId.slice(0, 8)}`);
            return;
          }

          const dbStart = performance.now();
          // The transcript may already have been read for this navigation:
          // the caller passes it in rather than paying for the same read
          // twice. `undefined` means "not read yet"; `null` means "the read
          // failed" and is not a reason to read again.
          const data = options?.transcript !== undefined
            ? options.transcript
            : await getThreadIPC(threadId);
          console.log(`[Store] getThreadIPC DONE: ${threadId.slice(0, 8)}, messages=${data?.messages?.length ?? 0}, elapsed=${(performance.now() - dbStart).toFixed(1)}ms`);
          if (data) {
            let messages = mapIpcMessagesToStore(data.messages || []);
            const currentMessages = get().messages[threadId] ?? [];
            if (messages.length === 0 && currentMessages.length > 0) {
              console.warn(
                `[Store] loadThreadMessages preserved local messages because DB returned empty: ${threadId.slice(0, 8)}, local=${currentMessages.length}`,
              );
              return;
            }
            // Forced reload of a streaming session (e.g. switching back while
            // the agent is still working): merge back any local in-flight
            // messages (the optimistic user message) not yet in the DB so a
            // session switch doesn't wipe them from the UI.
            //
            // Dedupe is by (role, content, timestamp-window) rather than by id:
            // optimistic user messages carry a client-generated UUID
            // (App.tsx crypto.randomUUID()), but the Agent worker may
            // re-assign a different UUID on persistence, so an id-only
            // diff would let the same optimistic+DB pair slip through
            // and render the user message twice. Only user-role optimistic
            // entries are eligible for dedupe; assistant/tool blocks are
            // handled by registerLoadedMessages below.
            if (isStreaming && currentMessages.length > 0) {
              const { merged, droppedOptimistic, keptOptimistic } =
                mergeInFlightOptimisticMessages(messages, currentMessages);
              messages = merged;
              if (keptOptimistic > 0) {
                console.log(
                  `[Store] Kept ${keptOptimistic} optimistic in-flight user message(s) for STREAMING session: ${threadId.slice(0, 8)}`,
                );
              }
              if (droppedOptimistic > 0) {
                console.log(
                  `[Store] Dropped ${droppedOptimistic} duplicate optimistic user message(s) already in DB: ${threadId.slice(0, 8)}`,
                );
              }
            }
            const threadData = data.thread;
            const mapEnd = performance.now();
            console.log(`[Store] messages MAPPED: ${threadId.slice(0, 8)}, count=${messages.length}, elapsed=${(mapEnd - dbStart).toFixed(1)}ms`);

            set((state) => {
              // Update thread's generation if provided
              const updatedThreads = threadData?.generation !== undefined
                ? state.threads.map(t =>
                    t.id === threadId ? { ...t, generation: threadData.generation } : t
                  )
                : state.threads;

              return {
                messages: {
                  ...state.messages,
                  [threadId]: messages,
                },
                threads: updatedThreads,
              };
            });
            // Register loaded messages with stream-session-manager to deduplicate
            // tool_use/tool_result from SSE reconnection after page refresh
            registerLoadedMessages(threadId, data.messages);
            console.log(`[Store] loadThreadMessages DONE: ${threadId.slice(0, 8)}, total=${(performance.now() - startTime).toFixed(1)}ms`);
          }
        } catch (error) {
          console.error('[Store] Failed to load thread messages:', error);
        }
      },

      addMessage: (threadId, message, options) => {
        // Debug log for user messages to trace SSE echo arrival
        if (message.role === 'user') {
          console.log(`[Store] addMessage called for USER message: id=${message.id?.slice(0, 8)}, optimistic=${message.metadata?.optimistic}, thread=${threadId.slice(0, 8)}, existingCount=${(get().messages[threadId] ?? []).length}`);
        }

        let shouldUpdateTitle = false;
        let titlePreview = '';

        // Plan 4XX: write-time dedupe for optimistic user messages.
        //
        // `addMessage` is unconditional append — every send, every retry
        // callback, every hook re-fire pushes another row into
        // `messages[threadId]`. The downstream merge branch in
        // `loadThreadMessages` only runs when a caller passes `{ force:
        // true }` AND the session is mid-stream; for a normal renderer-
        // initiated run, neither is true while the agent is still
        // working, so duplicates stacked in local state survive until
        // the run ends (where the user can see them render 7+ times in
        // a row). Bail out at write time using the same bucket that the
        // post-DB-load merge uses, so both layers can never disagree.
        if (isDuplicateOptimisticUser(get().messages[threadId] ?? [], message)) {
          console.log(`[Store] addMessage dropped duplicate optimistic user message: ${threadId.slice(0, 8)}`);
          return;
        }

        // Fallback: when the SSE echo arrives (no metadata.optimistic) and
        // isDuplicateOptimisticUser didn't catch it, check by ID first (same
        // as mergeInFlightOptimisticMessages' primary leg), then by logical
        // identity as a secondary check. ID-based dedupe is timestamp-
        // independent and won't misfire due to 5s window edges.
        if (message.role === 'user' && !message.metadata?.optimistic) {
          console.log(`[Store] addMessage fallback check ENTERED for USER message: id=${message.id?.slice(0, 8)}, thread=${threadId.slice(0, 8)}`);
          const existing = get().messages[threadId] ?? [];
          const isIdDuplicate = message.id && existing.some((m) => unwrapJournalMessageId(m.id) === unwrapJournalMessageId(message.id));
          const isLogicalDuplicate = existing.some(
            (m) => m.role === 'user' && isSameLogicalUserSend(m, message),
          );
          console.log(`[Store] addMessage fallback result: isIdDuplicate=${isIdDuplicate}, isLogicalDuplicate=${isLogicalDuplicate}, existingUserCount=${existing.filter(m => m.role === 'user').length}`);
          if (isIdDuplicate || isLogicalDuplicate) {
            console.log(
              `[Store] addMessage dropped duplicate (idMatch=${isIdDuplicate}, logicalMatch=${isLogicalDuplicate}): ${threadId.slice(0, 8)}`,
            );
            return;
          }
        }

        set((state) => {
          const threadMessages = state.messages[threadId] ?? [];
          const updatedMessages = {
            ...state.messages,
            [threadId]: [...threadMessages, message],
          };

          // Update thread's updatedAt
          const updatedThreads = state.threads.map((t) =>
            t.id === threadId ? { ...t, updatedAt: Date.now() } : t
          );

          // Auto-update thread title from first user message
          let updatedTitleThreads = updatedThreads;
          if (message.role === 'user' && threadMessages.length === 0 && options?.updateTitle !== false) {
            titlePreview =
              message.content.slice(0, 40) +
              (message.content.length > 40 ? '...' : '');
            updatedTitleThreads = updatedThreads.map((t) =>
              t.id === threadId ? { ...t, title: titlePreview } : t
            );
            shouldUpdateTitle = true;
          }

          return {
            messages: updatedMessages,
            threads: updatedTitleThreads,
          };
        });

        // Sync title update to database if this is the first user message
        if (shouldUpdateTitle && titlePreview && options?.syncTitle !== false) {
          const thread = get().threads.find((t) => t.id === threadId);
          if (thread) {
            get().syncThreadToDatabase({ ...thread, title: titlePreview });
          }
        }

        // User messages are persisted by the Agent worker (authoritative write
        // path); the frontend only renders optimistically. `persist: true` is
        // never used in the chat flow (Plan 317), so no frontend DB write here.
      },

      clearMessages: (threadId) => {
        set((state) => ({
          messages: {
            ...state.messages,
            [threadId]: [],
          },
        }));
      },

      rewindToMessage: async (threadId, messageId) => {
        const result = await truncateMessagesAfterIPC(threadId, messageId);
        if (result.deletedCount === 0) return {};
        // History shrank: the live snapshot describes the pre-rewind
        // context, so drop it and let the reloaded messages (or the next
        // turn's token_usage) drive the ring.
        useContextUsageStore.getState().clearLive(threadId);
        set((state) => ({
          messages: { ...state.messages, [threadId]: [] },
        }));
        await get().loadThreadMessages(threadId);
        // Plan 429 #3: surface how many files were rolled back to their
        // pre-image so the UI can tell the user what happened on disk.
        return { restoredFiles: result.restoredFiles };
      },

      deleteMessageAndAfter: async (threadId, messageId) => {
        const result = await truncateMessagesFromInclusiveIPC(threadId, messageId);
        if (result.deletedCount === 0) return {};
        // History shrank — same invalidation as rewindToMessage.
        useContextUsageStore.getState().clearLive(threadId);
        set((state) => ({
          messages: { ...state.messages, [threadId]: [] },
        }));
        await get().loadThreadMessages(threadId);
        return { restoredFiles: result.restoredFiles };
      },

      updateThreadTitle: (id, title, options) => {
        // Plan 582 (G7): patch both rosters, otherwise an archived row's
        // rename is a visual no-op.
        set((state) => patchThreadLocal(state, id, (t) => ({ ...t, title, updatedAt: Date.now() })));

        // Sync title update to database using updateThreadIPC.
        // Plan 582 (G7): look the thread up in either roster — reading
        // `threads` only meant an archived row never reached the DB.
        const thread = findThreadLocal(get(), id);
        if (thread && options?.sync !== false) {
          get().syncThreadTitleToDatabase(id, title);
        }
      },

      setThreadWorkingDirectory: (id, workingDirectory, projectName) => {
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === id
              ? { ...t, workingDirectory, projectName, updatedAt: Date.now() }
              : t
          ),
        }));

        // Sync to database
        const thread = get().threads.find((t) => t.id === id);
        if (thread) {
          get().syncThreadToDatabase(thread);
        }
      },

      setThreadModel: (id, model, providerId) => {
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === id
              ? {
                  ...t,
                  model,
                  // Only overwrite providerId when the caller supplies one
                  // (e.g. the model picker knows the new provider). When
                  // omitted we leave the existing providerId untouched so
                  // a model-only reload from DB doesn't drop the binding.
                  providerId: providerId ?? t.providerId,
                  updatedAt: Date.now(),
                }
              : t
          ),
        }));

        // Sync to database
        const thread = get().threads.find((t) => t.id === id);
        if (thread) {
          get().syncThreadToDatabase(thread);
        }
      },

      setThreadPlanMode: (id, enabled) => {
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === id
              ? {
                  ...t,
                  planModeEnabled: enabled ? 1 : 0,
                  updatedAt: Date.now(),
                }
              : t
          ),
        }));
        // DB persistence is handled by the caller via session.setPlanMode IPC.
      },

      setThreadGoalMode: (id, enabled) => {
        set((state) => ({
          threads: state.threads.map((t) =>
            t.id === id
              ? {
                  ...t,
                  goalModeEnabled: enabled ? 1 : 0,
                  updatedAt: Date.now(),
                }
              : t
          ),
        }));
        // DB persistence is handled by the caller via session.setGoalMode IPC.
      },

      setThreadPinned: (id, pinned) => {
        // Plan 582 (G7): patch both rosters so pinning an archived row
        // actually shows up.
        set((state) =>
          patchThreadLocal(state, id, (t) => ({ ...t, pinned: pinned ? 1 : 0 }))
        );
        // Persist to sessions.extensions.pinned via the dedicated IPC.
        // Fire-and-forget — the local state update is optimistic; a failure
        // here only means the pin won't survive a restart, which is an
        // acceptable degradation for a UI convenience feature.
        if (window.electronAPI?.session?.setPinned) {
          window.electronAPI.session.setPinned(id, pinned).catch((err) => {
            console.error('[Store] Failed to persist pinned state:', err);
            // Revert local state on failure so the UI stays truthful.
            set((state) =>
              patchThreadLocal(state, id, (t) => ({ ...t, pinned: pinned ? 0 : 1 }))
            );
          });
        }
      },

      addProjectFolder: async (workingDirectory) => {
        const trimmed = workingDirectory.trim();
        if (!trimmed) return null;

        const projectName = trimmed.split(/[\\/]/).pop() || 'Untitled';
        const projects = (await addRecentFolderIPC(trimmed)).map((p) => ({
          ...p,
          createdAt: p.createdAt ?? p.lastActivity ?? Date.now(),
          isExpanded: true,
        }));
        const project = projects.find((p) => p.workingDirectory === trimmed) ?? {
          workingDirectory: trimmed,
          projectName,
          threadCount: 0,
          lastActivity: Date.now(),
          createdAt: Date.now(),
          isExpanded: true,
        };

        set({ projects });
        return project;
      },

      toggleProjectExpanded: (workingDirectory) => {
        set((state) => {
          const newCollapsed = new Set(state.collapsedProjects);
          if (newCollapsed.has(workingDirectory)) {
            newCollapsed.delete(workingDirectory);
          } else {
            newCollapsed.add(workingDirectory);
          }
          return { collapsedProjects: newCollapsed };
        });
      },

      collapseAllProjects: () => {
        set((state) => {
          const newCollapsed = new Set(state.collapsedProjects);
          for (const project of state.projects) {
            newCollapsed.add(project.workingDirectory);
          }
          // Cron sidebar group shares the collapse state under a reserved key.
          newCollapsed.add('__cron__');
          return { collapsedProjects: newCollapsed };
        });
      },

      expandAllProjects: () => {
        set((state) => {
          const newCollapsed = new Set(state.collapsedProjects);
          for (const project of state.projects) {
            newCollapsed.delete(project.workingDirectory);
          }
          newCollapsed.delete('__cron__');
          return { collapsedProjects: newCollapsed };
        });
      },

      setProjectSortBy: (sortBy) => set({ projectSortBy: sortBy }),

      setProjectGroupBy: (groupBy) => set({ projectGroupBy: groupBy }),

      toggleThreadExpanded: (threadId) => {
        set((state) => {
          const newExpanded = new Set(state.expandedThreads);
          if (newExpanded.has(threadId)) {
            newExpanded.delete(threadId);
          } else {
            newExpanded.add(threadId);
          }
          return { expandedThreads: newExpanded };
        });
      },

      loadFromDatabase: async (options) => {
        const { lastSyncAt, isHydrated } = get();
        const now = Date.now();
        const STALE_TIME = 30000;

        if (isHydrated && lastSyncAt > 0 && now - lastSyncAt < STALE_TIME) {
          return;
        }

        try {
          // The session list, the projects, the no-project workspace and the
          // active session's transcript do not depend on each other. They
          // used to be read one after another, so the switch waited for the
          // SUM of them -- with the transcript, which is the big one, read in
          // the middle of that chain.
          const activeAtStart = get().activeThreadId;
          const hydrateActive = options?.hydrateActiveTranscript !== false;
          // Remember whose transcript this refresh is reading. The active
          // session can change while the read is in flight (a sidebar click
          // during a background sync), so the result must stay bound to the
          // session it came from instead of landing under whatever session
          // happens to be active when the refresh finishes.
          const transcriptOwner =
            hydrateActive && activeAtStart && get().messages[activeAtStart] === undefined
              ? activeAtStart
              : null;
          const [dbThreads, projectsRaw, noProjectWorkspace, activeTranscript] = await Promise.all([
            listThreadsIPC(),
            getProjectGroupsIPC(),
            getNoProjectWorkspaceIPC(),
            transcriptOwner ? getThreadIPC(transcriptOwner) : Promise.resolve(null),
          ]);
          // Filter out gateway sessions (gw- prefix) - they are managed separately in the Gateway Dashboard
          const filteredThreads = dbThreads.filter(t => !t.id.startsWith('gw-'));

          // Detect new child threads to auto-expand their parents
          const existingThreads = get().threads;
          const existingChildParentIds = new Set(
            existingThreads.filter(t => t.parentId).map(t => t.parentId!)
          );

          // Merge with existing threads: use database as source of truth
          // but preserve any local threads that haven't been synced yet
          const dbThreadIds = new Set(filteredThreads.map((t) => t.id));

          // Keep local threads that don't exist in DB yet (pending sync)
          // Plan 582 (G5): `db:session:list` never returns archived rows, so
          // an archived session sitting in `threads` would always miss
          // `dbThreadIds` and be re-accepted here on every refetch — the row
          // would persist in the active sidebar until an app restart. Drop
          // it from the active list; the archived roster is its home.
          const pendingThreads = existingThreads.filter(
            (t) => !dbThreadIds.has(t.id) && t.archivedAt == null
          );

          // Detect new child threads from DB
          const newChildParentIds: string[] = [];
          for (const t of filteredThreads) {
            if (t.parentId && !existingChildParentIds.has(t.parentId)) {
              newChildParentIds.push(t.parentId);
            }
          }

          // Merge: DB threads + pending local threads
          const mergedThreads: Thread[] = [...filteredThreads, ...pendingThreads].sort(
            (a, b) => b.updatedAt - a.updatedAt
          );

          // Preserve loaded transcripts during broad metadata refreshes.
          // Loading every thread's full transcript here made session
          // switches slow and could overwrite the active session with an
          // empty/stale map. Only hydrate the active session when needed;
          // individual navigation still calls loadThreadMessages().
          const messages: Record<string, Message[]> = { ...get().messages };
          let activeThreadId = get().activeThreadId;
          if (
            activeThreadId &&
            activeThreadId === transcriptOwner &&
            dbThreadIds.has(activeThreadId) &&
            messages[activeThreadId] === undefined
          ) {
            // The transcript was read above, in parallel with the rest.
            const threadData = activeTranscript;
            if (threadData) {
              messages[activeThreadId] = mapIpcMessagesToStore(threadData.messages || []);
              registerLoadedMessages(activeThreadId, threadData.messages);
            }
          } else if (activeThreadId && !dbThreadIds.has(activeThreadId)) {
            // The persisted activeThreadId no longer exists in the DB
            // (deleted, migrated, or orphaned by an older config).
            // Clearing it here prevents the boot-splash watchdog in
            // App.tsx from force-dismissing 5s later; the user lands
            // on the welcome screen and can navigate to any other
            // thread from the sidebar.
            //
            // Exception (plan 491 P2.5): placeholder bot ids
            // (`bot:<agentId>`) are NOT orphans. They are an
            // in-memory UI marker for "the user just opened this bot
            // with no bound session yet" — produced by
            // `resolveBotOpenThreadId`. They are never rows in
            // chat_sessions by design (plan 483 P1.3), so clearing
            // them here would make the click that opened the bot
            // look like a no-op (the view briefly flashes the bot
            // chat shell then snaps back to the welcome screen).
            if (isPlaceholderBotThreadId(activeThreadId)) {
              // Keep activeThreadId as-is. The chat shell will render
              // an empty transcript; the user can either send a
              // message (which will promote the placeholder to a real
              // session via createThread) or navigate away.
            } else {
              // Orphaned placeholder: no chat_sessions row, not a bot
              // placeholder — clear it so the user lands on welcome.
              activeThreadId = null;
            }
          }

          // Load projects (already converted to camelCase by getProjectGroupsIPC)
          const projects: ProjectGroup[] = projectsRaw.map((p) => ({
            ...p,
            createdAt: p.createdAt ?? p.lastActivity ?? Date.now(),
            isExpanded: true,
          }));

          // The canonical no-project workspace path, so the sidebar can route
          // no-project sessions into the "无项目" group. Read above, in
          // parallel with the rest.

          set({
            threads: mergedThreads,
            messages,
            activeThreadId,
            projects,
            noProjectWorkspace,
            lastSyncAt: now,
            isHydrated: true,
            ...(newChildParentIds.length > 0 ? {
              expandedThreads: new Set([...get().expandedThreads, ...newChildParentIds])
            } : {}),
          });
        } catch (error) {
          console.error('[Store] Failed to load from database:', error);
          // On error, keep existing data but mark as hydrated. The catch
          // path is intentionally conservative: we do NOT clear the
          // persisted activeThreadId here because the failure may be
          // transient (one of the IPC calls threw), and the user's intent
          // (their last open thread) is more important than recovering a
          // possibly-orphaned ID. The success path above handles the
          // orphan case explicitly; here we just unblock the boot splash.
          set({ isHydrated: true });
        }
      },

      forceSync: async () => {
        // Reset lastSyncAt to force immediate reload
        set({ lastSyncAt: 0 });
        await get().loadFromDatabase();
      },

      startNewChat: (project) => {
        const sourceSessionId = peekUiServices()?.platform === 'web' ? get().activeThreadId : null;
        set({
          isNewChatDrafting: true,
          activeThreadId: null,
          newChatSourceSessionId: sourceSessionId,
          currentView: 'chat',
          parentSessionId: null,
          newChatPresetProject: project ?? null,
        });
      },

      clearNewChatPresetProject: () => {
        set({ newChatPresetProject: null });
      },

      updateNewChatDraft: (draft) => {
        set({ newChatDraft: draft });
      },

      clearNewChatDraft: () => {
        set({ newChatDraft: EMPTY_NEW_CHAT_DRAFT });
      },

      exitNewChatDraft: () => {
        set({ isNewChatDrafting: false, newChatSourceSessionId: null });
      },

      // Plan 491 P0.1: message delivery phase actions
      setMessageDelivery: (threadId, messageId, delivery) => {
        set((state) => ({
          messageDelivery: {
            ...state.messageDelivery,
            [threadId]: {
              ...state.messageDelivery[threadId],
              [messageId]: delivery,
            },
          },
        }));
      },
      getMessageDelivery: (threadId, messageId) => {
        const threadDelivery = get().messageDelivery[threadId];
        return threadDelivery?.[messageId];
      },
      clearThreadDelivery: (threadId) => {
        set((state) => {
          const next = { ...state.messageDelivery };
          delete next[threadId];
          return { messageDelivery: next };
        });
      },

      syncThreadToDatabase: async (thread) => {
        try {
          await createThreadIPC({
            id: thread.id,
            title: thread.title,
            workingDirectory: thread.workingDirectory ?? undefined,
            projectName: thread.projectName ?? undefined,
            model: thread.model,
            providerId: thread.providerId,
          });
          // Notify other windows/tabs after successful sync
          notifyThreadsChanged();
        } catch (error) {
          console.error('[Store] Failed to sync thread to database:', error);
        }
      },

      /** @deprecated Plan 317: frontend no longer writes chat messages. */
      syncMessageToDatabase: async (threadId, message) => {
        try {
          await addMessageIPC({
            id: message.id,
            sessionId: threadId,
            role: message.role,
            content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
            name: message.name,
            toolCallId: message.tool_call_id,
            tokenUsage: message.tokenUsage ? JSON.stringify(message.tokenUsage) : undefined,
            msgType: message.msgType,
            thinking: message.thinking,
            toolName: message.toolName,
            toolInput: message.toolInput,
            parentToolCallId: message.parentToolCallId,
            vizSpec: message.vizSpec,
            status: message.status,
            seqIndex: message.seqIndex,
            durationMs: message.durationMs,
            subAgentId: message.subAgentId,
            attachments: message.attachments,
          });
        } catch (error) {
          console.error('[Store] Failed to sync message to database:', error);
        }
      },

      syncThreadTitleToDatabase: async (id, title) => {
        try {
          await updateThreadIPC(id, { title });
          // Notify other windows/tabs after successful sync
          notifyThreadsChanged();
        } catch (error) {
          console.error('[Store] Failed to sync thread title to database:', error);
        }
      },
    }),
    {
      name: 'duya-conversations',
      partialize: (state) => {
        const persisted = {
          // View state
          currentView: state.currentView,
          settingsTab: state.settingsTab,
          // Threads are NOT persisted to localStorage anymore
          // They are always loaded from SQLite database to ensure consistency
          // across multiple browser tabs/windows
          // Plan 491 P2.5: unsent placeholder bot ids are stripped by
          // partializeConversationState; a bot:<id> session that already has a
          // persisted row in `threads` survives restart cleanly.
          activeThreadId: state.activeThreadId,
          // The project the user was inside, so a restart lands them back in it.
          activeProjectId: state.activeProjectId,
          // Messages are NOT persisted here - they're stored in SQLite
          // Persisting only UI state
          collapsedProjects: Array.from(state.collapsedProjects),
          expandedThreads: Array.from(state.expandedThreads),
          projectSortBy: state.projectSortBy,
          projectGroupBy: state.projectGroupBy,
          lastSyncAt: state.lastSyncAt,
          // Persist the new-chat draft so unsent text + attachments survive
          // navigation and app restarts. `isNewChatDrafting` is intentionally
          // NOT persisted — it's a session-scoped UI flag.
          newChatDraft: state.newChatDraft,
        };
        const isPersistedBotThread =
          typeof state.activeThreadId === 'string' &&
          isPlaceholderBotThreadId(state.activeThreadId) &&
          state.threads.some((thread) => thread.id === state.activeThreadId);
        return isPersistedBotThread ? persisted : partializeConversationState(persisted);
      },
      // The restored state is normalised INSIDE the merge, so the single
      // write persistence performs publishes `isHydrated: true` (and the
      // restored Sets) to every subscriber. The previous
      // `onRehydrateStorage` callback mutated the state object in place
      // AFTER that write, which changed the field values without ever
      // notifying a subscriber — see
      // `normalizeHydratedConversationState` for the consequences.
      merge: (persistedState, currentState) => {
        const base = currentState as ConversationState;
        const persisted = (persistedState ?? {}) as Partial<ConversationState>;
        return normalizeHydratedConversationState({
          ...base,
          ...persisted,
        } as unknown as HydratedConversationInput);
      },
    }
  )
);

// Handle sync event from other tabs/windows (and main-process broadcasts such
// as a scheduled cron run creating a session). Always forceSync: the event
// means "the sessions table changed", and loadFromDatabase only hydrates the
// active session's transcript when it has never been loaded, so an in-flight
// stream and its optimistic messages are untouched — only the sidebar list
// (including the cron group) refreshes.
function handleSyncEvent(source: string) {
  console.log(`[Sync] Received sync event from ${source}`);
  useConversationStore.getState().forceSync();
}

// Subscribe to sync events from other tabs/windows
if (typeof window !== 'undefined') {
  if (isElectron()) {
    // In Electron: listen via IPC
    if (window.electronAPI?.sync?.onThreadsChanged) {
      window.electronAPI.sync.onThreadsChanged(() => {
        handleSyncEvent('Electron IPC');
      });
    }
  } else {
    // In browser: listen via BroadcastChannel
    const channel = getSyncChannel();
    if (channel) {
      channel.onmessage = (event) => {
        if (event.data.type === 'THREADS_CHANGED') {
          handleSyncEvent('BroadcastChannel');
        }
      };
    }
  }
}
