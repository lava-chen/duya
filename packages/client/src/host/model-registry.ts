import { createHash } from "node:crypto";
import {
  builtinProviders,
  ModelRuntime,
  providerCatalogScopeKey,
  type AuthAccountMeta,
  type ListAvailableModelsOptions,
  type ListModelsOptions,
  type ModelLookupQuery,
  type ModelProfile,
  type ModelRuntimeRefreshOptions,
  type ModelSpec,
  type ProviderDefinition,
  type RefreshCatalogResult,
  type ResolvedModelSpec,
} from "@duya/ai";
import type { AccountStore, OAuthInteractionDriver } from "@duya/ai/auth";
import { FileAccountStore } from "./account-store.js";
import { FileCatalogCacheStore } from "./catalog-cache.js";
import {
  defaultDataDir,
  loadRegisteredProfiles,
  saveRegisteredProfiles,
  type RegisteredModelProfile,
} from "./config.js";

export interface HostModelRegistryOptions {
  dataDir?: string;
  accountStore?: AccountStore;
  providers?: readonly ProviderDefinition[];
  userOverrides?: readonly ModelSpec[];
  catalogTtlMs?: number;
}

export interface RegisterModelInput {
  providerId: string;
  modelId: string;
  profileId?: string;
  accountId?: string;
  baseUrlOverride?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputMicrosUsdPerMTok?: number;
  outputMicrosUsdPerMTok?: number;
}

export interface RegisterModelResult {
  profile: ModelProfile;
  spec: ResolvedModelSpec;
  profiles: RegisteredModelProfile[];
}

export interface HostLoginResult {
  meta: AuthAccountMeta;
  refresh?: RefreshCatalogResult;
}

const KEYLESS_PROVIDERS = new Set(["ollama"]);

/**
 * Host-side model auth, catalog discovery, and profile registration facade.
 * Wraps `ModelRuntime` + `FileAccountStore` + `FileCatalogCacheStore` + `models.json`.
 */
export class HostModelRegistryService {
  readonly dataDir: string;
  readonly runtime: ModelRuntime;
  private readonly accountStore: AccountStore;
  private readonly catalogStore: FileCatalogCacheStore;

  constructor(options: HostModelRegistryOptions = {}) {
    this.dataDir = options.dataDir ?? defaultDataDir();
    this.accountStore = options.accountStore ?? new FileAccountStore(this.dataDir);
    this.catalogStore = new FileCatalogCacheStore(this.dataDir);
    this.runtime = new ModelRuntime(
      this.accountStore,
      options.providers ?? builtinProviders,
      {
        catalogStore: this.catalogStore,
        userOverrides: options.userOverrides,
        catalogTtlMs: options.catalogTtlMs,
      },
    );
  }

  listProviders(): ProviderDefinition[] {
    return this.runtime.listProviders();
  }

  listAccounts(): Promise<AuthAccountMeta[]> {
    return this.runtime.listAccounts();
  }

  listModels(options?: ListModelsOptions): Promise<ResolvedModelSpec[]> {
    return this.runtime.listModels(options);
  }

  private async extraReadyProviderIds(): Promise<string[]> {
    const extra = new Set<string>();
    const registered = loadRegisteredProfiles(this.dataDir);
    for (const entry of registered) {
      if ("accountId" in entry) {
        if (KEYLESS_PROVIDERS.has(entry.providerId)) extra.add(entry.providerId);
      } else if (entry.apiKey) {
        extra.add(entry.protocol === "anthropic" ? "anthropic" : "openai");
      }
    }
    for (const provider of this.runtime.listProviders()) {
      if (!KEYLESS_PROVIDERS.has(provider.id) || extra.has(provider.id)) continue;
      const snap = await this.catalogStore.read(
        providerCatalogScopeKey(provider.id, provider.baseUrl),
      );
      if (snap && snap.models.length > 0) {
        extra.add(provider.id);
      }
    }
    return [...extra];
  }

  async listReadyProviderIds(): Promise<string[]> {
    const accounts = await this.runtime.listReadyAccounts();
    const extra = await this.extraReadyProviderIds();
    return [...new Set([...accounts.map((a) => a.providerId), ...extra])];
  }

  async listAvailableModels(
    options: ListAvailableModelsOptions = {},
  ): Promise<ResolvedModelSpec[]> {
    const extra = await this.extraReadyProviderIds();
    const includeProviderIds = [
      ...new Set([...extra, ...(options.includeProviderIds ?? [])]),
    ];
    return this.runtime.listAvailableModels({
      ...options,
      includeProviderIds,
    });
  }

