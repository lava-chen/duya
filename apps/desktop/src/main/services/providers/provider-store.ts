/**
 * apps/desktop/src/main/services/providers/provider-store.ts
 *
 * Electron main-side provider store. The single facade through which
 * all NEW provider code reads / writes providers. Internally backed by
 * `electron/config/manager.ts` `apiProviders` (legacy schema) so the
 * on-disk format is unchanged.
 *
 * - All NEW code that needs a provider MUST go through this module.
 * - It is the ONLY place in the new path that touches `ApiProvider`.
 * - `migrateLegacyApiProvider` and `toLegacyApiProvider` are used to
 *   translate at the boundary.
 *
 * Round-trip note (per Phase 1 doc-block):
 *   ApiProvider -> LlmProvider -> ApiProvider is lossy on
 *   unknown / forward-compat fields ONLY when those fields are placed
 *   in `options` / `extraEnv` (which we preserve). The reverse path
 *   (LlmProvider -> ApiProvider) maps apiFormat/category back to a
 *   best-effort legacy `providerType`. UI code that needs to display
 *   `providerType` after LlmProvider should call
 *   `toLegacyApiProvider(p).providerType` rather than re-deriving it.
 */

// Logger is required lazily so this file can be unit-tested without
// the electron runtime.
function logInfo(message: string, meta?: unknown) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getLogger } = require('../../logging/logger.js') as { getLogger: () => { info: (m: string, meta?: unknown, component?: string) => void } };
    getLogger().info(message, meta, 'ConfigManager');
  } catch {
    // logger not available in non-electron test env
  }
}
function logError(message: string, err: unknown) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getLogger } = require('../../logging/logger.js') as { getLogger: () => { error: (m: string, err?: Error, meta?: unknown, component?: string) => void } };
    getLogger().error(message, err instanceof Error ? err : new Error(String(err)), undefined, 'ConfigManager');
  } catch {
    // logger not available
  }
}
function logWarn(message: string, meta?: unknown) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getLogger } = require('../../logging/logger.js') as { getLogger: () => { warn: (m: string, meta?: unknown, component?: string) => void } };
    getLogger().warn(message, meta, 'ConfigManager');
  } catch {
    // logger not available in non-electron test env
  }
}
import {
  inferApiFormatFromLegacyProviderType,
  migrateLegacyApiProvider,
  toLegacyApiProvider,
} from '../../../renderer/lib/providers/legacy';
import type { ApiProvider, LlmProvider, ModelCapability, ProviderRuntimeConfig, ProviderHealthStatus } from '../../../renderer/lib/providers/types';
export type { ModelCapability };
import { refreshCodexOAuthIfNeeded } from '@duya/host/provider-management';
import { resolveDataRoot } from '@duya/data/data-paths';
import {
  toRuntimeConfig,
  validateRuntimeConfig,
  allProviderModels,
} from '@duya/ai';
import type { ApiFormat, Model } from '@duya/ai';
import { ModelCatalogStore } from './model-catalog-store';
import { modelSyncService } from '../../../renderer/lib/providers/models/ModelSyncService';
import { providerHealthService } from '../../../renderer/lib/providers/health/ProviderHealthService';
import { findPresetByKey } from '../../../renderer/lib/providers/catalog';
import { validateProvider } from '../../../renderer/lib/providers/domain/ProviderValidation';
import { redactSecrets } from '../../../renderer/lib/providers/domain/ProviderValidation';
import { isMaskedKey } from '../../../renderer/lib/providers/secret';

