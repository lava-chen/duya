import type { CatalogModel, ModelCapability, ModelCatalogQuery } from "@duya-ai/protocol/model-catalog";
import type { ApiFamily, ModelSpec } from "../core/schema.js";

export type { CatalogModel, ModelCapability, ModelCatalogQuery, HostCatalogModelEntry, ModelConnection } from "@duya-ai/protocol/model-catalog";

export function generationMetadata(spec: ModelSpec, protocol: ApiFamily): ModelCapability {
  const caps = spec.capabilities;
  const pricing = spec.pricing;
  const rates = pricing ? [
    ["input_tokens_million", pricing.inputMicrosUsdPerMTok],
    ["output_tokens_million", pricing.outputMicrosUsdPerMTok],
    ["cache_read_tokens_million", pricing.cacheReadMicrosUsdPerMTok],
    ["cache_write_tokens_million", pricing.cacheWriteMicrosUsdPerMTok],
  ].flatMap(([unit, rate]) => typeof unit === "string" && typeof rate === "number" && Number.isFinite(rate) && rate >= 0
    ? [{ unit, microsUsdPerUnit: rate }] : []) : undefined;
  return {
    kind: "generation", id: "duya.generation@1", protocol,
    contextWindow: caps?.contextWindow, maxOutputTokens: caps?.maxOutputTokens, inputModalities: caps?.inputModalities,
    tools: caps?.supportsTools, promptCache: caps?.supportsPromptCache, thinking: caps?.thinking, rates,
  };
}

export function matchingCatalogInterface(spec: ModelCapability, query: ModelCatalogQuery): boolean {
  if (query.interface && spec.kind !== query.interface) return false;
  if (!query.capabilities) return true;
  if (query.interface === "decision" && spec.kind === "decision") {
    const { batch, questionKind } = query.capabilities;
    return (batch === undefined || (spec.maxQuestions > 1) === batch)
      && (!questionKind || spec.questionKinds.includes(questionKind));
  }
  if (query.interface === "realtime" && spec.kind === "realtime") {
    const { tools, frameMode } = query.capabilities;
    return (tools === undefined || tools === spec.tools) && (!frameMode || frameMode === spec.frameMode);
  }
  return query.interface === "action" && spec.kind === "action"
    && (query.capabilities.episodeReset === undefined || query.capabilities.episodeReset === spec.episodeReset);
}

export function filterModelCatalog<T extends CatalogModel>(rows: readonly T[], query: ModelCatalogQuery = {}): T[] {
  return rows.filter(row => (!query.providerId || query.providerId === row.providerId)
    && row.interfaces.some(spec => matchingCatalogInterface(spec, query)));
}
