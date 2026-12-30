//! Multiplexed UTF-8 NDJSON Unix Domain Socket server (4 MiB frame cap).

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::net::{TcpListener, TcpStream};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use ulid::Ulid;

use duya_protocol::{
    ActorStatus, CancelAlarmRequest, CancelTrapsRequest, ClientForkActorRequest,
    ClientListActorEntriesRequest, ClientRewindActorRequest, ClientSendChannelRequest,
    ClientSignalActorRequest, ClientSpawnActorRequest, CommitRequest, EffectResolution,
    EffectStatus, EmitRequest, GrantId, GrantPolicy, GrantSpec, HarnessSpec, HelloRequest,
    InvokeRequest, JsonValue, KernelError, KernelErrorCode, LeaseEpoch, MAX_FRAME_BYTES,
    ParkRequest, PushEvent, RegisterProviderRequest, ResolveEffectRequest, ResolveTrapRequest,
    ScheduleAlarmRequest, SetSecretRequest, SyscallCancelActorRequest, SyscallListActorsRequest,
    SyscallSendRequest, SyscallSpawnRequest, SyscallWaitActorsRequest, TrapStatus, UsageTotals,
    WatchJournalReply, WatchJournalRequest, WireFrame, is_supported_protocol_version,
};
use kernel_core::{AutoWorkspaceApplyApproval, ReconcileEffectParams};

use crate::host::KernelHost;
use crate::inference_reverse::{self, ReverseInference};
use crate::state::LiveBroadcastItem;

/// Runs the UDS server until `shutdown` is cancelled.
#[cfg(unix)]
pub async fn run_uds_server(
    host: Arc<KernelHost>,
    shutdown: CancellationToken,
) -> Result<(), KernelError> {
    run_uds_server_with_ready(host, shutdown, None).await
}

/// Optionally signal when the UDS is bound and will answer requests.
#[cfg(unix)]
pub async fn run_uds_server_with_ready(
    host: Arc<KernelHost>,
    shutdown: CancellationToken,
    ready: Option<tokio::sync::oneshot::Sender<()>>,
) -> Result<(), KernelError> {
    let path = &host.config.socket_path;
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InternalError,
                format!("create socket parent dir: {e}"),
            )
        })?;
    }

    let harness_path = crate::harness_sandbox::socket_path(path);
    let listener = bind_uds_listener(path).await?;
    let harness_listener = match bind_uds_listener(&harness_path).await {
        Ok(listener) => listener,
        Err(error) => {
            let _ = std::fs::remove_file(path);
            return Err(error);
        }
    };
    info!(socket = %host.config.socket_path.display(), "duya-kerneld listening on UDS");

    if let Err(error) = host.storage.recover_process_jobs(KernelHost::now_ms()) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(&harness_path);
        return Err(error);
    }
    host.spawn_scheduler_loop(shutdown.clone());
    if let Some(ready) = ready {
        let _ = ready.send(());
    }

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            accept_res = harness_listener.accept() => {
                match accept_res {
                    Ok((stream, _)) => {
                        let h = Arc::clone(&host);
                        let sd = shutdown.clone();
                        tokio::spawn(async move { handle_connection(h, stream, sd, true).await; });
                    }
                    Err(e) => warn!(error = %e, "Harness UDS accept error"),
                }
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, _)) => {
                        let h = Arc::clone(&host);
                        let sd = shutdown.clone();
                        tokio::spawn(async move {
                            handle_connection(h, stream, sd, false).await;
                        });
                    }
                    Err(e) => {
                        warn!(error = %e, "UDS accept error");
                    }
                }
            }
        }
    }

    host.shutdown_warm_pool().await;
    host.stop_background_processes().await;
    let _ = std::fs::remove_file(&host.config.socket_path);
    let _ = std::fs::remove_file(&harness_path);
    Ok(())
}

#[cfg(unix)]
async fn bind_uds_listener(path: &std::path::Path) -> Result<UnixListener, KernelError> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let socket_error = |e| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("socket {}: {e}", path.display()),
        )
    };
    match std::fs::symlink_metadata(path) {
        Ok(before) if before.file_type().is_socket() => match UnixStream::connect(path).await {
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                let after = std::fs::symlink_metadata(path).map_err(socket_error)?;
                if before.dev() != after.dev() || before.ino() != after.ino() {
                    return Err(KernelError::new(
                        KernelErrorCode::InternalError,
                        "socket changed during discovery",
                    ));
                }
                std::fs::remove_file(path).map_err(socket_error)?;
            }
            Err(e) => return Err(socket_error(e)),
            Ok(_) => {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "socket is already listening",
                ));
            }
        },
        Ok(_) => {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "socket path is not a Unix socket",
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(socket_error(e)),
    }
    UnixListener::bind(path).map_err(socket_error)
}

/// Runs the WebSocket control-plane server for Web/remote clients, serving the
/// exact same `WireFrame` schema as the UDS transport (spec §3.1).
pub async fn run_ws_server(
    host: Arc<KernelHost>,
    listen_addr: &str,
    shutdown: CancellationToken,
) -> Result<(), KernelError> {
    run_ws_server_inner(host, listen_addr, shutdown, None).await
}

/// Embedded GUI transport: exclusively loopback and authenticated before upgrading.
pub async fn run_ws_server_authenticated(
    host: Arc<KernelHost>,
    listen_addr: &str,
    shutdown: CancellationToken,
    token: String,
    data_dir: std::path::PathBuf,
) -> Result<(), KernelError> {
    let valid = token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit());
    let loopback = listen_addr
        .parse::<std::net::SocketAddr>()
        .is_ok_and(|a| a.ip().is_loopback());
    if !valid || !loopback {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "protected WebSocket requires a loopback address and a 64-digit token",
        ));
    }
    run_ws_server_inner(
        host,
        listen_addr,
        shutdown,
        Some(Arc::new(crate::local_settings::LocalSettings::new(
            token, data_dir,
        ))),
    )
    .await
}

