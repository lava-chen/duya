import { describe, expect, it } from "vitest";
import {
  compareReplyFingerprints,
  createInitialProgressState,
  evaluateBlockedThreshold,
  fingerprintCoordinatorReply,
  fingerprintCoordinatorToolPoll,
  recordCoordinatorReply,
  recordCoordinatorToolPoll,
} from "./progress-guard.js";

describe("progress-guard", () => {
  describe("fingerprintCoordinatorReply", () => {
    it("returns undefined for empty, whitespace-only, or missing replies", () => {
      expect(fingerprintCoordinatorReply(undefined)).toBeUndefined();
      expect(fingerprintCoordinatorReply("")).toBeUndefined();
      expect(fingerprintCoordinatorReply("   \r\n\t  ")).toBeUndefined();
    });

    it("normalizes line endings and outer whitespace into <digitInsensitive>:<exact> hashes", () => {
      const a = fingerprintCoordinatorReply("  line 1\r\nline 2\rline 3  ");
      const b = fingerprintCoordinatorReply("line 1\nline 2\nline 3");

      expect(a).toBeDefined();
      expect(a).toBe(b);
      expect(a).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
    });

    it("collapses Unicode decimal digit runs in the digit-insensitive hash", () => {
      const ascii = fingerprintCoordinatorReply("2 workers running 5m");
      const changed = fingerprintCoordinatorReply("2 workers running 6m");
      const arabicIndic = fingerprintCoordinatorReply("٢ workers running ٥m");

      expect(ascii).toBeDefined();
      expect(changed).toBeDefined();
      expect(arabicIndic).toBeDefined();
      expect(ascii!.split(":")[0]).toBe(changed!.split(":")[0]);
      expect(ascii!.split(":")[0]).toBe(arabicIndic!.split(":")[0]);
      expect(ascii!.split(":")[1]).not.toBe(changed!.split(":")[1]);
    });
  });

  describe("compareReplyFingerprints", () => {
    it("classifies exact, numbers_only, different, and missing/malformed fingerprints", () => {
      const first = fingerprintCoordinatorReply("2 workers running 5m")!;
      const exact = fingerprintCoordinatorReply("  2 workers running 5m\r\n")!;
      const numbersOnly = fingerprintCoordinatorReply("2 workers running 6m")!;
      const different = fingerprintCoordinatorReply("1 worker completed; 1 worker blocked")!;

      expect(compareReplyFingerprints(undefined, first)).toBe("different");
      expect(compareReplyFingerprints(null, first)).toBe("different");
      expect(compareReplyFingerprints("", first)).toBe("different");
      expect(compareReplyFingerprints("malformed", first)).toBe("different");
      expect(compareReplyFingerprints(first, "malformed")).toBe("different");
      expect(compareReplyFingerprints(first, exact)).toBe("exact");
      expect(compareReplyFingerprints(first, numbersOnly)).toBe("numbers_only");
      expect(compareReplyFingerprints(first, different)).toBe("different");
    });
  });

  describe("fingerprintCoordinatorToolPoll", () => {
    it("is invariant to object key order and result CRLF/trimming", () => {
      const first = fingerprintCoordinatorToolPoll({
        name: "worker_status",
        args: { b: 2, a: { z: true, m: [1, 2], omitted: undefined } },
        result: "  running\r\nidle  ",
      });
      const reordered = fingerprintCoordinatorToolPoll({
        name: "worker_status",
        args: { a: { m: [1, 2], z: true }, b: 2 },
        result: "running\nidle",
      });

      expect(first).toMatch(/^[a-f0-9]{64}$/);
      expect(first).toBe(reordered);
    });

    it("distinguishes tool name, array order, args, and result content", () => {
      const base = fingerprintCoordinatorToolPoll({
        name: "worker_status",
        args: { ids: ["w1", "w2"] },
        result: "running",
      });

      expect(
        fingerprintCoordinatorToolPoll({
          name: "job_status",
          args: { ids: ["w1", "w2"] },
          result: "running",
        }),
      ).not.toBe(base);
      expect(
        fingerprintCoordinatorToolPoll({
          name: "worker_status",
          args: { ids: ["w2", "w1"] },
          result: "running",
        }),
      ).not.toBe(base);
      expect(
        fingerprintCoordinatorToolPoll({
          name: "worker_status",
          args: { ids: ["w1", "w2"] },
          result: "completed",
        }),
      ).not.toBe(base);
    });

    it("handles circular argument objects without throwing", () => {
      const circular: Record<string, unknown> = { key: "value" };
      circular.self = circular;

      const fingerprint = fingerprintCoordinatorToolPoll({
        name: "inspect",
        args: circular,
        result: "ok",
      });
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe("recordCoordinatorReply", () => {
    it("leaves state unchanged for empty or undefined replies", () => {
      const initial = createInitialProgressState();
      const fromUndefined = recordCoordinatorReply(initial, undefined);
      const fromWhitespace = recordCoordinatorReply(initial, "   \n  ");

      expect(fromUndefined.state).toBe(initial);
      expect(fromUndefined.comparison).toBe("different");
      expect(fromUndefined.nudge).toBeUndefined();
      expect(fromWhitespace.state).toBe(initial);
      expect(fromWhitespace.comparison).toBe("different");
      expect(fromWhitespace.nudge).toBeUndefined();
    });

    it("tracks exact and numbers-only repeat streaks and emits a nudge from streak >= 1", () => {
      const initial = createInitialProgressState();

      const first = recordCoordinatorReply(initial, "2 workers running 5m");
      expect(first.comparison).toBe("different");
      expect(first.state.totalTurns).toBe(1);
      expect(first.state.repeatReplyStreak).toBe(0);
      expect(first.nudge).toBeUndefined();
      expect(initial.totalTurns).toBe(0);

      const second = recordCoordinatorReply(first.state, "2 workers running 5m");
      expect(second.comparison).toBe("exact");
      expect(second.state.totalTurns).toBe(2);
      expect(second.state.repeatReplyStreak).toBe(1);
      expect(second.nudge).toMatch(/repeat|status/i);

      const third = recordCoordinatorReply(second.state, "2 workers running 6m");
      expect(third.comparison).toBe("numbers_only");
      expect(third.state.totalTurns).toBe(3);
      expect(third.state.repeatReplyStreak).toBe(2);
      expect(third.nudge).toMatch(/numeric|counter/i);

      const fourth = recordCoordinatorReply(third.state, "Worker w1 merged PR; running tests now.");
      expect(fourth.comparison).toBe("different");
      expect(fourth.state.totalTurns).toBe(4);
      expect(fourth.state.repeatReplyStreak).toBe(0);
      expect(fourth.nudge).toBeUndefined();
      expect(second.state.repeatReplyStreak).toBe(1);
    });
  });

  describe("recordCoordinatorToolPoll", () => {
    const pollCall = { name: "worker_status", args: { workerId: "w1" }, result: "running" };

    it("nudges once identical read-only polls reach a repeat streak of 2", () => {
      const initial = createInitialProgressState();

      const first = recordCoordinatorToolPoll(initial, pollCall, true);
      expect(first.state.repeatReadOnlyPollStreak).toBe(0);
      expect(first.state.lastReadOnlyPollFingerprint).toBeDefined();
      expect(first.nudge).toBeUndefined();

      const second = recordCoordinatorToolPoll(first.state, pollCall, true);
      expect(second.state.repeatReadOnlyPollStreak).toBe(1);
      expect(second.nudge).toBeUndefined();

      const third = recordCoordinatorToolPoll(second.state, pollCall, true);
      expect(third.state.repeatReadOnlyPollStreak).toBe(2);
      expect(third.nudge).toMatch(/poll|strategy|notification/i);
      expect(initial.lastReadOnlyPollFingerprint).toBeUndefined();
    });

    it("resets streak when poll result changes or when a mutating tool executes", () => {
      let state = createInitialProgressState();
      state = recordCoordinatorToolPoll(state, pollCall, true).state;
      state = recordCoordinatorToolPoll(state, pollCall, true).state;
      const nudged = recordCoordinatorToolPoll(state, pollCall, true);
      expect(nudged.state.repeatReadOnlyPollStreak).toBe(2);
      expect(nudged.nudge).toBeDefined();

      const changed = recordCoordinatorToolPoll(
        nudged.state,
        { ...pollCall, result: "tests started" },
        true,
      );
      expect(changed.state.repeatReadOnlyPollStreak).toBe(0);
      expect(changed.state.lastReadOnlyPollFingerprint).not.toBe(
        nudged.state.lastReadOnlyPollFingerprint,
      );
      expect(changed.nudge).toBeUndefined();

      const afterRepeat = recordCoordinatorToolPoll(
        changed.state,
        { ...pollCall, result: "tests started" },
        true,
      );
      expect(afterRepeat.state.repeatReadOnlyPollStreak).toBe(1);

      const mutated = recordCoordinatorToolPoll(
        afterRepeat.state,
        { name: "send_worker_message", args: { workerId: "w1" }, result: "sent" },
        false,
      );
      expect(mutated.state.repeatReadOnlyPollStreak).toBe(0);
      expect(mutated.state.lastReadOnlyPollFingerprint).toBeUndefined();
      expect(mutated.nudge).toBeUndefined();
      expect(afterRepeat.state.repeatReadOnlyPollStreak).toBe(1);
    });
  });

  describe("evaluateBlockedThreshold", () => {
    it("escalates safety refusals immediately without waiting for the threshold", () => {
      const initial = createInitialProgressState();
      const result = evaluateBlockedThreshold(initial, "unsafe_command", {
        isSafetyRefusal: true,
      });

      expect(result.canEscalateAsBlocked).toBe(true);
      expect(result.reason).toBe("safety_refusal");
      expect(result.count).toBe(0);
      expect(result.state).toBe(initial);
    });

    it("requires 3 consecutive occurrences by default for ordinary blockers", () => {
      const initial = createInitialProgressState();

      const first = evaluateBlockedThreshold(initial, "missing_env");
      expect(first.canEscalateAsBlocked).toBe(false);
      expect(first.reason).toBe("keep_working");
      expect(first.count).toBe(1);
      expect(initial.consecutiveBlockers).toEqual({});

      const second = evaluateBlockedThreshold(first.state, "missing_env");
      expect(second.canEscalateAsBlocked).toBe(false);
      expect(second.reason).toBe("keep_working");
      expect(second.count).toBe(2);

      const other = evaluateBlockedThreshold(second.state, "flaky_test");
      expect(other.canEscalateAsBlocked).toBe(false);
      expect(other.reason).toBe("keep_working");
      expect(other.count).toBe(1);

      const third = evaluateBlockedThreshold(other.state, "missing_env");
      expect(third.canEscalateAsBlocked).toBe(true);
      expect(third.reason).toBe("threshold_met");
      expect(third.count).toBe(3);
      expect(third.state.consecutiveBlockers).toEqual({
        missing_env: 3,
        flaky_test: 1,
      });
    });

    it("supports a custom threshold and handles missing consecutiveBlockers immutably", () => {
      const state = {
        totalTurns: 1,
        repeatReplyStreak: 0,
        repeatReadOnlyPollStreak: 0,
      };

      const first = evaluateBlockedThreshold(state, "api_error", { threshold: 2 });
      expect(first.canEscalateAsBlocked).toBe(false);
      expect(first.reason).toBe("keep_working");
      expect(first.count).toBe(1);

      const second = evaluateBlockedThreshold(first.state, "api_error", { threshold: 2 });
      expect(second.canEscalateAsBlocked).toBe(true);
      expect(second.reason).toBe("threshold_met");
      expect(second.count).toBe(2);
      expect(first.state.consecutiveBlockers).toEqual({ api_error: 1 });
    });
  });
});