  async refreshAvailableModels(options: {
    providerId?: string;
    force?: boolean;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {}): Promise<RefreshCatalogResult> {
    const readyAccounts = await this.runtime.listReadyAccounts();
    const targetAccounts = options.providerId
      ? readyAccounts.filter((a) => a.providerId === options.providerId)
      : readyAccounts;

    const refreshedScopes: string[] = [];
    const notModifiedScopes: string[] = [];
    const errors = new Map<string, Error>();

    for (const acc of targetAccounts) {
      const res = await this.runtime.refreshModels({
        providerIds: [acc.providerId],
        accountId: acc.accountId,
        force: options.force,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
      refreshedScopes.push(...res.refreshedScopes);
      notModifiedScopes.push(...res.notModifiedScopes);
      for (const [k, v] of res.errors.entries()) errors.set(k, v);
    }

    if (targetAccounts.length === 0 && options.providerId) {
      return this.runtime.refreshModels({
        providerIds: [options.providerId],
        force: options.force,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
    }

    return { refreshedScopes, notModifiedScopes, errors };
  }

  resolveModelSpec(query: ModelProfile | ModelLookupQuery): Promise<ResolvedModelSpec> {
    return this.runtime.resolveModelSpec(query);
  }

  refreshModels(options?: ModelRuntimeRefreshOptions): Promise<RefreshCatalogResult> {
    return this.runtime.refreshModels(options);
  }

  listRegisteredProfiles(): RegisteredModelProfile[] {
    return loadRegisteredProfiles(this.dataDir);
  }

  async loginOAuth(options: {
    providerId: string;
    accountId?: string;
    label?: string;
    driver: OAuthInteractionDriver;
    callbackUrl?: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  }): Promise<HostLoginResult> {
    const accountId = options.accountId ?? options.providerId;
    const label = options.label ?? `${options.providerId} OAuth`;
    const meta = await this.runtime.login(
      accountId,
      options.providerId,
      label,
      options.driver,
      options.callbackUrl,
      options.signal,
    );
    let refresh: RefreshCatalogResult | undefined;
    try {
      refresh = await this.runtime.refreshModels({
        providerIds: [options.providerId],
        accountId,
        force: true,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
    } catch {
      // Discovery failure must not undo a successful login.
    }
    return { meta, ...(refresh ? { refresh } : {}) };
  }

  async loginApiKey(options: {
    providerId: string;
    apiKey: string;
    accountId?: string;
    label?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  }): Promise<HostLoginResult> {
    const accountId = options.accountId ?? options.providerId;
    const label = options.label ?? `${options.providerId} API Key`;
    const meta = await this.runtime.loginApiKey(
      accountId,
      options.providerId,
      label,
      options.apiKey,
    );
    let refresh: RefreshCatalogResult | undefined;
    try {
      refresh = await this.runtime.refreshModels({
        providerIds: [options.providerId],
        accountId,
        force: true,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
    } catch {
      // Best-effort discovery after key registration.
    }
    return { meta, ...(refresh ? { refresh } : {}) };
  }

  logout(accountId: string): Promise<void> {
    return this.runtime.logout(accountId);
  }

  async saveCatalogSelection(providerId: string, modelId: string): Promise<ModelProfile> {
    const provider = this.runtime.listProviders().find(item => item.id === providerId);
    if (!provider?.baseUrl || providerId === "openai-compatible") {
      throw new Error(`Select a saved profile with an endpoint for ${providerId}.`);
    }
    const ready = (await this.runtime.listReadyAccounts()).filter(account => account.providerId === providerId);
    // Prefer the standard /login account. Do not silently pick between named accounts.
    const account = ready.find(item => item.accountId === providerId) ?? (ready.length === 1 ? ready[0] : undefined);
    if (!account) {
      throw new Error(ready.length > 1
        ? `Multiple accounts for ${providerId}. Select a saved profile for the account you want.`
        : `No usable account for ${providerId}. Configure it through /login first.`);
    }
    const available = await this.runtime.listModels({ providerId, accountId: account.accountId });
    if (!available.some(model => model.providerId === providerId && model.modelId === modelId)) {
      throw new Error(`Model ${providerId}:${modelId} is no longer in this account's catalog. Refresh the picker.`);
    }
    const key = createHash("sha256").update(JSON.stringify([providerId, modelId, account.accountId])).digest("hex");
    const profile = { id: `catalog-${key}`, providerId, modelId, accountId: account.accountId, selectionOnly: true as const };
    const registered = this.listRegisteredProfiles();
    const prior = registered.find(item => item.id === profile.id);
    if (prior) {
      if (!("selectionOnly" in prior) || !prior.selectionOnly || prior.accountId !== profile.accountId ||
          prior.providerId !== providerId || prior.modelId !== modelId) {
        throw new Error("Catalog profile ID conflicts with an existing profile");
      }
      return prior;
    }
    saveRegisteredProfiles(this.dataDir, [...registered, profile]);
    return profile;
  }

  async registerModel(input: RegisterModelInput): Promise<RegisterModelResult> {
    const provider = this.runtime.listProviders().find((p) => p.id === input.providerId);
    if (!provider) {
      throw new Error(`Unknown model provider: ${input.providerId}`);
    }

    let accountId = input.accountId;
    if (!accountId) {
      const accounts = await this.listAccounts();
      const matched = accounts.find((a) => a.providerId === input.providerId);
      if (matched) {
        accountId = matched.accountId;
      } else if (KEYLESS_PROVIDERS.has(input.providerId)) {
        accountId = input.providerId;
      } else {
        throw new Error(
          `No account configured for ${input.providerId}. Run /login ${input.providerId} first.`,
        );
      }
    }

    const profileId =
      input.profileId?.trim() || `${input.providerId}:${input.modelId}`;

    const profile: ModelProfile = {
      id: profileId,
      providerId: input.providerId,
      modelId: input.modelId,
      accountId,
      ...(input.baseUrlOverride ? { baseUrlOverride: input.baseUrlOverride } : {}),
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
      ...(input.inputMicrosUsdPerMTok !== undefined
        ? { inputMicrosUsdPerMTok: input.inputMicrosUsdPerMTok }
        : {}),
      ...(input.outputMicrosUsdPerMTok !== undefined
        ? { outputMicrosUsdPerMTok: input.outputMicrosUsdPerMTok }
        : {}),
    };

    const spec = await this.runtime.resolveModelSpec(profile);
    const existing = loadRegisteredProfiles(this.dataDir);
    const next = existing.filter((item) => item.id !== profile.id);
    next.push(profile);
    saveRegisteredProfiles(this.dataDir, next);

    return { profile, spec, profiles: next };
  }
}
