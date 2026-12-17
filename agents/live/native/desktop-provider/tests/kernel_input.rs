//! Model-free integration: real Kernel/Live/ProviderServer and QA-only X11 input.
//! Run from the repository root after building duya-kerneld and @duya/agent-live:
//! agents/live/native/desktop-provider/tests/run-kernel-input.sh
#![cfg(target_os = "linux")]

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use duya_desktop_provider::{
    backend::{
        GuardState, InputOp, InputPermit, MouseButton, PlatformBackend, RawFrame, UiTreeSnapshot,
    },
    backends::mock::MockBackend,
    protocol::{DisplayInfo, HudUpdateArgs, PlatformCapabilities, desktop_resource_descriptors},
    provider_server::ProviderServer,
    transport::ProviderTransport,
};
use tokio_util::sync::CancellationToken;

const RED: [u8; 4] = [255, 0, 0, 255];
const BLUE: [u8; 4] = [0, 0, 255, 255];

#[derive(Default)]
struct Panel {
    mock: MockBackend,
    samples: Mutex<Vec<[u8; 4]>>,
}

#[async_trait]
impl PlatformBackend for Panel {
    fn name(&self) -> &'static str {
        "isolated-x11-panel"
    }
    fn capabilities(&self) -> PlatformCapabilities {
        self.mock.capabilities()
    }
    async fn list_displays(&self) -> anyhow::Result<Vec<DisplayInfo>> {
        self.mock.list_displays().await
    }
    async fn inspect_ui_tree(&self, limit: usize) -> anyhow::Result<UiTreeSnapshot> {
        self.mock.inspect_ui_tree(limit).await
    }
    async fn capture_frame(&self, id: Option<&str>) -> anyhow::Result<RawFrame> {
        let mut frame = self.mock.capture_frame(id).await?;
        let display = self.list_displays().await?.remove(0);
        let ui = self.inspect_ui_tree(2).await?;
        let button = &ui.elements[0];
        let [x, y, w, h] = button.logical_bbox;
        let color = if button.states.iter().any(|s| s == "selected") {
            BLUE
        } else {
            RED
        };
        for (i, pixel) in frame.rgba.chunks_exact_mut(4).enumerate() {
            let px = ((i as u32 % frame.width) * display.logical_size[0] / frame.width) as i32;
            let py = ((i as u32 / frame.width) * display.logical_size[1] / frame.height) as i32;
            if (x..x + w).contains(&px) && (y..y + h).contains(&py) {
                pixel.copy_from_slice(&color);
            }
        }
        // Sample the widget center independently of the response sent to the actor.
        let offset = ((8 * frame.width + 11) * 4) as usize;
        self.samples
            .lock()
            .unwrap()
            .push(frame.rgba[offset..offset + 4].try_into()?);
        Ok(frame)
    }
    async fn emit_input(&self, op: InputOp, permit: InputPermit) -> anyhow::Result<()> {
        permit.check()?;
        let display = std::env::var("DUYA_QA_X11_DISPLAY")?;
        anyhow::ensure!(
            display == std::env::var("DISPLAY")?
                && display.starts_with(':')
                && display[1..].chars().all(|c| c.is_ascii_digit())
        );
        // The normal runner only exposes the Xvfb child created by xvfb-run.
        // A manually supplied DISPLAY is insufficient, even if it is local.
        let xvfb: u32 = std::env::var("DUYA_QA_XVFB_PID")?.parse()?;
        let auth = std::env::var("XAUTHORITY")?;
        let process = std::path::PathBuf::from(format!("/proc/{xvfb}"));
        anyhow::ensure!(
            std::fs::read_link(process.join("exe"))? == std::path::Path::new("/usr/bin/Xvfb")
        );
        let command = std::fs::read(process.join("cmdline"))?;
        let argv = command.split(|b| *b == 0).collect::<Vec<_>>();
        anyhow::ensure!(argv.get(1) == Some(&display.as_bytes()));
        anyhow::ensure!(
            argv.windows(2)
                .any(|w| w == [b"-auth".as_slice(), auth.as_bytes()])
        );
        let args = match &op {
            InputOp::Click {
                x: 160,
                y: 120,
                button: MouseButton::Left,
                count: 1,
            } => vec!["mousemove", "--sync", "160", "120", "click", "1"],
            InputOp::TypeText { text } if text == "Duya Live QA 27" => {
                vec!["type", "--clearmodifiers", text.as_str()]
            }
            _ => anyhow::bail!("fixture rejects unexpected inputs"),
        };
        let mut cmd = tokio::process::Command::new("xdotool");
        cmd.env_clear()
            .env("DISPLAY", display)
            .env(
                "XAUTHORITY",
                std::env::var_os("XAUTHORITY")
                    .ok_or_else(|| anyhow::anyhow!("private Xauthority missing"))?,
            )
            .args(args)
            .kill_on_drop(true);
        permit.check()?;
        anyhow::ensure!(
            tokio::time::timeout(std::time::Duration::from_secs(2), cmd.status())
                .await??
                .success()
        );
        self.mock.emit_input(op.clone(), permit).await?;
        if let InputOp::Click {
            x: 100..=219,
            y: 100..=139,
            button: MouseButton::Left,
            count: 1,
        } = op
        {
            self.mock.set_element_state("btn_ok", "selected", true);
        }
        Ok(())
    }
    async fn release_all_inputs(&self) -> anyhow::Result<()> {
        self.mock.release_all_inputs().await
    }
    fn spawn_preempt_guard(&self, state: Arc<GuardState>) -> anyhow::Result<()> {
        self.mock.spawn_preempt_guard(state)
    }
    async fn update_overlay(&self, cmd: HudUpdateArgs) -> anyhow::Result<()> {
        self.mock.update_overlay(cmd).await
    }
    async fn clear_overlay(&self) -> anyhow::Result<()> {
        self.mock.clear_overlay().await
    }
}

#[tokio::test]
#[ignore = "requires built Live JS and duya-kerneld, Node and the Linux sandbox"]
async fn x11_click_type_and_revoke() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::var("DUYA_QA_X11_DISPLAY").is_ok(),
        "run using run-kernel-input.sh only"
    );
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("panel.sock");
    let listener = ProviderTransport::bind(&socket)?;
    let panel = Arc::new(Panel::default());
    let server = Arc::new(ProviderServer::new(
        panel.clone(),
        Arc::new(GuardState::new()),
    ));
    let worker = tokio::spawn(async move {
        while let Ok(peer) = listener.accept().await {
            tokio::spawn(server.clone().serve_stream(peer, CancellationToken::new()));
        }
    });
    let status = tokio::process::Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../scripts/live-integration/kernel-input-host.mjs"
        ))
        .arg(dir.path())
        .arg(serde_json::to_string(&desktop_resource_descriptors())?)
        .kill_on_drop(true)
        .status()
        .await?;
    worker.abort();
    assert!(status.success(), "Panel host failed: {status}");
    assert_eq!(
        panel.mock.emitted_inputs(),
        vec![
            InputOp::Click {
                x: 160,
                y: 120,
                button: MouseButton::Left,
                count: 1
            },
            InputOp::TypeText {
                text: "Duya Live QA 27".to_owned()
            }
        ]
    );
    assert_eq!(*panel.samples.lock().unwrap(), [RED, BLUE]);
    Ok(())
}
