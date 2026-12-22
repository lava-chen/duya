import { Action } from "../inference/action/index.js";
import type { CatalogModel, ModelCatalogQuery } from "@duya-ai/protocol/model-catalog";
import { filterModelCatalog, generationMetadata } from "../catalog/capabilities.js";
import { BUILTIN_MODEL_SPECS } from "../catalog/builtin.js";
import { dexterActionCatalog } from "../providers/dexter/action.js";
import { requireModelEndpoint } from "../transport/required-model-endpoint.js";
import { anthropicAdapter } from "../providers/anthropic/messages.js";
import { openAiAdapter } from "../providers/openai/chat-completions.js";
import { openAiResponsesAdapter } from "../providers/openai/responses.js";
import { googleVertexAdapter } from "../providers/google/vertex.js";
import { bedrockConverseAdapter } from "../providers/bedrock/converse.js";
import { mergeHeaders } from "../providers/shared/adapter.js";
import type { ModelAdapter, ModelAdapterOptions } from "../providers/shared/adapter.js";
import { credentialToken, RefreshCoordinator } from "../auth/coordinator.js";
import type { AccountStore, AuthAccount, OAuthInteractionDriver } from "../auth/types.js";
import { buildModelKey, estimateCost, type ModelFamilyRule } from "../catalog/index.js";
import type { CatalogCacheStore } from "../catalog/cache.js";
import {
  ModelCatalogResolver,
  type ListModelsOptions,
  type ModelLookupQuery,
  type RefreshCatalogOptions,
  type RefreshCatalogResult,
} from "../catalog/resolver.js";
import { AIError } from "../core/errors.js";
import type { DecisionRequest, DecisionResult } from "../inference/decision/protocol.js";
import { DecisionBatch, type DecisionFeatures } from "../inference/decision/batch.js";
import { awaitLease } from "./lease.js";
import { prepareDecisionBatch } from "../inference/decision/validate-batch.js";
import type { RealtimeAdapter, RealtimeSession } from "../inference/realtime/protocol.js";
import type {
  ApiFamily,
  AuthAccountMeta,
  ModelCompleteRequest,
  ModelCompleteResponse,
  ModelProfile,
  ModelSpec,
  ResolvedModelSpec,
  TokenUsage,
} from "../core/schema.js";

import { CapabilityRegistry } from "./capability-registry.js";
import type { CapabilityToken } from "../inference/capability.js";
import type { Authorization, ProviderRoute } from "../inference/governance.js";
import { assertCatalogRoutes, builtinProviders, type ProviderDefinition } from "../providers/builtins.js";
export { builtinProviders, type ProviderDefinition, type RealtimeProviderDefinition } from "../providers/builtins.js";

