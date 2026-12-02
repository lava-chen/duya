"use client";

import { useState, useEffect, useMemo, forwardRef, useCallback, useRef, memo } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  arrayMove,
} from "@dnd-kit/sortable";
import {
  GearSixIcon,
  PlusIcon,
  MoonStarsIcon,
  SunIcon,
  FolderIcon,
  ArrowLeftIcon,
  HouseIcon,
  KeyIcon,
  MonitorIcon,
  WifiHighIcon,
  LightningIcon,
  ClockCounterClockwiseIcon,
  ChromeIcon,
  ShieldCheckIcon,
  ChartBarIcon as BarChartIcon,
  CpuIcon as CubeIcon,
  BlocksIcon,
  RobotIcon,
  QuestionIcon,
  EyeIcon,
  EyeSlashIcon,
  FolderOpenIcon,
  BrainIcon,
  WebhookIcon,
  MicrophoneIcon,
  CaretRightIcon,
  ChatCirclePlusIcon,
  CircleNotchIcon,
  TrashIcon,
  SearchIcon,
  DatabaseIcon,
} from "@/components/icons";
import { useConversationStore, type Thread, type ProjectGroup, type SettingsTab } from "@/stores/conversation-store";
import { useSearchPaletteStore } from "@/stores/search-palette-store";
import { ProjectGroupItem } from "./sidebar/ProjectGroupItem";
import { SortableProjectGroupItem } from "./sidebar/SortableProjectGroupItem";
import { SectionActions } from "./sidebar/SectionActions";
import { ThreadListItem } from "../shared/ThreadListItem";
import { SidebarSectionItem, type SectionKind } from "./sidebar/SidebarSectionItem";
import { restoreAllArchivedSessions } from "@/lib/project-actions";
import { toast } from "@/components/ui/toast";
import {
  bucketThreadsByKind,
  DATE_BUCKET_ORDER,
  getThreadDateBucket,
  sortThreadsBy,
  SYSTEM_SECTIONS,
  SESSION_KIND_PREFIXES,
  type ThreadDateBucket,
} from "./sidebar/section-system";
import { useSidebarSectionsStore } from "@/stores/sidebar-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSessionSeenStore } from "@/stores/session-seen-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useShallow } from "zustand/react/shallow";
import { AppSidebarProps, areSidebarPropsEqual } from "./sidebar/sidebar-props";
import { restrictVerticalDragWithinContainer } from "@/lib/sidebarDrag";
import { useTranslation } from "@/hooks/useTranslation";
import { Button } from "@/components/ui/Button";
import { DropdownMenu, type MenuAction } from "@/components/ui/DropdownMenu";
import { useSettings } from "@/hooks/useSettings";
import { useOptionalPanel } from "@/hooks/usePanel";
import { useMiniAppPlacements } from "@/components/plugin-apps/useMiniAppPlacements";
import { getPluginUiSurfaceIcon } from "@/components/plugin-apps/plugin-ui-surface-icons";
import { capturePluginAppBinding, openPluginApp } from "@/components/plugin-apps/open-plugin-app";
import { CreateProjectDialog } from "@/components/ui/CreateProjectDialog";
import { deriveBotPlaceholderThreadId } from "./sidebar/bot-contacts";
import { createConfigAgent, listBots } from "@/lib/agent-profile-ipc";
import { resolveBotAgentId } from "@/components/chat/bot/chat-mode";
import type { UiServices } from "@/services/ui-services";

type ThemeMode = "light" | "dark";

const PERSONAL_BOT_ID = "personal-bot";
const isPersonalBotId = (id: string) => /^personal-bot(?:-[0-9a-f]{6})?$/.test(id);

const mainNavItems = [
  { view: 'apps', labelKey: 'nav.apps', icon: BlocksIcon, capability: 'extensions' },
  { view: 'automation', labelKey: 'nav.automation', icon: ClockCounterClockwiseIcon, capability: 'automation' },
] as const;

const settingsNavGroups: {
  id: string;
  labelKey: string;
  items: { id: SettingsTab; labelKey: string; icon: typeof HouseIcon }[];
}[] = [
  {
    id: 'application',
    labelKey: 'settings.group.application',
    items: [
      { id: 'general', labelKey: 'settings.general', icon: HouseIcon },
      { id: 'appearance', labelKey: 'settings.appearance', icon: MonitorIcon },
      { id: 'worktrees', labelKey: 'settings.worktrees', icon: FolderIcon },
      { id: 'security', labelKey: 'settings.security', icon: ShieldCheckIcon },
    ],
  },
  {
    id: 'aiSetup',
    labelKey: 'settings.group.aiSetup',
    items: [
      { id: 'providers', labelKey: 'settings.providers', icon: KeyIcon },
      { id: 'agents', labelKey: 'settings.agents', icon: RobotIcon },
      { id: 'hooks', labelKey: 'settings.hooks', icon: WebhookIcon },
      { id: 'memory', labelKey: 'settings.memory', icon: BrainIcon },
      { id: 'browser', labelKey: 'settings.browser', icon: ChromeIcon },
    ],
  },
  {
    id: 'system',
    labelKey: 'settings.group.system',
    items: [
      { id: 'usage', labelKey: 'settings.usage', icon: BarChartIcon },
      { id: 'data', labelKey: 'settings.data', icon: DatabaseIcon },
      { id: 'performance', labelKey: 'settings.performance', icon: LightningIcon },
      { id: 'support', labelKey: 'settings.support', icon: QuestionIcon },
    ],
  },
  {
    id: 'tools',
    labelKey: 'settings.group.tools',
    items: [
      // Plan 453 Task H: Wake Agent (Ctrl+Shift+Space orb).
      { id: 'wake', labelKey: 'settings.wake', icon: CircleNotchIcon },
    ],
  },
];

/**
 * The sidebar tree.
 *
 * Memoised on the props that can actually change what the sidebar shows.
 * The shell (`app-shell.tsx`) subscribes to the whole conversation store, so
 * it re-renders on every store write — and the new-chat composer persists
 * its draft to that store on every keystroke. Without this boundary the
 * whole sidebar (project groups and session rows) re-renders on
 * every character the user types.
 *
 * The props the shell rebuilds on every render (`style`, `capabilities`)
 * are compared by value — see `areSidebarPropsEqual`.
 */
