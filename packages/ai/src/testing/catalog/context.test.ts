import { describe, expect, it } from "vitest";
import {
  MODEL_CONTEXT_SCHEMA_KEY,
  readModelContextLimits,
  resolvePromptCacheTtlMs,
} from "../../catalog/context.js";

describe("readModelContextLimits", () => {
  it("reads cacheTtlMs and ignores invalid values", () => {
    expect(readModelContextLimits({
      [MODEL_CONTEXT_SCHEMA_KEY]: { contextWindow: 128_000, maxOutputTokens: 4_096, cacheTtlMs: 21_600_000 },
    })).toEqual({ contextWindow: 128_000, maxOutputTokens: 4_096, cacheTtlMs: 21_600_000 });
    expect(readModelContextLimits({
      [MODEL_CONTEXT_SCHEMA_KEY]: { cacheTtlMs: 0 },
    })).toEqual({});
    expect(readModelContextLimits({
      [MODEL_CONTEXT_SCHEMA_KEY]: { cacheTtlMs: "6h" },
    })).toEqual({});
    expect(readModelContextLimits(undefined)).toEqual({});
  });
});

describe("resolvePromptCacheTtlMs", () => {
  it("returns the DeepSeek provider default and nothing for unknown providers", () => {
    expect(resolvePromptCacheTtlMs("deepseek")).toBe(6 * 60 * 60 * 1000);
    expect(resolvePromptCacheTtlMs("DeepSeek")).toBe(6 * 60 * 60 * 1000);
    expect(resolvePromptCacheTtlMs("anthropic")).toBeUndefined();
    expect(resolvePromptCacheTtlMs("openai")).toBeUndefined();
    expect(resolvePromptCacheTtlMs(undefined)).toBeUndefined();
  });

  it("prefers an explicit per-model value and ignores invalid ones", () => {
    expect(resolvePromptCacheTtlMs("deepseek", 3_600_000)).toBe(3_600_000);
    expect(resolvePromptCacheTtlMs("anthropic", 3_600_000)).toBe(3_600_000);
    expect(resolvePromptCacheTtlMs("deepseek", 0)).toBe(6 * 60 * 60 * 1000);
    expect(resolvePromptCacheTtlMs("deepseek", -1)).toBe(6 * 60 * 60 * 1000);
  });
});
