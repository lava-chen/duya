//! Windows 11 platform backend architecture and honest capability stub.
//!
//! Pure-Rust UIPI elevation checks, injected-event flag filtering, overlay style
//! constants, and UTF-16 surrogate-pair-safe typing chunks compile cleanly across
//! all platforms while native Win32 bindings are gated behind `#[cfg(target_os = "windows")]`.

use std::sync::Arc;

use anyhow::anyhow;
use async_trait::async_trait;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::protocol::{CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, PlatformCapabilities};

/// Windows mandatory integrity levels ordered from least to most privileged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum IntegrityLevel {
    Untrusted = 0,
    Low = 1,
    Medium = 2,
    MediumPlus = 3,
    High = 4,
    System = 5,
}

/// Classification produced by [`WindowsUipiGuard`] for a target window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UipiDecision {
    Allowed,
    RequiresUiAccess,
    RequiresElevatedHelper { target_level: IntegrityLevel },
}

/// Evaluates whether the current process can inject input into a target integrity level
/// under Windows User Interface Privilege Isolation (UIPI).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowsUipiGuard {
    process_level: IntegrityLevel,
    has_ui_access: bool,
}

impl WindowsUipiGuard {
    pub fn new(process_level: IntegrityLevel, has_ui_access: bool) -> Self {
        Self {
            process_level,
            has_ui_access,
        }
    }

    pub fn evaluate_target(&self, target_level: IntegrityLevel) -> UipiDecision {
        if target_level <= self.process_level {
            return UipiDecision::Allowed;
        }
        if target_level == IntegrityLevel::System {
            return UipiDecision::RequiresElevatedHelper { target_level };
        }
        if self.has_ui_access {
            UipiDecision::Allowed
        } else if target_level <= IntegrityLevel::High {
            UipiDecision::RequiresUiAccess
        } else {
            UipiDecision::RequiresElevatedHelper { target_level }
        }
    }

    pub fn is_elevation_blocked(&self, target_level: IntegrityLevel) -> bool {
        !matches!(self.evaluate_target(target_level), UipiDecision::Allowed)
    }
}

/// Low-level Win32 hook flag filter distinguishing physical human input from synthetic events.
pub struct InjectedFlagFilter;

impl InjectedFlagFilter {
    pub const LLMHF_INJECTED: u32 = 0x01;
    pub const LLMHF_LOWER_IL_INJECTED: u32 = 0x02;
    pub const LLKHF_INJECTED: u32 = 0x10;
    pub const LLKHF_LOWER_IL_INJECTED: u32 = 0x02;

    pub fn is_mouse_injected(flags: u32) -> bool {
        (flags & (Self::LLMHF_INJECTED | Self::LLMHF_LOWER_IL_INJECTED)) != 0
    }

    pub fn is_keyboard_injected(flags: u32) -> bool {
        (flags & (Self::LLKHF_INJECTED | Self::LLKHF_LOWER_IL_INJECTED)) != 0
    }

    pub fn is_physical_mouse_event(flags: u32) -> bool {
        !Self::is_mouse_injected(flags)
    }

    pub fn is_physical_keyboard_event(flags: u32) -> bool {
        !Self::is_keyboard_injected(flags)
    }
}

/// Win32 layered overlay window style and hit-testing specification.
pub struct Win32OverlaySpec;

impl Win32OverlaySpec {
    pub const WS_EX_LAYERED: u32 = 0x0008_0000;
    pub const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
    pub const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    pub const WS_EX_TOPMOST: u32 = 0x0000_0008;
    pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;
    pub const HTTRANSPARENT: i32 = -1;
    pub const HTCLIENT: i32 = 1;

    pub fn click_through_ex_style() -> u32 {
        Self::WS_EX_LAYERED
            | Self::WS_EX_TRANSPARENT
            | Self::WS_EX_NOACTIVATE
            | Self::WS_EX_TOPMOST
    }

    pub fn interactive_ex_style() -> u32 {
        Self::WS_EX_LAYERED | Self::WS_EX_NOACTIVATE | Self::WS_EX_TOPMOST
    }

    /// Resolves `WM_NCHITTEST` return value so only active confirm buttons intercept clicks.
    pub fn hit_test(click_through: bool, inside_confirm_button: bool) -> i32 {
        if !click_through && inside_confirm_button {
            Self::HTCLIENT
        } else {
            Self::HTTRANSPARENT
        }
    }
}

const MAX_UTF16_CHUNK_UNITS: usize = 64;

/// Splits `text` into bounded UTF-16 code-unit chunks for `SendInput` (`KEYEVENTF_UNICODE`)
/// without ever splitting a surrogate pair across chunks.
pub fn unicode_type_chunks(text: &str) -> Vec<Vec<u16>> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut current = Vec::new();
    let mut buf = [0u16; 2];

    for ch in text.chars() {
        let encoded = ch.encode_utf16(&mut buf);
        if !current.is_empty() && current.len() + encoded.len() > MAX_UTF16_CHUNK_UNITS {
            chunks.push(std::mem::take(&mut current));
        }
        current.extend_from_slice(encoded);
    }

    if !current.is_empty() {
        chunks.push(current);
    }

    chunks
}

#[derive(Debug, Default)]
pub struct WindowsBackend;

impl WindowsBackend {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl PlatformBackend for WindowsBackend {
    fn name(&self) -> &'static str {
        "windows"
    }

