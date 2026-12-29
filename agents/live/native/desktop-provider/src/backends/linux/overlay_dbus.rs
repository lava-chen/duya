#![allow(clippy::too_many_arguments)]

//! Session-bus D-Bus bridge to `agents/live/extensions/gnome-duya-overlay`.

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use rand::RngCore;
use tracing::{debug, warn};
use zbus::proxy;

use crate::backend::GuardState;
use crate::protocol::{
    HudBadgeState, HudUpdateArgs, OverlayAnnotationOp, OverlayShapeKind, PhysicalConfirmRequest,
    PhysicalConfirmResult, PreemptionReason, StreamPhase, VirtualCursorArgs, VirtualCursorState,
};

#[allow(clippy::too_many_arguments)]
#[proxy(
    interface = "dev.duya.LiveOverlay",
    default_service = "dev.duya.LiveOverlay",
    default_path = "/dev/duya/LiveOverlay"
)]
trait LiveOverlay {
    fn show_highlight(
        &self,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        label: &str,
        color_hex: &str,
        ttl_ms: u32,
    ) -> zbus::Result<()>;

    fn show_ink_text(&self, x: i32, y: i32, text: &str, ttl_ms: u32) -> zbus::Result<()>;

    fn set_status_badge(&self, state: &str, detail: &str) -> zbus::Result<()>;

    fn set_capture_hidden(&self, hidden: bool) -> zbus::Result<()>;

    fn clear(&self) -> zbus::Result<()>;

    fn activate_window(&self, app_id: &str) -> zbus::Result<bool>;

    fn draw_annotation(
        &self,
        annotation_id: &str,
        phase: &str,
        shape: &str,
        points_json: &str,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        label: &str,
        color_hex: &str,
        ttl_ms: u32,
        dismissible: bool,
    ) -> zbus::Result<()>;

    fn set_virtual_cursor(
        &self,
        state: &str,
        x: f64,
        y: f64,
        trail_json: &str,
        visible: bool,
    ) -> zbus::Result<()>;

    fn show_confirm_card(
        &self,
        confirm_id: &str,
        title: &str,
        summary: &str,
        x: i32,
        y: i32,
        nonce: &str,
    ) -> zbus::Result<()>;

    #[zbus(signal)]
    fn preempt_triggered(&self, reason: &str) -> zbus::Result<()>;

    #[zbus(signal)]
    fn confirm_result(&self, confirm_id: &str, approved: bool, nonce: &str) -> zbus::Result<()>;
}

pub async fn update_overlay_dbus(cmd: &HudUpdateArgs) -> anyhow::Result<()> {
    let conn = zbus::Connection::session().await?;
    let proxy = LiveOverlayProxy::new(&conn).await?;

    let state_str = match cmd.badge {
        HudBadgeState::Listening => "listening",
        HudBadgeState::Idle => "idle",
        HudBadgeState::Acting => "acting",
        HudBadgeState::AwaitingTrap => "awaiting_trap",
        HudBadgeState::Preempted => "preempted",
    };
    let detail = cmd.detail.as_deref().unwrap_or("");
    proxy.set_status_badge(state_str, detail).await?;

    if let Some([x, y, w, h]) = cmd.highlight_box {
        let label = cmd.ink_text.as_deref().unwrap_or("");
        let color = cmd.color_hex.as_deref().unwrap_or("#3fb950");
        let ttl = cmd.ttl_ms.unwrap_or(2500);
        proxy
            .show_highlight(x, y, w, h, label, color, ttl)
            .await?;
    } else if let Some(text) = cmd.ink_text.as_deref() {
        let [ix, iy] = cmd.ink_xy.unwrap_or([48, 96]);
        let ttl = cmd.ttl_ms.unwrap_or(5000);
        proxy.show_ink_text(ix, iy, text, ttl).await?;
    }
    Ok(())
}

pub async fn clear_overlay_dbus() -> anyhow::Result<()> {
    let conn = zbus::Connection::session().await?;
    let proxy = LiveOverlayProxy::new(&conn).await?;
    proxy.clear().await?;
    Ok(())
}

pub async fn set_capture_hidden_dbus(hidden: bool) -> anyhow::Result<()> {
    let conn = zbus::Connection::session().await?;
    let proxy = LiveOverlayProxy::new(&conn).await?;
    proxy.set_capture_hidden(hidden).await?;
    Ok(())
}

pub async fn draw_annotation_dbus(op: &OverlayAnnotationOp) -> anyhow::Result<()> {
    let conn = zbus::Connection::session().await?;
    let proxy = LiveOverlayProxy::new(&conn).await?;

    let phase = match op.phase {
        StreamPhase::Begin => "begin",
        StreamPhase::Delta => "delta",
        StreamPhase::Ready => "ready",
    };
    let shape = match op.shape {
        OverlayShapeKind::Rect => "rect",
        OverlayShapeKind::Ring => "ring",
        OverlayShapeKind::Arrow => "arrow",
        OverlayShapeKind::Trail => "trail",
        OverlayShapeKind::Label => "label",
        OverlayShapeKind::GuideCallout => "guide_callout",
    };
    let points_json = serde_json::to_string(&op.points)?;
    let [x, y, w, h] = op.bbox.unwrap_or([0, 0, 0, 0]);
    let label = op.label.as_deref().unwrap_or("");
    let color = op.color_hex.as_deref().unwrap_or("#58a6ff");
    let ttl = op.ttl_ms.unwrap_or(0);

    proxy
        .draw_annotation(
            &op.annotation_id,
            phase,
            shape,
            &points_json,
            x,
            y,
            w,
            h,
            label,
            color,
            ttl,
            op.dismissible,
        )
        .await?;
    Ok(())
}

