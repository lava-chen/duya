import test from "node:test";
import assert from "node:assert/strict";
import { compare, summarize, taskEfficiency } from "./score.mjs";

const sample = total => ({
  ok: true, total, hostReady: 1, setup: 1, execute: 1, reconnect: 1, tail: 1, snapshot: 1,
});
const baseline = { config: { scenario: "test" }, samples: [sample(10), sample(30)] };

test("scores throughput relative to a passing baseline and flags slower tails", () => {
  const faster = { ...baseline, samples: [sample(10), { ...sample(10), tail: 2 }] };
  assert.deepEqual(compare(faster, baseline), { score: 200, p95Regressions: ["tail"] });
  assert.deepEqual(summarize(baseline.samples).latencyMs.total, { p50: 10, p95: 30 });
});

test("failed attempts consume time and invalidate the score", () => {
  const failed = { ...baseline, samples: [sample(10), { ok: false, total: 50 }] };
  assert.equal(summarize(failed.samples).successesPerMinute, 1000);
  assert.equal(compare(failed, baseline).score, null);
  assert.throws(() => compare(baseline, failed));
  assert.throws(() => compare({ ...baseline, config: {} }, baseline));
  assert.throws(() => compare({ ...baseline, samples: [sample(10)] }, baseline));
  assert.throws(() => summarize([sample(0)]));
});

test("counts failed work, weights cached input by tokens and keeps unknown costs null", () => {
  const metrics = taskEfficiency([
    { ok: true, total: 20, inputTokens: 90, cachedInputTokens: 80, outputTokens: 10, costMicrosUsd: 3000 },
    { ok: false, total: 30, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costMicrosUsd: 1000 },
  ]);
  assert.equal(metrics.successesPerUsd, 250);
  assert.equal(metrics.tokensPerSuccess, 115);
  assert.equal(metrics.cachedInputFraction, 0.8);
  assert.equal(taskEfficiency(baseline.samples).successesPerUsd, null);
});
