export interface TokenCounts {
  readonly uncachedInput: number;
  readonly cachedInput: number;
  readonly output: number;
}

export interface TokenWeights {
  readonly alphaU?: number;
  readonly alphaC?: number;
  readonly alphaO?: number;
}

export interface ModelRate {
  /** Price per 1M tokens. */
  readonly uncachedPerMillion: number;
  readonly cachedPerMillion: number;
  readonly outputPerMillion: number;
}

export interface RoleUsageRecord extends TokenCounts {
  readonly role: "coordinator" | "worker";
  readonly modelProfile: string;
}

export interface AttentionInputs {
  readonly visibleTokens: number;
  readonly followUpTokens: number;
  readonly recapTokens: number;
  readonly switches: number;
}

export interface AttentionRates {
  readonly readTokPerMin: number;
  readonly writeTokPerMin: number;
  readonly switchSec: number;
}

export const EXAMPLE_A_ATTENTION_RATES: AttentionRates = {
  readTokPerMin: 300,
  writeTokPerMin: 30,
  switchSec: 5,
};

const GRID_READ_RATES = [200, 300, 500] as const;
const GRID_WRITE_RATES = [20, 30, 60] as const;
const GRID_SWITCH_SECS = [0, 5, 15, 30, 60] as const;

export function computeWeightedTokens(
  counts: TokenCounts,
  weights: TokenWeights = {},
): number {
  const alphaU = weights.alphaU ?? 1;
  const alphaC = weights.alphaC ?? 0.2;
  const alphaO = weights.alphaO ?? 4;
  return alphaU * counts.uncachedInput + alphaC * counts.cachedInput + alphaO * counts.output;
}

export function computeMultiModelCost(
  records: readonly RoleUsageRecord[],
  rateCard: Readonly<Record<string, ModelRate>>,
): number {
  let total = 0;
  for (const row of records) {
    const rate = rateCard[row.modelProfile];
    if (!rate) throw new Error(`Missing rate card entry for model profile: ${row.modelProfile}`);
    total +=
      (row.uncachedInput * rate.uncachedPerMillion +
        row.cachedInput * rate.cachedPerMillion +
        row.output * rate.outputPerMillion) /
      1_000_000;
  }
  return total;
}

export function computeRoleSplit(
  records: readonly RoleUsageRecord[],
  rateCard?: Readonly<Record<string, ModelRate>>,
): {
  coordinatorRawTokens: number;
  workerRawTokens: number;
  totalRawTokens: number;
  coordinatorTokenShare: number;
  workerTokenShare: number;
  coordinatorCost?: number;
  workerCost?: number;
  coordinatorCostShare?: number;
  workerCostShare?: number;
} {
  const coordRecords = records.filter((r) => r.role === "coordinator");
  const workerRecords = records.filter((r) => r.role === "worker");
  const sumRaw = (rows: readonly RoleUsageRecord[]) =>
    rows.reduce((acc, r) => acc + r.uncachedInput + r.cachedInput + r.output, 0);
  const coordinatorRawTokens = sumRaw(coordRecords);
  const workerRawTokens = sumRaw(workerRecords);
  const totalRawTokens = coordinatorRawTokens + workerRawTokens;
  const coordinatorTokenShare = totalRawTokens > 0 ? coordinatorRawTokens / totalRawTokens : 0;
  const workerTokenShare = totalRawTokens > 0 ? workerRawTokens / totalRawTokens : 0;
  if (!rateCard) {
    return {
      coordinatorRawTokens,
      workerRawTokens,
      totalRawTokens,
      coordinatorTokenShare,
      workerTokenShare,
    };
  }
  const coordinatorCost = computeMultiModelCost(coordRecords, rateCard);
  const workerCost = computeMultiModelCost(workerRecords, rateCard);
  const totalCost = coordinatorCost + workerCost;
  return {
    coordinatorRawTokens,
    workerRawTokens,
    totalRawTokens,
    coordinatorTokenShare,
    workerTokenShare,
    coordinatorCost,
    workerCost,
    coordinatorCostShare: totalCost > 0 ? coordinatorCost / totalCost : 0,
    workerCostShare: totalCost > 0 ? workerCost / totalCost : 0,
  };
}

