import { anthropicAdapter } from "./adapters/anthropic.js";
import { openAiAdapter } from "./adapters/openai.js";
import type { ModelAdapter, ModelAdapterOptions } from "./adapters/types.js";
import { credentialToken, RefreshCoordinator } from "./auth/coordinator.js";
import type { AccountStore, OAuthInteractionDriver, OAuthStrategy } from "./auth/types.js";
import { openRouterOAuth } from "./auth/openrouter.js";
import { AIError } from "./errors.js";
import type { ApiFamily, AuthAccountMeta, ModelCompleteRequest, ModelCompleteResponse, ModelProfile } from "./schema.js";

export interface ProviderDefinition {
  id: string;
  family: ApiFamily;
  baseUrl: string;
  oauth?: OAuthStrategy;
  buildHeaders?(token: string): Record<string, string>;
  transformBody?(body: Record<string, unknown>, request: ModelCompleteRequest): Record<string, unknown>;
}

export const builtinProviders: readonly ProviderDefinition[] = [
  { id: "anthropic", family: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  { id: "openai", family: "openai-chat", baseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", family: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", oauth: openRouterOAuth() },
];

/** Runtime is Host-owned; protocol adapters do not branch on provider IDs. */
export class ModelRuntime {
  private readonly providers = new Map<string, ProviderDefinition>();
  private readonly refresh: RefreshCoordinator;
  private readonly adapters = new Map<ApiFamily, ModelAdapter>([
    ["anthropic-messages", anthropicAdapter], ["openai-chat", openAiAdapter],
  ]);

  constructor(private readonly store: AccountStore, providers: readonly ProviderDefinition[] = builtinProviders) {
    this.refresh = new RefreshCoordinator(store);
    for (const provider of providers) this.registerProvider(provider);
  }

  registerProvider(provider: ProviderDefinition): void {
    if (this.providers.has(provider.id)) throw new AIError("invalid_request", "Duplicate model provider");
    this.providers.set(provider.id, provider);
  }

  registerAdapter(family: ApiFamily, adapter: ModelAdapter): void {
    this.adapters.set(family, adapter);
  }

  /** Persists credentials through the Host store; only public metadata leaves this operation. */
  async login(accountId: string, providerId: string, label: string,
    driver: OAuthInteractionDriver, callbackUrl: string, signal?: AbortSignal): Promise<AuthAccountMeta> {
    const provider = this.providers.get(providerId);
    if (!provider?.oauth) throw new AIError("invalid_request", "Provider does not support OAuth login");
    const credential = await provider.oauth.login(driver, callbackUrl, signal);
    signal?.throwIfAborted();
    const meta: AuthAccountMeta = { accountId, providerId, label, authType: credential.type, status: "ready",
      expiresAt: credential.type === "oauth" ? credential.expiresAt : undefined };
    await this.store.modify(accountId, async (current) => {
      if (current && current.meta.providerId !== providerId) throw new AIError("auth_invalid", "Account belongs to another provider");
      return { meta, credential };
    });
    return meta;
  }

  async status(accountId: string): Promise<AuthAccountMeta | undefined> {
    const account = await this.store.read(accountId);
    if (!account) return undefined;
    return { ...account.meta, status: account.meta.status === "ready" && account.credential.type === "oauth" &&
      account.credential.expiresAt <= Date.now() ? "expired" : account.meta.status };
  }

  logout(accountId: string): Promise<void> {
    return this.store.delete(accountId);
  }

  async complete(profile: ModelProfile, req: ModelCompleteRequest, opts?: ModelAdapterOptions): Promise<ModelCompleteResponse> {
    opts?.signal?.throwIfAborted();
    const provider = this.providers.get(profile.providerId);
    if (!provider) throw new AIError("invalid_request", "Unknown model provider");
    const adapter = this.adapters.get(provider.family);
    if (!adapter) throw new AIError("invalid_request", `Unsupported model API: ${provider.family}`);
    let account = await this.refresh.resolve(profile.accountId, provider.id, provider.oauth);
    let emitted = false;
    const call = () => {
      opts?.signal?.throwIfAborted();
      const token = credentialToken(account.credential);
      return adapter.complete({ id: profile.id,
        protocol: provider.family === "anthropic-messages" ? "anthropic" : "openai",
        upstreamModel: profile.modelId, baseUrl: profile.baseUrlOverride ?? provider.baseUrl, apiKey: token,
      }, req, { ...opts, headers: provider.buildHeaders?.(token), transformBody: provider.transformBody,
        onDelta: (delta) => { emitted = true; opts?.onDelta?.(delta); } });
    };
    try { return await call(); }
    catch (error) {
      if (!(error instanceof AIError) || error.status !== 401 || emitted || account.credential.type !== "oauth") throw error;
      account = await this.refresh.resolve(profile.accountId, provider.id, provider.oauth, credentialToken(account.credential));
      return call();
    }
  }
}
