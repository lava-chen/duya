#![cfg(windows)]

//! Native process-paired host ingress test, not installed Desktop activation.
//! A child test executable runs the actual KernelHost handler with an isolated
//! private state root. No network transport, provider, actor, or sandbox starts.

use duya_protocol::{KernelErrorCode, WireFrame};
use kernel_drivers::DriverDispatcher;
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_local_ipc::{
    windows::connect_to_child_until,
    windows_bootstrap::{AuthenticatedBridgeServer, TrustedBridge},
};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use serde_json::json;
use std::{process::Command, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;

const CHILD_ENV: &str = "DUYA_TEST_NATIVE_OWNER_ROOT";
const DEADLINE: Duration = Duration::from_secs(20);

#[tokio::test]
async fn child_owner_host() {
    let Some(path) = std::env::var_os(CHILD_ENV) else {
        return;
    };
    let root = WindowsStateRoot::acquire_or_create(&std::path::PathBuf::from(path)).unwrap();
    let lease = root.acquire_instance_lease().unwrap();
    let db = lease.checked_sqlite_path().unwrap();
    let storage = Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db)).unwrap());
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage,
        Arc::new(DriverDispatcher::default()),
    );
    let proof = AuthenticatedBridgeServer::from_inherited_stdin()
        .unwrap()
        .accept_owned(Instant::now() + DEADLINE)
        .await
        .unwrap();
    // Real production wire dispatcher, with actor ingress explicitly unavailable.
    kernel_host::server::run_verified_windows_owner_stream(host, proof, CancellationToken::new())
        .await;
    drop(lease);
    drop(root);
}

fn call(id: &str, op: &str) -> Vec<u8> {
    let mut wire = serde_json::to_vec(&WireFrame::Call {
        id: id.into(),
        epoch: None,
        op: op.into(),
        payload: json!({}),
    })
    .unwrap();
    wire.push(b'\n');
    wire
}

#[tokio::test]
async fn native_owner_uses_real_host_protocol_without_actor_impersonation() {
    let fixture = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "child_owner_host", "--nocapture"])
        .env(CHILD_ENV, fixture.path().join("state"));
    let mut bridge = TrustedBridge::spawn(command).unwrap();
    let finished = bridge.child_exit_watch().unwrap();
    let end = Instant::now() + DEADLINE;
    let (suffix, child) = bridge.connection_parts();
    let pipe = connect_to_child_until(suffix, child, end).await.unwrap();
    let mut stream = BufReader::new(pipe);
    timeout_at(end, async {
        let mut reply = String::new();
        stream.get_mut().write_all(b"not-json\n").await.unwrap();
        stream.read_line(&mut reply).await.unwrap();
        assert!(matches!(serde_json::from_str::<WireFrame>(&reply).unwrap(),
            WireFrame::Reply { ok: false, error: Some(error), .. }
            if error.code == KernelErrorCode::InvalidFrame));
        reply.clear();
        stream
            .get_mut()
            .write_all(&call("health", "kernel.health"))
            .await
            .unwrap();
        stream.read_line(&mut reply).await.unwrap();
        assert!(matches!(serde_json::from_str::<WireFrame>(&reply).unwrap(),
            WireFrame::Reply { id, ok: true, result: Some(result), .. } if id == "health" && result["capabilities"] == json!([])));
        reply.clear();
        stream
            .get_mut()
            .write_all(&call("actor-hello", "hello"))
            .await
            .unwrap();
        stream.read_line(&mut reply).await.unwrap();
        assert!(matches!(serde_json::from_str::<WireFrame>(&reply).unwrap(),
            WireFrame::Reply { id, ok: false, error: Some(error), .. } if id == "actor-hello" && error.code == KernelErrorCode::CapabilityDenied));
        drop(stream);
        finished.await.unwrap();
    })
    .await
    .unwrap();
    assert!(child.wait().unwrap().success());
}
