import { type CreateSessionInput, type SessionSummary } from "@duya/client";
import { type DuyaSessionClient, type OpenSessionHandle } from "../../agent-session.js";

export interface SessionHubOptions {
  client: DuyaSessionClient;
  /** Maximum number of idle, unpinned background session handles to retain (default 6). */
  maxIdleHandles?: number;
}

interface ManagedSessionEntry {
  handle: OpenSessionHandle;
  lastAccessedMs: number;
  unsub: () => void;
}

/**
 * Multi-session client handle manager for the TUI runtime.
 *
 * Keeps handles alive across session switches (for multi-agent shells and fast switching)
 * while enforcing keepalive rules and LRU eviction on idle background handles so long-lived
 * TUI processes do not leak Kernel watch streams.
 */
export class SessionHub {
  private readonly client: DuyaSessionClient;
  private readonly maxIdleHandles: number;
  private readonly entries = new Map<string, ManagedSessionEntry>();
  private readonly pinned = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private activeActorId: string | null = null;
  private summaries: SessionSummary[] = [];

  constructor(options: SessionHubOptions) {
    this.client = options.client;
    this.maxIdleHandles = Math.max(0, options.maxIdleHandles ?? 6);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getSummaries(): SessionSummary[] {
    return this.summaries;
  }

  async refreshSummaries(): Promise<SessionSummary[]> {
    this.summaries = await this.client.listSessionSummaries();
    this.emitChange();
    return this.summaries;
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

  async openOrFocus(actorId: string): Promise<OpenSessionHandle> {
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
    // The agent declares what "running" and "awaiting interaction" mean, so the
    // hub never has to interpret an agent's turn-state entry kinds.
    const activity = entry.handle.store.activity?.();
    if (activity === "running" || activity === "waiting") return true;
    if (entry.handle.store.keepAlive?.()) return true;
    if ((entry.handle.store.pendingInteractions?.().length ?? 0) > 0) return true;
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
  }
}