async fn run_ws_server_inner(
    host: Arc<KernelHost>,
    listen_addr: &str,
    shutdown: CancellationToken,
    auth: Option<Arc<crate::local_settings::LocalSettings>>,
) -> Result<(), KernelError> {
    let listener = TcpListener::bind(listen_addr).await.map_err(|e| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("bind WebSocket {listen_addr}: {e}"),
        )
    })?;
    let bound = listener
        .local_addr()
        .map_err(|e| KernelError::new(KernelErrorCode::InternalError, e.to_string()))?;
    info!(addr = %bound, "duya-kerneld listening on WebSocket");
    let descriptor = if let Some(auth) = &auth {
        let descriptor = auth.write_endpoint(&host.config.socket_path, bound)?;
        println!("DUYA_WS_READY={bound}");
        use std::io::Write;
        let _ = std::io::stdout().flush();
        Some(descriptor)
    } else {
        None
    };

    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, _)) => {
                        let h = Arc::clone(&host);
                        let sd = shutdown.clone();
                        let auth = auth.clone();
                        tokio::spawn(async move {
                            handle_ws_connection(h, stream, sd, auth).await;
                        });
                    }
                    Err(e) => warn!(error = %e, "WebSocket TCP accept error"),
                }
            }
        }
    }
    if let Some(path) = descriptor {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

// Tungstenite's handshake callback requires its unboxed HTTP error response.
#[allow(clippy::result_large_err)]
async fn handle_ws_connection(
    host: Arc<KernelHost>,
    stream: TcpStream,
    shutdown: CancellationToken,
    auth: Option<Arc<crate::local_settings::LocalSettings>>,
) {
    let upgrade = tokio_tungstenite::accept_hdr_async(
        stream,
        |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
         mut reply: tokio_tungstenite::tungstenite::handshake::server::Response| {
            if let Some(auth) = &auth {
                if !auth.accepts(
                    request
                        .headers()
                        .get("sec-websocket-protocol")
                        .and_then(|h| h.to_str().ok()),
                ) {
                    let mut denied =
                        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
                    *denied.status_mut() =
                        tokio_tungstenite::tungstenite::http::StatusCode::UNAUTHORIZED;
                    return Err(denied);
                }
                reply.headers_mut().insert(
                    "sec-websocket-protocol",
                    "duya.v1".parse().expect("static protocol"),
                );
            }
            Ok(reply)
        },
    );
    let ws = match tokio::time::timeout(std::time::Duration::from_secs(5), upgrade).await {
        Ok(result) => result,
        Err(_) => return,
    };
    let ws = match ws {
        Ok(ws) => ws,
        Err(e) => {
            debug!(error = %e, "WebSocket handshake failed");
            return;
        }
    };

    let client_id = format!("ws_{}", Ulid::new());
    let (mut ws_sink, mut ws_stream) = ws.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WireFrame>();
    let watch_tokens: Arc<DashMap<String, CancellationToken>> = Arc::new(DashMap::new());

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Ok(text) = serde_json::to_string(&frame)
                && ws_sink.send(WsMessage::Text(text.into())).await.is_err()
            {
                break;
            }
        }
    });

    loop {
        let msg = tokio::select! {
            _ = shutdown.cancelled() => break,
            m = ws_stream.next() => match m {
                Some(Ok(m)) => m,
                _ => break,
            }
        };

        let text = match msg {
            WsMessage::Text(t) => t,
            WsMessage::Close(_) => break,
            _ => continue,
        };
        if text.len() > MAX_FRAME_BYTES {
            send_err(
                &out_tx,
                "frame_error".into(),
                KernelError::new(
                    KernelErrorCode::FrameTooLarge,
                    "WebSocket frame exceeded 4 MiB hard limit",
                ),
            );
            break;
        }
        let frame: WireFrame = match serde_json::from_str(&text) {
            Ok(f) => f,
            Err(e) => {
                send_err(
                    &out_tx,
                    "frame_error".into(),
                    KernelError::new(
                        KernelErrorCode::InvalidFrame,
                        format!("invalid JSON frame: {e}"),
                    ),
                );
                continue;
            }
        };
        let WireFrame::Call {
            id, op, payload, ..
        } = frame
        else {
            continue;
        };
        if is_process_jobs_client_op(&op) {
            if auth.is_some() {
                match dispatch_process_jobs_client_op(&host, &op, payload) {
                    Ok(value) => send_ok(&out_tx, id, value),
                    Err(error) => send_err(&out_tx, id, error),
                }
            } else {
                send_err(
                    &out_tx,
                    id,
                    KernelError::new(
                        KernelErrorCode::Unauthorized,
                        "process jobs require a protected control plane",
                    ),
                );
            }
            continue;
        }
        if auth.is_some() && op == "workspace.artifacts.read" {
            match crate::workspace_files::read_artifact(&host, payload).await {
                Ok(value) => send_ok(&out_tx, id, value),
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }
        if auth.is_some() && matches!(op.as_str(), "workspace.files.list" | "workspace.files.read")
        {
            match crate::workspace_files::read(&host, op == "workspace.files.list", payload).await {
                Ok(value) => send_ok(&out_tx, id, value),
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }
        if auth.is_some()
            && matches!(
                op.as_str(),
                "workspace.review.list" | "workspace.review.diff"
            )
        {
            match crate::workspace_review::review(&host, op == "workspace.review.diff", payload)
                .await
            {
                Ok(value) => send_ok(&out_tx, id, value),
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }
        if auth.is_some() && op == "config.models.test_api_key" {
            let tx = out_tx.clone();
            tokio::spawn(async move {
                match crate::local_settings::test_model_api_key(payload).await {
                    Ok(value) => send_ok(&tx, id, value),
                    Err(error) => send_err(&tx, id, error),
                }
            });
            continue;
        }
        if auth.is_some()
            && matches!(
                op.as_str(),
                "config.attachments.put" | "config.attachments.get"
            )
        {
            let authorized_actor = payload["actorId"]
                .as_str()
                .filter(|actor| crate::local_settings::attachments::is_actor_id(actor))
                .is_some_and(|actor| {
                    host.storage
                        .get_actor(actor)
                        .is_ok_and(|record| record.is_some())
                });
            if !authorized_actor {
                send_err(
                    &out_tx,
                    id,
                    KernelError::new(
                        KernelErrorCode::ActorNotFound,
                        "Attachment session not found",
                    ),
                );
                continue;
            }
        }
        if let Some(settings) = auth.as_ref().filter(|_| op.starts_with("config.")) {
            let settings = settings.clone();
            let tx = out_tx.clone();
            tokio::task::spawn_blocking(move || match settings.dispatch(&op, payload) {
                Ok(value) => send_ok(&tx, id, value),
                Err(error) => send_err(&tx, id, error),
            });
            continue;
        }
        if op == inference_reverse::REGISTER || !is_client_op(&op) {
            send_err(
                &out_tx,
                id,
                KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "operation unavailable on WebSocket control plane",
                ),
            );
            continue;
        }

        if op == "resources.register_provider" {
            match dispatch_client_op(
                &host,
                &client_id,
                &op,
                payload,
                out_tx.clone(),
                Arc::clone(&watch_tokens),
            )
            .await
            {
                Ok(value) => send_ok(&out_tx, id, value),
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }

        let h = Arc::clone(&host);
        let tx = out_tx.clone();
        let cid = client_id.clone();
        let watches = Arc::clone(&watch_tokens);
        tokio::spawn(async move {
            let res = dispatch_client_op(&h, &cid, &op, payload, tx.clone(), watches).await;
            match res {
                Ok(val) => send_ok(&tx, id, val),
                Err(err) => send_err(&tx, id, err),
            }
        });
    }

    for entry in watch_tokens.iter() {
        entry.value().cancel();
    }
    host.drivers
        .providers
        .unregister_by_connection(&client_id)
        .await;
    drop(out_tx);
    let _ = writer_task.await;
}

#[derive(Clone)]
enum ConnRole {
    Unbound,
    Harness { actor_id: String, epoch: LeaseEpoch },
    Client,
}

// This role is assigned by the actual transport after peer verification.
// It is never deserialized from a request or selectable by external callers.
#[derive(Clone, Copy)]
enum LocalIngress {
    #[cfg(unix)]
    Owner,
    #[cfg(unix)]
    Peer,
    #[cfg(unix)]
    Harness,
    #[cfg(windows)]
    VerifiedWindowsOwner,
    #[cfg(windows)]
    VerifiedWindowsScopedOwner,
    #[cfg(all(windows, feature = "windows-runtime-fixture"))]
    VerifiedWindowsFixtureOwner,
    #[cfg(windows)]
    VerifiedWindowsHarness,
}

impl LocalIngress {
    fn allows_client(self) -> bool {
        match self {
            #[cfg(unix)]
            Self::Harness => false,
            #[cfg(windows)]
            Self::VerifiedWindowsHarness => false,
            _ => true,
        }
    }

    fn allows_harness(self) -> bool {
        match self {
            #[cfg(windows)]
            Self::VerifiedWindowsOwner | Self::VerifiedWindowsScopedOwner => false,
            #[cfg(all(windows, feature = "windows-runtime-fixture"))]
            Self::VerifiedWindowsFixtureOwner => false,
            _ => true,
        }
    }

    fn owner_authority(self) -> bool {
        match self {
            #[cfg(unix)]
            Self::Owner => true,
            #[cfg(windows)]
            Self::VerifiedWindowsOwner => true,
            #[allow(unreachable_patterns)]
            _ => false,
        }
    }
}

/// Limit allocation before reading, not after an unbounded read_until has
/// already consumed an attacker-controlled frame.
async fn read_local_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line: &mut Vec<u8>,
) -> std::io::Result<usize> {
    let n = reader
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', line)
        .await?;
    if n != 0 && n <= MAX_FRAME_BYTES && line.last() != Some(&b'\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "incomplete local frame",
        ));
    }
    Ok(n)
}

#[cfg(unix)]
async fn handle_connection(
    host: Arc<KernelHost>,
    stream: UnixStream,
    shutdown: CancellationToken,
    harness_only: bool,
) {
    let ingress = if harness_only {
        LocalIngress::Harness
    } else if stream
        .peer_cred()
        .is_ok_and(|peer| peer.uid() == unsafe { libc::geteuid() })
    {
        LocalIngress::Owner
    } else {
        LocalIngress::Peer
    };
    handle_local_stream(host, stream, shutdown, ingress, None, None).await;
}

/// Private trusted native owner backend, not a wire-provided capability.
/// Custom receipt operations and per-actor authorization belong here;
/// no generic provider, process, filesystem, grants, or Actor creation RPC.
#[cfg(windows)]
pub trait WindowsScopedOwnerControl:Send+Sync{
    fn call<'a>(&'a self,op:&'a str,payload:JsonValue)->std::pin::Pin<Box<dyn std::future::Future<Output=Result<JsonValue,KernelError>>+Send+'a>>;
    fn allows_actor(&self,op:&str,actor_id:&str)->bool;
}

