//! macOS platform backend architecture and honest capability stub.
//!
//! Pure-Rust routing, acceleration curve, and guard state types compile cleanly
//! on all platforms; native CoreGraphics / IOHID / Accessibility bindings are
//! gated behind `#[cfg(target_os = "macos")]` when linked.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::anyhow;
use async_trait::async_trait;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::motion::evaluate_power_law_velocity;
use crate::protocol::{
    CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, InputBackendKind, PlatformCapabilities,
    PointerMotionProfile,
};

/// macOS low-level event injection mechanism chosen per target context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosInputBackendKind {
    CgEvent,
    CgEventPointerLock,
    IoHidPostEvent,
    IoHidManager,
    AxUiElement,
    PostToPid,
}

/// Deterministic selector mapping OS-agnostic hints and target flags to a macOS backend.
pub struct MacosInputBackendSelector;

impl MacosInputBackendSelector {
    pub fn select(
        hint: InputBackendKind,
        target_fullscreen: bool,
        pointer_locked: bool,
        has_pid: bool,
    ) -> MacosInputBackendKind {
        match hint {
            InputBackendKind::SemanticAx => MacosInputBackendKind::AxUiElement,
            InputBackendKind::TargetedPid => {
                if has_pid {
                    MacosInputBackendKind::PostToPid
                } else {
                    MacosInputBackendKind::CgEvent
                }
            }
            InputBackendKind::RelativeHid => {
                if pointer_locked {
                    MacosInputBackendKind::IoHidPostEvent
                } else if target_fullscreen {
                    MacosInputBackendKind::IoHidManager
                } else {
                    MacosInputBackendKind::CgEventPointerLock
                }
            }
            InputBackendKind::Absolute => MacosInputBackendKind::CgEvent,
            InputBackendKind::Auto => {
                if pointer_locked {
                    MacosInputBackendKind::CgEventPointerLock
                } else if target_fullscreen {
                    MacosInputBackendKind::IoHidPostEvent
                } else {
                    MacosInputBackendKind::CgEvent
                }
            }
        }
    }
}

/// RAII tracker that disables macOS double-space-to-period substitution while typing
/// and deterministically restores the prior setting when dropped.
#[derive(Debug)]
pub struct PeriodSubstitutionGuard {
    state: Arc<AtomicBool>,
    previous_enabled: bool,
    restored: bool,
}

impl PeriodSubstitutionGuard {
    /// Captures the current setting, disables period substitution, and returns a guard
    /// that restores the previous value on exit.
    pub fn acquire(state: Arc<AtomicBool>) -> Self {
        let previous_enabled = state.swap(false, Ordering::SeqCst);
        Self {
            state,
            previous_enabled,
            restored: false,
        }
    }

    pub fn previous_enabled(&self) -> bool {
        self.previous_enabled
    }

    /// Explicitly restores the tracked setting before drop.
    pub fn restore(&mut self) {
        if !self.restored {
            self.state.store(self.previous_enabled, Ordering::SeqCst);
            self.restored = true;
        }
    }
}

impl Drop for PeriodSubstitutionGuard {
    fn drop(&mut self) {
        self.restore();
    }
}

/// Computes accelerated pointer speed using an IOHID-inspired power-law curve.
pub fn iohid_accel_curve(velocity: f64, profile: &PointerMotionProfile) -> f64 {
    evaluate_power_law_velocity(velocity, profile)
}

#[derive(Debug, Default)]
pub struct MacosBackend;

impl MacosBackend {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl PlatformBackend for MacosBackend {
    fn name(&self) -> &'static str {
        "macos"
    }

