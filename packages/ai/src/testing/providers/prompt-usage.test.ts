import { expect, it } from "vitest";
import { measurePromptCache } from "../../usage/index.js";
import { splitInclusivePromptUsage } from "../../usage/prompt-usage.js";

it("rejects impossible or incomplete upstream breakdowns instead of inventing 100% hits", () => {
  for (const normalized of [
    splitInclusivePromptUsage(100, 101),
    splitInclusivePromptUsage(100, 70, 40),
    splitInclusivePromptUsage(undefined, 60),
    splitInclusivePromptUsage(100, -4),
  ]) {
    expect(measurePromptCache(normalized).hitRate).toBeUndefined();
    expect(normalized).not.toHaveProperty("cacheReadTokens");
  }
  expect(splitInclusivePromptUsage(100, 101)).toEqual({ inputTokens: 100 });
  expect(measurePromptCache(splitInclusivePromptUsage(100, 100)).hitRate).toBe(1);
  expect(measurePromptCache(splitInclusivePromptUsage(100, 0)).hitRate).toBe(0);
  expect(measurePromptCache(splitInclusivePromptUsage("100", "60", "10"))).toMatchObject({ totalInputTokens: 100, hitRate: 0.6, cacheWriteTokens: 10 });
});
