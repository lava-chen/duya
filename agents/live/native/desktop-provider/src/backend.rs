//! OS-agnostic `PlatformBackend` trait and physical preemption `GuardState`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use tokio::sync::{Notify, broadcast};

use crate::protocol::{
    ActionNackEvent, CompactUiNode, DisplayInfo, HudUpdateArgs, OverlayAnnotationOp,
    PhysicalConfirmRequest, PhysicalConfirmResult, PlatformCapabilities, PointerMotionProfile,
    PreemptionEvent, PreemptionReason, VirtualCursorArgs,
};

/// Shared lock-free preemption guard updated by OS physical-input listeners.
#[derive(Debug)]
pub struct GuardState {
    pub local_abort_gen: AtomicU64,
    pub display_gen: AtomicU64,
    pub is_agent_acting: AtomicBool,
    takeover_gen: AtomicU64,
    pub abort_notify: Notify,
    preempt_tx: broadcast::Sender<PreemptionEvent>,
    nack_tx: broadcast::Sender<ActionNackEvent>,
}

impl Default for GuardState {
    fn default() -> Self {
        Self::new()
    }
}

impl GuardState {
    pub fn new() -> Self {
        let (preempt_tx, _) = broadcast::channel(64);
        let (nack_tx, _) = broadcast::channel(64);
        Self {
            local_abort_gen: AtomicU64::new(0),
            display_gen: AtomicU64::new(1),
            is_agent_acting: AtomicBool::new(false),
            takeover_gen: AtomicU64::new(u64::MAX),
            abort_notify: Notify::new(),
            preempt_tx,
            nack_tx,
        }
    }

    pub fn current_display_gen(&self) -> u64 {
        self.display_gen.load(Ordering::SeqCst)
    }

    pub fn bump_display_gen(&self) -> u64 {
        self.display_gen.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn broadcast_nack(&self, event: ActionNackEvent) {
        let _ = self.nack_tx.send(event);
    }

    pub fn subscribe_nack(&self) -> broadcast::Receiver<ActionNackEvent> {
        self.nack_tx.subscribe()
    }

    pub fn trigger_preempt(&self) -> u64 {
        self.trigger_preempt_with_reason(PreemptionReason::MouseMove)
    }

    /// Bumps local abort generation, wakes waiting tasks, and broadcasts `PreemptionEvent`.
    pub fn trigger_preempt_with_reason(&self, reason: PreemptionReason) -> u64 {
        let next = self.local_abort_gen.fetch_add(1, Ordering::SeqCst) + 1;
        self.is_agent_acting.store(false, Ordering::SeqCst);
        self.abort_notify.notify_waiters();
        let triggered_at_us = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64;
        let _ = self.preempt_tx.send(PreemptionEvent {
            abort_gen: next,
            reason,
            triggered_at_us,
        });
        next
    }

    pub fn subscribe_preempt(&self) -> broadcast::Receiver<PreemptionEvent> {
        self.preempt_tx.subscribe()
    }

    pub fn current_gen(&self) -> u64 {
        self.local_abort_gen.load(Ordering::SeqCst)
    }

    pub fn set_acting(&self, acting: bool) {
        self.is_agent_acting.store(acting, Ordering::SeqCst);
    }

    // Keep listening between actions of one drive lease, including while
    // the next target is being resolved; observing alone does not arm input.
    pub(crate) fn arm_takeover(&self, generation: u64) {
        self.takeover_gen.store(generation, Ordering::SeqCst);
    }

    pub fn monitors_takeover(&self) -> bool {
        self.takeover_gen.load(Ordering::SeqCst) == self.current_gen()
    }

    pub fn is_acting(&self) -> bool {
        self.is_agent_acting.load(Ordering::SeqCst)
    }
}

/// Raw RGBA capture kept strictly in provider memory (never sent across Kernel UDS).
#[derive(Debug, Clone)]
pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub captured_at_us: u64,
    pub display_id: String,
}

#[derive(Debug, Clone, Default)]
pub struct UiTreeSnapshot {
    pub ui_epoch: u64,
    pub active_app_id: Option<String>,
    pub active_window_title: Option<String>,
    pub cursor_logical_xy: Option<[f32; 2]>,
    pub elements: Vec<CompactUiNode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, PartialEq)]
