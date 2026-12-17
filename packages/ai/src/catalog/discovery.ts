import { getGitHubCopilotBaseUrl, GITHUB_COPILOT_HEADERS } from "../auth/github-copilot.js";
import { extractCodexAccountId } from "../auth/openai-codex.js";
import { fetchResponse, responseError } from "../core/errors.js";
import type { ModelInputModality, ModelPricing, ModelSpec } from "../core/schema.js";

export interface DiscoverModelsContext {
  /** Present for account-scoped discovery; omitted for public provider-global discovery. */
  token?: string;
  baseUrl: string;
  etag?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export type DiscoverModelsResult =
  | { notModified: true }
  | {
      notModified: false;
      etag?: string;
      /** When true, account/provider discovery restricts available models to this list. */
      restrictToDiscovered?: boolean;
      models: ModelSpec[];
    };

function cleanBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function buildDiscoveryHeaders(
  defaults: Record<string, string>,
  etag?: string,
): Record<string, string> {
  return {
    accept: "application/json",
    ...defaults,
    ...(etag ? { "if-none-match": etag } : {}),
  };
}

async function parseJsonOrThrow(response: Response, label: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

export async function discoverAnthropicModels(
  ctx: DiscoverModelsContext,
): Promise<DiscoverModelsResult> {
  if (!ctx.token) {
    return { notModified: false, models: [] };
  }
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const base = cleanBaseUrl(ctx.baseUrl);
  const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  const resp = await fetchResponse(fetchFn, url, {
    method: "GET",
    headers: buildDiscoveryHeaders(
      {
        "x-api-key": ctx.token,
        "anthropic-version": "2023-06-01",
      },
      ctx.etag,
    ),
    signal: ctx.signal,
  });

  if (resp.status === 304) return { notModified: true };
  if (!resp.ok) throw await responseError(resp);

  const json = (await parseJsonOrThrow(resp, "Anthropic models")) as {
    data?: Array<{ id?: unknown; display_name?: unknown }>;
  };
  const items = Array.isArray(json?.data) ? json.data : [];
  const models: ModelSpec[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    models.push({
      providerId: "anthropic",
      modelId: item.id,
      ...(typeof item.display_name === "string" && item.display_name
        ? { displayName: item.display_name }
        : {}),
      capabilities: {
        supportsTools: true,
        supportsPromptCache: true,
      },
    });
  }

  return {
    notModified: false,
    ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
    models,
  };
}

export function createOpenAiCompatibleDiscovery(
  providerId: string,
  options?: { restrictToDiscovered?: boolean },
): (ctx: DiscoverModelsContext) => Promise<DiscoverModelsResult> {
  return async (ctx: DiscoverModelsContext): Promise<DiscoverModelsResult> => {
    if (!ctx.token && providerId === "openai") {
      return { notModified: false, models: [] };
    }
    const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
    const base = cleanBaseUrl(ctx.baseUrl);
    const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
    const headers = buildDiscoveryHeaders(
      ctx.token ? { authorization: `Bearer ${ctx.token}` } : {},
      ctx.etag,
    );
    const resp = await fetchResponse(fetchFn, url, {
      method: "GET",
      headers,
      signal: ctx.signal,
    });

    if (resp.status === 304) return { notModified: true };
    if (!resp.ok) throw await responseError(resp);

    const json = (await parseJsonOrThrow(resp, `${providerId} models`)) as {
      data?: Array<{ id?: unknown }>;
    };
    const items = Array.isArray(json?.data) ? json.data : [];
    const models: ModelSpec[] = [];
    for (const item of items) {
      if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
      models.push({
        providerId,
        modelId: item.id,
      });
    }

    return {
      notModified: false,
      ...(options?.restrictToDiscovered ? { restrictToDiscovered: true } : {}),
      ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
      models,
    };
  };
}

export const discoverOpenAiModels = createOpenAiCompatibleDiscovery("openai");

interface OpenRouterApiModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  top_provider?: {
    context_length?: unknown;
    max_completion_tokens?: unknown;
  };
  architecture?: {
    input_modalities?: unknown;
  };
  supported_parameters?: unknown;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
    input_cache_read?: unknown;
    input_cache_write?: unknown;
  };
}

