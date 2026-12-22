//! Actual daemon executable IPC diagnostic. Neither side starts a Kernel
//! scheduler, touches a user database or exposes an ordinary protocol route.

use std::{io, process::Command, time::Duration};

use duya_protocol::WireFrame;
use tokio::{
    io::{AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    time::{Instant, timeout_at},
};

use crate::{
    daemon_probe_wire::{ID, answer, probe_call, probe_result, read_probe},
    windows::connect_to_child_until,
    windows_bootstrap::{AuthenticatedBridgeServer, TrustedBridge},
};

const DEADLINE: Duration = Duration::from_secs(10);

async fn write_probe(stream: &mut (impl AsyncWrite + Unpin), frame: WireFrame) -> io::Result<()> {
    let mut wire = serde_json::to_vec(&frame).map_err(io::Error::other)?;
    wire.push(b'\n');
    stream.write_all(&wire).await?;
    stream.flush().await
}

fn timed_out(_: tokio::time::error::Elapsed) -> io::Error {
    io::Error::new(
        io::ErrorKind::TimedOut,
        "authenticated daemon IPC probe timed out",
    )
}

/// Child half: private inherited bootstrap pipe and OS-owned process handle
/// are prerequisites. It cannot be started via a named/runtime API alone.
pub async fn run_child(version: &'static str) -> io::Result<()> {
    let mut server = AuthenticatedBridgeServer::from_inherited_stdin()?;
    let end = Instant::now() + DEADLINE;
    let mut stream = BufReader::new(server.accept(end).await?);
    timeout_at(end, async {
        let request = read_probe(&mut stream).await?;
        let reply = answer(request, version)?;
        write_probe(stream.get_mut(), reply).await?;
        // Keep the pipe connected until the owner has consumed the reply.
        if stream.read_u8().await? != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid diagnostic acknowledgment",
            ));
        }
        Ok::<_, io::Error>(())
    })
    .await
    .map_err(timed_out)??;
    server.disconnect()
}

/// Parent half: finds and spawns the current trusted daemon executable and
/// verifies that exact live child before transmitting a diagnostic request.
pub async fn run_parent(version: &'static str) -> io::Result<()> {
    let mut command = Command::new(std::env::current_exe()?);
    command.arg("windows-ipc-self-test-child");
    let mut child = TrustedBridge::spawn(command)?;
    let finished = child.child_exit_watch()?;
    let end = Instant::now() + DEADLINE;
    let (suffix, child_process) = child.connection_parts();
    let mut stream = BufReader::new(connect_to_child_until(suffix, child_process, end).await?);
    timeout_at(end, async {
        write_probe(stream.get_mut(), probe_call()).await?;
        match read_probe(&mut stream).await? {
            WireFrame::Reply {
                id,
                ok: true,
                result: Some(result),
                error: None,
            } if id == ID && result == probe_result(version) => {}
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "incorrect authenticated daemon IPC probe reply",
                ));
            }
        }
        stream.get_mut().write_u8(1).await?;
        stream.get_mut().flush().await?;
        finished.await
    })
    .await
    .map_err(timed_out)??;
    if !child_process.wait()?.success() {
        return Err(io::Error::other(
            "diagnostic kernel child exited unsuccessfully",
        ));
    }
    Ok(())
}
