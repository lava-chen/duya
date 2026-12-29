//! 12-stage microsecond execution telemetry timer and rolling aggregator.

use std::collections::VecDeque;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::protocol::ExecutionTimingBreakdown;

/// Default sample capacity retained by [`TelemetryAggregator`].
pub const DEFAULT_TELEMETRY_CAPACITY: usize = 256;

/// Monotonic per-invocation timer tracking all 12 Skydive-aligned execution stages.
#[derive(Debug, Clone)]
pub struct StageTimer {
    started_at: Instant,
    last_mark: Instant,
    invoked_at_us: u64,
    source_frame_captured_at_us: Option<u64>,
    model_dispatched_at_us: Option<u64>,
    rpc_ingress_us: u64,
    fence_check_us: u64,
    ui_inspect_us: u64,
    safety_eval_us: u64,
    motion_plan_us: u64,
    input_emit_us: u64,
    predicate_verify_us: u64,
    release_us: u64,
}

impl StageTimer {
    /// Starts a new execution timer, capturing both a monotonic start instant and wall-clock
    /// invocation timestamp for cross-process capture/model skew-safe delta computation.
    pub fn new(
        source_frame_captured_at_us: Option<u64>,
        model_dispatched_at_us: Option<u64>,
    ) -> Self {
        let now = Instant::now();
        Self {
            started_at: now,
            last_mark: now,
            invoked_at_us: now_unix_us(),
            source_frame_captured_at_us,
            model_dispatched_at_us,
            rpc_ingress_us: 0,
            fence_check_us: 0,
            ui_inspect_us: 0,
            safety_eval_us: 0,
            motion_plan_us: 0,
            input_emit_us: 0,
            predicate_verify_us: 0,
            release_us: 0,
        }
    }

    /// Records time spent receiving and decoding the RPC request.
    pub fn mark_rpc_ingress(&mut self) {
        self.rpc_ingress_us = self.rpc_ingress_us.saturating_add(self.advance());
    }

    /// Records time spent validating the session/display/deadline execution fence.
    pub fn mark_fence_check(&mut self) {
        self.fence_check_us = self.fence_check_us.saturating_add(self.advance());
    }

    /// Records time spent inspecting the UI tree or active window state.
    pub fn mark_ui_inspect(&mut self) {
        self.ui_inspect_us = self.ui_inspect_us.saturating_add(self.advance());
    }

    /// Records time spent evaluating scope and safety guards.
    pub fn mark_safety_eval(&mut self) {
        self.safety_eval_us = self.safety_eval_us.saturating_add(self.advance());
    }

    /// Records time spent planning pointer motion or action sequencing.
    pub fn mark_motion_plan(&mut self) {
        self.motion_plan_us = self.motion_plan_us.saturating_add(self.advance());
    }

    /// Records time spent emitting input events through the platform backend.
    pub fn mark_input_emit(&mut self) {
        self.input_emit_us = self.input_emit_us.saturating_add(self.advance());
    }

    /// Records time spent verifying the post-action completion predicate.
    pub fn mark_predicate_verify(&mut self) {
        self.predicate_verify_us = self.predicate_verify_us.saturating_add(self.advance());
    }

    /// Records time spent releasing transient state, locks, or overlay focus.
    pub fn mark_release(&mut self) {
        self.release_us = self.release_us.saturating_add(self.advance());
    }

    /// Finalizes the timer into a complete 12-stage [`ExecutionTimingBreakdown`].
    ///
    /// Wall-clock cross-stage latencies (`capture_to_invoke_us`, `model_to_invoke_us`) use
    /// saturating subtraction so backward NTP adjustments never underflow or panic.
    pub fn finish(self) -> ExecutionTimingBreakdown {
        let total_us = duration_to_us(Instant::now().saturating_duration_since(self.started_at));
        let capture_to_invoke_us = self
            .source_frame_captured_at_us
            .map(|captured| self.invoked_at_us.saturating_sub(captured));
        let model_to_invoke_us = self
            .model_dispatched_at_us
            .map(|dispatched| self.invoked_at_us.saturating_sub(dispatched));

        ExecutionTimingBreakdown {
            source_frame_captured_at_us: self.source_frame_captured_at_us,
            capture_to_invoke_us,
            model_to_invoke_us,
            rpc_ingress_us: self.rpc_ingress_us,
            fence_check_us: self.fence_check_us,
            ui_inspect_us: self.ui_inspect_us,
            safety_eval_us: self.safety_eval_us,
            motion_plan_us: self.motion_plan_us,
            input_emit_us: self.input_emit_us,
            predicate_verify_us: self.predicate_verify_us,
            release_us: self.release_us,
            total_us,
        }
    }

