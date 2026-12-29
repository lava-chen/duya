//! Local pointer curve interpolation and typing safety guards.

use std::f64::consts::PI;
use std::time::Duration;

use crate::backend::{InputOp, InputPermit, MouseButton, PlatformBackend};
use crate::protocol::{InputBackendKind, PointerCurveKind, PointerMotionProfile};

/// Single discrete pointer step planned by [`plan_pointer_trajectory`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MotionStep {
    pub x: f32,
    pub y: f32,
    pub dx: f32,
    pub dy: f32,
    pub dt_us: u64,
}

const MIN_SAMPLE_HZ: f64 = 15.0;
const MAX_SAMPLE_HZ: f64 = 1000.0;
const MIN_SPEED_MULT: f64 = 0.05;
const MAX_SPEED_MULT: f64 = 20.0;
const MAX_TRAJECTORY_STEPS: usize = 512;

fn sanitize_f64(value: f32, fallback: f64, min: f64, max: f64) -> f64 {
    let v = f64::from(value);
    if !v.is_finite() {
        fallback.clamp(min, max)
    } else {
        v.clamp(min, max)
    }
}

fn sanitize_positive_f64(value: f32, fallback: f64, min: f64, max: f64) -> f64 {
    let v = f64::from(value);
    if !v.is_finite() || v <= 0.0 {
        fallback.clamp(min, max)
    } else {
        v.clamp(min, max)
    }
}

/// Evaluates an IOHID-inspired power-law pointer velocity curve.
///
/// Shared between trajectory planning and the macOS backend selector helpers.
pub(crate) fn evaluate_power_law_velocity(velocity_px_s: f64, profile: &PointerMotionProfile) -> f64 {
    if !velocity_px_s.is_finite() || velocity_px_s <= 0.0 {
        return 0.0;
    }
    let min_v = sanitize_positive_f64(profile.min_velocity_px_s, 80.0, 1.0, 50_000.0);
    let max_v = sanitize_positive_f64(profile.max_velocity_px_s, 3200.0, min_v, 100_000.0);
    let exponent = sanitize_f64(profile.accel_exponent, 1.45, 0.5, 4.0);
    let gain = sanitize_f64(profile.accel_gain, 1.15, 0.1, 8.0);
    let speed = sanitize_positive_f64(profile.speed_multiplier, 1.0, MIN_SPEED_MULT, MAX_SPEED_MULT);

    let normalized = (velocity_px_s / max_v).clamp(0.0, 2.0);
    let multiplier = 1.0 + gain * normalized.powf(exponent);
    (velocity_px_s * multiplier * speed).clamp(min_v.min(velocity_px_s * speed), max_v)
}

