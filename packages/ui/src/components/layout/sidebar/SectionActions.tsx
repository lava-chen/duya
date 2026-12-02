"use client";

/**
 * SectionActions — the trailing action group on a sidebar section header.
 *
 * Aligns the filter popover with Cursor's Session Management menu:
 * Grouping / Ordering / Show / Filters (Status, PR, Environment, Source,
 * Archived) / Mark All as Read.
 */

import { useTranslation } from "@/hooks/useTranslation";
import {
  PlusIcon,
  MagnifyingGlassIcon,
  ListFilterIcon,
  CheckIcon,
  FolderIcon,
  FolderGitIcon,
  SimpleClockIcon,
  CircleIcon,
  CircleDashedIcon,
  CircleAlertIcon,
  BellIcon,
  SpinnerIcon,
  MachineIcon,
  LogInIcon,
  LaptopIcon,
  AppWindowIcon,
  ArrowBendDownRightIcon,
  CloudIcon,
  GitPullRequestIcon,
  GitMergeIcon,
  GitBranchIcon,
  XCircleIcon,
  CheckCircleIcon,
  TerminalIcon,
  RobotIcon,
} from "@/components/icons";
import { DropdownMenu, type MenuAction } from "@/components/ui/DropdownMenu";
import {
  OpenWorkspacePopover,
  type OpenWorkspacePopoverProps,
} from "./OpenWorkspacePopover";
import type { ProjectGroupBy, ProjectSortBy } from "@/stores/conversation-store";
import type {
  SidebarEnvironmentFilterKey,
  SidebarGroupingMode,
  SidebarPrFilterKey,
  SidebarShowKey,
  SidebarSourceFilterKey,
  SidebarStatusFilterKey,
} from "@/stores/sidebar-view-store";

export interface SectionFilterModel {
  /** Work-session grouping mode (legacy two-way toggle). */
  groupBy?: ProjectGroupBy;
  onGroupBy?: (value: ProjectGroupBy) => void;
  /** Extended Cursor-style grouping mode. */
  groupingMode?: SidebarGroupingMode;
  onGroupingMode?: (value: SidebarGroupingMode) => void;
  sortBy: ProjectSortBy;
  onSortBy: (value: ProjectSortBy) => void;
  showEmptyGroups: boolean;
  onShowEmptyGroups: (value: boolean) => void;
  show?: Record<SidebarShowKey, boolean>;
  onToggleShow?: (key: SidebarShowKey) => void;
  statusFilter?: Record<SidebarStatusFilterKey, boolean>;
  onToggleStatusFilter?: (key: SidebarStatusFilterKey) => void;
  prFilter?: Record<SidebarPrFilterKey, boolean>;
  onTogglePrFilter?: (key: SidebarPrFilterKey) => void;
  environmentFilter?: Record<SidebarEnvironmentFilterKey, boolean>;
  onToggleEnvironmentFilter?: (key: SidebarEnvironmentFilterKey) => void;
  sourceFilter?: Record<SidebarSourceFilterKey, boolean>;
  onToggleSourceFilter?: (key: SidebarSourceFilterKey) => void;
  showArchived?: boolean;
  onToggleArchived?: () => void;
  hasActiveFilters?: boolean;
  onResetFilters?: () => void;
  onMarkAllRead?: () => void;
}

interface SectionActionsProps {
  /** Create in this group. Omit when the section cannot host new items. */
  onCreate?: () => void;
  /** Label of the create action (tooltip / aria). */
  createLabel?: string;
  /** Toggle the group-scoped search box. Omit when the section has no rows. */
  onToggleSearch?: () => void;
  searchActive?: boolean;
  /** Filter model. Omit when the section has nothing to filter. */
  filter?: SectionFilterModel;
  /** Open Workspace popover (replaces the plain + button on the grouping header). */
  workspaceMenu?: OpenWorkspacePopoverProps;
}

function checkIcon(checked: boolean) {
  return checked ? (
    <CheckIcon size={12} />
  ) : (
    <span className="sidebar-project-menu-check" />
  );
}

