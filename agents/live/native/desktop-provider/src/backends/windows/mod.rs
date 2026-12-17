//! Windows 11 platform backend stub (Phase 1).

use std::sync::Arc;

use anyhow::anyhow;
use async_trait::async_trait;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::protocol::{CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, PlatformCapabilities};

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
}
