import {
  buildModelIndex,
  buildModelKey,
  mergeModelSpec,
  resolveModelFromIndex,
  type ModelFamilyRule,
} from "./index.js";
import { GENERATED_BUILTIN_MODELS } from "./data.generated.js";
import type { ModelProtocol } from "./legacy.js";
import type { ModelSpec, ResolvedModelSpec } from "../core/schema.js";

const ANTHROPIC_BUILTIN_MODELS: readonly ModelSpec[] = [
  {
    providerId: "anthropic",
    modelId: "claude-opus-4-1-20250805",
    displayName: "Claude Opus 4.1",
    aliases: ["claude-opus-4-1", "claude-opus-4", "claude-opus-4-20250514"],
    canonicalFamily: "claude-opus-4",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      inputModalities: ["text", "image", "pdf"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 15_000_000,
      outputMicrosUsdPerMTok: 75_000_000,
      cacheReadMicrosUsdPerMTok: 1_500_000,
      cacheWriteMicrosUsdPerMTok: 18_750_000,
    },
    source: "builtin",
  },
  {
    providerId: "anthropic",
    modelId: "claude-sonnet-4-5-20250929",
    displayName: "Claude Sonnet 4.5",
    aliases: ["claude-sonnet-4-5"],
    canonicalFamily: "claude-sonnet-4-5",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      inputModalities: ["text", "image", "pdf"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 3_000_000,
      outputMicrosUsdPerMTok: 15_000_000,
      cacheReadMicrosUsdPerMTok: 300_000,
      cacheWriteMicrosUsdPerMTok: 3_750_000,
      tiers: [
        {
          aboveInputTokens: 200_000,
          inputMicrosUsdPerMTok: 6_000_000,
          outputMicrosUsdPerMTok: 22_500_000,
          cacheReadMicrosUsdPerMTok: 600_000,
          cacheWriteMicrosUsdPerMTok: 7_500_000,
        },
      ],
    },
    source: "builtin",
  },
  {
    providerId: "anthropic",
    modelId: "claude-sonnet-4-20250514",
    displayName: "Claude Sonnet 4",
    aliases: ["claude-sonnet-4"],
    canonicalFamily: "claude-sonnet-4",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      inputModalities: ["text", "image", "pdf"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 3_000_000,
      outputMicrosUsdPerMTok: 15_000_000,
      cacheReadMicrosUsdPerMTok: 300_000,
      cacheWriteMicrosUsdPerMTok: 3_750_000,
    },
    source: "builtin",
  },
  {
    providerId: "anthropic",
    modelId: "claude-3-7-sonnet-20250219",
    displayName: "Claude 3.7 Sonnet",
    aliases: ["claude-3-7-sonnet-latest", "claude-3-7-sonnet"],
    canonicalFamily: "claude-3-7-sonnet",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      inputModalities: ["text", "image", "pdf"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true },
    },
    pricing: {
      inputMicrosUsdPerMTok: 3_000_000,
      outputMicrosUsdPerMTok: 15_000_000,
      cacheReadMicrosUsdPerMTok: 300_000,
      cacheWriteMicrosUsdPerMTok: 3_750_000,
    },
    source: "builtin",
  },
  {
    providerId: "anthropic",
    modelId: "claude-3-5-sonnet-20241022",
    displayName: "Claude 3.5 Sonnet",
    aliases: ["claude-3-5-sonnet-latest", "claude-3-5-sonnet"],
    canonicalFamily: "claude-3-5-sonnet",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      inputModalities: ["text", "image", "pdf"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 3_000_000,
      outputMicrosUsdPerMTok: 15_000_000,
      cacheReadMicrosUsdPerMTok: 300_000,
      cacheWriteMicrosUsdPerMTok: 3_750_000,
    },
    source: "builtin",
  },
  {
    providerId: "anthropic",
    modelId: "claude-3-5-haiku-20241022",
    displayName: "Claude 3.5 Haiku",
    aliases: ["claude-3-5-haiku-latest", "claude-3-5-haiku"],
    canonicalFamily: "claude-3-5-haiku",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 800_000,
      outputMicrosUsdPerMTok: 4_000_000,
      cacheReadMicrosUsdPerMTok: 80_000,
      cacheWriteMicrosUsdPerMTok: 1_000_000,
    },
    source: "builtin",
  },
];

