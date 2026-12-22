//! `duya-kerneld` single-binary microkernel daemon.
//!
//! Boot settings come from CLI flags; the protected local transport can edit user preferences.

mod environment_worker;
mod execution_config;
mod instance_lock;

use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Arc;

use clap::{Parser, Subcommand, ValueEnum};
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(unix)]
use tokio_util::sync::CancellationToken;
#[cfg(unix)]
use tracing::info;
#[cfg(unix)]
use tracing_subscriber::EnvFilter;

#[cfg(unix)]
use kernel_drivers::{DriverDispatcher, SandboxMode};
#[cfg(unix)]
use kernel_host::{KernelHost, KernelHostConfig, run_uds_server_with_ready, run_ws_server, run_ws_server_authenticated};
#[cfg(unix)]
use duya_protocol::WireFrame;
#[cfg(unix)]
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
    /// Execute one environment request over standard I/O.
    EnvironmentWorker,
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    EgressBridge {
        #[arg(last = true, required = true, num_args = 1..)]
        command: Vec<std::ffi::OsString>,
    },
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
        /// Read the protected WebSocket token from stdin instead of inheritable environment.
        #[arg(long, requires = "ws_listen")]
        ws_token_stdin: bool,
        /// OS sandbox mode for legacy (non-Environment) `/process` actors (`enforce` | `best-effort` | `disabled`).
        #[arg(long, value_enum, default_value_t = SandboxArg::BestEffort)]
        sandbox: SandboxArg,
        /// Permit runtime grants with `environment.sandbox = "disabled"` to bypass OS sandboxing.
        #[arg(long, default_value_t = false)]
        allow_sandbox_bypass: bool,
        /// SQLite durability mode (`full` = Group Commit synchronous=FULL, `normal` = opt-out).
        #[arg(long, value_enum, default_value_t = DurabilityArg::Full)]
        durability: DurabilityArg,
        /// Tracing filter level (e.g. `info`, `debug`).
        #[arg(long, default_value = "info")]
        log_level: String,
    },
    #[cfg(windows)]
    #[command(hide = true)]
    WindowsIpcSelfTest,
    #[cfg(windows)]
    #[command(hide = true)]
    WindowsIpcSelfTestChild,
    #[cfg(windows)]
    #[command(hide = true)]
    WindowsProviderPackageSelfTest,
    /// Query `kernel.health` on a running `duya-kerneld` socket.
    Health {
        #[arg(long)]
        socket: PathBuf,
    },
}

