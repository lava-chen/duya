import { create } from "zustand";

export type SidebarGroupingMode =
  | "repository"
  | "workspace"
  | "updated"
  | "status"
  | "environment"
  | "source";

export type SidebarShowKey =
  | "updated"
  | "environment"
  | "pr"
  | "workspace"
  | "branch"
  | "machine";

export type SidebarStatusFilterKey =
  | "awaiting"
  | "error"
  | "unread"
  | "running"
  | "draft"
  | "done";

export type SidebarPrFilterKey =
  | "draft"
  | "open"
  | "merged"
  | "closed"
  | "none";

export type SidebarEnvironmentFilterKey = "local" | "worktree";

export type SidebarSourceFilterKey =
  | "desktop"
  | "cli"
  | "web"
  | "automations"
  | "gateway"
  | "wakeup"
  | "subagent";

export interface SidebarViewState {
  groupingMode: SidebarGroupingMode;
  show: Record<SidebarShowKey, boolean>;
  statusFilter: Record<SidebarStatusFilterKey, boolean>;
  prFilter: Record<SidebarPrFilterKey, boolean>;
  environmentFilter: Record<SidebarEnvironmentFilterKey, boolean>;
  sourceFilter: Record<SidebarSourceFilterKey, boolean>;
  showArchived: boolean;
  setGroupingMode: (mode: SidebarGroupingMode) => void;
  toggleShow: (key: SidebarShowKey) => void;
  toggleStatusFilter: (key: SidebarStatusFilterKey) => void;
  togglePrFilter: (key: SidebarPrFilterKey) => void;
  toggleEnvironmentFilter: (key: SidebarEnvironmentFilterKey) => void;
  toggleSourceFilter: (key: SidebarSourceFilterKey) => void;
  setShowArchived: (show: boolean) => void;
  resetFilters: () => void;
}

const STORAGE_KEY = "sidebar.viewPreferences.v1";

const DEFAULT_SHOW: Record<SidebarShowKey, boolean> = {
  updated: true,
  environment: true,
  pr: true,
  workspace: false,
  branch: true,
  machine: false,
};

const DEFAULT_STATUS_FILTER: Record<SidebarStatusFilterKey, boolean> = {
  awaiting: true,
  error: true,
  unread: true,
  running: true,
  draft: true,
  done: true,
};

const DEFAULT_PR_FILTER: Record<SidebarPrFilterKey, boolean> = {
  draft: true,
  open: true,
  merged: true,
  closed: true,
  none: true,
};

const DEFAULT_ENVIRONMENT_FILTER: Record<SidebarEnvironmentFilterKey, boolean> = {
  local: true,
  worktree: true,
};

const DEFAULT_SOURCE_FILTER: Record<SidebarSourceFilterKey, boolean> = {
  desktop: true,
  cli: true,
  web: true,
  automations: true,
  gateway: true,
  wakeup: true,
  subagent: true,
};

interface PersistedPreferences {
  groupingMode?: SidebarGroupingMode;
  show?: Partial<Record<SidebarShowKey, boolean>>;
  statusFilter?: Partial<Record<SidebarStatusFilterKey, boolean>>;
  prFilter?: Partial<Record<SidebarPrFilterKey, boolean>>;
  environmentFilter?: Partial<Record<SidebarEnvironmentFilterKey, boolean>>;
  sourceFilter?: Partial<Record<SidebarSourceFilterKey, boolean>>;
  showArchived?: boolean;
}

function readPreferences(): PersistedPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    return parsed as PersistedPreferences;
  } catch {
    return {};
  }
}

function writePreferences(state: SidebarViewState): void {
  try {
    const payload: PersistedPreferences = {
      groupingMode: state.groupingMode,
      show: state.show,
      statusFilter: state.statusFilter,
      prFilter: state.prFilter,
      environmentFilter: state.environmentFilter,
      sourceFilter: state.sourceFilter,
      showArchived: state.showArchived,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

const initial = readPreferences();

export const useSidebarViewStore = create<SidebarViewState>((set) => ({
  groupingMode: initial.groupingMode ?? "repository",
  show: { ...DEFAULT_SHOW, ...initial.show },
  statusFilter: { ...DEFAULT_STATUS_FILTER, ...initial.statusFilter },
  prFilter: { ...DEFAULT_PR_FILTER, ...initial.prFilter },
  environmentFilter: { ...DEFAULT_ENVIRONMENT_FILTER, ...initial.environmentFilter },
  sourceFilter: { ...DEFAULT_SOURCE_FILTER, ...initial.sourceFilter },
  showArchived: initial.showArchived ?? true,
  setGroupingMode: (groupingMode) =>
    set((state) => {
      const next = { ...state, groupingMode };
      writePreferences(next);
      return { groupingMode };
    }),
  toggleShow: (key) =>
    set((state) => {
      const show = { ...state.show, [key]: !state.show[key] };
      writePreferences({ ...state, show });
      return { show };
    }),
  toggleStatusFilter: (key) =>
    set((state) => {
      const statusFilter = { ...state.statusFilter, [key]: !state.statusFilter[key] };
      writePreferences({ ...state, statusFilter });
      return { statusFilter };
    }),
  togglePrFilter: (key) =>
    set((state) => {
      const prFilter = { ...state.prFilter, [key]: !state.prFilter[key] };
      writePreferences({ ...state, prFilter });
      return { prFilter };
    }),
  toggleEnvironmentFilter: (key) =>
    set((state) => {
      const environmentFilter = {
        ...state.environmentFilter,
        [key]: !state.environmentFilter[key],
      };
      writePreferences({ ...state, environmentFilter });
      return { environmentFilter };
    }),
  toggleSourceFilter: (key) =>
    set((state) => {
      const sourceFilter = { ...state.sourceFilter, [key]: !state.sourceFilter[key] };
      writePreferences({ ...state, sourceFilter });
      return { sourceFilter };
    }),
  setShowArchived: (showArchived) =>
    set((state) => {
      writePreferences({ ...state, showArchived });
      return { showArchived };
    }),
  resetFilters: () =>
    set((state) => {
      const next = {
        ...state,
        statusFilter: { ...DEFAULT_STATUS_FILTER },
        prFilter: { ...DEFAULT_PR_FILTER },
        environmentFilter: { ...DEFAULT_ENVIRONMENT_FILTER },
        sourceFilter: { ...DEFAULT_SOURCE_FILTER },
        showArchived: true,
      };
      writePreferences(next);
      return {
        statusFilter: next.statusFilter,
        prFilter: next.prFilter,
        environmentFilter: next.environmentFilter,
        sourceFilter: next.sourceFilter,
        showArchived: true,
      };
    }),
}));
