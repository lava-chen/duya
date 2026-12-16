import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODELS_DEV_URL = "https://models.dev/experimental/v2.0/api.json";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const VERCEL_AI_GATEWAY_URL = "https://ai-gateway.vercel.sh/v1/models";
const NVIDIA_MODELS_URL = "https://integrate.api.nvidia.com/v1/models";

const QWEN_INDIVIDUAL_MODEL_IDS = new Set([
  "deepseek-v4-flash-0731",
  "deepseek-v4-pro",
  "deepseek-v4-pro-0813",
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017",
  "glm-5.2",
  "glm-5.3",
  "qwen3.6-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.8-flash",
  "qwen3.8-max",
  "qwen4-max",
]);

const AZURE_CONTEXT_OVERRIDES = {
  "gpt-5.4": 1_050_000,
  "gpt-5.5": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-6-astra": 1_050_000,
  "gpt-6-luna": 1_050_000,
  "gpt-6-sol": 1_050_000,
  "gpt-6.1-sol": 1_050_000,
  "gpt-6.1-terra": 1_050_000,
  "gpt-6.2-astra": 1_050_000,
  "gpt-6.2-sol": 1_050_000,
};

const KIMI_CODING_IMPLIED_COSTS = {
  k3: { inputMicrosUsdPerMTok: 3_000_000, outputMicrosUsdPerMTok: 15_000_000, cacheReadMicrosUsdPerMTok: 300_000, cacheWriteMicrosUsdPerMTok: 0 },
  "k3-256k": { inputMicrosUsdPerMTok: 3_000_000, outputMicrosUsdPerMTok: 15_000_000, cacheReadMicrosUsdPerMTok: 300_000, cacheWriteMicrosUsdPerMTok: 0 },
  "k3.1-pro": { inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 10_000_000, cacheReadMicrosUsdPerMTok: 200_000, cacheWriteMicrosUsdPerMTok: 0 },
  "k3.1-pro-highspeed": { inputMicrosUsdPerMTok: 4_000_000, outputMicrosUsdPerMTok: 20_000_000, cacheReadMicrosUsdPerMTok: 200_000, cacheWriteMicrosUsdPerMTok: 0 },
  "kimi-for-coding": { inputMicrosUsdPerMTok: 950_000, outputMicrosUsdPerMTok: 4_000_000, cacheReadMicrosUsdPerMTok: 190_000, cacheWriteMicrosUsdPerMTok: 0 },
  "kimi-for-coding-highspeed": { inputMicrosUsdPerMTok: 1_900_000, outputMicrosUsdPerMTok: 8_000_000, cacheReadMicrosUsdPerMTok: 380_000, cacheWriteMicrosUsdPerMTok: 0 },
};

const MINIMAX_HIDDEN_IDS = new Set([
  "MiniMax-M2",
  "MiniMax-M2.1",
  "MiniMax-M2.5",
  "MiniMax-M2.5-highspeed",
]);

