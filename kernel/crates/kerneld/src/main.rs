//! `duya-kerneld` single-binary microkernel daemon.
//!
//! Boot settings come from CLI flags; the protected local transport can edit user preferences.

#[cfg(unix)]
mod environment_worker;
#[cfg(windows)]
mod windows_owner_stdio;
#[cfg(windows)]
mod windows_scoped_owner;
#[cfg(any(windows, test))]
mod owner_relay;
#[cfg(windows)]
mod windows_installed_package;
#[cfg(all(windows, test))]
mod instance_lock;
#[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
mod private_app_control;
#[cfg(unix)]
mod execution_config;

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
    /// Verify the read-only Windows installed provider package.
    #[cfg(windows)]
    WindowsProviderPackageSelfTest,
    /// Verify package bytes through retained canonical Windows file handles.
    #[cfg(windows)]
    WindowsRetainedProviderPackageSelfTest,
    /// Exercise the private process-bound Windows diagnostic transport.
    #[cfg(windows)]
    WindowsIpcSelfTest,
    #[cfg(windows)]
    #[command(hide = true)]
    WindowsIpcSelfTestChild,
    /// Native owner stdio health preflight with a new isolated state directory.
    #[cfg(windows)]
    WindowsOwnerStdioPreflight {
        #[arg(long)]
        data_dir: PathBuf,
    },
    #[cfg(windows)]
    #[command(hide = true)]
    WindowsOwnerStdioPreflightChild {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Native test-only owner/scheduler fixture; never built into release.
    #[cfg(all(windows, feature = "windows-runtime-fixture"))]
    #[command(hide = true)]
    WindowsOwnerActorFixture {
        #[arg(long)]
        data_dir: PathBuf,
    },
    #[cfg(all(windows, feature = "windows-runtime-fixture"))]
    #[command(hide = true)]
    WindowsOwnerActorFixtureChild {
        #[arg(long)]
        data_dir: PathBuf,
    },
    /// Minimal native scoped owner, requires a publisher-approved build.
    #[cfg(windows)]
    WindowsScopedOwner { #[arg(long)] data_dir: PathBuf },
    #[cfg(windows)]
    #[command(hide=true)]
    WindowsScopedOwnerChild { #[arg(long)] data_dir: PathBuf },
    #[cfg(all(windows,feature="windows-runtime-fixture"))]
    #[command(hide=true)]
    WindowsScopedOwnerFixture { #[arg(long)] data_dir: PathBuf },
    #[cfg(all(windows,feature="windows-runtime-fixture"))]
    #[command(hide=true)]
    WindowsScopedOwnerFixtureChild { #[arg(long)] data_dir: PathBuf },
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
        #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
        #[arg(long, hide = true)]
        internal_app_control: bool,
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
    /// Query `kernel.health` on a running `duya-kerneld` socket.
    Health {
        #[arg(long)]
        socket: PathBuf,
    },
}

#[cfg(unix)]
fn lock_data_dir(root: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    std::fs::create_dir_all(root)?;
    let file = std::fs::OpenOptions::new()
        .read(true).write(true).create(true).truncate(false).mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root.join(".kernel.lock"))?;
    // Keep the file and lock alive for the daemon's lifetime; the OS releases it on exit.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(file)
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    match cli.command {
        #[cfg(windows)]
        Command::WindowsProviderPackageSelfTest => {
            match kernel_local_ipc::windows_provider_package::verify_current_executable(
                option_env!("DUYA_BUILD_SOURCE_COMMIT"),
            ) {
                Ok(layout) => println!("Windows provider package verified: {layout:?}; product Serve remains disabled"),
                Err(error) => {
                    eprintln!("Windows provider package verification failed: {error}");
                    std::process::exit(1);
                }
            }
        }
        #[cfg(windows)]
        Command::WindowsRetainedProviderPackageSelfTest => {
            match windows_installed_package::verify_retained(option_env!("DUYA_BUILD_SOURCE_COMMIT")) {
                Ok(layout) => println!("Windows retained provider package bytes verified: {layout:?}; publisher/Serve remain gated"),
                Err(error) => {
                    eprintln!("Windows retained package verification failed: {error}");
                    std::process::exit(1);
                }
            }
        }
        #[cfg(windows)]
        Command::WindowsIpcSelfTest => {
            match kernel_local_ipc::windows_daemon_probe::run_parent(env!("CARGO_PKG_VERSION")).await {
                Ok(()) => println!("Windows IPC diagnostic passed; product Serve remains disabled"),
                Err(error) => {
                    eprintln!("Windows IPC diagnostic failed: {error}");
                    std::process::exit(1);
                }
            }
        }
        #[cfg(windows)]
        Command::WindowsIpcSelfTestChild => {
            if let Err(error) = kernel_local_ipc::windows_daemon_probe::run_child(env!("CARGO_PKG_VERSION")).await {
                eprintln!("Windows IPC diagnostic child failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(windows)]
        Command::WindowsOwnerStdioPreflight { data_dir } => {
            if let Err(error) = windows_owner_stdio::run_parent(&data_dir).await {
                eprintln!("Windows owner host preflight failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(windows)]
        Command::WindowsOwnerStdioPreflightChild { data_dir } => {
            if let Err(error) = windows_owner_stdio::run_child(&data_dir).await {
                eprintln!("Windows owner host child failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(all(windows, feature = "windows-runtime-fixture"))]
        Command::WindowsOwnerActorFixture { data_dir } => {
            if let Err(error) = windows_owner_stdio::run_actor_fixture_parent(&data_dir).await {
                eprintln!("Windows owner actor fixture failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(all(windows, feature = "windows-runtime-fixture"))]
        Command::WindowsOwnerActorFixtureChild { data_dir } => {
            if let Err(error) = windows_owner_stdio::run_actor_fixture_child(&data_dir).await {
                eprintln!("Windows owner actor fixture child failed: {error}");
                std::process::exit(1);
            }
        }
        #[cfg(windows)]
        Command::WindowsScopedOwner{data_dir}=>{
            if let Err(error)=windows_scoped_owner::run_parent(&data_dir,false).await{eprintln!("Windows scoped owner failed: {error}");std::process::exit(1);}
        }
        #[cfg(windows)]
        Command::WindowsScopedOwnerChild{data_dir}=>{
            if let Err(error)=windows_scoped_owner::run_child(&data_dir,false).await{eprintln!("Windows scoped owner child failed: {error}");std::process::exit(1);}
        }
        #[cfg(all(windows,feature="windows-runtime-fixture"))]
        Command::WindowsScopedOwnerFixture{data_dir}=>{
            if let Err(error)=windows_scoped_owner::run_parent(&data_dir,true).await{eprintln!("Windows scoped fixture failed: {error}");std::process::exit(1);}
        }
        #[cfg(all(windows,feature="windows-runtime-fixture"))]
        Command::WindowsScopedOwnerFixtureChild{data_dir}=>{
            if let Err(error)=windows_scoped_owner::run_child(&data_dir,true).await{eprintln!("Windows scoped fixture child failed: {error}");std::process::exit(1);}
        }
        #[cfg(target_os = "linux")]
        Command::EgressBridge { command } => match kernel_env_local::proxy_bridge::run(&command).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("Duya egress bridge: {error}");
                std::process::exit(126);
            }
        },
        #[cfg(unix)]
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
            #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
            internal_app_control,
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

            #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
            let app_control = internal_app_control.then(|| private_app_control::inherited().unwrap_or_else(|_| {
                eprintln!("private App control unavailable");
                std::process::exit(1);
            }));
            let socket_path = socket.unwrap_or_else(|| data_dir.join("kernel.sock"));
            let _instance = lock_data_dir(&data_dir).unwrap_or_else(|error| {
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
            #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
            let app_task_storage = if app_control.is_some() {
                if allow_sandbox_bypass || storage.enable_private_apps().is_err() {
                    eprintln!("private App control cannot enforce policy");
                    std::process::exit(1);
                }
                Some(Arc::clone(&storage))
            } else { None };
            let host = KernelHost::new(host_cfg, storage, Arc::clone(&drivers));

            let shutdown = CancellationToken::new();
            let sd = shutdown.clone();
            tokio::spawn(async move {
                use tokio::signal::unix::{SignalKind, signal};
                if let Ok(mut term) = signal(SignalKind::terminate()) {
                    tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
                } else {
                    let _ = tokio::signal::ctrl_c().await;
                }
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
            #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
            let wait_for_uds = if let (Some(control),Some(app_storage))=(app_control,app_task_storage) {
                let h=Arc::clone(&host);
                let root=data_dir.canonicalize().unwrap_or_else(|_| std::process::exit(1));
                let (relay,reply)=tokio::sync::oneshot::channel();
                tokio::spawn(async move {
                    if wait_for_uds.await.is_ok() {
                        let _=relay.send(());
                        private_app_control::serve(control,root,h,app_storage).await;
                    }
                });
                reply
            } else {wait_for_uds};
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
        #[cfg(not(unix))]
        Command::Serve { .. } | Command::Health { .. } | Command::EnvironmentWorker => {
            // Do not create state, bind a fallback listener, or launch a process.
            eprintln!("Product Kernel requires a protected platform transport and state root");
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