const OPENAI_BUILTIN_MODELS: readonly ModelSpec[] = [
  {
    providerId: "openai",
    modelId: "gpt-4o",
    displayName: "GPT-4o",
    canonicalFamily: "gpt-4o",
    capabilities: {
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 2_500_000,
      outputMicrosUsdPerMTok: 10_000_000,
      cacheReadMicrosUsdPerMTok: 1_250_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "gpt-4o-mini",
    displayName: "GPT-4o mini",
    canonicalFamily: "gpt-4o-mini",
    capabilities: {
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 150_000,
      outputMicrosUsdPerMTok: 600_000,
      cacheReadMicrosUsdPerMTok: 75_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "gpt-4.1",
    displayName: "GPT-4.1",
    canonicalFamily: "gpt-4.1",
    capabilities: {
      contextWindow: 1_047_576,
      maxOutputTokens: 32_768,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 2_000_000,
      outputMicrosUsdPerMTok: 8_000_000,
      cacheReadMicrosUsdPerMTok: 500_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "gpt-4.1-mini",
    displayName: "GPT-4.1 mini",
    canonicalFamily: "gpt-4.1-mini",
    capabilities: {
      contextWindow: 1_047_576,
      maxOutputTokens: 32_768,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 400_000,
      outputMicrosUsdPerMTok: 1_600_000,
      cacheReadMicrosUsdPerMTok: 100_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "gpt-4.1-nano",
    displayName: "GPT-4.1 nano",
    canonicalFamily: "gpt-4.1-nano",
    capabilities: {
      contextWindow: 1_047_576,
      maxOutputTokens: 32_768,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: false },
    },
    pricing: {
      inputMicrosUsdPerMTok: 100_000,
      outputMicrosUsdPerMTok: 400_000,
      cacheReadMicrosUsdPerMTok: 25_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "o3",
    displayName: "o3",
    canonicalFamily: "o3",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 100_000,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 2_000_000,
      outputMicrosUsdPerMTok: 8_000_000,
      cacheReadMicrosUsdPerMTok: 500_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "o3-mini",
    displayName: "o3-mini",
    canonicalFamily: "o3-mini",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 100_000,
      inputModalities: ["text"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 1_100_000,
      outputMicrosUsdPerMTok: 4_400_000,
      cacheReadMicrosUsdPerMTok: 550_000,
    },
    source: "builtin",
  },
  {
    providerId: "openai",
    modelId: "o4-mini",
    displayName: "o4-mini",
    canonicalFamily: "o4-mini",
    capabilities: {
      contextWindow: 200_000,
      maxOutputTokens: 100_000,
      inputModalities: ["text", "image"],
      supportsTools: true,
      supportsPromptCache: true,
      thinking: { supported: true, effortLevels: ["low", "medium", "high"] },
    },
    pricing: {
      inputMicrosUsdPerMTok: 1_100_000,
      outputMicrosUsdPerMTok: 4_400_000,
      cacheReadMicrosUsdPerMTok: 275_000,
    },
    source: "builtin",
  },
];

const OPENROUTER_MODEL_MAPPINGS: ReadonlyArray<{
  openRouterId: string;
  aliases?: readonly string[];
  sourceSpec: ModelSpec;
}> = [
  { openRouterId: "anthropic/claude-opus-4", aliases: ["anthropic/claude-opus-4.1"], sourceSpec: ANTHROPIC_BUILTIN_MODELS[0] },
  { openRouterId: "anthropic/claude-sonnet-4.5", sourceSpec: ANTHROPIC_BUILTIN_MODELS[1] },
  { openRouterId: "anthropic/claude-sonnet-4", sourceSpec: ANTHROPIC_BUILTIN_MODELS[2] },
  { openRouterId: "anthropic/claude-3.7-sonnet", aliases: ["anthropic/claude-3-7-sonnet"], sourceSpec: ANTHROPIC_BUILTIN_MODELS[3] },
  { openRouterId: "anthropic/claude-3.5-sonnet", aliases: ["anthropic/claude-3-5-sonnet"], sourceSpec: ANTHROPIC_BUILTIN_MODELS[4] },
  { openRouterId: "anthropic/claude-3.5-haiku", aliases: ["anthropic/claude-3-5-haiku"], sourceSpec: ANTHROPIC_BUILTIN_MODELS[5] },
  ...OPENAI_BUILTIN_MODELS.map((spec) => ({
    openRouterId: `openai/${spec.modelId}`,
    sourceSpec: spec,
  })),
];

const OPENROUTER_BUILTIN_MODELS: readonly ModelSpec[] = OPENROUTER_MODEL_MAPPINGS.map(
  ({ openRouterId, aliases, sourceSpec }) => ({
    ...sourceSpec,
    providerId: "openrouter",
    modelId: openRouterId,
    ...(aliases ? { aliases } : {}),
    source: "builtin",
  }),
);

const OPENAI_CODEX_BUILTIN_MODELS: readonly ModelSpec[] = [
  {
    providerId: "openai-codex",
    modelId: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 8_000_000, outputMicrosUsdPerMTok: 40_000_000, cacheReadMicrosUsdPerMTok: 400_000, cacheWriteMicrosUsdPerMTok: 10_000_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    capabilities: { contextWindow: 500_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 10_000_000, cacheReadMicrosUsdPerMTok: 100_000, cacheWriteMicrosUsdPerMTok: 2_500_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    capabilities: { contextWindow: 500_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 10_000_000, cacheReadMicrosUsdPerMTok: 100_000, cacheWriteMicrosUsdPerMTok: 2_500_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    capabilities: { contextWindow: 500_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 1_000_000, outputMicrosUsdPerMTok: 5_000_000, cacheReadMicrosUsdPerMTok: 50_000, cacheWriteMicrosUsdPerMTok: 1_250_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 10_000_000, outputMicrosUsdPerMTok: 50_000_000, cacheReadMicrosUsdPerMTok: 1_000_000, cacheWriteMicrosUsdPerMTok: 12_500_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6-sol",
    displayName: "GPT-6 Sol",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 10_000_000, cacheReadMicrosUsdPerMTok: 200_000, cacheWriteMicrosUsdPerMTok: 2_500_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 100_000, outputMicrosUsdPerMTok: 500_000, cacheReadMicrosUsdPerMTok: 10_000, cacheWriteMicrosUsdPerMTok: 125_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-5.6-sol",
    displayName: "GPT-5.6 Sol",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 4_000_000, outputMicrosUsdPerMTok: 20_000_000, cacheReadMicrosUsdPerMTok: 400_000, cacheWriteMicrosUsdPerMTok: 5_000_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-5.6-terra",
    displayName: "GPT-5.6 Terra",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 2_000_000, outputMicrosUsdPerMTok: 12_000_000, cacheReadMicrosUsdPerMTok: 200_000, cacheWriteMicrosUsdPerMTok: 2_500_000 },
    source: "builtin",
  },
  {
    providerId: "openai-codex",
    modelId: "gpt-5.6-luna",
    displayName: "GPT-5.6 Luna",
    capabilities: { contextWindow: 272_000, maxOutputTokens: 128_000, inputModalities: ["text", "image"], supportsTools: true, supportsPromptCache: true, thinking: { supported: true } },
    pricing: { inputMicrosUsdPerMTok: 200_000, outputMicrosUsdPerMTok: 1_200_000, cacheReadMicrosUsdPerMTok: 20_000, cacheWriteMicrosUsdPerMTok: 250_000 },
    source: "builtin",
  },
];

const CURATED_BUILTIN_MODELS: readonly ModelSpec[] = [
  ...ANTHROPIC_BUILTIN_MODELS,
  ...OPENAI_BUILTIN_MODELS,
  ...OPENAI_CODEX_BUILTIN_MODELS,
  ...OPENROUTER_BUILTIN_MODELS,
];

function buildMergedBuiltinCatalog(): ModelSpec[] {
  const merged = new Map<string, ModelSpec>();
  for (const spec of GENERATED_BUILTIN_MODELS) {
    merged.set(buildModelKey(spec.providerId, spec.modelId), spec);
  }
  for (const curated of CURATED_BUILTIN_MODELS) {
    const key = buildModelKey(curated.providerId, curated.modelId);
    const existing = merged.get(key);
    merged.set(key, existing ? mergeModelSpec(existing, curated) : curated);
  }
  return [...merged.values()];
}

export const BUILTIN_MODEL_SPECS: readonly ModelSpec[] = buildMergedBuiltinCatalog();

function buildSnapshotRule(
  providerId: string,
  matchPattern: RegExp,
  base: ModelSpec,
): ModelFamilyRule {
  return {
    providerId,
    canonicalFamily: base.canonicalFamily ?? base.modelId,
    matchPattern,
    spec: {
      displayName: base.displayName,
      capabilities: base.capabilities,
      pricing: base.pricing,
      source: "fallback",
    },
  };
}

/**
 * Explicit snapshot fallback rules. Patterns require a snapshot date segment so
 * narrower variants like `gpt-4.1-mini` or `o3-mini` never match parent prices.
 */
export const BUILTIN_FAMILY_RULES: readonly ModelFamilyRule[] = [
  buildSnapshotRule("anthropic", /^claude-opus-4(?:-\d+)?-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[0]),
  buildSnapshotRule("anthropic", /^claude-sonnet-4-5-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[1]),
  buildSnapshotRule("anthropic", /^claude-sonnet-4-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[2]),
  buildSnapshotRule("anthropic", /^claude-3-7-sonnet-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[3]),
  buildSnapshotRule("anthropic", /^claude-3-5-sonnet-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[4]),
  buildSnapshotRule("anthropic", /^claude-3-5-haiku-\d{8}$/, ANTHROPIC_BUILTIN_MODELS[5]),
  buildSnapshotRule("openai", /^gpt-4o-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[0]),
  buildSnapshotRule("openai", /^gpt-4o-mini-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[1]),
  buildSnapshotRule("openai", /^gpt-4\.1-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[2]),
  buildSnapshotRule("openai", /^gpt-4\.1-mini-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[3]),
  buildSnapshotRule("openai", /^gpt-4\.1-nano-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[4]),
  buildSnapshotRule("openai", /^o3-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[5]),
  buildSnapshotRule("openai", /^o3-mini-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[6]),
  buildSnapshotRule("openai", /^o4-mini-\d{4}-\d{2}-\d{2}$/, OPENAI_BUILTIN_MODELS[7]),
];

const BUILTIN_INDEX = buildModelIndex(BUILTIN_MODEL_SPECS);

/** Host-side legacy fallback lookup for direct `adapter.complete(ModelProfileConfig)` calls. */
export function resolveLegacyBuiltinModelSpec(
  protocol: ModelProtocol,
  upstreamModel: string,
): ResolvedModelSpec {
  const providerId = upstreamModel.includes("/")
    ? "openrouter"
    : protocol === "anthropic"
      ? "anthropic"
      : "openai";
  return resolveModelFromIndex(BUILTIN_INDEX, providerId, upstreamModel, BUILTIN_FAMILY_RULES);
}
