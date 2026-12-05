import { requireModelEndpoint } from "./required-model-endpoint.js";
import { anthropicAdapter } from "./adapters/anthropic.js";
import { openAiAdapter } from "./adapters/openai.js";
import { openAiResponsesAdapter } from "./adapters/openai-responses.js";
import { googleVertexAdapter } from "./adapters/google-vertex.js";
import { bedrockConverseAdapter } from "./adapters/bedrock-converse.js";
import { mergeHeaders } from "./adapters/types.js";
import type { ModelAdapter, ModelAdapterOptions } from "./adapters/types.js";
import { anthropicOAuth } from "./auth/anthropic.js";
import { credentialToken, RefreshCoordinator } from "./auth/coordinator.js";
import { githubCopilotOAuth, GITHUB_COPILOT_HEADERS } from "./auth/github-copilot.js";
import { kimiCodingOAuth } from "./auth/kimi-coding.js";
import { metaOAuth } from "./auth/meta.js";
import { openAIChatGPTOAuth } from "./auth/openai-chatgpt.js";
import { extractCodexAccountId, openAICodexOAuth } from "./auth/openai-codex.js";
import { openRouterOAuth } from "./auth/openrouter.js";
import { xaiOAuth } from "./auth/xai.js";
import type { AccountStore, AuthAccount, OAuthInteractionDriver, OAuthStrategy } from "./auth/types.js";
import { buildModelKey, estimateCost, type ModelFamilyRule } from "./catalog/index.js";
import type { CatalogCacheStore } from "./catalog/cache.js";
import {
  createOpenAiCompatibleDiscovery,
  discoverAnthropicModels,
  discoverGitHubCopilotModels,
  discoverOllamaModels,
  discoverOpenAICodexModels,
  discoverOpenAiModels,
  discoverOpenRouterModels,
  type DiscoverModelsContext,
  type DiscoverModelsResult,
} from "./catalog/discovery.js";
import {
  ModelCatalogResolver,
  type ListModelsOptions,
  type ModelLookupQuery,
  type RefreshCatalogOptions,
  type RefreshCatalogResult,
} from "./catalog/resolver.js";
import { AIError } from "./errors.js";
import type {
  ApiFamily,
  AuthAccountMeta,
  ModelCompleteRequest,
  ModelCompleteResponse,
  ModelProfile,
  ModelSpec,
  ResolvedModelSpec,
  TokenUsage,
} from "./schema.js";

export interface ProviderDefinition {
  id: string;
  family: ApiFamily;
  baseUrl: string;
  oauth?: OAuthStrategy;
  buildHeaders?(token: string, authType?: "api_key" | "oauth"): Record<string, string | null>;
  transformBody?(body: Record<string, unknown>, request: ModelCompleteRequest): Record<string, unknown>;
  discoverModels?(ctx: DiscoverModelsContext): Promise<DiscoverModelsResult>;
}

export interface ModelRuntimeOptions {
  providers?: readonly ProviderDefinition[];
  catalogStore?: CatalogCacheStore;
  builtinCatalog?: readonly ModelSpec[];
  familyRules?: readonly ModelFamilyRule[];
  userOverrides?: readonly ModelSpec[];
  catalogTtlMs?: number;
  now?: () => number;
}

export interface ModelRuntimeCompleteOptions extends ModelAdapterOptions {
  /** A required base URL set by the Kernel provider envelope, never by model arguments. */
  requiredModelEndpoint?: string;
  modelSpecOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId">>;
}

export interface ModelRuntimeRefreshOptions extends Omit<RefreshCatalogOptions, "token"> {
  token?: string;
}

export interface ListAvailableModelsOptions {
  /** Extra provider IDs to include even without a stored account (e.g., keyless/legacy providers). */
  includeProviderIds?: readonly string[];
  /** Include expired OAuth accounts when the provider defines a refresh strategy. Defaults to true. */
  includeRefreshableOAuth?: boolean;
  userOverrides?: readonly ModelSpec[];
}

