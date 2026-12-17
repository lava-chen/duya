//! `duya-live-desktopd` — Out-of-process `/ext/desktop/*` Resource Provider
//! + Authorized Real-Time Perception Data Channel.

use clap::Parser;
use duya_desktop_provider::backends::BackendKind;
use duya_desktop_provider::transport::ProviderTransport;
use std::path::PathBuf;

#[derive(Debug, Parser)]
#[command(name = "duya-live-desktopd", version)]
struct Cli {
    /// Unix socket path to listen on for Kernel provider RPC frames.
    #[arg(long)]
    socket: PathBuf,

    /// Dedicated Unix socket path for the authorized read-only perception data channel.
    /// Defaults to `desktop-perception.sock` next to `--socket`.
    #[arg(long)]
    perception_socket: Option<PathBuf>,

    /// Platform backend implementation (`auto` or `mock`).
    #[arg(long, value_enum, default_value_t = BackendKind::Auto)]
    backend: BackendKind,

    /// Fault injection mode for `--backend mock` E2E testing (`none`, `delay-ms=N`, `fail-after-input`).
    #[arg(long, default_value = "none")]
    mock_fault_mode: String,
}

fn main() -> anyhow::Result<()> {
    // Spec §12: wire traffic uses the socket; diagnostic logs go strictly to stderr.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();

    #[cfg(unix)]
    {
        serve(cli)
    }
    // Fail before starting any backend, guard or perception listener. A working
    // local pipe alone is not a persistent Kernel provider transport.
    #[cfg(not(unix))]
    {
        ProviderTransport::bind(cli.socket).map(|_| ())
    }
}

#[cfg(unix)]
#[tokio::main]
async fn serve(cli: Cli) -> anyhow::Result<()> {
    use std::sync::Arc;

    use tokio::sync::Mutex;
    use tokio_util::sync::CancellationToken;
    use tracing::{error, info};

    use duya_desktop_provider::backend::GuardState;
    use duya_desktop_provider::backends::create_backend;
    use duya_desktop_provider::backends::mock::MockBackend;
    use duya_desktop_provider::data_channel::{DataChannelServer, DataChannelTransport};
    use duya_desktop_provider::frame_ring::{CursorHistoryRing, FrameRing};
    use duya_desktop_provider::provider_server::ProviderServer;
    use duya_desktop_provider::session::SessionManager;

    let perception_socket = cli.perception_socket.unwrap_or_else(|| {
        cli.socket
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join("desktop-perception.sock")
    });

    let fault_mode = MockBackend::parse_fault_mode(&cli.mock_fault_mode)?;
    let backend = create_backend(cli.backend, fault_mode);
    let guard = Arc::new(GuardState::new());
    if let Err(e) = backend.spawn_preempt_guard(Arc::clone(&guard)) {
        tracing::warn!(error = %e, backend = backend.name(), "preempt guard unavailable in this build");
    }

    let transport = ProviderTransport::bind(&cli.socket)?;
    let data_transport = DataChannelTransport::bind(&perception_socket)?;
    let sessions = Arc::new(SessionManager::with_perception_socket(
        Arc::clone(&guard),
        Some(perception_socket.to_string_lossy().into_owned()),
    ));
    let frame_ring = Arc::new(Mutex::new(FrameRing::new()));
    let cursor_history = Arc::new(Mutex::new(CursorHistoryRing::new()));

    let server = Arc::new(ProviderServer::with_shared(
        Arc::clone(&backend),
        Arc::clone(&guard),
        Arc::clone(&sessions),
        Arc::clone(&frame_ring),
        Arc::clone(&cursor_history),
    ));
    let data_server = Arc::new(DataChannelServer::new(
        Arc::clone(&backend),
        Arc::clone(&guard),
        Arc::clone(&sessions),
        frame_ring,
        cursor_history,
    ));
    let shutdown = CancellationToken::new();

    {
        info!(
            socket = %transport.socket_path().display(),
            perception_socket = %perception_socket.display(),
            backend = backend.name(),
            "duya-live-desktopd listening"
        );
        let sd = shutdown.clone();
        tokio::spawn(async move {
            let mut sigint =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
                    .expect("install SIGINT handler");
            let mut sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("install SIGTERM handler");
            tokio::select! {
                _ = sigint.recv() => {}
                _ = sigterm.recv() => {}
            }
            sd.cancel();
        });

        let data_sd = shutdown.clone();
        let data_srv = Arc::clone(&data_server);
        tokio::spawn(async move {
            let _dt = data_transport;
            loop {
                tokio::select! {
                    _ = data_sd.cancelled() => break,
                    accepted = _dt.accept() => {
                        if let Ok(stream) = accepted {
                            let srv = Arc::clone(&data_srv);
                            let c = data_sd.clone();
                            tokio::spawn(async move { srv.serve_stream(stream, c).await; });
                        }
                    }
                }
            }
        });

        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                accepted = transport.accept() => {
                    match accepted {
                        Ok(stream) => {
                            let srv = Arc::clone(&server);
                            let sd = shutdown.clone();
                            tokio::spawn(async move {
                                srv.serve_stream(stream, sd).await;
                            });
                        }
                        Err(e) => {
                            error!(error = %e, "provider transport accept failed");
                            break;
                        }
                    }
                }
            }
        }
    }

    let _ = backend.release_all_inputs().await;
    let _ = backend.clear_overlay().await;
    Ok(())
}
