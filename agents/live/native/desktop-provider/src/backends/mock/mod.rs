//! Deterministic in-memory `PlatformBackend` for unit and real-Kernel E2E tests.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::protocol::{
    CompactUiNode, CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, OverlayAnnotationOp,
    PhysicalConfirmRequest, PhysicalConfirmResult, PlatformCapabilities, VirtualCursorArgs,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockFaultMode {
    None,
    DelayMs(u64),
    FailAfterInput,
}

#[derive(Debug)]
struct MockState {
    displays: Vec<DisplayInfo>,
    capabilities: PlatformCapabilities,
    ui_tree: UiTreeSnapshot,
    frame: RawFrame,
    emitted_inputs: Vec<InputOp>,
    hud_history: Vec<HudUpdateArgs>,
    virtual_cursors: Vec<VirtualCursorArgs>,
    annotations: Vec<OverlayAnnotationOp>,
    capture_excluded: bool,
    confirm_result: (bool, bool),
    released_count: u32,
    release_stalled: bool,
    fault_mode: MockFaultMode,
}

#[derive(Debug, Clone)]
pub struct MockBackend {
    inner: Arc<Mutex<MockState>>,
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::new(MockFaultMode::None)
    }
}

impl MockBackend {
    pub fn new(fault_mode: MockFaultMode) -> Self {
        let width = 128u32;
        let height = 72u32;
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                rgba.push((x % 255) as u8);
                rgba.push((y % 255) as u8);
                rgba.push(42);
                rgba.push(255);
            }
        }
        let now_us = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64;

        let ui_tree = UiTreeSnapshot {
            ui_epoch: 1,
            active_app_id: Some("org.example.MockApp".into()),
            active_window_title: Some("Mock Workspace".into()),
            cursor_logical_xy: Some([320.0, 240.0]),
            elements: vec![
                CompactUiNode {
                    element_id: "btn_ok".into(),
                    role: "push_button".into(),
                    name: "OK".into(),
                    states: vec!["enabled".into()],
                    logical_bbox: [100, 100, 120, 40],
                    sensitive: false,
                },
                CompactUiNode {
                    element_id: "txt_password".into(),
                    role: "password_text".into(),
                    name: "Password".into(),
                    states: vec!["editable".into()],
                    logical_bbox: [100, 160, 200, 32],
                    sensitive: true,
                },
            ],
        };

        Self {
            inner: Arc::new(Mutex::new(MockState {
                displays: vec![DisplayInfo {
                    display_id: "mock-primary".into(),
                    origin_logical_xy: [0, 0],
                    logical_size: [1920, 1080],
                    physical_size: [1920, 1080],
                    scale_factor: 1.0,
                    primary: true,
                }],
                capabilities: PlatformCapabilities {
                    can_capture_screen: true,
                    can_read_ui_tree: true,
                    can_read_global_cursor: true,
                    can_monitor_physical_input: true,
                    can_position_overlay: true,
                    coordinate_space: CoordinateSpaceKind::UnifiedLogical,
                },
                ui_tree,
                frame: RawFrame {
                    width,
                    height,
                    rgba,
                    captured_at_us: now_us,
                    display_id: "mock-primary".into(),
                },
                emitted_inputs: Vec::new(),
                hud_history: Vec::new(),
                virtual_cursors: Vec::new(),
                annotations: Vec::new(),
                capture_excluded: false,
                confirm_result: (false, false),
                released_count: 0,
                release_stalled: false,
                fault_mode,
            })),
        }
    }

    pub fn set_displays(&self, displays: Vec<DisplayInfo>) {
        self.inner.lock().unwrap().displays = displays;
    }

    pub fn set_confirm_result(&self, approved: bool, physical_click_verified: bool) {
        self.inner.lock().unwrap().confirm_result = (approved, physical_click_verified);
    }

    pub fn virtual_cursors(&self) -> Vec<VirtualCursorArgs> {
        self.inner.lock().unwrap().virtual_cursors.clone()
    }

    pub fn annotations(&self) -> Vec<OverlayAnnotationOp> {
        self.inner.lock().unwrap().annotations.clone()
    }

    pub fn capture_excluded(&self) -> bool {
        self.inner.lock().unwrap().capture_excluded
    }

    pub fn set_ui_tree(&self, snapshot: UiTreeSnapshot) {
        self.inner.lock().unwrap().ui_tree = snapshot;
    }

    pub fn set_capabilities(&self, caps: PlatformCapabilities) {
        self.inner.lock().unwrap().capabilities = caps;
    }

    pub fn set_fault_mode(&self, mode: MockFaultMode) {
        self.inner.lock().unwrap().fault_mode = mode;
    }

    pub fn emitted_inputs(&self) -> Vec<InputOp> {
        self.inner.lock().unwrap().emitted_inputs.clone()
    }

    pub fn hud_history(&self) -> Vec<HudUpdateArgs> {
        self.inner.lock().unwrap().hud_history.clone()
    }

    pub fn set_release_stalled(&self, stalled: bool) {
        self.inner.lock().unwrap().release_stalled = stalled;
    }

    pub fn released_count(&self) -> u32 {
        self.inner.lock().unwrap().released_count
    }

    pub fn set_element_state(&self, element_id: &str, state: &str, present: bool) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(el) = guard
            .ui_tree
            .elements
            .iter_mut()
            .find(|e| e.element_id == element_id)
        {
            if present {
                if !el.states.iter().any(|s| s == state) {
                    el.states.push(state.to_string());
                }
            } else {
                el.states.retain(|s| s != state);
            }
            guard.ui_tree.ui_epoch += 1;
        }
    }

    pub fn parse_fault_mode(raw: &str) -> anyhow::Result<MockFaultMode> {
        if raw.is_empty() || raw == "none" {
            return Ok(MockFaultMode::None);
        }
        if raw == "fail-after-input" {
            return Ok(MockFaultMode::FailAfterInput);
        }
        if let Some(ms_str) = raw.strip_prefix("delay-ms=") {
            let ms: u64 = ms_str.parse()?;
            return Ok(MockFaultMode::DelayMs(ms));
        }
        anyhow::bail!("unknown mock fault mode: {raw}")
    }

    pub fn summarize_state(&self) -> HashMap<&'static str, usize> {
        let g = self.inner.lock().unwrap();
        HashMap::from([
            ("inputs", g.emitted_inputs.len()),
            ("hud_updates", g.hud_history.len()),
            ("released", g.released_count as usize),
        ])
    }
}

