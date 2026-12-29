import type { Project, ProjectJobUsage } from "./project-store.js";

export interface ProjectBudgetLimits {
  maxTotalTokens?: number;
  maxCostMicrosUsd?: number;
}

export interface ProjectBudgetState {
  limits: ProjectBudgetLimits;
  coordinatorUsage?: Partial<ProjectJobUsage>;
  deliveredWarnings: string[];
  exhaustedNotified?: boolean;
}

export interface ProjectBudgetTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicrosUsd: number;
  invocations: number;
}

export interface ProjectBudgetWarning {
  key: string;
  ratio: number;
  dimension: "tokens" | "cost";
  message: string;
}

export interface ProjectBudgetEvaluation {
  totals: ProjectBudgetTotals;
  tokenRatio?: number;
  costRatio?: number;
  exhausted: boolean;
  exhaustedDimension?: "tokens" | "cost";
  pendingWarning?: ProjectBudgetWarning;
}

const DEFAULT_THRESHOLDS: readonly number[] = [0.75, 0.90];

function positiveFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function addUsage(totals: ProjectBudgetTotals, usage: Partial<ProjectJobUsage> | undefined): void {
  if (!usage) return;
  totals.inputTokens += positiveFinite(usage.input_tokens);
  totals.outputTokens += positiveFinite(usage.output_tokens);
  totals.costMicrosUsd += positiveFinite(usage.cost_micros_usd);
  totals.invocations += positiveFinite(usage.invocations);
}

/**
 * Sums coordinator usage and every recorded worker job usage across the project.
 * Non-finite and negative counters are ignored so corrupted records cannot mask real spend.
 */
export function aggregateProjectUsage(
  project: Pick<Project, "agents">,
  coordinatorUsage?: Partial<ProjectJobUsage>,
): ProjectBudgetTotals {
  const totals: ProjectBudgetTotals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costMicrosUsd: 0,
    invocations: 0,
  };
  addUsage(totals, coordinatorUsage);
  for (const agent of project.agents) {
    if (!agent.jobs) continue;
    for (const job of Object.values(agent.jobs)) {
      addUsage(totals, job.usage);
    }
  }
  totals.totalTokens = totals.inputTokens + totals.outputTokens;
  return totals;
}

