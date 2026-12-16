import type { SessionProjection, SessionPort } from "@duya/plugin/session";
import type { CreateSessionInput, OpenSessionHandle, SessionSummary } from "@duya/plugin/session";
import { toSessionSummary } from "./session.js";

export interface UiSessionHubOptions<S extends SessionProjection = SessionProjection> {
  readonly client: Pick<SessionPort<S>, "createSession" | "openSession" | "listSessionSummaries">;
  readonly includeSession?: (session: SessionSummary) => boolean;
  /** Maximum number of idle, unpinned background session handles to retain (default 6). */
  readonly maxIdleHandles?: number;
  readonly keepAlive?: (state: S) => boolean;
}

export interface UiSessionHubSnapshot<S extends SessionProjection = SessionProjection> {
  readonly activeActorId: string | null;
  readonly activeProjection: S | null;
  readonly summaries: ReadonlyArray<SessionSummary>;
}

interface ManagedSessionEntry<S extends SessionProjection = SessionProjection> {
  readonly handle: OpenSessionHandle<S>;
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
export class UiSessionHub<S extends SessionProjection = SessionProjection> {
  private readonly client: Pick<SessionPort<S>, "createSession" | "openSession" | "listSessionSummaries">;
  private readonly maxIdleHandles: number;
  private readonly keepAlive?: (state: S) => boolean;
  private readonly includeSession: UiSessionHubOptions["includeSession"];
  private readonly entries = new Map<string, ManagedSessionEntry<S>>();
  private readonly pinned = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private activeActorId: string | null = null;
  private focusRequest = 0;
  private summaries: SessionSummary[] = [];
  private snapshot: UiSessionHubSnapshot<S> = {
    activeActorId: null,
    activeProjection: null,
    summaries: [],
  };

  constructor(options: UiSessionHubOptions<S>) {
    this.client = options.client;
    this.keepAlive = options.keepAlive;
    this.includeSession = options.includeSession;
    this.maxIdleHandles = Math.max(0, options.maxIdleHandles ?? 6);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UiSessionHubSnapshot<S> => this.snapshot;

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

  getActive(): OpenSessionHandle<S> | null {
    if (!this.activeActorId) return null;
    return this.entries.get(this.activeActorId)?.handle ?? null;
  }

  getHandle(actorId: string): OpenSessionHandle<S> | null {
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

  async openOrFocus(actorId: string): Promise<OpenSessionHandle<S>> {
    const request = ++this.focusRequest;
    let discovered: SessionSummary | undefined;
    if (this.includeSession && !this.summaries.some(s => s.actorId === actorId)) {
      // A spawned child can be in the live tree before the paginated list sees it.
      const parent = this.getActive()?.store.getSnapshot();
      const tree = parent?.actorTree;
      const child = parent && tree?.nodes[parent.actorId]?.children.includes(actorId)
        ? tree.nodes[actorId]?.actor : undefined;
      if (child && child.actor_id === actorId && child.parent_actor_id === parent?.actorId) {
        const summary = toSessionSummary(child);
        if (this.includeSession(summary)) discovered = summary;
      }
      if (!discovered) {
        await this.refreshSummaries();
        if (request !== this.focusRequest) throw Object.assign(new Error("Session focus changed"), { name: "AbortError" });
        if (!this.summaries.some(s => s.actorId === actorId)) throw new Error("Session is not available in this view");
      }
    }
    const existing = this.entries.get(actorId);
    if (existing) {
      if (discovered && !this.summaries.some(s => s.actorId === actorId)) this.summaries = [...this.summaries, discovered];
      existing.lastAccessedMs = Date.now();
      this.activeActorId = actorId;
      void this.evictIdleHandles().catch(() => {});
      this.emitChange();
      return existing.handle;
    }

    const handle = await this.client.openSession(actorId);
    if (request !== this.focusRequest) {
      await handle.close();
      throw Object.assign(new Error("Session focus changed"), { name: "AbortError" });
    }
    if (discovered && !this.summaries.some(s => s.actorId === actorId)) this.summaries = [...this.summaries, discovered];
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

  private isKeepalive(actorId: string, entry: ManagedSessionEntry<S>): boolean {
    if (actorId === this.activeActorId) return true;
    if (this.pinned.has(actorId)) return true;
    const snap = entry.handle.store.getSnapshot();
    return snap.pendingTraps.length > 0 || Boolean(this.keepAlive?.(snap));
  }

  private async evictIdleHandles(): Promise<void> {
    const evictable: Array<{ actorId: string; entry: ManagedSessionEntry<S> }> = [];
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
    }
    await Promise.allSettled(toEvict.map(({ entry }) => entry.handle.close()));
  }

  async dispose(): Promise<void> {
    this.focusRequest++;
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