#[async_trait]
impl PlatformBackend for MockBackend {
    fn name(&self) -> &'static str {
        "mock"
    }

    fn capabilities(&self) -> PlatformCapabilities {
        self.inner.lock().unwrap().capabilities.clone()
    }

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        Ok(self.inner.lock().unwrap().displays.clone())
    }

    async fn capture_frame(&self, display_id: Option<&str>) -> anyhow::Result<RawFrame> {
        let mut guard = self.inner.lock().unwrap();
        let display_idx = display_id
            .and_then(|id| guard.displays.iter().position(|d| d.display_id == id))
            .unwrap_or(0);
        let mut frame = guard.frame.clone();
        if display_idx > 0 {
            let tint = ((display_idx * 73) % 200) as u8;
            for px in frame.rgba.chunks_exact_mut(4) {
                px[0] = px[0].wrapping_add(tint);
                px[2] = px[2].wrapping_add(tint.wrapping_mul(2));
            }
        }
        if let Some(id) = display_id {
            frame.display_id = id.to_string();
        } else if let Some(primary) = guard.displays.iter().find(|d| d.primary) {
            frame.display_id = primary.display_id.clone();
        }
        guard.frame.captured_at_us += 16_667;
        frame.captured_at_us = guard.frame.captured_at_us;
        Ok(frame)
    }

    async fn capture_all_displays(&self) -> anyhow::Result<Vec<RawFrame>> {
        let mut guard = self.inner.lock().unwrap();
        guard.frame.captured_at_us += 16_667;
        let captured_at_us = guard.frame.captured_at_us;
        let displays = guard.displays.clone();
        let mut frames = Vec::with_capacity(displays.len());
        for (idx, disp) in displays.iter().enumerate() {
            let mut rgba = guard.frame.rgba.clone();
            if idx > 0 {
                let tint = ((idx * 73) % 200) as u8;
                for px in rgba.chunks_exact_mut(4) {
                    px[0] = px[0].wrapping_add(tint);
                    px[2] = px[2].wrapping_add(tint.wrapping_mul(2));
                }
            }
            frames.push(RawFrame {
                width: guard.frame.width,
                height: guard.frame.height,
                rgba,
                captured_at_us,
                display_id: disp.display_id.clone(),
            });
        }
        Ok(frames)
    }

    async fn inspect_ui_tree(&self, max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        let guard = self.inner.lock().unwrap();
        let mut snap = guard.ui_tree.clone();
        snap.elements.truncate(max_nodes);
        Ok(snap)
    }

    async fn emit_input(
        &self,
        op: InputOp,
        permit: crate::backend::InputPermit,
    ) -> anyhow::Result<()> {
        permit.check()?;
        let fault = {
            let mut guard = self.inner.lock().unwrap();
            if let InputOp::MoveMouse { x, y, .. } = &op {
                guard.ui_tree.cursor_logical_xy = Some([*x as f32, *y as f32]);
            } else if let InputOp::Click { x, y, .. } = &op {
                guard.ui_tree.cursor_logical_xy = Some([*x as f32, *y as f32]);
            }
            guard.emitted_inputs.push(op);
            guard.fault_mode.clone()
        };

        match fault {
            MockFaultMode::None => Ok(()),
            MockFaultMode::DelayMs(ms) => {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                Ok(())
            }
            MockFaultMode::FailAfterInput => {
                anyhow::bail!("injected fault after real OS input emission")
            }
        }
    }

    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        if self.inner.lock().unwrap().release_stalled {
            std::future::pending::<()>().await;
        }
        self.inner.lock().unwrap().released_count += 1;
        Ok(())
    }

    fn spawn_preempt_guard(&self, _state: Arc<GuardState>) -> anyhow::Result<()> {
        Ok(())
    }

    async fn update_overlay(&self, cmd: HudUpdateArgs) -> anyhow::Result<()> {
        self.inner.lock().unwrap().hud_history.push(cmd);
        Ok(())
    }

    async fn clear_overlay(&self) -> anyhow::Result<()> {
        let mut guard = self.inner.lock().unwrap();
        guard.hud_history.clear();
        guard.virtual_cursors.clear();
        guard.annotations.clear();
        Ok(())
    }

    async fn set_overlay_capture_excluded(&self, excluded: bool) -> anyhow::Result<()> {
        self.inner.lock().unwrap().capture_excluded = excluded;
        Ok(())
    }

    async fn update_virtual_cursor(&self, cmd: VirtualCursorArgs) -> anyhow::Result<()> {
        self.inner.lock().unwrap().virtual_cursors.push(cmd);
        Ok(())
    }

    async fn push_overlay_annotation(
        &self,
        _session_id: &str,
        op: OverlayAnnotationOp,
    ) -> anyhow::Result<()> {
        self.inner.lock().unwrap().annotations.push(op);
        Ok(())
    }

    async fn request_physical_confirm(
        &self,
        req: PhysicalConfirmRequest,
    ) -> anyhow::Result<PhysicalConfirmResult> {
        let (approved, physical_click_verified) = self.inner.lock().unwrap().confirm_result;
        let nonce = physical_click_verified.then(|| format!("mock_nonce_{}", req.confirm_id));
        Ok(PhysicalConfirmResult {
            confirm_id: req.confirm_id,
            approved,
            physical_click_verified,
            nonce,
        })
    }
}
