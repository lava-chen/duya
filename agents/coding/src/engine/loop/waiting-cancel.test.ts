import { expect, it, vi } from "vitest";
import { createCodingActor } from "./actor.js";

it("does not resume a parked child wait and commits its cancellation", async () => {
  const actor = createCodingActor();
  const state = { ...actor.initialState(), phase: "running", activeTurnId: "t1", turnId: "t1", turnStatus: "waiting_for_actors" };
  const commit = vi.fn(async () => ({}));
  const cancelTraps = vi.fn(async () => {});
  const rt = { state, commit, cancelTraps } as never;
  await actor.onResume?.(rt);
  expect(commit).not.toHaveBeenCalled();
  await actor.onMessage({ priority: "control", sender: { kind: "system", id: "kernel" }, seq: 9, payload: { kind: "cancelled" } } as never, rt);
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({
    controlState: expect.objectContaining({ turnId: "t1", turnStatus: "cancelled", activeTurnId: null }),
    appendEntries: expect.arrayContaining([expect.objectContaining({ data: { kind: "coding.turn_state", turnId: "t1", status: "cancelled" } })]),
    ackedSeqs: [9],
  }));
});

it("kills every child managed by the cancelled turn, including parked children", async () => {
  const actor = createCodingActor();
  const state = { ...actor.initialState(), phase: "running", activeTurnId: "t1", turnId: "t1",
    turnStatus: "waiting_for_actors", managedChildren: { t1: ["active", "idle"] } };
  const cancel = vi.fn(async () => ({}));
  const commit = vi.fn(async () => ({}));
  const rt = { state, commit, cancelTraps: async () => {}, kernel: { actors: { cancel } } } as never;
  await actor.onMessage({ priority: "control", sender: { kind: "system", id: "kernel" }, seq: 1, payload: { kind: "cancelled" } } as never, rt);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ child_actor_id: "idle", force: true }));
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ controlState: expect.objectContaining({
    turnStatus: "cancelled", managedChildren: {},
  }) }));
});

it("projects a late legacy child receipt without resuming a cancelled turn", async () => {
  const actor = createCodingActor();
  const id = "act_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const state = { ...actor.initialState(), phase: "idle", turnStatus: "cancelled",
    subagentInbox: { children: { [id]: "old-turn" } } };
  const commit = vi.fn(async () => ({}));
  const rt = { state, commit } as never;
  await actor.onMessage({
    seq: 3, created_at_ms: 1, priority: "control", sender: { kind: "system", id: "kernel" },
    idempotency_key: `child_exited:${id}`,
    payload: { kind: "child_exited", child_actor_id: id, status: "TERMINATED",
      result: { kind: "coding.subagent_result", status: "completed", summary: "late" } },
  } as never, rt);
  expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ackedSeqs: [3],
    appendEntries: [expect.objectContaining({ kind: "coding.inbox.item" })],
    controlState: expect.objectContaining({ turnStatus: "cancelled", pendingToolCalls: [] }),
  }));
});