function formatUsdFromMicros(micros: number): string {
  const usd = micros / 1_000_000;
  if (usd === 0) return "$0.00";
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(4)}`;
}

function warningKey(dimension: "tokens" | "cost", threshold: number): string {
  return `${dimension}:${Math.round(threshold * 100)}`;
}

function formatWarningMessage(
  dimension: "tokens" | "cost",
  ratio: number,
  totals: ProjectBudgetTotals,
  limits: ProjectBudgetLimits,
): string {
  const pct = Math.floor(ratio * 100);
  if (dimension === "tokens") {
    const limit = positiveFinite(limits.maxTotalTokens);
    return `Project token budget reached ${pct}% (${totals.totalTokens}/${limit} tokens).`;
  }
  const limit = positiveFinite(limits.maxCostMicrosUsd);
  return `Project cost budget reached ${pct}% (${formatUsdFromMicros(totals.costMicrosUsd)}/${formatUsdFromMicros(limit)}).`;
}

function highestCrossedThreshold(ratio: number, thresholds: readonly number[]): number | undefined {
  let highest: number | undefined;
  for (const t of thresholds) {
    if (ratio >= t && (highest === undefined || t > highest)) {
      highest = t;
    }
  }
  return highest;
}

/**
 * Evaluates shared project usage against configured token and cost limits.
 * Never mutates `budgetState`; warnings remain pending until explicitly acknowledged
 * via `markBudgetWarningDelivered` after the caller commits the notice to history.
 */
export function evaluateProjectBudget(
  project: Pick<Project, "agents">,
  budgetState: ProjectBudgetState,
  thresholds: readonly number[] = DEFAULT_THRESHOLDS,
): ProjectBudgetEvaluation {
  const totals = aggregateProjectUsage(project, budgetState.coordinatorUsage);
  const maxTokens = positiveFinite(budgetState.limits.maxTotalTokens);
  const maxCost = positiveFinite(budgetState.limits.maxCostMicrosUsd);

  const tokenRatio = maxTokens > 0 ? totals.totalTokens / maxTokens : undefined;
  const costRatio = maxCost > 0 ? totals.costMicrosUsd / maxCost : undefined;

  const tokensExhausted = tokenRatio !== undefined && tokenRatio >= 1;
  const costExhausted = costRatio !== undefined && costRatio >= 1;
  const exhausted = tokensExhausted || costExhausted;

  let exhaustedDimension: "tokens" | "cost" | undefined;
  if (tokensExhausted && costExhausted) {
    exhaustedDimension = (costRatio ?? 0) > (tokenRatio ?? 0) ? "cost" : "tokens";
  } else if (tokensExhausted) {
    exhaustedDimension = "tokens";
  } else if (costExhausted) {
    exhaustedDimension = "cost";
  }

  const validThresholds = thresholds.filter((t) => Number.isFinite(t) && t > 0);
  const delivered = new Set(budgetState.deliveredWarnings);

  // Only inspect each dimension's highest crossed threshold so acknowledging a
  // higher alert (e.g. `tokens:90`) never falls back to a lower one (`tokens:75`).
  const candidates: Array<{ threshold: number; warning: ProjectBudgetWarning }> = [];
  if (tokenRatio !== undefined) {
    const threshold = highestCrossedThreshold(tokenRatio, validThresholds);
    if (threshold !== undefined) {
      const key = warningKey("tokens", threshold);
      if (!delivered.has(key)) {
        candidates.push({
          threshold,
          warning: {
            key,
            ratio: tokenRatio,
            dimension: "tokens",
            message: formatWarningMessage("tokens", tokenRatio, totals, budgetState.limits),
          },
        });
      }
    }
  }
  if (costRatio !== undefined) {
    const threshold = highestCrossedThreshold(costRatio, validThresholds);
    if (threshold !== undefined) {
      const key = warningKey("cost", threshold);
      if (!delivered.has(key)) {
        candidates.push({
          threshold,
          warning: {
            key,
            ratio: costRatio,
            dimension: "cost",
            message: formatWarningMessage("cost", costRatio, totals, budgetState.limits),
          },
        });
      }
    }
  }

  candidates.sort((a, b) => b.threshold - a.threshold || b.warning.ratio - a.warning.ratio);
  const pendingWarning = candidates[0]?.warning;

  return {
    totals,
    ...(tokenRatio !== undefined ? { tokenRatio } : {}),
    ...(costRatio !== undefined ? { costRatio } : {}),
    exhausted,
    ...(exhaustedDimension !== undefined ? { exhaustedDimension } : {}),
    ...(pendingWarning !== undefined ? { pendingWarning } : {}),
  };
}

/**
 * Returns a new budget state with `warningKey` recorded as delivered (deduplicated).
 */
export function markBudgetWarningDelivered(
  budgetState: ProjectBudgetState,
  warningKeyToMark: string,
): ProjectBudgetState {
  const deliveredWarnings = budgetState.deliveredWarnings.includes(warningKeyToMark)
    ? [...budgetState.deliveredWarnings]
    : [...budgetState.deliveredWarnings, warningKeyToMark];
  return {
    ...budgetState,
    deliveredWarnings,
  };
}

/**
 * Renders a concise notice summarizing project usage when a budget limit is exhausted.
 */
export function renderBudgetExhaustedNotice(evaluation: ProjectBudgetEvaluation): string {
  const { totals, exhaustedDimension } = evaluation;
  const reason = exhaustedDimension === "cost"
    ? "cost limit"
    : exhaustedDimension === "tokens"
      ? "token limit"
      : "budget limit";
  return [
    `Project budget exhausted (${reason}).`,
    `Usage: ${totals.totalTokens} tokens (${totals.inputTokens} in / ${totals.outputTokens} out),`,
    `${formatUsdFromMicros(totals.costMicrosUsd)}, ${totals.invocations} invocations.`,
    "New worker spawns are halted until the project budget is raised.",
  ].join(" ");
}
