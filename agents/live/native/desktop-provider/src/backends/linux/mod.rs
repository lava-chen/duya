//! GNOME 51 Wayland platform backend integrating Portal, PipeWire, libei (`reis`),
//! physical `evdev` preemption, and GNOME Shell Ink D-Bus overlay.

pub mod eis_input;
pub mod evdev_guard;
pub mod overlay_dbus;
pub mod pipewire_capture;
pub mod portal;
pub mod atspi;
pub mod x11_backend;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use tokio::sync::Mutex;
use tracing::warn;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::protocol::{
    CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, OverlayAnnotationOp, PhysicalConfirmRequest,
    PhysicalConfirmResult, PlatformCapabilities, VirtualCursorArgs,
};

use self::atspi::AtspiReader;
use self::eis_input::EisInputEmitter;
use self::evdev_guard::spawn_evdev_guard;
use self::overlay_dbus::{
    clear_overlay_dbus, draw_annotation_dbus, request_physical_confirm_dbus,
    set_capture_hidden_dbus, set_virtual_cursor_dbus, spawn_dbus_preempt_listener,
    update_overlay_dbus,
};
use self::pipewire_capture::{CaptureBackend, PipeWireCapture};
use self::portal::{PortalSessionGuard, open_portal_session_guarded};

struct ActiveWaylandRuntime {
    _portal: PortalSessionGuard,
    capture: Arc<PipeWireCapture>,
    eis: EisInputEmitter,
    display: DisplayInfo,
}

pub struct GnomeWaylandBackend {
    runtime: Mutex<Option<ActiveWaylandRuntime>>,
    guard: Mutex<Option<Arc<GuardState>>>,
    evdev_available: Arc<AtomicBool>,
    atspi: Arc<AtspiReader>,
    atspi_available: Arc<AtomicBool>,
}

impl Default for GnomeWaylandBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl GnomeWaylandBackend {
    pub fn new() -> Self {
        Self {
            runtime: Mutex::new(None),
            guard: Mutex::new(None),
            evdev_available: Arc::new(AtomicBool::new(false)),
            atspi: Arc::new(AtspiReader::new()),
            atspi_available: Arc::new(AtomicBool::new(false)),
        }
    }

    async fn refresh_atspi_availability(&self) {
        let available = AtspiReader::is_available().await;
        self.atspi_available.store(available, Ordering::Release);
    }

    async fn ensure_runtime(&self) -> anyhow::Result<()> {
        let mut rt_guard = self.runtime.lock().await;
        if rt_guard.is_some() {
            return Ok(());
        }

        let guard = {
            let mut g = self.guard.lock().await;
            if let Some(existing) = g.as_ref() {
                Arc::clone(existing)
            } else {
                let created = Arc::new(GuardState::new());
                *g = Some(Arc::clone(&created));
                created
            }
        };

        let capture_backend = CaptureBackend::configured()?;
        let portal =
            open_portal_session_guarded(capture_backend.requests_cursor_metadata()).await?;
        let pw_fd = portal
            .pipewire_fd
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing PipeWire FD from portal"))?;
        let eis_fd = portal
            .eis_fd
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing EIS FD from portal"))?;

        let [w, h] = portal.stream_size;
        let [ox, oy] = portal.stream_origin;
        let display_id = format!("wayland-pw-{}", portal.pipewire_node_id);

        let capture = PipeWireCapture::start(
            capture_backend,
            pw_fd,
            portal.pipewire_node_id,
            w,
            h,
            display_id.clone(),
        )?;
        let eis = EisInputEmitter::connect(eis_fd, guard).await?;

        let display = DisplayInfo {
            display_id,
            origin_logical_xy: [ox, oy],
            logical_size: [w, h],
            physical_size: [w, h],
            scale_factor: 1.0,
            primary: true,
        };

        *rt_guard = Some(ActiveWaylandRuntime {
            _portal: portal,
            capture: Arc::new(capture),
            eis,
            display,
        });
        self.refresh_atspi_availability().await;
        Ok(())
    }
}