const MODELS_DEV_PROVIDER_SPECS = [
  { providerId: "amazon-bedrock", source: "amazon-bedrock", include: (e) => e.id !== "anthropic.claude-opus-5" && !e.id.startsWith("ai21.jamba") && !e.id.startsWith("mistral.mistral-7b-instruct-v0") },
  { providerId: "ant-ling", source: "bailing", skipDeprecated: true },
  { providerId: "anthropic", source: "anthropic" },
  { providerId: "baseten", source: "baseten", skipDeprecated: true },
  { providerId: "cerebras", source: "cerebras" },
  { providerId: "cloudflare-ai-gateway", source: "cloudflare-ai-gateway" },
  { providerId: "cloudflare-workers-ai", source: "cloudflare-workers-ai" },
  { providerId: "deepseek", source: "deepseek" },
  { providerId: "fireworks", source: "fireworks-ai" },
  { providerId: "github-copilot", source: "github-copilot" },
  { providerId: "google", source: "google" },
  { providerId: "google-vertex", source: "google-vertex", include: (e) => e.id.startsWith("gemini-") && e.id !== "gemini-3.1-flash-lite-preview" },
  { providerId: "groq", source: "groq" },
  { providerId: "huggingface", source: "huggingface" },
  { providerId: "kimi-coding", source: "kimi-code-plan-global" },
  { providerId: "meta", source: "meta" },
  { providerId: "minimax", source: "minimax", include: (e) => !MINIMAX_HIDDEN_IDS.has(e.id) },
  { providerId: "minimax-cn", source: "minimax-cn", include: (e) => !MINIMAX_HIDDEN_IDS.has(e.id) },
  { providerId: "mistral", source: "mistral" },
  { providerId: "moonshotai", source: "moonshotai" },
  { providerId: "moonshotai-cn", source: "moonshotai-cn" },
  { providerId: "nvidia", source: "nvidia" },
  { providerId: "openai", source: "openai", include: (e) => e.id !== "gpt-5.6" },
  { providerId: "opencode", source: "opencode", skipDeprecated: true, include: (e) => e.id !== "gpt-5.3-codex-spark" },
  { providerId: "opencode-go", source: "opencode-go", skipDeprecated: true, include: (e) => e.id !== "gpt-5.3-codex-spark" },
  { providerId: "qwen-token-plan", source: "alibaba-token-plan", skipDeprecated: true },
  { providerId: "qwen-token-plan-cn", source: "alibaba-token-plan-cn", skipDeprecated: true },
  { providerId: "qwen-token-plan-individual", source: "alibaba-token-plan", skipDeprecated: true, include: (e) => QWEN_INDIVIDUAL_MODEL_IDS.has(e.id) },
  { providerId: "qwen-token-plan-individual-cn", source: "alibaba-token-plan-cn", skipDeprecated: true, include: (e) => QWEN_INDIVIDUAL_MODEL_IDS.has(e.id) },
  { providerId: "together", source: "togetherai", skipDeprecated: true },
  { providerId: "xai", source: "xai" },
  { providerId: "xiaomi", source: "xiaomi", skipDeprecated: true },
  { providerId: "xiaomi-token-plan-ams", source: "xiaomi-token-plan-ams", skipDeprecated: true },
  { providerId: "xiaomi-token-plan-cn", source: "xiaomi-token-plan-cn", skipDeprecated: true },
  { providerId: "xiaomi-token-plan-sgp", source: "xiaomi-token-plan-sgp", skipDeprecated: true },
  { providerId: "zai", source: "zai-coding-plan" },
  { providerId: "zai-coding-cn", source: "zhipuai-coding-plan" },
];

function toMicros(usdPerMTok) {
  if (typeof usdPerMTok !== "number" || !Number.isFinite(usdPerMTok) || usdPerMTok < 0) {
    return undefined;
  }
  return Math.round(usdPerMTok * 1_000_000);
}

function toMicrosFromPerToken(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.round(num * 1_000_000_000_000);
}

function firstPrice(write) {
  if (typeof write === "number") return write;
  if (write && typeof write === "object") {
    const first = Object.values(write)[0];
    return typeof first === "number" ? first : undefined;
  }
  return undefined;
}

function cacheWritePrice(cache) {
  return firstPrice(cache?.write) ?? firstPrice(cache?.explicit?.write);
}

function contextThreshold(when) {
  if (!when || typeof when !== "object") return undefined;
  const keys = Object.keys(when);
  if (keys.length !== 1 || keys[0] !== "context") return undefined;
  const ctx = when.context;
  if (!ctx || typeof ctx !== "object") return undefined;
  const size = ctx.gt ?? ctx.gte;
  return typeof size === "number" ? size : undefined;
}

