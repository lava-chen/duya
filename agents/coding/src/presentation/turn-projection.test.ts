import { expect, it } from "vitest";
import { codingPresentation, createInitialProjection, isSessionRunning, reduceSessionProjection } from "./projection.js";

it("restores a parked actor's unfinished turn from durable entries", () => {
  const initial = createInitialProjection("parent", "duya.coding/v1", "PARKED");
  const state = reduceSessionProjection(initial, {
    type: "entries_synced",
    reply: {
      cp_seq: 2, head_entry_id: "e2", actor_last_entry_seq: 2,
      entries: [
        { actor_id: "parent", entry_id: "e1", entry_seq: 1, parent_id: null, created_at_ms: 0, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "t1", status: "streaming" } },
        { actor_id: "parent", entry_id: "e2", entry_seq: 2, parent_id: "e1", created_at_ms: 0, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "t1", status: "waiting_for_actors" } },
      ],
    },
  });
  expect(state.status).toBe("PARKED");
  expect(state.turnId).toBe("t1");
  expect(state.turnStatus).toBe("waiting_for_actors");
  expect(isSessionRunning(state)).toBe(true);
  expect(codingPresentation.keepAlive?.(state)).toBe(true);
});

it("does not let a fork ancestor's sequence override the child's turn", () => {
  const state = reduceSessionProjection(createInitialProjection("child", "duya.coding/v1", "PARKED"), {
    type: "entries_synced",
    reply: {
      actor_id: "child", cp_seq: 1, head_entry_id: "c1", base_entry_id: null, actor_last_entry_seq: 1,
      entries: [
        { actor_id: "parent", entry_id: "p9", entry_seq: 9, parent_id: null, created_at_ms: 0, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "old", status: "completed" } },
        { actor_id: "child", entry_id: "c1", entry_seq: 1, parent_id: "p9", created_at_ms: 0, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "new", status: "waiting_for_actors" } },
      ],
    },
  });
  expect(state.turnId).toBe("new");
  expect(state.turnStatus).toBe("waiting_for_actors");
});