#[async_trait]
impl PlatformBackend for GnomeWaylandBackend {
    fn name(&self) -> &'static str {
        "gnome_wayland"
    }

    fn capabilities(&self) -> PlatformCapabilities {
        PlatformCapabilities {
            can_capture_screen: CaptureBackend::configured().is_ok(),
            can_read_ui_tree: self.atspi_available.load(Ordering::Acquire),
            can_read_global_cursor: false,
            can_monitor_physical_input: self.evdev_available.load(Ordering::Relaxed),
            can_position_overlay: true,
            coordinate_space: CoordinateSpaceKind::StreamRelative,
        }
    }

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        self.ensure_runtime().await?;
        let rt = self.runtime.lock().await;
        Ok(rt
            .as_ref()
            .map(|r| {
                let mut display = r.display.clone();
                if let Some(size) = r.capture.frame_size() {
                    display.physical_size = size;
                    let sx = f64::from(size[0]) / f64::from(display.logical_size[0]);
                    let sy = f64::from(size[1]) / f64::from(display.logical_size[1]);
                    if (sx - sy).abs() <= 0.01 {
                        display.scale_factor = sx as f32;
                    }
                }
                vec![display]
            })
            .unwrap_or_default())
    }

    async fn capture_frame(&self, display_id: Option<&str>) -> anyhow::Result<RawFrame> {
        self.ensure_runtime().await?;
        let capture = {
            let rt = self.runtime.lock().await;
            let active = rt
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("Wayland runtime not initialized"))?;
            if display_id.is_some_and(|id| id != active.display.display_id) {
                anyhow::bail!("requested display was not selected in the ScreenCast portal");
            }
            Arc::clone(&active.capture)
        };
        capture.next_or_latest_frame(2000).await
    }

    fn frame_cursor_pixel(&self, frame: &RawFrame) -> Option<[f64; 2]> {
        self.runtime
            .try_lock()
            .ok()?
            .as_ref()?
            .capture
            .cursor_for(frame)
    }

    async fn inspect_ui_tree(&self, max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        match self.atspi.inspect(max_nodes).await {
            Ok(snapshot) => {
                if !snapshot.elements.is_empty() || snapshot.active_app_id.is_some() {
                    self.atspi_available.store(true, Ordering::Release);
                }
                Ok(snapshot)
            }
            Err(e) => {
                warn!(error = %e, "AT-SPI2 inspection failed; returning empty UI tree snapshot");
                Ok(UiTreeSnapshot::default())
            }
        }
    }

    async fn emit_input(
        &self,
        op: InputOp,
        permit: crate::backend::InputPermit,
    ) -> anyhow::Result<()> {
        permit.check()?;
        anyhow::ensure!(
            self.evdev_available.load(Ordering::Acquire),
            "desktop input is disabled because no physical preemption monitor is active"
        );
        self.ensure_runtime().await?;
        let rt = self.runtime.lock().await;
        anyhow::ensure!(
            self.evdev_available.load(Ordering::Acquire),
            "desktop input is disabled because no physical preemption monitor is active"
        );
        permit.check()?;
        let active = rt
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Wayland runtime not initialized"))?;
        active.eis.emit(op, permit).await
    }

    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        let rt = self.runtime.lock().await;
        if let Some(active) = rt.as_ref() {
            active.eis.release_all_inputs().await?;
        }
        Ok(())
    }

    fn spawn_preempt_guard(&self, state: Arc<GuardState>) -> anyhow::Result<()> {
        if let Ok(mut g) = self.guard.try_lock() {
            *g = Some(Arc::clone(&state));
        }
        spawn_evdev_guard(Arc::clone(&state), Arc::clone(&self.evdev_available));
        spawn_dbus_preempt_listener(state);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let flag = Arc::clone(&self.atspi_available);
            handle.spawn(async move {
                let available = AtspiReader::is_available().await;
                flag.store(available, Ordering::Release);
            });
        }
        Ok(())
    }

    async fn update_overlay(&self, cmd: HudUpdateArgs) -> anyhow::Result<()> {
        if let Err(e) = update_overlay_dbus(&cmd).await {
            warn!(error = %e, "GNOME overlay D-Bus update failed (is duya-live-overlay enabled?)");
        }
        Ok(())
    }

    async fn clear_overlay(&self) -> anyhow::Result<()> {
        let _ = clear_overlay_dbus().await;
        Ok(())
    }

    async fn set_overlay_capture_excluded(&self, excluded: bool) -> anyhow::Result<()> {
        if let Err(e) = set_capture_hidden_dbus(excluded).await {
            warn!(error = %e, excluded, "GNOME overlay SetCaptureHidden D-Bus call failed");
        }
        Ok(())
    }

    async fn update_virtual_cursor(&self, cmd: VirtualCursorArgs) -> anyhow::Result<()> {
        if let Err(e) = set_virtual_cursor_dbus(&cmd).await {
            warn!(error = %e, "GNOME overlay SetVirtualCursor D-Bus call failed");
        }
        Ok(())
    }

    async fn push_overlay_annotation(
        &self,
        _session_id: &str,
        op: OverlayAnnotationOp,
    ) -> anyhow::Result<()> {
        if let Err(e) = draw_annotation_dbus(&op).await {
            warn!(error = %e, annotation_id = %op.annotation_id, "GNOME overlay DrawAnnotation D-Bus call failed");
        }
        Ok(())
    }

    async fn request_physical_confirm(
        &self,
        req: PhysicalConfirmRequest,
    ) -> anyhow::Result<PhysicalConfirmResult> {
        match request_physical_confirm_dbus(&req).await {
            Ok(res) => Ok(res),
            Err(e) => {
                warn!(error = %e, confirm_id = %req.confirm_id, "GNOME overlay physical confirm failed closed");
                Ok(PhysicalConfirmResult {
                    confirm_id: req.confirm_id,
                    approved: false,
                    physical_click_verified: false,
                    nonce: None,
                })
            }
        }
    }
}