function parsePerTokenRateToMicrosPerMTok(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  // OpenRouter prices are USD per 1 token -> 1e12 micro-dollars per 1M tokens.
  return Math.round(num * 1_000_000_000_000);
}

function parseOpenRouterPricing(raw?: OpenRouterApiModel["pricing"]): ModelPricing | undefined {
  if (!raw) return undefined;
  const input = parsePerTokenRateToMicrosPerMTok(raw.prompt);
  const output = parsePerTokenRateToMicrosPerMTok(raw.completion);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = parsePerTokenRateToMicrosPerMTok(raw.input_cache_read);
  const cacheWrite = parsePerTokenRateToMicrosPerMTok(raw.input_cache_write);
  return {
    inputMicrosUsdPerMTok: input,
    outputMicrosUsdPerMTok: output,
    ...(cacheRead !== undefined ? { cacheReadMicrosUsdPerMTok: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteMicrosUsdPerMTok: cacheWrite } : {}),
  };
}

function parseOpenRouterModalities(raw: unknown): ModelInputModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const modalities: ModelInputModality[] = [];
  for (const item of raw) {
    if (item === "text" || item === "image" || item === "pdf") {
      modalities.push(item);
    } else if (item === "file" && !modalities.includes("pdf")) {
      modalities.push("pdf");
    }
  }
  return modalities.length > 0 ? modalities : undefined;
}

function parseOpenRouterModel(entry: OpenRouterApiModel): ModelSpec | null {
  if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return null;

  const contextWindow =
    typeof entry.top_provider?.context_length === "number" && entry.top_provider.context_length > 0
      ? entry.top_provider.context_length
      : typeof entry.context_length === "number" && entry.context_length > 0
        ? entry.context_length
        : undefined;

  const maxOutputTokens =
    typeof entry.top_provider?.max_completion_tokens === "number" &&
    entry.top_provider.max_completion_tokens > 0
      ? entry.top_provider.max_completion_tokens
      : undefined;

  const inputModalities = parseOpenRouterModalities(entry.architecture?.input_modalities);
  const params = Array.isArray(entry.supported_parameters)
    ? entry.supported_parameters.filter((p): p is string => typeof p === "string")
    : undefined;
  const pricing = parseOpenRouterPricing(entry.pricing);

  return {
    providerId: "openrouter",
    modelId: entry.id,
    ...(typeof entry.name === "string" && entry.name ? { displayName: entry.name } : {}),
    capabilities: {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(inputModalities !== undefined ? { inputModalities } : {}),
      ...(params !== undefined
        ? {
            supportsTools: params.includes("tools"),
            thinking: {
              supported: params.includes("reasoning") || params.includes("include_reasoning"),
            },
          }
        : {}),
      ...(pricing?.cacheReadMicrosUsdPerMTok !== undefined ||
      pricing?.cacheWriteMicrosUsdPerMTok !== undefined
        ? { supportsPromptCache: true }
        : {}),
    },
    ...(pricing !== undefined ? { pricing } : {}),
  };
}