export const builtinProviders: readonly ProviderDefinition[] = [
  {
    id: "amazon-bedrock",
    family: "bedrock-converse",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  },
  {
    id: "ant-ling",
    family: "openai-chat",
    baseUrl: "https://api.ant-ling.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("ant-ling"),
  },
  {
    id: "anthropic",
    family: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    oauth: anthropicOAuth(),
    buildHeaders: (token, authType): Record<string, string | null> =>
      authType === "oauth"
        ? {
            "x-api-key": null,
            authorization: `Bearer ${token}`,
            "anthropic-beta": "oauth-2025-04-20",
          }
        : {},
    discoverModels: discoverAnthropicModels,
  },
  {
    id: "azure",
    family: "openai-responses",
    baseUrl: "",
  },
  {
    id: "baseten",
    family: "openai-chat",
    baseUrl: "https://inference.baseten.co/v1",
    discoverModels: createOpenAiCompatibleDiscovery("baseten"),
  },
  {
    id: "cerebras",
    family: "openai-chat",
    baseUrl: "https://api.cerebras.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("cerebras"),
  },
  {
    id: "cloudflare-ai-gateway",
    family: "openai-chat",
    baseUrl: "https://gateway.ai.cloudflare.com/v1",
  },
  {
    id: "cloudflare-workers-ai",
    family: "openai-chat",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts",
  },
  {
    id: "deepseek",
    family: "openai-chat",
    baseUrl: "https://api.deepseek.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("deepseek"),
  },
  {
    id: "fireworks",
    family: "anthropic-messages",
    baseUrl: "https://api.fireworks.ai/inference",
  },
  {
    id: "github-copilot",
    family: "openai-chat",
    baseUrl: "https://api.individual.githubcopilot.com",
    oauth: githubCopilotOAuth(),
    buildHeaders: () => ({ ...GITHUB_COPILOT_HEADERS }),
    discoverModels: discoverGitHubCopilotModels,
  },
  {
    id: "google",
    family: "openai-chat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    discoverModels: createOpenAiCompatibleDiscovery("google"),
  },
  {
    id: "google-vertex",
    family: "google-vertex",
    baseUrl: "",
  },
  {
    id: "groq",
    family: "openai-chat",
    baseUrl: "https://api.groq.com/openai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("groq"),
  },
  {
    id: "huggingface",
    family: "openai-chat",
    baseUrl: "https://router.huggingface.co/v1",
    discoverModels: createOpenAiCompatibleDiscovery("huggingface"),
  },
  {
    id: "kimi-coding",
    family: "openai-chat",
    baseUrl: "https://api.kimi.com/coding/v1",
    oauth: kimiCodingOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("kimi-coding"),
  },
  {
    id: "meta",
    family: "openai-responses",
    baseUrl: "https://api.meta.ai/v1",
    oauth: metaOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("meta"),
  },
  {
    id: "minimax",
    family: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
  },
  {
    id: "minimax-cn",
    family: "anthropic-messages",
    baseUrl: "https://api.minimaxi.com/anthropic",
  },
  {
    id: "mistral",
    family: "openai-chat",
    baseUrl: "https://api.mistral.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("mistral"),
  },
  {
    id: "moonshotai",
    family: "openai-chat",
    baseUrl: "https://api.moonshot.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("moonshotai"),
  },
  {
    id: "moonshotai-cn",
    family: "openai-chat",
    baseUrl: "https://api.moonshot.cn/v1",
    discoverModels: createOpenAiCompatibleDiscovery("moonshotai-cn"),
  },
  {
    id: "nvidia",
    family: "openai-chat",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("nvidia"),
  },
  {
    id: "openai",
    family: "openai-chat",
    baseUrl: "https://api.openai.com/v1",
    oauth: openAIChatGPTOAuth(),
    discoverModels: discoverOpenAiModels,
  },
  {
    // A custom account must always supply its own endpoint; it has no vendor fallback.
    id: "openai-compatible",
    family: "openai-chat",
    baseUrl: "",
  },
  {
    id: "openai-codex",
    family: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    oauth: openAICodexOAuth(),
    buildHeaders: (token) => {
      const accountId = extractCodexAccountId(token);
      return {
        originator: "duya",
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
      };
    },
    discoverModels: discoverOpenAICodexModels,
  },
  {
    id: "opencode",
    family: "openai-chat",
    baseUrl: "https://opencode.ai/zen/v1",
    discoverModels: createOpenAiCompatibleDiscovery("opencode"),
  },
  {
    id: "opencode-go",
    family: "openai-chat",
    baseUrl: "https://opencode.ai/zen/go/v1",
    discoverModels: createOpenAiCompatibleDiscovery("opencode-go"),
  },
  {
    id: "openrouter",
    family: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    oauth: openRouterOAuth(),
    discoverModels: discoverOpenRouterModels,
  },
  {
    id: "qwen-token-plan",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan"),
  },
  {
    id: "qwen-token-plan-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-cn"),
  },
  {
    id: "qwen-token-plan-individual",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-individual"),
  },
  {
    id: "qwen-token-plan-individual-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    discoverModels: createOpenAiCompatibleDiscovery("qwen-token-plan-individual-cn"),
  },
  {
    id: "together",
    family: "openai-chat",
    baseUrl: "https://api.together.ai/v1",
    discoverModels: createOpenAiCompatibleDiscovery("together"),
  },
  {
    id: "vercel-ai-gateway",
    family: "anthropic-messages",
    baseUrl: "https://ai-gateway.vercel.sh",
    discoverModels: createOpenAiCompatibleDiscovery("vercel-ai-gateway"),
  },
  {
    id: "xai",
    family: "openai-chat",
    baseUrl: "https://api.x.ai/v1",
    oauth: xaiOAuth(),
    discoverModels: createOpenAiCompatibleDiscovery("xai"),
  },
  {
    id: "xiaomi",
    family: "openai-chat",
    baseUrl: "https://api.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi"),
  },
  {
    id: "xiaomi-token-plan-ams",
    family: "openai-chat",
    baseUrl: "https://token-plan-ams.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-ams"),
  },
  {
    id: "xiaomi-token-plan-cn",
    family: "openai-chat",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-cn"),
  },
  {
    id: "xiaomi-token-plan-sgp",
    family: "openai-chat",
    baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
    discoverModels: createOpenAiCompatibleDiscovery("xiaomi-token-plan-sgp"),
  },
  {
    id: "zai",
    family: "openai-chat",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    discoverModels: createOpenAiCompatibleDiscovery("zai"),
  },
  {
    id: "zai-coding-cn",
    family: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    discoverModels: createOpenAiCompatibleDiscovery("zai-coding-cn"),
  },
  {
    id: "ollama",
    family: "openai-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    discoverModels: discoverOllamaModels,
  },
];