export interface ModelRuntimeOptions {
  capabilityRegistry?: CapabilityRegistry;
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
  modelSpecOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId" | "interfaces">>;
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

function hasExplicitPricingOverride(
  profile: ModelProfile,
  specOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId" | "interfaces">>,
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

const legacyBuiltinKeys = new Set(BUILTIN_MODEL_SPECS.map(m => buildModelKey(m.providerId, m.modelId)));

/** Runtime is Host-owned; protocol adapters do not branch on provider IDs. */
export class ModelRuntime {
  private readonly providers = new Map<string, ProviderDefinition>();
  private readonly refresh: RefreshCoordinator;
  private readonly catalog: ModelCatalogResolver;
  private readonly legacyBuiltinKeys: ReadonlySet<string>;
  private readonly capabilities: CapabilityRegistry;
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

    this.capabilities = resolvedOptions?.capabilityRegistry ?? new CapabilityRegistry();
    this.refresh = new RefreshCoordinator(store, resolvedOptions?.now);
    this.legacyBuiltinKeys = resolvedOptions?.builtinCatalog
      ? new Set(resolvedOptions.builtinCatalog.map(m => buildModelKey(m.providerId, m.modelId)))
      : legacyBuiltinKeys;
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

  capability<Service>(token: CapabilityToken<Service>, route: ProviderRoute, authorization: Authorization): Promise<Service> {
    return this.capabilities.resolve(token, route, authorization);
  }

  registerProvider(provider: ProviderDefinition): void {
    if (this.providers.has(provider.id)) throw new AIError("invalid_request", "Duplicate model provider");
    assertCatalogRoutes(provider);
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

  /** Unified read-only inventory. Legacy listModels/complete semantics remain unchanged. */
  async listModelCapabilities(query: ModelCatalogQuery = {}, scope: Omit<ListModelsOptions, "providerId" | "providerIds"> = {}): Promise<CatalogModel[]> {
    const legacy = await this.listModels({ ...scope, providerId: query.providerId });
    const rows = new Map<string, CatalogModel>();
    const customEndpoint = scope.baseUrlOverride !== undefined;
    for (const spec of legacy) {
      const provider = this.providers.get(spec.providerId);
      if (!provider || !this.adapters.has(provider.family)) continue;
      if (!customEndpoint && !this.isGenerationCatalogModel(spec.providerId, spec.modelId)) continue;
      rows.set(buildModelKey(spec.providerId, spec.modelId), {
        providerId: spec.providerId, modelId: spec.modelId, displayName: spec.displayName, source: spec.source,
        interfaces: [generationMetadata(spec, provider.family)],
      });
    }
    if (!customEndpoint) for (const provider of this.providers.values()) {
      if (query.providerId && provider.id !== query.providerId) continue;
      for (const model of provider.catalog ?? []) {
        const key = buildModelKey(provider.id, model.modelId);
        const existing = rows.get(key);
        rows.set(key, { providerId: provider.id, modelId: model.modelId,
          displayName: existing?.displayName || model.displayName, source: existing?.source ?? "builtin",
          interfaces: [...(existing?.interfaces ?? []), ...model.interfaces] });
      }
    }
    if (!scope.accountId && !customEndpoint) {
      rows.set(buildModelKey(dexterActionCatalog.providerId, dexterActionCatalog.modelId), dexterActionCatalog);
      // Explicitly registered local Dexter identities are User Registry entries.
      // A metadata override or discovery response cannot create this route.
      for (const model of this.capabilities.listModelIdentities(Action)) {
        if (model.providerId !== dexterActionCatalog.providerId) continue;
        const key = buildModelKey(model.providerId, model.modelId);
        if (rows.has(key)) continue;
        rows.set(key, { ...model, source: "user_override", interfaces: dexterActionCatalog.interfaces });
      }
    }
    return filterModelCatalog([...rows.values()], query);
  }

  /** A name returned by a Generation /models endpoint does not certify a known specialized-only model. */
  isGenerationCatalogModel(providerId: string, modelId: string): boolean {
    const specialized = this.providers.get(providerId)?.catalog?.some(row => buildModelKey(providerId, row.modelId) === buildModelKey(providerId, modelId));
    return !specialized || this.legacyBuiltinKeys.has(buildModelKey(providerId, modelId));
  }

  async listReadyAccounts(options?: {
    includeRefreshableOAuth?: boolean;
  }): Promise<AuthAccountMeta[]> {
    const accounts = await this.listAccounts();
    const includeRefreshable = options?.includeRefreshableOAuth !== false;
    const statuses = await Promise.all(accounts.map(meta => this.status(meta.accountId)));
    const ready: AuthAccountMeta[] = [];

    for (const current of statuses) {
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

  supportsRealtimeProfile(profile: ModelProfile): boolean {
    return profile.baseUrlOverride === undefined &&
      this.providers.get(profile.providerId)?.realtime?.supportsModel(profile.modelId) === true;
  }

  /** Trusted Host only. Never resolve a media connection from renderer-supplied credentials or URLs. */
  async openRealtimeSession(
    profile: ModelProfile,
    config: Omit<Parameters<RealtimeAdapter["open"]>[0], "modelId"> = {},
  ): Promise<RealtimeSession> {
    config.signal?.throwIfAborted();
    const provider = this.providers.get(profile.providerId);
    if (!provider?.realtime || !this.supportsRealtimeProfile(profile)) {
      throw new AIError("invalid_request", "This model profile does not support a direct realtime connection");
    }
    const apiKey = await this.firstPartyApiKey(profile, config.signal);
    return provider.realtime.createAdapter(apiKey).open({ ...config, modelId: profile.modelId });
  }

  /** A bounded observation, not authority to authorize or execute an action. */
  async decide(
    profile: ModelProfile,
    request: DecisionRequest,
    opts: { signal?: AbortSignal; fetch?: typeof fetch } = {},
  ): Promise<DecisionResult> {
    opts.signal?.throwIfAborted();
    const pinned = { ...profile };
    const single = this.providers.get(pinned.providerId)?.decision?.single;
    if (pinned.baseUrlOverride !== undefined || !single?.supportsModel(pinned.modelId)) {
      throw new AIError("invalid_request", "This model profile does not support first-party single-question Decisions");
    }
    const apiKey = await this.firstPartyApiKey(pinned, opts.signal);
    return single.decide(pinned.modelId, request, { ...opts, apiKey });
  }

  decisionBatchFeatures(profile: ModelProfile): DecisionFeatures | undefined {
    return profile.baseUrlOverride === undefined && profile.providerOptions === undefined
      ? this.providers.get(profile.providerId)?.decision?.batch?.features(profile.modelId)
      : undefined;
  }

  /** Host composition: batch calls always resolve an explicitly authorized v2 route. */
  registerDecisionBatchRoute(profile: ModelProfile, route: ProviderRoute, options: { fetch?: typeof fetch } = {}): void {
    const provider = this.providers.get(profile.providerId)?.decision;
    const batch = provider?.batch;
    const features = this.decisionBatchFeatures(profile);
    if (!batch || !features || route.capabilityId !== DecisionBatch.id || route.endpoint !== provider?.endpoint
      || route.profileId !== profile.id || route.accountId !== profile.accountId
      || route.model.providerId !== profile.providerId || route.model.modelId !== profile.modelId) {
      throw new AIError("invalid_request", "Decision batch profile does not match the registered route");
    }
    const pinned = { ...profile };
    const fetchImpl = options.fetch;
    this.capabilities.register(DecisionBatch, route, ({ lease }) => ({
      features,
      decideBatch: async (request, callOptions) => {
        if (callOptions?.extension !== undefined || callOptions?.previousState !== undefined) {
          throw new AIError("invalid_request", "Provider extensions and previous state are unsupported");
        }
        const signal = callOptions?.signal ? AbortSignal.any([lease.signal, callOptions.signal]) : lease.signal;
        signal.throwIfAborted();
        const copy = prepareDecisionBatch(request, features);
        const result = await awaitLease(signal, async () => {
          const apiKey = await this.firstPartyApiKey(pinned, signal);
          return batch.decide(pinned.modelId, copy, { apiKey, fetch: fetchImpl, signal });
        });
        signal.throwIfAborted();
        if (result.usage) lease.reportUsage?.(result.usage.measurements);
        return result;
      },
    }));
  }

  private async firstPartyApiKey(profile: ModelProfile, signal?: AbortSignal): Promise<string> {
    // Do not refresh a consumer OAuth credential for a separate developer API.
    const account = await this.store.read(profile.accountId);
    signal?.throwIfAborted();
    if (!account || account.meta.accountId !== profile.accountId || account.meta.providerId !== profile.providerId ||
        account.meta.status !== "ready" || account.meta.authType !== "api_key" ||
        account.credential.type !== "api_key" || !account.credential.key.trim() ||
        account.meta.endpointOrigin !== undefined || account.meta.endpointBaseUrl !== undefined) {
      throw new AIError("auth_invalid", "This model operation requires a ready first-party provider API key");
    }
    return account.credential.key;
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