export async function discoverOpenRouterModels(
  ctx: DiscoverModelsContext,
): Promise<DiscoverModelsResult> {
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const base = cleanBaseUrl(ctx.baseUrl);
  const isAccountScoped = Boolean(ctx.token);
  const url = isAccountScoped ? `${base}/models/user` : `${base}/models`;

  const resp = await fetchResponse(fetchFn, url, {
    method: "GET",
    headers: buildDiscoveryHeaders(
      ctx.token ? { authorization: `Bearer ${ctx.token}` } : {},
      ctx.etag,
    ),
    signal: ctx.signal,
  });

  if (resp.status === 304) return { notModified: true };
  // Proxy endpoints may omit `/models/user`; degrade cleanly without wiping builtin/global specs.
  if (isAccountScoped && (resp.status === 401 || resp.status === 403 || resp.status === 404)) {
    await resp.body?.cancel().catch(() => {});
    return { notModified: false, restrictToDiscovered: false, models: [] };
  }
  if (!resp.ok) throw await responseError(resp);

  const json = (await parseJsonOrThrow(resp, "OpenRouter models")) as {
    data?: unknown[];
  };
  const items = Array.isArray(json?.data) ? json.data : [];
  const models: ModelSpec[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const spec = parseOpenRouterModel(item as OpenRouterApiModel);
    if (spec) models.push(spec);
  }

  return {
    notModified: false,
    ...(isAccountScoped ? { restrictToDiscovered: true } : {}),
    ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
    models,
  };
}

export async function discoverOllamaModels(
  ctx: DiscoverModelsContext,
): Promise<DiscoverModelsResult> {
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const base = cleanBaseUrl(ctx.baseUrl);
  const rootUrl = base.endsWith("/v1") ? base.slice(0, -3) : base;
  const tagsUrl = `${rootUrl}/api/tags`;

  const resp = await fetchResponse(fetchFn, tagsUrl, {
    method: "GET",
    headers: buildDiscoveryHeaders(
      ctx.token ? { authorization: `Bearer ${ctx.token}` } : {},
      ctx.etag,
    ),
    signal: ctx.signal,
  });

  if (resp.status === 304) return { notModified: true };
  if (resp.status === 404) {
    await resp.body?.cancel().catch(() => {});
    return createOpenAiCompatibleDiscovery("ollama", { restrictToDiscovered: true })(ctx);
  }
  if (!resp.ok) throw await responseError(resp);

  const json = (await parseJsonOrThrow(resp, "Ollama tags")) as {
    models?: Array<{ name?: unknown; model?: unknown }>;
  };
  const items = Array.isArray(json?.models) ? json.models : [];
  const models: ModelSpec[] = [];
  for (const item of items) {
    const id =
      typeof item?.model === "string" && item.model.trim()
        ? item.model
        : typeof item?.name === "string" && item.name.trim()
          ? item.name
          : null;
    if (!id) continue;
    models.push({
      providerId: "ollama",
      modelId: id,
      displayName: id,
      pricing: {
        inputMicrosUsdPerMTok: 0,
        outputMicrosUsdPerMTok: 0,
      },
    });
  }

  return {
    notModified: false,
    restrictToDiscovered: true,
    ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
    models,
  };
}

interface CodexModelEntry {
  slug?: unknown;
  id?: unknown;
  display_name?: unknown;
  name?: unknown;
  context_window?: unknown;
  max_output_tokens?: unknown;
  input_modalities?: unknown;
  supported_in_api?: unknown;
}

/**
 * Discovers ChatGPT Plus/Pro models for `openai-codex` using the user's Codex OAuth token.
 * Calls `GET <baseUrl>/codex/models` with `Authorization` and `chatgpt-account-id`.
 */
