/**
 * Presentation state for the session sidebar: grouping, sorting, filters, group
 * collapse, archive and read tracking.
 *
 * All of it is view state owned by the coding UI — the host only supplies
 * session summaries. Everything here is pure except the tiny persisted store,
 * so the grouping rules stay testable without a DOM.
 */
import { useSyncExternalStore } from "react";
import type { SessionSummary } from "@duya/plugin/session";

export type SessionGroupBy = "workspace" | "recency" | "status";
export type SessionSortBy = "updated" | "status" | "created" | "title";
export type GroupSortBy = "updated" | "name";
export type SessionStatusBucket = "running" | "failed" | "idle" | "draft" | "ended";

export interface SessionViewState {
  readonly groupBy: SessionGroupBy;
  readonly sortBy: SessionSortBy;
  readonly groupSort: GroupSortBy;
  /** Empty means "no status filter"; otherwise only the listed buckets survive. */
  readonly statusFilter: readonly SessionStatusBucket[];
  /** Empty means "all workspaces"; otherwise only the listed paths survive. */
  readonly workspaceFilter: readonly string[];
  readonly showSubagents: boolean;
  readonly showEnded: boolean;
  readonly showArchived: boolean;
  readonly searchOpen: boolean;
  readonly query: string;
  readonly collapsedGroups: readonly string[];
  readonly expandedGroups: readonly string[];
  readonly archived: readonly string[];
  readonly readAt: Readonly<Record<string, number>>;
  /** "Mark all as read" watermark: anything older than this counts as read. */
  readonly readAllAt: number;
}

const DEFAULT_STATE: SessionViewState = {
  groupBy: "workspace",
  sortBy: "updated",
  groupSort: "updated",
  statusFilter: [],
  workspaceFilter: [],
  showSubagents: true,
  showEnded: true,
  showArchived: false,
  searchOpen: false,
  query: "",
  collapsedGroups: [],
  expandedGroups: [],
  archived: [],
  readAt: {},
  readAllAt: 0,
};

const STORAGE_KEY = "duya.coding.session-view.v1";

/** Buckets ordered the way the status filter menu lists them. */
export const STATUS_BUCKETS: readonly SessionStatusBucket[] = ["running", "failed", "idle", "draft", "ended"];

const STATUS_RANK: Readonly<Record<SessionStatusBucket, number>> = {
  running: 0, failed: 1, idle: 2, draft: 3, ended: 4,
};

export type RecencyBucket = "today" | "yesterday" | "week" | "older";
const RECENCY_ORDER: readonly RecencyBucket[] = ["today", "yesterday", "week", "older"];

export function statusBucket(session: SessionSummary, runningActorId?: string | null): SessionStatusBucket {
  if (runningActorId && session.actorId === runningActorId) return "running";
  switch (session.status) {
    case "ACTIVE":
    case "STARTING":
      return "running";
    case "FAILED":
      return "failed";
    case "PARKED":
      return "idle";
    case "CREATED":
      return "draft";
    default:
      return "ended";
  }
}

export function recencyBucket(updatedAtMs: number, now: number): RecencyBucket {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayStart = startOfToday.getTime();
  const day = 86_400_000;
  if (updatedAtMs >= todayStart) return "today";
  if (updatedAtMs >= todayStart - day) return "yesterday";
  if (updatedAtMs >= todayStart - 6 * day) return "week";
  return "older";
}

export function isUnread(session: SessionSummary, state: SessionViewState, activeActorId: string | null): boolean {
  if (session.actorId === activeActorId) return false;
  return session.updatedAtMs > Math.max(state.readAt[session.actorId] ?? 0, state.readAllAt);
}

export interface SessionGroup {
  /** Stable identity used for collapse/expand state. */
  readonly key: string;
  readonly kind: SessionGroupBy;
  /** Workspace path, recency bucket, or status bucket — the component localizes it. */
  readonly value: string;
  readonly items: readonly SessionSummary[];
}

export interface BuildGroupsOptions {
  readonly now: number;
  readonly runningActorId?: string | null;
  /** Resolved display title, so search matches what the user actually sees. */
  readonly titleOf: (session: SessionSummary) => string;
}

function matchesQuery(session: SessionSummary, needle: string, title: string): boolean {
  if (!needle) return true;
  return title.toLowerCase().includes(needle) || (session.workspace ?? "").toLowerCase().includes(needle);
}

function compareSessions(a: SessionSummary, b: SessionSummary, sortBy: SessionSortBy, runningActorId?: string | null): number {
  switch (sortBy) {
    case "created":
      return b.createdAtMs - a.createdAtMs;
    case "title":
      return a.title?.localeCompare(b.title ?? "") ?? 0;
    case "status":
      return STATUS_RANK[statusBucket(a, runningActorId)] - STATUS_RANK[statusBucket(b, runningActorId)]
        || b.updatedAtMs - a.updatedAtMs;
    default:
      return b.updatedAtMs - a.updatedAtMs;
  }
}