#[cfg(windows)]
pub async fn run_verified_windows_scoped_owner_stream(
    host:Arc<KernelHost>,authenticated:kernel_local_ipc::windows_bootstrap::VerifiedOwnerStream,
    shutdown:CancellationToken,control:Arc<dyn WindowsScopedOwnerControl>,
){
    run_verified_windows_owner_with_ingress(host,authenticated,shutdown,LocalIngress::VerifiedWindowsScopedOwner,Some(control)).await;
}

/// Only a capability returned by the process-bound native pipe acceptor can
/// enter this path. It is not called by Serve until Windows admission gates
/// are satisfied, and this owner stream cannot become a Harness transport.
#[cfg(windows)]
pub async fn run_verified_windows_owner_stream(
    host: Arc<KernelHost>,
    authenticated: kernel_local_ipc::windows_bootstrap::VerifiedOwnerStream,
    shutdown: CancellationToken,
) {
    run_verified_windows_owner_with_ingress(host, authenticated, shutdown, LocalIngress::VerifiedWindowsOwner,None).await;
}

/// A test-only owner role for one host-admitted Echo actor, never exposed by Serve.
#[cfg(all(windows, feature = "windows-runtime-fixture"))]
pub async fn run_verified_windows_fixture_owner_stream(
    host: Arc<KernelHost>,
    authenticated: kernel_local_ipc::windows_bootstrap::VerifiedOwnerStream,
    shutdown: CancellationToken,
) {
    run_verified_windows_owner_with_ingress(host, authenticated, shutdown, LocalIngress::VerifiedWindowsFixtureOwner,None).await;
}

#[cfg(windows)]
async fn run_verified_windows_owner_with_ingress(
    host: Arc<KernelHost>,
    authenticated: kernel_local_ipc::windows_bootstrap::VerifiedOwnerStream,
    shutdown: CancellationToken,
    ingress: LocalIngress,
    scoped:Option<Arc<dyn WindowsScopedOwnerControl>>,
) {
    let (stream, owner_loss) = authenticated.into_connection();
    let connection_shutdown = shutdown.child_token();
    let monitor_shutdown = connection_shutdown.clone();
    let scoped_generation=scoped.is_some();
    let owner_host=host.clone();
    let watch = tokio::spawn(async move {
        tokio::select! {
            _ = monitor_shutdown.cancelled() => {},
            _ = owner_loss => {if scoped_generation{owner_host.revoke_windows_owner_generation();}monitor_shutdown.cancel();},
        }
    });
    let host_for_scope_shutdown=host.clone();
    handle_local_stream(
        host,
        stream,
        connection_shutdown.clone(),
        ingress,
        None,
        None,
        scoped,
    )
    .await;
    if scoped_generation{host_for_scope_shutdown.revoke_windows_owner_generation();}
    connection_shutdown.cancel();
    let _ = watch.await;
}

/// Diagnostic actor-scoped subprocess transport. This is not scheduler
/// admission and must not be called by Serve until artifact provenance and
/// sandbox policy are available. The host constructs the command and a fresh
/// lease beforehand, and retains the real process and both anonymous pipes.
#[cfg(windows)]
pub async fn run_windows_owned_harness_preflight(
    host: Arc<KernelHost>,
    command: tokio::process::Command,
    actor_id: String,
    lease_token: String,
    expected_epoch: LeaseEpoch,
    shutdown: CancellationToken,
) -> std::io::Result<std::process::ExitStatus> {
    run_windows_owned_actor_preflight(host, command, actor_id, lease_token, expected_epoch, shutdown, None).await
}

/// Diagnostic fixture with one internally installed model resource. The
/// normal actor grant and durable effect ledger still apply; no file,
/// process, network, owner or generic provider authority is admitted.
#[cfg(windows)]
pub async fn run_windows_owned_model_harness_preflight(
    host: Arc<KernelHost>,
    command: tokio::process::Command,
    actor_id: String,
    lease_token: String,
    expected_epoch: LeaseEpoch,
    shutdown: CancellationToken,
    resource: String,
) -> std::io::Result<std::process::ExitStatus> {
    if !resource.starts_with("/models/")
        || host.drivers.providers.find_descriptor(&resource, "complete").await.is_none()
    {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "no exact host-owned Windows model"));
    }
    run_windows_owned_actor_preflight(host, command, actor_id, lease_token, expected_epoch, shutdown, Some(resource)).await
}

#[cfg(windows)]
async fn run_windows_owned_actor_preflight(
    host: Arc<KernelHost>,
    mut command: tokio::process::Command,
    actor_id: String,
    lease_token: String,
    expected_epoch: LeaseEpoch,
    shutdown: CancellationToken,
    bound_model: Option<String>,
) -> std::io::Result<std::process::ExitStatus> {
    use std::process::Stdio;
    use std::time::Duration;

    // Abandoned authenticated launch attempts still own exactly one claim.
    // Reconcile even if spawn fails before hello or the future is dropped.
    struct ClaimGuard {
        host: Arc<KernelHost>,
        actor_id: String,
        epoch: LeaseEpoch,
    }
    impl Drop for ClaimGuard {
        fn drop(&mut self) {
            let _ = self.host.storage.handle_crash(kernel_core::HandleCrashParams {
                actor_id: self.actor_id.clone(),
                expected_epoch: self.epoch,
                reason: "owned_harness_preflight_ended".into(),
                now_ms: KernelHost::now_ms(),
            });
        }
    }
    let _claim = ClaimGuard {
        host: Arc::clone(&host),
        actor_id: actor_id.clone(),
        epoch: expected_epoch,
    };
    let mut child = command
        .env_remove("DUYA_KERNEL_SOCKET")
        .env_remove("DUYA_WARM_TOKEN")
        .env_remove("DUYA_WARM_TEMPLATE")
        .env("DUYA_HARNESS_TRANSPORT", "owned-stdio-v1")
        .env("DUYA_ACTOR_ID", &actor_id)
        .env("DUYA_LEASE_TOKEN", lease_token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let read = child.stdout.take().ok_or_else(|| std::io::Error::other("missing actor stdout"))?;
    let write = child.stdin.take().ok_or_else(|| std::io::Error::other("missing actor stdin"))?;
    let connection_shutdown = shutdown.child_token();
    let _connection_guard = connection_shutdown.clone().drop_guard();
    let mut connection = tokio::spawn(handle_local_stream(
        host,
        tokio::io::join(read, write),
        connection_shutdown.clone(),
        LocalIngress::VerifiedWindowsHarness,
        Some((actor_id, expected_epoch)),
        bound_model,
        None,
    ));
    let status = tokio::select! {
        biased;
        _ = shutdown.cancelled() => {
            let _ = child.kill().await;
            child.wait().await
        },
        status = child.wait() => status,
        _ = &mut connection => {
            // On connection closure the SDK may be finishing a normal exit.
            match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    let _ = child.kill().await;
                    child.wait().await
                }
            }
        }
    };
    connection_shutdown.cancel();
    // Cancellation and EOF must unwind the real host role/lease cleanup.
    if !connection.is_finished() {
        let _ = connection.await;
    }
    status
}