    fn advance(&mut self) -> u64 {
        let now = Instant::now();
        let delta = now.saturating_duration_since(self.last_mark);
        self.last_mark = now;
        duration_to_us(delta)
    }
}

/// Summary percentiles for one execution stage across the retained window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagePercentiles {
    pub count: usize,
    pub p50_us: u64,
    pub p95_us: u64,
    pub max_us: u64,
}

/// Rolling percentile snapshot across all monotonic execution stages and total duration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetrySummary {
    pub samples: usize,
    pub rpc_ingress: StagePercentiles,
    pub fence_check: StagePercentiles,
    pub ui_inspect: StagePercentiles,
    pub safety_eval: StagePercentiles,
    pub motion_plan: StagePercentiles,
    pub input_emit: StagePercentiles,
    pub predicate_verify: StagePercentiles,
    pub release: StagePercentiles,
    pub total: StagePercentiles,
}

/// Bounded ring buffer aggregating recent [`ExecutionTimingBreakdown`] samples.
#[derive(Debug, Clone)]
pub struct TelemetryAggregator {
    capacity: usize,
    samples: VecDeque<ExecutionTimingBreakdown>,
}

impl Default for TelemetryAggregator {
    fn default() -> Self {
        Self::new(DEFAULT_TELEMETRY_CAPACITY)
    }
}

impl TelemetryAggregator {
    /// Creates an aggregator retaining at most `capacity` most recent samples.
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            samples: VecDeque::with_capacity(capacity.min(DEFAULT_TELEMETRY_CAPACITY)),
        }
    }

    /// Inserts a sample, evicting the oldest entry if the ring buffer is at capacity.
    pub fn record(&mut self, sample: ExecutionTimingBreakdown) {
        if self.capacity == 0 {
            return;
        }
        while self.samples.len() >= self.capacity {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }

    /// Number of samples currently retained in the ring buffer.
    pub fn len(&self) -> usize {
        self.samples.len()
    }

    /// Returns `true` when no samples are currently retained.
    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    /// Computes nearest-rank p50, p95, and max microsecond percentiles for every tracked stage.
    pub fn summary(&self) -> TelemetrySummary {
        TelemetrySummary {
            samples: self.samples.len(),
            rpc_ingress: compute_percentiles(self.samples.iter().map(|s| s.rpc_ingress_us)),
            fence_check: compute_percentiles(self.samples.iter().map(|s| s.fence_check_us)),
            ui_inspect: compute_percentiles(self.samples.iter().map(|s| s.ui_inspect_us)),
            safety_eval: compute_percentiles(self.samples.iter().map(|s| s.safety_eval_us)),
            motion_plan: compute_percentiles(self.samples.iter().map(|s| s.motion_plan_us)),
            input_emit: compute_percentiles(self.samples.iter().map(|s| s.input_emit_us)),
            predicate_verify: compute_percentiles(
                self.samples.iter().map(|s| s.predicate_verify_us),
            ),
            release: compute_percentiles(self.samples.iter().map(|s| s.release_us)),
            total: compute_percentiles(self.samples.iter().map(|s| s.total_us)),
        }
    }
}

fn now_unix_us() -> u64 {
    let micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros();
    u64::try_from(micros).unwrap_or(u64::MAX)
}

