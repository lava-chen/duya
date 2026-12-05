import { expect, it, vi } from "vitest";
import { createCodingActor } from "./actor.js";

it.each(["one_shot", "reusable"] as const)("replays a completed %s task and selects its lifecycle", async (mode) => {
  const actor = createCodingActor();
  const state = { ...actor.initialState(), turnStatus: "completed", turnId: "turn", phase: "idle",
    delegatedTask: { parentActorId: "parent", taskId: "task", mode } };
  const result = { task_id: "task", status: "completed", summary: "finished", changed_files: [],
    verification: [], artifacts: [], open_questions: [] };
  const send = vi.fn(async () => ({}));
  const exitNormally = vi.fn(async () => {});
  const parkWithOutcome = vi.fn(async () => ({ status: "parked" }));
  const commit = vi.fn(async () => ({}));
  const rt = { state, readEntries: async () => [{ kind: "coding.subagent_result", data: result }],
    commit, kernel: { actors: { send } }, exitNormally, parkWithOutcome } as never;
  await actor.onResume?.(rt);
  expect(commit).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ target_actor_id: "parent", correlation_id: "task" }));
  expect(exitNormally).toHaveBeenCalledTimes(mode === "one_shot" ? 1 : 0);
  expect(parkWithOutcome).toHaveBeenCalledTimes(mode === "reusable" ? 1 : 0);
});

it("does not mistake ordinary first actor messages for Kernel-stamped delegations", async () => {
  const actor = createCodingActor();
  const commit = vi.fn(async () => ({}));
  const rt = { state: actor.initialState(), commit } as never;
  await actor.onMessage({
    seq: 1, priority: "normal", idempotency_key: "ordinary",
    sender: { kind: "actor", id: "sender" }, causation_ref: "sender:11",
    payload: { kind: "user_msg", delegation: { task_id: "t", mode: "one_shot" } },
  } as never, rt);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ ackedSeqs: [1] });
});

it("does not trust a non-Kernel cancellation control message", async () => {
  const actor = createCodingActor();
  const commit = vi.fn(async () => ({}));
  const rt = { state: { ...actor.initialState(), activeTurnId: "turn", turnStatus: "streaming" }, commit } as never;
  await actor.onMessage({
    seq: 2, priority: "control", sender: { kind: "actor", id: "sender" },
    payload: { kind: "cancelled" },
  } as never, rt);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ ackedSeqs: [2] });
});
