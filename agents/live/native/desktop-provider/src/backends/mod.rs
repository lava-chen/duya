//! Backend selector with conditional OS compilation.

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod mock;
#[cfg(any(test, target_os = "windows"))]
pub mod windows;

use std::sync::Arc;

use crate::backend::PlatformBackend;
use crate::backends::mock::{MockBackend, MockFaultMode};

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum BackendKind {
    Auto,
    Mock,
}

pub fn create_backend(kind: BackendKind, fault_mode: MockFaultMode) -> Arc<dyn PlatformBackend> {
    match kind {
        BackendKind::Mock => Arc::new(MockBackend::new(fault_mode)),
        BackendKind::Auto => {
            #[cfg(target_os = "linux")]
            {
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
