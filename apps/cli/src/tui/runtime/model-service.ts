import type { AuthAccountMeta, ProviderDefinition, ResolvedModelSpec } from "@duya/ai";
import type { OAuthInteractionDriver } from "@duya/ai/auth";
import {
  createLoopbackOAuthDriver,
  HostModelCatalogService,
  HostModelRegistryService,
} from "@duya/client/host";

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
  private readonly profiles: TuiModelProfile[];
  private readonly catalog?: HostModelCatalogService;
  readonly registry: HostModelRegistryService;
  private readonly oauthDriverFactory?: (providerId: string) => OAuthInteractionDriver;

  private modelList: ResolvedModelSpec[] = [];
  private providerList: ProviderDefinition[] = [];
  private accountList: AuthAccountMeta[] = [];

  constructor(options: ModelServiceOptions = {}) {
    this.profiles = [...(options.profiles ?? [])];
    this.catalog = options.catalog;
    this.registry = options.registry ?? new HostModelRegistryService();
    this.oauthDriverFactory = options.oauthDriverFactory;
  }

  getProfiles(): readonly TuiModelProfile[] {
    return this.profiles;
  }

  getModels(): readonly ResolvedModelSpec[] {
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
  ): Promise<ResolvedModelSpec[]> {
    const all =
      scope === "ready"
        ? await this.registry.listAvailableModels()
        : await this.catalogSource().listModels();
    const needle = filter.trim().toLowerCase();
    this.modelList = needle
      ? all.filter(
          (m) =>
            `${m.providerId}:${m.modelId}`.toLowerCase().includes(needle) ||
            (m.displayName?.toLowerCase().includes(needle) ?? false),
        )
      : all;
    this.modelList.sort((a, b) =>
      `${a.providerId}:${a.modelId}`.localeCompare(`${b.providerId}:${b.modelId}`),
    );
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
    const idx = this.profiles.findIndex((p) => p.id === summary.id);
    if (idx >= 0) this.profiles[idx] = summary;
    else this.profiles.push(summary);
    return {
      profileId: summary.id,
      modelKey: `${summary.protocol}:${summary.upstreamModel}`,
    };
  }
}
