import type { ExecutionTimingBreakdown } from "../protocol/index.js";

/**
 * Duration timing stages carried in `ExecutionTimingBreakdown`.
 * `source_frame_captured_at_us` is a wall-clock timestamp rather than a duration
 * and is preserved only on emitted JSONL sink records.
 */
export const EXECUTION_TIMING_STAGES = [
  "capture_to_invoke_us",
  "model_to_invoke_us",
  "rpc_ingress_us",
  "fence_check_us",
  "ui_inspect_us",
  "safety_eval_us",
  "motion_plan_us",
  "input_emit_us",
  "predicate_verify_us",
  "release_us",
  "total_us",
] as const;

export type ExecutionTimingStage = (typeof EXECUTION_TIMING_STAGES)[number];

export interface StageStats {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface ExecutionTelemetryMeta {
  readonly sessionId?: string;
  readonly outcome?: string;
  readonly action?: string;
}

export interface ExecutionTelemetryCollectorOptions {
  readonly maxSamples?: number;
  readonly onRecord?: (entry: Record<string, unknown>) => void;
}

function nearestRankPercentile(sorted: readonly number[], percentile: number): number {
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

/**
 * Bounded rolling-window percentile aggregator for `/ext/desktop/*` execution
 * timing breakdowns, with an optional structured JSONL sink callback.
 */
export class ExecutionTelemetryCollector {
  private readonly maxSamples: number;
  private readonly onRecord?: (entry: Record<string, unknown>) => void;
  private readonly buckets = new Map<ExecutionTimingStage, number[]>();

  constructor(options: ExecutionTelemetryCollectorOptions = {}) {
    this.maxSamples = Math.max(1, Math.floor(options.maxSamples ?? 256));
    this.onRecord = options.onRecord;
    for (const stage of EXECUTION_TIMING_STAGES) {
      this.buckets.set(stage, []);
    }
  }

  recordBreakdown(
    breakdown: ExecutionTimingBreakdown,
    meta?: ExecutionTelemetryMeta,
  ): void {
    for (const stage of EXECUTION_TIMING_STAGES) {
      const valueUs = breakdown[stage];
      if (typeof valueUs !== "number" || !Number.isFinite(valueUs) || valueUs < 0) {
        continue;
      }
      const bucket = this.buckets.get(stage);
      if (!bucket) continue;
      bucket.push(valueUs / 1000);
      if (bucket.length > this.maxSamples) {
        bucket.shift();
      }
    }

    if (this.onRecord) {
      try {
        this.onRecord({
          ts_ms: Date.now(),
          ...(meta?.sessionId !== undefined ? { session_id: meta.sessionId } : {}),
          ...(meta?.outcome !== undefined ? { outcome: meta.outcome } : {}),
          ...(meta?.action !== undefined ? { action: meta.action } : {}),
          breakdown,
        });
      } catch {
        // Telemetry sinks must never disrupt desktop execution.
      }
    }
  }

  summary(): Record<string, StageStats> {
    const out: Record<string, StageStats> = {};
    for (const stage of EXECUTION_TIMING_STAGES) {
      const bucket = this.buckets.get(stage);
      if (!bucket || bucket.length === 0) continue;
      const sorted = [...bucket].sort((a, b) => a - b);
      out[stage] = {
        count: sorted.length,
        p50Ms: nearestRankPercentile(sorted, 50),
        p95Ms: nearestRankPercentile(sorted, 95),
        p99Ms: nearestRankPercentile(sorted, 99),
        maxMs: sorted[sorted.length - 1] ?? 0,
      };
    }
    return out;
  }
}
