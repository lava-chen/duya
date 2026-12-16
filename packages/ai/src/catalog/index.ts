import type {
  CatalogSource,
  ModelCapabilities,
  ModelCostEstimate,
  ModelMatchKind,
  ModelPricing,
  ModelProfile,
  ModelSpec,
  ResolvedModelSpec,
  TokenUsage,
} from "../core/schema.js";

/** Legacy spec shape retained for transitional profile callers. */
export interface BuiltinModelSpec {
  contextWindow: number;
  inputMicrosUsdPerMTok: number;
  outputMicrosUsdPerMTok: number;
}

export interface ModelFamilyRule {
  providerId?: string;
  canonicalFamily: string;
  /** Exact match pattern for snapshot variants; never matches narrower variants like -mini/-nano. */
  matchPattern: RegExp;
  spec: Omit<ModelSpec, "providerId" | "modelId">;
}

export interface ModelIndex {
  exact: ReadonlyMap<string, ModelSpec>;
  aliases: ReadonlyMap<string, ModelSpec>;
}

/** Browser-safe canonical key `(providerId, modelId)`. */
export function buildModelKey(providerId: string, modelId: string): string {
  return `${providerId.trim().toLowerCase()}:${modelId.trim().toLowerCase()}`;
}

export function mergeModelCapabilities(
  base?: Partial<ModelCapabilities>,
  override?: Partial<ModelCapabilities>,
): Partial<ModelCapabilities> | undefined {
  if (!base && !override) return undefined;
  const thinking =
    base?.thinking || override?.thinking
      ? {
          supported: override?.thinking?.supported ?? base?.thinking?.supported ?? false,
          ...((override?.thinking?.effortLevels ?? base?.thinking?.effortLevels) !== undefined
            ? { effortLevels: override?.thinking?.effortLevels ?? base?.thinking?.effortLevels }
            : {}),
        }
      : undefined;
  return {
    ...base,
    ...override,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

export function mergeModelPricing(
  base?: ModelPricing,
  override?: Partial<ModelPricing>,
): ModelPricing | undefined {
  if (!base && !override) return undefined;
  if (!base) {
    if (
      override?.inputMicrosUsdPerMTok === undefined ||
      override.outputMicrosUsdPerMTok === undefined
    ) {
      return undefined;
    }
    return {
      inputMicrosUsdPerMTok: override.inputMicrosUsdPerMTok,
      outputMicrosUsdPerMTok: override.outputMicrosUsdPerMTok,
      ...(override.cacheReadMicrosUsdPerMTok !== undefined
        ? { cacheReadMicrosUsdPerMTok: override.cacheReadMicrosUsdPerMTok }
        : {}),
      ...(override.cacheWriteMicrosUsdPerMTok !== undefined
        ? { cacheWriteMicrosUsdPerMTok: override.cacheWriteMicrosUsdPerMTok }
        : {}),
      ...(override.tiers !== undefined ? { tiers: override.tiers } : {}),
    };
  }
  return {
    ...base,
    ...override,
  };
}

/** Field-level merge that preserves un-overridden metadata from lower-priority layers. */
export function mergeModelSpec(
  base: ModelSpec | undefined,
  override: Partial<ModelSpec> & Pick<ModelSpec, "providerId" | "modelId">,
): ModelSpec {
  const capabilities = mergeModelCapabilities(base?.capabilities, override.capabilities);
  const pricing = mergeModelPricing(base?.pricing, override.pricing);
  const aliases = override.aliases ?? base?.aliases;
  const displayName = override.displayName ?? base?.displayName;
  const canonicalFamily = override.canonicalFamily ?? base?.canonicalFamily;
  const interfaces = override.interfaces ?? base?.interfaces;
  const source = override.source ?? base?.source;
  const matchKind = override.matchKind ?? base?.matchKind;

  return {
    providerId: override.providerId || base?.providerId || "",
    modelId: override.modelId || base?.modelId || "",
    ...(displayName !== undefined ? { displayName } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(canonicalFamily !== undefined ? { canonicalFamily } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(interfaces !== undefined ? { interfaces } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(matchKind !== undefined ? { matchKind } : {}),
  };
}

export function buildModelIndex(specs: Iterable<ModelSpec>): ModelIndex {
  const exact = new Map<string, ModelSpec>();
  const aliases = new Map<string, ModelSpec>();

  for (const spec of specs) {
    exact.set(buildModelKey(spec.providerId, spec.modelId), spec);
    if (spec.aliases) {
      for (const alias of spec.aliases) {
        const key = buildModelKey(spec.providerId, alias);
        if (!aliases.has(key)) {
          aliases.set(key, spec);
        }
      }
    }
  }

  return { exact, aliases };
}

/**
 * Two-tier `(providerId, modelId)` resolution:
 * 1. Exact key match
 * 2. Declared alias match
 * 3. Explicit canonical family pattern fallback (optional)
 */
export function resolveModelFromIndex(
  index: ModelIndex,
  providerId: string,
  modelId: string,
  familyRules: ReadonlyArray<ModelFamilyRule> = [],
): ResolvedModelSpec {
  const normalizedProvider = providerId.trim().toLowerCase();
  const normalizedModel = modelId.trim();
  const key = buildModelKey(normalizedProvider, normalizedModel);

  const exactMatch = index.exact.get(key);
  if (exactMatch) {
    return {
      ...exactMatch,
      source: exactMatch.source ?? "builtin",
      matchKind: "exact",
    };
  }

  const aliasMatch = index.aliases.get(key);
  if (aliasMatch) {
    return {
      ...aliasMatch,
      source: aliasMatch.source ?? "builtin",
      matchKind: "alias",
    };
  }

  const lowerModel = normalizedModel.toLowerCase();
  for (const rule of familyRules) {
    if (rule.providerId && rule.providerId.toLowerCase() !== normalizedProvider) continue;
    if (!rule.matchPattern.test(lowerModel)) continue;
    const { interfaces: _interfaces, ...estimate } = rule.spec;
    return {
      ...estimate,
      providerId: normalizedProvider,
      modelId: normalizedModel,
      canonicalFamily: rule.canonicalFamily,
      source: rule.spec.source ?? "fallback",
      matchKind: "family_fallback",
    };
  }

  return {
    providerId: normalizedProvider,
    modelId: normalizedModel,
    source: "unknown",
    matchKind: "unknown",
  };
}

export function profileToSpecOverride(
  profile: Pick<
    ModelProfile,
    | "providerId"
    | "modelId"
    | "contextWindow"
    | "maxOutputTokens"
    | "inputMicrosUsdPerMTok"
    | "outputMicrosUsdPerMTok"
    | "cacheReadMicrosUsdPerMTok"
    | "cacheWriteMicrosUsdPerMTok"
    | "specOverride"
  >,
): (Partial<ModelSpec> & Pick<ModelSpec, "providerId" | "modelId">) | undefined {
  const hasFlatCaps = profile.contextWindow !== undefined || profile.maxOutputTokens !== undefined;
  const hasFlatPricing =
    profile.inputMicrosUsdPerMTok !== undefined ||
    profile.outputMicrosUsdPerMTok !== undefined ||
    profile.cacheReadMicrosUsdPerMTok !== undefined ||
    profile.cacheWriteMicrosUsdPerMTok !== undefined;

  if (!profile.specOverride && !hasFlatCaps && !hasFlatPricing) {
    return undefined;
  }

  const capabilities = mergeModelCapabilities(profile.specOverride?.capabilities, {
    ...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
    ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
  });

  const flatPricing: Partial<ModelPricing> = {
    ...(profile.inputMicrosUsdPerMTok !== undefined
      ? { inputMicrosUsdPerMTok: profile.inputMicrosUsdPerMTok }
      : {}),
    ...(profile.outputMicrosUsdPerMTok !== undefined
      ? { outputMicrosUsdPerMTok: profile.outputMicrosUsdPerMTok }
      : {}),
    ...(profile.cacheReadMicrosUsdPerMTok !== undefined
      ? { cacheReadMicrosUsdPerMTok: profile.cacheReadMicrosUsdPerMTok }
      : {}),
    ...(profile.cacheWriteMicrosUsdPerMTok !== undefined
      ? { cacheWriteMicrosUsdPerMTok: profile.cacheWriteMicrosUsdPerMTok }
      : {}),
  };

  const mergedPricing = mergeModelPricing(profile.specOverride?.pricing, flatPricing);

  const { interfaces: _interfaces, ...override } = (profile.specOverride ?? {}) as Partial<ModelSpec>;
  return {
    ...override,
    providerId: profile.providerId,
    modelId: profile.modelId,
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(mergedPricing !== undefined ? { pricing: mergedPricing } : {}),
    source: "user_override",
  };
}

export function selectPricingTier(pricing: ModelPricing, totalInputTokens: number): ModelPricing {
  if (!pricing.tiers || pricing.tiers.length === 0) return pricing;
  let activeTier = pricing.tiers[0];
  let matched = false;
  for (const tier of pricing.tiers) {
    if (totalInputTokens > tier.aboveInputTokens && (!matched || tier.aboveInputTokens >= activeTier.aboveInputTokens)) {
      activeTier = tier;
      matched = true;
    }
  }
  if (!matched) return pricing;
  return {
    inputMicrosUsdPerMTok: activeTier.inputMicrosUsdPerMTok,
    outputMicrosUsdPerMTok: activeTier.outputMicrosUsdPerMTok,
    cacheReadMicrosUsdPerMTok: activeTier.cacheReadMicrosUsdPerMTok ?? pricing.cacheReadMicrosUsdPerMTok,
    cacheWriteMicrosUsdPerMTok: activeTier.cacheWriteMicrosUsdPerMTok ?? pricing.cacheWriteMicrosUsdPerMTok,
    tiers: pricing.tiers,
  };
}

function isModelSpec(value: ModelSpec | ModelPricing): value is ModelSpec {
  return "modelId" in value && "providerId" in value;
}

/**
 * Estimates total request cost including cache read/write and tiered pricing.
 * Returns `microsUsd: undefined` when pricing is unavailable so unknown models
 * are not reported as `$0.00`.
 */
export function estimateCost(
  specOrPricing: ModelSpec | ModelPricing | undefined,
  usage: Pick<TokenUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
  options?: { source?: CatalogSource; approximate?: boolean },
): ModelCostEstimate {
  if (!specOrPricing) {
    return {
      microsUsd: undefined,
      source: options?.source ?? "unknown",
      approximate: true,
    };
  }

  const spec = isModelSpec(specOrPricing) ? specOrPricing : undefined;
  const pricing = spec ? spec.pricing : (specOrPricing as ModelPricing);
  const source: CatalogSource = options?.source ?? spec?.source ?? (pricing ? "builtin" : "unknown");
  const matchKind: ModelMatchKind | undefined = spec?.matchKind;

  if (!pricing) {
    return {
      microsUsd: undefined,
      source: source === "builtin" ? "unknown" : source,
      approximate: true,
    };
  }

  const inputTokens = Math.max(0, usage.inputTokens);
  const outputTokens = Math.max(0, usage.outputTokens);
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens ?? 0);

  const effective = selectPricingTier(pricing, inputTokens + cacheReadTokens + cacheWriteTokens);

  let missingCacheRate = false;
  let cacheReadRate = effective.cacheReadMicrosUsdPerMTok;
  if (cacheReadTokens > 0 && cacheReadRate === undefined) {
    cacheReadRate = effective.inputMicrosUsdPerMTok;
    missingCacheRate = true;
  }

  let cacheWriteRate = effective.cacheWriteMicrosUsdPerMTok;
  if (cacheWriteTokens > 0 && cacheWriteRate === undefined) {
    cacheWriteRate = effective.inputMicrosUsdPerMTok;
    missingCacheRate = true;
  }

  const totalMicros = Math.round(
    (inputTokens * effective.inputMicrosUsdPerMTok +
      outputTokens * effective.outputMicrosUsdPerMTok +
      cacheReadTokens * (cacheReadRate ?? 0) +
      cacheWriteTokens * (cacheWriteRate ?? 0)) /
      1_000_000,
  );

  const approximate =
    options?.approximate ??
    (matchKind === "family_fallback" || source === "fallback" || missingCacheRate);

  return {
    microsUsd: totalMicros,
    source,
    approximate,
  };
}

export function remainingContextTokens(
  spec: Pick<ModelSpec, "capabilities"> | undefined,
  usedTokens: number,
): number | undefined {
  const windowSize = spec?.capabilities?.contextWindow;
  if (windowSize === undefined || windowSize <= 0) return undefined;
  return Math.max(0, windowSize - Math.max(0, usedTokens));
}

export function isNearContextLimit(
  spec: Pick<ModelSpec, "capabilities"> | undefined,
  usedTokens: number,
  thresholdRatio = 0.85,
): boolean {
  const windowSize = spec?.capabilities?.contextWindow;
  if (windowSize === undefined || windowSize <= 0) return false;
  return Math.max(0, usedTokens) / windowSize >= thresholdRatio;
}

/**
 * Legacy helper retained for transitional `ModelProfileConfig` direct adapter paths.
 * Prefer `estimateCost()` via `ModelRuntime`.
 */
export function estimateCostMicrosUsd(
  profile: {
    inputMicrosUsdPerMTok?: number;
    outputMicrosUsdPerMTok?: number;
    cacheReadMicrosUsdPerMTok?: number;
    cacheWriteMicrosUsdPerMTok?: number;
  },
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  fallbackPricing?: ModelPricing,
): number {
  const hasExplicit =
    profile.inputMicrosUsdPerMTok !== undefined || profile.outputMicrosUsdPerMTok !== undefined;
  const pricing: ModelPricing | undefined = hasExplicit
    ? {
        inputMicrosUsdPerMTok: profile.inputMicrosUsdPerMTok ?? fallbackPricing?.inputMicrosUsdPerMTok ?? 0,
        outputMicrosUsdPerMTok: profile.outputMicrosUsdPerMTok ?? fallbackPricing?.outputMicrosUsdPerMTok ?? 0,
        cacheReadMicrosUsdPerMTok: profile.cacheReadMicrosUsdPerMTok ?? fallbackPricing?.cacheReadMicrosUsdPerMTok,
        cacheWriteMicrosUsdPerMTok: profile.cacheWriteMicrosUsdPerMTok ?? fallbackPricing?.cacheWriteMicrosUsdPerMTok,
        tiers: fallbackPricing?.tiers,
      }
    : fallbackPricing;

  if (!pricing) return 0;
  return estimateCost(pricing, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }).microsUsd ?? 0;
}

export {
  estimateBlockTokens,
  estimateMessagesTokens,
  estimateRequestTokens,
  estimateTextTokens,
  MODEL_CONTEXT_SCHEMA_KEY,
  PROVIDER_PROMPT_CACHE_TTL_MS,
  readModelContextLimits,
  resolvePromptCacheTtlMs,
  type ModelContextLimits,
} from "./context.js";
