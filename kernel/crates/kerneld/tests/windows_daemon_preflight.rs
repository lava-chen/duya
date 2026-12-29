//! Native readiness checks are deliberately separate from product acceptance.
#![cfg(windows)]

use std::{
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tokio::{process::Command, time::timeout};

const DAEMON: &str = env!("CARGO_BIN_EXE_duya-kerneld");

struct FixtureDirectory(PathBuf);

impl FixtureDirectory {
    fn new() -> Self {
        let serial = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "duya-daemon-preflight-{}-{serial}",
            std::process::id()
        ));
        std::fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn compiled_daemon_exchanges_the_process_bound_probe() {
    let output = timeout(
        Duration::from_secs(30),
        Command::new(DAEMON)
            .arg("windows-ipc-self-test")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("IPC diagnostic timeout")
    .expect("start same-build daemon binary");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("product Serve remains disabled"));
}

#[tokio::test]
async fn product_serve_rejects_before_initializing_windows_state() {
    let fixture = FixtureDirectory::new();
    let state = fixture.0.join("not created – kernel state");
    let output = timeout(
        Duration::from_secs(5),
        Command::new(DAEMON)
            .arg("serve")
            .arg("--data-dir")
            .arg(&state)
            .args(["--ws-listen", "127.0.0.1:0"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("unavailable Serve may not block")
    .expect("start same-build daemon binary");
    assert!(!output.status.success());
    assert!(
        !state.exists(),
        "Windows Serve touched a directory before security gates"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("requires a protected platform transport and state root")
    );
}
