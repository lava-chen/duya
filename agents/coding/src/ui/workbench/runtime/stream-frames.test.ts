import { afterEach, expect, it, vi } from "vitest";
import { createInitialProjection, type EphemeralCallState } from "../../../presentation/projection.js";
import { subscribeStreamFrames } from "./stream-frames";

afterEach(() => vi.unstubAllGlobals());

it("publishes first reasoning and tools immediately, batching only continued output", () => {
  let tick!: () => void;
  const schedule = vi.fn((cb: () => void) => { tick = cb; return 7; });
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", schedule);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  let state = createInitialProjection("actor", "duya.coding/v1");
  const summaries = [] as const;
  let push!: () => void;
  const unsubscribe = vi.fn();
  const notify = vi.fn(() => state.ephemeralByCallId.live?.thinking);
  const close = subscribeStreamFrames({
    getSnapshot: () => ({ activeActorId: "actor", activeProjection: state, summaries }),
    subscribe(listener) { push = listener; return unsubscribe; },
  }, notify);
  const live: EphemeralCallState = {
    callId: "live", actorId: "actor", kind: "model", text: "", thinking: "A",
    stdout: "", stderr: "", rawChunks: [], lastChunkIndex: 0, toolCalls: {},
  };
  function update(call: EphemeralCallState) {
    state = { ...state, ephemeralByCallId: { live: call } };
    push();
  }
  update(live);
  expect(notify).toHaveReturnedWith("A");
  for (let i = 2; i <= 100; i++) update({ ...live, thinking: "A".repeat(i) });
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
  tick();
  expect(notify).toHaveLastReturnedWith("A".repeat(100));
  update({ ...live, thinking: "more" });
  const tool = { ...live, toolCalls: { t: { id: "t", name: "read", argsText: "" } } };
  update(tool);
  expect(cancel).toHaveBeenCalledWith(7);
  expect(notify).toHaveBeenCalledTimes(3);
  update({ ...tool, thinking: "continued" });
  state = { ...state, ephemeralByCallId: {} };
  push();
  expect(notify).toHaveBeenCalledTimes(4);
  update(live);
  update({ ...live, thinking: "AB" });
  close();
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(unsubscribe).toHaveBeenCalledOnce();
});
