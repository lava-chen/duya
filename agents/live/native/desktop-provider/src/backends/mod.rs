//! Backend selector with conditional OS compilation.

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(any(test, target_os = "macos"))]
pub mod macos;
pub mod mock;
#[cfg(any(test, target_os = "windows"))]
pub mod windows;

use std::sync::Arc;

use tracing::warn;

use crate::backend::PlatformBackend;
use crate::backends::mock::{MockBackend, MockFaultMode};

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum BackendKind {
    Auto,
    Mock,
    Wayland,
    X11,
}

#[cfg(target_os = "linux")]
fn should_prefer_x11() -> bool {
    let session_type = std::env::var("XDG_SESSION_TYPE").unwrap_or_default();
    if session_type.trim().eq_ignore_ascii_case("x11") {
        return true;
    }
    let wayland_display = std::env::var("WAYLAND_DISPLAY").unwrap_or_default();
    let x11_display = std::env::var("DISPLAY").unwrap_or_default();
    wayland_display.trim().is_empty()
        && !x11_display.trim().is_empty()
        && linux::x11_backend::X11Backend::probe().is_ok()
}

pub fn create_backend(kind: BackendKind, fault_mode: MockFaultMode) -> Arc<dyn PlatformBackend> {
    match kind {
        BackendKind::Mock => Arc::new(MockBackend::new(fault_mode)),
        BackendKind::Wayland => {
            #[cfg(target_os = "linux")]
            {
                Arc::new(linux::GnomeWaylandBackend::new())
            }
            #[cfg(not(target_os = "linux"))]
            {
                warn!("wayland backend requested on non-linux host; falling back to mock");
                Arc::new(MockBackend::new(fault_mode))
            }
        }
        BackendKind::X11 => {
            #[cfg(target_os = "linux")]
            {
                match linux::x11_backend::X11Backend::connect() {
                    Ok(x11) => Arc::new(x11),
                    Err(e) => {
                        warn!(error = %e, "X11 backend connection failed; falling back to GNOME Wayland backend");
                        Arc::new(linux::GnomeWaylandBackend::new())
                    }
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                warn!("x11 backend requested on non-linux host; falling back to mock");
                Arc::new(MockBackend::new(fault_mode))
            }
        }
        BackendKind::Auto => {
            #[cfg(target_os = "linux")]
            {
                if should_prefer_x11() {
                    match linux::x11_backend::X11Backend::connect() {
                        Ok(x11) => return Arc::new(x11),
                        Err(e) => {
                            warn!(error = %e, "X11 auto-selection failed; falling back to GNOME Wayland backend");
                        }
                    }
                }
                Arc::new(linux::GnomeWaylandBackend::new())
            }
            #[cfg(target_os = "windows")]
            {
                Arc::new(windows::WindowsBackend::new())
            }
            #[cfg(target_os = "macos")]
            {
                Arc::new(macos::MacosBackend::new())
            }
            #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
            {
                Arc::new(MockBackend::new(fault_mode))
            }
        }
    }
}
