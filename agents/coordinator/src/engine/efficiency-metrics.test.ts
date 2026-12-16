import { describe, expect, it } from "vitest";
import {
  classifyQualityGate,
  computeAttentionMinutes,
  computeMultiModelCost,
  computeRoleSplit,
  computeWeightedTokens,
  evaluateAttentionSensitivityGrid,
} from "./efficiency-metrics.js";

describe("efficiency-metrics", () => {
  it("computes weighted tokens and multi-model cost split", () => {
    const weighted = computeWeightedTokens({ uncachedInput: 1000, cachedInput: 5000, output: 200 });
    expect(weighted).toBeCloseTo(1000 + 1000 + 800);

    const rates = {
      frontier: { uncachedPerMillion: 5, cachedPerMillion: 0.3, outputPerMillion: 20 },
      flash: { uncachedPerMillion: 1, cachedPerMillion: 0.1, outputPerMillion: 4 },
    };
    const split = computeRoleSplit([
      { role: "coordinator", modelProfile: "frontier", uncachedInput: 10_000, cachedInput: 80_000, output: 10_000 },
      { role: "worker", modelProfile: "flash", uncachedInput: 100_000, cachedInput: 780_000, output: 20_000 },
    ], rates);
    expect(split.totalRawTokens).toBe(1_000_000);
    expect(split.coordinatorTokenShare).toBeCloseTo(0.10);
    expect(split.workerTokenShare).toBeCloseTo(0.90);
    expect(computeMultiModelCost([
      { role: "coordinator", modelProfile: "frontier", uncachedInput: 10_000, cachedInput: 80_000, output: 10_000 },
    ], rates)).toBeCloseTo(0.274);
  });

  it("evaluates converted attention and 45-point sensitivity grid", () => {
    const candidate = { visibleTokens: 1_500, followUpTokens: 0, recapTokens: 0, switches: 0 };
    const control = { visibleTokens: 3_000, followUpTokens: 150, recapTokens: 300, switches: 6 };
    const attn = computeAttentionMinutes(control);
    expect(attn.readMinutes).toBeCloseTo(10);
    expect(attn.writeMinutes).toBeCloseTo(5);
    expect(attn.recapMinutes).toBeCloseTo(1.5);

    const grid = evaluateAttentionSensitivityGrid(candidate, control);
    expect(grid.ratios).toHaveLength(45);
    expect(grid.directionStable).toBe(true);
    expect(grid.exampleARatio).toBeLessThan(0.5);
    expect(grid.maxRatio).toBeLessThan(1);
  });

  it("classifies quality gate verdicts per Table 2", () => {
    expect(classifyQualityGate({ ciLow: 0.01, ciHigh: 0.08, resourceLower: true })).toBe("valid_superior");
    expect(classifyQualityGate({ ciLow: -0.02, ciHigh: 0.03, resourceLower: true })).toBe("valid_non_inferior");
    expect(classifyQualityGate({ ciLow: 0.02, ciHigh: 0.07, resourceLower: false })).toBe("quality_cost_tradeoff");
    expect(classifyQualityGate({ ciLow: -0.10, ciHigh: -0.06, resourceLower: true })).toBe("cost_quality_tradeoff");
    expect(classifyQualityGate({ ciLow: -0.07, ciHigh: 0.01, resourceLower: true })).toBe("inconclusive");
    expect(classifyQualityGate({ ciLow: -0.02, ciHigh: 0.03, resourceLower: false })).toBe("not_optimization");
  });
});
