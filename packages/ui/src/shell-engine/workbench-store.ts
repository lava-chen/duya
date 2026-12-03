import type { UiPanelPageTab } from "../extensions/types";
import {
  layoutFromPanes,
  placePane,
  removePane,
  setActivePane,
  toggleExpandedPane,
  type WorkspaceLayout,
} from "./wall-layout";

export interface WorkbenchState {
  readonly sidebarOpen: boolean;
  readonly panelOpen: boolean;
  readonly tabs: ReadonlyArray<UiPanelPageTab>;
  readonly layout: WorkspaceLayout;
  readonly commandPaletteOpen: boolean;
}

export class WorkbenchStore {
  private seq = 0;
  private readonly listeners = new Set<() => void>();
  private state: WorkbenchState = {
    sidebarOpen: true,
    panelOpen: false,
    tabs: [],
    layout: layoutFromPanes([]),
    commandPaletteOpen: false,
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkbenchState => this.state;

  private update(next: Partial<WorkbenchState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) {
      listener();
    }
  }

  toggleSidebar(): void {
    this.update({ sidebarOpen: !this.state.sidebarOpen });
  }

  setSidebarOpen(open: boolean): void {
    this.update({ sidebarOpen: open });
  }

  togglePanel(): void {
    this.update({ panelOpen: !this.state.panelOpen });
  }

  setPanelOpen(open: boolean): void {
    this.update({ panelOpen: open });
  }

  setCommandPaletteOpen(open: boolean): void {
    this.update({ commandPaletteOpen: open });
  }

  openPanel(
    pageId: string,
    title?: string,
    params?: Readonly<Record<string, unknown>>,
    multiInstance = false,
    usePageTitle = false,
  ): string {
    if (!multiInstance) {
      const existing = this.state.tabs.find((tab) => tab.pageId === pageId);
      if (existing) {
        this.update({
          panelOpen: true,
          layout: setActivePane(this.state.layout, existing.id),
        });
        return existing.id;
      }
    }
    const id = `pane:${pageId}:${++this.seq}`;
    const tab: UiPanelPageTab = {
      id,
      pageId,
      title: title ?? pageId,
      ...(usePageTitle ? { usePageTitle: true } : {}),
      ...(params ? { params } : {}),
    };
    const nextLayout = setActivePane(placePane(this.state.layout, id), id);
    this.update({
      panelOpen: true,
      tabs: [...this.state.tabs, tab],
      layout: nextLayout,
    });
    return id;
  }

  closePanel(tabId: string): void {
    const remaining = this.state.tabs.filter((t) => t.id !== tabId);
    const nextLayout = removePane(this.state.layout, tabId);
    this.update({
      tabs: remaining,
      layout: nextLayout,
      panelOpen: remaining.length > 0 ? this.state.panelOpen : false,
    });
  }

  activateTab(tabId: string): void {
    if (!this.state.tabs.some((t) => t.id === tabId)) return;
    this.update({
      panelOpen: true,
      layout: setActivePane(this.state.layout, tabId),
    });
  }

  togglePaneExpanded(paneId: string): void {
    this.update({
      layout: toggleExpandedPane(this.state.layout, paneId),
    });
  }
}
