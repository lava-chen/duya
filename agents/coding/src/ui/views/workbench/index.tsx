import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  HoverCard, Icon, IconButton, ListItemLabel, ListRow, ListSectionHeader, type HoverCardDetail,
  Menu, MenuItem, MenuSectionLabel, MenuSeparator, MenuSubmenu,
} from "@duya/ui/primitives";
import type { CodingSessionSummary as SessionSummary } from "../../extensions/types";
import type { UiExtension, UiWorkbenchContext } from "../../extensions/types";
import styles from "./session-list.module.css";
import { shellMessages } from "../../workbench/messages";
import { useUiLocale } from "../../workbench/runtime/locale";
import { SessionPullBadge, useSessionGit } from "../../workbench/session-git";
import { codingSessionActivity } from "../../../presentation/projection";
import { SessionStage } from "./session-stage";
import {
  STATUS_BUCKETS, buildSessionGroups, isUnread, sessionViewStore, statusBucket,
  useSessionViewState,
  type GroupSortBy, type SessionGroup, type SessionGroupBy, type SessionSortBy, type SessionStatusBucket,
} from "./session-view-state";

const VISIBLE_SESSIONS = 5;

function relativeTime(timestampMs: number, now: number): string {
  const minutes = Math.round(Math.max(0, now - timestampMs) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return days < 7 ? `${days}d` : `${Math.round(days / 7)}w`;
}

function workspaceName(workspace: string | null): string {
  return workspace?.split(/[\\/]/).filter(Boolean).at(-1) || workspace || "";
}

type Labels = ReturnType<typeof shellMessages>;

function statusLabel(labels: Labels, bucket: SessionStatusBucket): string {
  switch (bucket) {
    case "running": return labels.statusRunning;
    case "waiting": return labels.statusWaiting;
    case "failed": return labels.statusFailed;
    case "idle": return labels.statusIdle;
    case "draft": return labels.statusDraft;
    default: return labels.statusEnded;
  }
}

function groupLabel(labels: Labels, group: SessionGroup): string {
  if (group.kind === "workspace") return workspaceName(group.value) || labels.localWorkspace;
  if (group.kind === "recency") {
    switch (group.value) {
      case "today": return labels.recencyToday;
      case "yesterday": return labels.recencyYesterday;
      case "week": return labels.recencyWeek;
      default: return labels.recencyOlder;
    }
  }
  return statusLabel(labels, group.value as SessionStatusBucket);
}

function SessionRow({ session, ctx, active, now, unread, archived }: {
  session: SessionSummary; ctx: UiWorkbenchContext; active: boolean;
  now: number; unread: boolean; archived: boolean;
}) {
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const labels = shellMessages(locale);
  const git = useSessionGit();
  const hasPulls = Boolean(git?.saved[session.actorId]?.pulls.length);
  const title = session.title?.trim() || labels.newSession;
  const bucket = statusBucket(session);
  const environment = session.environmentKind === "local" ? labels.environmentLocal
    : session.environmentKind === "ssh" ? "SSH" : session.environmentKind === "container" ? labels.environmentContainer : undefined;
  const details: HoverCardDetail[] = session.workspace
    ? [{ icon: "folder", text: session.workspace, secondary: environment }]
    : environment ? [{ icon: "computer", text: environment }] : [];
  return (
    <HoverCard className={styles.sessionRow} data-active={active || undefined} data-unread={unread || undefined} title={title} details={details} disabled={hasPulls}>
      {descriptionId => <ListRow selected={active} actions={[
        <span key="copy" className={styles.quick}>
          <IconButton icon="copy" label={labels.copySessionId}
            onClick={() => { void navigator.clipboard?.writeText?.(session.actorId); }} />
        </span>,
        <span key="archive" className={styles.quick}>
          <IconButton icon="archive" label={archived ? labels.unarchiveSession : labels.archiveSession}
            onClick={() => sessionViewStore.toggleArchived(session.actorId)} />
        </span>,
        hasPulls ? <SessionPullBadge key="pulls" id={session.actorId} zh={zh} />
          : <span key="time" className={styles.sessionTime}>{relativeTime(session.updatedAtMs, now)}</span>,
      ]}>
        <button type="button" className={styles.rowButton} aria-describedby={descriptionId} aria-current={active ? "true" : undefined}
          onClick={() => {
            sessionViewStore.markRead(session.actorId);
            void ctx.selectSession?.(session.actorId);
          }}>
          <span className={styles.statusDot} data-state={bucket} title={statusLabel(labels, bucket)} aria-hidden="true" />
          {session.forkedFromActorId &&
            <span className={styles.forkIndicator} title={labels.forkedSession} aria-label={labels.forkedSession}><Icon name="branch" size="sm" /></span>}
          <span className={styles.sessionTitle}>{title}</span>
        </button>
      </ListRow>}
    </HoverCard>
  );
}

const SessionsSidebar = React.memo(function SessionsSidebar({ ctx }: { ctx: UiWorkbenchContext }) {
  const labels = shellMessages(useUiLocale());
  const view = useSessionViewState();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 60_000) * 60_000);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Math.floor(Date.now() / 60_000) * 60_000);
    }, 60_000);
    return () => clearInterval(timer);
  }, []);
  const sessions = useMemo(() => ctx.sessions.filter(row => !row.parentActorId).map(row => {
    const active = ctx.activeProjection;
    return active?.actorId === row.actorId
      ? { ...row, status: active.status, activity: codingSessionActivity(active) } : row;
  }), [ctx.sessions, ctx.activeProjection]);
  const titleOf = useCallback(
    (session: SessionSummary) => session.title?.trim() || labels.newSession,
    [labels.newSession],
  );

  const groups = useMemo(
    // Ignore previously saved search text while the sidebar has no search control.
    () => buildSessionGroups(sessions, { ...view, query: "" }, { now, titleOf }),
    [sessions, view, now, titleOf],
  );

  const workspaces = useMemo(() => {
    const unique = new Set<string>();
    for (const session of ctx.sessions) unique.add(session.workspace ?? "");
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [ctx.sessions]);

  const groupByOptions: ReadonlyArray<{ value: SessionGroupBy; label: string }> = [
    { value: "workspace", label: labels.workspace },
    { value: "recency", label: labels.groupRecency },
    { value: "status", label: labels.groupStatus },
  ];
  const sortOptions: ReadonlyArray<{ value: SessionSortBy; label: string }> = [
    { value: "updated", label: labels.sortUpdated },
    { value: "status", label: labels.sortStatus },
    { value: "created", label: labels.sortCreated },
    { value: "title", label: labels.sortTitle },
  ];
  const groupSortOptions: ReadonlyArray<{ value: GroupSortBy; label: string }> = [
    { value: "updated", label: labels.sortUpdated },
    { value: "name", label: labels.groupSortName },
  ];
  const sectionTitle = groupByOptions.find((option) => option.value === view.groupBy)?.label ?? labels.workspace;

  const layoutActions = (<>
      <MenuSubmenu label={labels.groupBy} value={sectionTitle}>
        {groupByOptions.map((option) => (
          <MenuItem key={option.value} checked={view.groupBy === option.value}
            onClick={() => sessionViewStore.update({ groupBy: option.value })}>
            {option.label}
          </MenuItem>
        ))}
      </MenuSubmenu>
      <MenuSubmenu label={labels.sortBy} value={sortOptions.find((option) => option.value === view.sortBy)?.label}>
        <MenuSectionLabel>{labels.chats}</MenuSectionLabel>
        {sortOptions.map((option) => (
          <MenuItem key={option.value} checked={view.sortBy === option.value}
            onClick={() => sessionViewStore.update({ sortBy: option.value })}>
            {option.label}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuSectionLabel>{labels.groups}</MenuSectionLabel>
        {groupSortOptions.map((option) => (
          <MenuItem key={option.value} checked={view.groupSort === option.value}
            onClick={() => sessionViewStore.update({ groupSort: option.value })}>
            {option.label}
          </MenuItem>
        ))}
      </MenuSubmenu>
      <MenuSubmenu label={labels.display}>
        <MenuItem checked={view.showEnded} keepOpen
          onClick={() => sessionViewStore.update({ showEnded: !view.showEnded })}>
          {labels.showEnded}
        </MenuItem>
      </MenuSubmenu>
  </>);
  const filterActions = (<>
      <MenuSectionLabel>{labels.filters}</MenuSectionLabel>
      <MenuSubmenu label={labels.status}>
        {STATUS_BUCKETS.map((bucket) => (
          <MenuItem key={bucket} checked={view.statusFilter.includes(bucket)} keepOpen
            onClick={() => sessionViewStore.toggleStatusFilter(bucket)}>
            {statusLabel(labels, bucket)}
          </MenuItem>
        ))}
      </MenuSubmenu>
      <MenuSubmenu label={labels.workspace}>
        {workspaces.map((workspace) => (
          <MenuItem key={workspace || "unbound"} checked={view.workspaceFilter.includes(workspace)} keepOpen
            onClick={() => sessionViewStore.toggleWorkspaceFilter(workspace)}>
            {workspaceName(workspace) || labels.localWorkspace}
          </MenuItem>
        ))}
      </MenuSubmenu>
      <MenuItem checked={view.showArchived} keepOpen
        onClick={() => sessionViewStore.update({ showArchived: !view.showArchived })}>
        {labels.archived}
      </MenuItem>
  </>);

  const viewMenu = (label: string) => (
    <Menu label={label} icon="listFilter" placement="right-start">
      {layoutActions}
      <MenuSeparator />
      {filterActions}
    </Menu>
  );

  return (
    <div className={styles.sessions}>
      <nav className={styles.sessionActions} aria-label={labels.sessionActions}>
        <button type="button" className={styles.topAction} data-current={Boolean(ctx.createSession && !ctx.activeActorId) || undefined}
          disabled={!ctx.createSession} title={!ctx.createSession ? labels.newChatUnavailable : undefined}
          onClick={() => void ctx.createSession?.()}>
          <ListItemLabel icon="plus">{labels.newChat}</ListItemLabel>
        </button>
      </nav>

      {groups.length === 0 ? (
        <ListSectionHeader actions={[undefined, undefined, viewMenu(labels.filterSessions)]}>
          <span className={styles.empty}>{sessions.length ? labels.noMatchingSessions : labels.noSessions}</span>
        </ListSectionHeader>
      ) : groups.map((group) => {
        const collapsed = view.collapsedGroups.includes(group.key);
        const showAll = view.expandedGroups.includes(group.key);
        const visible = showAll ? group.items : group.items.slice(0, VISIBLE_SESSIONS);
        const label = groupLabel(labels, group);
        return (
          <div key={group.key} className={styles.group} data-collapsed={collapsed || undefined}>
            <div className={styles.groupHeader} data-duya-group-header>
              <ListSectionHeader actions={[undefined,
                <span key="filter" className={styles.groupFilter}>
                  {viewMenu(labels.filterGroup.replace("{name}", label))}
                </span>,
                group.kind === "workspace" && group.value ? <span key="create" className={styles.groupFilter}>
                  <IconButton icon="plus" label={`${labels.newChat} — ${label}`} disabled={!ctx.createSession}
                    onClick={() => void ctx.createSession?.(undefined, group.value)} />
                </span> : undefined,
              ]}>
                <button type="button" className={styles.groupToggle} aria-expanded={!collapsed}
                  data-duya-session-group={group.key}
                  title={collapsed ? labels.expandGroup : labels.collapseGroup}
                  onClick={() => sessionViewStore.toggleGroupCollapsed(group.key)}>
                  <span className={styles.groupName} title={group.value || undefined}>{label}</span>
                  <span className={styles.groupChevron} data-collapsed={collapsed || undefined}>
                    <Icon name="chevronDown" size="sm" />
                  </span>
                </button>
              </ListSectionHeader>
            </div>
            {!collapsed && visible.map((session) => (
              <SessionRow key={session.actorId} session={session} ctx={ctx} now={now}
                active={session.actorId === ctx.activeActorId}
                unread={isUnread(session, view, ctx.activeActorId)}
                archived={view.archived.includes(session.actorId)} />
            ))}
            {!collapsed && !showAll && group.items.length > VISIBLE_SESSIONS && (
              <ListRow>
                <button type="button" className={styles.rowButton}
                  onClick={() => sessionViewStore.expandGroup(group.key)}>
                  {labels.moreSessions} ({group.items.length - VISIBLE_SESSIONS})
                </button>
              </ListRow>
            )}
          </div>
        );
      })}
    </div>
  );
});

/**
 * Built-in workbench contributions (workspace-grouped session sidebar, inspector
 * drawer page, and workspace commands) wired via extension slots rather than
 * hardcoded shell UI.
 */
export function createWorkbenchUiExtension(): UiExtension {
  return {
    name: "builtin.ui.workbench",
    order: 15,
    register(api) {
      api.registerWorkbenchStage?.({ id: "builtin.session-stage", render: (props) => <SessionStage {...props} /> });
      api.registerSidebarSection?.({
        id: "builtin.sessions",
        order: 10,
        render: (ctx) => <SessionsSidebar ctx={ctx} />,
      });

      api.registerPanelPage?.({
        id: "builtin.inspector",
        title: "检查器",
        icon: "inspector",
        render: (_tab, ctx) => {
          const snap = ctx.activeProjection;
          if (!snap) {
            return <div className="text-xs text-[var(--muted)]">No active session</div>;
          }
          return (
            <div data-duya-inspector={snap.actorId} className="space-y-2 text-xs">
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5">
                <div>
                  <span className="text-[var(--muted)]">Actor:</span>{" "}
                  <span className="font-mono text-[var(--text)]">{snap.actorId}</span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Protocol:</span>{" "}
                  <span className="font-mono text-[var(--accent)]">
                    {snap.protocol ?? "raw"}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Traits:</span>{" "}
                  <span className="font-mono text-[var(--text)]">
                    {snap.traits.join(", ") || "(none)"}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Entries:</span>{" "}
                  <span className="font-mono text-[var(--text)]">{snap.entries.length}</span>
                </div>
              </div>
            </div>
          );
        },
      });

      api.registerRailAction?.({
        id: "builtin.rail.inspector",
        label: "检查器",
        icon: "inspector",
        pageId: "builtin.inspector",
        order: 90,
      });

      api.registerCommand?.({
        id: "inspector",
        description: "Open session protocol inspector",
        run: (ctx) => {
          ctx.openPanel("builtin.inspector");
        },
      });
    },
  };
}

export { CodingPermissionHostContext } from "./permission-context";
export { CodingPermissionApprovalCard } from "./session-permissions";
