import {
  buildModelIndex,
  buildModelKey,
  mergeModelSpec,
  profileToSpecOverride,
  resolveModelFromIndex,
  type ModelFamilyRule,
  type ModelIndex,
} from "./index.js";
import { BUILTIN_FAMILY_RULES, BUILTIN_MODEL_SPECS } from "./builtin.js";
import {
  accountCatalogScopeKey,
  accountCatalogScopePrefix,
  InMemoryCatalogCacheStore,
  providerCatalogScopeKey,
  type CachedCatalogSnapshot,
  type CatalogCacheStore,
} from "./cache.js";
import type { DiscoverModelsContext, DiscoverModelsResult } from "./discovery.js";
import type { ModelProfile, ModelSpec, ResolvedModelSpec } from "../core/schema.js";

export const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

export interface CatalogProviderEntry {
  readonly id: string;
  readonly baseUrl: string;
  discoverModels?(ctx: DiscoverModelsContext): Promise<DiscoverModelsResult>;
}

export interface ModelCatalogResolverOptions {
  store?: CatalogCacheStore;
  builtinCatalog?: readonly ModelSpec[];
  familyRules?: readonly ModelFamilyRule[];
  userOverrides?: readonly ModelSpec[];
  ttlMs?: number;
  now?: () => number;
}

export interface ModelLookupQuery {
  providerId: string;
  modelId: string;
  accountId?: string;
  baseUrlOverride?: string;
  profile?: Partial<ModelProfile>;
  specOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId" | "interfaces">>;
}

export interface ListModelsOptions {
  providerId?: string;
  providerIds?: readonly string[];
  accountId?: string;
  baseUrlOverride?: string;
  userOverrides?: readonly ModelSpec[];
}

export interface RefreshCatalogOptions {
  providerIds?: readonly string[];
  accountId?: string;
  token?: string;
  baseUrlOverride?: string;
  force?: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface RefreshCatalogResult {
  refreshedScopes: string[];
  notModifiedScopes: string[];
  errors: ReadonlyMap<string, Error>;
}

function isFresh(snapshot: CachedCatalogSnapshot | undefined, nowMs: number, ttlMs: number): boolean {
  if (!snapshot) return false;
  return nowMs - snapshot.checkedAt < ttlMs;
}

export class ModelCatalogResolver {
  private readonly store: CatalogCacheStore;
  private readonly builtinCatalog: readonly ModelSpec[];
  private readonly familyRules: readonly ModelFamilyRule[];
  private readonly userOverrides: ModelSpec[];
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly refreshFlights = new Map<string, Promise<void>>();
  // Builtin catalog is immutable per resolver instance; index lazily per provider to avoid scanning BUILTIN_MODEL_SPECS on every lookup.
  private readonly builtinIndexes = new Map<string, ModelIndex>();
  private readonly builtinSpecsByProvider = new Map<string, readonly ModelSpec[]>();
  // Keyed by snapshot object identity so cached FileCatalogCacheStore reads reuse the same ModelIndex.
  private readonly snapshotIndexes = new WeakMap<CachedCatalogSnapshot, ModelIndex>();

