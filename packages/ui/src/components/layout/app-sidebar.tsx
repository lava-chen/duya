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
  RepeatIcon,
  ChromeIcon,
  ShieldCheckIcon,
  ChartBarIcon as BarChartIcon,
  CpuIcon as CubeIcon,
  SquaresFourIcon,
  RobotIcon,
  QuestionIcon,
  PlugIcon,
  EyeIcon,
  EyeSlashIcon,
  FileIcon,
  FolderOpenIcon,
  BrainIcon,
  WebhookIcon,
  MicrophoneIcon,
  CaretRightIcon,
  CaretDownIcon,
  ChatCirclePlusIcon,
  NotePencilIcon,
  CircleNotchIcon,
  TrashIcon,
  SearchIcon,
} from "@/components/icons";
import { useConversationStore, type Thread, type ProjectGroup, type ViewType, type SettingsTab } from "@/stores/conversation-store";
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
  type ThreadDateBucket,
} from "./sidebar/section-system";
import { useSidebarSectionsStore } from "@/stores/sidebar-sections-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useShallow } from "zustand/react/shallow";
import { AppSidebarProps, areSidebarPropsEqual } from "./sidebar/sidebar-props";
import { restrictVerticalDragWithinContainer } from "@/lib/sidebarDrag";
import { useBotActivityStore } from "@/stores/bot-activity-store";
import { useTranslation } from "@/hooks/useTranslation";
import { Button } from "@/components/ui/Button";
import { InputDialog } from "@/components/ui/InputDialog";
import { DropdownMenu, type MenuAction } from "@/components/ui/DropdownMenu";
import { useSettings } from "@/hooks/useSettings";
import { useOptionalPanel } from "@/hooks/usePanel";
import { useMiniAppPlacements } from "@/components/plugin-apps/useMiniAppPlacements";
import { getPluginUiSurfaceIcon } from "@/components/plugin-apps/plugin-ui-surface-icons";
import { capturePluginAppBinding, openPluginApp } from "@/components/plugin-apps/open-plugin-app";
import { CreateProjectDialog } from "@/components/ui/CreateProjectDialog";
import { useBotContacts } from "./sidebar/use-bot-contacts";
import { BotContactListItem } from "./sidebar/BotContactListItem";
import { RoomContactListItem } from "./sidebar/RoomContactListItem";
import { RailBotAvatar } from "./sidebar/RailBotAvatar";
import {
  resolveBotOpenThreadId,
  deriveBotPlaceholderThreadId,
  deriveRoomThreadId,
  matchesBotThread,
  type BotContact,
  type BotSectionDef,
  type BotSectionPartition,
} from "./sidebar/bot-contacts";
import { EditBotDialog } from "./EditBotDialog";
import { createConfigAgent, deleteConfigAgent } from "@/lib/agent-profile-ipc";
import type { UiServices } from "@/services/ui-services";

type ThemeMode = "light" | "dark";

/** Sidebar top-level partition (工作 / Bots). */
type SidebarTab = "work" | "bots";

// Type-safe label keys
type NavLabelKey = 'nav.automation' | 'nav.workflow' | 'nav.apps' | 'nav.extensions' | 'nav.projects';

const mainNavItems: { view: ViewType; labelKey: NavLabelKey; icon: React.ComponentType<{ size?: number; className?: string }> }[] = [
  { view: 'apps', labelKey: 'nav.apps', icon: SquaresFourIcon },
  { view: 'automation', labelKey: 'nav.automation', icon: ClockCounterClockwiseIcon },
  { view: 'workflow', labelKey: 'nav.workflow', icon: RepeatIcon },
  { view: 'projects', labelKey: 'nav.projects', icon: FolderIcon },
];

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
 * whole sidebar (project groups, bot rows, session rows) re-renders on
 * every character the user types.
 *
 * The props the shell rebuilds on every render (`style`, `capabilities`)
 * are compared by value — see `areSidebarPropsEqual`.
 */