#[cfg(unix)]
async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    match cli.command {
        #[cfg(target_os = "linux")]
        Command::EgressBridge { command } => match kernel_env_local::proxy_bridge::run(&command).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("Duya egress bridge: {error}");
                std::process::exit(126);
            }
        },
        Command::EnvironmentWorker => {
            if let Err(error) = environment_worker::serve().await {
                eprintln!("Environment worker I/O failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(unix)]
        Command::Serve {
            data_dir,
            socket,
            ws_listen,
            ws_token_stdin,
            sandbox,
            allow_sandbox_bypass,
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
            let _instance = instance_lock::acquire(&data_dir).unwrap_or_else(|error| {
                eprintln!("Kernel data directory is occupied or cannot be locked: {error}");
                std::process::exit(1);
            });
            // Older daemons do not hold the data-directory lock.
            match UnixStream::connect(&socket_path).await {
                Ok(_) => {
                    eprintln!("Kernel socket is already listening.");
                    std::process::exit(1);
                }
                Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {}
                Err(error) => {
                    eprintln!("Kernel socket is unavailable: {error}");
                    std::process::exit(1);
                }
            }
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
            let model_services = kernel_drivers::model_service_routes::ModelServiceRoutes::load(&data_dir)
                .unwrap_or_else(|error| {
                    eprintln!("Invalid model service configuration: {error}");
                    std::process::exit(1);
                });
            let mut dispatcher = DriverDispatcher::with_sandbox_mode(sandbox_mode);
            dispatcher.providers = Arc::new(kernel_drivers::ProviderRegistry::with_model_services(model_services));
            let drivers = Arc::new(dispatcher);
            let mut host_cfg = KernelHostConfig::new(&socket_path, dur_label);
            host_cfg.allow_sandbox_bypass = allow_sandbox_bypass;
            host_cfg.process_job_log_dir = Some(data_dir.join("process-jobs"));
            let security_config = execution_config::ExecutionConfig::load(&data_dir).unwrap_or_else(|error| {
                eprintln!("{error}");
                std::process::exit(1);
            });
            security_config.validate_auto_image(std::env::var("DUYA_AUTO_IMAGE")).unwrap_or_else(|error| {
                eprintln!("{error}");
                std::process::exit(1);
            });
            host_cfg.egress_upstream = security_config
                .egress_upstream(std::env::var("DUYA_EGRESS_UPSTREAM_PROXY"))
                .unwrap_or_else(|error| {
                    eprintln!("{error}");
                    std::process::exit(1);
                });
            let host = KernelHost::new(host_cfg, storage, Arc::clone(&drivers));

            let shutdown = CancellationToken::new();
            let sd = shutdown.clone();
            tokio::spawn(async move {
                wait_for_shutdown_signal().await;
                info!("received shutdown signal, shutting down duya-kerneld");
                sd.cancel();
            });

            let ws_token = if ws_token_stdin {
                use std::io::Read;
                let mut raw = String::new();
                if std::io::stdin().take(66).read_to_string(&mut raw).is_err() || raw.trim().len() != 64 {
                    eprintln!("invalid protected WebSocket token");
                    std::process::exit(1);
                }
                Some(raw.trim().to_owned())
            } else {
                std::env::var("DUYA_KERNEL_WS_TOKEN").ok()
            };
            let (uds_ready, wait_for_uds) = tokio::sync::oneshot::channel();
            let ws_task = ws_listen.map(|addr| {
                let h = Arc::clone(&host);
                let sd = shutdown.clone();
                tokio::spawn(async move {
                    if wait_for_uds.await.is_err() { return; }
                    let result = match ws_token {
                        Some(token) => run_ws_server_authenticated(h, &addr, sd, token, data_dir).await,
                        None => run_ws_server(h, &addr, sd).await,
                    };
                    if let Err(err) = result {
                        eprintln!("fatal ws server error: {err}");
                    }
                })
            });

            let result = run_uds_server_with_ready(host, shutdown.clone(), Some(uds_ready)).await;
            shutdown.cancel();
            drivers.providers.model_services.shutdown().await;
            if let Err(err) = result {
                eprintln!("fatal uds server error: {err}");
                std::process::exit(1);
            }
            if let Some(t) = ws_task {
                let _ = t.await;
            }
        }
        #[cfg(windows)]
        Command::WindowsIpcSelfTest => {
            if let Err(err) = kernel_local_ipc::windows_daemon_probe::run_parent(env!("CARGO_PKG_VERSION")).await {
                eprintln!("Windows IPC diagnostic failed: {err}");
                std::process::exit(1);
            }
            println!("PASS authenticated Windows daemon IPC diagnostic (product Serve remains disabled)");
        }
        #[cfg(windows)]
        Command::WindowsIpcSelfTestChild => {
            if let Err(err) = kernel_local_ipc::windows_daemon_probe::run_child(env!("CARGO_PKG_VERSION")).await {
                eprintln!("Windows IPC diagnostic child failed: {err}");
                std::process::exit(1);
            }
        }
        #[cfg(windows)]
        Command::WindowsProviderPackageSelfTest => {
            let commit = option_env!("DUYA_BUILD_SOURCE_COMMIT");
            match kernel_local_ipc::windows_provider_package::verify_current_executable(commit) {
                Ok(layout) => println!(
                    "PASS Windows {:?} provider package bytes match the running build (no daemon startup)",
                    layout
                ),
                Err(_) => {
                    eprintln!("Windows provider package does not match the running build");
                    std::process::exit(1);
                }
            }
        }
        #[cfg(not(unix))]
        Command::Serve { .. } | Command::Health { .. } => {
            // Do not open a database, create an endpoint or bind even loopback
            // TCP until trusted root and actor transport are available.
            eprintln!("Product Kernel Serve/Health requires a protected platform transport and state root");
            std::process::exit(1);
        }
        #[cfg(unix)]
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