/// The selected, native LPAC+registryRead diagnostic generation uses the
/// same authenticated actor lease and kernel-owned RPC dispatcher as the
/// actual Harness SDK. No direct Command, model discovery, or extra grants.
#[cfg(windows)]
pub(crate) async fn run_windows_lpac_harness_preflight(
    host:Arc<KernelHost>,
    stage:Arc<kernel_environment::trusted_config::WindowsLpacStage>,
    broker:Arc<kernel_environment::trusted_config::PrivateConsoleProof>,
    actor_id:String, lease_token:String, expected_epoch:LeaseEpoch,
    shutdown:CancellationToken,bound_model:Option<String>,
    gate:Arc<crate::host::WindowsLaunchGate>,
    approval:Option<Arc<kernel_environment::trusted_config::WindowsApprovedHarness>>,
)->std::io::Result<std::process::ExitStatus>{
    struct ClaimGuard{host:Arc<KernelHost>,actor_id:String,epoch:LeaseEpoch}
    impl Drop for ClaimGuard{
        fn drop(&mut self){
            let _=self.host.storage.handle_crash(kernel_core::HandleCrashParams{
                actor_id:self.actor_id.clone(),expected_epoch:self.epoch,
                reason:"lpac_harness_generation_ended".into(),now_ms:KernelHost::now_ms(),
            });
        }
    }
    let _claim=ClaimGuard{host:host.clone(),actor_id:actor_id.clone(),epoch:expected_epoch};
    if let Some(resource)=&bound_model{
        if !resource.starts_with("/models/")||host.drivers.providers.find_descriptor(resource,"complete").await.is_none(){
            return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied,"no exact host-owned Windows model"));
        }
    }
    let mut child=gate.launch(||{
        if shutdown.is_cancelled(){return Err(std::io::Error::other("Windows actor stopped before launch"));}
        if let Some(approved)=&approval{
            approved.verify_enabled()?;
            if approved.preview().entry_sha256!=stage.bundle_digest(){return Err(std::io::Error::other("Windows stage approval mismatch"));}
        } else if !cfg!(feature="windows-runtime-fixture"){return Err(std::io::Error::other("Windows actor approval missing"));}
        stage.launch_checked(&broker,&actor_id,&lease_token,|phase|{
            #[cfg(feature="windows-runtime-fixture")]
            if std::env::var("DUYA_TEST_SCOPED_PAUSE_PHASE").as_deref()==Ok(phase){
                if let Some(marker)=std::env::var_os("DUYA_TEST_SCOPED_PAUSE_MARKER"){
                    let _=std::fs::write(marker,b"verified suspended process, not resumed");
                    let limit=std::time::Instant::now()+std::time::Duration::from_secs(30);
                    while !shutdown.is_cancelled()&&std::time::Instant::now()<limit{std::thread::sleep(std::time::Duration::from_millis(20));}
                }
            }
            let _=phase;
            if shutdown.is_cancelled(){return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied,"Windows owner revoked before native launch"));}
            Ok(())
        })
    })?;
    let (write,read,mut error)=child.take_pipes()?;
    let connection_shutdown=shutdown.child_token();
    let _connection_guard=connection_shutdown.clone().drop_guard();
    // Drain only bounded bytes; never let malicious stdout/stderr retain
    // local resources or turn diagnostics into an untrusted log channel.
    let stderr_stop=connection_shutdown.clone();
    let mut stderr_task=tokio::spawn(async move{
        use tokio::io::AsyncReadExt;
        let mut bytes=0usize;let mut buffer=[0u8;4096];
        loop{
            let size=tokio::select!{_ = stderr_stop.cancelled()=>break,r=error.read(&mut buffer)=>match r{Ok(0)|Err(_)=>break,Ok(n)=>n}};
            bytes=bytes.saturating_add(size);
            if bytes>64*1024{stderr_stop.cancel();break;}
        }
    });
    let mut connection=tokio::spawn(handle_local_stream(
        host,tokio::io::join(read,write),connection_shutdown.clone(),
        LocalIngress::VerifiedWindowsHarness,Some((actor_id,expected_epoch)),bound_model,None,
    ));
    let status=tokio::select!{
        biased;
        _=connection_shutdown.cancelled()=>{let _=child.kill();child.wait().await},
        status=child.wait()=>status,
        _=&mut connection=>{
            match tokio::time::timeout(std::time::Duration::from_secs(2),child.wait()).await{
                Ok(status)=>status,Err(_)=>{let _=child.kill();child.wait().await}
            }
        }
    };
    connection_shutdown.cancel();
    if !connection.is_finished(){let _=connection.await;}
    if !stderr_task.is_finished(){let _=tokio::time::timeout(std::time::Duration::from_secs(2),&mut stderr_task).await;}
    status
}