/// Plans a discrete pointer trajectory from `from` to `to` under `profile`.
///
/// Guarantees for finite inputs:
/// - The final step lands strictly on `to`.
/// - The sum of `(dx, dy)` across all steps equals `(to[0] - from[0], to[1] - from[1])`
///   within floating-point epsilon.
/// - Non-finite coordinates return an empty vector so no invalid OS input is emitted.
pub fn plan_pointer_trajectory(
    from: [f32; 2],
    to: [f32; 2],
    profile: &PointerMotionProfile,
) -> Vec<MotionStep> {
    if !from[0].is_finite() || !from[1].is_finite() || !to[0].is_finite() || !to[1].is_finite() {
        return Vec::new();
    }

    let fx = f64::from(from[0]);
    let fy = f64::from(from[1]);
    let tx = f64::from(to[0]);
    let ty = f64::from(to[1]);
    let disp_x = tx - fx;
    let disp_y = ty - fy;
    let dist = disp_x.hypot(disp_y);

    let deadzone = sanitize_f64(profile.deadzone_px, 1.0, 0.0, 100.0);

    if matches!(profile.curve, PointerCurveKind::Instant)
        || profile.duration_ms == 0
        || dist <= deadzone
    {
        return vec![MotionStep {
            x: to[0],
            y: to[1],
            dx: disp_x as f32,
            dy: disp_y as f32,
            dt_us: 0,
        }];
    }

    let sample_hz = f64::from(profile.sample_hz).clamp(MIN_SAMPLE_HZ, MAX_SAMPLE_HZ);
    let speed = sanitize_positive_f64(profile.speed_multiplier, 1.0, MIN_SPEED_MULT, MAX_SPEED_MULT);
    let base_duration_s = (f64::from(profile.duration_ms) / 1000.0) / speed;

    let min_v = sanitize_positive_f64(profile.min_velocity_px_s, 80.0, 1.0, 50_000.0);
    let max_v = sanitize_positive_f64(profile.max_velocity_px_s, 3200.0, min_v, 100_000.0);
    let min_dur_s = dist / max_v;
    let max_dur_s = dist / min_v;

    let effective_duration_s = match profile.curve {
        PointerCurveKind::SystemAccel => {
            // Keep requested speed_multiplier scaling while respecting velocity envelope.
            let raw_v = dist / base_duration_s.max(1e-6);
            let shaped_v = evaluate_power_law_velocity(raw_v, profile);
            let shaped_dur = if shaped_v > 0.0 {
                dist / shaped_v
            } else {
                base_duration_s
            };
            // Blend shaped velocity duration with scaled duration so high speed_multiplier
            // always remains responsive even on short distances.
            let blended = 0.5 * base_duration_s + 0.5 * shaped_dur;
            blended.clamp(min_dur_s.min(base_duration_s), max_dur_s.max(base_duration_s))
        }
        _ => base_duration_s,
    }
    .max(1.0 / sample_hz);

    let step_count = (effective_duration_s * sample_hz)
        .round()
        .clamp(2.0, MAX_TRAJECTORY_STEPS as f64) as usize;
    let step_dt_us = ((effective_duration_s * 1_000_000.0) / step_count as f64)
        .round()
        .max(1.0) as u64;

    let progress_samples: Vec<f64> = match profile.curve {
        PointerCurveKind::Linear => (1..=step_count)
            .map(|i| i as f64 / step_count as f64)
            .collect(),
        PointerCurveKind::MinimumJerk => (1..=step_count)
            .map(|i| {
                let t = i as f64 / step_count as f64;
                let t3 = t * t * t;
                10.0 * t3 - 15.0 * t3 * t + 6.0 * t3 * t * t
            })
            .collect(),
        PointerCurveKind::SystemAccel => {
            let exponent = sanitize_f64(profile.accel_exponent, 1.45, 0.5, 4.0);
            let gain = sanitize_f64(profile.accel_gain, 1.15, 0.1, 8.0);
            let overshoot = sanitize_f64(profile.overshoot_ratio, 0.0, 0.0, 0.35);
            let damping = sanitize_f64(profile.damping_ratio, 0.92, 0.1, 2.0);
            let floor = (min_v / max_v).clamp(0.02, 0.5);

            // Integrate a strictly positive bell-shaped power-law velocity profile so the
            // normalized base progression is strictly monotonic from 0 to 1.
            let mut cumulative = Vec::with_capacity(step_count);
            let mut acc = 0.0;
            for i in 1..=step_count {
                let t_mid = (i as f64 - 0.5) / step_count as f64;
                let bell = (4.0 * t_mid * (1.0 - t_mid)).clamp(0.0, 1.0);
                let v = floor + gain * bell.powf(exponent);
                acc += v;
                cumulative.push(acc);
            }
            let total = acc.max(1e-12);
            for (i, s) in cumulative.iter_mut().enumerate() {
                let base_s = if i + 1 == step_count {
                    1.0
                } else {
                    *s / total
                };
                if overshoot > 0.0 && i + 1 < step_count {
                    let t = (i + 1) as f64 / step_count as f64;
                    let settle_phase = ((t - 0.55) / 0.45).clamp(0.0, 1.0);
                    let decay = (-damping * 2.5 * settle_phase).exp();
                    let wave = (PI * settle_phase).sin();
                    *s = base_s + overshoot * 2.0 * decay * wave * base_s;
                } else {
                    *s = base_s;
                }
            }
            cumulative
        }
        PointerCurveKind::Instant => unreachable!("handled above"),
    };

    let (arc_curvature, jitter_px) = if matches!(profile.curve, PointerCurveKind::SystemAccel) {
        (
            sanitize_f64(profile.arc_curvature, 0.0, -0.5, 0.5),
            sanitize_f64(profile.jitter_px, 0.0, 0.0, 2.0),
        )
    } else {
        (0.0, 0.0)
    };

    // Unit normal perpendicular to the displacement vector for deterministic arc curvature.
    let nx = -disp_y / dist;
    let ny = disp_x / dist;

    let mut steps = Vec::with_capacity(step_count);
    let mut prev_x = fx;
    let mut prev_y = fy;

    for (idx, s) in progress_samples.into_iter().enumerate() {
        let is_last = idx + 1 == step_count;
        let (x, y) = if is_last {
            (tx, ty)
        } else {
            let t = (idx + 1) as f64 / step_count as f64;
            let envelope = (PI * t).sin();
            let arc_offset = arc_curvature * dist * envelope;
            let jitter_offset = if jitter_px > 0.0 {
                jitter_px * envelope * (t * 17.3).sin()
            } else {
                0.0
            };
            let lateral = arc_offset + jitter_offset;
            (fx + disp_x * s + nx * lateral, fy + disp_y * s + ny * lateral)
        };

        let dx = x - prev_x;
        let dy = y - prev_y;
        prev_x = x;
        prev_y = y;

        steps.push(MotionStep {
            x: x as f32,
            y: y as f32,
            dx: dx as f32,
            dy: dy as f32,
            dt_us: if is_last && dist <= deadzone {
                0
            } else {
                step_dt_us
            },
        });
    }

    steps
}

