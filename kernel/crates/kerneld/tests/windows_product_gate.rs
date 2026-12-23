//! Product acceptance is deliberately distinct from this fail-closed preflight.
#![cfg(windows)]

#[tokio::test]
async fn product_serve_health_and_worker_deny_before_state_or_transport() {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    let serial = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root =
        std::env::temp_dir().join(format!("duya-product-gate-{}-{serial}", std::process::id()));
    std::fs::create_dir(&root).expect("fixture root");
    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Cleanup(root.clone());
    let state = root.join("state");
    let socket = root.join("socket");

    for args in [
        vec![
            "serve",
            "--data-dir",
            state.to_str().unwrap(),
            "--ws-listen",
            "127.0.0.1:0",
        ],
        vec!["health", "--socket", socket.to_str().unwrap()],
        vec!["environment-worker"],
    ] {
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::process::Command::new(env!("CARGO_BIN_EXE_duya-kerneld"))
                .args(args)
                .kill_on_drop(true)
                .output(),
        )
        .await
        .expect("product gate did not reject promptly")
        .expect("start same-build daemon");
        assert_eq!(result.status.code(), Some(1));
        assert!(
            String::from_utf8_lossy(&result.stderr)
                .contains("requires a protected platform transport and state root")
        );
        assert!(!state.exists());
        assert!(!socket.exists());
    }
}