async fn handle_local_stream<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    host: Arc<KernelHost>,
    stream: S,
    shutdown: CancellationToken,
    ingress: LocalIngress,
    bound_actor: Option<(String, LeaseEpoch)>,
    _bound_model: Option<String>,
    #[cfg(windows)] scoped_owner:Option<Arc<dyn WindowsScopedOwnerControl>>,
) {
    let conn_id = format!("conn_{}", Ulid::new());
    let (read_half, mut write_half) = tokio::io::split(stream);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WireFrame>();

    let writer_shutdown = shutdown.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = tokio::select! {
            _ = writer_shutdown.cancelled() => None,
            frame = out_rx.recv() => frame,
        } {
            if let Ok(mut line) = serde_json::to_string(&frame) {
                line.push('\n');
                let result = tokio::select! {
                    _ = writer_shutdown.cancelled() => break,
                    result = write_half.write_all(line.as_bytes()) => result,
                };
                if result.is_err() {
                    break;
                }
            }
        }
    });

    let mut reader = BufReader::new(read_half);
    let mut line_buf = Vec::new();
    let mut role = ConnRole::Unbound;
    let reverse = ReverseInference::new();
    let mut inference_owner = false;
    let watch_tokens: Arc<DashMap<String, CancellationToken>> = Arc::new(DashMap::new());

    loop {
        line_buf.clear();
        let n = tokio::select! {
            _ = shutdown.cancelled() => break,
            r = read_local_frame(&mut reader, &mut line_buf) => match r {
                Ok(n) => n,
                Err(e) => {
                    debug!(%conn_id, error = %e, "connection read error");
                    break;
                }
            }
        };
        if n == 0 {
            break;
        }
        if line_buf.len() > MAX_FRAME_BYTES {
            let _ = out_tx.send(WireFrame::Reply {
                id: "frame_error".into(),
                ok: false,
                result: None,
                error: Some(KernelError::new(
                    KernelErrorCode::FrameTooLarge,
                    "frame exceeded 4 MiB hard limit",
                )),
            });
            break;
        }

        let frame: WireFrame = match serde_json::from_slice(&line_buf) {
            Ok(f) => f,
            Err(e) => {
                let _ = out_tx.send(WireFrame::Reply {
                    id: "frame_error".into(),
                    ok: false,
                    result: None,
                    error: Some(KernelError::new(
                        KernelErrorCode::InvalidFrame,
                        format!("invalid JSON frame: {e}"),
                    )),
                });
                continue;
            }
        };

        if let WireFrame::Reply { ref id, .. } = frame {
            if inference_owner && line_buf.len() <= 512 * 1024 {
                reverse.reply(&id.clone(), frame);
            }
            continue;
        }

        let WireFrame::Call {
            id,
            epoch,
            op,
            payload,
        } = frame
        else {
            continue;
        };

        #[cfg(windows)]
        if matches!(ingress,LocalIngress::VerifiedWindowsScopedOwner){
            let Some(control)=&scoped_owner else{break};
            if epoch.is_some()||!serde_json::to_vec(&payload).is_ok_and(|bytes|bytes.len()<=64*1024){
                send_err(&out_tx,id,KernelError::new(KernelErrorCode::InvalidArgument,"invalid scoped Windows owner frame"));continue;
            }
            if op=="kernel.health"{
                if payload!=json!({}){send_err(&out_tx,id,KernelError::new(KernelErrorCode::InvalidArgument,"invalid health payload"));continue;}
                let mut health=host.handle_health().await;
                health.capabilities=vec!["windows.scoped-harness.v1".into()];
                health.sandbox_mode=Some("enforce".into());health.sandbox_backend=Some("lpac-registryRead".into());
                send_ok(&out_tx,id,serde_json::to_value(health).unwrap());continue;
            }
            if matches!(op.as_str(),"windows.harness.inspect"|"windows.harness.install"|"windows.harness.cancel"|"windows.harness.list"|"windows.harness.disable"|"windows.session.review"|"windows.session.cancel"|"windows.session.create"|"windows.session.resume"|"windows.models.list"|"windows.models.configure"|"actors.list"){
                let result=tokio::select!{biased;_ = shutdown.cancelled()=>break,result=control.call(&op,payload)=>result};
                match result{Ok(result)=>send_ok(&out_tx,id,result),Err(error)=>send_err(&out_tx,id,error)}
                continue;
            }
            let exact=payload.get("actor_id").and_then(|v|v.as_str()).is_some_and(|actor|control.allows_actor(&op,actor));
            let admitted=match op.as_str(){
                "actors.get"|"actors.entries"=>exact,
                "channels.send"=>exact&&payload.get("priority").and_then(|v|v.as_str())==Some("normal")&&
                    payload.get("idempotency_key").and_then(|v|v.as_str()).is_some_and(|s|!s.is_empty()&&s.len()<=128),
                "journal.watch"=>exact&&watch_tokens.len()<4&&payload.get("include_children").and_then(|v|v.as_bool())!=Some(true)&&payload.get("include_ephemeral").and_then(|v|v.as_bool())!=Some(true),
                "journal.unwatch"=>payload.get("subscription_id").and_then(|v|v.as_str()).is_some_and(|sid|watch_tokens.contains_key(sid)),
                _=>false,
            };
            if !admitted{send_err(&out_tx,id,KernelError::new(KernelErrorCode::CapabilityDenied,"Windows scoped owner operation denied"));continue;}
            match dispatch_client_op(&host,&conn_id,&op,payload,out_tx.clone(),Arc::clone(&watch_tokens)).await{
                Ok(result)=>send_ok(&out_tx,id,result),Err(error)=>send_err(&out_tx,id,error),
            }
            continue;
        }

        // First Windows admission stage verifies transport against the real
        // host, not the full actor, provider or execution policy. Keep the
        // endpoint health-only until those gates have independent evidence.
        #[cfg(windows)]
        if matches!(ingress, LocalIngress::VerifiedWindowsOwner) {
            if op == "kernel.health" {
                let mut health = host.handle_health().await;
                // Never advertise capability that this currently gated
                // transport cannot invoke, even to the trusted owner.
                health.capabilities.clear();
                health.sandbox_mode = None;
                health.sandbox_backend = None;
                send_ok(&out_tx, id, serde_json::to_value(health).unwrap());
            } else {
                send_err(
                    &out_tx,
                    id,
                    KernelError::new(
                        KernelErrorCode::CapabilityDenied,
                        "Windows owner transport is limited to host health during activation",
                    ),
                );
            }
            continue;
        }

        #[cfg(all(windows, feature = "windows-runtime-fixture"))]
        if matches!(ingress, LocalIngress::VerifiedWindowsFixtureOwner) {
            const ACTOR: &str = "windows-owner-fixture-echo";
            let exact_actor = payload.get("actor_id").and_then(|value|value.as_str()) == Some(ACTOR);
            let admitted = match op.as_str() {
                "kernel.health" => {
                    let mut health=host.handle_health().await;
                    health.capabilities.clear();
                    health.sandbox_mode=None;
                    health.sandbox_backend=None;
                    send_ok(&out_tx,id,serde_json::to_value(health).unwrap());
                    continue;
                }
                "actors.get" => exact_actor,
                "journal.watch" => exact_actor && watch_tokens.is_empty()
                    && payload.get("include_children").and_then(|v|v.as_bool()) != Some(true)
                    && payload.get("include_ephemeral").and_then(|v|v.as_bool()) != Some(true),
                "journal.unwatch" => payload.get("subscription_id").and_then(|v|v.as_str())
                    .is_some_and(|sid|watch_tokens.contains_key(sid)),
                "channels.send" => exact_actor
                    && payload.get("idempotency_key").and_then(|v|v.as_str()) == Some("fixture-start")
                    && payload.get("payload") == Some(&json!({"question":"fixture request"}))
                    && payload.get("priority").and_then(|v|v.as_str()) == Some("normal"),
                _ => false,
            };
            if !admitted {
                send_err(&out_tx,id,KernelError::new(KernelErrorCode::CapabilityDenied,
                    "Windows fixture owner scope denied"));
                continue;
            }
            match dispatch_client_op(&host,&conn_id,&op,payload,out_tx.clone(),Arc::clone(&watch_tokens)).await {
                Ok(value)=>send_ok(&out_tx,id,value),
                Err(error)=>send_err(&out_tx,id,error),
            }
            continue;
        }

        #[cfg(windows)]
        if matches!(ingress, LocalIngress::VerifiedWindowsHarness) {
            // Only the explicit fixture lifecycle, and one exact model
            // where the trusted host actually installed it, is admitted.
            // All normal actor grants and lease checks still apply. No
            // local connection implies owner/file/process/network authority.
            let admitted_model_op = _bound_model.as_ref().is_some_and(|resource| {
                if op == "invoke" {
                    payload.get("resource").and_then(|v| v.as_str()) == Some(resource.as_str())
                        && payload.get("action").and_then(|v| v.as_str()) == Some("complete")
                } else {
                    matches!(op.as_str(), "cancel_call" | "resources.list")
                }
            });
            if !matches!(op.as_str(), "hello" | "heartbeat" | "bootstrap" | "receive" | "commit" | "park")
                && !admitted_model_op
            {
                send_err(&out_tx, id, KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "Windows actor transport is limited to diagnostic lifecycle",
                ));
                continue;
            }
            if !matches!(&role, ConnRole::Unbound) && op == "hello" {
                send_err(&out_tx, id, KernelError::new(
                    KernelErrorCode::Unauthorized, "actor already bound",
                ));
                break;
            }
        }

        if inference_owner {
            send_err(
                &out_tx,
                id,
                KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "inference owner connection only accepts kernel replies",
                ),
            );
            continue;
        }

        if is_process_jobs_client_op(&op) && !ingress.owner_authority() {
            send_err(
                &out_tx,
                id,
                KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "process jobs require a protected control plane",
                ),
            );
            continue;
        }

        // Bind role on first frame.
        if matches!(role, ConnRole::Unbound) {
            if ingress.allows_harness() && op == "hello" {
                let parsed: Result<HelloRequest, _> = serde_json::from_value(payload);
                match parsed {
                    Ok(req) => {
                        if bound_actor.as_ref().is_some_and(|(expected, _)| expected != &req.actor_id) {
                            send_err(&out_tx, id, KernelError::new(
                                KernelErrorCode::Unauthorized, "actor does not match owned process",
                            ));
                            break;
                        }
                        let aid = req.actor_id.clone();
                        match host
                            .handle_hello(req, conn_id.clone(), out_tx.clone())
                            .await
                        {
                            Ok(reply) => {
                                if bound_actor.as_ref().is_some_and(|(_, expected)| *expected != reply.epoch) {
                                    host.on_harness_disconnect(&aid, reply.epoch, &conn_id).await;
                                    send_err(&out_tx, id, KernelError::new(
                                        KernelErrorCode::StaleEpoch, "owned process lease epoch changed",
                                    ));
                                    break;
                                }
                                role = ConnRole::Harness {
                                    actor_id: aid,
                                    epoch: reply.epoch,
                                };
                                send_ok(&out_tx, id, serde_json::to_value(reply).unwrap());
                            }
                            Err(err) => {
                                send_err(&out_tx, id, err);
                                break;
                            }
                        }
                    }
                    Err(e) => {
                        send_err(
                            &out_tx,
                            id,
                            KernelError::new(
                                KernelErrorCode::InvalidArgument,
                                format!("invalid hello payload: {e}"),
                            ),
                        );
                        break;
                    }
                }
                continue;
            } else if ingress.allows_harness() && op == "warm.ready" {
                #[derive(serde::Deserialize)]
                struct WarmReadyRequest {
                    template: String,
                    warm_token: String,
                    protocol_version: String,
                }
                let req: WarmReadyRequest = match parse(payload) {
                    Ok(req) => req,
                    Err(err) => {
                        send_err(&out_tx, id, err);
                        break;
                    }
                };
                if !is_supported_protocol_version(&req.protocol_version) {
                    send_err(
                        &out_tx,
                        id,
                        KernelError::new(
                            KernelErrorCode::InvalidArgument,
                            format!("unsupported protocol_version {}", req.protocol_version),
                        ),
                    );
                    break;
                }
                let (assign_rx, stop_token) = match host
                    .register_warm_ready(&req.template, &req.warm_token)
                    .await
                {
                    Ok(reg) => reg,
                    Err(err) => {
                        send_err(&out_tx, id, err);
                        break;
                    }
                };
                struct WarmWaitGuard {
                    stop_token: CancellationToken,
                    armed: bool,
                }
                impl Drop for WarmWaitGuard {
                    fn drop(&mut self) {
                        if self.armed {
                            self.stop_token.cancel();
                        }
                    }
                }
                let mut guard = WarmWaitGuard {
                    stop_token,
                    armed: true,
                };
                line_buf.clear();
                let assigned = tokio::select! {
                    res = assign_rx => res,
                    _ = shutdown.cancelled() => break,
                    read_res = read_local_frame(&mut reader, &mut line_buf) => {
                        debug!(%conn_id, template = %req.template, ?read_res, "warm standby connection closed while idle");
                        break;
                    }
                };
                match assigned {
                    Ok((actor_id, lease_token)) => {
                        guard.armed = false;
                        send_ok(
                            &out_tx,
                            id,
                            json!({
                                "actor_id": actor_id,
                                "lease_token": lease_token,
                            }),
                        );
                        continue;
                    }
                    Err(_) => break,
                }
            } else if ingress.allows_client() && is_client_op(&op) {
                role = ConnRole::Client;
            } else {
                send_err(
                    &out_tx,
                    id,
                    KernelError::new(
                        KernelErrorCode::Unauthorized,
                        "first frame on harness connection must be 'hello'",
                    ),
                );
                break;
            }
        }

        if op == inference_reverse::REGISTER {
            if !ingress.owner_authority() || !matches!(role, ConnRole::Client) || inference_owner {
                send_err(
                    &out_tx,
                    id,
                    KernelError::new(
                        KernelErrorCode::Unauthorized,
                        "inference mount requires the protected local owner connection",
                    ),
                );
                continue;
            }
            let result = async {
                let req: RegisterProviderRequest = parse(payload)?;
                inference_reverse::validate(&req)?;
                host.handle_client_register_provider(
                    req,
                    Some(conn_id.clone()),
                    Some(reverse.dispatcher(&host, out_tx.clone())),
                )
                .await
            }
            .await;
            match result {
                Ok(value) => {
                    inference_owner = true;
                    send_ok(&out_tx, id, value);
                }
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }

        if matches!(role, ConnRole::Client) && op == "resources.register_provider" {
            match dispatch_client_op(
                &host,
                &conn_id,
                &op,
                payload,
                out_tx.clone(),
                Arc::clone(&watch_tokens),
            )
            .await
            {
                Ok(value) => send_ok(&out_tx, id, value),
                Err(error) => send_err(&out_tx, id, error),
            }
            continue;
        }

        // Dispatch concurrently so multiplexed calls (e.g. invoke + cancel_call + heartbeat) never block each other!
        let h = Arc::clone(&host);
        let tx = out_tx.clone();
        let role_cloned = role.clone();
        let cid = conn_id.clone();
        let watches = Arc::clone(&watch_tokens);
        tokio::spawn(async move {
            let res = match role_cloned {
                ConnRole::Harness {
                    actor_id,
                    epoch: bound_epoch,
                } => {
                    let req_epoch = epoch.unwrap_or(bound_epoch);
                    dispatch_harness_op(&h, &actor_id, req_epoch, &cid, &id, &op, payload).await
                }
                ConnRole::Client => {
                    dispatch_client_op(&h, &cid, &op, payload, tx.clone(), watches).await
                }
                ConnRole::Unbound => Err(KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "unbound connection",
                )),
            };
            match res {
                Ok(val) => send_ok(&tx, id, val),
                Err(err) => send_err(&tx, id, err),
            }
        });
    }

    reverse.close();
    // Connection closed: clean up watches, connection-scoped providers, or active harness lease.
    for entry in watch_tokens.iter() {
        entry.value().cancel();
    }
    match role {
        ConnRole::Harness { actor_id, epoch } => {
            host.on_harness_disconnect(&actor_id, epoch, &conn_id).await;
        }
        ConnRole::Client => {
            host.drivers
                .providers
                .unregister_by_connection(&conn_id)
                .await;
        }
        ConnRole::Unbound => {}
    }

    drop(out_tx);
    let _ = writer_task.await;
}