export function computeAttentionMinutes(
  inputs: AttentionInputs,
  rates: AttentionRates = EXAMPLE_A_ATTENTION_RATES,
): {
  readMinutes: number;
  writeMinutes: number;
  recapMinutes: number;
  totalMinutes: number;
  onTaskShare: number;
} {
  const readMinutes = inputs.visibleTokens / rates.readTokPerMin;
  const writeMinutes = inputs.followUpTokens / rates.writeTokPerMin;
  const recapMinutes = inputs.recapTokens / rates.readTokPerMin + (inputs.switches * rates.switchSec) / 60;
  const totalMinutes = readMinutes + writeMinutes + recapMinutes;
  const onTaskShare = totalMinutes > 0 ? 1 - recapMinutes / totalMinutes : 1;
  return { readMinutes, writeMinutes, recapMinutes, totalMinutes, onTaskShare };
}

export function evaluateAttentionSensitivityGrid(
  candidate: AttentionInputs,
  control: AttentionInputs,
): {
  exampleARatio: number;
  minRatio: number;
  maxRatio: number;
  directionStable: boolean;
  ratios: number[];
} {
  const candA = computeAttentionMinutes(candidate, EXAMPLE_A_ATTENTION_RATES).totalMinutes;
  const ctrlA = computeAttentionMinutes(control, EXAMPLE_A_ATTENTION_RATES).totalMinutes;
  const exampleARatio = ctrlA > 0 ? candA / ctrlA : 1;
  const ratios: number[] = [];
  for (const readTokPerMin of GRID_READ_RATES) {
    for (const writeTokPerMin of GRID_WRITE_RATES) {
      for (const switchSec of GRID_SWITCH_SECS) {
        const rates = { readTokPerMin, writeTokPerMin, switchSec };
        const cand = computeAttentionMinutes(candidate, rates).totalMinutes;
        const ctrl = computeAttentionMinutes(control, rates).totalMinutes;
        ratios.push(ctrl > 0 ? cand / ctrl : 1);
      }
    }
  }
  const minRatio = Math.min(...ratios);
  const maxRatio = Math.max(...ratios);
  return {
    exampleARatio,
    minRatio,
    maxRatio,
    directionStable: ratios.every((ratio) => ratio < 1),
    ratios,
  };
}

export type QualityGateVerdict =
  | "valid_superior"
  | "valid_non_inferior"
  | "quality_cost_tradeoff"
  | "cost_quality_tradeoff"
  | "inconclusive"
  | "not_optimization";

/**
 * Classifies a harness comparison under Table 2 of the MiniMax Code Efficiency paper.
 */
export function classifyQualityGate(input: {
  ciLow: number;
  ciHigh: number;
  margin?: number;
  resourceLower: boolean;
  resourceNotHigher?: boolean;
  fixedMargin?: boolean;
}): QualityGateVerdict {
  const margin = input.margin ?? 0.05;
  const fixedMargin = input.fixedMargin ?? true;
  const notHigher = input.resourceNotHigher ?? input.resourceLower;
  if (input.ciLow > 0) {
    return notHigher ? "valid_superior" : "quality_cost_tradeoff";
  }
  if (!input.resourceLower) {
    return "not_optimization";
  }
  if (!fixedMargin) {
    return input.ciHigh <= -margin ? "cost_quality_tradeoff" : "inconclusive";
  }
  if (input.ciLow > -margin) {
    return "valid_non_inferior";
  }
  if (input.ciHigh <= -margin) {
    return "cost_quality_tradeoff";
  }
  return "inconclusive";
}
