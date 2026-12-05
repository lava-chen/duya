import { describe, expect, it } from "vitest";
import type { CodingControlState, TurnStatus } from "./protocol.js";
import { isCodingTurnState, isTurnActive, turnTransition } from "./turn-state.js";

describe("Coding turn state", () => {
  it("keeps identity through active and terminal transitions", () => {
    let state = { turnId: null, turnStatus: "idle" } as CodingControlState;
    const statuses: Exclude<TurnStatus, "idle">[] = ["streaming", "executing_tools", "waiting_for_actors", "streaming", "executing_tools", "waiting_for_interaction", "executing_tools", "waiting_for_approval", "streaming", "completed"];
    for (const status of statuses) {
      const transition = turnTransition(state, "turn-1", status);
      expect(isCodingTurnState(transition.entry.data)).toBe(true);
      expect(transition.controlState.turnId).toBe("turn-1");
      expect(transition.controlState.turnStatus).toBe(status);
      state = transition.controlState;
    }
    expect(isTurnActive("waiting_for_actors")).toBe(true);
    expect(isTurnActive("completed")).toBe(false);
    expect(() => turnTransition(state, "turn-1", "streaming")).toThrow();
    expect(turnTransition(state, "turn-2", "streaming").controlState.turnId).toBe("turn-2");
  });

  it("rejects invalid durable entries and replacing an active turn", () => {
    expect(isCodingTurnState({ kind: "coding.turn_state", turnId: null, status: "waiting_for_actors" })).toBe(false);
    expect(isCodingTurnState({ kind: "coding.turn_state", turnId: "x", status: "unknown" })).toBe(false);
    const state = { turnId: "turn-1", turnStatus: "waiting_for_actors" } as CodingControlState;
    expect(() => turnTransition(state, "turn-2", "streaming")).toThrow();
    expect(() => turnTransition(state, "turn-1", "completed")).toThrow();
  });

  it.each(["cancelled", "failed"] as const)("finishes an active turn as %s", status => {
    const state = { turnId: "turn-1", turnStatus: "waiting_for_actors" } as CodingControlState;
    const transition = turnTransition(state, "turn-1", status);
    expect(transition.entry.data).toEqual({ kind: "coding.turn_state", turnId: "turn-1", status });
    expect(isTurnActive(transition.controlState.turnStatus)).toBe(false);
  });
});