fn is_client_op(op: &str) -> bool {
    if matches!(
        op,
        "actors.list_children"
            | "actors.child_entries"
            | "actors.cancel_child"
            | "actors.wait_children"
            | "actors.capabilities_self"
    ) {
        return false;
    }
    op == inference_reverse::REGISTER
        || op.starts_with("actors.")
        || op.starts_with("channels.")
        || op.starts_with("journal.")
        || op.starts_with("harnesses.")
        || op.starts_with("secrets.")
        || op.starts_with("effects.")
        || op.starts_with("traps.")
        || is_process_jobs_client_op(op)
        || op.starts_with("kernel.")
        || matches!(
            op,
            "workspace.auto.prepare_apply"
                | "workspace.auto.consume_apply"
                | "resources.register_provider"
                | "resources.unregister_provider"
                | "resources.grant"
                | "resources.revoke"
                | "resources.grants"
                | "resources.set_grant_policies"
                | "resources.list"
                | "models.services.status"
                | "models.services.matches_serial_local_route"
        )
}

fn is_process_jobs_client_op(op: &str) -> bool {
    matches!(
        op,
        "process.jobs.read" | "process.jobs.cancel" | "process.jobs.detach"
    )
}

fn validate_job_id(job_id: &str) -> Result<(), KernelError> {
    if job_id.is_empty()
        || job_id.len() > 128
        || !job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':'))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "invalid process job id",
        ));
    }
    Ok(())
}

fn dispatch_process_jobs_client_op(
    host: &KernelHost,
    op: &str,
    payload: JsonValue,
) -> Result<JsonValue, KernelError> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        actor_id: String,
        job_id: String,
        after_seq: Option<u64>,
    }
    let req: Request = parse(payload)?;
    validate_job_id(&req.job_id)?;
    match op {
        "process.jobs.read" => {
            host.read_process_job(&req.actor_id, &req.job_id, req.after_seq.unwrap_or(0))
        }
        "process.jobs.cancel" => host.cancel_process_job(&req.actor_id, &req.job_id),
        "process.jobs.detach" => host.detach_process_job(&req.actor_id, &req.job_id),
        _ => unreachable!("only known job control-plane ops are dispatched"),
    }
}

fn send_ok(tx: &mpsc::UnboundedSender<WireFrame>, id: String, val: JsonValue) {
    let _ = tx.send(WireFrame::Reply {
        id,
        ok: true,
        result: Some(val),
        error: None,
    });
}

fn send_err(tx: &mpsc::UnboundedSender<WireFrame>, id: String, err: KernelError) {
    let _ = tx.send(WireFrame::Reply {
        id,
        ok: false,
        result: None,
        error: Some(err),
    });
}

fn parse<T: serde::de::DeserializeOwned>(v: JsonValue) -> Result<T, KernelError> {
    serde_json::from_value(v).map_err(|e| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("invalid payload: {e}"),
        )
    })
}

