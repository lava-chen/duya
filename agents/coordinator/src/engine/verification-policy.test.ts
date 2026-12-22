import { describe, expect, it } from "vitest";
import { resolveVerificationMode } from "./verification-policy.js";

describe("verification-policy", () => {
  it("always lets explicitMode override route and risk defaults", () => {
    expect(
      resolveVerificationMode({
        routeKind: "managed",
        highRisk: true,
        hasWorktreeChanges: true,
        explicitMode: "receipt_verify_only",
      }),
    ).toEqual({ mode: "receipt_verify_only", reason: "explicit_override" });

    expect(
      resolveVerificationMode({
        routeKind: "byok",
        highRisk: false,
        hasWorktreeChanges: false,
        explicitMode: "reviewer_subagent",
      }),
    ).toEqual({ mode: "reviewer_subagent", reason: "explicit_override" });
  });

  it("uses reviewer_subagent for high-risk or worktree-changing work on any route", () => {
    expect(
      resolveVerificationMode({ routeKind: "byok", highRisk: true, hasWorktreeChanges: false }),
    ).toEqual({ mode: "reviewer_subagent", reason: "high_risk" });

    expect(
      resolveVerificationMode({ routeKind: "unknown", highRisk: false, hasWorktreeChanges: true }),
    ).toEqual({ mode: "reviewer_subagent", reason: "worktree_changes" });
  });

  it("uses reviewer_subagent by default on managed routes", () => {
    expect(
      resolveVerificationMode({ routeKind: "managed", highRisk: false, hasWorktreeChanges: false }),
    ).toEqual({ mode: "reviewer_subagent", reason: "managed_route" });
  });

  it("defaults low-risk non-worktree tasks on byok or unknown routes to receipt_verify_only", () => {
    expect(resolveVerificationMode({ routeKind: "byok" })).toEqual({
      mode: "receipt_verify_only",
      reason: "byok_cost_guard",
    });

    expect(resolveVerificationMode({ routeKind: "unknown" })).toEqual({
      mode: "receipt_verify_only",
      reason: "unknown_route_cost_guard",
    });
  });
});