    fn capabilities(&self) -> PlatformCapabilities {
        // Report false honestly until native CoreGraphics / IOHID / AX bindings are linked.
        PlatformCapabilities {
            can_capture_screen: false,
            can_read_ui_tree: false,
            can_read_global_cursor: false,
            can_monitor_physical_input: false,
            can_position_overlay: false,
            coordinate_space: CoordinateSpaceKind::UnifiedLogical,
        }
    }

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        Err(anyhow!("macos native display bindings are not linked"))
    }

    async fn capture_frame(&self, _display_id: Option<&str>) -> anyhow::Result<RawFrame> {
        Err(anyhow!("macos native capture bindings are not linked"))
    }

    async fn inspect_ui_tree(&self, _max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        Err(anyhow!("macos native accessibility bindings are not linked"))
    }

    async fn emit_input(
        &self,
        _op: InputOp,
        _permit: crate::backend::InputPermit,
    ) -> anyhow::Result<()> {
        Err(anyhow!("macos native input bindings are not linked"))
    }

    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        Ok(())
    }

    fn spawn_preempt_guard(&self, _state: Arc<GuardState>) -> anyhow::Result<()> {
        Err(anyhow!("macos native preempt guard bindings are not linked"))
    }

    async fn update_overlay(&self, _cmd: HudUpdateArgs) -> anyhow::Result<()> {
        Err(anyhow!("macos native overlay bindings are not linked"))
    }

    async fn clear_overlay(&self) -> anyhow::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selector_routes_all_hints_and_target_modes() {
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::SemanticAx, false, false, false),
            MacosInputBackendKind::AxUiElement
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::TargetedPid, false, false, true),
            MacosInputBackendKind::PostToPid
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::TargetedPid, false, false, false),
            MacosInputBackendKind::CgEvent
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::RelativeHid, false, true, false),
            MacosInputBackendKind::IoHidPostEvent
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::RelativeHid, true, false, false),
            MacosInputBackendKind::IoHidManager
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::RelativeHid, false, false, false),
            MacosInputBackendKind::CgEventPointerLock
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::Absolute, true, true, true),
            MacosInputBackendKind::CgEvent
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::Auto, false, true, false),
            MacosInputBackendKind::CgEventPointerLock
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::Auto, true, false, false),
            MacosInputBackendKind::IoHidPostEvent
        );
        assert_eq!(
            MacosInputBackendSelector::select(InputBackendKind::Auto, false, false, false),
            MacosInputBackendKind::CgEvent
        );
    }

    #[test]
    fn period_substitution_guard_restores_state_on_drop_and_explicit_restore() {
        let enabled = Arc::new(AtomicBool::new(true));
        {
            let guard = PeriodSubstitutionGuard::acquire(Arc::clone(&enabled));
            assert!(guard.previous_enabled());
            assert!(!enabled.load(Ordering::SeqCst));
        }
        assert!(enabled.load(Ordering::SeqCst));

        let disabled = Arc::new(AtomicBool::new(false));
        {
            let mut guard = PeriodSubstitutionGuard::acquire(Arc::clone(&disabled));
            assert!(!guard.previous_enabled());
            assert!(!disabled.load(Ordering::SeqCst));
            guard.restore();
            assert!(!disabled.load(Ordering::SeqCst));
        }
        assert!(!disabled.load(Ordering::SeqCst));
    }

    #[test]
    fn iohid_accel_curve_is_monotonic_bounded_and_handles_invalid_inputs() {
        let profile = PointerMotionProfile::default();
        assert_eq!(iohid_accel_curve(0.0, &profile), 0.0);
        assert_eq!(iohid_accel_curve(-50.0, &profile), 0.0);
        assert_eq!(iohid_accel_curve(f64::NAN, &profile), 0.0);

        let v1 = iohid_accel_curve(100.0, &profile);
        let v2 = iohid_accel_curve(800.0, &profile);
        let v3 = iohid_accel_curve(10_000.0, &profile);
        assert!(v1 < v2, "expected acceleration: v1={v1}, v2={v2}");
        assert!(v2 <= v3 && v3 <= f64::from(profile.max_velocity_px_s));
    }

    #[tokio::test]
    async fn macos_stub_reports_no_linked_native_capabilities() {
        let backend = MacosBackend::new();
        let caps = backend.capabilities();
        assert!(!caps.can_capture_screen);
        assert!(!caps.can_read_ui_tree);
        assert!(!caps.can_read_global_cursor);
        assert!(!caps.can_monitor_physical_input);
        assert!(!caps.can_position_overlay);
        assert!(backend.list_displays().await.is_err());
        assert!(
            backend
                .spawn_preempt_guard(Arc::new(GuardState::new()))
                .is_err()
        );
    }
}
