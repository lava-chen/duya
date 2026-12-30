//! Process-owned Windows pipe -> private Node worker V2 transport.
//! Still not a product provider mount: the trusted host must admit the
//! package publisher, exact profile snapshot, actor and lease before launch.

use std::{io, path::Path, process::Stdio, time::Duration};
use duya_protocol::{MAX_FRAME_BYTES, WireFrame};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, split},
    process::{ChildStdin, ChildStdout, Command},
    time::{Instant, timeout, timeout_at},
};
use crate::{
    exchange::correlated_reply,
    model_bridge_wire::{
        BridgeRequest, BridgeRoute, PROTOCOL_VERSION, StreamChecker, StreamItem,
        check_cancel, parse_request, protocol_error, read_frame, read_frame_into,
    },
    windows_bootstrap::AuthenticatedBridgeServer,
};

const MAX_ACK_WAIT: Duration = Duration::from_secs(5);
const MAX_CALL: Duration = Duration::from_secs(120);
const ACCEPT_POLL: Duration = Duration::from_secs(1);

/// Called only by the native binary under TrustedBridge. The current
/// product host does not call this entry; paths must be pinned and approved
/// by the trusted launcher before activation.
pub async fn run(node: &Path, worker: &Path) -> io::Result<()> {
    if !node.is_absolute() || !worker.is_absolute() || !node.is_file() || !worker.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput,
            "model bridge requires absolute Node and worker files"));
    }
    let mut server = AuthenticatedBridgeServer::from_inherited_stdin()
        .map_err(|err| io::Error::new(err.kind(), format!("private bridge inherited owner bootstrap: {err}")))?;
    let owner_loss = server.owner_exit_watch()
        .map_err(|err| io::Error::new(err.kind(), format!("private bridge owner monitor: {err}")))?;
    tokio::pin!(owner_loss);
    let mut command = Command::new(node);
    command.arg(worker).arg("--kernel-private-stdio").env_clear();
    for (key, value) in std::env::vars_os() {
        if matches!(key.to_string_lossy().to_ascii_lowercase().as_str(),
            "systemroot" | "windir" | "temp" | "tmp" | "userprofile" | "localappdata" | "appdata") {
            command.env(key, value);
        }
    }
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped())
        .stderr(Stdio::inherit()).kill_on_drop(true).spawn()
        .map_err(|err| io::Error::new(err.kind(), format!("private bridge Node process spawn: {err}")))?;
    let mut input = child.stdin.take().ok_or_else(|| io::Error::other("worker input missing"))?;
    let mut output = BufReader::new(child.stdout.take().ok_or_else(|| io::Error::other("worker output missing"))?);
    let mut route: Option<BridgeRoute> = None;
    loop {
        tokio::select! {
            biased;
            result = &mut owner_loss => { result?; return Err(protocol_error("model owner exited")); }
            result = child.wait() => {
                result?;
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "model worker stopped"));
            }
            result = serve_one(&mut server, &mut input, &mut output, &mut route) => {
                if result? {
                    // One model invocation per worker generation. Do not
                    // reuse a stream after a terminal or unknown receipt.
                    return Ok(());
                }
            }
        }
    }
}

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), raw: &[u8]) -> io::Result<()> {
    writer.write_all(raw).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await
}