function hasExplicitPricingOverride(
  profile: ModelProfile,
  specOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId">>,
): boolean {
  return (
    profile.inputMicrosUsdPerMTok !== undefined ||
    profile.outputMicrosUsdPerMTok !== undefined ||
    profile.specOverride?.pricing !== undefined ||
    specOverride?.pricing !== undefined
  );
}

function finalizeUsageCost(
  rawUsage: TokenUsage,
  resolvedSpec: ResolvedModelSpec,
  hasUserPricingOverride: boolean,
): TokenUsage {
  if (!hasUserPricingOverride && rawUsage.costMicrosUsd !== undefined) {
    return {
      ...rawUsage,
      costSource:
        resolvedSpec.source === "account_discovered"
          ? "account_discovered"
          : (rawUsage.costSource ?? "provider_discovered"),
      costApproximate: rawUsage.costApproximate ?? false,
    };
  }

  const estimate = estimateCost(resolvedSpec, rawUsage, {
    ...(hasUserPricingOverride ? { source: "user_override" as const, approximate: false } : {}),
  });

  if (estimate.microsUsd === undefined) {
    const { costMicrosUsd: _drop, ...rest } = rawUsage;
    return {
      ...rest,
      costSource: estimate.source,
      costApproximate: estimate.approximate,
    };
  }

  return {
    ...rawUsage,
    costMicrosUsd: estimate.microsUsd,
    costSource: estimate.source,
    costApproximate: estimate.approximate,
  };
}