pub enum InputOp {
    MoveMouse {
        x: i32,
        y: i32,
        display_id: Option<String>,
    },
    MoveMouseRelative {
        dx: f32,
        dy: f32,
    },
    MouseDown {
        x: Option<i32>,
        y: Option<i32>,
        button: MouseButton,
    },
    MouseUp {
        x: Option<i32>,
        y: Option<i32>,
        button: MouseButton,
    },
    KeyDown {
        key: String,
    },
    KeyUp {
        key: String,
    },
    Drag {
        from: [i32; 2],
        to: [i32; 2],
        button: MouseButton,
        motion: Option<PointerMotionProfile>,
    },
    Click {
        x: i32,
        y: i32,
        button: MouseButton,
        count: u8,
    },
    Scroll {
        dx: i32,
        dy: i32,
    },
    TypeText {
        text: String,
    },
    KeyCombo {
        keys: Vec<String>,
    },
    FocusApp {
        app_id: String,
    },
}

/// An emission carries the lease originally checked by the provider, never a
/// generation sampled by a worker after a queue wait. This ticket cannot be
/// constructed by the wire client. Cancellation also follows the request.
#[derive(Clone)]
pub struct InputPermit {
    pub(crate) guard: Arc<GuardState>,
    pub(crate) expected_gen: u64,
    pub(crate) expires_at_ms: u64,
    pub(crate) cancel: tokio_util::sync::CancellationToken,
}

impl InputPermit {
    pub fn check(&self) -> anyhow::Result<()> {
        if self.cancel.is_cancelled()
            || self.guard.current_gen() != self.expected_gen
            || crate::session::SessionManager::now_ms() >= self.expires_at_ms
        {
            anyhow::bail!("desktop input cancelled, preempted or expired");
        }
        Ok(())
    }

    pub(crate) async fn stopped(&self) {
        // Register before checking: Notify::notify_waiters has no saved permit.
        let notified = self.guard.abort_notify.notified();
        if self.check().is_err() {
            return;
        }
        let remaining = self
            .expires_at_ms
            .saturating_sub(crate::session::SessionManager::now_ms());
        tokio::select! {
            _ = notified => {},
            _ = self.cancel.cancelled() => {},
            _ = tokio::time::sleep(std::time::Duration::from_millis(remaining)) => {},
        }
    }
}

#[async_trait]
pub trait PlatformBackend: Send + Sync {
    fn name(&self) -> &'static str;

    fn capabilities(&self) -> PlatformCapabilities;

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>>;

    async fn capture_frame(&self, display_id: Option<&str>) -> anyhow::Result<RawFrame>;

    async fn capture_all_displays(&self) -> anyhow::Result<Vec<RawFrame>> {
        let displays = self.list_displays().await?;
        let mut frames = Vec::with_capacity(displays.len());
        for d in displays {
            if let Ok(frame) = self.capture_frame(Some(&d.display_id)).await {
                frames.push(frame);
            }
        }
        Ok(frames)
    }

    /// Metadata belongs to this exact frame and its pixel coordinate space.
    fn frame_cursor_pixel(&self, _frame: &RawFrame) -> Option<[f64; 2]> {
        None
    }

    async fn inspect_ui_tree(&self, max_nodes: usize) -> anyhow::Result<UiTreeSnapshot>;

    async fn emit_input(&self, op: InputOp, permit: InputPermit) -> anyhow::Result<()>;

    async fn release_all_inputs(&self) -> anyhow::Result<()>;

    fn spawn_preempt_guard(&self, state: Arc<GuardState>) -> anyhow::Result<()>;

    async fn update_overlay(&self, cmd: HudUpdateArgs) -> anyhow::Result<()>;

    async fn clear_overlay(&self) -> anyhow::Result<()>;

    async fn set_overlay_capture_excluded(&self, _excluded: bool) -> anyhow::Result<()> {
        Ok(())
    }

    async fn update_virtual_cursor(&self, _cmd: VirtualCursorArgs) -> anyhow::Result<()> {
        Ok(())
    }

    async fn push_overlay_annotation(
        &self,
        _session_id: &str,
        _op: OverlayAnnotationOp,
    ) -> anyhow::Result<()> {
        Ok(())
    }

    async fn request_physical_confirm(
        &self,
        req: PhysicalConfirmRequest,
    ) -> anyhow::Result<PhysicalConfirmResult> {
        Ok(PhysicalConfirmResult {
            confirm_id: req.confirm_id,
            approved: false,
            physical_click_verified: false,
            nonce: None,
        })
    }
}
