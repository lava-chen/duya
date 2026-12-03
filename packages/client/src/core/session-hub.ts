import { isSessionRunning, type SessionProjection } from "./projection.js";
import type { CreateSessionInput, DuyaSessionClient, OpenSessionHandle, SessionSummary } from "./session.js";

export interface UiSessionHubOptions {
  readonly client: DuyaSessionClient;
  readonly includeSession?: (session: SessionSummary) => boolean;
  /** Maximum number of idle, unpinned background session handles to retain (default 6). */
  readonly maxIdleHandles?: number;
}

export interface UiSessionHubSnapshot {
  readonly activeActorId: string | null;
  readonly activeProjection: SessionProjection | null;
  readonly summaries: ReadonlyArray<SessionSummary>;
}

interface ManagedSessionEntry {
  readonly handle: OpenSessionHandle;
  lastAccessedMs: number;
  readonly unsub: () => void;
}

/**
 * Browser-safe multi-session handle manager for client applications.
 *
 * Mirrors TUI's `SessionHub`: preserves open handles across session switches
 * (active, pinned, streaming, or pending-interaction) while LRU-evicting idle
 * background handles and exposing a `useSyncExternalStore`-compatible snapshot.
 */
export class UiSessionHub {
  private readonly client: DuyaSessionClient;
  private readonly maxIdleHandles: number;
  private readonly includeSession: UiSessionHubOptions["includeSession"];
  private readonly entries = new Map<string, ManagedSessionEntry>();
  private readonly pinned = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private activeActorId: string | null = null;
  private summaries: SessionSummary[] = [];
  private snapshot: UiSessionHubSnapshot = {
    activeActorId: null,
    activeProjection: null,
    summaries: [],
  };

  constructor(options: UiSessionHubOptions) {
    this.client = options.client;
    this.includeSession = options.includeSession;
    this.maxIdleHandles = Math.max(0, options.maxIdleHandles ?? 6);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UiSessionHubSnapshot => this.snapshot;

  private emitChange(): void {
    const activeHandle = this.activeActorId
      ? (this.entries.get(this.activeActorId)?.handle ?? null)
      : null;
    this.snapshot = {
      activeActorId: this.activeActorId,
      activeProjection: activeHandle ? activeHandle.store.getSnapshot() : null,
      summaries: this.summaries,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  getActive(): OpenSessionHandle | null {
    if (!this.activeActorId) return null;
    return this.entries.get(this.activeActorId)?.handle ?? null;
  }

  getHandle(actorId: string): OpenSessionHandle | null {
    return this.entries.get(actorId)?.handle ?? null;
  }

  listOpenActorIds(): string[] {
    return [...this.entries.keys()];
  }

  pin(actorId: string): void {
    this.pinned.add(actorId);
  }

  unpin(actorId: string): void {
    this.pinned.delete(actorId);
    void this.evictIdleHandles();
  }

  async refreshSummaries(): Promise<SessionSummary[]> {
    const summaries = await this.client.listSessionSummaries();
    this.summaries = this.includeSession ? summaries.filter(this.includeSession) : summaries;
    this.emitChange();
    return this.summaries;
  }

  async openOrFocus(actorId: string): Promise<OpenSessionHandle> {
    if (this.includeSession && !this.summaries.some(s => s.actorId === actorId)) {
      throw new Error("Session is not available in this view");
    }
    const existing = this.entries.get(actorId);
    if (existing) {
      existing.lastAccessedMs = Date.now();
      this.activeActorId = actorId;
      await this.evictIdleHandles();
      this.emitChange();
      return existing.handle;
    }

    const handle = await this.client.openSession(actorId);
    const unsub = handle.store.subscribe(() => {
      this.emitChange();
    });
    this.entries.set(actorId, {
      handle,
      lastAccessedMs: Date.now(),
      unsub,
    });
    this.activeActorId = actorId;
    await this.evictIdleHandles();
    this.emitChange();
    return handle;
  }

  async createAndFocus(input: CreateSessionInput): Promise<string> {
    const spawned = await this.client.createSession(input);
    await this.refreshSummaries();
    await this.openOrFocus(spawned.actor_id);
    return spawned.actor_id;
  }

  private isKeepalive(actorId: string, entry: ManagedSessionEntry): boolean {
    if (actorId === this.activeActorId) return true;
    if (this.pinned.has(actorId)) return true;
    const snap = entry.handle.store.getSnapshot();
    if (isSessionRunning(snap)) return true;
    if (snap.pendingInteraction != null) return true;
    return false;
  }

  private async evictIdleHandles(): Promise<void> {
    const evictable: Array<{ actorId: string; entry: ManagedSessionEntry }> = [];
    for (const [actorId, entry] of this.entries) {
      if (!this.isKeepalive(actorId, entry)) {
        evictable.push({ actorId, entry });
      }
    }
    if (evictable.length <= this.maxIdleHandles) return;

    evictable.sort((a, b) => a.entry.lastAccessedMs - b.entry.lastAccessedMs);
    const toEvict = evictable.slice(0, evictable.length - this.maxIdleHandles);
    for (const { actorId, entry } of toEvict) {
      this.entries.delete(actorId);
      entry.unsub();
      await entry.handle.close().catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    this.activeActorId = null;
    this.pinned.clear();
    const all = [...this.entries.values()];
    this.entries.clear();
    for (const entry of all) {
      entry.unsub();
      await entry.handle.close().catch(() => {});
    }
    this.emitChange();
  }
}