async fn interruptible_sleep(duration: Duration, permit: &InputPermit) -> anyhow::Result<()> {
    if duration.is_zero() {
        return permit.check();
    }
    tokio::select! {
        biased;
        _ = permit.stopped() => {
            anyhow::bail!("pointer motion preempted mid-flight");
        }
        _ = tokio::time::sleep(duration) => {
            permit.check()
        }
    }
}

/// Executes an interpolated pointer move while checking `permit` before every tick.
///
/// Uses `InputOp::MoveMouseRelative` when `profile.backend == InputBackendKind::RelativeHid`,
/// otherwise `InputOp::MoveMouse`. Returns the number of emitted steps.
pub async fn execute_interpolated_move(
    backend: &dyn PlatformBackend,
    from: [f32; 2],
    to: [f32; 2],
    profile: &PointerMotionProfile,
    permit: &InputPermit,
) -> anyhow::Result<u32> {
    permit.check()?;
    let steps = plan_pointer_trajectory(from, to, profile);
    let mut emitted = 0u32;

    for step in steps {
        permit.check()?;
        if step.dt_us > 0 {
            interruptible_sleep(Duration::from_micros(step.dt_us), permit).await?;
        }
        permit.check()?;

        let op = if profile.backend == InputBackendKind::RelativeHid {
            InputOp::MoveMouseRelative {
                dx: step.dx,
                dy: step.dy,
            }
        } else {
            InputOp::MoveMouse {
                x: step.x.round() as i32,
                y: step.y.round() as i32,
                display_id: None,
            }
        };
        backend.emit_input(op, permit.clone()).await?;
        emitted = emitted.saturating_add(1);
    }

    if profile.settle_dwell_ms > 0 {
        interruptible_sleep(Duration::from_millis(u64::from(profile.settle_dwell_ms)), permit)
            .await?;
    }

    Ok(emitted)
}

/// Executes a drag gesture from `from` to `to`, guaranteeing button release on any exit path.
///
/// If `permit` is preempted or `MouseUp` emission fails, calls `backend.release_all_inputs()`
/// so no mouse button can remain stuck pressed.
pub async fn execute_interpolated_drag(
    backend: &dyn PlatformBackend,
    from: [f32; 2],
    to: [f32; 2],
    button: MouseButton,
    profile: &PointerMotionProfile,
    permit: &InputPermit,
) -> anyhow::Result<u32> {
    permit.check()?;
    let from_x = from[0].round() as i32;
    let from_y = from[1].round() as i32;
    let to_x = to[0].round() as i32;
    let to_y = to[1].round() as i32;

    let mut emitted = 0u32;
    backend
        .emit_input(
            InputOp::MoveMouse {
                x: from_x,
                y: from_y,
                display_id: None,
            },
            permit.clone(),
        )
        .await?;
    emitted = emitted.saturating_add(1);

    backend
        .emit_input(
            InputOp::MouseDown {
                x: Some(from_x),
                y: Some(from_y),
                button,
            },
            permit.clone(),
        )
        .await?;
    emitted = emitted.saturating_add(1);

    let move_result = execute_interpolated_move(backend, from, to, profile, permit).await;

    // Always attempt to release the pressed button regardless of move outcome.
    let release_ok = if permit.check().is_ok() {
        backend
            .emit_input(
                InputOp::MouseUp {
                    x: Some(to_x),
                    y: Some(to_y),
                    button,
                },
                permit.clone(),
            )
            .await
    } else {
        Err(anyhow::anyhow!("permit cancelled before drag release"))
    };

    match release_ok {
        Ok(()) => {
            emitted = emitted.saturating_add(1);
        }
        Err(release_err) => {
            let _ = backend.release_all_inputs().await;
            if let Err(move_err) = move_result {
                return Err(move_err);
            }
            return Err(release_err);
        }
    }

    let moved = move_result?;
    Ok(emitted.saturating_add(moved))
}

