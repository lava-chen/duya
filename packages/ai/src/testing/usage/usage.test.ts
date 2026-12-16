import { expect, it } from "vitest";
import { measurePromptCache, summarizePromptCache } from "../../usage/index.js";

it("counts cache writes in the denominator but not as hits", () => {
  expect(measurePromptCache({ inputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 200 }))
    .toEqual({ totalInputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 200, hitRate: 0.6 });
  expect(measurePromptCache({ inputTokens: 0, cacheReadTokens: 320 }).hitRate).toBe(1);
});

it("distinguishes reported zero, missing counters, invalid telemetry and empty prompts", () => {
  expect(measurePromptCache({ inputTokens: 200, cacheReadTokens: 0 })).toMatchObject({ hitRate: 0 });
  expect(measurePromptCache({ inputTokens: 200, cacheWriteTokens: 100 })).toEqual({ totalInputTokens: 300, cacheWriteTokens: 100 });
  expect(measurePromptCache({ cacheReadTokens: 12 })).not.toHaveProperty("hitRate");
  expect(measurePromptCache({ inputTokens: 200, cacheReadTokens: -3 })).not.toHaveProperty("hitRate");
  expect(measurePromptCache({ inputTokens: 0, cacheReadTokens: 0 })).not.toHaveProperty("hitRate");
});

it("weights requests by input tokens without treating missing usage as a cache miss", () => {
  expect(summarizePromptCache([
    { inputTokens: 0, cacheReadTokens: 100 },
    { inputTokens: 900, cacheReadTokens: 0 },
    { inputTokens: 4000 }, undefined,
  ])).toEqual({
    totalInputTokens: 1000, cacheReadTokens: 100, measuredRequests: 2, requestsSeen: 4, hitRate: 0.1,
  });
});
