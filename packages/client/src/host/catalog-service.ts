import {
  builtinProviders,
  ModelCatalogResolver,
  type ListModelsOptions,
  type ModelLookupQuery,
  type ModelSpec,
  type ProviderDefinition,
  type RefreshCatalogOptions,
  type RefreshCatalogResult,
  type ResolvedModelSpec,
} from "@duya/ai";
import { FileCatalogCacheStore } from "./catalog-cache.js";

export interface HostModelCatalogServiceOptions {
  dataDir?: string;
  providers?: readonly ProviderDefinition[];
  userOverrides?: readonly ModelSpec[];
  ttlMs?: number;
}

/**
 * Host-side model catalog facade used by CLI/TUI and Desktop control planes.
 * Serves preloaded builtin specs immediately and overlays cached/on-demand API discovery.
 */
export class HostModelCatalogService {
  private readonly providers = new Map<string, ProviderDefinition>();
  private readonly resolver: ModelCatalogResolver;

  constructor(options: HostModelCatalogServiceOptions = {}) {
    const store = options.dataDir ? new FileCatalogCacheStore(options.dataDir) : undefined;
    this.resolver = new ModelCatalogResolver({
      store,
      userOverrides: options.userOverrides,
      ttlMs: options.ttlMs,
    });
    for (const provider of options.providers ?? builtinProviders) {
      this.providers.set(provider.id, provider);
    }
  }

  getProviders(): ProviderDefinition[] {
    return [...this.providers.values()];
  }

  setUserOverrides(overrides: readonly ModelSpec[]): void {
    this.resolver.setUserOverrides(overrides);
  }

  listModels(options?: ListModelsOptions): Promise<ResolvedModelSpec[]> {
    return this.resolver.listModels(this.providers, options);
  }

  resolveModelSpec(query: ModelLookupQuery): Promise<ResolvedModelSpec> {
    return this.resolver.resolveModelSpec(query, this.providers);
  }

  refreshModels(options?: RefreshCatalogOptions): Promise<RefreshCatalogResult> {
    return this.resolver.refreshModels(this.providers, options);
  }
}
