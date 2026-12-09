import type { AuthAccountMeta, ProviderDefinition, ResolvedModelSpec } from "@duya/ai";
import type { OAuthInteractionDriver } from "@duya/ai/auth";
import {
  createLoopbackOAuthDriver,
  HostModelCatalogService,
  HostModelRegistryService,
  formatModelProfileLabel,
} from "@duya/client/host";

export interface TuiModelOption extends ResolvedModelSpec {
  readonly profileId?: string;
  readonly profileIssue?: string;
  readonly catalogSelection?: boolean;
}

export interface TuiModelProfile {
  id: string;
  protocol: string;
  upstreamModel: string;
}

export interface ModelServiceOptions {
  profiles?: TuiModelProfile[];
  catalog?: HostModelCatalogService;
  registry?: HostModelRegistryService;
  oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;
}

/**
 * Manages TUI provider/account auth state, model catalog queries, and profile registration.
 */
export class ModelService {
  private profiles: TuiModelProfile[];
  private readonly bootProfiles: TuiModelProfile[];
  private readonly catalog?: HostModelCatalogService;
  readonly registry: HostModelRegistryService;
  private readonly oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;

  private modelList: TuiModelOption[] = [];
  private loadedModels: TuiModelOption[] = [];
  private providerList: ProviderDefinition[] = [];
  private accountList: AuthAccountMeta[] = [];

  constructor(options: ModelServiceOptions = {}) {
    this.bootProfiles = [...(options.profiles ?? [])];
    this.profiles = this.bootProfiles;
    this.catalog = options.catalog;
    this.registry = options.registry ?? new HostModelRegistryService();
    this.oauthDriverFactory = options.oauthDriverFactory;
    this.refreshProfiles();
  }

  getProfiles(): readonly TuiModelProfile[] {
    return this.profiles;
  }

  refreshProfiles() {
    const registered = this.registry.listRegisteredProfiles();
    const disk = registered.map(profile => ({ id: profile.id, ...formatModelProfileLabel(profile) }));
    const fallback = this.bootProfiles.find(profile => profile.id === "default");
    this.profiles = disk.length === 0 ? this.bootProfiles
      : fallback && !disk.some(profile => profile.id === "default") ? [fallback, ...disk] : disk;
    return registered;
  }

  getModels(): readonly TuiModelOption[] {
    return this.modelList;
  }

  getProviders(): readonly ProviderDefinition[] {
    return this.providerList;
  }

  getAccounts(): readonly AuthAccountMeta[] {
    return this.accountList;
  }

  private catalogSource(): HostModelCatalogService | HostModelRegistryService {
    return this.catalog ?? this.registry;
  }

  async loadProviders(): Promise<void> {
    this.providerList = this.registry.listProviders();
    this.accountList = await this.registry.listAccounts();
  }

