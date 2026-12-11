/** Services are registered by a trusted product Host, not loaded from a manifest path. */
export type InfrastructureServiceFactory = (signal: AbortSignal) => Promise<{ close(): Promise<void> }>;

/** Reconciles trusted infrastructure service lifetimes with the active plugin plan. */
export class InfrastructureServices {
  private readonly factories: ReadonlyMap<string, InfrastructureServiceFactory>;
  private readonly live = new Map<string, { service: { close(): Promise<void> }; controller: AbortController }>();
  private readonly starting = new Map<string, AbortController>();
  private desired = new Set<string>();
  private pending: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(factories: ReadonlyMap<string, InfrastructureServiceFactory>) {
    this.factories = new Map(factories);
  }

  /** Trusted product hosts may use a live service's public host interface. */
  get(id: string): unknown {
    const entry = this.live.get(id);
    return entry && !entry.controller.signal.aborted ? entry.service : undefined;
  }

  reconcile(activePluginIds: readonly string[]): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Infrastructure services are disposed"));
    this.desired = new Set(activePluginIds);
    for (const [id, controller] of this.starting) if (!this.desired.has(id)) controller.abort();
    for (const [id, entry] of this.live) if (!this.desired.has(id)) entry.controller.abort();
    return this.enqueue(() => this.apply());
  }

  close(): Promise<void> {
    this.disposed = true;
    this.desired.clear();
    for (const controller of this.starting.values()) controller.abort();
    for (const entry of this.live.values()) entry.controller.abort();
    return this.enqueue(() => this.apply());
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  private async apply(): Promise<void> {
    const failures: unknown[] = [];
    for (const [id, entry] of this.live) {
      if (this.desired.has(id) && !entry.controller.signal.aborted) continue;
      try { await entry.service.close(); this.live.delete(id); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Infrastructure service shutdown failed");
    for (const [id, factory] of this.factories) {
      if (!this.desired.has(id) || this.live.has(id)) continue;
      const controller = new AbortController();
      this.starting.set(id, controller);
      let service: { close(): Promise<void> };
      try { service = await factory(controller.signal); }
      catch (error) {
        if (controller.signal.aborted && error instanceof Error && error.name === "AbortError") continue;
        throw error;
      } finally { this.starting.delete(id); }
      if (controller.signal.aborted || !this.desired.has(id)) await service.close();
      else this.live.set(id, { service, controller });
    }
  }
}