/// True means the one invocation is completed (or explicitly cancelled), so
/// this bridge generation must end instead of admitting a new invocation.
async fn serve_one(
    server: &mut AuthenticatedBridgeServer,
    worker_input: &mut ChildStdin,
    worker_output: &mut BufReader<ChildStdout>,
    configured: &mut Option<BridgeRoute>,
) -> io::Result<bool> {
    let stream = match server.accept(Instant::now() + ACCEPT_POLL).await {
        Ok(stream) => stream,
        Err(err) if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::PermissionDenied) => return Ok(false),
        Err(err) => return Err(err),
    };
    let (reader, mut writer) = split(stream);
    let mut reader = BufReader::new(reader);
    let (finished, receipt_sent) = timeout_at(Instant::now() + MAX_CALL, async {
        let request = read_frame(&mut reader).await?;
        let parsed = parse_request(&request)?;
        if !worker_output.buffer().is_empty() {
            return Err(protocol_error("unexpected buffered private model response"));
        }
        match parsed {
            BridgeRequest::Configure { id, route } if configured.is_none() => {
                if !reader.buffer().is_empty() { return Err(protocol_error("unexpected private configure bytes")); }
                write_frame(worker_input, &request).await?;
                let response = read_frame(worker_output).await?;
                let reply = correlated_reply(&id, &response)
                    .map_err(|_| protocol_error("invalid private configure receipt"))?;
                if !matches!(reply, WireFrame::Reply { ok: true, result: Some(result), .. }
                    if result.get("protocol_version").and_then(|v| v.as_u64()) == Some(PROTOCOL_VERSION.into())
                    && result.get("resource").and_then(|v| v.as_str()) == Some(route.resource.as_str())) {
                    return Err(protocol_error("private worker did not accept exact profile"));
                }
                if !worker_output.buffer().is_empty() {
                    return Err(protocol_error("extra private configure receipt"));
                }
                *configured = Some(route);
                write_frame(&mut writer, &response).await?;
                Ok((false, true))
            }
            BridgeRequest::Health { id } if configured.is_some() => {
                if !reader.buffer().is_empty() { return Err(protocol_error("unexpected private health bytes")); }
                write_frame(worker_input, &request).await?;
                let response = read_frame(worker_output).await?;
                let reply = correlated_reply(&id, &response)
                    .map_err(|_| protocol_error("invalid private health receipt"))?;
                if !matches!(reply, WireFrame::Reply { ok: true, result: Some(result), .. }
                    if result.get("protocol_version").and_then(|v| v.as_u64()) == Some(PROTOCOL_VERSION.into())
                    && result.get("resource").and_then(|v| v.as_str()) == Some(configured.as_ref().unwrap().resource.as_str())) {
                    return Err(protocol_error("private worker health did not match binding"));
                }
                if !worker_output.buffer().is_empty() {
                    return Err(protocol_error("extra private health receipt"));
                }
                write_frame(&mut writer, &response).await?;
                Ok((false, true))
            }
            BridgeRequest::Invoke(invocation) if configured.as_ref() == Some(&invocation.route) => {
                let mut checker = StreamChecker::new(invocation.clone());
                let mut cancelled = false;
                write_frame(worker_input, &request).await?;
                let mut owner_bytes = Vec::new();
                let mut worker_bytes = Vec::new();
                loop {
                    let limit = checker.frame_budget();
                    tokio::select! {
                        biased;
                        control = read_frame_into(&mut reader, &mut owner_bytes, MAX_FRAME_BYTES) => {
                            let control = control?; // EOF/disconnect: terminate worker, never replay
                            check_cancel(&control, &invocation)?;
                            checker.cancel()?;
                            cancelled = true;
                            write_frame(worker_input, &control).await?;
                        }
                        response = read_frame_into(worker_output, &mut worker_bytes, limit) => {
                            let response = response?;
                            match checker.receive(&response)? {
                                StreamItem::Delta { .. } => write_frame(&mut writer, &response).await?,
                                StreamItem::Suppressed => {}, // cancellation won; no late publication
                                StreamItem::Final(_) => {
                                    if !worker_output.buffer().is_empty() {
                                        return Err(protocol_error("duplicate private stream terminal"));
                                    }
                                    if !cancelled { write_frame(&mut writer, &response).await?; }
                                    // A cancelled owner cannot mistake an omitted/late receipt for
                                    // a successful call. Ending the stream fences automatic replay.
                                    if cancelled { return Ok((true, false)); }
                                    break;
                                }
                            }
                        }
                    }
                }
                Ok((true, true))
            }
            _ => Err(protocol_error("private model bridge route is not configured or changed")),
        }
    }).await.map_err(|_| protocol_error("private model bridge deadline elapsed"))??;

    // DisconnectNamedPipe discards unread bytes. Require the owner to
    // close after the accepted receipt before resetting this one instance.
    // A cancelled exchange deliberately sends no terminal and instead ends
    // the pipe; waiting for a receipt acknowledgement would deadlock.
    if !worker_output.buffer().is_empty() {
        return Err(protocol_error("unexpected extra private worker receipt"));
    }
    if receipt_sent {
        timeout(MAX_ACK_WAIT, async {
            tokio::select! {
                biased;
                extra = worker_output.fill_buf() => {
                    if !extra?.is_empty() {
                        return Err(protocol_error("unexpected extra private worker receipt"));
                    }
                    // EOF from a worker which already completed a receipt
                    // does not authorize dropping unconsumed owner bytes.
                    wait_for_owner_close(&mut reader).await
                }
                result = wait_for_owner_close(&mut reader) => result,
            }
        }).await.map_err(|_| protocol_error("private owner acknowledgement timeout"))??;
    }
    drop(reader);
    drop(writer);
    server.disconnect()?;
    Ok(finished)
}


async fn wait_for_owner_close(reader: &mut (impl tokio::io::AsyncRead + Unpin)) -> io::Result<()> {
    match reader.read_u8().await {
        Err(err) if matches!(err.kind(), io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset) => Ok(()),
        _ => Err(protocol_error("private model owner did not close completed exchange")),
    }
}