  async loadModels(
    filter = "",
    scope: "ready" | "all" = "ready",
  ): Promise<TuiModelOption[]> {
    const catalog =
      scope === "ready"
        ? await this.registry.listAvailableModels()
        : await this.catalogSource().listModels();
    const registered = this.refreshProfiles();
    const readyAccounts = await this.registry.runtime.listReadyAccounts();
    const accounts = new Map(readyAccounts.map(account => [account.accountId, account]));
    const configuredEndpoints = new Set(this.registry.listProviders()
      .filter(provider => provider.baseUrl && provider.id !== "openai-compatible").map(provider => provider.id));
    const canSelect = (providerId: string) => {
      if (!configuredEndpoints.has(providerId)) return false;
      const matching = readyAccounts.filter(account => account.providerId === providerId);
      return matching.length === 1 || matching.some(a => a.accountId === providerId);
    };
    const saved = await Promise.all(this.getProfiles().map(async ({ id, protocol, upstreamModel }): Promise<TuiModelOption> => {
      const profile = registered.find(item => item.id === id);
      const query = profile && "accountId" in profile ? profile : { providerId: protocol, modelId: upstreamModel };
      const account = profile && "accountId" in profile ? accounts.get(profile.accountId) : undefined;
      const profileIssue = profile && "accountId" in profile && profile.providerId !== "ollama" &&
        (!account || account.providerId !== profile.providerId)
        ? `Profile "${id}" needs a configured provider account.` : undefined;
      try {
        const spec = await this.registry.resolveModelSpec(query);
        const legacyWindow = profile && "protocol" in profile ? profile.contextWindow : undefined;
        return {
          ...spec, providerId: protocol, modelId: upstreamModel, profileId: id, profileIssue,
          catalogSelection: profile && "selectionOnly" in profile && profile.selectionOnly,
          ...(legacyWindow ? { capabilities: { ...spec.capabilities, contextWindow: legacyWindow } } : {}),
        };
      } catch {
        // Keep invalid/unavailable saved profiles visible so selection can report a useful error.
        return { providerId: protocol, modelId: upstreamModel, profileId: id, source: "unknown", matchKind: "unknown",
          profileIssue: profileIssue ?? `Profile "${id}" has an invalid provider configuration.` };
      }
    }));
    const modelKey = (m: TuiModelOption) => `${m.providerId}:${m.modelId}`;
    const visibleSaved = scope === "ready" ? saved.filter(m => !m.profileIssue) : saved;
    const savedKeys = new Set(saved.filter(m => !m.profileIssue).map(modelKey));
    const catalogOptions = catalog.filter(m => !savedKeys.has(modelKey(m))).map(m => ({
      ...m,
      ...(!canSelect(m.providerId) ? { profileIssue: `Configure a usable account for ${m.providerId} via /login, or select a saved profile.` } : {}),
    }));
    this.loadedModels = [...visibleSaved, ...catalogOptions
      .filter(m => scope === "all" || !m.profileIssue)
      .sort((a, b) => modelKey(a).localeCompare(modelKey(b)))];
    return this.filterLoadedModels(filter);
  }

  filterLoadedModels(filter: string): TuiModelOption[] {
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    this.modelList = words.length ? this.loadedModels.filter(model => {
      const label = `${model.providerId}:${model.modelId} ${model.profileId ?? ""} ${model.displayName ?? ""}`.toLowerCase();
      return words.every(word => label.includes(word));
    }) : this.loadedModels;
    return this.modelList;
  }

  async refreshModels(
    scope: "ready" | "all",
    filter: string,
    providerId?: string,
  ): Promise<{ updated: number; cached: number; failed: number }> {
    const result =
      scope === "ready" && !this.catalog
        ? await this.registry.refreshAvailableModels({ providerId, force: true })
        : await this.catalogSource().refreshModels({
            providerIds: providerId ? [providerId] : undefined,
            force: true,
          });
    await this.loadModels(filter, scope);
    return {
      updated: result.refreshedScopes.length,
      cached: result.notModifiedScopes.length,
      failed: result.errors.size,
    };
  }

  async loginProvider(
    providerId: string,
    apiKey: string | undefined,
    onNotice: (message: string) => void,
  ): Promise<{ providerId: string; authType: string; refreshedCount: number }> {
    const result = apiKey
      ? await this.registry.loginApiKey({ providerId, apiKey })
      : await this.registry.loginOAuth({
          providerId,
          driver:
            this.oauthDriverFactory?.(providerId) ??
            createLoopbackOAuthDriver({
              onAuthUrl: (url) => onNotice(`Open login URL: ${url}`),
              onDeviceCode: (info) =>
                onNotice(`Enter code ${info.userCode} at ${info.verificationUri}`),
            }),
        });
    await this.loadProviders();
    const refreshedCount = result.refresh?.refreshedScopes.length ?? 0;
    return {
      providerId: result.meta.providerId,
      authType: result.meta.authType,
      refreshedCount,
    };
  }

  async logoutAccount(accountId: string): Promise<void> {
    await this.registry.logout(accountId);
    await this.loadProviders();
  }

  async registerModel(
    providerId: string,
    modelId: string,
    profileId?: string,
  ): Promise<{ profileId: string; modelKey: string }> {
    const registered = await this.registry.registerModel({
      providerId,
      modelId,
      profileId,
    });
    const summary: TuiModelProfile = {
      id: registered.profile.id,
      protocol: registered.profile.providerId,
      upstreamModel: registered.profile.modelId,
    };
    this.refreshProfiles();
    return {
      profileId: summary.id,
      modelKey: `${summary.protocol}:${summary.upstreamModel}`,
    };
  }
}
