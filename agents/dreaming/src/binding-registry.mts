import { identifier } from "./model.mts";
import { scopedStoreId } from "./governance/scope.mts";
import type { ContractMemoryBinding } from "./contract-provider.mts";

export type MemoryBindingRequest = Omit<ContractMemoryBinding, "startup">;
const actions = new Set(["startup", "wiki", "page", "note", "trace", "propose"]);

/** Trusted Host registry. Contract declarations alone never create these bindings. */
export class MemoryBindingRegistry {
  readonly #actors = new Map<string, ReadonlyMap<string, ContractMemoryBinding>>();
  #closed = false;

  /** Provider-only view; callers cannot replace the registry's map. */
  get bindings(): ReadonlyMap<string, ReadonlyMap<string, ContractMemoryBinding>> { return this.#actors; }

  bind(actorId: string, requested: readonly MemoryBindingRequest[]): void {
    if (this.#closed) throw new Error("Memory bindings are closed");
    identifier(actorId, "actor ID");
    if (this.#actors.has(actorId)) throw new Error("Actor already has memory bindings");
    if (requested.length > 100) throw new Error("Too many memory bindings");
    const next = new Map<string, ContractMemoryBinding>();
    for (const item of requested) {
      identifier(item.bindingId, "binding ID");
      identifier(item.scopeId, "scope ID");
      if (next.has(item.bindingId) || item.store.projectId !== scopedStoreId(item.scope)) {
        throw new Error("Invalid or duplicate memory binding");
      }
      if ([...item.actions].some(action => !actions.has(action))) throw new Error("Invalid memory action");
      if ((item.actions.has("trace") || item.actions.has("propose")) && !item.readEvidence) {
        throw new Error("Evidence access requires an explicit Host source");
      }
      let authorized = true;
      const check = item.isAuthorized;
      const isAuthorized = check ? () => {
        if (!authorized) return false;
        try { authorized = check() === true; } catch { authorized = false; }
        return authorized;
      } : undefined;
      next.set(item.bindingId, { ...item, scope: { ...item.scope }, actions: new Set(item.actions),
        ...(isAuthorized ? { isAuthorized } : {}), startup: item.actions.has("startup") ? item.store.readStartupSummary()
          : { version: 0, epoch: item.store.currentRevocationEpoch(), summary: "" } });
    }
    this.#actors.set(actorId, next);
  }

  unbind(actorId: string): void { this.#actors.delete(actorId); }
  close(): void { this.#closed = true; this.#actors.clear(); }
}
