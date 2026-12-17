import test from "node:test";
import assert from "node:assert/strict";
import { parseJsonl, summarizeBenchmarks, summarizeMs, summarizeReceipts, summarizeTelemetry } from "./phase25-report.mjs";

test("uses nearest rank, preserves zero samples and reports empty groups as missing", () => {
  assert.deepEqual(summarizeMs([0, 3, 1, 2]), { n: 4, p50_ms: 1, p95_ms: 3, max_ms: 3 });
  assert.deepEqual(summarizeMs([]), { n: 0, p50_ms: null, p95_ms: null, max_ms: null });
  assert.throws(() => summarizeMs([1, NaN]));
  assert.throws(() => parseJsonl('{}\n["not a row"]\n'), /line 2/);
});

test("isolates sessions, never treats capture timestamp or actor handler time as hardware stop", () => {
  const rows = [
    { session_id: "old", event: "preempt_stop", t_preempt_stop_ms: 1000 },
    { session_id: "one", event: "frame_delta", t_capture_us: 1e15 },
    { session_id: "one", event: "preempt_stop", t_preempt_stop_ms: 14 },
    { session_id: "one", event: "preempt_abort_signaled", t_preempt_dispatch_to_abort_signal_ms: 2 },
    { session_id: "one", event: "realtime_error", detail: "not appropriate to print" },
  ];
  const result = summarizeTelemetry(rows, { sessionId: "one" });
  assert.equal(result.actor_preemption_handler_ms.p95_ms, 14);
  assert.equal(result.actor_dispatch_to_abort_signal_ms.p95_ms, 2);
  assert.equal(result.physical_to_input_release_ms, null);
  assert.equal(result.capture_change_events, 1);
  assert.equal(result.realtime_errors, 1);
  assert.equal(result.actor_text_ttft_ms.n, 0);
  assert.equal(JSON.stringify(result).includes("not appropriate"), false);
  assert.throws(() => summarizeTelemetry(rows), /Select one/);
  assert.throws(() => summarizeTelemetry(rows, { sessionId: "missing" }), /No rows/);
});

test("does not report ambiguous motor effects as success and disallows re-counting a probe", () => {
  const rows = [
    { probe_id: "a", receipt: { code: "EFFECT_UNKNOWN", details: { committed_input_count: 1 } } },
    { probe_id: "b", receipt: { outcome: "input_emitted_unverified", steps_executed: 1, elapsed_ms: 8, end_frame_seq: 10, committed_input_count: 1 } },
    { probe_id: "c", receipt: { outcome: "stale_session_fence", steps_executed: 0, elapsed_ms: 0, end_frame_seq: 10, committed_input_count: 0 } },
  ];
  assert.deepEqual(summarizeReceipts(rows), {
    n: 3, outcomes: { EFFECT_UNKNOWN: 1, input_emitted_unverified: 1, stale_session_fence: 1 },
    reported_committed_inputs: 2, unverified_effects: 2,
  });
  assert.throws(() => summarizeReceipts([...rows, rows[0]]), /duplicate/);
});

test("recomputes browser export metrics instead of trusting declared aggregates", () => {
  const b5 = { benchmark: "B5_color_reaction", trials_target: 3, trials_completed: 2, false_starts: 1,
    p50_ms: 1, trials: [{ trial: 1, latency_ms: 101 }, { trial: 2, latency_ms: 205 }] };
  const b1 = { benchmark: "B1_moving_targets", hits: 1, misses: 1,
    click_events: [{ t_ms: 3, hit: false }, { t_ms: 41, hit: true, reaction_ms: 41 }] };
  const report = summarizeBenchmarks(b5, b1);
  assert.equal(report.b5.complete, false);
  assert.equal(report.b5.browser_callback_to_pointerdown.p50_ms, 101);
  assert.equal(report.b1.hit_rate, .5);
  assert.throws(() => summarizeBenchmarks(b5, { ...b1, hits: 2 }), /counters/);
});
