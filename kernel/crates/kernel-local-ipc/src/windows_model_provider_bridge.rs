//! Process-owned Windows pipe -> private Node worker transport. No listener
//! other than the authenticated bootstrap pipe is opened by this executable.

use std::{io, path::Path, process::Stdio, time::Duration};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader, split},
    process::{ChildStdin, ChildStdout, Command},
    time::{Instant, timeout},
};

use crate::{
    exchange::correlated_reply,
    model_bridge_wire::{forwarded_call_id, protocol_error, read_frame},
    windows_bootstrap::AuthenticatedBridgeServer,
};

const MAX_ACK_WAIT: Duration = Duration::from_secs(5);
const ACCEPT_POLL: Duration = Duration::from_secs(1);

/// Called only by the native binary under TrustedBridge. It takes executable
/// paths from trusted launch configuration, never from a provider request.
pub async fn run(node: &Path, worker: &Path) -> io::Result<()> {
    if !node.is_absolute() || !worker.is_absolute() || !node.is_file() || !worker.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "model bridge requires absolute Node and worker files",
        ));
    }
    let mut server = AuthenticatedBridgeServer::from_inherited_stdin()?;
    let mut child = Command::new(node)
        .arg(worker)
        .arg("--kernel-private-stdio")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("worker input missing"))?;
    let mut output = BufReader::new(
        child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("worker output missing"))?,
    );
    loop {
        tokio::select! {
            result = child.wait() => {
                result?;
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "model worker stopped"));
            }
            result = serve_one(&mut server, &mut input, &mut output) => {
                result?;
            }
        }
    }
}

async fn serve_one(
    server: &mut AuthenticatedBridgeServer,
    worker_input: &mut ChildStdin,
    worker_output: &mut BufReader<ChildStdout>,
) -> io::Result<()> {
    let stream = match server.accept(Instant::now() + ACCEPT_POLL).await {
        Ok(stream) => stream,
        // Only pre-admission outcomes can reuse the process's worker stream.
        // Accept itself keeps watching the actual owner handle for exit.
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    let (reader, mut writer) = split(stream);
    let mut reader = BufReader::new(reader);
    let request = read_frame(&mut reader).await?;
    if !reader.buffer().is_empty() {
        return Err(protocol_error(
            "more than one request on a bridge connection",
        ));
    }
    let call_id = forwarded_call_id(&request)?;
    let response = tokio::select! {
        biased;
        _ = reader.read_u8() => {
            // Never reuse a worker stream with a possible unconsumed response.
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "model bridge owner disconnected during dispatch"));
        }
        response = async {
            worker_input.write_all(&request).await?;
            worker_input.write_all(b"\n").await?;
            worker_input.flush().await?;
            read_frame(worker_output).await
        } => response?
    };
    correlated_reply(&call_id, &response)
        .map_err(|_| protocol_error("model worker did not return a correlated receipt"))?;
    if !worker_output.buffer().is_empty() {
        return Err(protocol_error("more than one response from model worker"));
    }
    writer.write_all(&response).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await?;

    // DisconnectNamedPipe can discard unread data. The owned one-shot client
    // closes its handle after reading the response, then this instance resets.
    match timeout(MAX_ACK_WAIT, reader.read_u8()).await {
        Ok(Err(err))
            if matches!(
                err.kind(),
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::ConnectionReset
            ) => {}
        _ => {
            return Err(protocol_error(
                "model bridge client did not close the completed exchange",
            ));
        }
    }
    drop(reader);
    drop(writer);
    server.disconnect()
}