/** Read interface — implemented by the live store. Tests can substitute. */
export interface ProviderStoreReader {
  readAll(): Record<string, ApiProvider>;
  readOne(id: string): ApiProvider | undefined;
  /** Soft default — the implicit fallback for chat/vision/etc. */
  readDefault(): ApiProvider | undefined;
  /**
   * Persist the soft default provider id so it survives a restart.
   * Optional: readers that don't implement it fall back to persisting
   * only `isActive` on the provider rows (which does NOT survive a
   * restart, since reads derive the default from `model.provider`).
   */
  writeDefault?(id: string | null): boolean;
  /**
   * Soft pointer to the provider used by the memory worker.
   * Optional: readers that don't implement this fall back to
   * `readDefault` in the store.
   */
  readMemory?(): ApiProvider | undefined;
  /** Persist the memory provider id. Optional for the same reason. */
  writeMemory?(id: string | null): boolean;
  /** Read the memory worker model override (null = auto-resolve). */
  readMemoryModel?(): string | null;
  /** Persist the memory worker model override. */
  writeMemoryModel?(model: string | null): boolean;
  writeAll(map: Record<string, ApiProvider>): boolean;
  onChange(cb: () => void): () => void;
}

/**
 * Minimal capability-store interface. The Electron bridge supplies an
 * asynchronous adapter over the authenticated Host API; tests can use a
 * synchronous in-memory fake.
 */
export interface CapabilityStore {
  listByProvider(providerId: string): ModelCapability[] | Promise<ModelCapability[]>;
  getOne(providerId: string, modelId: string): ModelCapability | undefined | Promise<ModelCapability | undefined>;
  upsert(capability: ModelCapability): ModelCapability | Promise<ModelCapability>;
  delete(providerId: string, modelId: string): boolean | Promise<boolean>;
}

/** A `CapabilityStore` that does nothing. Useful as the test default
 *  when capability persistence is not under test. */
export class NoopCapabilityStore implements CapabilityStore {
  listByProvider(): ModelCapability[] {
    return [];
  }
  getOne(): undefined {
    return undefined;
  }
  upsert(c: ModelCapability): ModelCapability {
    return { ...c, updatedAt: Date.now() };
  }
  delete(): boolean {
    return false;
  }
}

/** Default reader backed by the existing ConfigManager. */
export class ProviderStore {
  private reader: ProviderStoreReader;
  private capabilityStore: CapabilityStore;
  /** DB-backed override layer (Plan 334 Phase 4). Wraps `capabilityStore`
   *  and enforces that only `user` / `models-api` overrides are written. */
  private catalogStore: ModelCatalogStore;
  private cache: Map<string, LlmProvider> = new Map();
  /**
   * @deprecated The single-active concept is gone. Use `defaultId` instead.
   * Retained so callers compiled against the old API still type-check
   * during the migration window.
   */
  private activeId: string | undefined;
  /**
   * Soft default provider id. The chat, agent process, vision, gateway,
   * title generation, embedding, and automation subsystems
   * fall back to this id when no explicit per-thread or per-task
   * provider is set. Multiple providers can be configured and used;
   * this is only the implicit fallback. May be undefined.
   */
  private defaultId: string | undefined;
  /**
   * Soft pointer to the provider used by the memory worker (Stage 1
   * extraction + Phase 2 consolidator). When undefined, the store
   * falls back to `defaultId` so the memory worker always has a
   * usable provider as long as a default is configured.
   */
  private memoryId: string | undefined;
  private initialized = false;

