import { describe, expect, it } from "vitest";
import {
  DEFAULT_BACKOFF_INTERVALS,
  buildPeriodicAuditNotice,
  createInitialReminderCadenceState,
  effectiveBackoffInterval,
  evaluateCadencedReminder,
} from "./reminder-cadence.js";

describe("reminder-cadence", () => {
  describe("createInitialReminderCadenceState", () => {
    it("defaults compaction epoch to 0 and initializes empty tracking maps", () => {
      expect(createInitialReminderCadenceState()).toEqual({
        emitCounts: {},
        lastEmitTurn: {},
        lastSeenCompactionEpoch: 0,
      });
    });

    it("preserves an explicit starting compaction epoch", () => {
      expect(createInitialReminderCadenceState(4)).toEqual({
        emitCounts: {},
        lastEmitTurn: {},
        lastSeenCompactionEpoch: 4,
      });
    });
  });

  describe("effectiveBackoffInterval", () => {
    it("follows DEFAULT_BACKOFF_INTERVALS and caps at the last value", () => {
      expect(DEFAULT_BACKOFF_INTERVALS).toEqual([1, 3, 5, 8]);
      expect(effectiveBackoffInterval(0)).toBe(1);
      expect(effectiveBackoffInterval(1)).toBe(3);
      expect(effectiveBackoffInterval(2)).toBe(5);
      expect(effectiveBackoffInterval(3)).toBe(8);
      expect(effectiveBackoffInterval(10)).toBe(8);
    });

    it("falls back to defaults for empty custom intervals and clamps values >= 1", () => {
      expect(effectiveBackoffInterval(1, [])).toBe(3);
      expect(effectiveBackoffInterval(0, [0])).toBe(1);
      expect(effectiveBackoffInterval(2, [-3, 0, -1])).toBe(1);
      expect(effectiveBackoffInterval(1, [2, 6, 12])).toBe(6);
    });

    it("clamps negative and fractional emit counts safely", () => {
      expect(effectiveBackoffInterval(-5)).toBe(1);
      expect(effectiveBackoffInterval(1.9)).toBe(3);
    });
  });

  describe("evaluateCadencedReminder", () => {
    it("emits first occurrence immediately without mutating input state", () => {
      const initial = createInitialReminderCadenceState(0);
      const snapshot = structuredClone(initial);

      const decision = evaluateCadencedReminder(initial, "verification", 2, 0);
      expect(decision).toEqual({
        shouldEmit: true,
        reason: "first",
        nextState: {
          emitCounts: { verification: 1 },
          lastEmitTurn: { verification: 2 },
          lastSeenCompactionEpoch: 0,
        },
      });
      expect(initial).toEqual(snapshot);
    });

    it("applies progressive backoff [1, 3, 5, 8] and tracks kinds independently", () => {
      let state = createInitialReminderCadenceState(0);

      // Emit #1 at turn 0 (next required gap = interval[0] = 1).
      const d1 = evaluateCadencedReminder(state, "audit", 0, 0);
      expect(d1.shouldEmit).toBe(true);
      expect(d1.reason).toBe("first");
      state = d1.nextState;

      // Unrelated kind still gets its own first emit immediately.
      const other = evaluateCadencedReminder(state, "scope", 0, 0);
      expect(other.shouldEmit).toBe(true);
      expect(other.reason).toBe("first");
      state = other.nextState;

      // Emit #2 at turn 1 (gap 1 >= 1; next required gap = interval[1] = 3).
      const d2 = evaluateCadencedReminder(state, "audit", 1, 0);
      expect(d2.shouldEmit).toBe(true);
      expect(d2.reason).toBe("interval_elapsed");
      state = d2.nextState;

      // Turns 2 and 3 are throttled (gap < 3).
      expect(evaluateCadencedReminder(state, "audit", 2, 0)).toMatchObject({
        shouldEmit: false,
        reason: "throttled",
      });
      expect(evaluateCadencedReminder(state, "audit", 3, 0)).toMatchObject({
        shouldEmit: false,
        reason: "throttled",
      });

      // Emit #3 at turn 4 (gap 3 >= 3; next required gap = interval[2] = 5).
      const d3 = evaluateCadencedReminder(state, "audit", 4, 0);
      expect(d3.shouldEmit).toBe(true);
      expect(d3.reason).toBe("interval_elapsed");
      state = d3.nextState;

      // Turn 8 is throttled (gap 4 < 5); turn 9 emits #4 (next required gap = 8).
      expect(evaluateCadencedReminder(state, "audit", 8, 0)).toMatchObject({
        shouldEmit: false,
        reason: "throttled",
      });
      const d4 = evaluateCadencedReminder(state, "audit", 9, 0);
      expect(d4.shouldEmit).toBe(true);
      expect(d4.reason).toBe("interval_elapsed");
      state = d4.nextState;

      // Turn 16 is throttled (gap 7 < 8); turn 17 emits #5.
      expect(evaluateCadencedReminder(state, "audit", 16, 0)).toMatchObject({
        shouldEmit: false,
        reason: "throttled",
      });
      const d5 = evaluateCadencedReminder(state, "audit", 17, 0);
      expect(d5.shouldEmit).toBe(true);
      expect(d5.reason).toBe("interval_elapsed");
    });

    it("self-heals once when compactionEpoch advances, then resumes throttling", () => {
      const initial = evaluateCadencedReminder(
        createInitialReminderCadenceState(0),
        "constraints",
        0,
        0,
      ).nextState;
      const emittedTwice = evaluateCadencedReminder(
        initial,
        "constraints",
        1,
        0,
      ).nextState;
      const beforeCompaction = structuredClone(emittedTwice);

      // Normally throttled at turn 2 (gap 1 < 3), but compaction epoch 1 triggers self-heal.
      const healed = evaluateCadencedReminder(
        emittedTwice,
        "constraints",
        2,
        1,
      );
      expect(healed.shouldEmit).toBe(true);
      expect(healed.reason).toBe("compaction_self_heal");
      expect(healed.nextState.lastSeenCompactionEpoch).toBe(1);
      expect(healed.nextState.emitCounts.constraints).toBe(3);
      expect(healed.nextState.lastEmitTurn.constraints).toBe(2);
      expect(emittedTwice).toEqual(beforeCompaction);

      // Same epoch does not self-heal a second time.
      const afterHeal = evaluateCadencedReminder(
        healed.nextState,
        "constraints",
        3,
        1,
      );
      expect(afterHeal.shouldEmit).toBe(false);
      expect(afterHeal.reason).toBe("throttled");
    });

    it("respects selfHealOnCompaction: false and does not swallow the epoch when throttled", () => {
      const emittedOnce = evaluateCadencedReminder(
        createInitialReminderCadenceState(0),
        "constraints",
        0,
        0,
      ).nextState;
      const emittedTwice = evaluateCadencedReminder(
        emittedOnce,
        "constraints",
        1,
        0,
      ).nextState;

      const suppressed = evaluateCadencedReminder(
        emittedTwice,
        "constraints",
        2,
        1,
        { selfHealOnCompaction: false },
      );
      expect(suppressed.shouldEmit).toBe(false);
      expect(suppressed.reason).toBe("throttled");
      expect(suppressed.nextState.lastSeenCompactionEpoch).toBe(0);

      // A subsequent default call still sees the unseen compaction epoch and self-heals.
      const laterHeal = evaluateCadencedReminder(
        suppressed.nextState,
        "constraints",
        2,
        1,
      );
      expect(laterHeal.shouldEmit).toBe(true);
      expect(laterHeal.reason).toBe("compaction_self_heal");
    });

    it("supports custom intervals", () => {
      const s1 = evaluateCadencedReminder(
        createInitialReminderCadenceState(0),
        "custom",
        0,
        0,
        { intervals: [2, 4] },
      ).nextState;

      expect(
        evaluateCadencedReminder(s1, "custom", 1, 0, { intervals: [2, 4] }),
      ).toMatchObject({ shouldEmit: false, reason: "throttled" });

      const s2 = evaluateCadencedReminder(s1, "custom", 2, 0, {
        intervals: [2, 4],
      });
      expect(s2).toMatchObject({ shouldEmit: true, reason: "interval_elapsed" });

      expect(
        evaluateCadencedReminder(s2.nextState, "custom", 5, 0, {
          intervals: [2, 4],
        }),
      ).toMatchObject({ shouldEmit: false, reason: "throttled" });

      expect(
        evaluateCadencedReminder(s2.nextState, "custom", 6, 0, {
          intervals: [2, 4],
        }),
      ).toMatchObject({ shouldEmit: true, reason: "interval_elapsed" });
    });

    it("does not mutate input state even when throttled", () => {
      const s1 = evaluateCadencedReminder(
        createInitialReminderCadenceState(0),
        "k",
        0,
        0,
      ).nextState;
      const s2 = evaluateCadencedReminder(s1, "k", 1, 0).nextState;
      const throttled = evaluateCadencedReminder(s2, "k", 2, 0);

      expect(throttled.shouldEmit).toBe(false);
      expect(throttled.nextState).not.toBe(s2);
      expect(throttled.nextState.emitCounts).not.toBe(s2.emitCounts);
      expect(throttled.nextState.lastEmitTurn).not.toBe(s2.lastEmitTurn);
    });
  });

  describe("buildPeriodicAuditNotice", () => {
    it("returns undefined when no active tasks or unclosed reports remain", () => {
      expect(
        buildPeriodicAuditNotice({
          turnCount: 10,
          compactionEpoch: 2,
          lastAuditEpoch: 0,
          activeTaskCount: 0,
          unclosedReportCount: 0,
        }),
      ).toBeUndefined();
    });

    it("returns a recovery audit notice when compactionEpoch > lastAuditEpoch", () => {
      const notice = buildPeriodicAuditNotice({
        turnCount: 2,
        compactionEpoch: 3,
        lastAuditEpoch: 2,
        activeTaskCount: 2,
        unclosedReportCount: 1,
      });

      expect(notice).toBeDefined();
      expect(notice).toContain("list_tasks");
      expect(notice).toContain("list_agents");
      expect(notice).toContain("worktree");
      expect(notice).toMatch(/recovery/i);
      expect(notice).toMatch(/goal fidelity/i);
    });

    it("returns a periodic audit notice on turn multiples of interval (default 5)", () => {
      const defaultNotice = buildPeriodicAuditNotice({
        turnCount: 5,
        compactionEpoch: 1,
        lastAuditEpoch: 1,
        activeTaskCount: 1,
        unclosedReportCount: 2,
      });
      expect(defaultNotice).toBeDefined();
      expect(defaultNotice).toMatch(/periodic/i);
      expect(defaultNotice).toMatch(/evidence/i);
      expect(defaultNotice).toMatch(/never shrink scope/i);

      const customNotice = buildPeriodicAuditNotice({
        turnCount: 6,
        compactionEpoch: 1,
        lastAuditEpoch: 1,
        interval: 3,
        activeTaskCount: 0,
        unclosedReportCount: 1,
      });
      expect(customNotice).toBeDefined();
    });

    it("returns undefined on turn 0 or non-interval turns without new compaction", () => {
      expect(
        buildPeriodicAuditNotice({
          turnCount: 0,
          compactionEpoch: 0,
          lastAuditEpoch: 0,
          activeTaskCount: 3,
          unclosedReportCount: 0,
        }),
      ).toBeUndefined();

      expect(
        buildPeriodicAuditNotice({
          turnCount: 4,
          compactionEpoch: 1,
          lastAuditEpoch: 1,
          activeTaskCount: 1,
          unclosedReportCount: 1,
        }),
      ).toBeUndefined();
    });

    it("returns undefined for non-positive intervals without new compaction", () => {
      expect(
        buildPeriodicAuditNotice({
          turnCount: 5,
          compactionEpoch: 0,
          lastAuditEpoch: 0,
          interval: 0,
          activeTaskCount: 1,
          unclosedReportCount: 0,
        }),
      ).toBeUndefined();
    });
  });
});