function normalizeModelsDevModalities(raw) {
  const modalities = [];
  for (const item of raw ?? []) {
    if (item === "text" && !modalities.includes("text")) modalities.push("text");
    else if ((item === "image" || String(item).startsWith("image/")) && !modalities.includes("image")) {
      modalities.push("image");
    } else if ((item === "pdf" || item === "application/pdf") && !modalities.includes("pdf")) {
      modalities.push("pdf");
    }
  }
  return modalities.length > 0 ? modalities : ["text"];
}

function normalizeModelsDevPricing(cost) {
  const input = cost?.text?.input;
  const output = cost?.text?.output;
  if (!input || !output) return undefined;
  if ((input.unit && input.unit !== "token") || (output.unit && output.unit !== "token")) {
    return undefined;
  }
  const inMicros = toMicros(input.price);
  const outMicros = toMicros(output.price);
  if (inMicros === undefined || outMicros === undefined) return undefined;

  const cacheRead = toMicros(input.cache?.read);
  const cacheWrite = toMicros(cacheWritePrice(input.cache));

  const tierMap = new Map();
  const ensureTier = (above) => {
    let entry = tierMap.get(above);
    if (!entry) {
      entry = { aboveInputTokens: above };
      tierMap.set(above, entry);
    }
    return entry;
  };

  for (const ov of input.overrides ?? []) {
    const above = contextThreshold(ov.when);
    if (above === undefined) continue;
    const t = ensureTier(above);
    const p = toMicros(ov.price);
    if (p !== undefined) t.inputMicrosUsdPerMTok = p;
    const cr = toMicros(ov.cache?.read);
    if (cr !== undefined) t.cacheReadMicrosUsdPerMTok = cr;
    const cw = toMicros(cacheWritePrice(ov.cache));
    if (cw !== undefined) t.cacheWriteMicrosUsdPerMTok = cw;
  }
  for (const ov of output.overrides ?? []) {
    const above = contextThreshold(ov.when);
    if (above === undefined) continue;
    const p = toMicros(ov.price);
    if (p !== undefined) ensureTier(above).outputMicrosUsdPerMTok = p;
  }

  const tiers = [...tierMap.values()]
    .sort((a, b) => a.aboveInputTokens - b.aboveInputTokens)
    .map((t) => ({
      aboveInputTokens: t.aboveInputTokens,
      inputMicrosUsdPerMTok: t.inputMicrosUsdPerMTok ?? inMicros,
      outputMicrosUsdPerMTok: t.outputMicrosUsdPerMTok ?? outMicros,
      ...(t.cacheReadMicrosUsdPerMTok !== undefined
        ? { cacheReadMicrosUsdPerMTok: t.cacheReadMicrosUsdPerMTok }
        : {}),
      ...(t.cacheWriteMicrosUsdPerMTok !== undefined
        ? { cacheWriteMicrosUsdPerMTok: t.cacheWriteMicrosUsdPerMTok }
        : {}),
    }));

  return {
    inputMicrosUsdPerMTok: inMicros,
    outputMicrosUsdPerMTok: outMicros,
    ...(cacheRead !== undefined ? { cacheReadMicrosUsdPerMTok: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteMicrosUsdPerMTok: cacheWrite } : {}),
    ...(tiers.length > 0 ? { tiers } : {}),
  };
}