    fn capabilities(&self) -> PlatformCapabilities {
        PlatformCapabilities {
            can_capture_screen: false,
            can_read_ui_tree: false,
            can_read_global_cursor: false,
            can_monitor_physical_input: false,
            can_position_overlay: false,
            coordinate_space: CoordinateSpaceKind::PerDisplayPhysical,
        }
    }

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        Err(anyhow!("windows backend unimplemented in phase 1"))
    }

    async fn capture_frame(&self, _display_id: Option<&str>) -> anyhow::Result<RawFrame> {
        Err(anyhow!("windows backend unimplemented in phase 1"))
    }

    async fn inspect_ui_tree(&self, _max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        Err(anyhow!("windows backend unimplemented in phase 1"))
    }

    async fn emit_input(
        &self,
        _op: InputOp,
        _permit: crate::backend::InputPermit,
    ) -> anyhow::Result<()> {
        Err(anyhow!("windows backend unimplemented in phase 1"))
    }

    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        Ok(())
    }

    fn spawn_preempt_guard(&self, _state: Arc<GuardState>) -> anyhow::Result<()> {
        Err(anyhow!("windows preempt guard unimplemented in phase 1"))
    }

    async fn update_overlay(&self, _cmd: HudUpdateArgs) -> anyhow::Result<()> {
        Err(anyhow!("windows overlay unimplemented in phase 1"))
    }

    async fn clear_overlay(&self) -> anyhow::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn windows_stub_advertises_no_desktop_access() {
        let backend = WindowsBackend::new();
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

    #[test]
    fn uipi_guard_classifies_target_integrity_levels() {
        let medium = WindowsUipiGuard::new(IntegrityLevel::Medium, false);
        assert_eq!(medium.evaluate_target(IntegrityLevel::Low), UipiDecision::Allowed);
        assert_eq!(
            medium.evaluate_target(IntegrityLevel::Medium),
            UipiDecision::Allowed
        );
        assert_eq!(
            medium.evaluate_target(IntegrityLevel::High),
            UipiDecision::RequiresUiAccess
        );
        assert!(medium.is_elevation_blocked(IntegrityLevel::High));
        assert_eq!(
            medium.evaluate_target(IntegrityLevel::System),
            UipiDecision::RequiresElevatedHelper {
                target_level: IntegrityLevel::System
            }
        );

        let ui_access = WindowsUipiGuard::new(IntegrityLevel::Medium, true);
        assert_eq!(
            ui_access.evaluate_target(IntegrityLevel::High),
            UipiDecision::Allowed
        );
        assert!(!ui_access.is_elevation_blocked(IntegrityLevel::High));
        assert!(ui_access.is_elevation_blocked(IntegrityLevel::System));
    }

    #[test]
    fn injected_flag_filter_discriminates_physical_vs_synthetic_events() {
        assert!(InjectedFlagFilter::is_physical_mouse_event(0));
        assert!(InjectedFlagFilter::is_mouse_injected(
            InjectedFlagFilter::LLMHF_INJECTED
        ));
        assert!(InjectedFlagFilter::is_mouse_injected(
            InjectedFlagFilter::LLMHF_LOWER_IL_INJECTED
        ));
        assert!(!InjectedFlagFilter::is_physical_mouse_event(
            InjectedFlagFilter::LLMHF_INJECTED
        ));

        assert!(InjectedFlagFilter::is_physical_keyboard_event(0));
        assert!(InjectedFlagFilter::is_keyboard_injected(
            InjectedFlagFilter::LLKHF_INJECTED
        ));
        assert!(InjectedFlagFilter::is_keyboard_injected(
            InjectedFlagFilter::LLKHF_LOWER_IL_INJECTED
        ));
        assert!(!InjectedFlagFilter::is_physical_keyboard_event(
            InjectedFlagFilter::LLKHF_INJECTED
        ));
    }

    #[test]
    fn overlay_spec_handles_styles_and_hit_testing() {
        let click_through = Win32OverlaySpec::click_through_ex_style();
        assert_ne!(click_through & Win32OverlaySpec::WS_EX_TRANSPARENT, 0);
        assert_ne!(click_through & Win32OverlaySpec::WS_EX_NOACTIVATE, 0);
        assert_ne!(click_through & Win32OverlaySpec::WS_EX_LAYERED, 0);
        assert_ne!(click_through & Win32OverlaySpec::WS_EX_TOPMOST, 0);
        assert_eq!(
            Win32OverlaySpec::interactive_ex_style() & Win32OverlaySpec::WS_EX_TRANSPARENT,
            0
        );
        assert_eq!(Win32OverlaySpec::WDA_EXCLUDEFROMCAPTURE, 0x11);
        assert_eq!(
            Win32OverlaySpec::hit_test(true, true),
            Win32OverlaySpec::HTTRANSPARENT
        );
        assert_eq!(
            Win32OverlaySpec::hit_test(false, false),
            Win32OverlaySpec::HTTRANSPARENT
        );
        assert_eq!(
            Win32OverlaySpec::hit_test(false, true),
            Win32OverlaySpec::HTCLIENT
        );
    }

    #[test]
    fn unicode_type_chunks_preserve_surrogate_pairs() {
        assert!(unicode_type_chunks("").is_empty());

        // Construct text that crosses the 64-unit boundary right at a surrogate pair.
        let mut text = "a".repeat(63);
        text.push('🦀');
        text.push('𝄞');
        text.push_str("end");

        let chunks = unicode_type_chunks(&text);
        assert!(chunks.len() >= 2);
        assert_eq!(chunks[0].len(), 63, "surrogate pair must not be split");
        assert!(chunks.iter().all(|c| c.len() <= MAX_UTF16_CHUNK_UNITS));

        let round_trip: String = chunks
            .iter()
            .map(|c| String::from_utf16(c).expect("each chunk must be valid UTF-16"))
            .collect();
        assert_eq!(round_trip, text);
    }
}
