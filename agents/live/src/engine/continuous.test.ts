import { expect, it, vi } from "vitest";
import { ContinuousPrediction, type PredictionPorts } from "./continuous.js";
const scene = (revision: number) => ({ revision, jpeg: new Uint8Array() });
const ports: PredictionPorts = {
  generation: async () => "RIGHT",
  realtime: async () => "RIGHT",
  motor: async () => [10, 20],
  center: () => [10, 20],
  verify: () => true,
};
it.each(["A", "B", "C", "D"] as const)("composes %s without fallback", async (lane) => {
  const motor = vi.fn(ports.motor!);
  const loop = new ContinuousPrediction(lane, { ...ports, motor });
  expect(await loop.observe(scene(1))).toMatchObject({ outcome: "verified", point: [10, 20] });
  expect(motor).toHaveBeenCalledTimes(lane === "B" || lane === "D" ? 1 : 0);
  expect((await loop.observe(scene(1))).outcome).toBe("stale");
});
it("does not use a stale in-flight motor result after the target disappears", async () => {
  const pending = Promise.withResolvers<readonly [number, number]>();
  const verify = vi.fn(ports.verify);
  const motor = vi.fn(() => pending.promise);
  const loop = new ContinuousPrediction("B", {
    ...ports,
    verify,
    motor,
    generation: async (s) => (s.revision === 1 ? "RIGHT" : "ABSENT"),
  });
  const old = loop.observe(scene(1));
  await vi.waitFor(() => expect(motor).toHaveBeenCalled());
  expect((await loop.observe(scene(2))).outcome).toBe("absent");
  expect((await old).outcome).toBe("stale");
  pending.resolve([10, 20]);
  await Promise.resolve();
  expect(verify).not.toHaveBeenCalled();
});
it("preempts an unresponsive model and never restarts on a later observation", async () => {
  const loop = new ContinuousPrediction("D", { ...ports, generation: () => new Promise(() => {}) });
  const first = loop.observe(scene(1));
  loop.stop();
  expect(await first).toEqual({ outcome: "stale" });
  expect(await loop.observe(scene(2))).toEqual({ outcome: "stale" });
});
it("rejects disagreement, untrusted choices, missing targets and timeouts", async () => {
  for (const [choice, outcome] of [
    ["LEFT", "disagree"],
    ["click", "invalid"],
    ["RIGHT", "miss"],
  ]) {
    const loop = new ContinuousPrediction("D", {
      ...ports,
      realtime: async () => choice,
      verify: () => false,
    });
    expect((await loop.observe(scene(1))).outcome).toBe(outcome);
  }
  const loop = new ContinuousPrediction("C", { ...ports, realtime: () => new Promise(() => {}) }, 10);
  expect((await loop.observe(scene(1))).outcome).toBe("timeout");
  expect(() => new ContinuousPrediction("D", { ...ports, motor: undefined })).toThrow();
});
