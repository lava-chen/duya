//! Native owner stdio preflight: actual compiled daemon, trusted isolated
//! state, private pipe and host dispatcher. This is not product Serve.
//! It accepts bounded sequential call/receipt frames; only host health is available.

use duya_protocol::{MAX_FRAME_BYTES, WireFrame};
use kernel_drivers::{DriverDispatcher, SandboxMode};
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_local_ipc::{
    windows::connect_to_child_until,
    windows_bootstrap::{AuthenticatedBridgeServer, TrustedBridge},
};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use std::{
    io,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;

const DEADLINE: Duration = Duration::from_secs(20);

/// The owner-facing native client entry. The pipe name and child handle stay
/// inside this helper; stdio callers receive a correlated reply only. No
/// actor/model credentials or executable/profile paths can be supplied.
pub async fn run_parent(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut input = BufReader::new(tokio::io::stdin());
    let mut call = read_call(&mut input).await?.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "owner preflight requires a call",
        )
    })?;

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
    tokio::pin!(finished);
    let (suffix, child) = bridge.connection_parts();
    let mut pipe =
        BufReader::new(connect_to_child_until(suffix, child, Instant::now() + DEADLINE).await?);
    let mut out = tokio::io::stdout();

    // One outstanding request on the pipe: no unbounded incoming work or
    // output backlog. The parent caller controls stdio via inherited handles.
    // Once product multiplexing is admitted this must be replaced with a
    // bounded correlated stream protocol, not independent/replayed requests.
    loop {
        let WireFrame::Call { ref id, .. } = call else {
            unreachable!()
        };
        let mut wire = serde_json::to_vec(&call)?;
        wire.push(b'\n');
        if wire.len() > MAX_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "owner call exceeds frame limit",
            )
            .into());
        }
        // A failure after this write attempt is not a successful receipt.
        // Do not reconnect or automatically repeat the call.
        let reply = timeout_at(Instant::now() + DEADLINE, async {
            pipe.get_mut().write_all(&wire).await?;
            pipe.get_mut().flush().await?;
            let bytes = read_bounded_line(&mut pipe).await?.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "owner daemon closed before receipt",
                )
            })?;
            let reply: WireFrame = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
            match &reply {
                WireFrame::Reply {
                    id: reply_id,
                    ok,
                    error,
                    result,
                } if reply_id == id
                    && (*ok && error.is_none() || !*ok && result.is_none() && error.is_some()) =>
                {
                    Ok(bytes)
                }
                _ => Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "missing valid correlated owner receipt",
                )),
            }
        })
        .await
        .map_err(|e| io::Error::other(format!("owner call receipt unknown: {e}")))?
        .map_err(|e| io::Error::other(format!("owner call receipt unknown: {e}")))?;
        timeout_at(Instant::now() + DEADLINE, async {
            out.write_all(&reply).await?;
            out.flush().await
        })
        .await??;

        // Let idle native helper sockets terminate promptly if their daemon
        // dies. An error causes main to exit rather than retry a call.
        call = match tokio::select! {
            next = read_call(&mut input) => next?,
            done = &mut finished => { done?; return Err(io::Error::other("owner daemon exited").into()); }
        } {
            Some(call) => call,
            None => break,
        };
    }
    drop(pipe);
    timeout_at(Instant::now() + DEADLINE, &mut finished).await??;
    if !child.wait()?.success() {
        return Err(io::Error::other("preflight daemon child failed").into());
    }
    Ok(())
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut raw = Vec::new();
    reader
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut raw)
        .await?;
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > MAX_FRAME_BYTES || raw.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid bounded owner frame",
        ));
    }
    Ok(Some(raw))
}

async fn read_call<R: AsyncBufRead + Unpin>(reader: &mut R) -> io::Result<Option<WireFrame>> {
    let Some(raw) = read_bounded_line(reader).await? else {
        return Ok(None);
    };
    let call: WireFrame = serde_json::from_slice(&raw).map_err(io::Error::other)?;
    if !matches!(&call, WireFrame::Call { .. }) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "owner preflight requires a call frame",
        ));
    }
    Ok(Some(call))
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