function normalizeModelsDevEntry(providerId, entry, overrideModelId) {
  if (!entry || entry.type !== "chat" || typeof entry.id !== "string" || !entry.id) return null;
  if (entry.capabilities?.tools?.supported !== true) return null;
  if (!(entry.modalities?.output ?? []).includes("text")) return null;

  const contextWindow = typeof entry.limit?.context === "number" && entry.limit.context > 0
    ? entry.limit.context
    : undefined;
  const maxOutputTokens = typeof entry.limit?.output === "number" && entry.limit.output > 0
    ? entry.limit.output
    : undefined;

  const reasoningSupported = entry.capabilities?.reasoning?.supported === true;
  const effortLevels = Array.isArray(entry.capabilities?.reasoning?.effort)
    ? entry.capabilities.reasoning.effort.filter((e) => typeof e === "string")
    : undefined;

  const pricing = normalizeModelsDevPricing(entry.cost);
  const supportsPromptCache =
    Boolean(entry.capabilities?.cache) ||
    pricing?.cacheReadMicrosUsdPerMTok !== undefined ||
    pricing?.cacheWriteMicrosUsdPerMTok !== undefined;

  return {
    providerId,
    modelId: overrideModelId ?? entry.id,
    ...(typeof entry.name === "string" && entry.name ? { displayName: entry.name } : {}),
    capabilities: {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      inputModalities: normalizeModelsDevModalities(entry.modalities?.input),
      supportsTools: true,
      supportsPromptCache,
      thinking: {
        supported: reasoningSupported,
        ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
      },
    },
    ...(pricing !== undefined ? { pricing } : {}),
    source: "builtin",
  };
}

function normalizeOpenRouterEntry(entry) {
  if (!entry || typeof entry.id !== "string" || !entry.id) return null;
  const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
  if (!params.includes("tools")) return null;

  const inputModalities = [];
  for (const mod of entry.architecture?.input_modalities ?? []) {
    if (mod === "text" || mod === "image" || mod === "pdf") {
      if (!inputModalities.includes(mod)) inputModalities.push(mod);
    } else if (mod === "file" && !inputModalities.includes("pdf")) {
      inputModalities.push("pdf");
    }
  }
  if (inputModalities.length === 0) inputModalities.push("text");

  const inputMicros = toMicrosFromPerToken(entry.pricing?.prompt);
  const outputMicros = toMicrosFromPerToken(entry.pricing?.completion);
  const cacheRead = toMicrosFromPerToken(entry.pricing?.input_cache_read);
  const cacheWrite = toMicrosFromPerToken(entry.pricing?.input_cache_write);
  const pricing =
    inputMicros !== undefined && outputMicros !== undefined
      ? {
          inputMicrosUsdPerMTok: inputMicros,
          outputMicrosUsdPerMTok: outputMicros,
          ...(cacheRead !== undefined ? { cacheReadMicrosUsdPerMTok: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteMicrosUsdPerMTok: cacheWrite } : {}),
        }
      : undefined;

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

  return {
    providerId: "openrouter",
    modelId: entry.id,
    ...(typeof entry.name === "string" && entry.name ? { displayName: entry.name } : {}),
    capabilities: {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      inputModalities,
      supportsTools: true,
      supportsPromptCache: cacheRead !== undefined || cacheWrite !== undefined,
      thinking: {
        supported: params.includes("reasoning") || params.includes("include_reasoning"),
      },
    },
    ...(pricing !== undefined ? { pricing } : {}),
    source: "builtin",
  };
}

function normalizeVercelAiGatewayEntry(entry) {
  if (!entry || typeof entry.id !== "string" || !entry.id) return null;
  if (entry.type === "evaluation") return null;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  if (!tags.includes("tool-use")) return null;

  const inputMicros = toMicrosFromPerToken(entry.pricing?.input);
  const outputMicros = toMicrosFromPerToken(entry.pricing?.output);
  const cacheRead = toMicrosFromPerToken(entry.pricing?.input_cache_read);
  const cacheWrite = toMicrosFromPerToken(entry.pricing?.input_cache_write);

  const pricing =
    inputMicros !== undefined && outputMicros !== undefined
      ? {
          inputMicrosUsdPerMTok: inputMicros,
          outputMicrosUsdPerMTok: outputMicros,
          ...(cacheRead !== undefined ? { cacheReadMicrosUsdPerMTok: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteMicrosUsdPerMTok: cacheWrite } : {}),
        }
      : undefined;

  return {
    providerId: "vercel-ai-gateway",
    modelId: entry.id,
    ...(typeof entry.name === "string" && entry.name ? { displayName: entry.name } : {}),
    capabilities: {
      ...(typeof entry.context_window === "number" && entry.context_window > 0
        ? { contextWindow: entry.context_window }
        : {}),
      ...(typeof entry.max_tokens === "number" && entry.max_tokens > 0
        ? { maxOutputTokens: entry.max_tokens }
        : {}),
      inputModalities: tags.includes("vision") ? ["text", "image"] : ["text"],
      supportsTools: true,
      supportsPromptCache: cacheRead !== undefined || cacheWrite !== undefined,
      thinking: { supported: tags.includes("reasoning") },
    },
    ...(pricing !== undefined ? { pricing } : {}),
    source: "builtin",
  };
}