  /**
   * @param reader Optional pre-built reader. If omitted, the store
   * uses a lazy default that requires the electron-bound
   * `provider-store-electron` module. Production code paths should
   * inject the reader explicitly via `provider-store-electron.ts`;
   * tests should pass a fake.
   * @param capabilityStore Optional capability persistence. Defaults
   * to a `NoopCapabilityStore` so tests that don't exercise the
   * capability surface still work.
   */
  constructor(reader?: ProviderStoreReader, capabilityStore?: CapabilityStore) {
    if (reader) {
      this.reader = reader;
    } else {
      // Defer require to keep this file free of static electron
      // imports for non-electron test environments.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createDefaultReader } = require('./provider-store-electron.js') as {
        createDefaultReader: () => ProviderStoreReader;
      };
      this.reader = createDefaultReader();
    }
    if (capabilityStore) {
      this.capabilityStore = capabilityStore;
    } else {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require('./provider-store-electron.js') as {
          createDefaultDao?: () => CapabilityStore;
        };
        this.capabilityStore = mod.createDefaultDao
          ? mod.createDefaultDao()
          : new NoopCapabilityStore();
      } catch {
        this.capabilityStore = new NoopCapabilityStore();
      }
    }
    this.catalogStore =
      this.capabilityStore instanceof ModelCatalogStore
        ? this.capabilityStore
        : new ModelCatalogStore(this.capabilityStore);

    // Keep the cache in sync with external config edits (CLI commands,
    // manual edits picked up by the ConfigStore watcher). Without this,
    // the renderer keeps showing the boot-time snapshot and a later save
    // re-persists that stale snapshot over the new on-disk config.
    this.reader.onChange?.(() => {
      try {
        this.migrateAllLegacyProviders();
      } catch (err) {
        logError('ProviderStore reload after config change failed', err);
      }
    });
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  /** Load the legacy apiProviders, migrate to LlmProvider, cache. Idempotent. */
  migrateAllLegacyProviders(): { count: number; activeId?: string; defaultId?: string } {
    const legacy = this.reader.readAll();
    this.cache.clear();
    this.activeId = undefined;
    this.defaultId = this.reader.readDefault()?.id;
    this.memoryId = this.reader.readMemory?.()?.id;
    for (const legacyProvider of Object.values(legacy)) {
      const llm = migrateLegacyApiProvider(legacyProvider);
      this.cache.set(llm.id, llm);
      if (legacyProvider.isActive) this.activeId = legacyProvider.id;
    }
    // Fallback for direct callers (e.g. unit tests) that populate
    // `isActive: true` but never went through the boot-time
    // `migrateMultiProviderV1`. If the reader has no default set,
    // inherit from the legacy `isActive` flag. Production code paths
    // always run the boot migration first, so this branch is a no-op
    // outside of tests.
    if (!this.defaultId && this.activeId && this.cache.has(this.activeId)) {
      this.defaultId = this.activeId;
    }
    // If the configured default was deleted, drop it.
    if (this.defaultId && !this.cache.has(this.defaultId)) {
      this.defaultId = undefined;
    }
    this.initialized = true;
    return {
      count: this.cache.size,
      activeId: this.activeId,
      defaultId: this.defaultId,
    };
  }

  /** Returns the cached migrated providers, lazily migrating. */
  private ensureInitialized(): void {
    if (!this.initialized) this.migrateAllLegacyProviders();
  }

  // ===========================================================================
  // Read (LlmProvider)
  // ===========================================================================

  listLlmProviders(): LlmProvider[] {
    this.ensureInitialized();
    return Array.from(this.cache.values()).sort(
      (a, b) => a.meta.sortIndex - b.meta.sortIndex,
    );
  }

  getLlmProvider(id: string): LlmProvider | undefined {
    this.ensureInitialized();
    return this.cache.get(id);
  }

  /**
   * @deprecated Use getDefaultLlmProvider. The single-active concept is gone;
   * this returns the soft default for backward compatibility.
   */
  getActiveLlmProvider(): LlmProvider | undefined {
    return this.getDefaultLlmProvider();
  }

  getDefaultLlmProvider(): LlmProvider | undefined {
    this.ensureInitialized();
    if (!this.defaultId) return undefined;
    return this.cache.get(this.defaultId);
  }

  // ===========================================================================
  // Write (LlmProvider)
  // ===========================================================================

  upsertLlmProvider(provider: LlmProvider): { ok: true } | { ok: false; code: string; message: string } {
    this.ensureInitialized();
    // Plan 209: defense in depth. Even though the renderer is
    // supposed to never send a masked value as `auth.apiKey`, the
    // earlier version of the code (pre-Plan 209) would happily
    // persist it. We reject it here so a renderer bug cannot
    // silently destroy a user's credential. The error code is
    // stable: `'masked_key'`.
    if (provider.auth?.apiKey !== undefined && isMaskedKey(provider.auth.apiKey)) {
      const msg = 'apiKey looks like a masked placeholder; refusing to persist';
      logError('ProviderStore.upsertLlmProvider rejected masked apiKey', { id: provider.id });
      return { ok: false, code: 'masked_key', message: msg };
    }
    // Plan 209 / Fix-up: when the caller sends an `auth` whose
    // `apiKey` is undefined (i.e. the user did not retype the key
    // on edit), preserve the existing on-disk apiKey. Otherwise
    // the renderer-side `sharedMeta.auth = { type: 'api-key' }`
    // would have an empty `apiKey` field, `validateAuth` would
    // fail with `auth.missingApiKey`, and the entire upsert —
    // including `enabled_models` — would be silently dropped.
    //
    // We only merge the existing apiKey when the auth type
    // still expects one (api-key / bearer). A caller setting
    // `auth.type = 'none'` is explicitly clearing the credential
    // and we must honor that.
    if (
      provider.auth &&
      provider.auth.apiKey === undefined &&
      (provider.auth.type === 'api-key' || provider.auth.type === 'bearer')
    ) {
      const existing = this.cache.get(provider.id);
      if (existing && existing.auth?.apiKey) {
        provider = {
          ...provider,
          auth: { ...provider.auth, apiKey: existing.auth.apiKey },
        };
      }
    }
    const result = validateProvider(provider);
    if (!result.ok) {
      return { ok: false, code: result.code ?? 'invalid', message: result.message ?? 'invalid' };
    }
    provider.meta.updatedAt = Date.now();
    this.cache.set(provider.id, provider);
    try {
      this.persist();
    } catch (err) {
      logError('ProviderStore.upsertLlmProvider persist failed', err);
      return {
        ok: false,
        code: 'persist_failed',
        message: 'Provider saved in memory but writing to config.toml failed. Check the app log and retry.',
      };
    }
    return { ok: true };
  }

  deleteLlmProvider(id: string): boolean {
    this.ensureInitialized();
    if (!this.cache.has(id)) return false;
    this.cache.delete(id);
    if (this.activeId === id) this.activeId = undefined;
    if (this.defaultId === id) {
      this.defaultId = undefined;
      this.reader.writeDefault?.(null);
    }
    this.persist();
    return true;
  }

  /**
   * Set (or clear) the soft default provider. The default is the
   * implicit fallback used by chat/vision/gateway/etc when no explicit
   * per-thread or per-task provider is set. Multiple providers remain
   * usable in parallel — setting the default does NOT lock the others.
   *
   * Pass `null` to clear the default.
   */
  setDefaultLlmProvider(id: string | null): boolean {
    this.ensureInitialized();
    if (id !== null && !this.cache.has(id)) return false;
    this.defaultId = id ?? undefined;
    // Persist the default pointer (`model.provider`) so it survives a
    // restart. `migrateAllLegacyProviders` derives `defaultId` from
    // `readDefault()` → `model.provider` on boot, so without this write
    // a runtime default would silently revert after an app restart.
    this.reader.writeDefault?.(this.defaultId ?? null);
    // Keep `activeId` in sync so the legacy bridge still has a single
    // owner for the `ApiProvider.isActive` round-trip. After the legacy
    // `isActive` is removed (Task 15) this assignment is harmless.
    this.activeId = this.defaultId;
    // Reflect on the cached providers so the renderer DTO mapper can
    // still surface the `'active'` tag during the migration window.
    for (const [pid, p] of this.cache) {
      const tags = new Set(p.meta.tags ?? []);
      if (pid === this.defaultId) tags.add('active');
      else tags.delete('active');
      p.meta.tags = Array.from(tags);
    }
    this.persist();
    return true;
  }

  /**
   * Returns the provider dedicated to the memory worker. Falls back to
   * the default provider when `memoryId` is unset or points to a
   * missing provider, so the memory worker always has a usable
   * provider as long as a default is configured.
   */
  getMemoryLlmProvider(): LlmProvider | undefined {
    this.ensureInitialized();
    if (this.memoryId && this.cache.has(this.memoryId)) {
      return this.cache.get(this.memoryId);
    }
    return this.getDefaultLlmProvider();
  }

  /**
   * Set (or clear) the memory worker provider. Pass `null` to clear
   * and fall back to the default provider.
   */
  setMemoryLlmProvider(id: string | null): boolean {
    this.ensureInitialized();
    if (id !== null && !this.cache.has(id)) return false;
    this.memoryId = id ?? undefined;
    // Persist via the reader when it supports memory writes.
    if (this.reader.writeMemory) {
      this.reader.writeMemory(this.memoryId ?? null);
    }
    return true;
  }

  /** Returns the memory worker model override, or null for auto-resolve. */
  getMemoryModel(): string | null {
    this.ensureInitialized();
    return this.reader.readMemoryModel?.() ?? null;
  }

  /** Set (or clear) the memory worker model override. */
  setMemoryModel(model: string | null): boolean {
    this.ensureInitialized();
    if (this.reader.writeMemoryModel) {
      return this.reader.writeMemoryModel(model);
    }
    return false;
  }

  // ===========================================================================
  // Runtime config (used by agent runtime)
  // ===========================================================================

  /**
   * Build the `ProviderRuntimeConfig` for the active provider, given a
   * `modelId`. This is the single source of truth for "what config does
   * the agent runtime receive?".
   *
   * Returns null if there is no active provider, OR if validation fails.
   * Caller is responsible for surfacing a clear error.
   *
   * Secret redaction: secrets are NEVER written to logs. Validation
   * errors are run through `redactSecrets()` before being returned.
   */
  async getActiveProviderRuntimeConfig(
    modelId: string,
    capabilities?: ModelCapability,
  ): Promise<ProviderRuntimeConfig | { error: string; code: string }> {
    this.ensureInitialized();
    const active = this.getActiveLlmProvider();
    if (!active) {
      return { error: 'no active provider', code: 'runtime.noActiveProvider' };
    }
    if (!modelId) {
      return { error: 'modelId required', code: 'runtime.missingModel' };
    }
    // Plan 334 Phase 4 / plan 522: when the caller did not pass
    // capabilities, resolve the merged capability (config marker > DB
    // override > @duya/ai catalog baseline) instead of reading the DB
    // override row alone. The DB-only lookup dropped the catalog window
    // for providers without an override row (e.g. deepseek) and forced
    // the agent's 200K compaction fallback.
    const resolved =
      capabilities ?? await this.resolveRuntimeCapability(active.id, modelId);
    const cfg = toRuntimeConfig(active, { modelId, capabilities: resolved });
    const v = validateRuntimeConfig(cfg);
    if (!v.ok) {
      return {
        error: redactSecrets(v.message ?? 'invalid runtime config'),
        code: v.code ?? 'runtime.invalid',
      };
    }
    return cfg;
  }

  /**
   * Get a runtime config for a specific (providerId, modelId) pair.
   * Used for title-generation / gateway sub-models.
   */
  async getProviderRuntimeConfig(
    providerId: string,
    modelId: string,
    capabilities?: ModelCapability,
  ): Promise<ProviderRuntimeConfig | { error: string; code: string }> {
    this.ensureInitialized();
    const p = this.getLlmProvider(providerId);
    if (!p) return { error: `provider ${providerId} not found`, code: 'provider.notFound' };
    if (!modelId) return { error: 'modelId required', code: 'runtime.missingModel' };
    // Plan 334 Phase 4 / plan 522: fall back to the merged capability
    // resolver (config marker > DB override > catalog baseline) when the
    // caller did not pass capabilities explicitly.
    const resolved =
      capabilities ?? await this.resolveRuntimeCapability(providerId, modelId);
    let providerForRuntime = p;
    if (
      p.id === 'openai-codex' ||
      p.auth.type === 'oauth' ||
      /^https:\/\/chatgpt\.com\/backend-api(\/|$)/i.test(p.endpoints.baseUrl)
    ) {
      try {
        const refreshed = await refreshCodexOAuthIfNeeded(resolveDataRoot(), providerId);
        if (refreshed) {
          providerForRuntime = {
            ...p,
            apiFormat: 'openai-responses',
            auth: { ...p.auth, apiKey: refreshed.accessToken, accessToken: refreshed.accessToken },
            headers: {
              ...(p.headers ?? {}),
              ...(refreshed.accountId ? { 'chatgpt-account-id': refreshed.accountId } : {}),
            },
          };
        }
      } catch {
        // Refresh failed; fall back to stored token so the request can still surface the upstream error.
      }
    }
    const cfg = toRuntimeConfig(providerForRuntime, { modelId, capabilities: resolved });
    const v = validateRuntimeConfig(cfg);
    if (!v.ok) {
      return {
        error: redactSecrets(v.message ?? 'invalid runtime config'),
        code: v.code ?? 'runtime.invalid',
      };
    }
    return cfg;
  }

  // ===========================================================================
  // Health & model sync (Electron side)
  // ===========================================================================

  /**
   * Run a smoke test against the provider. Returns a sanitized
   * `ProviderHealthStatus`. Never writes the apiKey to logs.
   *
   * `presetKey` is best-effort; if not given, we discover from the
   * provider's `meta.tags` (any tag that matches a preset key) or fall
   * back to the openai-compatible probe.
   */
  async testProvider(
    providerId: string,
    presetKey?: string,
  ): Promise<ProviderHealthStatus> {
    this.ensureInitialized();
    const provider = this.getLlmProvider(providerId);
    if (!provider) {
      return {
        providerId,
        ok: false,
        checkedAt: Date.now(),
        errorKind: 'invalid_config',
        message: 'provider not found',
      };
    }
    // Discover the preset: explicit > meta.tags[0] matching > undefined.
    let discoveredKey = presetKey;
    if (!discoveredKey) {
      const tag = provider.meta.tags?.find((t) => Boolean(findPresetByKey(t)));
      if (tag) discoveredKey = tag;
    }
    return providerHealthService.testProvider(provider, discoveredKey);
  }

  async testModel(
    providerId: string,
    modelId: string,
  ): Promise<ProviderHealthStatus> {
    this.ensureInitialized();
    const provider = this.getLlmProvider(providerId);
    if (!provider) {
      return {
        providerId,
        ok: false,
        checkedAt: Date.now(),
        errorKind: 'invalid_config',
        message: 'provider not found',
      };
    }
    return providerHealthService.testModel(provider, modelId);
  }

  /** Sync a provider's model list. The result is also written to the
   *  model_capability service (renderer) and returned to the caller.
   */
  async syncProviderModels(
    providerId: string,
    presetKey?: string,
  ): Promise<{ ok: boolean; models: ModelCapability[]; source: string; message?: string }> {
    this.ensureInitialized();
    const provider = this.getLlmProvider(providerId);
    if (!provider) {
      return { ok: false, models: [], source: 'error', message: 'provider not found' };
    }
    const result = await modelSyncService.syncProviderModels(provider, presetKey);
    // Plan 334 Phase 4: persist runtime-discovered models as `models-api`
    // override rows so the DB holds the user/runtime-only override layer
    // (never the built-in preset baseline). Skip when empty or no DB.
    if (result.ok && result.models.length > 0) {
      for (const m of result.models) {
        await this.catalogStore.upsertOverride({
          ...m,
          providerId,
          source: 'models-api',
          updatedAt: Date.now(),
        });
      }
    }
    return {
      ok: result.ok,
      models: result.models,
      source: result.source,
      message: result.message ? redactSecrets(result.message) : undefined,
    };
  }

  // ===========================================================================
  // ModelCapability helpers
  // ===========================================================================

  /**
   * Phase 3: persist a `ModelCapability` record. The capability is
   * stored in the Host-owned SQLite `provider_model_capabilities` table
   * (schema migration in `packages/data/src/main-schema.ts`).
   *
   * The record is keyed on `(provider_id, model_id)`. The user's
   * `source = 'user'` always wins over `preset` / `models-api`.
   */
  async upsertModelCapability(
    capability: ModelCapability,
  ): Promise<{ ok: true; capability: ModelCapability }> {
    // Route through the override layer so a `preset` source is coerced to
    // `user` (the built-in baseline lives in @duya/ai, never in the DB).
    const stored = await this.catalogStore.upsertOverride(capability);
    return { ok: true, capability: stored };
  }

  async listModelCapabilities(providerId: string): Promise<ModelCapability[]> {
    return await this.capabilityStore.listByProvider(providerId);
  }

  /**
   * Plan 334 Phase 4: merge the built-in baseline (from `@duya/ai`
   * `allProviderModels`) with the DB override rows for a provider. DB
   * rows (user / models-api) win over the built-in baseline on a per-model
   * basis. The merged result is display-only — it is never persisted.
   *
   * The baseline is matched by `model.providerId === provider.id` first
   * (built-in providers), falling back to a `apiFormat` match for custom
   * providers that share a protocol with a built-in family.
   */
  async listModelCapabilitiesMerged(providerId: string): Promise<ModelCapability[]> {
    this.ensureInitialized();
    const provider = this.getLlmProvider(providerId);
    const overrides = await this.capabilityStore.listByProvider(providerId);
    if (!provider) return overrides;

    const apiFormat = provider.apiFormat;
    let baselineModels = allProviderModels.filter(
      (m) => m.providerId === provider.id,
    );
    if (baselineModels.length === 0) {
      baselineModels = allProviderModels.filter((m) => m.api === apiFormat);
    }

    const merged = new Map<string, ModelCapability>();
    for (const m of baselineModels) {
      merged.set(m.id, modelToCapability(providerId, m, apiFormat));
    }
    // DB override rows win over the built-in baseline.
    for (const o of overrides) {
      merged.set(o.modelId, o);
    }
    return Array.from(merged.values()).sort((a, b) =>
      a.modelId.localeCompare(b.modelId),
    );
  }

  async getModelCapability(
    providerId: string,
    modelId: string,
  ): Promise<ModelCapability | undefined> {
    return await this.capabilityStore.getOne(providerId, modelId);
  }

  /**
   * Resolve the effective capability for a model at runtime, merging
   * every layer the app understands so the context window shown in the
   * edit page actually reaches the session agent:
   *   1. config.toml `options.model_context[modelId]` — the explicit
   *      1M marker the edit page writes (highest priority).
   *   2. DB override row (`provider_model_capabilities`) — user-set
   *      context windows from older flows / model sync.
   *   3. built-in `@duya/ai` baseline (`allProviderModels`) — e.g. the
   *      1M declared for a 1M-variant model.
   * Returns undefined only when no layer has a row for the model.
   *
   * This is the source `agent-communicator` (and the renderer's
   * `provider:getModelCapability`) should use to attach
   * `modelCapabilities` to the runtime config.
   */
  async resolveRuntimeCapability(
    providerId: string,
    modelId: string,
  ): Promise<ModelCapability | undefined> {
    this.ensureInitialized();
    const provider = this.getLlmProvider(providerId);
    const apiFormat = provider?.apiFormat;
    const dbCap = await this.capabilityStore.getOne(providerId, modelId);

    // Built-in baseline (matched by providerId first, then apiFormat
    // for custom providers that share a protocol with a built-in family).
    let baselineCap: ModelCapability | undefined;
    if (apiFormat) {
      const builtIn =
        allProviderModels.find(
          (m) => m.providerId === providerId && m.id === modelId,
        ) ??
        allProviderModels.find((m) => m.api === apiFormat && m.id === modelId);
      if (builtIn) {
        baselineCap = modelToCapability(providerId, builtIn, apiFormat);
      }
    }

    // Config marker wins for the context window.
    const opts = provider?.options as Record<string, unknown> | undefined;
    const ctxFromConfig = opts?.model_context as
      | Record<string, number>
      | undefined;
    const configCtx =
      ctxFromConfig && typeof ctxFromConfig[modelId] === 'number'
        ? ctxFromConfig[modelId]
        : undefined;

    if (configCtx !== undefined && configCtx > 0) {
      const merged: ModelCapability = {
        ...(dbCap ??
          baselineCap ?? {
            providerId,
            modelId,
            source: 'user' as const,
            updatedAt: 0,
          }),
        contextWindow: configCtx,
        source: 'user',
        updatedAt: Date.now(),
      };
      logInfo('capability resolved from config marker', {
        providerId,
        modelId,
        contextWindow: configCtx,
        source: 'config',
      });
      return merged;
    }
    // DB override (may carry contextWindow or other caps).
    if (dbCap) {
      logInfo('capability resolved from DB override', {
        providerId,
        modelId,
        contextWindow: dbCap.contextWindow,
        source: 'db',
      });
      return dbCap;
    }
    if (baselineCap) {
      logInfo('capability resolved from built-in baseline', {
        providerId,
        modelId,
        contextWindow: baselineCap.contextWindow,
        source: 'preset',
      });
      return baselineCap;
    }
    // Plan 517 R1: all three layers missed. DuyaAgent will fall back to
    // DEFAULT_CONTEXT_WINDOW = 200_000. Emit a WARN so users can grep
    // app.log and add `[options].model_context[modelId] = N` in config.toml
    // or a DB override row to recover the real window.
    logWarn(
      'compaction contextWindow fallback to 200000 — no capability resolved. ' +
        'Add [options].model_context[modelId] = N in config.toml or set a DB override ' +
        'via provider:updateModelCapability to override the 200K fallback.',
      { providerId, modelId, apiFormat },
    );
    return undefined;
  }

  async deleteModelCapability(providerId: string, modelId: string): Promise<boolean> {
    return await this.capabilityStore.delete(providerId, modelId);
  }

  // ===========================================================================
  // Internal: persist migrated state back to legacy store
  // ===========================================================================

  private persist(): void {
    const map: Record<string, ApiProvider> = {};
    for (const p of this.cache.values()) {
      const legacy = toLegacyApiProvider(p);
      // Keep `isActive` derived from `defaultId` so the legacy on-disk
      // format stays consistent. The renderer DTO mapper reads `isDefault`
      // from the new code path; the legacy `isActive` field is only used
      // by the migration (multi-provider-v1) and any pre-existing readers.
      legacy.isActive = p.id === this.defaultId;
      map[p.id] = legacy;
    }
    // Throws on failure so callers can surface the error instead of
    // silently reporting success while config.toml never changed.
    const ok = this.reader.writeAll(map);
    if (!ok) {
      throw new Error('ProviderStore: failed to persist providers to config.toml');
    }
    logInfo('ProviderStore.persist', {
      count: Object.keys(map).length,
      default: this.defaultId,
    });
  }
}

/**
 * Convert a built-in `@duya/ai` `Model` into a display-only
 * `ModelCapability` row (source `preset`). Never persisted — it is only
 * used to build the merged view in `listModelCapabilitiesMerged`.
 */
function modelToCapability(
  providerId: string,
  model: Model,
  apiFormat: ApiFormat,
): ModelCapability {
  const c: ModelCapability = {
    providerId,
    modelId: model.id,
    displayName: model.name,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    supportsVision: model.input.includes('image'),
    supportsReasoning: model.reasoning,
    source: 'preset',
    updatedAt: 0,
  };
  if (model.cost) {
    c.pricing = {
      inputPerMillion: model.cost.input,
      outputPerMillion: model.cost.output,
      ...(model.cost.cacheRead != null
        ? { cacheReadPerMillion: model.cost.cacheRead }
        : {}),
      ...(model.cost.cacheWrite != null
        ? { cacheWritePerMillion: model.cost.cacheWrite }
        : {}),
    };
  }
  return c;
}

// =============================================================================
// Singleton
// =============================================================================

// =============================================================================
// Singleton — moved to `provider-store-electron.ts` to keep this file
// free of `electron` imports (for testing).
// =============================================================================