/** Runtime is Host-owned; protocol adapters do not branch on provider IDs. */
export class ModelRuntime {
  private readonly providers = new Map<string, ProviderDefinition>();
  private readonly refresh: RefreshCoordinator;
  private readonly catalog: ModelCatalogResolver;
  private readonly adapters = new Map<ApiFamily, ModelAdapter>([
    ["anthropic-messages", anthropicAdapter],
    ["openai-chat", openAiAdapter],
    ["openai-responses", openAiResponsesAdapter],
    ["google-vertex", googleVertexAdapter],
    ["bedrock-converse", bedrockConverseAdapter],
  ]);

  constructor(
    private readonly store: AccountStore,
    providersOrOptions: readonly ProviderDefinition[] | ModelRuntimeOptions = builtinProviders,
    options?: ModelRuntimeOptions,
  ) {
    const isProviderList = Array.isArray(providersOrOptions);
    const resolvedOptions = isProviderList ? options : (providersOrOptions as ModelRuntimeOptions);
    const providers = isProviderList
      ? providersOrOptions
      : (resolvedOptions?.providers ?? builtinProviders);

    this.refresh = new RefreshCoordinator(store, resolvedOptions?.now);
    this.catalog = new ModelCatalogResolver({
      store: resolvedOptions?.catalogStore,
      builtinCatalog: resolvedOptions?.builtinCatalog,
      familyRules: resolvedOptions?.familyRules,
      userOverrides: resolvedOptions?.userOverrides,
      ttlMs: resolvedOptions?.catalogTtlMs,
      now: resolvedOptions?.now,
    });
    for (const provider of providers) this.registerProvider(provider);
  }

  registerProvider(provider: ProviderDefinition): void {
    if (this.providers.has(provider.id)) throw new AIError("invalid_request", "Duplicate model provider");
    this.providers.set(provider.id, provider);
  }

  listProviders(): ProviderDefinition[] {
    return [...this.providers.values()];
  }

  async listAccounts(): Promise<AuthAccountMeta[]> {
    if (!this.store.list) return [];
    const items = await this.store.list();
    return items.map((meta) => ({ ...meta }));
  }

  registerAdapter(family: ApiFamily, adapter: ModelAdapter): void {
    this.adapters.set(family, adapter);
  }

  setUserCatalogOverrides(overrides: readonly ModelSpec[]): void {
    this.catalog.setUserOverrides(overrides);
  }

  resolveModelSpec(query: ModelProfile | ModelLookupQuery): Promise<ResolvedModelSpec> {
    if ("id" in query) {
      return this.catalog.resolveModelSpec(
        {
          providerId: query.providerId,
          modelId: query.modelId,
          accountId: query.accountId,
          baseUrlOverride: query.baseUrlOverride,
          profile: query,
        },
        this.providers,
      );
    }
    return this.catalog.resolveModelSpec(query, this.providers);
  }

  listModels(options?: ListModelsOptions): Promise<ResolvedModelSpec[]> {
    return this.catalog.listModels(this.providers, options);
  }

  async listReadyAccounts(options?: {
    includeRefreshableOAuth?: boolean;
  }): Promise<AuthAccountMeta[]> {
    const accounts = await this.listAccounts();
    const includeRefreshable = options?.includeRefreshableOAuth !== false;
    const ready: AuthAccountMeta[] = [];

    for (const meta of accounts) {
      const current = await this.status(meta.accountId);
      if (!current) continue;
      const provider = this.providers.get(current.providerId);
      if (!provider) continue;
      const isReady =
        current.status === "ready" ||
        (includeRefreshable &&
          current.status === "expired" &&
          current.authType === "oauth" &&
          Boolean(provider.oauth?.refresh));
      if (isReady) {
        ready.push(current);
      }
    }
    return ready;
  }

