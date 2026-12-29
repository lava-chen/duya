export type VerificationRouteKind = "managed" | "byok" | "unknown";
export type VerificationMode = "reviewer_subagent" | "receipt_verify_only";

export interface VerificationPolicyInput {
  routeKind: VerificationRouteKind;
  explicitMode?: VerificationMode;
  hasWorktreeChanges?: boolean;
  highRisk?: boolean;
}

export interface VerificationPolicyDecision {
  mode: VerificationMode;
  reason: string;
}

/**
 * Chooses whether completed work uses a dedicated reviewer subagent or
 * receipt-only verification. On user-billed (`byok`) or unknown routes,
 * low-risk read-only work defaults to `receipt_verify_only` so token spend
 * is not silently doubled without explicit opt-in or risk signals.
 */
export function resolveVerificationMode(
  input: VerificationPolicyInput,
): VerificationPolicyDecision {
  if (input.explicitMode !== undefined) {
    return { mode: input.explicitMode, reason: "explicit_override" };
  }
  if (input.highRisk === true) {
    return { mode: "reviewer_subagent", reason: "high_risk" };
  }
  if (input.hasWorktreeChanges === true) {
    return { mode: "reviewer_subagent", reason: "worktree_changes" };
  }
  if (input.routeKind === "managed") {
    return { mode: "reviewer_subagent", reason: "managed_route" };
  }
  return {
    mode: "receipt_verify_only",
    reason: input.routeKind === "byok" ? "byok_cost_guard" : "unknown_route_cost_guard",
  };
}
