import { describe, expect, it, vi } from "vitest";
import { decideApprovalWithGuardian, type GuardianReviewRequest } from "./guardian-review.js";

const sampleRequest: GuardianReviewRequest = {
  toolName: "bash",
  command: "git status",
  canonicalArgv: ["git", "status"],
  risk: "read_only",
};

describe("decideApprovalWithGuardian", () => {
  it("returns allow and deny verdicts and attributes usage best-effort", async () => {
    const onUsage = vi.fn();
    const allowOutcome = await decideApprovalWithGuardian(
      sampleRequest,
      async () => ({
        decision: "allow",
        reason: "Read-only status check",
        riskScore: 0.05,
        usage: { inputTokens: 120, outputTokens: 24 },
      }),
      { onUsage },
    );

    expect(allowOutcome).toEqual({
      decision: "allow",
      reason: "Read-only status check",
      riskScore: 0.05,
      usage: { inputTokens: 120, outputTokens: 24 },
    });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 120, outputTokens: 24 });

    const denyOutcome = await decideApprovalWithGuardian(
      { ...sampleRequest, command: "rm -rf /" },
      async () => ({
        decision: "deny",
        reason: "Destructive root deletion",
        riskScore: 1,
      }),
    );
    expect(denyOutcome).toEqual({
      decision: "deny",
      reason: "Destructive root deletion",
      riskScore: 1,
    });
  });

  it("fails closed to ask_user on null, undefined, or missing decision", async () => {
    expect(await decideApprovalWithGuardian(sampleRequest, async () => null)).toMatchObject({
      decision: "ask_user",
      fallbackReason: "missing_assessment",
    });

    expect(await decideApprovalWithGuardian(sampleRequest, async () => undefined)).toMatchObject({
      decision: "ask_user",
      fallbackReason: "missing_assessment",
    });

    const onUsage = vi.fn();
    const invalidOutcome = await decideApprovalWithGuardian(
      sampleRequest,
      async () =>
        ({
          reason: "Forgot decision",
          usage: { inputTokens: 50, outputTokens: 10 },
        }) as unknown as { decision: "allow"; reason: string },
      { onUsage },
    );
    expect(invalidOutcome).toMatchObject({
      decision: "ask_user",
      fallbackReason: "invalid_decision",
      usage: { inputTokens: 50, outputTokens: 10 },
    });
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 50, outputTokens: 10 });
  });

  it("fails closed to ask_user on thrown errors and caller aborts", async () => {
    const syncThrow = await decideApprovalWithGuardian(sampleRequest, () => {
      throw new Error("boom");
    });
    expect(syncThrow).toMatchObject({
      decision: "ask_user",
      fallbackReason: "error",
      reason: "boom",
    });

    const asyncReject = await decideApprovalWithGuardian(sampleRequest, async () => {
      throw new Error("network down");
    });
    expect(asyncReject).toMatchObject({
      decision: "ask_user",
      fallbackReason: "error",
      reason: "network down",
    });

    const controller = new AbortController();
    controller.abort();
    const reviewer = vi.fn(async () => ({ decision: "allow" as const, reason: "should not run" }));
    const aborted = await decideApprovalWithGuardian(sampleRequest, reviewer, {
      signal: controller.signal,
    });
    expect(aborted).toMatchObject({
      decision: "ask_user",
      fallbackReason: "aborted",
    });
    expect(reviewer).not.toHaveBeenCalled();
  });

  it("fails closed on timeout without waiting for a hung reviewer", async () => {
    let observedSignal: AbortSignal | undefined;
    const start = Date.now();
    const outcome = await decideApprovalWithGuardian(
      sampleRequest,
      (_req, ctx) => {
        observedSignal = ctx.signal;
        return new Promise(() => {
          // Intentionally never settles.
        });
      },
      { timeoutMs: 40 },
    );
    const elapsed = Date.now() - start;

    expect(outcome).toMatchObject({
      decision: "ask_user",
      fallbackReason: "timeout",
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  it("swallows onUsage errors and does not block on async usage attribution", async () => {
    const syncThrowingOutcome = await decideApprovalWithGuardian(
      sampleRequest,
      async () => ({
        decision: "allow",
        reason: "safe",
        usage: { inputTokens: 10 },
      }),
      {
        onUsage: () => {
          throw new Error("metrics failure");
        },
      },
    );
    expect(syncThrowingOutcome.decision).toBe("allow");

    const start = Date.now();
    const slowUsageOutcome = await decideApprovalWithGuardian(
      sampleRequest,
      async () => ({
        decision: "allow",
        reason: "safe",
        usage: { inputTokens: 20 },
      }),
      {
        onUsage: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          throw new Error("late metrics failure");
        },
      },
    );
    const elapsed = Date.now() - start;

    expect(slowUsageOutcome.decision).toBe("allow");
    expect(elapsed).toBeLessThan(500);
  });
});
