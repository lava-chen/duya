/**
 * Coding workbench UI state. The host owns session data and lifecycle; this store
 * only holds presentation state for the shell chrome and navigation history.
 */
export interface WorkbenchDrawer {
  readonly pageId: string;
  readonly title: string;
  readonly params: Readonly<Record<string, unknown>> | null;
}

export interface WorkbenchState {
  readonly sidebarOpen: boolean;
  /** Whether the right-hand workspace rail is mounted at all (nav list or drawer). */
  readonly railOpen: boolean;
  readonly drawer: WorkbenchDrawer | null;
  readonly commandPaletteOpen: boolean;
  /** Visited session ids, oldest first; `historyIndex` points at the active one. */
  readonly history: ReadonlyArray<string>;
  readonly historyIndex: number;
}

export class WorkbenchStore {
  private state: WorkbenchState = {
    sidebarOpen: true,
    railOpen: true,
    drawer: null,
    commandPaletteOpen: false,
    history: [],
    historyIndex: -1,
  };
  private readonly listeners = new Set<() => void>();

  constructor(initialRailOpen = true) {
    this.state = { ...this.state, railOpen: initialRailOpen };
  }

  getState = (): WorkbenchState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(next: WorkbenchState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  toggleSidebar(): void {
    this.commit({ ...this.state, sidebarOpen: !this.state.sidebarOpen });
  }

  /** Collapses the rail entirely; the header toggle brings it back. */
  hideRail(): void {
    if (!this.state.railOpen) return;
    this.commit({ ...this.state, railOpen: false, drawer: null });
  }

  showRail(): void {
    if (this.state.railOpen) return;
    this.commit({ ...this.state, railOpen: true });
  }

  toggleRail(): void {
    if (this.state.railOpen) this.hideRail();
    else this.showRail();
  }

  openDrawer(pageId: string, title: string, params?: Readonly<Record<string, unknown>>): void {
    // Opening a panel always reveals the rail, even if the user had hidden it.
    this.commit({ ...this.state, railOpen: true, drawer: { pageId, title, params: params ?? null } });
  }

  closeDrawer(): void {
    if (!this.state.drawer) return;
    this.commit({ ...this.state, drawer: null });
  }

  openCommandPalette(): void {
    this.commit({ ...this.state, commandPaletteOpen: true });
  }

  closeCommandPalette(): void {
    if (!this.state.commandPaletteOpen) return;
    this.commit({ ...this.state, commandPaletteOpen: false });
  }

  /** Records a session visit so back/forward can walk the navigation history. */
  visit(actorId: string): void {
    const { history, historyIndex } = this.state;
    if (history[historyIndex] === actorId) return;
    const kept = history.slice(0, historyIndex + 1);
    this.commit({ ...this.state, history: [...kept, actorId], historyIndex: kept.length });
  }

  canGoBack(): boolean {
    return this.state.historyIndex > 0;
  }

  canGoForward(): boolean {
    return this.state.historyIndex >= 0 && this.state.historyIndex < this.state.history.length - 1;
  }

  /** Moves the history cursor and returns the session to select, or null at the edge. */
  stepHistory(direction: -1 | 1): string | null {
    const nextIndex = this.state.historyIndex + direction;
    const actorId = this.state.history[nextIndex];
    if (actorId === undefined) return null;
    this.commit({ ...this.state, historyIndex: nextIndex });
    return actorId;
  }
}
