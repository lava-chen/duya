//! macOS platform backend stub (Phase 1).

use std::sync::Arc;

use anyhow::anyhow;
use async_trait::async_trait;

use crate::backend::{GuardState, InputOp, PlatformBackend, RawFrame, UiTreeSnapshot};
use crate::protocol::{CoordinateSpaceKind, DisplayInfo, HudUpdateArgs, PlatformCapabilities};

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
        PlatformCapabilities {
            can_capture_screen: true,
            can_read_ui_tree: true,
            can_read_global_cursor: true,
            can_monitor_physical_input: true,
            can_position_overlay: true,
            coordinate_space: CoordinateSpaceKind::UnifiedLogical,
        }
    }

    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        Err(anyhow!("macos backend unimplemented in phase 1"))
    }

    async fn capture_frame(&self, _display_id: Option<&str>) -> anyhow::Result<RawFrame> {
        Err(anyhow!("macos backend unimplemented in phase 1"))
    }

    async fn inspect_ui_tree(&self, _max_nodes: usize) -> anyhow::Result<UiTreeSnapshot> {
        Err(anyhow!("macos backend unimplemented in phase 1"))
    }

    async fn emit_input(
        &self,
        _op: InputOp,
        _permit: crate::backend::InputPermit,
    ) -> anyhow::Result<()> {
        Err(anyhow!("macos backend unimplemented in phase 1"))
    }

    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        Ok(())
    }

    fn spawn_preempt_guard(&self, _state: Arc<GuardState>) -> anyhow::Result<()> {
        Err(anyhow!("macos preempt guard unimplemented in phase 1"))
    }

    async fn update_overlay(&self, _cmd: HudUpdateArgs) -> anyhow::Result<()> {
        Err(anyhow!("macos overlay unimplemented in phase 1"))
    }

    async fn clear_overlay(&self) -> anyhow::Result<()> {
        Ok(())
    }
}