async function fetchJsonWithRetry(url, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 400 * i));
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!resp.ok) throw new Error(`${url} failed: ${resp.status}`);
      return await resp.json();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function main() {
  const modelsDev = await fetchJsonWithRetry(MODELS_DEV_URL);

  let openRouter = null;
  try {
    openRouter = await fetchJsonWithRetry(OPENROUTER_MODELS_URL);
  } catch (err) {
    console.warn(`OpenRouter direct fetch failed (${err.message}); falling back to models.dev openrouter.`);
  }

  let vercelGateway = null;
  try {
    vercelGateway = await fetchJsonWithRetry(VERCEL_AI_GATEWAY_URL);
  } catch (err) {
    console.warn(`Vercel AI Gateway fetch failed (${err.message}); falling back to models.dev vercel.`);
  }

  let nvidiaLiveIds = null;
  try {
    const nim = await fetchJsonWithRetry(NVIDIA_MODELS_URL, 2);
    if (Array.isArray(nim?.data)) {
      nvidiaLiveIds = new Map();
      for (const m of nim.data) {
        if (typeof m?.id === "string") {
          nvidiaLiveIds.set(m.id, m.id);
          nvidiaLiveIds.set(m.id.toLowerCase().replaceAll("_", "."), m.id);
        }
      }
    }
  } catch (err) {
    console.warn(`NVIDIA NIM live fetch failed (${err.message}); using models.dev nvidia entries directly.`);
  }

  const specs = [];
  const zaiPaygPricing = new Map();
  for (const raw of Object.values(modelsDev.zai?.models ?? {})) {
    const p = normalizeModelsDevPricing(raw?.cost);
    if (raw?.id && p) zaiPaygPricing.set(raw.id, p);
  }

  for (const cfg of MODELS_DEV_PROVIDER_SPECS) {
    const rawList = Object.values(modelsDev[cfg.source]?.models ?? {});
    rawList.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const raw of rawList) {
      if (cfg.skipDeprecated && raw.status === "deprecated") continue;
      if (cfg.include && !cfg.include(raw)) continue;

      let overrideId;
      if (cfg.providerId === "nvidia" && nvidiaLiveIds) {
        const matched = nvidiaLiveIds.get(raw.id) ?? nvidiaLiveIds.get(String(raw.id).toLowerCase().replaceAll("_", "."));
        if (!matched) continue;
        overrideId = matched;
      }

      const normalized = normalizeModelsDevEntry(cfg.providerId, raw, overrideId);
      if (!normalized) continue;

      if (cfg.providerId === "kimi-coding" && KIMI_CODING_IMPLIED_COSTS[normalized.modelId]) {
        const implied = KIMI_CODING_IMPLIED_COSTS[normalized.modelId];
        if (!normalized.pricing || normalized.pricing.inputMicrosUsdPerMTok === 0) {
          normalized.pricing = implied;
        }
      }
      if ((cfg.providerId === "zai" || cfg.providerId === "zai-coding-cn") && zaiPaygPricing.has(normalized.modelId)) {
        normalized.pricing = zaiPaygPricing.get(normalized.modelId);
      }

      specs.push(normalized);
    }
  }

  // Derive Azure Foundry models from OpenAI + DeepSeek V4 Pro, matching pi's catalog/providers/azure.ts.
  const azureSeen = new Set();
  for (const raw of Object.values(modelsDev.openai?.models ?? {})) {
    if (raw.id === "gpt-5.6" || !raw.api?.responses) continue;
    const normalized = normalizeModelsDevEntry("azure", raw);
    if (!normalized) continue;
    if (AZURE_CONTEXT_OVERRIDES[normalized.modelId]) {
      normalized.capabilities = {
        ...normalized.capabilities,
        contextWindow: AZURE_CONTEXT_OVERRIDES[normalized.modelId],
      };
    }
    azureSeen.add(normalized.modelId);
    specs.push(normalized);
  }
  const dsPro = modelsDev.deepseek?.models?.["deepseek-v4-pro"];
  if (dsPro && !azureSeen.has("deepseek-v4-pro")) {
    const normalized = normalizeModelsDevEntry("azure", dsPro);
    if (normalized) {
      normalized.pricing = {
        inputMicrosUsdPerMTok: 1_925_000,
        outputMicrosUsdPerMTok: 3_828_000,
        cacheReadMicrosUsdPerMTok: 165_000,
        cacheWriteMicrosUsdPerMTok: 0,
      };
      specs.push(normalized);
    }
  }

  // Mirror cloudflare-workers-ai models into cloudflare-ai-gateway under workers-ai/<id>.
  const cfGwExisting = new Set(
    specs.filter((s) => s.providerId === "cloudflare-ai-gateway").map((s) => s.modelId),
  );
  for (const raw of Object.values(modelsDev["cloudflare-workers-ai"]?.models ?? {})) {
    const normalized = normalizeModelsDevEntry("cloudflare-ai-gateway", raw, `workers-ai/${raw.id}`);
    if (normalized && !cfGwExisting.has(normalized.modelId)) {
      cfGwExisting.add(normalized.modelId);
      specs.push(normalized);
    }
  }

  // OpenRouter
  if (openRouter && Array.isArray(openRouter.data)) {
    const orModels = [...openRouter.data].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const raw of orModels) {
      const normalized = normalizeOpenRouterEntry(raw);
      if (normalized) specs.push(normalized);
    }
  } else {
    for (const raw of Object.values(modelsDev.openrouter?.models ?? {})) {
      const normalized = normalizeModelsDevEntry("openrouter", raw);
      if (normalized) specs.push(normalized);
    }
  }

  // Vercel AI Gateway
  if (vercelGateway && Array.isArray(vercelGateway.data)) {
    const gwModels = [...vercelGateway.data].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const raw of gwModels) {
      const normalized = normalizeVercelAiGatewayEntry(raw);
      if (normalized) specs.push(normalized);
    }
  } else {
    for (const raw of Object.values(modelsDev.vercel?.models ?? {})) {
      const normalized = normalizeModelsDevEntry("vercel-ai-gateway", raw);
      if (normalized) specs.push(normalized);
    }
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const outPath = path.resolve(here, "../src/catalog/data.generated.ts");
  const content = [
    "// Auto-generated by scripts/sync-catalog.mjs. Do not edit manually.",
    "// Run `npm run -w @duya/ai sync-catalog` to refresh from models.dev, OpenRouter, Vercel AI Gateway, and NVIDIA NIM.",
    'import type { ModelSpec } from "../core/schema.js";',
    "",
    `export const GENERATED_BUILTIN_MODELS: readonly ModelSpec[] = ${JSON.stringify(specs, null, 2)};`,
    "",
  ].join("\n");

  fs.writeFileSync(outPath, content, "utf8");
  const counts = {};
  for (const s of specs) counts[s.providerId] = (counts[s.providerId] ?? 0) + 1;
  console.log(`Wrote ${specs.length} models across ${Object.keys(counts).length} providers to ${outPath}`);
  console.log(counts);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
