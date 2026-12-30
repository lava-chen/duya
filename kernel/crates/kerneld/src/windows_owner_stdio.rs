//! Native owner stdio preflight: actual compiled daemon, trusted isolated
//! state, private pipe and host dispatcher. This is not product Serve.
//! It accepts exactly one call/receipt and only host health is available.

use duya_protocol::{MAX_FRAME_BYTES, WireFrame};
use kernel_drivers::{DriverDispatcher, SandboxMode};
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_local_ipc::{
    windows::request_frame_from_child,
    windows_bootstrap::{AuthenticatedBridgeServer, TrustedBridge},
};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use std::{
    io::{self, BufRead, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(20);

/// The owner-facing native client entry. The pipe name and child handle stay
/// inside this helper; stdio callers receive a correlated reply only. No
/// actor/model credentials or executable/profile paths can be supplied.
pub async fn run_parent(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut raw)?;
    if raw.len() > MAX_FRAME_BYTES || raw.last() != Some(&b'\n') {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid preflight frame").into());
    }
    let call: WireFrame = serde_json::from_slice(&raw)?;
    if !matches!(&call, WireFrame::Call { .. }) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "preflight requires a call frame",
        )
        .into());
    }

    // Current executable only; full installed publisher and retained package
    // path trust are separate activation gates. This command cannot use a
    // provider or actor, and no existing state is opened.
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("windows-owner-stdio-preflight-child")
        .arg("--data-dir")
        .arg(state)
        .stdout(Stdio::null());
    let mut bridge = TrustedBridge::spawn(command)?;
    let finished = bridge.child_exit_watch()?;
    let deadline = Instant::now() + DEADLINE;
    let (suffix, child) = bridge.connection_parts();
    let reply = request_frame_from_child(suffix, child, &call, deadline).await?;
    timeout_at(deadline, finished).await??;
    if !child.wait()?.success() {
        return Err(io::Error::other("preflight daemon child failed").into());
    }
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &reply)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

/// Unauthenticated standalone invocation cannot create any state. A real
/// launcher's inherited process handle and verified connected pipe are needed.
pub async fn run_child(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let proof = AuthenticatedBridgeServer::from_inherited_stdin()?
        .accept_owned(Instant::now() + DEADLINE)
        .await?;
    let root = WindowsStateRoot::create_new(state)?;
    let lease = root.acquire_instance_lease()?;
    let db = lease.checked_sqlite_path()?;
    let storage = Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db))?);
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage,
        Arc::new(DriverDispatcher::with_sandbox_mode(SandboxMode::Enforce)),
    );
    kernel_host::server::run_verified_windows_owner_stream(host, proof, CancellationToken::new())
        .await;
    drop(lease);
    drop(root);
    Ok(())
}