export async function discoverOpenAICodexModels(
  ctx: DiscoverModelsContext,
): Promise<DiscoverModelsResult> {
  if (!ctx.token) {
    return { notModified: false, models: [] };
  }
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const base = cleanBaseUrl(ctx.baseUrl);
  const url = base.endsWith("/codex") ? `${base}/models` : `${base}/codex/models`;
  const accountId = extractCodexAccountId(ctx.token);

  const resp = await fetchResponse(fetchFn, url, {
    method: "GET",
    headers: buildDiscoveryHeaders(
      {
        authorization: `Bearer ${ctx.token}`,
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
        originator: "duya",
      },
      ctx.etag,
    ),
    signal: ctx.signal,
  });

  if (resp.status === 304) return { notModified: true };
  // If endpoint is unavailable on a custom proxy, retain builtin openai-codex catalog cleanly.
  if (resp.status === 404) {
    await resp.body?.cancel().catch(() => {});
    return { notModified: false, restrictToDiscovered: false, models: [] };
  }
  if (!resp.ok) throw await responseError(resp);

  const json = (await parseJsonOrThrow(resp, "OpenAI Codex models")) as {
    models?: unknown[];
    data?: unknown[];
  };
  const items = Array.isArray(json?.models)
    ? json.models
    : Array.isArray(json?.data)
      ? json.data
      : [];

  const models: ModelSpec[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as CodexModelEntry;
    if (item.supported_in_api === false) continue;
    const modelId =
      typeof item.slug === "string" && item.slug.trim()
        ? item.slug
        : typeof item.id === "string" && item.id.trim()
          ? item.id
          : null;
    if (!modelId) continue;

    const displayName =
      typeof item.display_name === "string" && item.display_name
        ? item.display_name
        : typeof item.name === "string" && item.name
          ? item.name
          : undefined;
    const contextWindow =
      typeof item.context_window === "number" && item.context_window > 0
        ? item.context_window
        : undefined;
    const maxOutputTokens =
      typeof item.max_output_tokens === "number" && item.max_output_tokens > 0
        ? item.max_output_tokens
        : undefined;

    models.push({
      providerId: "openai-codex",
      modelId,
      ...(displayName ? { displayName } : {}),
      capabilities: {
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        supportsTools: true,
        supportsPromptCache: true,
        thinking: { supported: true },
      },
    });
  }

  return {
    notModified: false,
    restrictToDiscovered: models.length > 0,
    ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
    models,
  };
}

/**
 * Discovers Copilot-enabled models from `GET <copilotBaseUrl>/models` using
 * the exchanged Copilot API token and VS Code Copilot headers.
 */
export async function discoverGitHubCopilotModels(
  ctx: DiscoverModelsContext,
): Promise<DiscoverModelsResult> {
  if (!ctx.token) {
    return { notModified: false, models: [] };
  }
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const resolvedBase = getGitHubCopilotBaseUrl(ctx.token);
  const base = ctx.baseUrl && ctx.baseUrl !== "https://api.individual.githubcopilot.com"
    ? cleanBaseUrl(ctx.baseUrl)
    : resolvedBase;
  const url = `${base}/models`;

  const resp = await fetchResponse(fetchFn, url, {
    method: "GET",
    headers: buildDiscoveryHeaders(
      {
        authorization: `Bearer ${ctx.token}`,
        ...GITHUB_COPILOT_HEADERS,
        "x-github-api-version": "2026-06-01",
      },
      ctx.etag,
    ),
    signal: ctx.signal,
  });

  if (resp.status === 304) return { notModified: true };
  if (!resp.ok) throw await responseError(resp);

  const json = (await parseJsonOrThrow(resp, "GitHub Copilot models")) as {
    data?: unknown[];
  };
  const items = Array.isArray(json?.data) ? json.data : [];
  const models: ModelSpec[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    const policy = item.policy as Record<string, unknown> | undefined;
    if (policy?.state === "disabled") continue;
    const caps = item.capabilities as Record<string, unknown> | undefined;
    const supports = caps?.supports as Record<string, unknown> | undefined;
    if (supports?.tool_calls === false) continue;

    models.push({
      providerId: "github-copilot",
      modelId: item.id,
      ...(typeof item.name === "string" && item.name ? { displayName: item.name } : {}),
      capabilities: {
        supportsTools: true,
      },
    });
  }

  return {
    notModified: false,
    restrictToDiscovered: models.length > 0,
    ...(resp.headers.get("etag") ? { etag: resp.headers.get("etag") ?? undefined } : {}),
    models,
  };
}
