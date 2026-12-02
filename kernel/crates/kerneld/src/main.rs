//! `duya-kerneld` single-binary microkernel daemon.
//!
//! Owns no user configuration file; accepts CLI startup flags only.

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Parser, Subcommand, ValueEnum};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio_util::sync::CancellationToken;
use tracing::info;
use tracing_subscriber::EnvFilter;

use kernel_drivers::{DriverDispatcher, SandboxMode};
use kernel_host::{KernelHost, KernelHostConfig, run_uds_server, run_ws_server};
use kernel_protocol::WireFrame;
use kernel_storage_sqlite::{DurabilityMode, SqliteStorage, SqliteStorageConfig};

#[derive(Parser)]
#[command(name = "duya-kerneld", version, about = "Duya microkernel daemon")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum DurabilityArg {
    Full,
    Normal,
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum SandboxArg {
    Enforce,
    BestEffort,
    Disabled,
}

#[derive(Subcommand)]
enum Command {
    /// Start the `duya-kerneld` daemon listening on UDS (and optional WebSocket).
    Serve {
        /// Data directory holding `kernel.db` and default `kernel.sock`.
        #[arg(long)]
        data_dir: PathBuf,
        /// Explicit UDS socket path (defaults to `<data_dir>/kernel.sock`).
        #[arg(long)]
        socket: Option<PathBuf>,
        /// Optional WebSocket listen address (e.g. `127.0.0.1:8787`) for Web/remote clients.
        #[arg(long)]
        ws_listen: Option<String>,
        /// OS sandbox mode for `/process` (`enforce` | `best-effort` | `disabled`).
        #[arg(long, value_enum, default_value_t = SandboxArg::BestEffort)]
        sandbox: SandboxArg,
        /// SQLite durability mode (`full` = Group Commit synchronous=FULL, `normal` = opt-out).
        #[arg(long, value_enum, default_value_t = DurabilityArg::Full)]
        durability: DurabilityArg,
        /// Tracing filter level (e.g. `info`, `debug`).
        #[arg(long, default_value = "info")]
        log_level: String,
    },
    /// Query `kernel.health` on a running `duya-kerneld` socket.
    Health {
        #[arg(long)]
        socket: PathBuf,
    },
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    match cli.command {
        Command::Serve {
            data_dir,
            socket,
            ws_listen,
            sandbox,
            durability,
            log_level,
        } => {
            tracing_subscriber::fmt()
                .with_env_filter(
                    EnvFilter::try_from_default_env()
                        .unwrap_or_else(|_| EnvFilter::new(&log_level)),
                )
                .with_writer(std::io::stderr)
                .init();

            let socket_path = socket.unwrap_or_else(|| data_dir.join("kernel.sock"));
            let db_path = data_dir.join("kernel.db");
            let (dur_mode, dur_label) = match durability {
                DurabilityArg::Full => (DurabilityMode::Full, "full"),
                DurabilityArg::Normal => (DurabilityMode::Normal, "normal"),
            };
            let sandbox_mode = match sandbox {
                SandboxArg::Enforce => SandboxMode::Enforce,
                SandboxArg::BestEffort => SandboxMode::BestEffort,
                SandboxArg::Disabled => SandboxMode::Disabled,
            };

            let mut store_cfg = SqliteStorageConfig::new(&db_path);
            store_cfg.durability = dur_mode;
            let storage = Arc::new(SqliteStorage::open(store_cfg).expect("open sqlite storage"));
            let drivers = Arc::new(DriverDispatcher::with_sandbox_mode(sandbox_mode));
            let host = KernelHost::new(
                KernelHostConfig::new(&socket_path, dur_label),
                storage,
                drivers,
            );

            let shutdown = CancellationToken::new();
            let sd = shutdown.clone();
            tokio::spawn(async move {
                let _ = tokio::signal::ctrl_c().await;
                info!("received ctrl-c, shutting down duya-kerneld");
                sd.cancel();
            });

            let ws_task = ws_listen.map(|addr| {
                let h = Arc::clone(&host);
                let sd = shutdown.clone();
                tokio::spawn(async move {
                    if let Err(err) = run_ws_server(h, &addr, sd).await {
                        eprintln!("fatal ws server error: {err}");
                    }
                })
            });

            if let Err(err) = run_uds_server(host, shutdown).await {
                eprintln!("fatal uds server error: {err}");
                std::process::exit(1);
            }
            if let Some(t) = ws_task {
                let _ = t.await;
            }
        }
        Command::Health { socket } => {
            let stream = UnixStream::connect(&socket)
                .await
                .expect("connect to kerneld socket");
            let (r, mut w) = stream.into_split();
            let frame = WireFrame::Call {
                id: "health-1".into(),
                epoch: None,
                op: "kernel.health".into(),
                payload: serde_json::json!({}),
            };
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            w.write_all(line.as_bytes()).await.unwrap();
            w.flush().await.unwrap();
            let mut reader = BufReader::new(r);
            let mut resp = String::new();
            reader.read_line(&mut resp).await.unwrap();
            print!("{resp}");
        }
    }
}
