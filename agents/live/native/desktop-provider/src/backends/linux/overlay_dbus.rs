#![allow(clippy::too_many_arguments)]

//! Session-bus D-Bus bridge to `agents/live/extensions/gnome-duya-overlay`.

use std::sync::Arc;

use futures_util::StreamExt;
use tracing::{debug, warn};
use zbus::proxy;

use crate::backend::GuardState;
use crate::protocol::{HudBadgeState, HudUpdateArgs, PreemptionReason};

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

    #[zbus(signal)]
    fn preempt_triggered(&self, reason: &str) -> zbus::Result<()>;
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