/// Namespace for safe, interruptible text-typing guards.
pub struct TypingGuard;

/// Splits `text` into bounded, UTF-8-safe interruptible chunks.
///
/// When `enable_period_guard` is true, consecutive ASCII spaces are isolated so no
/// single chunk ever contains `"  "`, preventing OS double-space-to-period substitution
/// while typing code or shell commands.
pub fn segment_text_for_safe_typing(
    text: &str,
    enable_period_guard: bool,
    max_chunk_chars: usize,
) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let limit = max_chunk_chars.max(1);
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut current_chars = 0usize;
    let mut prev_was_space = false;

    for ch in text.chars() {
        let should_break_for_space = enable_period_guard && ch == ' ' && prev_was_space;
        if current_chars > 0 && (current_chars >= limit || should_break_for_space) {
            chunks.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        current.push(ch);
        current_chars += 1;
        prev_was_space = ch == ' ';
    }

    if !current.is_empty() {
        chunks.push(current);
    }

    chunks
}

/// Returns the inter-chunk delay in milliseconds to keep OS text substitution disabled
/// and provide natural preemption checkpoints.
pub fn typing_chunk_interval_ms(chunk: &str) -> u64 {
    if chunk.is_empty() {
        return 0;
    }
    if chunk.chars().all(|c| c == ' ') {
        return 120;
    }
    let len = chunk.chars().count() as u64;
    (12 + len.min(24) * 2).clamp(12, 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::GuardState;
    use crate::backends::mock::{MockBackend, MockFaultMode};
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    fn make_permit(guard: Arc<GuardState>) -> InputPermit {
        InputPermit {
            expected_gen: guard.current_gen(),
            guard,
            expires_at_ms: u64::MAX,
            cancel: CancellationToken::new(),
        }
    }

    fn project_progress(from: [f32; 2], to: [f32; 2], step: &MotionStep) -> f64 {
        let dx = f64::from(to[0] - from[0]);
        let dy = f64::from(to[1] - from[1]);
        let len_sq = dx * dx + dy * dy;
        ((f64::from(step.x - from[0]) * dx) + (f64::from(step.y - from[1]) * dy)) / len_sq
    }

    #[test]
    fn trajectories_are_monotonic_and_exact_for_standard_curves() {
        let from = [100.0, 200.0];
        let to = [740.0, 560.0];
        for curve in [
            PointerCurveKind::Linear,
            PointerCurveKind::MinimumJerk,
            PointerCurveKind::SystemAccel,
        ] {
            let profile = PointerMotionProfile {
                curve,
                duration_ms: 200,
                sample_hz: 120,
                arc_curvature: 0.0,
                overshoot_ratio: 0.0,
                jitter_px: 0.0,
                ..Default::default()
            };
            let steps = plan_pointer_trajectory(from, to, &profile);
            assert!(steps.len() >= 2, "curve={curve:?} should produce multiple steps");

            let mut prev = 0.0;
            for step in &steps {
                let p = project_progress(from, to, step);
                assert!(
                    p + 1e-5 >= prev,
                    "curve={curve:?} not monotonic: prev={prev}, curr={p}"
                );
                prev = p;
            }

            let last = steps.last().unwrap();
            assert_eq!(last.x, to[0]);
            assert_eq!(last.y, to[1]);

            let sum_dx: f32 = steps.iter().map(|s| s.dx).sum();
            let sum_dy: f32 = steps.iter().map(|s| s.dy).sum();
            assert!((sum_dx - (to[0] - from[0])).abs() < 1e-3);
            assert!((sum_dy - (to[1] - from[1])).abs() < 1e-3);
        }
    }

    #[test]
    fn instant_and_edge_inputs_behave_safely() {
        let instant = PointerMotionProfile {
            curve: PointerCurveKind::Instant,
            ..Default::default()
        };
        let steps = plan_pointer_trajectory([10.0, 20.0], [500.0, 400.0], &instant);
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].x, 500.0);
        assert_eq!(steps[0].y, 400.0);
        assert_eq!(steps[0].dx, 490.0);
        assert_eq!(steps[0].dy, 380.0);
        assert_eq!(steps[0].dt_us, 0);

        // Within deadzone snaps in one step.
        let normal = PointerMotionProfile {
            deadzone_px: 2.0,
            ..Default::default()
        };
        let tiny = plan_pointer_trajectory([10.0, 10.0], [11.0, 10.5], &normal);
        assert_eq!(tiny.len(), 1);
        assert_eq!(tiny[0].x, 11.0);
        assert_eq!(tiny[0].y, 10.5);

        // Non-finite inputs return empty slice.
        assert!(plan_pointer_trajectory([f32::NAN, 0.0], [10.0, 10.0], &normal).is_empty());
        assert!(plan_pointer_trajectory([0.0, 0.0], [f32::INFINITY, 10.0], &normal).is_empty());

        // Zero or huge speed multipliers remain finite and bounded.
        let zero_speed = PointerMotionProfile {
            speed_multiplier: 0.0,
            ..Default::default()
        };
        let huge_speed = PointerMotionProfile {
            speed_multiplier: 1e9,
            ..Default::default()
        };
        assert!(!plan_pointer_trajectory([0.0, 0.0], [400.0, 300.0], &zero_speed).is_empty());
        assert!(!plan_pointer_trajectory([0.0, 0.0], [400.0, 300.0], &huge_speed).is_empty());
    }

    #[test]
    fn speed_multiplier_scales_total_duration() {
        let slow = PointerMotionProfile {
            curve: PointerCurveKind::MinimumJerk,
            duration_ms: 240,
            speed_multiplier: 0.5,
            sample_hz: 120,
            ..Default::default()
        };
        let fast = PointerMotionProfile {
            speed_multiplier: 2.0,
            ..slow.clone()
        };
        let slow_ms: u64 = plan_pointer_trajectory([0.0, 0.0], [600.0, 0.0], &slow)
            .iter()
            .map(|s| s.dt_us)
            .sum();
        let fast_ms: u64 = plan_pointer_trajectory([0.0, 0.0], [600.0, 0.0], &fast)
            .iter()
            .map(|s| s.dt_us)
            .sum();
        assert!(fast_ms * 3 < slow_ms, "fast={fast_ms}us slow={slow_ms}us");
    }

    #[test]
    fn system_accel_supports_arc_overshoot_and_damping() {
        let from = [0.0, 0.0];
        let to = [800.0, 0.0];

        let curved = PointerMotionProfile {
            curve: PointerCurveKind::SystemAccel,
            duration_ms: 220,
            arc_curvature: 0.2,
            overshoot_ratio: 0.0,
            ..Default::default()
        };
        let curved_steps = plan_pointer_trajectory(from, to, &curved);
        let max_abs_y = curved_steps
            .iter()
            .map(|s| s.y.abs())
            .fold(0.0f32, f32::max);
        assert!(max_abs_y > 20.0, "expected deterministic lateral arc, got {max_abs_y}");
        assert_eq!(curved_steps.last().unwrap().y, 0.0);

        let light_damp = PointerMotionProfile {
            curve: PointerCurveKind::SystemAccel,
            duration_ms: 220,
            overshoot_ratio: 0.2,
            damping_ratio: 0.35,
            ..Default::default()
        };
        let heavy_damp = PointerMotionProfile {
            damping_ratio: 1.8,
            ..light_damp.clone()
        };
        let max_x_light = plan_pointer_trajectory(from, to, &light_damp)
            .iter()
            .map(|s| s.x)
            .fold(0.0f32, f32::max);
        let max_x_heavy = plan_pointer_trajectory(from, to, &heavy_damp)
            .iter()
            .map(|s| s.x)
            .fold(0.0f32, f32::max);
        assert!(max_x_light > to[0], "expected overshoot > {}, got {max_x_light}", to[0]);
        assert!(
            max_x_light > max_x_heavy,
            "higher damping should reduce overshoot: light={max_x_light} heavy={max_x_heavy}"
        );
    }

    #[tokio::test]
    async fn interpolated_move_respects_relative_hid_and_preempts_mid_flight() {
        let backend = MockBackend::new(MockFaultMode::None);
        let guard = Arc::new(GuardState::new());
        let permit = make_permit(Arc::clone(&guard));
        let profile = PointerMotionProfile {
            curve: PointerCurveKind::Linear,
            backend: InputBackendKind::RelativeHid,
            duration_ms: 30,
            sample_hz: 200,
            settle_dwell_ms: 5,
            ..Default::default()
        };
        let emitted =
            execute_interpolated_move(&backend, [10.0, 20.0], [110.0, 70.0], &profile, &permit)
                .await
                .unwrap();
        assert!(emitted >= 2);
        let ops = backend.emitted_inputs();
        assert!(ops.iter().all(|op| matches!(op, InputOp::MoveMouseRelative { .. })));

        // Mid-flight preemption should abort quickly.
        let backend2 = MockBackend::new(MockFaultMode::None);
        let guard2 = Arc::new(GuardState::new());
        let permit2 = make_permit(Arc::clone(&guard2));
        let long_profile = PointerMotionProfile {
            curve: PointerCurveKind::MinimumJerk,
            duration_ms: 1000,
            sample_hz: 120,
            settle_dwell_ms: 50,
            ..Default::default()
        };
        let preempt_task = tokio::spawn({
            let g = Arc::clone(&guard2);
            async move {
                tokio::time::sleep(Duration::from_millis(25)).await;
                g.trigger_preempt();
            }
        });
        let started = std::time::Instant::now();
        let res = execute_interpolated_move(
            &backend2,
            [0.0, 0.0],
            [900.0, 500.0],
            &long_profile,
            &permit2,
        )
        .await;
        let elapsed = started.elapsed();
        preempt_task.await.unwrap();
        assert!(res.is_err());
        assert!(
            elapsed < Duration::from_millis(200),
            "preemption took too long: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn interpolated_drag_releases_button_on_success_and_preemption() {
        let backend = MockBackend::new(MockFaultMode::None);
        let guard = Arc::new(GuardState::new());
        let permit = make_permit(Arc::clone(&guard));
        let profile = PointerMotionProfile {
            curve: PointerCurveKind::Linear,
            duration_ms: 20,
            sample_hz: 100,
            settle_dwell_ms: 0,
            ..Default::default()
        };
        execute_interpolated_drag(
            &backend,
            [50.0, 50.0],
            [200.0, 150.0],
            MouseButton::Left,
            &profile,
            &permit,
        )
        .await
        .unwrap();
        let ops = backend.emitted_inputs();
        assert!(matches!(ops[1], InputOp::MouseDown { button: MouseButton::Left, .. }));
        assert!(matches!(ops.last().unwrap(), InputOp::MouseUp { button: MouseButton::Left, .. }));

        // Preemption during drag must fall back to release_all_inputs().
        let backend2 = MockBackend::new(MockFaultMode::None);
        let guard2 = Arc::new(GuardState::new());
        let permit2 = make_permit(Arc::clone(&guard2));
        let long_profile = PointerMotionProfile {
            curve: PointerCurveKind::MinimumJerk,
            duration_ms: 800,
            sample_hz: 100,
            settle_dwell_ms: 0,
            ..Default::default()
        };
        tokio::spawn({
            let g = Arc::clone(&guard2);
            async move {
                tokio::time::sleep(Duration::from_millis(25)).await;
                g.trigger_preempt();
            }
        });
        let res = execute_interpolated_drag(
            &backend2,
            [0.0, 0.0],
            [500.0, 300.0],
            MouseButton::Left,
            &long_profile,
            &permit2,
        )
        .await;
        assert!(res.is_err());
        assert_eq!(backend2.released_count(), 1);
    }

    #[test]
    fn typing_guard_isolates_double_spaces_and_preserves_utf8() {
        let guarded = segment_text_for_safe_typing("echo a  b   c", true, 32);
        assert_eq!(guarded.concat(), "echo a  b   c");
        assert!(guarded.iter().all(|chunk| !chunk.contains("  ")));

        let unguarded = segment_text_for_safe_typing("a  b", false, 32);
        assert_eq!(unguarded, vec!["a  b"]);

        let utf8 = "你好🦀world  !";
        let chunks = segment_text_for_safe_typing(utf8, true, 3);
        assert_eq!(chunks.concat(), utf8);
        assert!(chunks.iter().all(|c| c.chars().count() <= 3));
        assert!(chunks.iter().all(|c| !c.contains("  ")));

        assert_eq!(typing_chunk_interval_ms(""), 0);
        assert!(typing_chunk_interval_ms(" ") > typing_chunk_interval_ms("abc"));
        assert!(segment_text_for_safe_typing("", true, 8).is_empty());
    }
}
