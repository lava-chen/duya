import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const metrics = Object.freeze({
  realtime_ttft: ["t_realtime_ttft_ms", "actor_text_ttft_ms"],
  tool_settled: ["t_kernel_ipc_ms", "actor_tool_success_round_trip_ms"],
  preempt_stop: ["t_preempt_stop_ms", "actor_preemption_handler_ms"],
  preempt_abort_signaled: ["t_preempt_dispatch_to_abort_signal_ms", "actor_dispatch_to_abort_signal_ms"],
});
const outcomes = new Set([
  "predicate_matched", "engine_complete", "engine_impossible", "input_emitted_unverified",
  "preempted_by_human", "cancelled_by_kernel", "stale_session_fence", "session_required",
  "scope_violation", "step_budget_exhausted", "ambiguous_mutation_error", "escalate_sensitive_required",
]);

const object = value => value != null && typeof value === "object" && !Array.isArray(value);
const duration = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
function requireThat(check, message) {
  if (!check) throw new TypeError(message);
}

export function summarizeMs(values) {
  requireThat(Array.isArray(values) && values.every(duration), "Duration samples must be finite and nonnegative");
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, p50_ms: null, p95_ms: null, max_ms: null };
  const at = percentile => sorted[Math.ceil(sorted.length * percentile) - 1];
  return { n: sorted.length, p50_ms: at(0.5), p95_ms: at(0.95), max_ms: sorted.at(-1) };
}

export function parseJsonl(text) {
  return text.split(/\r?\n/u).flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line);
      if (!object(row)) throw Error();
      return [row];
    } catch {
      throw new TypeError(`Invalid JSON object on line ${i + 1}`);
    }
  });
}

export function summarizeTelemetry(rows, { sessionId } = {}) {
  requireThat(Array.isArray(rows) && rows.every(object), "Expected telemetry objects");
  requireThat(typeof sessionId === "string" && sessionId.trim() !== "", "Select one telemetry session");
  const samples = new Map(Object.values(metrics).map(([, name]) => [name, []]));
  let selected = 0, frameDeltaEvents = 0, realtimeErrors = 0, skipped = 0;
  for (const row of rows) {
    if (row.session_id !== sessionId) continue;
    selected += 1;
    if (Object.hasOwn(metrics, row.event)) {
      const [key, name] = metrics[row.event];
      requireThat(duration(row[key]), `Invalid duration for ${row.event}`);
      samples.get(name).push(row[key]);
    } else if (row.event === "frame_delta") {
      frameDeltaEvents += 1;
    } else if (row.event === "realtime_error") {
      realtimeErrors += 1;
    } else {
      skipped += 1;
    }
  }
  requireThat(selected > 0, "No rows for selected session");
  return {
    selected_events: selected,
    skipped_events: skipped,
    capture_change_events: frameDeltaEvents,
    realtime_errors: realtimeErrors,
    ...Object.fromEntries([...samples].map(([name, values]) => [name, summarizeMs(values)])),
    physical_to_input_release_ms: null,
    backend_certified: false,
  };
}

export function summarizeReceipts(rows) {
  requireThat(Array.isArray(rows) && rows.every(object), "Expected receipt objects");
  const results = Object.create(null);
  let emissionUnverified = 0, totalCommittedInputs = 0;
  const keys = new Set();
  for (const row of rows) {
    requireThat(typeof row.probe_id === "string" && row.probe_id.length > 0 && !keys.has(row.probe_id),
      "Missing or duplicate receipt probe_id");
    keys.add(row.probe_id);
    const receipt = row.receipt;
    requireThat(object(receipt), "Missing receipt object");
    const code = receipt.code;
    if (code !== undefined) {
      requireThat(["EFFECT_UNKNOWN", "CANCELLED", "DRIVER_TIMEOUT"].includes(code), "Unknown error receipt");
      const count = receipt.details?.committed_input_count;
      requireThat(count === undefined || integer(count), "Invalid committed count in error receipt");
      results[code] = (results[code] ?? 0) + 1;
      totalCommittedInputs += count ?? 0;
      if (code !== "CANCELLED" || count !== undefined && count > 0) emissionUnverified += 1;
      continue;
    }
    requireThat(outcomes.has(receipt.outcome) && integer(receipt.steps_executed) &&
      integer(receipt.committed_input_count) && integer(receipt.elapsed_ms) &&
      integer(receipt.end_frame_seq), "Invalid native action receipt");
    results[receipt.outcome] = (results[receipt.outcome] ?? 0) + 1;
    totalCommittedInputs += receipt.committed_input_count;
    if (receipt.outcome === "input_emitted_unverified" || receipt.outcome === "ambiguous_mutation_error") {
      emissionUnverified += 1;
    }
  }
  // A receipt is classification evidence, not a verified visual success or
  // a timestamp for physical preemption. Ignore arbitrary logs/extra fields.
  return { n: rows.length, outcomes: { ...results }, reported_committed_inputs: totalCommittedInputs, unverified_effects: emissionUnverified };
}

export function summarizeBenchmarks(b5, b1) {
  requireThat(object(b5) && b5.benchmark === "B5_color_reaction" && integer(b5.trials_target) &&
    b5.trials_target > 0 && integer(b5.false_starts) && Array.isArray(b5.trials) &&
    b5.trials_completed === b5.trials.length && b5.trials.length <= b5.trials_target &&
    b5.trials.every((row, i) => object(row) && row.trial === i + 1 && duration(row.latency_ms)),
  "Invalid B5 browser export");
  requireThat(object(b1) && b1.benchmark === "B1_moving_targets" && Array.isArray(b1.click_events) &&
    b1.click_events.every(row => object(row) && duration(row.t_ms) && typeof row.hit === "boolean" &&
      (!row.hit || duration(row.reaction_ms))), "Invalid B1 browser export");
  const hits = b1.click_events.filter(row => row.hit);
  const misses = b1.click_events.length - hits.length;
  requireThat(hits.length === b1.hits && misses === b1.misses, "B1 counters do not match click events");
  return {
    b5: {
      trials_target: b5.trials_target,
      trials_completed: b5.trials.length,
      complete: b5.trials.length === b5.trials_target,
      false_starts: b5.false_starts,
      browser_callback_to_pointerdown: summarizeMs(b5.trials.map(row => row.latency_ms)),
    },
    b1: {
      hits: hits.length,
      misses,
      hit_rate: b1.click_events.length ? hits.length / b1.click_events.length : null,
      browser_target_spawn_to_hit: summarizeMs(hits.map(row => row.reaction_ms)),
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    const read = file => readFileSync(file, "utf8");
    let result;
    if (mode === "telemetry" && args.length === 2) {
      result = summarizeTelemetry(parseJsonl(read(args[0])), { sessionId: args[1] });
    } else if (mode === "receipts" && args.length === 1) {
      result = summarizeReceipts(parseJsonl(read(args[0])));
    } else if (mode === "browser" && args.length === 2) {
      result = summarizeBenchmarks(JSON.parse(read(args[0])), JSON.parse(read(args[1])));
    } else {
      throw Error("Usage: phase25-report.mjs telemetry <actor.jsonl> <session-id> | receipts <receipts.jsonl> | browser <B5.json> <B1.json>");
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof TypeError ? error.message : "Could not read or interpret benchmark inputs; see PHASE25.md.");
    process.exitCode = 1;
  }
}
