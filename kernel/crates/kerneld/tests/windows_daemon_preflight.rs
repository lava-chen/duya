//! Native readiness checks are deliberately separate from product acceptance.
#![cfg(windows)]

use std::{
    path::PathBuf,
    time::Duration,
};

use tokio::{process::Command, time::timeout};

const DAEMON: &str = env!("CARGO_BIN_EXE_duya-kerneld");

struct FixtureDirectory(PathBuf);

impl FixtureDirectory {
    fn new() -> Self {
        // A clock alone is not unique for simultaneous native tests.
        let serial = ulid::Ulid::new();
        let root = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join(format!(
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

async fn owner_stdio_call(state: &std::path::Path, op: &str) -> std::process::Output {
    use duya_protocol::WireFrame;
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;

    let mut process = Command::new(DAEMON)
        .arg("windows-owner-stdio-preflight")
        .arg("--data-dir")
        .arg(state)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut frame = serde_json::to_vec(&WireFrame::Call {
        id: "native-owner-stdio".into(),
        epoch: None,
        op: op.into(),
        payload: serde_json::json!({}),
    })
    .unwrap();
    frame.push(b'\n');
    let mut input = process.stdin.take().unwrap();
    input.write_all(&frame).await.unwrap();
    drop(input);
    timeout(Duration::from_secs(30), process.wait_with_output())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn compiled_daemon_owner_stdio_calls_real_host_and_refuses_existing_state() {
    use duya_protocol::WireFrame;

    let fixture = FixtureDirectory::new();
    let state = fixture.0.join("fresh state – health");
    let result = owner_stdio_call(&state, "kernel.health").await;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let reply: WireFrame = serde_json::from_slice(&result.stdout).unwrap();
    assert!(
        matches!(reply, WireFrame::Reply { id, ok: true, result: Some(result), .. }
        if id == "native-owner-stdio" && result["capabilities"] == serde_json::json!([]))
    );
    assert!(state.join("kernel.db").is_file());
    let before = std::fs::read(state.join("kernel.db")).unwrap();
    let repeated = owner_stdio_call(&state, "kernel.health").await;
    assert!(
        !repeated.status.success(),
        "existing diagnostic state must not open"
    );
    assert_eq!(before, std::fs::read(state.join("kernel.db")).unwrap());
}

#[tokio::test]
async fn compiled_daemon_owner_stdio_denies_actors_and_unpaired_child() {
    use duya_protocol::{KernelErrorCode, WireFrame};

    let fixture = FixtureDirectory::new();
    let state = fixture.0.join("fresh state – blocked actor");
    let result = owner_stdio_call(&state, "actors.spawn").await;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let reply: WireFrame = serde_json::from_slice(&result.stdout).unwrap();
    assert!(
        matches!(reply, WireFrame::Reply { ok: false, error: Some(error), .. }
        if error.code == KernelErrorCode::CapabilityDenied)
    );

    let untouched = fixture.0.join("unpaired");
    let result = timeout(
        Duration::from_secs(5),
        Command::new(DAEMON)
            .arg("windows-owner-stdio-preflight-child")
            .arg("--data-dir")
            .arg(&untouched)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!result.status.success());
    assert!(!untouched.exists());
}

#[tokio::test]
async fn retained_package_reads_actual_opened_artifacts_and_rejects_mutation() {
    use kernel_environment::trusted_config::WindowsStateRoot;
    use sha2::{Digest, Sha256};
    use std::{fs::File, io::Read, path::Path};

    fn record(path: &Path) -> serde_json::Value {
        let mut file = File::open(path).unwrap();
        let size = file.metadata().unwrap().len();
        let mut digest = Sha256::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut chunk).unwrap();
            if n == 0 { break; }
            digest.update(&chunk[..n]);
        }
        serde_json::json!({ "bytes": size, "sha256": format!("{:x}", digest.finalize()) })
    }

    let Some(commit) = option_env!("DUYA_BUILD_SOURCE_COMMIT") else {
        // Source-only builds without the release build tuple retain the
        // separate package rejection tests; native CI sets the actual SHA.
        return;
    };
    let fixture = FixtureDirectory::new();
    let install = fixture.0.join("retained package");
    drop(WindowsStateRoot::create_new(&install).unwrap());
    let runtime = install.join("resources/bin");
    std::fs::create_dir_all(&runtime).unwrap();
    let executable = runtime.join("duya-kerneld.exe");
    let bridge = runtime.join("duya-model-provider-bridge.exe");
    let node = runtime.join("node.exe");
    // Real native PE bytes used solely to exercise path/PE/digest checks,
    // not to represent a real provider or Node implementation.
    for file in [&executable, &bridge, &node] { std::fs::copy(DAEMON, file).unwrap(); }
    let worker = runtime.join("provider-worker.cjs");
    let license = runtime.join("NODE-LICENSE");
    std::fs::write(&worker, b"fixture worker").unwrap();
    std::fs::write(&license, b"fixture license").unwrap();
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64", "aarch64" => "arm64", other => panic!("unexpected target {other}"),
    };
    let manifest = serde_json::json!({
        "schema": 1, "architecture": architecture, "commit": commit,
        "files": { "daemon": record(&executable), "bridge": record(&bridge), "node": record(&node),
            "nodeLicense": record(&license), "worker": record(&worker) }
    });
    std::fs::write(runtime.join("provider-runtime.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();

    let probe = || async {
        timeout(Duration::from_secs(30), Command::new(&executable)
            .arg("windows-retained-provider-package-self-test").kill_on_drop(true).output())
            .await.unwrap().unwrap()
    };
    let result = probe().await;
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert!(String::from_utf8_lossy(&result.stdout).contains("publisher/Serve remain gated"));
    std::fs::write(&worker, b"changed worker").unwrap();
    let changed = probe().await;
    assert!(!changed.status.success());
    assert!(String::from_utf8_lossy(&changed.stderr).contains("artifact"));

    std::fs::write(&worker, b"fixture worker").unwrap();
    let acl = std::process::Command::new("icacls.exe").arg(&worker)
        .args(["/grant", "*S-1-1-0:(W)"]).output().unwrap();
    assert!(acl.status.success(), "{acl:?}");
    let mutable = probe().await;
    assert!(!mutable.status.success());
    assert!(String::from_utf8_lossy(&mutable.stderr).contains("unauthorized access rights"));
}