export function SectionActions({
  onCreate,
  createLabel,
  onToggleSearch,
  searchActive = false,
  filter,
  workspaceMenu,
}: SectionActionsProps) {
  const { t } = useTranslation();

  const effectiveGrouping: SidebarGroupingMode | undefined =
    filter?.groupingMode ??
    (filter?.groupBy === "byDate"
      ? "updated"
      : filter?.groupBy === "byProject"
        ? "repository"
        : undefined);

  const groupingLabel = (() => {
    switch (effectiveGrouping) {
      case "repository":
        return filter?.groupingMode ? t("sidebar.filter.group.repository") : t("project.byProject");
      case "workspace":
        return t("sidebar.filter.group.workspace");
      case "updated":
        return filter?.groupingMode ? t("sidebar.filter.group.updated") : t("project.byDate");
      case "status":
        return t("sidebar.filter.group.status");
      case "environment":
        return t("sidebar.filter.group.environment");
      case "source":
        return t("sidebar.filter.group.source");
      default:
        return "";
    }
  })();

  const filterItems: MenuAction[] = filter
    ? [
        ...(effectiveGrouping && (filter.onGroupingMode || filter.onGroupBy)
          ? [
              {
                kind: "submenu" as const,
                id: "group-by",
                label: t("sidebar.filter.groupBy"),
                value: groupingLabel,
                items: filter.onGroupingMode
                  ? [
                      {
                        kind: "action" as const,
                        id: "group-repository",
                        label: t("sidebar.filter.group.repository"),
                        iconLeft: <FolderGitIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "repository"),
                        onSelect: () => {
                          filter.onGroupingMode?.("repository");
                          filter.onGroupBy?.("byProject");
                        },
                      },
                      {
                        kind: "action" as const,
                        id: "group-workspace",
                        label: t("sidebar.filter.group.workspace"),
                        iconLeft: <FolderIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "workspace"),
                        onSelect: () => {
                          filter.onGroupingMode?.("workspace");
                          filter.onGroupBy?.("byProject");
                        },
                      },
                      {
                        kind: "action" as const,
                        id: "group-updated",
                        label: t("sidebar.filter.group.updated"),
                        iconLeft: <SimpleClockIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "updated"),
                        onSelect: () => {
                          filter.onGroupingMode?.("updated");
                          filter.onGroupBy?.("byDate");
                        },
                      },
                      {
                        kind: "action" as const,
                        id: "group-status",
                        label: t("sidebar.filter.group.status"),
                        iconLeft: <CircleDashedIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "status"),
                        onSelect: () => filter.onGroupingMode?.("status"),
                      },
                      {
                        kind: "action" as const,
                        id: "group-environment",
                        label: t("sidebar.filter.group.environment"),
                        iconLeft: <MachineIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "environment"),
                        onSelect: () => filter.onGroupingMode?.("environment"),
                      },
                      {
                        kind: "action" as const,
                        id: "group-source",
                        label: t("sidebar.filter.group.source"),
                        iconLeft: <LogInIcon size={14} />,
                        iconRight: checkIcon(effectiveGrouping === "source"),
                        onSelect: () => filter.onGroupingMode?.("source"),
                      },
                    ]
                  : [
                      {
                        kind: "action" as const,
                        id: "group-by-date",
                        label: t("project.byDate"),
                        iconLeft: <SimpleClockIcon size={14} />,
                        iconRight: checkIcon(filter.groupBy === "byDate"),
                        onSelect: () => filter.onGroupBy?.("byDate"),
                      },
                      {
                        kind: "action" as const,
                        id: "group-by-project",
                        label: t("project.byProject"),
                        iconLeft: <FolderGitIcon size={14} />,
                        iconRight: checkIcon(filter.groupBy === "byProject"),
                        onSelect: () => filter.onGroupBy?.("byProject"),
                      },
                    ],
              },
            ]
          : []),
        {
          kind: "submenu" as const,
          id: "sort-by",
          label: t("sidebar.filter.sortBy"),
          value:
            filter.sortBy === "priority"
              ? t("project.priority")
              : filter.sortBy === "lastActivity"
                ? t("project.lastUpdated")
                : t("project.manualSort"),
          items: [
            {
              kind: "action" as const,
              id: "sort-priority",
              label: t("project.priority"),
              iconRight: checkIcon(filter.sortBy === "priority"),
              onSelect: () => filter.onSortBy("priority"),
            },
            {
              kind: "action" as const,
              id: "sort-last-activity",
              label: t("project.lastUpdated"),
              iconRight: checkIcon(filter.sortBy === "lastActivity"),
              onSelect: () => filter.onSortBy("lastActivity"),
            },
            {
              kind: "action" as const,
              id: "sort-manual",
              label: t("project.manualSort"),
              iconRight: checkIcon(filter.sortBy === "manual"),
              onSelect: () => filter.onSortBy("manual"),
            },
          ],
        },
        ...(filter.show && filter.onToggleShow
          ? [
              {
                kind: "submenu" as const,
                id: "show-fields",
                label: t("sidebar.filter.show"),
                items: [
                  {
                    kind: "action" as const,
                    id: "show-updated",
                    label: t("sidebar.filter.show.updated"),
                    iconLeft: <SimpleClockIcon size={14} />,
                    iconRight: checkIcon(filter.show.updated),
                    onSelect: () => filter.onToggleShow?.("updated"),
                  },
                  {
                    kind: "action" as const,
                    id: "show-environment",
                    label: t("sidebar.filter.show.environment"),
                    iconLeft: <CloudIcon size={14} />,
                    iconRight: checkIcon(filter.show.environment),
                    onSelect: () => filter.onToggleShow?.("environment"),
                  },
                  {
                    kind: "action" as const,
                    id: "show-pr",
                    label: t("sidebar.filter.show.pr"),
                    iconLeft: <GitPullRequestIcon size={14} />,
                    iconRight: checkIcon(filter.show.pr),
                    onSelect: () => filter.onToggleShow?.("pr"),
                  },
                  { kind: "divider" as const, id: "show-div" },
                  {
                    kind: "action" as const,
                    id: "show-workspace",
                    label: t("sidebar.filter.show.workspace"),
                    iconLeft: <FolderIcon size={14} />,
                    iconRight: checkIcon(filter.show.workspace),
                    onSelect: () => filter.onToggleShow?.("workspace"),
                  },
                  {
                    kind: "action" as const,
                    id: "show-branch",
                    label: t("sidebar.filter.show.branch"),
                    iconLeft: <GitBranchIcon size={14} />,
                    iconRight: checkIcon(filter.show.branch),
                    onSelect: () => filter.onToggleShow?.("branch"),
                  },
                  {
                    kind: "action" as const,
                    id: "show-machine",
                    label: t("sidebar.filter.show.machine"),
                    iconLeft: <MachineIcon size={14} />,
                    iconRight: checkIcon(filter.show.machine),
                    onSelect: () => filter.onToggleShow?.("machine"),
                  },
                ],
              },
            ]
          : []),
        { kind: "divider" as const, id: "filter-switches" },
        {
          kind: "checkbox" as const,
          id: "show-empty-groups",
          label: t("sidebar.filter.showEmptyGroups"),
          checked: filter.showEmptyGroups,
          onToggle: (checked: boolean) => filter.onShowEmptyGroups(checked),
        },
        ...(filter.statusFilter || filter.prFilter || filter.environmentFilter || filter.sourceFilter || filter.onToggleArchived
          ? [
              {
                kind: "section" as const,
                id: "filters-section",
                title: t("sidebar.filter.filters"),
                items: [
                  ...(filter.statusFilter && filter.onToggleStatusFilter
                    ? [
                        {
                          kind: "submenu" as const,
                          id: "filter-status",
                          label: t("sidebar.filter.status"),
                          items: [
                            {
                              kind: "action" as const,
                              id: "status-awaiting",
                              label: t("sidebar.filter.status.awaiting"),
                              iconLeft: <CircleAlertIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.awaiting),
                              onSelect: () => filter.onToggleStatusFilter?.("awaiting"),
                            },
                            {
                              kind: "action" as const,
                              id: "status-error",
                              label: t("sidebar.filter.status.error"),
                              iconLeft: <XCircleIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.error),
                              onSelect: () => filter.onToggleStatusFilter?.("error"),
                            },
                            {
                              kind: "action" as const,
                              id: "status-unread",
                              label: t("sidebar.filter.status.unread"),
                              iconLeft: <BellIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.unread),
                              onSelect: () => filter.onToggleStatusFilter?.("unread"),
                            },
                            {
                              kind: "action" as const,
                              id: "status-running",
                              label: t("sidebar.filter.status.running"),
                              iconLeft: <SpinnerIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.running),
                              onSelect: () => filter.onToggleStatusFilter?.("running"),
                            },
                            {
                              kind: "action" as const,
                              id: "status-draft",
                              label: t("sidebar.filter.status.draft"),
                              iconLeft: <CircleDashedIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.draft),
                              onSelect: () => filter.onToggleStatusFilter?.("draft"),
                            },
                            {
                              kind: "action" as const,
                              id: "status-done",
                              label: t("sidebar.filter.status.done"),
                              iconLeft: <CheckCircleIcon size={14} />,
                              iconRight: checkIcon(filter.statusFilter.done),
                              onSelect: () => filter.onToggleStatusFilter?.("done"),
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(filter.prFilter && filter.onTogglePrFilter
                    ? [
                        {
                          kind: "submenu" as const,
                          id: "filter-pr",
                          label: t("sidebar.filter.pr"),
                          items: [
                            {
                              kind: "action" as const,
                              id: "pr-draft",
                              label: t("sidebar.filter.pr.draft"),
                              iconLeft: <GitPullRequestIcon size={14} />,
                              iconRight: checkIcon(filter.prFilter.draft),
                              onSelect: () => filter.onTogglePrFilter?.("draft"),
                            },
                            {
                              kind: "action" as const,
                              id: "pr-open",
                              label: t("sidebar.filter.pr.open"),
                              iconLeft: <GitPullRequestIcon size={14} />,
                              iconRight: checkIcon(filter.prFilter.open),
                              onSelect: () => filter.onTogglePrFilter?.("open"),
                            },
                            {
                              kind: "action" as const,
                              id: "pr-merged",
                              label: t("sidebar.filter.pr.merged"),
                              iconLeft: <GitMergeIcon size={14} />,
                              iconRight: checkIcon(filter.prFilter.merged),
                              onSelect: () => filter.onTogglePrFilter?.("merged"),
                            },
                            {
                              kind: "action" as const,
                              id: "pr-closed",
                              label: t("sidebar.filter.pr.closed"),
                              iconLeft: <XCircleIcon size={14} />,
                              iconRight: checkIcon(filter.prFilter.closed),
                              onSelect: () => filter.onTogglePrFilter?.("closed"),
                            },
                            {
                              kind: "action" as const,
                              id: "pr-none",
                              label: t("sidebar.filter.pr.none"),
                              iconLeft: <CircleIcon size={14} />,
                              iconRight: checkIcon(filter.prFilter.none),
                              onSelect: () => filter.onTogglePrFilter?.("none"),
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(filter.environmentFilter && filter.onToggleEnvironmentFilter
                    ? [
                        {
                          kind: "submenu" as const,
                          id: "filter-environment",
                          label: t("sidebar.filter.environment"),
                          items: [
                            {
                              kind: "action" as const,
                              id: "env-local",
                              label: t("sidebar.filter.env.local"),
                              iconLeft: <MachineIcon size={14} />,
                              iconRight: checkIcon(filter.environmentFilter.local),
                              onSelect: () => filter.onToggleEnvironmentFilter?.("local"),
                            },
                            {
                              kind: "action" as const,
                              id: "env-worktree",
                              label: t("sidebar.filter.env.worktree"),
                              iconLeft: <GitBranchIcon size={14} />,
                              iconRight: checkIcon(filter.environmentFilter.worktree),
                              onSelect: () => filter.onToggleEnvironmentFilter?.("worktree"),
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(filter.sourceFilter && filter.onToggleSourceFilter
                    ? [
                        {
                          kind: "submenu" as const,
                          id: "filter-source",
                          label: t("sidebar.filter.source"),
                          items: [
                            {
                              kind: "action" as const,
                              id: "src-desktop",
                              label: t("sidebar.filter.source.desktop"),
                              iconLeft: <LaptopIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.desktop),
                              onSelect: () => filter.onToggleSourceFilter?.("desktop"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-cli",
                              label: t("sidebar.filter.source.cli"),
                              iconLeft: <TerminalIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.cli),
                              onSelect: () => filter.onToggleSourceFilter?.("cli"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-web",
                              label: t("sidebar.filter.source.web"),
                              iconLeft: <AppWindowIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.web),
                              onSelect: () => filter.onToggleSourceFilter?.("web"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-automations",
                              label: t("sidebar.filter.source.automations"),
                              iconLeft: <RobotIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.automations),
                              onSelect: () => filter.onToggleSourceFilter?.("automations"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-gateway",
                              label: t("sidebar.filter.source.gateway"),
                              iconLeft: <LogInIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.gateway),
                              onSelect: () => filter.onToggleSourceFilter?.("gateway"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-wakeup",
                              label: t("sidebar.filter.source.wakeup"),
                              iconLeft: <SimpleClockIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.wakeup),
                              onSelect: () => filter.onToggleSourceFilter?.("wakeup"),
                            },
                            {
                              kind: "action" as const,
                              id: "src-subagent",
                              label: t("sidebar.filter.source.subagent"),
                              iconLeft: <ArrowBendDownRightIcon size={14} />,
                              iconRight: checkIcon(filter.sourceFilter.subagent),
                              onSelect: () => filter.onToggleSourceFilter?.("subagent"),
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(filter.onToggleArchived
                    ? [
                        {
                          kind: "action" as const,
                          id: "filter-archived",
                          label: t("sidebar.filter.archived"),
                          iconRight: checkIcon(Boolean(filter.showArchived)),
                          onSelect: () => filter.onToggleArchived?.(),
                        },
                      ]
                    : []),
                ],
              },
            ]
          : []),
        ...(filter.onMarkAllRead || (filter.hasActiveFilters && filter.onResetFilters)
          ? [
              { kind: "divider" as const, id: "mark-read-div" },
              ...(filter.hasActiveFilters && filter.onResetFilters
                ? [
                    {
                      kind: "action" as const,
                      id: "reset-filters",
                      label: t("sidebar.filter.resetFilters"),
                      onSelect: filter.onResetFilters,
                    },
                  ]
                : []),
              ...(filter.onMarkAllRead
                ? [
                    {
                      kind: "action" as const,
                      id: "mark-all-read",
                      label: t("sidebar.filter.markAllRead"),
                      onSelect: filter.onMarkAllRead,
                    },
                  ]
                : []),
            ]
          : []),
      ]
    : [];

  return (
    <div className="sidebar-section-actions">
      {filter && (
        <DropdownMenu
          align="start"
          minWidth={224}
          items={filterItems}
          trigger={
            <button
              type="button"
              className={`sidebar-section-action${filter.hasActiveFilters ? " has-active-filters" : ""}`}
              title={t("sidebar.filter.title")}
              aria-label={t("sidebar.filter.title")}
            >
              <ListFilterIcon size={14} />
            </button>
          }
        />
      )}
      {onToggleSearch && (
        <button
          type="button"
          className={`sidebar-section-action${searchActive ? " active" : ""}`}
          onClick={onToggleSearch}
          title={t("sidebar.section.searchInGroup")}
          aria-label={t("sidebar.section.searchInGroup")}
          aria-pressed={searchActive}
        >
          <MagnifyingGlassIcon size={14} />
        </button>
      )}
      {workspaceMenu ? (
        <OpenWorkspacePopover {...workspaceMenu} />
      ) : onCreate ? (
        <button
          type="button"
          className="sidebar-section-action"
          onClick={onCreate}
          title={createLabel}
          aria-label={createLabel}
        >
          <PlusIcon size={14} />
        </button>
      ) : null}
    </div>
  );
}