/** Applies every filter, then groups and sorts what survives. */
export function buildSessionGroups(
  sessions: readonly SessionSummary[],
  state: SessionViewState,
  options: BuildGroupsOptions,
): readonly SessionGroup[] {
  const needle = state.query.trim().toLowerCase();
  const archived = new Set(state.archived);
  const statusFilter = new Set(state.statusFilter);
  const workspaceFilter = new Set(state.workspaceFilter);

  const visible = sessions.filter((session) => {
    if (!state.showArchived && archived.has(session.actorId)) return false;
    if (!state.showSubagents && session.parentActorId) return false;
    const bucket = statusBucket(session, options.runningActorId);
    if (!state.showEnded && bucket === "ended") return false;
    if (statusFilter.size > 0 && !statusFilter.has(bucket)) return false;
    if (workspaceFilter.size > 0 && !workspaceFilter.has(session.workspace ?? "")) return false;
    return matchesQuery(session, needle, options.titleOf(session));
  });

  const buckets = new Map<string, { kind: SessionGroupBy; value: string; items: SessionSummary[] }>();
  for (const session of visible) {
    let kind: SessionGroupBy = state.groupBy;
    let value: string;
    if (kind === "workspace") value = session.workspace ?? "";
    else if (kind === "recency") value = recencyBucket(session.updatedAtMs, options.now);
    else value = statusBucket(session, options.runningActorId);
    const key = `${kind}:${value}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.items.push(session);
    else buckets.set(key, { kind, value, items: [session] });
  }

  const groups: SessionGroup[] = [...buckets.entries()].map(([key, bucket]) => ({
    key,
    kind: bucket.kind,
    value: bucket.value,
    items: [...bucket.items].sort((a, b) => compareSessions(a, b, state.sortBy, options.runningActorId)),
  }));

  // Recency and status read as an ordered scale; only workspace groups are sortable.
  if (state.groupBy === "recency") {
    return groups.sort((a, b) => RECENCY_ORDER.indexOf(a.value as RecencyBucket) - RECENCY_ORDER.indexOf(b.value as RecencyBucket));
  }
  if (state.groupBy === "status") {
    return groups.sort((a, b) => STATUS_RANK[a.value as SessionStatusBucket] - STATUS_RANK[b.value as SessionStatusBucket]);
  }
  if (state.groupSort === "name") return groups.sort((a, b) => a.value.localeCompare(b.value));
  return groups.sort((a, b) => (b.items[0]?.updatedAtMs ?? 0) - (a.items[0]?.updatedAtMs ?? 0));
}

function toggle(list: readonly string[], value: string): readonly string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

function readPersisted(): SessionViewState {
  if (typeof window === "undefined") return DEFAULT_STATE;
  try {
    const raw = window.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_STATE;
    const parsed = JSON.parse(raw) as Partial<SessionViewState>;
    return { ...DEFAULT_STATE, ...parsed };
  } catch {
    return DEFAULT_STATE;
  }
}

class SessionViewStore {
  private state: SessionViewState = readPersisted();
  private readonly listeners = new Set<() => void>();

  getState = (): SessionViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(next: SessionViewState): void {
    if (next === this.state) return;
    this.state = next;
    try {
      window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // A full or disabled storage must never break the sidebar.
    }
    for (const listener of this.listeners) listener();
  }

  update(patch: Partial<SessionViewState>): void {
    this.commit({ ...this.state, ...patch });
  }

  toggleGroupCollapsed(key: string): void {
    this.commit({ ...this.state, collapsedGroups: toggle(this.state.collapsedGroups, key) });
  }

  expandGroup(key: string): void {
    if (this.state.expandedGroups.includes(key)) return;
    this.commit({ ...this.state, expandedGroups: [...this.state.expandedGroups, key] });
  }

  toggleStatusFilter(bucket: SessionStatusBucket): void {
    this.commit({ ...this.state, statusFilter: toggle(this.state.statusFilter, bucket) as readonly SessionStatusBucket[] });
  }

  toggleWorkspaceFilter(workspace: string): void {
    this.commit({ ...this.state, workspaceFilter: toggle(this.state.workspaceFilter, workspace) });
  }

  toggleArchived(actorId: string): void {
    this.commit({ ...this.state, archived: toggle(this.state.archived, actorId) });
  }

  markRead(actorId: string, at: number = Date.now()): void {
    const previous = this.state.readAt[actorId] ?? 0;
    if (previous >= at) return;
    this.commit({ ...this.state, readAt: { ...this.state.readAt, [actorId]: at } });
  }

  markAllRead(at: number = Date.now()): void {
    if (this.state.readAllAt >= at) return;
    this.commit({ ...this.state, readAllAt: at });
  }
}

export const sessionViewStore = new SessionViewStore();

export function useSessionViewState(): SessionViewState {
  return useSyncExternalStore(sessionViewStore.subscribe, sessionViewStore.getState, sessionViewStore.getState);
}