const AppSidebarInner = memo(
  forwardRef<HTMLDivElement, AppSidebarProps>(function AppSidebarInner({ isSettingsPage = false, collapsed = false, onExpand, style, capabilities }, ref) {
    const { t, locale } = useTranslation();
    const { settings, loading, error, save } = useSettings();
    const [isLoading, setIsLoading] = useState(true);
    // Plan 471 v7: replaced the old `isNameProjectDialogOpen` + name-only
    // dialog with `CreateProjectDialog` (project name + optional folder).
    const [isCreateProjectDialogOpen, setIsCreateProjectDialogOpen] = useState(false);
    const [editBotContact, setEditBotContact] = useState<BotContact | null>(null);
    // Sidebar top tab switcher (work / bots) — defaults to bots.
    const [sidebarTab, setSidebarTab] = useState<SidebarTab>(capabilities?.bots === false ? "work" : "bots");
    const isUnavailable = (capability: keyof UiServices["capabilities"]) => capabilities?.[capability] === false;
    const unavailableTitle = (title: string) => `${title} · 仅桌面端可用`;
    const capabilityForView: Record<Extract<ViewType, 'apps' | 'automation' | 'workflow' | 'projects'>, keyof UiServices['capabilities']> = {
      apps: 'extensions', automation: 'automation', workflow: 'workflows', projects: 'localFileAccess',
    };
    const {
      pinned: pinnedBots,
      sections: botSectionGroups,
      unassigned: unassignedBots,
      hidden: hiddenBots,
      allContacts: botContacts,
      roomContacts,
      reload: reloadBots,
      togglePin,
      movePinned,
      hide,
      unhide,
      botSections,
      createSection,
      renameSection,
      moveBotToSection,
      reorderSectionBots,
    } = useBotContacts();
    // Blue notification bubble on the Bots tab: aggregate of bots whose
    // session activity is newer than the user's last open (finished-but-
    // unseen), plus errored runs. Reuses the row-level badge signal.
    const lastSeenAt = useBotActivityStore((s) => s.lastSeenAt);
    const erroredAt = useBotActivityStore((s) => s.erroredAt);
    const unseenFinishedCount = useMemo(
      () =>
        botContacts.filter((contact) => {
          if (erroredAt[contact.agentId]) return true;
          const seen = lastSeenAt[contact.agentId] ?? 0;
          return contact.status === "idle" && contact.lastActivity > seen;
        }).length,
      [botContacts, lastSeenAt, erroredAt],
    );
    // Sidebar bot groups: renderer-only collapse state (mirrors
    // `collapsedSystemSections`; not persisted).
    const [collapsedBotGroups, setCollapsedBotGroups] = useState<Set<string>>(
      () => new Set(),
    );
    const toggleBotGroupCollapsed = useCallback((sectionId: string) => {
      setCollapsedBotGroups((prev) => {
        const next = new Set(prev);
        if (next.has(sectionId)) next.delete(sectionId);
        else next.add(sectionId);
        return next;
      });
    }, []);
    // Drag-to-reorder within a pinned/section rail.
    const [draggedBotId, setDraggedBotId] = useState<string | null>(null);
    const makeBotDragHandlers = useCallback(
      (
        listIds: readonly string[],
        onReorder: (movedId: string, targetId: string, position: "before" | "after") => void,
      ) => {
        const onDragStart =
          (agentId: string) => (e: React.DragEvent) => {
            setDraggedBotId(agentId);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", agentId);
          };
        const onDragOver =
          (agentId: string) => (e: React.DragEvent) => {
            if (draggedBotId && draggedBotId !== agentId && listIds.includes(draggedBotId)) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
            }
          };
        const onDrop =
          (targetId: string) => (e: React.DragEvent) => {
            e.preventDefault();
            if (!draggedBotId || draggedBotId === targetId) return;
            const fromIndex = listIds.indexOf(draggedBotId);
            const toIndex = listIds.indexOf(targetId);
            if (fromIndex < 0 || toIndex < 0) return;
            onReorder(draggedBotId, targetId, fromIndex < toIndex ? "after" : "before");
            setDraggedBotId(null);
          };
        return { onDragStart, onDragOver, onDrop, onDragEnd: () => setDraggedBotId(null) };
      },
      [draggedBotId],
    );
    // Section dialog state: create (optionally move a bot in) or rename.
    const [botGroupDialog, setBotGroupDialog] = useState<
      | { mode: "new"; agentId?: string }
      | { mode: "rename"; sectionId: string; name: string }
      | null
    >(null);
    // Unified create entry (grok-style): the single top "+" opens a chooser
    // for a new bot vs. a new group chat on the Bots tab, and becomes a direct
    // "new chat" trigger on the Work tab so the same button handles both
    // views and there is only one place to create things from the sidebar top.
    const [isCreateMenuOpen, setIsCreateMenuOpen] = useState(false);
    const createMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (!isCreateMenuOpen) return;
      const handleClickOutside = (e: MouseEvent) => {
        if (createMenuRef.current && !createMenuRef.current.contains(e.target as Node)) {
          setIsCreateMenuOpen(false);
        }
      };
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }, [isCreateMenuOpen]);
    // Room settings panel dispatches `duya:rooms-changed` after create /
    // update / delete; reload the contact list (rooms load through the same
    // roster, so a new/renamed/deleted room appears in the sidebar).
    useEffect(() => {
      const handler = () => void reloadBots();
      window.addEventListener("duya:rooms-changed", handler);
      return () => window.removeEventListener("duya:rooms-changed", handler);
    }, [reloadBots]);
    // Plan 478: shared-room edit opens the settings panel (rooms live in the
    // Bots section as their own "群聊" group).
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

    const handleOpenExistingFolder = async () => {
      // Plan 471 v7: the "open existing folder" entry point now also
      // goes through the unified create-project dialog, so the user can
      // pre-name the project before/after picking the folder. Direct
      // folder-only flow is gone (was redundant once the dialog
      // accepts a folder).
      setIsCreateProjectDialogOpen(true);
    };

    const handleNewBlankProject = () => {
      // Plan 471 v7: the "项目" + button opens the unified create-project
      // dialog. Name + optional folder, both editable inside one window.
      setIsCreateProjectDialogOpen(true);
    };

    const handleNewNoProjectThread = useCallback(async () => {
      const thread = await createThread({ noProject: true });
      if (thread) {
        setCurrentView('chat');
        setActiveThread(thread.id);
      }
    }, [createThread, setCurrentView, setActiveThread]);

    // Plan 483 P1.2: opening a bot contact activates the bot's bound
    // persistent session (falling back to the `bot:<agentId>` placeholder
    // while no binding exists yet). The chat surface resolves its mode by
    // the thread id prefix.
    const handleOpenBot = useCallback(
      (contact: BotContact) => {
        const threadId = resolveBotOpenThreadId(contact, threads);
        if (!threadId) return;
        setActiveThread(threadId);
        setCurrentView("chat");
      },
      [threads, setActiveThread, setCurrentView],
    );

    // Plan 491 P2.5: open a bot by agent id without needing the current
    // BotContact snapshot. Used by the post-create fast-path so we do
    // not have to wait for `botContacts` to be re-fetched into the
    // parent's render closure before navigating. Reads `threads` and
    // the contacts store via `getState()` to bypass stale closures.
    const handleOpenBotById = useCallback(
      (agentId: string) => {
        const liveThreads = useConversationStore.getState().threads;
        const bound = liveThreads.find((t) => matchesBotThread(agentId, t.id));
        const threadId = bound?.id ?? deriveBotPlaceholderThreadId(agentId);
        setActiveThread(threadId);
        setCurrentView("chat");
      },
      [setActiveThread, setCurrentView],
    );

    // Grok parity quick-create: the sidebar "+" mints a bot directly (no
    // dialog), opens its chat shell, and kickstarts a hidden first-turn so
    // the bot greets the user. The id is minted by the MAIN process — the
    // actual id comes back from createConfigAgent, so navigation never
    // guesses it.
    const handleQuickCreateBot = useCallback(async () => {
      try {
        const { id: agentId } = await createConfigAgent("", {
          name: t("bot.create.defaultName"),
          description: "",
          avatarColor: "blue",
        });
        handleOpenBotById(agentId);
        // Refresh the contact list (NOT a gate for navigation — the chat
        // shell resolves the bot by id; the contact row arrives with the
        // reload and lets the header show name/avatar).
        void reloadBots();
        // Hidden first-turn wake: the bot opens the conversation with a
        // greeting. Best-effort — a slow/absent agent server must not
        // block navigation.
        void window.electronAPI?.botTurn
          ?.kickstart({ agentId })
          .catch(() => undefined);
      } catch (err) {
        console.error("[AppSidebar] Failed to quick-create bot:", err);
      }
    }, [handleOpenBotById, reloadBots, t]);

    // Plan 478: open a shared room's transcript view (`room:<roomId>`).
    const handleOpenRoom = useCallback(
      (roomId: string) => {
        setActiveThread(deriveRoomThreadId(roomId));
        setCurrentView("chat");
      },
      [setActiveThread, setCurrentView],
    );

    // Quick-create room parity: the create menu mints an empty room directly
    // (no dialog), opens its transcript view, and lets the room settings
    // panel add members later. The id comes back from `groups.create`, so
    // navigation never guesses it.
    const handleQuickCreateRoom = useCallback(async () => {
      try {
        const created = await window.electronAPI?.groups?.create({
          name: t("room.create.defaultName"),
          memberIds: [],
        });
        const roomId = created?.id;
        if (!roomId) return;
        handleOpenRoom(roomId);
        // Refresh the contact list (rooms load through the same roster).
        void reloadBots();
      } catch (err) {
        console.error("[AppSidebar] Failed to quick-create room:", err);
      }
    }, [handleOpenRoom, reloadBots, t]);

    // Plan 483 P2: open the edit dialog for a bot. The dialog writes the
    // runtime identity (profile.json); on save we reload the contacts.
    const handleEditBot = useCallback((contact: BotContact) => {
      setEditBotContact(contact);
    }, []);

    // Plan 483 P2: delete a bot from config (bound sessions and profile
    // history are left intact so a same-id re-create reconnects them).
    const handleDeleteBot = useCallback(
      async (contact: BotContact) => {
        if (!window.confirm(t("bot.actions.deleteConfirm", { name: contact.name }))) {
          return;
        }
        try {
          await deleteConfigAgent(contact.agentId);
          await reloadBots();
        } catch (err) {
          console.error("[AppSidebar] Failed to delete bot:", err);
        }
      },
      [reloadBots, t],
    );

    // Shared BotContactListItem row with the section ("Move to") surface
    // wired. `dragHandlers` is optional — hidden/read-only rows pass none.
    const renderBotRow = (
      contact: BotContact,
      opts: {
        currentSectionId?: string | null;
        dragHandlers?: ReturnType<typeof makeBotDragHandlers>;
        restoreView?: boolean;
      } = {},
    ) => (
      <BotContactListItem
        key={contact.agentId}
        contact={contact}
        isActive={resolveBotOpenThreadId(contact, threads) === activeThreadId}
        onOpen={handleOpenBot}
        onTogglePin={(id, pinned) => togglePin(id, pinned)}
        onEdit={handleEditBot}
        onDelete={handleDeleteBot}
        onHide={(c) => hide(c.agentId)}
        onUnhide={(c) => unhide(c.agentId)}
        sections={botSections}
        currentSectionId={opts.currentSectionId ?? null}
        onMoveToSection={(agentId, sectionId) => moveBotToSection(agentId, sectionId)}
        onCreateSection={(agentId) => setBotGroupDialog({ mode: "new", agentId })}
        restoreView={opts.restoreView}
        draggable={Boolean(opts.dragHandlers)}
        onDragStart={opts.dragHandlers?.onDragStart(contact.agentId)}
        onDragOver={opts.dragHandlers?.onDragOver(contact.agentId)}
        onDrop={opts.dragHandlers?.onDrop(contact.agentId)}
        onDragEnd={opts.dragHandlers?.onDragEnd}
      />
    );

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

      // Bucket threads by kind. Sub-agents are dropped in `bucketThreadsByKind`.
      const buckets = bucketThreadsByKind(threads);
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

      // P2 (Claude parity): "显示空分组" — a registered project that has no
      // session yet still shows up. A project group is otherwise derived
      // purely from its threads, so an empty project would be invisible.
      //
      // This has to run BEFORE the user-section / unassigned split below:
      // both of them read `allProjectGroups`, so filling the map afterwards
      // would leave the empty projects with no section to land in.
      if (showEmptyGroups) {
        for (const entity of registeredProjects) {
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
      const isDateGrouped = projectGroupBy === 'byDate';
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
      // Claude renders four buckets in a fixed order and skips the empty
      // ones — one header per calendar day turned the sidebar into a wall of
      // near-identical rows.
      const dateKeys = DATE_BUCKET_ORDER.filter((key) => dateBuckets.has(key));
      // Keep one header even in an empty workspace: it carries the
      // "分组方式" switch, and without it the user could not switch back to
      // 文件夹.
      if (isDateGrouped && dateKeys.length === 0) dateKeys.push('today');
      const dateSections = dateKeys.map((key, index) => {
        const dateThreads = dateBuckets.get(key) ?? [];
        const visible = dateVisibleCounts[key] ?? FLAT_LIST_THRESHOLD;
        const id = index === 0 ? '__system__:project' : `__system__:date:${key}`;
        return {
          id,
          kind: 'project' as SectionKind,
          name: `__DATE__:${key}`,
          // Carried into the render so "查看全部" can grow THIS bucket
          // instead of the shared flat-list counter.
          dateBucket: key,
          collapsed: collapsedSystemSections.has(id),
          items: threadItems(dateThreads.slice(0, visible)),
          flatListHiddenCount: Math.max(0, dateThreads.length - visible),
        };
      });
      return [
        ...(projectGroupBy === 'byProject' ? userSectionDescriptors.map((us) => ({
          ...us,
          items: projectItems(us.items as ProjectGroup[]),
        })) : []),
        ...(isDateGrouped ? dateSections : [{
          id: '__system__:project',
          kind: 'project' as SectionKind,
          name: '__PROJECT_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:project'),
          items: projectSectionItems,
          extraNoProjectThreads: projectSectionExtra,
        }]),
        {
          id: '__system__:cron',
          kind: 'cron' as SectionKind,
          name: '__CRON_SECTION__',
          collapsed: collapsedSystemSections.has('__system__:cron'),
          items: threadItems(cronThreads.slice(0, CRON_SIDEBAR_VISIBLE)),
          hiddenCount: Math.max(0, cronThreads.length - CRON_SIDEBAR_VISIBLE),
        },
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
          items: threadItems(sortThreads(archivedThreads).slice(0, archivedVisibleCount)),
          archivedHiddenCount: Math.max(0, archivedThreads.length - archivedVisibleCount),
        },
      ];
    }, [threads, archivedThreads, projectSortBy, projectGroupBy, collapsedProjects, noProjectWorkspace, userSections, sectionProjects, collapsedSystemSections, dateVisibleCounts, archivedVisibleCount, showEmptyGroups, registeredProjects]);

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

    // Collapsed sidebar: icon-only rail (toggled from the title bar). The
    // rail mirrors the sidebar's own structure: the top bar's create "+"
    // and search buttons first, then the CURRENT tab's content — work tab
    // shows the primary nav, bots tab shows every bot's avatar (tap to open
    // its chat; badges for errors/running, like the roster rows). Icons act
    // in place — expansion stays with the brand-chip toggle. plan 571
    // replaces this rail with the tab shell's dedicated narrow rail.
    if (collapsed) {
      const isBotsTab = sidebarTab === "bots";
      const railNavClick = (view: ViewType) => {
        setSidebarTab("work");
        setCurrentView(view);
      };
      // Same roster order as the Bots tab: pinned → sectioned → unassigned.
      const railBots = [
        ...pinnedBots,
        ...botSectionGroups.flatMap((group) => group.contacts),
        ...unassignedBots,
      ];
      return (
        <aside className="app-sidebar app-sidebar-rail" ref={ref} style={style}>
          <DropdownMenu
            trigger={
              <button
                type="button"
                className="rail-btn"
                aria-label={t("sidebar.create.title")}
                disabled={isBotsTab ? isUnavailable('bots') : newChatUnavailable}
                title={newChatUnavailable ? unavailableTitle(t('nav.newChat')) : t("sidebar.create.title")}
              >
                <PlusIcon size={17} />
              </button>
            }
            items={isBotsTab
              ? [
                  {
                    kind: "action" as const,
                    id: "create-bot",
                    label: t("bot.create.title"),
                    iconLeft: <PlusIcon size={14} />,
                    onSelect: () => void handleQuickCreateBot(),
                  },
                  {
                    kind: "action" as const,
                    id: "create-room",
                    label: t("room.create.title"),
                    iconLeft: <PlusIcon size={14} />,
                    onSelect: () => void handleQuickCreateRoom(),
                  },
                ]
              : [
                  {
                    kind: "action" as const,
                    id: "create-chat",
                    label: t("nav.newChat"),
                    iconLeft: <ChatCirclePlusIcon size={14} />,
                    onSelect: () => startNewChat(),
                    disabled: newChatUnavailable,
                    description: newChatUnavailable ? '需先选择一个已授权的工作区会话' : undefined,
                  },
                  {
                    kind: "action" as const,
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
          {isBotsTab ? (
            <div className="rail-bot-list">
              {railBots.map((contact) => {
                const threadId = resolveBotOpenThreadId(contact, threads);
                return (
                  <RailBotAvatar
                    key={contact.agentId}
                    contact={contact}
                    onOpen={() => {
                      if (!threadId) return;
                      setActiveThread(threadId);
                      setCurrentView("chat");
                    }}
                  />
                );
              })}
            </div>
          ) : (
            mainNavItems.map((item) => {
              const Icon = item.icon;
              const unavailable = isUnavailable(capabilityForView[item.view as keyof typeof capabilityForView]);
              return (
                <button
                  key={item.view}
                  type="button"
                  disabled={unavailable}
                  className={`rail-btn${currentView === item.view ? " active" : ""}${unavailable ? " opacity-50 cursor-not-allowed" : ""}`}
                  title={unavailable ? unavailableTitle(t(item.labelKey)) : t(item.labelKey)}
                  aria-label={t(item.labelKey)}
                  onClick={() => { if (!unavailable) railNavClick(item.view); }}
                >
                  <Icon size={17} />
                </button>
              );
            })
          )}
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
                  setSidebarTab("work");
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
            disabled={isUnavailable('extensions')}
            className={`rail-btn${currentView === 'extensions' ? " active" : ""}${isUnavailable('extensions') ? " opacity-50 cursor-not-allowed" : ""}`}
            title={isUnavailable('extensions') ? unavailableTitle(t('nav.extensions')) : t('nav.extensions')}
            aria-label={t('nav.extensions')}
            onClick={() => { if (!isUnavailable('extensions')) setCurrentView('extensions'); }}
          >
            <PlugIcon size={17} />
          </button>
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
      return (
        <aside className="app-sidebar" ref={ref} style={style}>
          <button
            className="sidebar-back-link"
            onClick={exitSettings}
          >
            <span className="nav-icon">
              <ArrowLeftIcon size={16} />
            </span>
            <span>{t('common.backToApp')}</span>
          </button>

          <div className="sidebar-divider" />

          <nav className="sidebar-settings-nav" aria-label="Settings Navigation">
            {settingsNavGroups.map((group) => (
              <div key={group.id} className="sidebar-settings-group">
                <div className="sidebar-section-header">
                  <span className="sidebar-section-label">{t(group.labelKey as never)}</span>
                </div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const selectedTab = useConversationStore.getState().settingsTab;
                  const isActive = selectedTab === item.id || (selectedTab === 'channels' && item.id === 'general');

                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSettingsTabChange(item.id)}
                      className={`sidebar-settings-link${isActive ? " active" : ""}`}
                    >
                      <span className="nav-icon">
                        <Icon size={16} />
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
      <aside className="app-sidebar" ref={ref} style={style}>
        {/* Sidebar top: segmented work/bots switcher + a single create "+"
            + search icon button on the same row (search opens the Cmd/K
            palette; the "+" behaves per tab: new chat on Work, chooser on
            Bots). The primary nav (channels / automation /
            extensions) only renders on the Work tab — the Bots view is a flat
            contact list. */}
        <div className="sidebar-top">
          <div className="sidebar-top-tabs">
            <div className="sidebar-tab-group" role="tablist" aria-label={t("sidebar.tab.bots")}>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "work"}
                data-testid="sidebar-tab-work"
                className={`sidebar-tab${sidebarTab === "work" ? " active" : ""}`}
                onClick={() => setSidebarTab("work")}
              >
                {t("sidebar.tab.work")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "bots"}
                disabled={isUnavailable('bots')}
                className={`sidebar-tab${sidebarTab === "bots" ? " active" : ""}${isUnavailable('bots') ? " opacity-50 cursor-not-allowed" : ""}`}
                title={isUnavailable('bots') ? unavailableTitle(t("sidebar.tab.bots")) : undefined}
                onClick={() => { if (!isUnavailable('bots')) setSidebarTab("bots"); }}
              >
                {t("sidebar.tab.bots")}
                {unseenFinishedCount > 0 && (
                  <span className="sidebar-tab-badge">
                    {unseenFinishedCount > 99 ? "99+" : unseenFinishedCount}
                  </span>
                )}
              </button>
            </div>
            {/* Keep create and search at the end of the row beside the tab group. */}
            <div className="sidebar-top-actions">
            {sidebarTab === "bots" ? (
              <DropdownMenu
                trigger={
                  <button
                    type="button"
                    className="sidebar-top-create-btn"
                    aria-label={t("sidebar.create.title")}
                    disabled={isUnavailable('bots')}
                    title={isUnavailable('bots') ? unavailableTitle(t("sidebar.create.title")) : t("sidebar.create.title")}
                  >
                    <PlusIcon size={15} />
                  </button>
                }
                items={[
                  {
                    kind: "action",
                    id: "create-bot",
                    label: t("bot.create.title"),
                    iconLeft: <PlusIcon size={14} />,
                    onSelect: () => void handleQuickCreateBot(),
                  },
                  {
                    kind: "action",
                    id: "create-room",
                    label: t("room.create.title"),
                    iconLeft: <PlusIcon size={14} />,
                    onSelect: () => void handleQuickCreateRoom(),
                  },
                ]}
              />
            ) : (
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
            )}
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
        {sidebarTab === "work" && (
          /* The "新对话" action and the primary nav are one visual list.
             They share a single flex child (gap 0 internally) so the
             sidebar's column gap applies only *above* the group; inside,
             the buttons keep the same row pitch as the nav items, whose
             padding (not a gap) provides the spacing. Without the wrapper
             the column gap made 新对话 sit one gap further from 画布 than
             the nav rows sit from each other. */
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
            <nav className="sidebar-primary-nav" aria-label="Primary Navigation">
          {mainNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = currentView === item.view;

            const handleNavClick = () => {
              setCurrentView(item.view);
            };

            return (
                <button
                key={item.view}
                type="button"
                  disabled={isUnavailable(capabilityForView[item.view as keyof typeof capabilityForView])}
                  onClick={() => { if (!isUnavailable(capabilityForView[item.view as keyof typeof capabilityForView])) handleNavClick(); }}
                data-testid={`nav-${item.view}`}
                  className={`sidebar-primary-link${isActive ? " active" : ""}${isUnavailable(capabilityForView[item.view as keyof typeof capabilityForView]) ? " opacity-50 cursor-not-allowed" : ""}`}
                  title={isUnavailable(capabilityForView[item.view as keyof typeof capabilityForView]) ? unavailableTitle(t(item.labelKey)) : undefined}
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
        )}

        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin">
          {sidebarTab === "bots" ? (
            <>
              {botContacts.length > 0 && (
                <>
              {pinnedBots.length > 0 && (
                <div className="sidebar-section-group">
                  <button
                    type="button"
                    className="sidebar-section-group-header"
                    aria-expanded={!collapsedBotGroups.has("pinned")}
                    onClick={() => toggleBotGroupCollapsed("pinned")}
                  >
                    <span className="sidebar-section-group-name">
                      {t("sidebar.section.pinned")}
                    </span>
                    <CaretDownIcon
                      size={14}
                      className={`sidebar-section-group-caret${
                        collapsedBotGroups.has("pinned") ? " collapsed" : ""
                      }`}
                    />
                  </button>
                  {!collapsedBotGroups.has("pinned") && (
                    <div className="sidebar-section-group-body">
                      {(() => {
                        const drag = makeBotDragHandlers(
                          pinnedBots.map((c) => c.agentId),
                          (movedId, targetId, position) =>
                            movePinned(movedId, targetId, position),
                        );
                        return pinnedBots.map((contact) =>
                          renderBotRow(contact, { dragHandlers: drag }),
                        );
                      })()}
                    </div>
                  )}
                </div>
              )}
              {botSectionGroups.map((group) => {
                const collapsed = collapsedBotGroups.has(group.section.id);
                return (
                  <div key={group.section.id} className="sidebar-section-group">
                    <button
                      type="button"
                      className="sidebar-section-group-header"
                      aria-expanded={!collapsed}
                      onClick={() => toggleBotGroupCollapsed(group.section.id)}
                    >
                      <span className="sidebar-section-group-name">
                        {group.section.name}
                      </span>
                      <CaretDownIcon
                        size={14}
                        className={`sidebar-section-group-caret${
                          collapsed ? " collapsed" : ""
                        }`}
                      />
                    </button>
                    {!collapsed && (
                      <div className="sidebar-section-group-body">
                        {(() => {
                          const ids = group.contacts.map((c) => c.agentId);
                          const drag = makeBotDragHandlers(ids, (movedId, targetId, position) => {
                            const without = ids.filter((id) => id !== movedId);
                            const targetIndex = without.indexOf(targetId);
                            if (targetIndex < 0) return;
                            const insertAt =
                              position === "before" ? targetIndex : targetIndex + 1;
                            const next = [
                              ...without.slice(0, insertAt),
                              movedId,
                              ...without.slice(insertAt),
                            ];
                            reorderSectionBots(group.section.id, next);
                          });
                          return group.contacts.map((contact) =>
                            renderBotRow(contact, {
                              currentSectionId: group.section.id,
                              dragHandlers: drag,
                            }),
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
              {unassignedBots.length > 0 && (
                <div className="sidebar-section-group">
                  {botSectionGroups.length > 0 && (
                    <button
                      type="button"
                      className="sidebar-section-group-header"
                      aria-expanded={!collapsedBotGroups.has("unassigned")}
                      onClick={() => toggleBotGroupCollapsed("unassigned")}
                    >
                      <span className="sidebar-section-group-name">
                        {t("bot.actions.unassigned")}
                      </span>
                      <CaretDownIcon
                        size={14}
                        className={`sidebar-section-group-caret${
                          collapsedBotGroups.has("unassigned") ? " collapsed" : ""
                        }`}
                      />
                    </button>
                  )}
                  {(!(botSectionGroups.length > 0) ||
                    !collapsedBotGroups.has("unassigned")) && (
                    <div className="sidebar-section-group-body">
                      {unassignedBots.map((contact) => renderBotRow(contact))}
                    </div>
                  )}
                </div>
              )}
              {/* Plan 478: shared rooms (群聊) — Telegram-style group rows
                  under the same Bots section; creation lives in the unified
                  top "+" menu. */}
              <div className="sidebar-section-group">
                <button
                  type="button"
                  className="sidebar-section-group-header"
                  aria-expanded={!collapsedBotGroups.has("rooms")}
                  onClick={() => toggleBotGroupCollapsed("rooms")}
                >
                  <span className="sidebar-section-group-name">
                    {t("sidebar.section.rooms")}
                  </span>
                  <CaretDownIcon
                    size={14}
                    className={`sidebar-section-group-caret${
                      collapsedBotGroups.has("rooms") ? " collapsed" : ""
                    }`}
                  />
                </button>
                {!collapsedBotGroups.has("rooms") && (
                  <div className="sidebar-section-group-body">
                    {roomContacts.length === 0 && (
                      <div className="px-3 py-1.5 text-[12px] text-[var(--text-muted)]">
                        {t("room.create.empty")}
                      </div>
                    )}
                    {roomContacts.map((room) => (
                      <RoomContactListItem
                        key={room.roomId}
                        room={room}
                        isActive={room.threadId === activeThreadId}
                        onOpen={() => handleOpenRoom(room.roomId)}
                        onEdit={() =>
                          openOrActivatePage("room-settings", {
                            roomId: room.roomId,
                            title: room.name,
                          })
                        }
                      />
                    ))}
                  </div>
                )}
              </div>
              {/* Always-present restorable hidden list, collapsible like the
                  other groups; shown only when at least one bot is hidden. */}
              {hiddenBots.length > 0 && (
                <div className="sidebar-section-group">
                  <button
                    type="button"
                    className="sidebar-section-group-header"
                    aria-expanded={!collapsedBotGroups.has("hidden")}
                    onClick={() => toggleBotGroupCollapsed("hidden")}
                  >
                    <span className="sidebar-section-group-name">
                      {t("bot.actions.showHidden", { count: hiddenBots.length })}
                    </span>
                    <CaretDownIcon
                      size={14}
                      className={`sidebar-section-group-caret${
                        collapsedBotGroups.has("hidden") ? " collapsed" : ""
                      }`}
                    />
                  </button>
                  {!collapsedBotGroups.has("hidden") && (
                    <div className="sidebar-section-group-body">
                      {hiddenBots.map((contact) =>
                        renderBotRow(contact, { restoreView: true }),
                      )}
                    </div>
                  )}
                </div>
              )}
                </>
              )}
            </>
          ) : (
            <>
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
                  if (projectGroupBy === 'byDate') return null;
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
            const sectionName = dateBucketLabel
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
            const sectionTrailing = (
              <SectionActions
                onCreate={
                  isDateSection
                    ? () => startNewChat()
                    : isProjectSection
                      ? projectGroupBy === 'byProject'
                        ? handleNewBlankProject
                        : () => startNewChat()
                      : isUser
                        ? () => {
                            setCreateProjectTargetSection(section.id);
                            setIsCreateProjectDialogOpen(true);
                          }
                        : undefined
                }
                createLabel={
                  isDateSection
                    ? t('nav.newChat')
                    : isProjectSection
                      ? projectGroupBy === 'byProject'
                        ? t('project.newProject')
                        : t('nav.newChat')
                      : isUser
                        ? t('project.newProject')
                        : undefined
                }
                onToggleSearch={() => toggleSectionSearch(section.id)}
                searchActive={searchActive}
                filter={sectionHoldsProjects ? {
                  groupBy: isGroupingHeader ? projectGroupBy : undefined,
                  onGroupBy: isGroupingHeader ? (value) => {
                    setDateVisibleCounts({});
                    setCollapsedSystemSections((prev) => {
                      const next = new Set(prev);
                      next.delete('__system__:project');
                      return next;
                    });
                    setProjectGroupBy(value);
                  } : undefined,
                  sortBy: projectSortBy,
                  onSortBy: setProjectSortBy,
                  showEmptyGroups,
                  onShowEmptyGroups: setShowEmptyGroups,
                } : undefined}
              />
            );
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
                            const projectThreads = threads.filter(
                              (t) => t.workingDirectory === project.workingDirectory
                                && t.agentType !== 'sub-agent'
                                && t.pinned !== 1
                                && !t.id.startsWith('cron:')
                                && !t.id.startsWith('gw-')
                                && !t.id.startsWith('wakeless-'),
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
                            const projectThreads = threads.filter(
                              (t) => t.workingDirectory === project.workingDirectory
                                && t.agentType !== 'sub-agent'
                                && t.pinned !== 1
                                && !t.id.startsWith('cron:')
                                && !t.id.startsWith('gw-')
                                && !t.id.startsWith('wakeless-'),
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
                  if (section.id === '__system__:archived' && archivedThreads.length > 0) {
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
                          {t('thread.archiveCount', { count: archivedThreads.length })}
                        </span>
                      </div>
                    );
                  }
                  return null;
                })()}
              </SidebarSectionItem>
            );
          })}

          {sidebarStructure.every((s) => {
            const items = (s as { items?: unknown[] }).items ?? [];
            return items.length === 0
              && ((s as { extraNoProjectThreads?: Thread[] }).extraNoProjectThreads ?? []).length === 0;
          })
            && userSections.length === 0
            && (
              <div className="empty-state">
                <p>{t('common.noProjectsYet')}</p>
                <div className="flex flex-col gap-2 mt-3">
                  <button
                    type="button"
                    className="empty-state-action"
                    onClick={handleNewBlankProject}
                  >
                    <FileIcon size={16} />
                    <span>{t('project.newBlankProject')}</span>
                  </button>
                  <button
                    type="button"
                    className="empty-state-action"
                    onClick={handleOpenExistingFolder}
                  >
                    <FolderOpenIcon size={16} />
                    <span>{t('project.useExistingFolder')}</span>
                  </button>
                  <button
                    type="button"
                    className="empty-state-action"
                    onClick={handleNewNoProjectThread}
                  >
                    <NotePencilIcon size={16} />
                    <span>{t('project.newNoProjectSession')}</span>
                  </button>
                </div>
              </div>
            )}
            </>
          )}
        </div>

        <div className="sidebar-bottom">
          <button
            type="button"
            disabled={isUnavailable('extensions')}
            className={`sidebar-settings${isUnavailable('extensions') ? " opacity-50 cursor-not-allowed" : ""}`}
            title={isUnavailable('extensions') ? unavailableTitle(t('nav.extensions')) : undefined}
            onClick={() => { if (!isUnavailable('extensions')) setCurrentView('extensions'); }}
          >
            <span className="nav-icon">
              <PlugIcon size={16} />
            </span>
            <span>{t('nav.extensions')}</span>
          </button>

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

        {/* Plan 478: shared-room settings open from the chat header / row
            edit; creation is one-click from the top "+" menu. */}
        <EditBotDialog
          isOpen={editBotContact !== null}
          contact={editBotContact}
          onCancel={() => setEditBotContact(null)}
          onSaved={(agentId) => {
            setEditBotContact(null);
            void reloadBots();
          }}
        />
        <InputDialog
          isOpen={botGroupDialog?.mode === "new"}
          title={t("bot.dialog.newGroup.title")}
          description={t("bot.dialog.newGroup.description")}
          placeholder={t("bot.dialog.newGroup.placeholder")}
          onConfirm={(name) => {
            const agentId = botGroupDialog?.mode === "new" ? botGroupDialog.agentId : undefined;
            const section = createSection(name);
            setBotGroupDialog(null);
            if (section && agentId) {
              moveBotToSection(agentId, section.id);
            }
          }}
          onCancel={() => setBotGroupDialog(null)}
        />
        <InputDialog
          isOpen={botGroupDialog?.mode === "rename"}
          title={t("bot.dialog.renameGroup.title")}
          placeholder={t("bot.dialog.renameGroup.placeholder")}
          defaultValue={botGroupDialog?.mode === "rename" ? botGroupDialog.name : ""}
          onConfirm={(name) => {
            if (botGroupDialog?.mode === "rename") {
              renameSection(botGroupDialog.sectionId, name);
            }
            setBotGroupDialog(null);
          }}
          onCancel={() => setBotGroupDialog(null)}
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
