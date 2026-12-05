//! Unprivileged bridge launched inside the job's network namespace.

use std::ffi::OsString;
use std::io;

use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, UnixStream};
use tokio::process::Command;
use tokio::task::JoinSet;

const SOCKET: &str = "/run/duya-egress/proxy.sock";
const MAX_CONNECTIONS: usize = 32;

pub async fn run(args: &[OsString]) -> io::Result<i32> {
    // bwrap initializes loopback in --unshare-net. A bind failure is fatal.
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let proxy = format!("http://{}", listener.local_addr()?);
    let token: [u8; 64] = std::env::var("DUYA_INTERNAL_EGRESS_TOKEN")
        .ok()
        .and_then(|token| token.as_bytes().try_into().ok())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Missing broker credentials",
            )
        })?;
    let (program, args) = args
        .split_first()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing job executable"))?;
    let mut child = Command::new(program)
        .args(args)
        .env_remove("DUYA_INTERNAL_EGRESS_TOKEN")
        .env("HTTP_PROXY", &proxy)
        .env("http_proxy", &proxy)
        .env("HTTPS_PROXY", &proxy)
        .env("https_proxy", &proxy)
        .env("NO_PROXY", "localhost,127.0.0.1")
        .env("no_proxy", "localhost,127.0.0.1")
        .kill_on_drop(true)
        .spawn()?;

    // Dropping this set closes all tunnels when the job exits.
    let mut relays = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            status = child.wait() => {
                use std::os::unix::process::ExitStatusExt;
                let status = status?;
                return Ok(status.code().or_else(|| status.signal().map(|sig| 128 + sig)).unwrap_or(1));
            }
            _ = relays.join_next(), if !relays.is_empty() => {}
            incoming = listener.accept(), if relays.len() < MAX_CONNECTIONS => {
                let (mut tcp, _) = incoming?;
                relays.spawn(async move {
                    if let Ok(mut unix) = UnixStream::connect(SOCKET).await
                        && unix.write_all(&token).await.is_ok()
                    {
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut unix).await;
                    }
                });
            }
        }
    }
}
