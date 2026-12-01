"use client";

import { useState, useCallback, useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { useConversationStore, type Thread, type ProjectGroup, type ProjectSortBy } from "@/stores/conversation-store";
import { sortThreadsBy } from "./section-system";
import { ThreadListItem } from "../../shared/ThreadListItem";
import {
  FolderIcon,
  FolderOpenIcon,
  ArchiveIcon,
  DotsThreeIcon,
  FolderOpenIcon as OpenFolderIcon,
  CopyIcon,
  PlusIcon,
  CaretRightIcon,
  CaretDownIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons";
import { useTranslation } from "@/hooks/useTranslation";
import { Button } from "@/components/ui/Button";
import { DropdownMenu, type MenuAction } from "@/components/ui/DropdownMenu";
import { useSidebarSectionsStore } from "@/stores/sidebar-sections-store";
import { InputDialog } from "@/components/ui/InputDialog";
import {
  useProjectsStore,
  type ProjectEntity,
} from "@/stores/projects-store";
import {
  archiveSessionsUnderProject,
  deleteSessionsUnderProject,
  openProjectFolder,
  copyProjectPath,
} from "@/lib/project-actions";
import { toast } from "@/components/ui/toast";
import { useProjectWorkspaceStore } from "@/stores/project-workspace-store";
import { RemoveProjectConfirm } from "@/components/projects/RemoveProjectConfirm";

/**
 * dnd-kit spread payload for the project header row. Built by the
 * outer sortable wrapper (`SortableProjectGroupItem`) so the visual
 * component stays decoupled from dnd-kit. Absent means the row is not
 * in a sortable context and should keep its current click behaviour.
 */
export interface ProjectGroupItemSortableBindings {
  attributes: DraggableAttributes;
  listeners: DraggableSyntheticListeners;
}

interface ProjectGroupItemProps {
  project: ProjectGroup;
  threads: Thread[];
  activeThreadId: string | null;
  /**
   * Plan 582 (G8): the sidebar's active sort mode. This group used to
   * hard-code `updatedAt DESC`, so choosing "按名称" or "按优先级" in the
   * sidebar header silently did nothing once a session was inside a project.
   */
  sortBy: ProjectSortBy;
  /**
   * Optional drag bindings for the project header row. When provided
   * the row becomes a drag handle; when omitted the row behaves
   * exactly as before (click toggles expand/collapse).
   */
  sortableBindings?: ProjectGroupItemSortableBindings | null;
}

const THREAD_COLLAPSE_THRESHOLD = 5;

export function ProjectGroupItem({
  project,
  threads,
  activeThreadId,
  sortBy,
  sortableBindings,
}: ProjectGroupItemProps) {
  const { t } = useTranslation();
  // Narrow subscription: this component is rendered once per project group,
  // so a whole-store subscription multiplied the re-render cost by the
  // number of groups on every unrelated conversation-store write — and the
  // new-chat composer writes its draft to that store on every keystroke.
  const { startNewChat, collapsedProjects, toggleProjectExpanded, currentView } = useConversationStore(
    useShallow((state) => ({
      startNewChat: state.startNewChat,
      collapsedProjects: state.collapsedProjects,
      toggleProjectExpanded: state.toggleProjectExpanded,
      currentView: state.currentView,
    })),
  );
  const activeWorkspaceRoot = useProjectWorkspaceStore((s) => s.snapshot?.project.canonical_root ?? null);
  const isCoordinatorActive =
    currentView === "project" &&
    activeWorkspaceRoot !== null &&
    activeWorkspaceRoot === project.workingDirectory;
  // Plan 471: project ↔ section assignment. The selector subscribes to the
  // store so the right-click menu label flips to "添加 / 移动" the moment a
  // project is assigned via the sidebar UI. Reading via getState() (the
  // previous shape) would never re-render after a store change.
  const currentSectionId = useSidebarSectionsStore((state) =>
    state.findSectionForProject(project.workingDirectory),
  );
  // The group renders the section menu, so it needs the section list; the
  // hydration flag and the loading flag are none of its business.
  const {
    sections: userSections,
    assignProjectToSection,
    unassignProject,
    createSection,
  } = useSidebarSectionsStore(
    useShallow((state) => ({
      sections: state.sections,
      assignProjectToSection: state.assignProjectToSection,
      unassignProject: state.unassignProject,
      createSection: state.createSection,
    })),
  );
  const [isHovered, setIsHovered] = useState(false);
  const [visibleCount, setVisibleCount] = useState(THREAD_COLLAPSE_THRESHOLD);
  // Inline dialog for creating a brand-new section from the project menu.
  const [isNewSectionDialogOpen, setIsNewSectionDialogOpen] = useState(false);
  // Plan 535: anchor position for the shared DropdownMenu when opened from
  // the right-click context menu. The ⋯ button does not need this — its
  // anchor is computed from the button rect inside DropdownMenu.
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);
  // Plan 535: controlled open state. The ⋯ button toggles via the
  // DropdownMenu's own click handler; the right-click path forces `true`
  // after computing `menuAnchor`.
  const [menuOpen, setMenuOpen] = useState(false);
  // Plan 547: the shared RemoveProjectConfirm dialog state. Replaces the
  // old `handleDeleteProject` which looped `deleteThread` over the project's
  // sessions and left the project entity in place (the bug behind the
  // "删除项目" label doing the wrong thing).
  const [removeDialogProject, setRemoveDialogProject] = useState<ProjectEntity | null>(null);

  // Plan 582 (G8): delegate to the shared comparator so this group honours
  // the sidebar's sort setting — and so `lastActivity` reads the G4 recency
  // column rather than `updatedAt`, which archiving and renaming also move.
  const sortedThreads = sortThreadsBy(threads, sortBy);

  // Reveal sessions incrementally (5 at a time) so expanding never jumps
  // straight from 5 to the full list.
  const hasMoreThreads = sortedThreads.length > visibleCount;
  const visibleThreads = sortedThreads.slice(0, visibleCount);
  const revealCount = Math.min(THREAD_COLLAPSE_THRESHOLD, sortedThreads.length - visibleCount);

  const isExpanded = !collapsedProjects.has(project.workingDirectory);

  const handleToggle = useCallback(() => {
    toggleProjectExpanded(project.workingDirectory);
    // Re-opening the group always starts from the base limit instead of
    // continuing the previous reveal count.
    setVisibleCount(THREAD_COLLAPSE_THRESHOLD);
  }, [toggleProjectExpanded, project.workingDirectory]);

  const handleOpenCoordinator = async () => {
    try {
      const projects = useProjectsStore.getState();
      await projects.loadProjects();
      let entity = useProjectsStore.getState().getByWorkingDirectory(project.workingDirectory);
      if (!entity) {
        const api = window.electronAPI?.projects;
        if (!api) throw new Error(t("project.workspace.enterFailed"));
        const result = await api.register({
          name: project.projectName,
          paths: [{ path: project.workingDirectory }],
        });
        if (!result.success) throw new Error(result.error);
        entity = result.project;
        projects.invalidate();
        void useProjectsStore.getState().loadProjects();
      }
      const sessionId = await useProjectWorkspaceStore.getState().enterProject(entity.project_id);
      if (!sessionId) throw new Error(useProjectWorkspaceStore.getState().error ?? t("project.workspace.enterFailed"));
      await useConversationStore.getState().setActiveThread(sessionId);
      useConversationStore.getState().setCurrentView("project");
    } catch (error) {
      toast({ title: t("project.workspace.enterFailed"), description: error instanceof Error ? error.message : String(error), variant: "error" });
    }
  };

  // ─── Section actions ───
  // The shared DropdownMenu already handles close-on-select, so these
  // callbacks only need to flip the InputDialog where needed.

  const handleNewSection = useCallback(() => {
    setIsNewSectionDialogOpen(true);
  }, []);

  const handleNewSectionConfirm = useCallback(
    async (name: string) => {
      setIsNewSectionDialogOpen(false);
      const created = await createSection({ name });
      if (created) {
        await assignProjectToSection(created.id, project.workingDirectory);
      }
    },
    [createSection, assignProjectToSection, project.workingDirectory],
  );

  const handleMoveToSection = useCallback(
    (sectionId: string) => {
      void assignProjectToSection(sectionId, project.workingDirectory);
    },
    [assignProjectToSection, project.workingDirectory],
  );

  const handleRemoveFromSection = useCallback(() => {
    void unassignProject(project.workingDirectory);
  }, [unassignProject, project.workingDirectory]);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setMenuAnchor({ x: e.clientX, y: e.clientY });
    setMenuOpen(true);
  }, []);

  // Plan 547: project entity lookup. The sidebar's ProjectGroup is the legacy
  // shape (workingDirectory + projectName). Project actions consume the
  // new ProjectEntity shape (multi-path + name + icon + color). The lookup
  // falls back to a minimal synthetic entity when the project is path-only
  // (recent folder, no entity registered yet), so the menu still works.
  const resolveProjectEntity = useCallback((): ProjectEntity | null => {
    const found = useProjectsStore
      .getState()
      .getByWorkingDirectory(project.workingDirectory);
    if (found) return found;
    if (!project.workingDirectory) return null;
    return {
      project_id: `path:${project.workingDirectory}`,
      canonical_root: project.workingDirectory,
      name: project.projectName,
      description: null,
      paths: [{ path: project.workingDirectory, description: null }],
      icon: null,
      color: null,
      created_at: project.createdAt,
      last_seen_at: project.lastActivity,
    };
  }, [project.workingDirectory, project.projectName, project.createdAt, project.lastActivity]);

  const handleOpenFolder = useCallback(() => {
    void openProjectFolder({
      project_id: project.workingDirectory,
      canonical_root: project.workingDirectory,
      name: project.projectName,
      description: null,
      paths: [{ path: project.workingDirectory, description: null }],
      icon: null,
      color: null,
      created_at: project.createdAt,
      last_seen_at: project.lastActivity,
    });
  }, [project.workingDirectory, project.projectName, project.createdAt, project.lastActivity]);

  const handleCopyPath = useCallback(() => {
    void copyProjectPath({
      project_id: project.workingDirectory,
      canonical_root: project.workingDirectory,
      name: project.projectName,
      description: null,
      paths: [{ path: project.workingDirectory, description: null }],
      icon: null,
      color: null,
      created_at: project.createdAt,
      last_seen_at: project.lastActivity,
    });
  }, [project.workingDirectory, project.projectName, project.createdAt, project.lastActivity]);

  // Plan 547: the old `handleDeleteProject` is gone. The three project-scoped
  // danger operations are now split into explicit, well-labeled handlers
  // composed from `project-actions.ts` (the shared adapter). All three
  // surface the same verbs as the Projects page.
  const handleArchiveAllSessions = useCallback(() => {
    const entity = resolveProjectEntity();
    if (entity) void archiveSessionsUnderProject(entity);
  }, [resolveProjectEntity]);

  const handleDeleteAllSessions = useCallback(() => {
    const entity = resolveProjectEntity();
    if (entity) void deleteSessionsUnderProject(entity);
  }, [resolveProjectEntity]);

  const handleDeleteProject = useCallback(() => {
    const entity = resolveProjectEntity();
    if (entity) setRemoveDialogProject(entity);
  }, [resolveProjectEntity]);

  const handleNewThread = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    startNewChat({
      workingDirectory: project.workingDirectory,
      projectName: project.projectName,
    });
  }, [startNewChat, project.workingDirectory, project.projectName]);

  // Plan 535: build the project context menu as MenuActions so the shared
  // DropdownMenu can render it. The "section" item is a submenu that mirrors
  // Plan 471 v4's "Move to / Add to section" flow. Plan 547 splits the previous
  // single "delete project" item into three explicit danger-labeled operations
  // (archive all sessions / delete all sessions / delete project entity),
  // each composed from `project-actions.ts`.
  const projectMenuItems: MenuAction[] = [
    {
      kind: "action",
      id: "open-folder",
      label: t("project.openFolder"),
      className: "project-dropdown-item",
      iconLeft: <OpenFolderIcon size={14} />,
      onSelect: handleOpenFolder,
    },
    {
      kind: "action",
      id: "copy-path",
      label: t("project.copyFolderPath"),
      className: "project-dropdown-item",
      iconLeft: <CopyIcon size={14} />,
      onSelect: handleCopyPath,
    },
    {
      kind: "submenu",
      id: "section",
      label: currentSectionId
        ? t("sidebar.section.moveToSection")
        : t("sidebar.section.addToSection"),
      iconLeft: <FolderIcon size={14} />,
      className: "project-dropdown-submenu",
      items: [
        {
          kind: "action",
          id: "section-new",
          label: t("sidebar.section.newSection"),
          className: "project-dropdown-item",
          iconLeft: <PlusIcon size={14} />,
          onSelect: handleNewSection,
        },
        ...(userSections.length > 0 ? [{ kind: "divider", id: "section-list-sep" } as const] : []),
        ...userSections.map<MenuAction>((s) => ({
          kind: "action" as const,
          id: `section-${s.id}`,
          label: s.name,
          iconLeft: <FolderIcon size={14} />,
          description: s.id === currentSectionId ? "•" : undefined,
          onSelect: () => handleMoveToSection(s.id),
        })),
        ...(currentSectionId
          ? [
              { kind: "divider", id: "section-remove-sep" } as const,
              {
                kind: "action" as const,
                id: "section-remove",
                label: t("sidebar.section.removeFromSection"),
                className: "project-dropdown-item",
                iconLeft: <XIcon size={14} />,
                danger: true,
                onSelect: handleRemoveFromSection,
              },
            ]
          : []),
      ],
    },
    { kind: "divider", id: "danger-sep" },
    {
      kind: "action",
      id: "archive-sessions",
      label: t("project.archiveProjectSessions"),
      className: "project-dropdown-item",
      iconLeft: <ArchiveIcon size={14} />,
      onSelect: handleArchiveAllSessions,
    },
    {
      kind: "action",
      id: "delete-sessions",
      label: t("project.deleteProjectSessions"),
      className: "project-dropdown-item",
      iconLeft: <TrashIcon size={14} />,
      danger: true,
      onSelect: handleDeleteAllSessions,
    },
    {
      kind: "action",
      id: "delete-project",
      label: t("projects.removeProject"),
      className: "project-dropdown-item",
      iconLeft: <TrashIcon size={14} />,
      danger: true,
      onSelect: handleDeleteProject,
    },
  ];

  return (
    <>
      <div className="project-group-item" onContextMenu={handleContextMenu}>
        {/* Project Header */}
        <div
          className={`project-group-header${sortableBindings ? " sortable" : ""}${isCoordinatorActive ? " active" : ""}`}
          title={project.workingDirectory}
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => setIsHovered(false)}
          // Same opt-in pattern as ThreadListItem: when the caller hands
          // us sortable bindings, spread them so the row becomes a drag
          // handle. The wrapper sequences pointer events so the click
          // (toggle expand) and the drag (reorder) don't fight.
          {...(sortableBindings?.attributes ?? {})}
          {...(sortableBindings?.listeners ?? {})}
        >
          <button
            type="button"
            className="project-group-caret"
            aria-expanded={isExpanded}
            aria-label={t(isExpanded ? "common.collapse" : "common.expand")}
            onClick={(event) => { event.stopPropagation(); handleToggle(); }}
          >
            {isExpanded ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
          </button>
          {isExpanded ? (
            <FolderOpenIcon size={14} className="project-group-icon" />
          ) : (
            <FolderIcon size={14} className="project-group-icon" />
          )}
          <button
            type="button"
            className="project-group-name"
            onClick={(event) => { event.stopPropagation(); void handleOpenCoordinator(); }}
          >
            {project.projectName}
          </button>

          {/* Plus button - visible on hover, for creating new thread */}
          <button
            type="button"
            className="project-group-add-btn"
            onClick={handleNewThread}
            style={{ opacity: isHovered ? 1 : 0 }}
            aria-label={t('thread.newThread')}
            title={t('thread.newThread')}
          >
            <PlusIcon size={14} stroke={2.5} />
          </button>

          {/* Three dots menu button - visible on hover */}
          <DropdownMenu
            className="project-dropdown-menu"
            align="start"
            minWidth={220}
            open={menuOpen}
            onOpenChange={(next) => {
              setMenuOpen(next);
              if (!next) setMenuAnchor(null);
            }}
            anchorPosition={menuAnchor ?? undefined}
            items={projectMenuItems}
            trigger={
              <button
                type="button"
                className="project-group-menu-btn"
                onClick={(event) => event.stopPropagation()}
                style={{ opacity: isHovered || menuOpen ? 1 : 0 }}
                aria-label={t('project.optionsFor', { name: project.projectName })}
                title={t('project.optionsFor', { name: project.projectName })}
              >
                <DotsThreeIcon size={16} stroke={2.5} />
              </button>
            }
          />
        </div>

        {/* Thread List */}
        {isExpanded && (
          <div className="project-group-threads">
            {visibleThreads.map((thread) => (
              <ThreadListItem
                key={thread.id}
                thread={thread}
                isActive={thread.id === activeThreadId}
              />
            ))}
            {hasMoreThreads && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="project-group-expand-all justify-start"
                onClick={() => setVisibleCount((c) => c + THREAD_COLLAPSE_THRESHOLD)}
              >
                <CaretRightIcon size={10} />
                <span>{t('common.showAll', { count: revealCount })}</span>
              </Button>
            )}
          </div>
        )}
      </div>

      <InputDialog
        isOpen={isNewSectionDialogOpen}
        title={t('sidebar.dialog.newSection.title')}
        description={t('sidebar.dialog.newSection.description')}
        placeholder={t('sidebar.dialog.newSection.placeholder')}
        onConfirm={handleNewSectionConfirm}
        onCancel={() => setIsNewSectionDialogOpen(false)}
      />

      <RemoveProjectConfirm
        open={removeDialogProject !== null}
        project={removeDialogProject}
        onCancel={() => setRemoveDialogProject(null)}
      />
    </>
  );
}