  async listAvailableModels(
    options: ListAvailableModelsOptions = {},
  ): Promise<ResolvedModelSpec[]> {
    const readyAccounts = await this.listReadyAccounts({
      includeRefreshableOAuth: options.includeRefreshableOAuth,
    });

    const mergedByKey = new Map<string, ResolvedModelSpec>();
    const coveredProviders = new Set<string>();

    for (const account of readyAccounts) {
      coveredProviders.add(account.providerId.toLowerCase());
      const models = await this.listModels({
        providerId: account.providerId,
        accountId: account.accountId,
        userOverrides: options.userOverrides,
      });
      for (const spec of models) {
        mergedByKey.set(buildModelKey(spec.providerId, spec.modelId), spec);
      }
    }

    const extraProviders = (options.includeProviderIds ?? []).filter(
      (id) => !coveredProviders.has(id.toLowerCase()) && this.providers.has(id),
    );
    if (extraProviders.length > 0) {
      const extras = await this.listModels({
        providerIds: extraProviders,
        userOverrides: options.userOverrides,
      });
      for (const spec of extras) {
        const key = buildModelKey(spec.providerId, spec.modelId);
        if (!mergedByKey.has(key)) {
          mergedByKey.set(key, spec);
        }
      }
    }

    return [...mergedByKey.values()];
  }

  async refreshModels(options: ModelRuntimeRefreshOptions = {}): Promise<RefreshCatalogResult> {
    let token = options.token;
    if (token === undefined && options.accountId) {
      const account = await this.store.read(options.accountId);
      if (account) {
        const provider = this.providers.get(account.meta.providerId);
        if (provider) {
          const resolved = await this.refresh.resolve(
            options.accountId,
            provider.id,
            provider.oauth,
            undefined,
            options.signal,
          );
          token = credentialToken(resolved.credential);
        }
      }
    }

    return this.catalog.refreshModels(this.providers, {
      ...options,
      ...(token !== undefined ? { token } : {}),
    });
  }

  /** Persists credentials through the Host store; only public metadata leaves this operation. */
  async login(
    accountId: string,
    providerId: string,
    label: string,
    driver: OAuthInteractionDriver,
    callbackUrl = "http://127.0.0.1:1455/auth/callback",
    signal?: AbortSignal,
  ): Promise<AuthAccountMeta> {
    const provider = this.providers.get(providerId);
    if (!provider?.oauth) throw new AIError("invalid_request", "Provider does not support OAuth login");
    const credential = await provider.oauth.login(driver, callbackUrl, signal);
    signal?.throwIfAborted();
    const meta: AuthAccountMeta = {
      accountId,
      providerId,
      label,
      authType: credential.type,
      status: "ready",
      expiresAt: credential.type === "oauth" ? credential.expiresAt : undefined,
    };
    await this.store.modify(accountId, async (current) => {
      if (current && current.meta.providerId !== providerId) {
        throw new AIError("auth_invalid", "Account belongs to another provider");
      }
      return { meta, credential };
    });
    return meta;
  }

