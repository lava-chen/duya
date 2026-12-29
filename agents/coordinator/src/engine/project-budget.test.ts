import { describe, expect, it } from "vitest";
import { restoreProject, type ProjectAgent } from "./project-store.js";
import {
  aggregateProjectUsage,
  evaluateProjectBudget,
  markBudgetWarningDelivered,
  renderBudgetExhaustedNotice,
  type ProjectBudgetState,
} from "./project-budget.js";

function makeAgent(
  id: string,
  jobs: ProjectAgent["jobs"],
): ProjectAgent {
  return {
    id,
    label: id,
    harness: "coding",
    mode: "worker",
    status: "idle",
    jobs,
  };
}

describe("project-budget", () => {
  it("aggregates coordinator usage and all agent job usage while ignoring negative or non-finite values", () => {
    const project = restoreProject(null, "root");
    project.agents.push(
      makeAgent("worker-a", {
        j1: {
          jobId: "j1",
          goal: "implement",
          status: "closed",
          startedAtMs: 1,
          updatedAtMs: 2,
          usage: {
            input_tokens: 1_000,
            output_tokens: 500,
            cost_micros_usd: 25_000,
            invocations: 3,
            read_bytes: 100,
          },
        },
        j2: {
          jobId: "j2",
          goal: "corrupt",
          status: "failed",
          startedAtMs: 1,
          updatedAtMs: 2,
          usage: {
            input_tokens: -200,
            output_tokens: Number.NaN,
            cost_micros_usd: Number.POSITIVE_INFINITY,
            invocations: -1,
            read_bytes: 0,
          },
        },
      }),
      makeAgent("worker-b", undefined),
      makeAgent("worker-c", {
        j3: {
          jobId: "j3",
          goal: "review",
          status: "verified",
          startedAtMs: 1,
          updatedAtMs: 2,
          usage: {
            input_tokens: 300,
            output_tokens: 200,
            cost_micros_usd: 5_000,
            invocations: 1,
            read_bytes: 50,
          },
        },
      }),
    );

    const totals = aggregateProjectUsage(project, {
      input_tokens: 400,
      output_tokens: 100,
      cost_micros_usd: 10_000,
      invocations: 2,
    });

    expect(totals).toEqual({
      inputTokens: 1_700,
      outputTokens: 800,
      totalTokens: 2_500,
      costMicrosUsd: 40_000,
      invocations: 6,
    });
  });

  it("keeps warnings pending until explicitly acknowledged and never mutates input state", () => {
    const project = restoreProject(null, "root");
    project.agents.push(
      makeAgent("worker-a", {
        j1: {
          jobId: "j1",
          goal: "work",
          status: "reported",
          startedAtMs: 1,
          updatedAtMs: 2,
          usage: {
            input_tokens: 6_000,
            output_tokens: 1_800,
            cost_micros_usd: 500_000,
            invocations: 4,
            read_bytes: 0,
          },
        },
      }),
    );

    const state: ProjectBudgetState = {
      limits: { maxTotalTokens: 10_000, maxCostMicrosUsd: 1_000_000 },
      deliveredWarnings: [],
    };
    const snapshot = structuredClone(state);

    const first = evaluateProjectBudget(project, state);
    expect(state).toEqual(snapshot);
    expect(first.tokenRatio).toBeCloseTo(0.78);
    expect(first.costRatio).toBeCloseTo(0.5);
    expect(first.exhausted).toBe(false);
    expect(first.pendingWarning?.key).toBe("tokens:75");
    expect(first.pendingWarning?.dimension).toBe("tokens");

    // Re-evaluating before acknowledgment still reports the same pending warning.
    const repeat = evaluateProjectBudget(project, state);
    expect(repeat.pendingWarning?.key).toBe("tokens:75");

    const acked = markBudgetWarningDelivered(state, "tokens:75");
    expect(state.deliveredWarnings).toEqual([]);
    expect(acked.deliveredWarnings).toEqual(["tokens:75"]);

    // Deduplicated acknowledgment preserves a single entry.
    const ackedAgain = markBudgetWarningDelivered(acked, "tokens:75");
    expect(ackedAgain.deliveredWarnings).toEqual(["tokens:75"]);

    const afterAck = evaluateProjectBudget(project, acked);
    expect(afterAck.pendingWarning).toBeUndefined();

    // Jump straight to 92% cost and 95% tokens -> highest crossed warning wins, no 75% fallback after 90% ack.
    project.agents[0].jobs!.j1.usage = {
      input_tokens: 7_500,
      output_tokens: 2_000,
      cost_micros_usd: 920_000,
      invocations: 6,
      read_bytes: 0,
    };
    const crossed90 = evaluateProjectBudget(project, acked);
    expect(crossed90.pendingWarning?.key).toBe("tokens:90");

    const ackedTokens90 = markBudgetWarningDelivered(acked, "tokens:90");
    const nextWarning = evaluateProjectBudget(project, ackedTokens90);
    expect(nextWarning.pendingWarning?.key).toBe("cost:90");

    const ackedAll = markBudgetWarningDelivered(ackedTokens90, "cost:90");
    expect(evaluateProjectBudget(project, ackedAll).pendingWarning).toBeUndefined();
  });

  it("does not fall back to a lower threshold warning once a higher threshold on the same dimension is delivered", () => {
    const project = restoreProject(null, "root");
    const state: ProjectBudgetState = {
      limits: { maxTotalTokens: 10_000 },
      coordinatorUsage: { input_tokens: 9_200, output_tokens: 0, cost_micros_usd: 0, invocations: 1 },
      deliveredWarnings: ["tokens:90"],
    };

    const evaluation = evaluateProjectBudget(project, state);
    expect(evaluation.tokenRatio).toBeCloseTo(0.92);
    expect(evaluation.pendingWarning).toBeUndefined();
  });

  it("detects exhaustion on token or cost limits and picks the higher ratio when both exhaust", () => {
    const project = restoreProject(null, "root");
    const tokensOnly = evaluateProjectBudget(project, {
      limits: { maxTotalTokens: 1_000, maxCostMicrosUsd: 1_000_000 },
      coordinatorUsage: { input_tokens: 1_000, output_tokens: 0, cost_micros_usd: 100_000, invocations: 2 },
      deliveredWarnings: [],
    });
    expect(tokensOnly.exhausted).toBe(true);
    expect(tokensOnly.exhaustedDimension).toBe("tokens");

    const bothExhausted = evaluateProjectBudget(project, {
      limits: { maxTotalTokens: 1_000, maxCostMicrosUsd: 1_000_000 },
      coordinatorUsage: { input_tokens: 1_100, output_tokens: 0, cost_micros_usd: 1_500_000, invocations: 5 },
      deliveredWarnings: [],
    });
    expect(bothExhausted.exhausted).toBe(true);
    expect(bothExhausted.exhaustedDimension).toBe("cost");

    const notice = renderBudgetExhaustedNotice(bothExhausted);
    expect(notice).toContain("cost limit");
    expect(notice).toContain("1100 tokens");
    expect(notice).toContain("$1.50");
    expect(notice).toContain("5 invocations");
    expect(notice.toLowerCase()).toContain("halted");
  });

  it("ignores non-positive or non-finite limits without producing NaN ratios", () => {
    const project = restoreProject(null, "root");
    const evaluation = evaluateProjectBudget(project, {
      limits: { maxTotalTokens: 0, maxCostMicrosUsd: Number.NaN },
      coordinatorUsage: { input_tokens: 500, output_tokens: 100, cost_micros_usd: 5_000, invocations: 1 },
      deliveredWarnings: [],
    });
    expect(evaluation.tokenRatio).toBeUndefined();
    expect(evaluation.costRatio).toBeUndefined();
    expect(evaluation.exhausted).toBe(false);
    expect(evaluation.exhaustedDimension).toBeUndefined();
    expect(evaluation.pendingWarning).toBeUndefined();
  });
});