const AppSidebarInner = memo(
  forwardRef<HTMLDivElement, AppSidebarProps>(function AppSidebarInner({ isSettingsPage = false, collapsed = false, onExpand, style, capabilities }, ref) {
    const { t, locale } = useTranslation();
    const { settings, loading, error, save } = useSettings();
    const sidebarView = useSidebarViewStore();
    const unreadAt = useSessionSeenStore((s) => s.unreadAt);
    const markAllSeen = useSessionSeenStore((s) => s.markAllSeen);
    const syncUnreadFromThreads = useSessionSeenStore((s) => s.syncFromThreads);
    const [isLoading, setIsLoading] = useState(true);
    // Plan 471 v7: replaced the old `isNameProjectDialogOpen` + name-only
    // dialog with `CreateProjectDialog` (project name + optional folder).
    const [isCreateProjectDialogOpen, setIsCreateProjectDialogOpen] = useState(false);
    const isUnavailable = (capability: keyof UiServices["capabilities"]) => capabilities?.[capability] === false;
    const unavailableTitle = (title: string) => `${title} · 仅桌面端可用`;
    // P2 (Claude parity): a user section's "+" opens the create-project
    // dialog with the section as the filing target.
    const [createProjectTargetSection, setCreateProjectTargetSection] = useState<string | null>(null);
    // Title-bar 文件 menu (and other global entry points) open the unified
    // create-project dialog through the `duya:new-project` window event —
    // the dialog itself lives here in the sidebar.
    const [menuCreateProject, setMenuCreateProject] = useState(false);
    useEffect(() => {
      const handler = () => {
        setMenuCreateProject(true);
        onExpand?.();
      };
      window.addEventListener("duya:new-project", handler);
      return () => window.removeEventListener("duya:new-project", handler);
    }, [onExpand]);
    // Claude parity (2026-10-26): each group reveals its own batch of 20
    // sessions. The flat "all sessions" mode is gone, so this threshold
    // only drives the per-group reveal.
    const FLAT_LIST_THRESHOLD = 20;
    // Project-level drag-and-drop. Track the active drag id and any
    // per-section manual override so reordering the visible list stays
    // independent of `projectSortBy`. The override is keyed by section id,
    // so a user section and the system project section can both reorder.
    const [activeProjectDragId, setActiveProjectDragId] = useState<string | null>(null);
    const [projectOrderOverrides, setProjectOrderOverrides] = useState<Record<string, string[]>>({});
    const projectSensors = useSensors(
      useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
      useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );
    const reorderProjectsInSection = useSidebarSectionsStore((s) => s.reorderProjectsInSection);
    const handleProjectDragStart = useCallback((event: { active: { id: string | number } }) => {
      setActiveProjectDragId(String(event.active.id));
    }, []);
    const handleProjectDragCancel = useCallback(() => {
      setActiveProjectDragId(null);
    }, []);
    const handleProjectDragEnd = useCallback((
      event: { active: { id: string | number }; over: { id: string | number } | null },
      sectionKey: string,
      orderedDirs: string[],
      isUserSection: boolean,
      sectionId?: string,
    ) => {
      setActiveProjectDragId(null);
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = orderedDirs.indexOf(String(active.id));
      const newIndex = orderedDirs.indexOf(String(over.id));
      if (oldIndex < 0 || newIndex < 0) return;
      const reordered = arrayMove(orderedDirs, oldIndex, newIndex);
      if (isUserSection && sectionId) {
        void reorderProjectsInSection(sectionId, reordered);
      } else {
        setProjectOrderOverrides((prev) => ({ ...prev, [sectionKey]: reordered }));
      }
    }, [reorderProjectsInSection]);
    // Claude parity (2026-10-26): every date bucket reveals its own batch.
    // A single shared counter made "查看全部" on 今天 also reveal 昨天's
    // hidden rows; in Claude each group is independent too.
    const [dateVisibleCounts, setDateVisibleCounts] = useState<Record<string, number>>({});
    // Plan 549 (Track B): the archived roster only ever grows, so it reveals
    // in batches like the other unbounded sections. 10 per click (smaller
    // than the 20-row group batch) because the archived section is a
    // "find that one session" surface — dumping hundreds of rows buries the
    // active list above it.
    const ARCHIVED_REVEAL_STEP = 10;
    const [archivedVisibleCount, setArchivedVisibleCount] = useState(ARCHIVED_REVEAL_STEP);
    // Plan 471: cap how many cron / etc. system sessions render in the
    // sidebar at once. The automation page owns the full history; the
    // sidebar just needs a quick "what's recent?" overview. Picking 8 →
    // fits under most viewports without forcing the user to scroll past
    // hundreds of stale runs.
    const CRON_SIDEBAR_VISIBLE = 8;

    // Narrow subscription: the sidebar subscribes to the slices it renders,
    // not to the whole store. A whole-store subscription re-rendered the
    // entire sidebar on every unrelated write — and the new-chat composer
    // writes the draft to this store on every keystroke.
    const {
      threads,
      // Plan 549 (Track B): the archived-section roster lives in its
      // own state field so it never accidentally mixes into the active
      // filter below.
      archivedThreads,
      loadArchivedThreads,
      activeThreadId,
      newChatSourceSessionId,
      loadFromDatabase,
      isHydrated,
      createThread,
      setActiveThread,
      currentView,
      setCurrentView,
      setSettingsTab,
      enterSettings,
      exitSettings,
      collapsedProjects,
      toggleProjectExpanded,
      projectSortBy,
      setProjectSortBy,
      projectGroupBy,
      setProjectGroupBy,
      noProjectWorkspace,
      startNewChat,
    } = useConversationStore(
      useShallow((state) => ({
        threads: state.threads,
        archivedThreads: state.archivedThreads,
        loadArchivedThreads: state.loadArchivedThreads,
        activeThreadId: state.activeThreadId,
        newChatSourceSessionId: state.newChatSourceSessionId,
        loadFromDatabase: state.loadFromDatabase,
        isHydrated: state.isHydrated,
        createThread: state.createThread,
        setActiveThread: state.setActiveThread,
        currentView: state.currentView,
        setCurrentView: state.setCurrentView,
        setSettingsTab: state.setSettingsTab,
        enterSettings: state.enterSettings,
        exitSettings: state.exitSettings,
        collapsedProjects: state.collapsedProjects,
        toggleProjectExpanded: state.toggleProjectExpanded,
        projectSortBy: state.projectSortBy,
        setProjectSortBy: state.setProjectSortBy,
        projectGroupBy: state.projectGroupBy,
        setProjectGroupBy: state.setProjectGroupBy,
        noProjectWorkspace: state.noProjectWorkspace,
        startNewChat: state.startNewChat,
      })),
    );
    // Declared after the store read: it depends on the selection, and the
    // selection did not exist when this component's first lines ran.
    const newChatUnavailable = capabilities?.localFileAccess === false && !activeThreadId && !newChatSourceSessionId;
    const panel = useOptionalPanel();
    const openOrActivatePage = panel?.openOrActivatePage ?? (() => {});
    // Mini Apps that asked to appear as a sidebar entry. The host only renders
    // the entry; the App itself still opens in its own sandboxed frame.
    const sidebarAppPlacements = useMiniAppPlacements("sidebar.item")
      .filter((entry) => entry.availability !== "session" || Boolean(activeThreadId));

    // Plan 471: user-defined sidebar sections (loaded from SQLite). The store
    // is the renderer-side mirror of `sidebar_sections` + `sidebar_section_projects`.
    // The mirror is rebuilt from the IPC on mount; until hydration completes
    // we leave the lists empty (no flicker, no phantom entries).
    const {
      sections: userSections,
      sectionProjects,
      hydrated: sectionsHydrated,
      loadFromDatabase: loadUserSectionsFromDb,
      toggleSectionCollapsed: toggleUserSectionCollapsed,
    } = useSidebarSectionsStore(
      useShallow((state) => ({
        sections: state.sections,
        sectionProjects: state.sectionProjects,
        hydrated: state.hydrated,
        loadFromDatabase: state.loadFromDatabase,
        toggleSectionCollapsed: state.toggleSectionCollapsed,
      })),
    );
    // In-memory collapse for system sections (cron / gateway / wakeup /
    // pinned / uncategorized). User-defined sections persist via SQLite;
    // system sections live only in renderer state because their shape is
    // fixed (you can't rename or delete `__system__:cron`).
    const [collapsedSystemSections, setCollapsedSystemSections] = useState<Set<string>>(
      () => {
        // Default-collapse system sections with high cardinality (cron can
        // easily reach hundreds of runs; gateway and wakeup are similarly
        // noisy; the archived roster only ever grows). The user can open
        // them on demand. Pinned stays expanded because it is bounded by
        // user choice. The project section starts open so the user sees
        // their work without an extra click.
        const initialCollapsed = new Set<string>();
        initialCollapsed.add('__system__:cron');
        initialCollapsed.add('__system__:gateway');
        initialCollapsed.add('__system__:wakeup');
        initialCollapsed.add('__system__:archived');
        return initialCollapsed;
      },
    );
    const toggleSystemSectionCollapsed = useCallback((id: string) => {
      setCollapsedSystemSections((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    }, []);

    // P2 (Claude parity, 2026-10-22): the filter popover's "显示空分组"
    // switch. A project is currently derived from its sessions, so a
    // registered project without any session would be invisible. With the
    // switch on, the project registry fills those gaps.
    const [showEmptyGroups, setShowEmptyGroups] = useState(false);
    // P2: group-scoped search. One query per section id — the global ⌘K
    // palette stays global, this one only ever touches its own section.
    const [sectionQueries, setSectionQueries] = useState<Record<string, string>>({});
    const [settingsNavQuery, setSettingsNavQuery] = useState('');
    const setSectionQuery = useCallback((id: string, query: string) => {
      setSectionQueries((prev) => ({ ...prev, [id]: query }));
    }, []);
    const toggleSectionSearch = useCallback((id: string) => {
      setSectionQueries((prev) => {
        const next = { ...prev };
        if (next[id] !== undefined) delete next[id];
        else next[id] = "";
        return next;
      });
    }, []);
    // The project registry backs "显示空分组" (see above).
    const registeredProjects = useProjectsStore((s) => s.projects);
    const loadProjects = useProjectsStore((s) => s.loadProjects);
    useEffect(() => {
      void loadProjects();
    }, [loadProjects]);

    const systemDark = useMemo(
      () =>
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches,
      []
    );
    const bootTheme: ThemeMode | undefined = useMemo(() => {
      if (typeof window === "undefined") return undefined;
      try {
        const stored = window.localStorage.getItem("duya-theme");
        if (stored === "light" || stored === "dark") return stored;
      } catch {
        /* ignore */
      }
      return undefined;
    }, []);
    // Settings are trustworthy only after a successful load. While loading
    // (Electron IPC in flight) or when the IPC failed (dev browser without
    // settings API), fall back to the boot script's localStorage hint or
    // system preference so the app doesn't flash to the useSettings default.
    const settingsLoaded = !loading && !error;
    const settingsTheme = settingsLoaded && settings
      ? (settings.theme as "light" | "dark" | "system" | undefined)
      : undefined;
    const resolvedTheme: ThemeMode =
      settingsTheme === "light" || settingsTheme === "dark"
        ? settingsTheme
        : settingsTheme === "system"
        ? systemDark
          ? "dark"
          : "light"
        : bootTheme ?? (systemDark ? "dark" : "light");

    // Load from SQLite database on mount
    useEffect(() => {
      if (isHydrated) {
        loadFromDatabase().finally(() => setIsLoading(false));
        // Plan 471: parallel-load user-defined sections. Independent from
        // the conversations store — sections render even when threads are
        // empty (you can build the structure first, sessions later).
        void loadUserSectionsFromDb();
        // Plan 549 (Track B): kick off the archive roster fetch in
        // parallel — we want the sidebar to render the section
        // immediately after the first active-list paint.
        void loadArchivedThreads();
      }
    }, [isHydrated, loadFromDatabase, loadUserSectionsFromDb, loadArchivedThreads]);

    // Apply resolved theme to <html> and keep localStorage in sync as a boot-time hint.
    useEffect(() => {
      document.documentElement.setAttribute("data-theme", resolvedTheme);
      try {
        window.localStorage.setItem("duya-theme", resolvedTheme);
      } catch {
        // localStorage may be unavailable; the boot script will fall back to system preference.
      }
      // Keep the native window material (Mica / macOS vibrancy) on the same
      // light/dark source as duya. duya themes independently of the OS, so
      // without this a dark UI would sit on a light wallpaper tint.
      window.electronAPI?.system?.setNativeThemeSource?.(
        settingsTheme ?? resolvedTheme,
      );
    }, [resolvedTheme, settingsTheme]);

    // Keep "system" mode live: track OS-level preference changes.
    useEffect(() => {
      if (settingsTheme !== "system") return;
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        document.documentElement.setAttribute(
          "data-theme",
          mql.matches ? "dark" : "light"
        );
      };
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }, [settingsTheme]);

    // Initialize compact mode from settings on mount
    useEffect(() => {
      const initCompactMode = async () => {
        try {
          if (window.electronAPI?.settingsDb?.getJson) {
            const compactMode = await window.electronAPI.settingsDb.getJson<boolean>('compactMode', false);
            if (compactMode) {
              document.documentElement.classList.add('compact');
            }
          }
        } catch {
          // Ignore errors
        }
      };
      void initCompactMode();
    }, []);

    const toggleTheme = () => {
      void save({ theme: resolvedTheme === "dark" ? "light" : "dark" });
    };

    const handleNewBlankProject = () => {
      // Plan 471 v7: the "项目" + button opens the unified create-project
      // dialog. Name + optional folder, both editable inside one window.
      setIsCreateProjectDialogOpen(true);
    };

    const handleOpenExistingWorkspaceFolder = useCallback(async () => {
      if (!window.electronAPI?.dialog?.openFolder) {
        setIsCreateProjectDialogOpen(true);
        return;
      }
      const selected = await window.electronAPI.dialog.openFolder({
        title: t("sidebar.workspace.openFolder"),
      });
      if (!selected) return;
      const folderPath = typeof selected === "string" ? selected : (selected as { path?: string }).path;
      if (!folderPath) return;
      const folderName = folderPath.split(/[\\/]/).filter(Boolean).pop() || "Untitled";
      try {
        const register = window.electronAPI?.projects?.register;
        if (register) {
          await register({
            name: folderName,
            paths: [{ path: folderPath }],
          });
          useProjectsStore.getState().invalidate();
          void useProjectsStore.getState().loadProjects();
        }
      } catch {
        // Best-effort project registration; still open a chat in the folder.
      }
      const thread = await createThread({ workingDirectory: folderPath, projectName: folderName });
      if (thread) {
        setCurrentView("chat");
        setActiveThread(thread.id);
      }
    }, [createThread, setActiveThread, setCurrentView, t]);

    const workspaceProjectOptions = useMemo(
      () =>
        registeredProjects
          .map((entity) => {
            const dir = entity.canonical_root || entity.paths?.[0]?.path || "";
            return {
              id: entity.project_id,
              name: entity.name || dir.split(/[\\/]/).filter(Boolean).pop() || "Untitled",
              path: dir,
            };
          })
          .filter((entry) => entry.path.length > 0),
      [registeredProjects],
    );

    const personalBotOpening = useRef(false);
    const activeBotId = activeThreadId ? resolveBotAgentId(activeThreadId) : null;
    const personalBotActive = currentView === "chat" && activeBotId !== null && isPersonalBotId(activeBotId);
    const handleOpenPersonalBot = useCallback(async () => {
      if (personalBotOpening.current) return;
      personalBotOpening.current = true;
      try {
        const bots = await listBots();
        // The allocator may append a suffix when the canonical id is reserved.
        const existing = bots.find(({ id }) => id === PERSONAL_BOT_ID)
          ?? bots.find(({ id }) => isPersonalBotId(id));
        const { id } = existing ?? await createConfigAgent(PERSONAL_BOT_ID, {
          name: t("sidebar.personalBot"),
          avatarColor: "blue",
        });
        await setActiveThread(deriveBotPlaceholderThreadId(id));
        setCurrentView("chat");
      } catch {
        toast.error(t("sidebar.personalBotOpenFailed"));
      } finally {
        personalBotOpening.current = false;
      }
    }, [setActiveThread, setCurrentView, t]);

    /**
     * Plan 471 v7 submit path, reworked for Plan 525 (2026-09-13):
     * the dialog now returns name + paths[] + avatar (icon/color).
     *
     *   - paths non-empty → register the project ENTITY via
     *     `projects.register` (all paths land in projects.paths,
     *     icon/color on migration-0013 columns), then open a thread
     *     bound to paths[0].
     *   - paths empty → spawn a fresh folder via the legacy
     *     `app.createProjectFolder`, register the entity around it,
     *     and open a thread tied to it.
     *
     * Entity registration failure is logged but non-fatal — the
     * thread still opens so the flow degrades to pre-525 behavior.
     */
    const handleCreateProjectConfirm = async (input: { name: string; paths: string[]; icon: string | null; color: string | null }) => {
      setIsCreateProjectDialogOpen(false);
      setMenuCreateProject(false);
      const targetSectionId = createProjectTargetSection;
      setCreateProjectTargetSection(null);
      const projectName = input.name.trim();
      if (!projectName) return;
      try {
        let firstPath = input.paths[0] ?? null;

        if (!firstPath) {
          // Name only — spawn an empty folder as the project's home.
          if (window.electronAPI?.app?.createProjectFolder) {
            const result = await window.electronAPI.app.createProjectFolder(projectName);
            if (result.success && result.path) {
              firstPath = result.path;
            } else {
              console.error('[AppSidebar] Failed to create project folder:', result.error);
              return;
            }
          } else {
            return;
          }
        }

        // Register the entity (best-effort): multi-path + avatar land
        // in the memory-state projects table for Plan 530 / bot use.
        try {
          const register = window.electronAPI?.projects?.register;
          if (register) {
            const registered = await register({
              name: projectName,
              paths:
                input.paths.length > 0
                  ? input.paths.map((p) => ({ path: p }))
                  : [{ path: firstPath }],
              icon: input.icon,
              color: input.color,
            });
            if (!registered.success) {
              console.error('[AppSidebar] Failed to register project entity:', registered.error);
            }
          }
        } catch (entityError) {
          console.error('[AppSidebar] Project entity registration threw:', entityError);
        }

        const thread = await createThread({ workingDirectory: firstPath, projectName });
        // P2: a user section's "+" creates the project AND files it into
        // that section, so the new project lands where the user asked.
        if (targetSectionId && firstPath) {
          await useSidebarSectionsStore
            .getState()
            .assignProjectToSection(targetSectionId, firstPath);
        }
        if (thread) setCurrentView('chat');
      } catch (error) {
        console.error('[AppSidebar] Failed to create project:', error);
      }
    };

    useEffect(() => {
      syncUnreadFromThreads(threads);
    }, [threads, syncUnreadFromThreads]);

    const hasActiveFilters = useMemo(() => {
      return (
        !Object.values(sidebarView.statusFilter).every(Boolean)
        || !Object.values(sidebarView.prFilter).every(Boolean)
        || !Object.values(sidebarView.environmentFilter).every(Boolean)
        || !Object.values(sidebarView.sourceFilter).every(Boolean)
        || !sidebarView.showArchived
      );
    }, [
      sidebarView.statusFilter,
      sidebarView.prFilter,
      sidebarView.environmentFilter,
      sidebarView.sourceFilter,
      sidebarView.showArchived,
    ]);

    const resolveThreadStatus = useCallback((thread: Thread) => {
      if (thread.id in unreadAt || typeof thread.unreadAt === 'number') return 'unread' as const;
      if (thread.runStatus) return thread.runStatus;
      if (!thread.lastTurnStartedAt && thread.updatedAt === thread.createdAt) return 'draft' as const;
      return 'done' as const;
    }, [unreadAt]);

    const personalBotThread = useMemo(
      () => threads.find((th) => th.id.startsWith("bot:") && isPersonalBotId(th.id.slice(4))) ?? null,
      [threads],
    );
    const personalBotStatus = personalBotThread ? resolveThreadStatus(personalBotThread) : null;

    const resolveThreadSource = useCallback((thread: Thread) => {
      if (thread.source) return thread.source;
      if (thread.id.startsWith('cron:')) return 'automations' as const;
      if (thread.id.startsWith('gw-')) return 'gateway' as const;
      if (thread.id.startsWith('wakeless-')) return 'wakeup' as const;
      if (thread.parentId != null) return 'subagent' as const;
      return 'desktop' as const;
    }, []);

    const resolveThreadEnv = useCallback((thread: Thread) => {
      if (thread.environment) return thread.environment;
      if (thread.workingDirectory && (thread.workingDirectory.includes('/worktrees/') || thread.workingDirectory.includes('\\worktrees\\'))) {
        return 'worktree' as const;
      }
      return 'local' as const;
    }, []);

    const sidebarThreads = useMemo(() => {
      const coordinatorIds = new Set(registeredProjects.map((project) => project.coordinator_session_id));
      const allStatusOn = Object.values(sidebarView.statusFilter).every(Boolean);
      const allSourceOn = Object.values(sidebarView.sourceFilter).every(Boolean);
      const allEnvOn = Object.values(sidebarView.environmentFilter).every(Boolean);
      const isVisible = (thread: Thread) => {
        if (
          thread.id.startsWith(SESSION_KIND_PREFIXES.bot)
          || coordinatorIds.has(thread.id)
          || thread.agentProfileId === 'project-coordinator'
        ) {
          return false;
        }
        if (!allStatusOn) {
          const statusKey = resolveThreadStatus(thread);
          if (!sidebarView.statusFilter[statusKey]) return false;
        }
        if (!allSourceOn) {
          const srcKey = resolveThreadSource(thread);
          if (srcKey !== 'api' && !sidebarView.sourceFilter[srcKey]) return false;
        }
        if (!allEnvOn) {
          const envKey = resolveThreadEnv(thread);
          if (envKey !== 'cloud' && !sidebarView.environmentFilter[envKey]) return false;
        }
        return true;
      };
      return {
        active: bucketThreadsByKind(threads.filter(isVisible)),
        archived: archivedThreads.filter(isVisible),
      };
    }, [
      threads,
      archivedThreads,
      registeredProjects,
      sidebarView.statusFilter,
      sidebarView.sourceFilter,
      sidebarView.environmentFilter,
      resolveThreadStatus,
      resolveThreadSource,
      resolveThreadEnv,
    ]);

    // Plan 471: derive the unified sidebar structure from `threads[]` and
    // the user-sections store. The structure is an ordered array of section
    // descriptors; each descriptor can host either project groups (`kind:
    // project`) or raw threads (system kinds: cron / gateway / wakeup /
    // pinned). One pass, one derived value, no render branches.
    //
    // A project's working directory is mapped to a user section via
    // `findSectionForProject`; projects with no mapping land in the
    // synthetic "__uncategorized__" section so they remain visible.
    const sidebarStructure = useMemo(() => {
      // Plan 582 (G8): the comparator lives in `section-system` so the
      // system sections, the project groups and the archived section cannot
      // drift apart — and so `lastActivity` picks up the G4 recency column.
      const sortThreads = (items: Thread[]) => sortThreadsBy(items, projectSortBy);

      const { active: buckets, archived: visibleArchivedThreads } = sidebarThreads;
      const cronThreads = sortThreads(buckets.cron);
      const gatewayThreads = sortThreads(buckets.gateway);
      const wakeupThreads = sortThreads(buckets.wakeup);
      const pinnedThreads = sortThreads(buckets.pinned);
      const projectThreads = sortThreads(buckets.project_ungrouped);

      // Build a lookup: workingDirectory → assigned user section id.
      const workingDirToSection = new Map<string, string>();
      for (const sp of sectionProjects) {
        workingDirToSection.set(sp.workingDirectory, sp.sectionId);
      }

      // Group project threads by workingDirectory, then split: assigned and
      // unassigned (uncategorized). The noProjectWorkspace path is just
      // another "unassigned workingDirectory" with a synthetic key.
      const groupsAssignedByWorkingDir = new Map<string, Thread[]>();
      const noProjectThreads: Thread[] = [];
      for (const thread of projectThreads) {
        const wd = thread.workingDirectory ?? "";
        const isUnassignedKey = !wd || wd === noProjectWorkspace;
        const key = isUnassignedKey ? "__no_project__" : wd;
        if (isUnassignedKey) {
          noProjectThreads.push(thread);
          continue;
        }
        if (!groupsAssignedByWorkingDir.has(key)) {
          groupsAssignedByWorkingDir.set(key, []);
        }
        groupsAssignedByWorkingDir.get(key)!.push(thread);
      }
      noProjectThreads.sort((a, b) => b.updatedAt - a.updatedAt);

      // Map workingDirectory → ProjectGroup
      const allProjectGroups: Map<string, ProjectGroup> = new Map();
      for (const [wd, groupThreads] of groupsAssignedByWorkingDir.entries()) {
        const lastActivity = Math.max(...groupThreads.map((t) => t.updatedAt));
        const createdAt = Math.min(...groupThreads.map((t) => t.createdAt));
        allProjectGroups.set(wd, {
          workingDirectory: wd,
          projectName: groupThreads[0]?.projectName || wd.split(/[\\/]/).pop() || "Unknown",
          threadCount: groupThreads.length,
          lastActivity,
          createdAt,
          isExpanded: !collapsedProjects.has(wd),
        });
      }

      // Keep the Coordinator entry reachable for projects with no working sessions.
      for (const entity of registeredProjects) {
        if (!showEmptyGroups && !entity.coordinator_session_id) continue;
        const dir = entity.canonical_root || entity.paths?.[0]?.path;
        if (!dir || allProjectGroups.has(dir)) continue;
        allProjectGroups.set(dir, {
          workingDirectory: dir,
          projectName: entity.name || dir.split(/[\\/]/).pop() || "Unknown",
          threadCount: 0,
          lastActivity: entity.last_seen_at ?? entity.created_at ?? 0,
          createdAt: entity.created_at ?? 0,
          isExpanded: !collapsedProjects.has(dir),
        });
      }

      // Build user-defined sections: for each user section, pick the
      // project groups whose workingDirectory is mapped to that section.
      const userSectionDescriptors = userSections.map((us) => {
        const sortedWds = sectionProjects
          .filter((sp) => sp.sectionId === us.id)
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((sp) => sp.workingDirectory);
        const groups: ProjectGroup[] = [];
        for (const wd of sortedWds) {
          const g = allProjectGroups.get(wd);
          if (g) groups.push(g);
        }
        // Synthetic empty placeholder so the section still renders the
        // header — a brand new section should still let the user
        // drag/drop projects in via the right-click menu.
        return {
          id: us.id,
          kind: 'user' as SectionKind,
          name: us.name,
          collapsed: us.collapsed,
          items: groups,
          isUserSection: true,
          sortable: true,
        };
      });

      // Unassigned project groups (workingDirectory not mapped to any
      // user section) → group into "__uncategorized__".
      const assignedWds = new Set(
        sectionProjects.map((sp) => sp.workingDirectory),
      );
      const unassignedGroups: ProjectGroup[] = [];
      for (const [wd, group] of allProjectGroups.entries()) {
        if (!assignedWds.has(wd)) {
          unassignedGroups.push(group);
        }
      }

      // Sort system section items by `projectSortBy` (for project group, only
      // the array of groups matters; for system kinds, the threads inside).
      const sortGroups = (groups: ProjectGroup[]) =>
        [...groups].sort((a, b) => {
          if (projectSortBy === 'priority') return b.createdAt - a.createdAt;
          if (projectSortBy === 'lastActivity') return b.lastActivity - a.lastActivity;
          return a.projectName.localeCompare(b.projectName);
        });

      /**
       * Plan 471 v5: discriminate section items at the data layer so the
       * render never has to "guess" between ProjectGroup and Thread.
       *
       * The previous shape used an `items: unknown[]` array and checked
       * `'workingDirectory' in entry` to pick a renderer — but `Thread`
       * ALSO has `workingDirectory` (the legacy field), so every cron /
       * gateway / wakeup session was incorrectly dispatched to
       * ProjectGroupItem, which then rendered only the folder icon (no
       * title, no actions). The discriminated union below eliminates the
       * ambiguity: only `project` items carry `group`, only `thread`
       * items carry `thread`, and the renderer matches on the tag.
       */
      type SectionProjectItem = { itemKind: 'project'; group: ProjectGroup };
      type SectionThreadItem = { itemKind: 'thread'; thread: Thread };
      type SectionItem = SectionProjectItem | SectionThreadItem;
      const projectItems = (groups: ProjectGroup[]): SectionProjectItem[] =>
        sortGroups(groups).map((group) => ({ itemKind: 'project' as const, group }));
      const threadItems = (threads: Thread[]): SectionThreadItem[] =>
        threads.map((thread) => ({ itemKind: 'thread' as const, thread }));

      // The order: user sections (by sortOrder) → "项目" (system default
      // group for unassigned projects) → cron → gateway → wakeup →
      // pinned. Cron / gateway / wakeup are folded by default (see
      // collapsedSystemSections initial state) so the sidebar stays calm.
      //
      // Note: there is no separate "未分组" section. Unassigned projects
      // land in the "项目" group; users drag them up into a user section
      // via the right-click menu. CRON_SIDEBAR_VISIBLE caps high-cardinality
      // runs so one hot cron job doesn't flood the sidebar.
      //
      // Claude parity (2026-10-26): the flat "all sessions" mode is gone.
      // Claude Code's sidebar is ALWAYS a list of groups, so the system
      // section always renders the project hierarchy and the user sections
      // are never suppressed.
      const activeGroupingMode = sidebarView.groupingMode;
      const isDateGrouped = activeGroupingMode === 'updated';
      const isStatusGrouped = activeGroupingMode === 'status';
      const isSourceGrouped = activeGroupingMode === 'source';
      const isEnvGrouped = activeGroupingMode === 'environment';
      const isProjectGrouped = !isDateGrouped && !isStatusGrouped && !isSourceGrouped && !isEnvGrouped;
      const projectSectionItems: SectionItem[] = projectItems(unassignedGroups);
      const projectSectionExtra: SectionThreadItem[] = threadItems(noProjectThreads);

      const dateBuckets = new Map<ThreadDateBucket, Thread[]>();
      if (isDateGrouped) {
        for (const thread of projectThreads) {
          const key = getThreadDateBucket(thread);
          const bucket = dateBuckets.get(key) ?? [];
          bucket.push(thread);
          dateBuckets.set(key, bucket);
        }
      }
      const dateKeys = DATE_BUCKET_ORDER.filter((key) => dateBuckets.has(key));
      if (isDateGrouped && dateKeys.length === 0) dateKeys.push('today');
      const dateSections = dateKeys.map((key, index) => {
        const dateThreads = dateBuckets.get(key) ?? [];
        const visible = dateVisibleCounts[key] ?? FLAT_LIST_THRESHOLD;
        const id = index === 0 ? '__system__:project' : `__system__:date:${key}`;
        return {
          id,
          kind: 'project' as SectionKind,
          name: `__DATE__:${key}`,
          dateBucket: key,
          collapsed: collapsedSystemSections.has(id),
          items: threadItems(dateThreads.slice(0, visible)),
          flatListHiddenCount: Math.max(0, dateThreads.length - visible),
        };
      });

      const buildFacetSections = (
        prefix: '__STATUS__' | '__SOURCE__' | '__ENV__',
        order: readonly string[],
        getKey: (thread: Thread) => string,
      ) => {
        const map = new Map<string, Thread[]>();
        for (const thread of projectThreads) {
          const key = getKey(thread);
          const list = map.get(key) ?? [];
          list.push(thread);
          map.set(key, list);
        }
        const keys = order.filter((k) => map.has(k));
        if (keys.length === 0 && order[0]) keys.push(order[0]);
        return keys.map((key, index) => {
          const groupThreads = map.get(key) ?? [];
          const id = index === 0 ? '__system__:project' : `__system__:facet:${prefix}:${key}`;
          return {
            id,
            kind: 'project' as SectionKind,
            name: `${prefix}:${key}`,
            collapsed: collapsedSystemSections.has(id),
            items: threadItems(groupThreads),
          };
        });
      };

      const primarySections = isStatusGrouped
        ? buildFacetSections(
            '__STATUS__',
            ['awaiting', 'running', 'unread', 'error', 'draft', 'done'],
            resolveThreadStatus,
          )
        : isSourceGrouped
          ? buildFacetSections(
              '__SOURCE__',
              ['desktop', 'cli', 'web', 'automations', 'gateway', 'wakeup', 'subagent', 'api'],
              resolveThreadSource,
            )
          : isEnvGrouped
            ? buildFacetSections(
                '__ENV__',
                ['local', 'worktree', 'cloud'],
                resolveThreadEnv,
              )
            : isDateGrouped
              ? dateSections
              : [{
                  id: '__system__:project',
                  kind: 'project' as SectionKind,
                  name: '__PROJECT_SECTION__',
                  collapsed: collapsedSystemSections.has('__system__:project'),
                  items: projectSectionItems,
                  extraNoProjectThreads: projectSectionExtra,
                }];

      return [
        ...(isProjectGrouped ? userSectionDescriptors.map((us) => ({
          ...us,
          items: projectItems(us.items as ProjectGroup[]),
        })) : []),
        ...primarySections,
        {
          id: '__system__:gateway',
          kind: 'gateway' as SectionKind,
          name: '__GATEWAY_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:gateway'),
          items: threadItems(gatewayThreads),
        },
        {
          id: '__system__:wakeup',
          kind: 'wakeup' as SectionKind,
          name: '__WAKEUP_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:wakeup'),
          items: threadItems(wakeupThreads),
        },
        {
          id: '__system__:pinned',
          kind: 'pinned' as SectionKind,
          name: '__PINNED_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:pinned'),
          items: threadItems(pinnedThreads),
        },
        // Plan 549 (Track B): the archived-session section. Always
        // appended last; collapses by default; disappears entirely when
        // the archive roster is empty (see isEmpty branch in the render
        // loop). Threads here are ungrouped — each row gets its own
        // `ThreadListItem` so the per-row unarchive action can hook in.
        // The roster is sliced to `archivedVisibleCount` so the section
        // reveals 10 rows at a time instead of dumping the whole archive
        // into the sidebar.
        //
        // Plan 582 (G8): it now goes through the same `sortThreads` as every
        // other section. It used to render in raw `listArchived` order, so
        // picking "按名称" left the archive untouched — and "按最近活动"
        // sorted it by the wrong column entirely.
        {
          id: '__system__:archived',
          kind: 'archived' as SectionKind,
          name: '__ARCHIVED_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:archived'),
          items: threadItems(sortThreads(visibleArchivedThreads).slice(0, archivedVisibleCount)),
          archivedHiddenCount: Math.max(0, visibleArchivedThreads.length - archivedVisibleCount),
        },
      ];
    }, [sidebarThreads, projectSortBy, projectGroupBy, sidebarView.groupingMode, resolveThreadStatus, resolveThreadSource, resolveThreadEnv, collapsedProjects, noProjectWorkspace, userSections, sectionProjects, collapsedSystemSections, dateVisibleCounts, archivedVisibleCount, showEmptyGroups, registeredProjects]);

    // Plan 471: "all collapsed" controls the ↕ toggle in the sidebar header.
    // Treat every section (user or system) as collapsed only when there is
    // at least one section AND every one is collapsed. Used to flip the
    // ↕ button between "全部收起" and "全部展开".
    const allCollapsed = useMemo(
      () =>
        sidebarStructure.length > 0 &&
        sidebarStructure.every((s) => s.collapsed === true),
      [sidebarStructure],
    );

    // Claude parity (2026-10-26): switching the grouping mode resets the
    // per-group reveal counters, so the next visit shows the first batch
    // of every group again.
    useEffect(() => {
      if (projectGroupBy !== 'byDate') {
        setDateVisibleCounts({});
      }
    }, [projectGroupBy]);

    // Handle settings tab change
    const handleSettingsTabChange = (tabId: SettingsTab) => {
      setSettingsTab(tabId);
      enterSettings();
    };

    // The collapsed rail exposes the same navigation as the expanded sidebar.
    if (collapsed) {
      return (
        <aside className="app-sidebar app-sidebar-rail" ref={ref} style={style}>
          <DropdownMenu
            trigger={
              <button
                type="button"
                className="rail-btn"
                aria-label={t("sidebar.create.title")}
                disabled={newChatUnavailable}
                title={newChatUnavailable ? unavailableTitle(t('nav.newChat')) : t("sidebar.create.title")}
              >
                <PlusIcon size={17} />
              </button>
            }
            items={[
              {
                kind: "action",
                id: "create-chat",
                label: t("nav.newChat"),
                iconLeft: <ChatCirclePlusIcon size={14} />,
                onSelect: () => startNewChat(),
                disabled: newChatUnavailable,
                description: newChatUnavailable ? '需先选择一个已授权的工作区会话' : undefined,
              },
              {
                kind: "action",
                id: "create-project",
                label: t("project.newProject"),
                iconLeft: <FolderIcon size={14} />,
                onSelect: () => handleNewBlankProject(),
                disabled: isUnavailable('localFileAccess'),
                description: isUnavailable('localFileAccess') ? '仅桌面端可选择本机目录' : undefined,
              },
            ]}
          />
          <button
            type="button"
            className="rail-btn"
            aria-label={t("sidebar.search.placeholder")}
            title={t("sidebar.search.placeholder")}
            onClick={() => useSearchPaletteStore.getState().setOpen(true)}
          >
            <SearchIcon size={17} />
          </button>
          <div className="rail-divider" />
          <button
            type="button"
            className={`rail-btn${personalBotActive ? " active" : ""}`}
            aria-label={t("sidebar.personalBot")}
            title={t("sidebar.personalBot")}
            disabled={isUnavailable('bots')}
            onClick={() => void handleOpenPersonalBot()}
          >
            <RobotIcon size={17} />
          </button>
          {mainNavItems.map((item) => {
            const Icon = item.icon;
            const unavailable = isUnavailable(item.capability);
            return (
              <button
                key={item.view}
                type="button"
                disabled={unavailable}
                className={`rail-btn${(currentView === item.view || (item.view === "apps" && currentView === "extensions")) ? " active" : ""}${unavailable ? " opacity-50 cursor-not-allowed" : ""}`}
                title={unavailable ? unavailableTitle(t(item.labelKey)) : t(item.labelKey)}
                aria-label={t(item.labelKey)}
                onClick={() => { if (!unavailable) setCurrentView(item.view); }}
              >
                <Icon size={17} />
              </button>
            );
          })}
          {sidebarAppPlacements.map((entry) => {
            // The host owns the entry, the plugin owns the frame: clicking one
            // of these opens the App in its sandboxed panel page, exactly like
            // the Apps page does.
            const Icon = getPluginUiSurfaceIcon(entry.icon);
            const label = entry.title[locale] ?? entry.title.en;
            return (
              <button
                key={`mini-app:${entry.pluginId}:${entry.appId}:${entry.surfaceId ?? ""}`}
                type="button"
                className="rail-btn"
                title={label}
                aria-label={label}
                onClick={() => {
                  setCurrentView("chat");
                  openPluginApp(panel, {
                    pluginId: entry.pluginId,
                    appId: entry.appId,
                    surfaceId: entry.surfaceId,
                    server: entry.server,
                    title: label,
                    icon: entry.icon,
                    availability: entry.availability,
                    binding: capturePluginAppBinding(activeThreadId),
                  });
                }}
              >
                <Icon size={17} />
              </button>
            );
          })}
          <div className="rail-spacer" />
          <button
            type="button"
            disabled={isUnavailable('settings')}
            className={`rail-btn${isUnavailable('settings') ? " opacity-50 cursor-not-allowed" : ""}`}
            title={isUnavailable('settings') ? unavailableTitle(t('common.settings')) : t('common.settings')}
            aria-label={t('common.settings')}
            onClick={() => { if (!isUnavailable('settings')) enterSettings(); }}
          >
            <GearSixIcon size={17} />
          </button>
          <button
            type="button"
            className="rail-btn"
            title={t('sidebar.toggleThemeAria')}
            aria-label={t('sidebar.toggleThemeAria')}
            onClick={toggleTheme}
          >
            {resolvedTheme === "dark" ? <SunIcon size={17} /> : <MoonStarsIcon size={17} />}
          </button>
        </aside>
      );
    }

    // Settings mode sidebar
    if (currentView === 'settings') {
      const needle = settingsNavQuery.trim().toLowerCase();
      const filteredGroups = settingsNavGroups
        .map((group) => ({
          ...group,
          items: needle
            ? group.items.filter((item) => {
                const label = String(t(item.labelKey as never)).toLowerCase();
                return label.includes(needle) || item.id.toLowerCase().includes(needle);
              })
            : group.items,
        }))
        .filter((group) => group.items.length > 0);

      return (
        <aside className="app-sidebar" ref={ref} style={style}>
          <button
            className="sidebar-back-link"
            onClick={exitSettings}
          >
            <span className="nav-icon">
              <ArrowLeftIcon size={15} />
            </span>
            <span>{t('common.backToApp')}</span>
          </button>

          <div className="px-2.5 pb-2">
            <div className="flex items-center gap-2 h-8 px-2.5 rounded-lg border border-border/60 bg-[var(--surface)]/60 focus-within:border-border transition-colors">
              <SearchIcon size={13} className="text-muted-foreground shrink-0" />
              <input
                type="text"
                value={settingsNavQuery}
                onChange={(e) => setSettingsNavQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && settingsNavQuery) {
                    e.preventDefault();
                    setSettingsNavQuery('');
                  }
                }}
                placeholder={t('sidebar.searchPlaceholder' as never) || 'Search Settings'}
                aria-label="Search Settings"
                className="w-full bg-transparent text-[12.5px] text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
              />
            </div>
          </div>

          <nav className="sidebar-settings-nav" aria-label="Settings Navigation">
            {filteredGroups.map((group) => (
              <div key={group.id} className="sidebar-settings-group">
                <div className="sidebar-section-header">
                  <span className="sidebar-section-label">{t(group.labelKey as never)}</span>
                </div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const selectedTab = useConversationStore.getState().settingsTab;
                  const isActive =
                    selectedTab === item.id ||
                    (selectedTab === 'channels' && item.id === 'general') ||
                    ((selectedTab === 'provider-picker' || selectedTab === 'provider-edit') &&
                      item.id === 'providers');

                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSettingsTabChange(item.id)}
                      className={`sidebar-settings-link${isActive ? " active" : ""}`}
                    >
                      <span className="nav-icon">
                        <Icon size={15} />
                      </span>
                      <span>{t(item.labelKey as never)}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </aside>
      );
    }

    // Normal mode sidebar
    return (
      <aside
        className="app-sidebar"
        ref={ref}
        style={style}
        data-show-updated={sidebarView.show.updated ? "true" : "false"}
        data-show-pr={sidebarView.show.pr ? "true" : "false"}
        data-show-branch={sidebarView.show.branch ? "true" : "false"}
      >
        <div className="sidebar-top">
          <div className="sidebar-top-tabs">
            {/* Create and search actions share the title-bar row. */}
            <div className="sidebar-top-actions">
              <DropdownMenu
                trigger={
                  <button
                    type="button"
                    className="sidebar-top-create-btn"
                    aria-label={t("sidebar.create.title")}
                    disabled={newChatUnavailable}
                    title={newChatUnavailable ? unavailableTitle(t('nav.newChat')) : t("sidebar.create.title")}
                  >
                    <PlusIcon size={15} />
                  </button>
                }
                items={[
                  {
                    kind: "action",
                    id: "create-chat",
                    label: t("nav.newChat"),
                    iconLeft: <ChatCirclePlusIcon size={14} />,
                    onSelect: () => startNewChat(),
                    disabled: newChatUnavailable,
                    description: newChatUnavailable ? '需先选择一个已授权的工作区会话' : undefined,
                  },
                  {
                    kind: "action",
                    id: "create-project",
                    label: t("project.newProject"),
                    iconLeft: <FolderIcon size={14} />,
                    onSelect: () => handleNewBlankProject(),
                    disabled: isUnavailable('localFileAccess'),
                    description: isUnavailable('localFileAccess') ? '仅桌面端可选择本机目录' : undefined,
                  },
                ]}
              />
            <button
              type="button"
              className="sidebar-top-search-btn"
              aria-label={t("sidebar.search.placeholder")}
              title={t("sidebar.search.placeholder")}
              onClick={() => useSearchPaletteStore.getState().setOpen(true)}
            >
              <SearchIcon size={15} />
            </button>
            </div>
          </div>
        </div>
        <div className="sidebar-primary-group">
          <button
            type="button"
            onClick={() => startNewChat()}
            disabled={newChatUnavailable}
            className={`sidebar-new-chat-btn${newChatUnavailable ? " opacity-50 cursor-not-allowed" : ""}`}
            title={newChatUnavailable ? unavailableTitle(t('nav.newChat')) : t('nav.newChat')}
          >
            <ChatCirclePlusIcon size={16} />
            <span>{t('nav.newChat')}</span>
          </button>
          <button
            type="button"
            className={`sidebar-primary-link sidebar-personal-bot${personalBotActive ? " active" : ""}`}
            disabled={isUnavailable('bots')}
            onClick={() => void handleOpenPersonalBot()}
          >
            <RobotIcon size={16} />
            <span className="flex-1 truncate text-left">{t("sidebar.personalBot")}</span>
            {(personalBotStatus === 'running' || personalBotStatus === 'awaiting' || personalBotStatus === 'unread') && (
              <span
                className="shrink-0"
                aria-label={personalBotStatus}
                style={{
                  display: 'inline-block',
                  width: 7,
                  height: 7,
                  borderRadius: '9999px',
                  backgroundColor:
                    personalBotStatus === 'awaiting'
                      ? 'var(--warning, #f59e0b)'
                      : 'var(--accent)',
                }}
              />
            )}
          </button>
          <nav className="sidebar-primary-nav" aria-label="Primary Navigation">
            {mainNavItems.map((item) => {
              const Icon = item.icon;
              const isActive = currentView === item.view || (item.view === "apps" && currentView === "extensions");
              const unavailable = isUnavailable(item.capability);
              return (
                <button
                  key={item.view}
                  type="button"
                  disabled={unavailable}
                  onClick={() => setCurrentView(item.view)}
                  data-testid={`nav-${item.view}`}
                  className={`sidebar-primary-link${isActive ? " active" : ""}${unavailable ? " opacity-50 cursor-not-allowed" : ""}`}
                  title={unavailable ? unavailableTitle(t(item.labelKey)) : undefined}
                >
                  <span className="nav-icon">
                    <Icon size={16} />
                  </span>
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin">
          {sidebarStructure.map((section) => {
            const isUser = section.kind === 'user';
            // Plan 471 v5: items are already discriminated at the data
            // layer (`{ itemKind: 'project', group } | { itemKind: 'thread', thread }`).
            // No more guessing — render dispatches off the `itemKind` tag.
            const items = (section as { items: Array<{ itemKind: 'project'; group: ProjectGroup } | { itemKind: 'thread'; thread: Thread }> }).items ?? [];
            const extraNoProjectThreads = ((section as { extraNoProjectThreads?: Array<{ thread: Thread }> }).extraNoProjectThreads ?? [])
              .map((entry) => entry.thread);
            const sectionLabelKey = (() => {
              switch (section.id) {
                case '__system__:cron':
                  return 'sidebar.section.cron';
                case '__system__:gateway':
                  return 'sidebar.section.gateway';
                case '__system__:wakeup':
                  return 'sidebar.section.wakeup';
                case '__system__:pinned':
                  return 'sidebar.section.pinned';
                case '__system__:archived':
                  // Plan 549 (Track B): the archived-session section uses
                  // its own i18n key so the renderer doesn't have to
                  // import the section-name string at the store layer.
                  return 'sidebar.section.archived';
                case '__system__:project':
                  if (sidebarView.groupingMode === 'updated') return null;
                  // A user section may already be named "项目" — two headers
                  // with the same name in one sidebar read as a rendering
                  // bug. This section holds everything that is NOT in a user
                  // section, so name it for that role instead.
                  return userSections.length > 0
                    ? 'sidebar.section.ungrouped'
                    : 'sidebar.section.project';
                default:
                  return null;
              }
            })();
            const dateKey = section.name.startsWith('__DATE__:')
              ? section.name.slice('__DATE__:'.length)
              : null;
            const dateBucketLabel = (() => {
              switch (dateKey) {
                case 'today':
                  return t('sidebar.date.today');
                case 'yesterday':
                  return t('sidebar.date.yesterday');
                case 'last7days':
                  return t('sidebar.date.last7days');
                case 'older':
                  return t('sidebar.date.older');
                default:
                  return null;
              }
            })();
            const facetLabel = (() => {
              if (section.name.startsWith('__STATUS__:')) {
                const key = section.name.slice('__STATUS__:'.length);
                return t(`sidebar.filter.status.${key}` as never);
              }
              if (section.name.startsWith('__SOURCE__:')) {
                const key = section.name.slice('__SOURCE__:'.length);
                return t(`sidebar.filter.source.${key}` as never);
              }
              if (section.name.startsWith('__ENV__:')) {
                const key = section.name.slice('__ENV__:'.length);
                return t(`sidebar.filter.env.${key}` as never);
              }
              return null;
            })();
            const sectionName = dateBucketLabel
              ?? facetLabel
              ?? (sectionLabelKey
                ? t(sectionLabelKey as never)
                : section.name);
            // Empty sections are hidden except: user sections always show (so users
            // can right-click to delete or add), and the project section
            // always shows (so the user has a place for new projects). The
            // pinned system section is hidden when empty.
            const isEmpty = items.length === 0 && extraNoProjectThreads.length === 0;
            if (isEmpty) {
              if (!isUser && section.id !== '__system__:project' && section.id !== '__system__:_always-show-empty') {
                return null;
              }
            }
            // Pinned system section: only show if there is at least one entry.
            if (section.id === '__system__:pinned' && items.length === 0) {
              return null;
            }
            if (section.id === '__system__:archived' && !sidebarView.showArchived) {
              return null;
            }
            const sectionItemProps = {
              id: section.id,
              name: sectionName,
              kind: section.kind,
              collapsed: section.collapsed,
              onToggleCollapsed: isUser
                ? () => { void toggleUserSectionCollapsed(section.id); }
                : () => {
                    // Claude parity (2026-10-26): the date buckets each keep
                    // their own reveal counter — reopening a bucket shows its
                    // first batch again.
                    if (dateKey) {
                      setDateVisibleCounts((prev) => {
                        if (!(dateKey in prev)) return prev;
                        const next = { ...prev };
                        delete next[dateKey];
                        return next;
                      });
                    }
                    // Plan 549 (Track B): same contract for the archived
                    // roster — reopening the section shows the newest batch.
                    if (section.id === '__system__:archived') {
                      setArchivedVisibleCount(ARCHIVED_REVEAL_STEP);
                    }
                    toggleSystemSectionCollapsed(section.id);
                  },
              // Every date bucket is an ordinary group and must look like one.
              // Only the byProject fallback section ("项目" / "未分组") dims.
              tone: section.id === '__system__:project' && !dateKey ? 'soft' as const : 'bold' as const,
            };
            // Claude parity (2026-10-22): every section header carries the
            // same three-button group — 新建 / 组内搜索 / 过滤器 — and the
            // buttons that cannot do anything for this section are omitted
            // rather than shown dead.
            //
            // The old "⋯ +" pair is gone: 整理 / 排序方式 moved into the
            // filter popover, where each row shows its current value.
            const isProjectSection = section.id === '__system__:project';
            // Claude parity (2026-10-26): "分组方式" is one global switch, so
            // exactly ONE header carries it — the section that holds the work
            // sessions. Duplicating it on every header (as the previous code
            // did for the first user section) made two headers change the
            // same list.
            const isGroupingHeader = isProjectSection;
            const isDateSection = dateKey !== null;
            const sectionQuery = sectionQueries[section.id] ?? "";
            const searchActive = sectionQueries[section.id] !== undefined;
            const trimmedQuery = sectionQuery.trim().toLowerCase();
            // Sections that can be created in / filtered.
            const sectionHoldsProjects = isProjectSection || isUser || isDateSection;
            const showHeaderActions = isGroupingHeader || isUser;
            const sectionTrailing = showHeaderActions ? (
              <SectionActions
                workspaceMenu={
                  isGroupingHeader
                    ? {
                        projects: workspaceProjectOptions,
                        onSelectProject: (project) => {
                          void (async () => {
                            const thread = await createThread({
                              workingDirectory: project.path,
                              projectName: project.name,
                            });
                            if (thread) {
                              setCurrentView("chat");
                              setActiveThread(thread.id);
                            }
                          })();
                        },
                        onOpenExistingFolder: () => {
                          void handleOpenExistingWorkspaceFolder();
                        },
                        onNewFolder: handleNewBlankProject,
                      }
                    : undefined
                }
                onCreate={
                  isUser
                    ? () => {
                        setCreateProjectTargetSection(section.id);
                        setIsCreateProjectDialogOpen(true);
                      }
                    : undefined
                }
                createLabel={isUser ? t('project.newProject') : undefined}
                onToggleSearch={isUser ? () => toggleSectionSearch(section.id) : undefined}
                searchActive={searchActive}
                filter={isGroupingHeader && sectionHoldsProjects ? {
                  groupBy: isGroupingHeader ? projectGroupBy : undefined,
                  onGroupBy: isGroupingHeader ? (value) => {
                    setDateVisibleCounts({});
                    setCollapsedSystemSections((prev) => {
                      const next = new Set(prev);
                      next.delete('__system__:project');
                      return next;
                    });
                    setProjectGroupBy(value);
                    sidebarView.setGroupingMode(value === 'byDate' ? 'updated' : 'repository');
                  } : undefined,
                  groupingMode: isGroupingHeader ? sidebarView.groupingMode : undefined,
                  onGroupingMode: isGroupingHeader ? (mode) => {
                    sidebarView.setGroupingMode(mode);
                    setProjectGroupBy(mode === 'updated' ? 'byDate' : 'byProject');
                  } : undefined,
                  sortBy: projectSortBy,
                  onSortBy: setProjectSortBy,
                  showEmptyGroups,
                  onShowEmptyGroups: setShowEmptyGroups,
                  show: sidebarView.show,
                  onToggleShow: sidebarView.toggleShow,
                  statusFilter: sidebarView.statusFilter,
                  onToggleStatusFilter: sidebarView.toggleStatusFilter,
                  prFilter: sidebarView.prFilter,
                  onTogglePrFilter: sidebarView.togglePrFilter,
                  environmentFilter: sidebarView.environmentFilter,
                  onToggleEnvironmentFilter: sidebarView.toggleEnvironmentFilter,
                  sourceFilter: sidebarView.sourceFilter,
                  onToggleSourceFilter: sidebarView.toggleSourceFilter,
                  showArchived: sidebarView.showArchived,
                  onToggleArchived: () => sidebarView.setShowArchived(!sidebarView.showArchived),
                  hasActiveFilters,
                  onResetFilters: sidebarView.resetFilters,
                  onMarkAllRead: markAllSeen,
                } : undefined}
              />
            ) : undefined;
            const sectionSearch = searchActive ? (
              <input
                className="sidebar-section-search-input"
                value={sectionQuery}
                autoFocus
                placeholder={t('sidebar.section.searchPlaceholder')}
                aria-label={t('sidebar.section.searchPlaceholder')}
                onChange={(e) => setSectionQuery(section.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    toggleSectionSearch(section.id);
                  }
                }}
              />
            ) : undefined;
            return (
              <SidebarSectionItem
                key={section.id}
                {...sectionItemProps}
                trailing={sectionTrailing}
                search={sectionSearch}
              >
                {(() => {
                  // Plan: project-level drag-and-drop. Each section owns
                  // its own <DndContext> so dragging a project never spans
                  // sections. The user-section path persists via
                  // `reorderProjectsInSection`; the system project section
                  // uses an in-memory override (the conversation store does
                  // not have a persisted manual-order slot yet).
                  const orderedEntries = (() => {
                    if (!isProjectSection) return items;
                    const dirs = projectOrderOverrides[section.id]
                      ?? items.filter((e) => e.itemKind === 'project').map((e) => e.group.workingDirectory);
                    const byDir = new Map(
                      items.filter((e) => e.itemKind === 'project').map((e) => [e.group.workingDirectory, e]),
                    );
                    const projectEntries: typeof items = [];
                    for (const d of dirs) {
                      const e = byDir.get(d);
                      if (e) {
                        projectEntries.push(e);
                        byDir.delete(d);
                      }
                    }
                    const threadEntries = items.filter((e) => e.itemKind !== 'project');
                    return [...projectEntries, ...threadEntries];
                  })();
                  const projectDirs = items
                    .filter((e) => e.itemKind === 'project')
                    .map((e) => e.group.workingDirectory);
                  return (
                    <DndContext
                      modifiers={[restrictVerticalDragWithinContainer]}
                      sensors={projectSensors}
                      onDragStart={handleProjectDragStart}
                      onDragEnd={(event) =>
                        handleProjectDragEnd(
                          event,
                          section.id,
                          projectDirs,
                          isUser,
                          isUser ? section.id : undefined,
                        )
                      }
                      onDragCancel={handleProjectDragCancel}
                    >
                      <SortableContext items={projectDirs}>
                        {orderedEntries.map((entry) => {
                          if (entry.itemKind === 'project') {
                            const project = entry.group;
                            const projectThreads = sidebarThreads.active.project_ungrouped.filter(
                              (thread) => thread.workingDirectory === project.workingDirectory
                                && thread.agentType !== 'sub-agent'
                                && !thread.parentId,
                            );
                            // P2: group-scoped search. A project survives the
                            // filter when its name matches OR one of its
                            // sessions does; only the matching sessions are
                            // shown inside it.
                            const nameMatches =
                              !trimmedQuery ||
                              project.projectName.toLowerCase().includes(trimmedQuery);
                            const visibleThreads = trimmedQuery
                              ? projectThreads.filter((t) =>
                                  t.title.toLowerCase().includes(trimmedQuery),
                                )
                              : projectThreads;
                            if (!nameMatches && visibleThreads.length === 0) {
                              return null;
                            }
                            return (
                              <SortableProjectGroupItem
                                key={project.workingDirectory}
                                project={project}
                                threads={visibleThreads}
                                activeThreadId={activeThreadId}
                                sortBy={projectSortBy}
                              />
                            );
                          }
                          if (
                            trimmedQuery &&
                            !entry.thread.title.toLowerCase().includes(trimmedQuery)
                          ) {
                            return null;
                          }
                          return (
                            <ThreadListItem
                              key={entry.thread.id}
                              thread={entry.thread}
                              isActive={entry.thread.id === activeThreadId}
                            />
                          );
                        })}
                        {/* Floating clone of the project being dragged so the
                            user sees a ghost line above the list while they
                            decide where to drop. dropAnimation={null} keeps the
                            snap-to-slot instant. */}
                        <DragOverlay dropAnimation={null}>
                          {activeProjectDragId ? (() => {
                            const dragged = items.find(
                              (e) => e.itemKind === 'project' && e.group.workingDirectory === activeProjectDragId,
                            );
                            if (!dragged || dragged.itemKind !== 'project') return null;
                            const project = dragged.group;
                            const projectThreads = sidebarThreads.active.project_ungrouped.filter(
                              (thread) => thread.workingDirectory === project.workingDirectory
                                && thread.agentType !== 'sub-agent'
                                && !thread.parentId,
                            );
                            return (
                              <div style={{ opacity: 0.95 }}>
                                <ProjectGroupItem
                                  project={project}
                                  threads={projectThreads}
                                  activeThreadId={activeThreadId}
                                  sortBy={projectSortBy}
                                />
                              </div>
                            );
                          })() : null}
                        </DragOverlay>
                      </SortableContext>
                    </DndContext>
                  );
                })()}
                {extraNoProjectThreads.map((thread) => (
                  <ThreadListItem
                    key={thread.id}
                    thread={thread}
                    isActive={thread.id === activeThreadId}
                  />
                ))}
                {(() => {
                  // "View all N more" link — for cron (routes to the
                  // Automation page for full history), for a date bucket
                  // (reveals 20 more inline, mirroring ProjectGroupItem's
                  // THREAD_COLLAPSE_THRESHOLD reveal), and for the archived
                  // roster (reveals 10 more inline).
                  const cronHidden = (section as { hiddenCount?: number }).hiddenCount;
                  if (cronHidden) {
                    return (
                      <button
                        type="button"
                        className="sidebar-section-view-all"
                        onClick={() => setCurrentView('automation')}
                      >
                        <CaretRightIcon size={10} />
                        <span>{t('common.showAll', { count: cronHidden })}</span>
                      </button>
                    );
                  }
                  const flatHidden = (section as { flatListHiddenCount?: number }).flatListHiddenCount;
                  if (flatHidden) {
                    const reveal = Math.min(FLAT_LIST_THRESHOLD, flatHidden);
                    // Every date bucket keeps its own counter — revealing
                    // 今天 must not also reveal 昨天's hidden rows.
                    const dateBucket = (section as { dateBucket?: string }).dateBucket;
                    return (
                      <button
                        type="button"
                        className="sidebar-section-view-all"
                        onClick={() => {
                          if (!dateBucket) return;
                          setDateVisibleCounts((prev) => ({
                            ...prev,
                            [dateBucket]: (prev[dateBucket] ?? FLAT_LIST_THRESHOLD) + FLAT_LIST_THRESHOLD,
                          }));
                        }}
                      >
                        <CaretRightIcon size={10} />
                        <span>{t('common.showAll', { count: reveal })}</span>
                      </button>
                    );
                  }
                  // Plan 549 (Track B): the archived roster reveals inline
                  // (unlike cron, which hands off to the automation page) —
                  // the archived rows ARE the archive UI.
                  const archivedHidden = (section as { archivedHiddenCount?: number }).archivedHiddenCount;
                  if (archivedHidden) {
                    const reveal = Math.min(ARCHIVED_REVEAL_STEP, archivedHidden);
                    return (
                      <button
                        type="button"
                        className="sidebar-section-view-all"
                        onClick={() => setArchivedVisibleCount((c) => c + ARCHIVED_REVEAL_STEP)}
                      >
                        <CaretRightIcon size={10} />
                        <span>{t('common.showAll', { count: reveal })}</span>
                      </button>
                    );
                  }
                  // Plan 582 (G6): bulk actions for the archive. The section
                  // previously offered per-row unarchive only, so clearing a
                  // 60-session archive meant 60 round trips through the row
                  // menu. Both actions are the REVERSIBLE direction —
                  // "clear the archive" restores everything rather than
                  // deleting, because a label that reads as destructive
                  // should not be attached to a destructive default.
                  if (section.id === '__system__:archived' && sidebarThreads.archived.length > 0) {
                    return (
                      <div className="flex items-center gap-1 px-1 pt-0.5">
                        <button
                          type="button"
                          data-testid="archive-restore-all"
                          className="sidebar-section-view-all"
                          onClick={() => {
                            void restoreAllArchivedSessions().then((n) => {
                              toast.success(t('thread.archiveRestoredToast', { count: n }));
                            });
                          }}
                        >
                          {t('thread.archiveRestoreAll')}
                        </button>
                        <span className="text-xs" style={{ color: 'var(--muted)' }}>
                          {t('thread.archiveCount', { count: sidebarThreads.archived.length })}
                        </span>
                      </div>
                    );
                  }
                  return null;
                })()}
              </SidebarSectionItem>
            );
          })}
        </div>

        <div className="sidebar-bottom">
          <div className="sidebar-bottom-row">
            <button
              type="button"
              disabled={isUnavailable('settings')}
              className={`sidebar-settings${isUnavailable('settings') ? " opacity-50 cursor-not-allowed" : ""}`}
              title={isUnavailable('settings') ? unavailableTitle(t('common.settings')) : undefined}
              onClick={() => { if (!isUnavailable('settings')) enterSettings(); }}
            >
              <span className="nav-icon">
                <GearSixIcon size={16} />
              </span>
              <span>{t('common.settings')}</span>
            </button>

            <button
              type="button"
              className="theme-toggle"
              onClick={toggleTheme}
              aria-label={t('sidebar.toggleThemeAria')}
            >
              {resolvedTheme === "dark" ? (
                <SunIcon size={16} />
              ) : (
                <MoonStarsIcon size={16} />
              )}
            </button>
          </div>
        </div>

        <CreateProjectDialog
          isOpen={isCreateProjectDialogOpen || menuCreateProject}
          onCancel={() => {
            setIsCreateProjectDialogOpen(false);
            setMenuCreateProject(false);
          }}
          onConfirm={handleCreateProjectConfirm}
        />

      </aside>
    );
  }),
  areSidebarPropsEqual,
);

/**
 * The sidebar's public entry point.
 *
 * The shell hands down a fresh `onExpand` closure on every render. The tree
 * below only needs to be able to expand the sidebar, so the volatile closure
 * is kept in a ref and a STABLE callback is handed down instead — the memo
 * boundary can then compare `onExpand` by identity instead of guessing that
 * two different closures behave the same.
 */
export const AppSidebar = forwardRef<HTMLDivElement, AppSidebarProps>(function AppSidebar(
  { onExpand, ...rest },
  ref,
) {
  const onExpandRef = useRef(onExpand);
  onExpandRef.current = onExpand;
  const stableOnExpand = useCallback(() => {
    onExpandRef.current?.();
  }, []);
  return <AppSidebarInner {...rest} onExpand={stableOnExpand} ref={ref} />;
});