pub async fn set_virtual_cursor_dbus(cmd: &VirtualCursorArgs) -> anyhow::Result<()> {
    let conn = zbus::Connection::session().await?;
    let proxy = LiveOverlayProxy::new(&conn).await?;

    let state = match cmd.state {
        VirtualCursorState::Listening => "listening",
        VirtualCursorState::Thinking => "thinking",
        VirtualCursorState::Acting => "acting",
        VirtualCursorState::Paused => "paused",
        VirtualCursorState::Preempted => "preempted",
        VirtualCursorState::AwaitingConfirm => "awaiting_confirm",
        VirtualCursorState::Idle => "idle",
    };
    let trail_json = serde_json::to_string(&cmd.trail)?;
    proxy
        .set_virtual_cursor(state, f64::from(cmd.x), f64::from(cmd.y), &trail_json, cmd.visible)
        .await?;
    Ok(())
}

fn generate_nonce_hex() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn fail_closed_confirm(confirm_id: &str) -> PhysicalConfirmResult {
    PhysicalConfirmResult {
        confirm_id: confirm_id.to_string(),
        approved: false,
        physical_click_verified: false,
        nonce: None,
    }
}

pub async fn request_physical_confirm_dbus(
    req: &PhysicalConfirmRequest,
) -> anyhow::Result<PhysicalConfirmResult> {
    let timeout_ms = req.timeout_ms.unwrap_or(30_000).clamp(1_000, 120_000);
    let conn = match zbus::Connection::session().await {
        Ok(c) => c,
        Err(e) => {
            warn!(error = %e, "session D-Bus unavailable for physical confirm");
            return Ok(fail_closed_confirm(&req.confirm_id));
        }
    };
    let proxy = match LiveOverlayProxy::new(&conn).await {
        Ok(p) => p,
        Err(e) => {
            warn!(error = %e, "LiveOverlay proxy creation failed for physical confirm");
            return Ok(fail_closed_confirm(&req.confirm_id));
        }
    };

    // Subscribe BEFORE invoking show_confirm_card so fast clicks cannot race the match rule.
    let mut stream = match proxy.receive_confirm_result().await {
        Ok(s) => s,
        Err(e) => {
            warn!(error = %e, "failed to subscribe to ConfirmResult signal");
            return Ok(fail_closed_confirm(&req.confirm_id));
        }
    };

    let nonce = generate_nonce_hex();
    let [x, y] = req.anchor_xy.unwrap_or([320, 240]);
    if let Err(e) = proxy
        .show_confirm_card(&req.confirm_id, &req.title, &req.summary, x, y, &nonce)
        .await
    {
        warn!(error = %e, "ShowConfirmCard D-Bus call failed");
        return Ok(fail_closed_confirm(&req.confirm_id));
    }

    let deadline = tokio::time::Instant::now() + Duration::from_millis(u64::from(timeout_ms));
    loop {
        match tokio::time::timeout_at(deadline, stream.next()).await {
            Ok(Some(sig)) => match sig.args() {
                Ok(args) if args.confirm_id == req.confirm_id && args.nonce == nonce => {
                    return Ok(PhysicalConfirmResult {
                        confirm_id: req.confirm_id.clone(),
                        approved: args.approved,
                        physical_click_verified: true,
                        nonce: Some(nonce),
                    });
                }
                Ok(_) => {
                    debug!("ignoring ConfirmResult with mismatched confirm_id or nonce");
                }
                Err(e) => {
                    warn!(error = %e, "failed to decode ConfirmResult signal");
                }
            },
            Ok(None) | Err(_) => {
                return Ok(fail_closed_confirm(&req.confirm_id));
            }
        }
    }
}

pub fn spawn_dbus_preempt_listener(guard: Arc<GuardState>) {
    tokio::spawn(async move {
        let Ok(conn) = zbus::Connection::session().await else {
            debug!("D-Bus session bus unavailable for overlay preempt listener");
            return;
        };
        let Ok(proxy) = LiveOverlayProxy::new(&conn).await else {
            return;
        };
        let Ok(mut stream) = proxy.receive_preempt_triggered().await else {
            return;
        };
        while let Some(sig) = stream.next().await {
            if let Ok(args) = sig.args() {
                let reason = match args.reason {
                    "double_esc" => PreemptionReason::DoubleEsc,
                    _ => PreemptionReason::MouseMove,
                };
                guard.trigger_preempt_with_reason(reason);
            } else {
                warn!("failed to decode D-Bus PreemptTriggered signal");
            }
        }
    });
}
