import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildModelIndex,
  estimateCost,
  isNearContextLimit,
  mergeModelSpec,
  remainingContextTokens,
  resolveModelFromIndex,
} from "../../catalog/index.js";
import { BUILTIN_FAMILY_RULES, BUILTIN_MODEL_SPECS } from "../../catalog/builtin.js";
import type { ModelSpec } from "../../core/schema.js";

describe("@duya/ai/catalog pure helpers and builtin index", () => {
  const index = buildModelIndex(BUILTIN_MODEL_SPECS);

  it("matches exact, alias, and snapshot family fallback without swallowing narrower variants", () => {
    const exact = resolveModelFromIndex(index, "openai", "gpt-4.1-mini", BUILTIN_FAMILY_RULES);
    expect(exact.matchKind).toBe("exact");
    expect(exact.source).toBe("builtin");
    expect(exact.pricing?.inputMicrosUsdPerMTok).toBe(400_000);

    const alias = resolveModelFromIndex(index, "anthropic", "claude-sonnet-4", BUILTIN_FAMILY_RULES);
    expect(alias.matchKind).toBe("alias");
    expect(alias.modelId).toBe("claude-sonnet-4-20250514");

    const openrouter = resolveModelFromIndex(index, "openrouter", "anthropic/claude-sonnet-4", BUILTIN_FAMILY_RULES);
    expect(openrouter.matchKind).toBe("exact");
    expect(openrouter.pricing?.cacheReadMicrosUsdPerMTok).toBe(300_000);

    const snapshot = resolveModelFromIndex(index, "openai", "o3-2025-04-16", BUILTIN_FAMILY_RULES);
    expect(snapshot.matchKind).toBe("family_fallback");
    expect(snapshot.canonicalFamily).toBe("o3");
    expect(snapshot.pricing?.inputMicrosUsdPerMTok).toBe(2_000_000);

    const unknownVariant = resolveModelFromIndex(index, "openai", "o3-pro-custom", BUILTIN_FAMILY_RULES);
    expect(unknownVariant.matchKind).toBe("unknown");
    expect(unknownVariant.source).toBe("unknown");
    expect(unknownVariant.pricing).toBeUndefined();
  });

  it("computes cacheRead, cacheWrite, tiered pricing, and undefined cost for unknown models", () => {
    const sonnet45 = resolveModelFromIndex(index, "anthropic", "claude-sonnet-4-5-20250929");
    const baseCost = estimateCost(sonnet45, {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 20_000,
    });
    // 100k*3 + 10k*15 + 50k*0.3 + 20k*3.75 = 300_000 + 150_000 + 15_000 + 75_000 = 540_000
    expect(baseCost).toEqual({
      microsUsd: 540_000,
      source: "builtin",
      approximate: false,
    });

    // Crosses >200_000 total input tokens tier (180k + 50k = 230k)
    const tieredCost = estimateCost(sonnet45, {
      inputTokens: 180_000,
      outputTokens: 10_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
    });
    // 180k*6 + 10k*22.5 + 50k*0.6 = 1_080_000 + 225_000 + 30_000 = 1_335_000
    expect(tieredCost).toEqual({
      microsUsd: 1_335_000,
      source: "builtin",
      approximate: false,
    });

    const unknownSpec = resolveModelFromIndex(index, "openai", "nonexistent-model");
    expect(estimateCost(unknownSpec, { inputTokens: 1000, outputTokens: 500 })).toEqual({
      microsUsd: undefined,
      source: "unknown",
      approximate: true,
    });
  });

  it("merges specs at field granularity and calculates context thresholds", () => {
    const base: ModelSpec = {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-20250514",
      capabilities: {
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        inputModalities: ["text", "image"],
        supportsTools: true,
        supportsPromptCache: true,
        thinking: { supported: true, effortLevels: ["low", "high"] },
      },
      pricing: {
        inputMicrosUsdPerMTok: 3_000_000,
        outputMicrosUsdPerMTok: 15_000_000,
        cacheReadMicrosUsdPerMTok: 300_000,
      },
    };

    const merged = mergeModelSpec(base, {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-20250514",
      capabilities: { contextWindow: 1_000_000 },
      source: "user_override",
    });

    expect(merged.capabilities?.contextWindow).toBe(1_000_000);
    expect(merged.capabilities?.maxOutputTokens).toBe(64_000);
    expect(merged.pricing?.cacheReadMicrosUsdPerMTok).toBe(300_000);
    expect(remainingContextTokens(merged, 860_000)).toBe(140_000);
    expect(isNearContextLimit(merged, 860_000, 0.85)).toBe(true);
    expect(isNearContextLimit(merged, 800_000, 0.85)).toBe(false);
  });

  it("keeps @duya/ai/schema and @duya/ai/catalog free of Host catalog data, runtime, and Node imports", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const importSpecs = (src: string) =>
      [...src.matchAll(/(?:import|export)\s+[^"']*?from\s+["']([^"']+)["']/g)].map((m) => m[1]);

    const schemaImports = importSpecs(fs.readFileSync(path.resolve(dir, "../../core/schema.ts"), "utf8"));
    const catalogImports = importSpecs(fs.readFileSync(path.resolve(dir, "../../catalog/index.ts"), "utf8"));

    expect(schemaImports).toEqual([]);
    const contextImports = importSpecs(fs.readFileSync(path.resolve(dir, "../../catalog/context.ts"), "utf8"));
    expect(catalogImports.every((spec) => spec === "../core/schema.js" || spec === "./context.js")).toBe(true);
    expect(contextImports.every((spec) => spec === "../core/schema.js")).toBe(true);
  });

  it("preloads the full multi-provider catalog matching pi providers", () => {
    const providers = new Set(BUILTIN_MODEL_SPECS.map((m) => m.providerId));
    expect(BUILTIN_MODEL_SPECS.length).toBeGreaterThan(1000);
    for (const required of [
      "amazon-bedrock",
      "anthropic",
      "azure",
      "deepseek",
      "fireworks",
      "github-copilot",
      "google",
      "google-vertex",
      "kimi-coding",
      "minimax",
      "mistral",
      "moonshotai",
      "nvidia",
      "openai",
      "openai-codex",
      "opencode",
      "openrouter",
      "qwen-token-plan",
      "together",
      "vercel-ai-gateway",
      "xai",
      "xiaomi",
      "zai",
    ]) {
      expect(providers.has(required), `missing provider ${required}`).toBe(true);
    }
  });
});