async fn dispatch_harness_op(
    host: &Arc<KernelHost>,
    actor_id: &str,
    epoch: LeaseEpoch,
    conn_id: &str,
    call_id: &str,
    op: &str,
    payload: JsonValue,
) -> Result<JsonValue, KernelError> {
    match op {
        "heartbeat" => Ok(serde_json::to_value(
            host.handle_heartbeat(actor_id, epoch, conn_id).await?,
        )
        .unwrap()),
        "bootstrap" => Ok(serde_json::to_value(
            host.handle_bootstrap(actor_id, epoch, conn_id).await?,
        )
        .unwrap()),
        "resources.list" => {
            let prefix = payload.get("prefix").and_then(|v| v.as_str());
            let resources = host
                .handle_harness_resources_list(actor_id, epoch, conn_id, prefix)
                .await?;
            Ok(json!({ "resources": resources }))
        }
        "receive" => {
            let timeout_ms = payload
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(30_000);
            host.handle_receive(actor_id, epoch, conn_id, timeout_ms)
                .await
        }
        "poll_steer" => {
            let limit = payload.get("limit").and_then(|v| v.as_u64()).unwrap_or(32) as u32;
            host.handle_poll_steer(actor_id, epoch, conn_id, limit)
                .await
        }
        "process.jobs.read_self" => {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Request {
                job_id: String,
                after_seq: Option<u64>,
            }
            let req: Request = parse(payload)?;
            validate_job_id(&req.job_id)?;
            host.read_own_process_job(
                actor_id,
                epoch,
                conn_id,
                &req.job_id,
                req.after_seq.unwrap_or(0),
            )
        }
        "process.jobs.cancel_self" => {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Request {
                job_id: String,
            }
            let req: Request = parse(payload)?;
            validate_job_id(&req.job_id)?;
            host.cancel_own_process_job(actor_id, epoch, conn_id, &req.job_id)
        }
        "invoke" => {
            let req: InvokeRequest = parse(payload)?;
            let reply = if req.resource.starts_with(inference_reverse::PREFIX) {
                let actor = host.storage.get_actor(actor_id)?.ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::Unauthorized,
                        "inference actor no longer exists",
                    )
                })?;
                inference_reverse::INVOCATION_IDENTITY
                    .scope(
                        inference_reverse::InvocationIdentity {
                            actor_id: actor_id.to_owned(),
                            epoch,
                            cancel_gen: actor.cancel_gen,
                        },
                        host.handle_invoke(actor_id, epoch, conn_id, call_id.to_string(), req),
                    )
                    .await?
            } else {
                host.handle_invoke(actor_id, epoch, conn_id, call_id.to_string(), req)
                    .await?
            };
            Ok(serde_json::to_value(reply).unwrap())
        }
        "cancel_call" => {
            let target = payload
                .get("target_call_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing target_call_id")
                })?;
            let cancelled = host.handle_cancel_call(actor_id, epoch, conn_id, target)?;
            Ok(json!({ "cancelled": cancelled }))
        }
        "resolve_effect" => {
            let req: ResolveEffectRequest = parse(payload)?;
            let eff = host.handle_resolve_effect(actor_id, epoch, conn_id, req)?;
            Ok(json!({ "effect": eff }))
        }
        "commit" => {
            let req: CommitRequest = parse(payload)?;
            let reply = host.handle_commit(actor_id, epoch, conn_id, req).await?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "exit" => {
            let req: duya_protocol::ActorExitRequest = parse(payload)?;
            let reply = host.handle_exit_actor(actor_id, epoch, conn_id, req)?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "park" => {
            let req: ParkRequest = parse(payload)?;
            let reply = host.handle_park(actor_id, epoch, conn_id, req).await?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "emit" => {
            let req: EmitRequest = parse(payload)?;
            host.handle_emit(actor_id, epoch, conn_id, req)
        }
        "cancel_traps" => {
            let req: CancelTrapsRequest = parse(payload)?;
            let reply = host.handle_cancel_traps(actor_id, epoch, conn_id, req)?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "alarm.schedule" => {
            let req: ScheduleAlarmRequest = parse(payload)?;
            let reply = host.handle_alarm_schedule(actor_id, epoch, conn_id, req)?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "alarm.cancel" => {
            let req: CancelAlarmRequest = parse(payload)?;
            host.handle_alarm_cancel(actor_id, epoch, conn_id, req)
        }
        "alarm.list" => {
            let reply = host.handle_alarm_list(actor_id, epoch, conn_id)?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "spawn" => {
            let req: SyscallSpawnRequest = parse(payload)?;
            let reply = host
                .handle_syscall_spawn(actor_id, epoch, conn_id, req)
                .await?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "actors.child_entries" => {
            let req: ClientListActorEntriesRequest = parse(payload)?;
            Ok(serde_json::to_value(
                host.handle_syscall_child_entries(actor_id, epoch, conn_id, req)?,
            )
            .unwrap())
        }
        "actors.list_children" => {
            let req: SyscallListActorsRequest = parse(payload)?;
            Ok(
                serde_json::to_value(host.handle_syscall_list(actor_id, epoch, conn_id, req)?)
                    .unwrap(),
            )
        }
        "actors.cancel_child" => {
            let req: SyscallCancelActorRequest = parse(payload)?;
            Ok(serde_json::to_value(
                host.handle_syscall_cancel(actor_id, epoch, conn_id, req)
                    .await?,
            )
            .unwrap())
        }
        "actors.wait_children" => {
            let req: SyscallWaitActorsRequest = parse(payload)?;
            Ok(serde_json::to_value(
                host.handle_syscall_wait(actor_id, epoch, conn_id, req)
                    .await?,
            )
            .unwrap())
        }
        "actors.capabilities_self" => Ok(serde_json::to_value(
            host.handle_syscall_capabilities(actor_id, epoch, conn_id)?,
        )
        .unwrap()),
        "send" => {
            let req: SyscallSendRequest = parse(payload)?;
            host.handle_syscall_send(actor_id, epoch, conn_id, req)
                .await
        }
        other => Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("unknown harness syscall: {other}"),
        )),
    }
}

async fn dispatch_client_op(
    host: &Arc<KernelHost>,
    client_id: &str,
    op: &str,
    payload: JsonValue,
    out_tx: mpsc::UnboundedSender<WireFrame>,
    watch_tokens: Arc<DashMap<String, CancellationToken>>,
) -> Result<JsonValue, KernelError> {
    match op {
        op if is_process_jobs_client_op(op) => dispatch_process_jobs_client_op(host, op, payload),
        "harnesses.register" => {
            let name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| KernelError::new(KernelErrorCode::InvalidArgument, "missing name"))?
                .to_string();
            let spec: HarnessSpec = parse(payload.get("spec").cloned().ok_or_else(|| {
                KernelError::new(KernelErrorCode::InvalidArgument, "missing spec")
            })?)?;
            let contract_slots: std::collections::BTreeMap<
                String,
                duya_protocol::ContractSlotBindingRecord,
            > = match payload.get("contract_slots") {
                Some(value) if !value.is_null() => parse(value.clone())?,
                _ => std::collections::BTreeMap::new(),
            };
            host.handle_client_register_harness(name.clone(), spec, contract_slots)
                .await;
            Ok(json!({ "registered": true, "name": name }))
        }
        "harnesses.unregister" => {
            let name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing name")
                })?;
            let removed = host.handle_client_unregister_harness(name).await;
            Ok(json!({ "unregistered": removed }))
        }
        "actors.spawn" => {
            let req: ClientSpawnActorRequest = parse(payload)?;
            Ok(serde_json::to_value(host.handle_client_spawn(req).await?).unwrap())
        }
        "actors.fork" => {
            let req: ClientForkActorRequest = parse(payload)?;
            Ok(serde_json::to_value(host.handle_client_fork(req).await?).unwrap())
        }
        "actors.rewind" => {
            let req: ClientRewindActorRequest = parse(payload)?;
            Ok(serde_json::to_value(host.handle_client_rewind(req).await?).unwrap())
        }
        "actors.get" => {
            let aid = payload
                .get("actor_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing actor_id")
                })?;
            let actor = host.storage.get_actor(aid)?.ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::ActorNotFound,
                    format!("actor not found: {aid}"),
                )
            })?;
            Ok(json!({ "actor": actor }))
        }
        "actors.entries" => {
            let req: ClientListActorEntriesRequest = parse(payload)?;
            let reply = host.storage.list_actor_entries(&req)?;
            Ok(serde_json::to_value(reply).unwrap())
        }
        "actors.list" => {
            let status: Option<ActorStatus> = payload
                .get("status")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| KernelError::new(KernelErrorCode::InvalidArgument, e.to_string()))?;
            let parent = payload.get("parent_actor_id").and_then(|v| v.as_str());
            let limit = payload.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as u32;
            let before_time = payload.get("before_created_at_ms").and_then(|v| v.as_i64());
            let before_id = payload.get("before_actor_id").and_then(|v| v.as_str());
            let before = match (before_time, before_id) {
                (None, None) => None,
                (Some(time), Some(id)) if !id.is_empty() => Some((time, id)),
                _ => {
                    return Err(KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        "incomplete actor list cursor",
                    ));
                }
            };
            let actors = host.storage.list_actors(status, parent, limit, before)?;
            Ok(json!({ "actors": actors }))
        }
        "actors.signal" => {
            let req: ClientSignalActorRequest = parse(payload)?;
            host.handle_client_signal(req).await
        }
        "channels.send" => {
            let req: ClientSendChannelRequest = parse(payload)?;
            Ok(
                serde_json::to_value(host.handle_client_send_channel(client_id, req).await?)
                    .unwrap(),
            )
        }
        "journal.watch" => {
            let req: WatchJournalRequest = parse(payload)?;
            let sub_id = format!("sub_{}", Ulid::new());
            let cancel = CancellationToken::new();
            watch_tokens.insert(sub_id.clone(), cancel.clone());

            // Transaction E step 1: subscribe to live broadcast BEFORE querying SQLite!
            let mut rx = host.broadcaster.subscribe();
            let h = Arc::clone(host);
            let sid = sub_id.clone();
            tokio::spawn(async move {
                let mut last_sent: HashMap<String, u64> = HashMap::new();
                // Step 2 & 3: backfill history from read pool.
                if let Ok(history) =
                    h.read_journal_backfill(&req.actor_id, req.from_seq, req.include_children)
                {
                    for ev in history {
                        last_sent
                            .entry(ev.actor_id.clone())
                            .and_modify(|s| *s = (*s).max(ev.seq))
                            .or_insert(ev.seq);
                        if out_tx
                            .send(WireFrame::Push {
                                event: PushEvent::JournalEvent {
                                    subscription_id: sid.clone(),
                                    event: ev,
                                },
                            })
                            .is_err()
                        {
                            return;
                        }
                    }
                }
                // Step 4: drain live stream with seq deduplication.
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        item = rx.recv() => match item {
                            Ok(LiveBroadcastItem::Journal(ev)) => {
                                let matches = if req.include_children {
                                    h.broadcaster.is_descendant_of(&req.actor_id, &ev.actor_id).await
                                } else {
                                    ev.actor_id == req.actor_id
                                };
                                if !matches {
                                    continue;
                                }
                                let prev = last_sent.get(&ev.actor_id).copied().unwrap_or(0);
                                if ev.seq <= prev {
                                    continue;
                                }
                                last_sent.insert(ev.actor_id.clone(), ev.seq);
                                if out_tx.send(WireFrame::Push {
                                    event: PushEvent::JournalEvent {
                                        subscription_id: sid.clone(),
                                        event: ev,
                                    }
                                }).is_err() {
                                    break;
                                }
                            }
                            Ok(LiveBroadcastItem::Delta { actor_id, call_id, chunk_index, data }) => {
                                if !req.include_ephemeral {
                                    continue;
                                }
                                let matches = if req.include_children {
                                    h.broadcaster.is_descendant_of(&req.actor_id, &actor_id).await
                                } else {
                                    actor_id == req.actor_id
                                };
                                if !matches {
                                    continue;
                                }
                                if out_tx.send(WireFrame::Push {
                                    event: PushEvent::Delta { actor_id, call_id, chunk_index, data }
                                }).is_err() {
                                    break;
                                }
                            }
                            Ok(LiveBroadcastItem::Ephemeral { actor_id, topic, correlation_id, coalesce, payload }) => {
                                if !req.include_ephemeral {
                                    continue;
                                }
                                let matches = if req.include_children {
                                    h.broadcaster.is_descendant_of(&req.actor_id, &actor_id).await
                                } else {
                                    actor_id == req.actor_id
                                };
                                if !matches {
                                    continue;
                                }
                                if out_tx.send(WireFrame::Push {
                                    event: PushEvent::Ephemeral {
                                        actor_id,
                                        topic,
                                        correlation_id,
                                        coalesce,
                                        payload,
                                    }
                                }).is_err() {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                // Re-backfill from SQLite on lag.
                                let root_seq = last_sent.get(&req.actor_id).copied().unwrap_or(req.from_seq);
                                if let Ok(backfill) = h.read_journal_backfill(&req.actor_id, root_seq, req.include_children) {
                                    for ev in backfill {
                                        let prev = last_sent.get(&ev.actor_id).copied().unwrap_or(0);
                                        if ev.seq <= prev {
                                            continue;
                                        }
                                        last_sent.insert(ev.actor_id.clone(), ev.seq);
                                        let _ = out_tx.send(WireFrame::Push {
                                            event: PushEvent::JournalEvent {
                                                subscription_id: sid.clone(),
                                                event: ev,
                                            }
                                        });
                                    }
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            });

            Ok(serde_json::to_value(WatchJournalReply {
                subscription_id: sub_id,
            })
            .unwrap())
        }
        "journal.unwatch" => {
            let sid = payload
                .get("subscription_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing subscription_id")
                })?;
            if let Some((_, tok)) = watch_tokens.remove(sid) {
                tok.cancel();
            }
            Ok(json!({ "ok": true }))
        }
        "resources.register_provider" => {
            let req: RegisterProviderRequest = parse(payload)?;
            if inference_reverse::reserved_prefix(&req.prefix) {
                return Err(KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "inference mount is reserved for the local owner connection",
                ));
            }
            host.handle_client_register_provider(req, Some(client_id.to_string()), None)
                .await
        }
        "resources.unregister_provider" => {
            let prefix = payload
                .get("prefix")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing prefix")
                })?;
            if inference_reverse::reserved_prefix(prefix) {
                return Err(KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "inference mount ends with its owner connection",
                ));
            }
            let removed = host.drivers.providers.unregister(prefix).await?;
            Ok(json!({ "unregistered": removed }))
        }
        "resources.list" => {
            let prefix = payload.get("prefix").and_then(|v| v.as_str());
            let all = host.drivers.list_all_descriptors().await;
            let filtered: Vec<_> = all
                .into_iter()
                .filter(|d| prefix.is_none_or(|p| d.resource.starts_with(p)))
                .collect();
            Ok(json!({ "resources": filtered }))
        }
        "resources.grants" => {
            #[derive(serde::Deserialize)]
            struct Request {
                actor_id: String,
            }
            let req: Request = parse(payload)?;
            Ok(json!({ "grants": host.storage.list_grants(&req.actor_id)? }))
        }
        "resources.set_grant_policies" => {
            #[derive(serde::Deserialize)]
            struct Request {
                actor_id: String,
                policies: BTreeMap<GrantId, GrantPolicy>,
            }
            let req: Request = parse(payload)?;
            host.handle_client_set_grant_policies(&req.actor_id, req.policies)
                .await
        }
        "resources.grant" => {
            let aid = payload
                .get("actor_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing actor_id")
                })?;
            let grant: GrantSpec = parse(payload.get("grant").cloned().ok_or_else(|| {
                KernelError::new(KernelErrorCode::InvalidArgument, "missing grant")
            })?)?;
            host.handle_client_add_grant(aid, grant).await
        }
        "resources.revoke" => {
            let aid = payload
                .get("actor_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing actor_id")
                })?;
            let gid = payload
                .get("grant_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing grant_id")
                })?;
            host.handle_client_revoke_grant(aid, gid).await
        }
        "secrets.set" => {
            let req: SetSecretRequest = parse(payload)?;
            Ok(host.handle_client_set_secret(req).await)
        }
        "secrets.delete" => {
            let name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing name")
                })?;
            let deleted = host.drivers.secrets.delete(name);
            Ok(json!({ "deleted": deleted }))
        }
        "effects.list" => {
            let aid = payload
                .get("actor_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing actor_id")
                })?;
            let status: Option<EffectStatus> = payload
                .get("status")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| KernelError::new(KernelErrorCode::InvalidArgument, e.to_string()))?;
            let effects = host.storage.list_effects(aid, status)?;
            Ok(json!({ "effects": effects }))
        }
        "effects.resolve" => {
            let aid = payload
                .get("actor_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing actor_id")
                })?
                .to_string();
            let key = payload
                .get("idempotency_key")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing idempotency_key")
                })?
                .to_string();
            let resolution: EffectResolution =
                parse(payload.get("resolution").cloned().ok_or_else(|| {
                    KernelError::new(KernelErrorCode::InvalidArgument, "missing resolution")
                })?)?;
            let actual_usage: Option<UsageTotals> = payload
                .get("actual_usage")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| KernelError::new(KernelErrorCode::InvalidArgument, e.to_string()))?;
            let eff = host.storage.reconcile_effect(ReconcileEffectParams {
                actor_id: aid.clone(),
                fence: None,
                idempotency_key: key,
                resolution,
                reconciled_by: format!("client:{client_id}"),
                evidence: payload.get("evidence").cloned(),
                result: payload.get("result").cloned(),
                actual_usage,
                now_ms: KernelHost::now_ms(),
            })?;
            host.publish_new_journal_events(&aid);
            Ok(json!({ "effect": eff }))
        }
        "workspace.auto.prepare_apply" | "workspace.auto.consume_apply" => {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct PrepareApply {
                actor_id: String,
                workspace_id: String,
                digest: String,
            }
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct ConsumeApply {
                trap_id: String,
                workspace_id: String,
                digest: String,
            }
            let approval = |workspace_id, digest| AutoWorkspaceApplyApproval {
                workspace_id,
                digest,
                connection_id: client_id.to_string(),
                now_ms: KernelHost::now_ms(),
            };
            if op == "workspace.auto.prepare_apply" {
                let req: PrepareApply = parse(payload)?;
                let trap_id = host.storage.prepare_auto_workspace_apply(
                    req.actor_id.clone(),
                    approval(req.workspace_id, req.digest),
                )?;
                host.publish_new_journal_events(&req.actor_id);
                Ok(json!({ "trap_id": trap_id }))
            } else {
                let req: ConsumeApply = parse(payload)?;
                let actor_id = host.storage.consume_auto_workspace_apply(
                    req.trap_id,
                    approval(req.workspace_id, req.digest),
                )?;
                host.publish_new_journal_events(&actor_id);
                Ok(json!({ "ok": true }))
            }
        }
        "traps.list" => {
            let aid = payload.get("actor_id").and_then(|v| v.as_str());
            let status: Option<TrapStatus> = payload
                .get("status")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| KernelError::new(KernelErrorCode::InvalidArgument, e.to_string()))?;
            let traps = host.storage.list_traps(aid, status)?;
            Ok(json!({ "traps": traps }))
        }
        "traps.resolve" => {
            let req: ResolveTrapRequest = parse(payload)?;
            Ok(
                serde_json::to_value(host.handle_client_resolve_trap(client_id, req).await?)
                    .unwrap(),
            )
        }
        "models.services.matches_serial_local_route" => {
            let profile = payload
                .get("profile")
                .and_then(JsonValue::as_str)
                .unwrap_or_default();
            let endpoint = payload
                .get("endpoint")
                .and_then(JsonValue::as_str)
                .unwrap_or_default();
            Ok(
                json!({ "matches": host.drivers.providers.model_services.matches_serial_local_route(profile, endpoint) }),
            )
        }
        "models.services.status" => {
            Ok(json!({ "providers": host.drivers.providers.model_services.status() }))
        }
        "kernel.health" => Ok(serde_json::to_value(host.handle_health().await).unwrap()),
        other => Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("unknown client operation: {other}"),
        )),
    }
}
