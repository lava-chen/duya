// Local scheduler timing only. No provider, input authority, screen or microphone.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ContinuousPrediction } from "../../agents/live/dist/engine/continuous.js";

const measurements = [];
const frame = (revision) => ({ revision, jpeg: new Uint8Array([revision % 256]) });
const cpu = process.cpuUsage();
for (const lane of ["A", "B", "C", "D"]) {
  const stops = [];
  let revisions = 0,
    verified = 0,
    stale = 0;
  for (let i = 0; i < 30; i++) {
    const block = Promise.withResolvers();
    const slow = async (s) => (s.revision === 1 ? "LEFT" : s.revision === 2 ? "ABSENT" : block.promise);
    const loop = new ContinuousPrediction(lane, {
      generation: slow,
      realtime: slow,
      motor: async (_, side) => (side === "LEFT" ? [20, 10] : [80, 10]),
      center: (side) => (side === "LEFT" ? [20, 10] : [80, 10]),
      verify: () => {
        verified++;
        return true;
      },
    });
    const old = loop.observe(frame(1));
    const missing = loop.observe(frame(2));
    assert.equal((await old).outcome, "stale");
    assert.equal((await missing).outcome, "absent");
    ++stale;
    const pending = loop.observe(frame(3));
    await delay(1);
    const begin = performance.now();
    loop.stop();
    assert.equal((await pending).outcome, "stale");
    stops.push(performance.now() - begin);
    block.resolve("RIGHT");
    await delay(0);
    assert.equal((await loop.observe(frame(4))).outcome, "stale");
    revisions += 4;
  }
  assert.equal(verified, 0);
  stops.sort((a, b) => a - b);
  measurements.push({
    lane,
    revisions,
    superseded: stale,
    lateVerifications: verified,
    stopToLocalInvalidationMs: { n: stops.length, p50: stops[14], p95: stops[28] },
  });
}
console.log(
  JSON.stringify({
    source: "fixture",
    measurements,
    cpuUs: process.cpuUsage(cpu),
    maxRssKiB: process.resourceUsage().maxRSS,
    physicalStopMs: null,
    gpuMiB: null,
  }),
);