  /** Persists a user-supplied API key credential through the Host store. */
  async loginApiKey(
    accountId: string,
    providerId: string,
    label: string,
    apiKey: string,
  ): Promise<AuthAccountMeta> {
    if (!this.providers.has(providerId)) {
      throw new AIError("invalid_request", "Unknown model provider");
    }
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new AIError("invalid_request", "API key must not be empty");
    }
    const meta: AuthAccountMeta = {
      accountId,
      providerId,
      label,
      authType: "api_key",
      status: "ready",
    };
    const nextAccount: AuthAccount = {
      meta,
      credential: { type: "api_key", key: trimmed },
    };
    await this.store.modify(accountId, async (current) => {
      if (current && current.meta.providerId !== providerId) {
        throw new AIError("auth_invalid", "Account belongs to another provider");
      }
      return nextAccount;
    });
    return meta;
  }

  async status(accountId: string): Promise<AuthAccountMeta | undefined> {
    const account = await this.store.read(accountId);
    if (!account) return undefined;
    return {
      ...account.meta,
      status:
        account.meta.status === "ready" &&
        account.credential.type === "oauth" &&
        account.credential.expiresAt <= Date.now()
          ? "expired"
          : account.meta.status,
    };
  }

  async logout(accountId: string): Promise<void> {
    await this.store.delete(accountId);
    await this.catalog.invalidateAccount(accountId);
  }

  async complete(
    profile: ModelProfile,
    req: ModelCompleteRequest,
    opts?: ModelRuntimeCompleteOptions,
  ): Promise<ModelCompleteResponse> {
    opts?.signal?.throwIfAborted();
    if (profile.providerOptions) req = { ...req, providerOptions: { ...profile.providerOptions, ...req.providerOptions } };
    const provider = this.providers.get(profile.providerId);
    if (!provider) throw new AIError("invalid_request", "Unknown model provider");
    const adapter = this.adapters.get(provider.family);
    if (!adapter) throw new AIError("invalid_request", `Unsupported model API: ${provider.family}`);

    const baseUrl = profile.baseUrlOverride ?? provider.baseUrl;
    const requiredFetch = opts?.requiredModelEndpoint === undefined ? undefined
      : requireModelEndpoint(opts.requiredModelEndpoint, baseUrl, opts.fetchImpl);

    const resolvedSpec = await this.catalog.resolveModelSpec(
      {
        providerId: profile.providerId,
        modelId: profile.modelId,
        accountId: profile.accountId,
        baseUrlOverride: profile.baseUrlOverride,
        profile,
        specOverride: opts?.modelSpecOverride,
      },
      this.providers,
    );

    if (resolvedSpec.capabilities?.inputModalities && !resolvedSpec.capabilities.inputModalities.includes("image")
      && req.messages.some(message => message.content.some(block => block.type === "image"))) {
      throw new AIError("invalid_request", "The current model does not support images. Choose a vision model or remove the image.");
    }

    let account = await this.refresh.resolve(
      profile.accountId,
      provider.id,
      provider.oauth,
      undefined,
      opts?.signal,
    );
    const customEndpoint = provider.id === "openai-compatible";
    if (customEndpoint) {
      let endpoint: URL;
      try { endpoint = new URL(baseUrl); }
      catch { throw new AIError("invalid_request", "The custom model needs an absolute endpoint URL"); }
      if (endpoint.origin !== account.meta.endpointOrigin || endpoint.username || endpoint.password || endpoint.hash || endpoint.search ||
        !["http:", "https:"].includes(endpoint.protocol) ||
        (endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) {
        throw new AIError("invalid_request", "The custom model endpoint must match the account origin");
      }
    }
    let emitted = false;
    const call = () => {
      opts?.signal?.throwIfAborted();
      const token = credentialToken(account.credential);
      return adapter.complete(
        {
          id: profile.id,
          providerId: provider.id,
          protocol: provider.family === "anthropic-messages" ? "anthropic" : "openai",
          upstreamModel: profile.modelId,
          baseUrl,
          apiKey: token,
        },
        req,
        {
          ...opts,
          ...(requiredFetch ? { fetchImpl: requiredFetch } : customEndpoint ? { fetchImpl: ((input, init) =>
            (opts?.fetchImpl ?? fetch)(input, { ...init, redirect: "error" })) as typeof fetch } : {}),
          estimateCost: false,
          headers: mergeHeaders(
            provider.buildHeaders?.(token, account.credential.type),
            opts?.headers,
          ),
          transformBody: (body, request) => {
            const transformed = provider.transformBody ? provider.transformBody(body, request) : body;
            return opts?.transformBody ? opts.transformBody(transformed, request) : transformed;
          },
          onDelta: (delta) => {
            emitted = true;
            opts?.onDelta?.(delta);
          },
        },
      );
    };

    const userOverrodePricing = hasExplicitPricingOverride(profile, opts?.modelSpecOverride);
    let response: ModelCompleteResponse;
    try {
      response = await call();
    } catch (error) {
      if (
        !(error instanceof AIError) ||
        error.status !== 401 ||
        emitted ||
        account.credential.type !== "oauth"
      ) {
        throw error;
      }
      account = await this.refresh.resolve(
        profile.accountId,
        provider.id,
        provider.oauth,
        credentialToken(account.credential),
        opts?.signal,
      );
      response = await call();
    }

    return {
      ...response,
      usage: finalizeUsageCost(response.usage, resolvedSpec, userOverrodePricing),
    };
  }
}
