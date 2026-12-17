import assert from "node:assert/strict";

const stages = ["hostReady", "setup", "execute", "reconnect", "tail", "snapshot", "total"];

export function taskEfficiency(samples) {
  assert(Array.isArray(samples) && samples.length > 0);
  const passed = samples.filter(s => s.ok);
  let elapsed = 0;
  for (const s of samples) {
    assert.equal(typeof s.ok, "boolean");
    assert(Number.isFinite(s.total) && s.total > 0);
    elapsed += s.total;
  }
  // Missing billing data must never turn into free work.
  function sum(key) {
    if (samples.some(s => s[key] == null)) return null;
    assert(samples.every(s => Number.isSafeInteger(s[key]) && s[key] >= 0));
    return samples.reduce((n, s) => n + s[key], 0);
  }
  const cost = sum("costMicrosUsd");
  const input = sum("inputTokens");
  const output = sum("outputTokens");
  const cached = sum("cachedInputTokens");
  for (const s of samples) {
    if (s.cachedInputTokens != null) assert(s.cachedInputTokens <= s.inputTokens);
  }
  return {
    attempts: samples.length, successes: passed.length, successRate: passed.length / samples.length,
    successesPerMinute: passed.length * 60000 / elapsed,
    successesPerUsd: cost > 0 ? passed.length * 1e6 / cost : null,
    tokensPerSuccess: passed.length && input != null && output != null
      ? (input + output) / passed.length : null,
    cachedInputFraction: input > 0 && cached != null ? cached / input : null,
  };
}

export function summarize(samples) {
  const efficiency = taskEfficiency(samples);
  const passed = samples.filter(s => s.ok);
  const latencyMs = {};
  for (const key of stages) {
    const values = passed.map(s => s[key]).sort((a, b) => a - b);
    assert(values.every(n => Number.isFinite(n) && n >= 0));
    const percentile = p => values[Math.ceil(values.length * p) - 1] ?? null;
    latencyMs[key] = { p50: percentile(0.5), p95: percentile(0.95) };
  }
  return { ...efficiency, latencyMs };
}

export function compare(current, baseline) {
  assert.deepEqual(current.config, baseline.config, "Incompatible benchmark configuration");
  const a = summarize(current.samples);
  const b = summarize(baseline.samples);
  assert.equal(a.attempts, b.attempts, "Use equal sample counts");
  assert.equal(b.successes, b.attempts, "Baseline must pass all tasks");
  return {
    score: a.successes === a.attempts ? 100 * a.successesPerMinute / b.successesPerMinute : null,
    p95Regressions: stages.filter(key => a.latencyMs[key].p95 > b.latencyMs[key].p95),
  };
}