  constructor(options: ModelCatalogResolverOptions = {}) {
    this.store = options.store ?? new InMemoryCatalogCacheStore();
    this.builtinCatalog = options.builtinCatalog ?? BUILTIN_MODEL_SPECS;
    this.familyRules = options.familyRules ?? BUILTIN_FAMILY_RULES;
    this.userOverrides = [...(options.userOverrides ?? [])];
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  setUserOverrides(overrides: readonly ModelSpec[]): void {
    this.userOverrides.length = 0;
    this.userOverrides.push(...overrides);
  }

  async invalidateAccount(accountId: string): Promise<void> {
    const prefix = accountCatalogScopePrefix(accountId);
    if (this.store.deleteByPrefix) {
      await this.store.deleteByPrefix(prefix);
    }
  }

  private getBuiltinSpecs(providerId: string): readonly ModelSpec[] {
    const key = providerId.toLowerCase();
    let specs = this.builtinSpecsByProvider.get(key);
    if (!specs) {
      specs = this.builtinCatalog.filter((m) => m.providerId.toLowerCase() === key);
      this.builtinSpecsByProvider.set(key, specs);
    }
    return specs;
  }

  private getBuiltinIndex(providerId: string): ModelIndex {
    const key = providerId.toLowerCase();
    let index = this.builtinIndexes.get(key);
    if (!index) {
      index = buildModelIndex(this.getBuiltinSpecs(key));
      this.builtinIndexes.set(key, index);
    }
    return index;
  }

  private getSnapshotIndex(snapshot: CachedCatalogSnapshot): ModelIndex {
    let index = this.snapshotIndexes.get(snapshot);
    if (!index) {
      index = buildModelIndex(snapshot.models);
      this.snapshotIndexes.set(snapshot, index);
    }
    return index;
  }

  private async readScope(scopeKey: string): Promise<CachedCatalogSnapshot | undefined> {
    return this.store.read(scopeKey);
  }

  /**
   * Resolves a single model across all 4 layers:
   * 1. builtin -> 2. provider_discovered -> 3. account_discovered -> 4. user_override.
   */
  async resolveModelSpec(
    query: ModelLookupQuery,
    providers: ReadonlyMap<string, CatalogProviderEntry>,
  ): Promise<ResolvedModelSpec> {
    const provider = providers.get(query.providerId);
    const effectiveBaseUrl = query.baseUrlOverride ?? provider?.baseUrl ?? "";

    const providerSnapshot = effectiveBaseUrl
      ? await this.readScope(providerCatalogScopeKey(query.providerId, effectiveBaseUrl))
      : undefined;
    const accountSnapshot =
      query.accountId && effectiveBaseUrl
        ? await this.readScope(accountCatalogScopeKey(query.accountId, query.providerId, effectiveBaseUrl))
        : undefined;

    const builtinIndex = this.getBuiltinIndex(query.providerId);
    const builtinMatch = resolveModelFromIndex(
      builtinIndex,
      query.providerId,
      query.modelId,
      this.familyRules,
    );

    let merged: ModelSpec | undefined =
      builtinMatch.matchKind !== "unknown" ? builtinMatch : undefined;
    let resolvedSource = builtinMatch.source;
    let matchKind = builtinMatch.matchKind;

    const applySnapshot = (
      snapshot: CachedCatalogSnapshot | undefined,
      source: "provider_discovered" | "account_discovered",
    ) => {
      if (!snapshot || snapshot.models.length === 0) return;
      const idx = this.getSnapshotIndex(snapshot);
      const hit = resolveModelFromIndex(idx, query.providerId, query.modelId);
      if (hit.matchKind === "unknown") return;
      merged = mergeModelSpec(merged, { ...hit, source, matchKind: hit.matchKind });
      resolvedSource = source;
      if (matchKind === "unknown" || hit.matchKind === "exact") {
        matchKind = hit.matchKind;
      }
    };

    applySnapshot(providerSnapshot, "provider_discovered");
    applySnapshot(accountSnapshot, "account_discovered");

    const globalUserMatches = this.userOverrides.filter(
      (m) => m.providerId.toLowerCase() === query.providerId.toLowerCase(),
    );
    if (globalUserMatches.length > 0) {
      const userIdx = buildModelIndex(globalUserMatches);
      const hit = resolveModelFromIndex(userIdx, query.providerId, query.modelId);
      if (hit.matchKind !== "unknown") {
        const { interfaces: _interfaces, ...override } = hit;
        merged = mergeModelSpec(merged, { ...override, source: "user_override", matchKind: hit.matchKind });
        resolvedSource = "user_override";
        matchKind = hit.matchKind;
      }
    }

    const profilePatch = query.profile
      ? profileToSpecOverride({
          providerId: query.providerId,
          modelId: query.modelId,
          ...query.profile,
        })
      : undefined;

    if (profilePatch) {
      merged = mergeModelSpec(merged, {
        ...profilePatch,
        source: "user_override",
        matchKind: matchKind === "unknown" ? "exact" : matchKind,
      });
      resolvedSource = "user_override";
      if (matchKind === "unknown") matchKind = "exact";
    }

    if (query.specOverride) {
      const { interfaces: _interfaces, ...override } = query.specOverride as Partial<ModelSpec>;
      merged = mergeModelSpec(merged, {
        ...override,
        providerId: query.providerId,
        modelId: query.modelId,
        source: query.specOverride.source ?? "user_override",
        matchKind: matchKind === "unknown" ? "exact" : matchKind,
      });
      resolvedSource = query.specOverride.source ?? "user_override";
      if (matchKind === "unknown") matchKind = "exact";
    }

    if (!merged) {
      return {
        providerId: query.providerId,
        modelId: query.modelId,
        source: "unknown",
        matchKind: "unknown",
      };
    }

    return {
      ...merged,
      source: resolvedSource,
      matchKind,
    };
  }

  async listModels(
    providers: ReadonlyMap<string, CatalogProviderEntry>,
    options: ListModelsOptions = {},
  ): Promise<ResolvedModelSpec[]> {
    const providerSet = options.providerIds
      ? new Set(options.providerIds.map((id) => id.toLowerCase()))
      : undefined;

    if (providerSet && providerSet.size === 0 && !options.providerId) {
      return [];
    }

    const targetProviders = options.providerId
      ? [providers.get(options.providerId)].filter((p): p is CatalogProviderEntry => Boolean(p))
      : providerSet
        ? [...providers.values()].filter((p) => providerSet.has(p.id.toLowerCase()))
        : [...providers.values()];

    const mergedByKey = new Map<string, ResolvedModelSpec>();

    const upsertLayer = (
      models: readonly ModelSpec[],
      source: ResolvedModelSpec["source"],
    ) => {
      for (const model of models) {
        const key = buildModelKey(model.providerId, model.modelId);
        const existing = mergedByKey.get(key);
        const { interfaces: _interfaces, ...override } = model;
        const next = mergeModelSpec(existing, {
          ...override,
          source,
          matchKind: "exact",
        });
        mergedByKey.set(key, {
          ...next,
          source,
          matchKind: "exact",
        });
      }
    };

    for (const provider of targetProviders) {
      const baseUrl =
        options.providerId && options.baseUrlOverride ? options.baseUrlOverride : provider.baseUrl;

      const builtinForProvider = this.getBuiltinSpecs(provider.id);
      const providerSnap = await this.readScope(providerCatalogScopeKey(provider.id, baseUrl));
      const accountSnap = options.accountId
        ? await this.readScope(accountCatalogScopeKey(options.accountId, provider.id, baseUrl))
        : undefined;

      const localMap = new Map<string, ResolvedModelSpec>();
      const applyLocal = (models: readonly ModelSpec[], source: ResolvedModelSpec["source"]) => {
        for (const model of models) {
          const key = buildModelKey(model.providerId, model.modelId);
          const next = mergeModelSpec(localMap.get(key), {
            ...model,
            source,
            matchKind: "exact",
          });
          localMap.set(key, { ...next, source, matchKind: "exact" });
        }
      };

      applyLocal(builtinForProvider, "builtin");
      if (providerSnap) {
        if (providerSnap.restrictToDiscovered && providerSnap.models.length > 0) {
          const allowed = new Set(providerSnap.models.map((m) => buildModelKey(m.providerId, m.modelId)));
          for (const key of localMap.keys()) {
            if (!allowed.has(key)) localMap.delete(key);
          }
        }
        applyLocal(providerSnap.models, "provider_discovered");
      }
      if (accountSnap) {
        if (accountSnap.restrictToDiscovered && accountSnap.models.length > 0) {
          const allowed = new Set(accountSnap.models.map((m) => buildModelKey(m.providerId, m.modelId)));
          for (const key of localMap.keys()) {
            if (!allowed.has(key)) localMap.delete(key);
          }
        }
        applyLocal(accountSnap.models, "account_discovered");
      }

      for (const [key, spec] of localMap.entries()) {
        mergedByKey.set(key, spec);
      }
    }

    const filterOverrideProvider = (m: ModelSpec) => {
      const pid = m.providerId.toLowerCase();
      if (options.providerId) return pid === options.providerId.toLowerCase();
      if (providerSet) return providerSet.has(pid);
      return true;
    };

    upsertLayer(this.userOverrides.filter(filterOverrideProvider), "user_override");
    if (options.userOverrides) {
      upsertLayer(options.userOverrides.filter(filterOverrideProvider), "user_override");
    }

    return [...mergedByKey.values()];
  }

  async refreshModels(
    providers: ReadonlyMap<string, CatalogProviderEntry>,
    options: RefreshCatalogOptions = {},
  ): Promise<RefreshCatalogResult> {
    options.signal?.throwIfAborted();
    const targetProviders = options.providerIds
      ? options.providerIds
          .map((id) => providers.get(id))
          .filter((p): p is CatalogProviderEntry => Boolean(p))
      : [...providers.values()];

    const refreshedScopes: string[] = [];
    const notModifiedScopes: string[] = [];
    const errors = new Map<string, Error>();

    const refreshOneScope = async (
      provider: CatalogProviderEntry,
      scopeKey: string,
      baseUrl: string,
      token?: string,
    ): Promise<void> => {
      if (!provider.discoverModels) return;

      const existingFlight = this.refreshFlights.get(scopeKey);
      if (existingFlight) {
        await existingFlight;
        return;
      }

      const run = (async () => {
        const cached = await this.store.read(scopeKey);
        if (!options.force && isFresh(cached, this.now(), this.ttlMs)) {
          notModifiedScopes.push(scopeKey);
          return;
        }

        const result = await provider.discoverModels!({
          token,
          baseUrl,
          etag: options.force ? undefined : cached?.etag,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        });

        const checkedAt = this.now();
        if (result.notModified) {
          if (cached) {
            await this.store.write(scopeKey, { ...cached, checkedAt });
          }
          notModifiedScopes.push(scopeKey);
          return;
        }

        await this.store.write(scopeKey, {
          scopeKey,
          ...(result.etag !== undefined ? { etag: result.etag } : {}),
          checkedAt,
          ...(result.restrictToDiscovered ? { restrictToDiscovered: true } : {}),
          models: result.models,
        });
        refreshedScopes.push(scopeKey);
      })();

      const tracked = run.finally(() => {
        if (this.refreshFlights.get(scopeKey) === tracked) {
          this.refreshFlights.delete(scopeKey);
        }
      });
      this.refreshFlights.set(scopeKey, tracked);
      await tracked;
    };

    for (const provider of targetProviders) {
      if (!provider.discoverModels) continue;
      const baseUrl =
        options.providerIds?.length === 1 && options.baseUrlOverride
          ? options.baseUrlOverride
          : provider.baseUrl;

      const scopeKey = options.accountId
        ? accountCatalogScopeKey(options.accountId, provider.id, baseUrl)
        : providerCatalogScopeKey(provider.id, baseUrl);

      try {
        await refreshOneScope(provider, scopeKey, baseUrl, options.token);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        errors.set(scopeKey, err instanceof Error ? err : new Error(String(err)));
      }
    }

    return { refreshedScopes, notModifiedScopes, errors };
  }
}