fn duration_to_us(duration: Duration) -> u64 {
    u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

fn compute_percentiles(iter: impl Iterator<Item = u64>) -> StagePercentiles {
    let mut values: Vec<u64> = iter.collect();
    if values.is_empty() {
        return StagePercentiles {
            count: 0,
            p50_us: 0,
            p95_us: 0,
            max_us: 0,
        };
    }
    values.sort_unstable();
    let count = values.len();
    StagePercentiles {
        count,
        p50_us: values[nearest_rank_index(count, 50)],
        p95_us: values[nearest_rank_index(count, 95)],
        max_us: values[count - 1],
    }
}

fn nearest_rank_index(len: usize, percentile: usize) -> usize {
    // Ceil(len * percentile / 100) - 1, computed without overflow or floating point rounding.
    let numerator = (len as u128) * (percentile as u128) + 99;
    let rank = (numerator / 100) as usize;
    rank.saturating_sub(1).min(len - 1)
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;

    fn sample_with_total(v: u64) -> ExecutionTimingBreakdown {
        ExecutionTimingBreakdown {
            source_frame_captured_at_us: Some(1_000),
            capture_to_invoke_us: Some(v),
            model_to_invoke_us: Some(v / 2),
            rpc_ingress_us: v,
            fence_check_us: v.saturating_add(1),
            ui_inspect_us: v.saturating_add(2),
            safety_eval_us: v.saturating_add(3),
            motion_plan_us: v.saturating_add(4),
            input_emit_us: v.saturating_add(5),
            predicate_verify_us: v.saturating_add(6),
            release_us: v.saturating_add(7),
            total_us: v.saturating_add(100),
        }
    }

    #[test]
    fn stage_timer_accounts_all_stages_monotonically() {
        let now_us = now_unix_us();
        let mut timer = StageTimer::new(
            Some(now_us.saturating_sub(50_000)),
            Some(now_us.saturating_sub(20_000)),
        );

        thread::sleep(Duration::from_micros(50));
        timer.mark_rpc_ingress();
        timer.mark_fence_check();
        timer.mark_ui_inspect();
        timer.mark_safety_eval();
        timer.mark_motion_plan();
        timer.mark_input_emit();
        timer.mark_predicate_verify();
        timer.mark_release();

        let breakdown = timer.finish();
        assert!(breakdown.source_frame_captured_at_us.is_some());
        assert!(breakdown.capture_to_invoke_us.unwrap() >= 50_000);
        assert!(breakdown.model_to_invoke_us.unwrap() >= 20_000);

        let stage_sum = breakdown
            .rpc_ingress_us
            .saturating_add(breakdown.fence_check_us)
            .saturating_add(breakdown.ui_inspect_us)
            .saturating_add(breakdown.safety_eval_us)
            .saturating_add(breakdown.motion_plan_us)
            .saturating_add(breakdown.input_emit_us)
            .saturating_add(breakdown.predicate_verify_us)
            .saturating_add(breakdown.release_us);
        assert!(stage_sum <= breakdown.total_us);
        assert!(breakdown.total_us >= 50);
    }

    #[test]
    fn stage_timer_handles_missing_and_skewed_wall_clocks() {
        let timer_none = StageTimer::new(None, None);
        let b_none = timer_none.finish();
        assert_eq!(b_none.source_frame_captured_at_us, None);
        assert_eq!(b_none.capture_to_invoke_us, None);
        assert_eq!(b_none.model_to_invoke_us, None);

        // Simulate backward clock jump where remote timestamps lie in the future.
        let future = now_unix_us().saturating_add(60_000_000);
        let timer_skew = StageTimer::new(Some(future), Some(u64::MAX));
        let b_skew = timer_skew.finish();
        assert_eq!(b_skew.capture_to_invoke_us, Some(0));
        assert_eq!(b_skew.model_to_invoke_us, Some(0));
    }

    #[test]
    fn aggregator_evicts_oldest_samples_at_capacity() {
        let mut agg = TelemetryAggregator::new(3);
        assert!(agg.is_empty());
        assert_eq!(agg.len(), 0);

        agg.record(sample_with_total(10));
        agg.record(sample_with_total(20));
        agg.record(sample_with_total(30));
        agg.record(sample_with_total(40));
        agg.record(sample_with_total(50));

        assert!(!agg.is_empty());
        assert_eq!(agg.len(), 3);
        let summary = agg.summary();
        assert_eq!(summary.samples, 3);
        // Retained rpc_ingress samples are [30, 40, 50].
        assert_eq!(
            summary.rpc_ingress,
            StagePercentiles {
                count: 3,
                p50_us: 40,
                p95_us: 50,
                max_us: 50,
            }
        );
        assert_eq!(
            summary.total,
            StagePercentiles {
                count: 3,
                p50_us: 140,
                p95_us: 150,
                max_us: 150,
            }
        );

        let mut zero_agg = TelemetryAggregator::new(0);
        zero_agg.record(sample_with_total(10));
        assert!(zero_agg.is_empty());
        assert_eq!(zero_agg.summary().samples, 0);
    }

    #[test]
    fn aggregator_percentile_math_and_empty_summary() {
        let empty = TelemetryAggregator::default().summary();
        assert_eq!(empty.samples, 0);
        assert_eq!(
            empty.rpc_ingress,
            StagePercentiles {
                count: 0,
                p50_us: 0,
                p95_us: 0,
                max_us: 0,
            }
        );

        // Insert 1..=100 in reverse order to verify sorting.
        let mut agg = TelemetryAggregator::new(100);
        for v in (1..=100).rev() {
            agg.record(sample_with_total(v));
        }
        let summary = agg.summary();
        assert_eq!(summary.samples, 100);
        assert_eq!(
            summary.rpc_ingress,
            StagePercentiles {
                count: 100,
                p50_us: 50,
                p95_us: 95,
                max_us: 100,
            }
        );
        assert_eq!(
            summary.release,
            StagePercentiles {
                count: 100,
                p50_us: 57,
                p95_us: 102,
                max_us: 107,
            }
        );

        // Single sample boundary.
        let mut single = TelemetryAggregator::new(4);
        single.record(sample_with_total(77));
        assert_eq!(
            single.summary().rpc_ingress,
            StagePercentiles {
                count: 1,
                p50_us: 77,
                p95_us: 77,
                max_us: 77,
            }
        );
    }
}
