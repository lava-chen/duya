// Production GNOME provider, real Kernel: verify that absent physical takeover
// makes click/type fail closed. No Portal access or OS effects are permitted.
#![cfg(target_os = "linux")]

use duya_desktop_provider::protocol::desktop_resource_descriptors;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[tokio::test]
#[ignore = "run on GNOME Wayland as the desktop user with no input-device access"]
async fn gnome_click_and_type_fail_closed_without_physical_monitor() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::var("XDG_CURRENT_DESKTOP")
            .unwrap_or_default()
            .contains("GNOME")
    );
    anyhow::ensure!(std::env::var_os("WAYLAND_DISPLAY").is_some());
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("gnome.sock");
    let bus = format!("unix:path={}", dir.path().join("no-desktop-bus").display());
    let mut provider = Command::new(env!("CARGO_BIN_EXE_duya-live-desktopd"))
        .arg("--socket")
        .arg(&socket)
        .env("DBUS_SESSION_BUS_ADDRESS", bus)
        .env("XDG_STATE_HOME", dir.path().join("state"))
        .env_remove("DISPLAY")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let result = async {
        tokio::time::timeout(Duration::from_secs(4), async {
            while !socket.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await?;
        let status = tokio::time::timeout(
            Duration::from_secs(24),
            Command::new("node")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../../../scripts/live-integration/gnome-input-readiness.mjs"
                ))
                .arg(dir.path())
                .arg(serde_json::to_string(&desktop_resource_descriptors())?)
                .kill_on_drop(true)
                .status(),
        )
        .await??;
        anyhow::ensure!(status.success(), "GNOME readiness actor failed: {status}");
        anyhow::ensure!(!dir.path().join("state/duya-live/portal_token").exists());
        Ok(())
    }
    .await;
    let _ = provider.kill().await;
    result
}
