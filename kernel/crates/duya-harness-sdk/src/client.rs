//! Async client for the Duya Harness Syscall ABI. Local transport is Unix-only until a protected native endpoint is available.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use duya_protocol::{
    AlarmRecord, BootstrapReply, CallId, CancelAlarmRequest, CancelTrapsReply,
    CancelTrapsRequest, ChannelMessage, CommitReply, CommitRequest, ConnectionId,
    DEFAULT_HEARTBEAT_INTERVAL_MS, EmitRequest, InvokeReply, InvokeRequest, JsonValue,
    KernelError, KernelErrorCode, LeaseEpoch, ListAlarmsReply, MAX_FRAME_BYTES, OutOfBandSignal,
    PROTOCOL_VERSION, ParkReply, ParkRequest, PushEvent, ResolveEffectRequest, ResourceDescriptor,
    ScheduleAlarmRequest, SyscallSendRequest, SyscallSpawnReply, SyscallSpawnRequest, WireFrame,
};
use serde_json::json;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

type DeltaCallback = Box<dyn FnMut(JsonValue, u64) + Send>;
type PendingMap = HashMap<CallId, oneshot::Sender<Result<JsonValue, HarnessSdkError>>>;
type DeltaMap = HashMap<CallId, DeltaCallback>;

/// Errors returned by [`HarnessConnection`] operations.
#[derive(Debug, Error)]
pub enum HarnessSdkError {
    /// Structured error returned by `duya-kerneld`.
    #[error("{0}")]
    Kernel(#[from] KernelError),
    /// Underlying local transport I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// JSON serialization or deserialization failure.
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    /// Required environment variable is missing or empty.
    #[error("missing required environment variable: {0}")]
    MissingEnv(&'static str),
    /// The socket connection has been closed.
    #[error("kernel connection closed")]
    Closed,
    /// Unexpected wire frame or malformed payload from the kernel.
    #[error("protocol error: {0}")]
    Protocol(String),
}

impl HarnessSdkError {
    /// Returns `true` if this error indicates the actor's lease epoch was lost or expired.
    pub fn is_lease_lost(&self) -> bool {
        matches!(
            self,
            Self::Kernel(err)
                if matches!(
                    err.code,
                    KernelErrorCode::StaleEpoch | KernelErrorCode::LeaseExpired
                )
        )
    }

    /// Returns `true` if the kernel marked this error as safe to retry.
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Kernel(err) if err.retryable)
    }
}

/// Removes a streaming delta callback if the enclosing future completes, errors, or is dropped.
struct DeltaGuard {
    deltas: Arc<Mutex<DeltaMap>>,
    call_id: CallId,
}

impl Drop for DeltaGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.deltas.lock() {
            guard.remove(&self.call_id);
        }
    }
}

/// Authenticated, multiplexed NDJSON connection from a Harness process to `duya-kerneld`.
pub struct HarnessConnection {
    actor_id: String,
    epoch: LeaseEpoch,
    connection_id: ConnectionId,
    server_version: String,
    protocol_version: String,
    negotiated_features: Vec<String>,
    out_tx: mpsc::UnboundedSender<WireFrame>,
    pending: Arc<Mutex<PendingMap>>,
    deltas: Arc<Mutex<DeltaMap>>,
    cancel_token: Arc<Mutex<CancellationToken>>,
    lease_lost_token: CancellationToken,
    closed_token: CancellationToken,
    shutdown_token: CancellationToken,
    next_call_id: AtomicU64,
    reader_task: Option<JoinHandle<()>>,
    writer_task: Option<JoinHandle<()>>,
    heartbeat_task: Option<JoinHandle<()>>,
}

impl HarnessConnection {
    /// Connects using `DUYA_KERNEL_SOCKET`, `DUYA_ACTOR_ID`, and `DUYA_LEASE_TOKEN`.
    pub async fn connect_from_env() -> Result<Self, HarnessSdkError> {
        let socket_path = non_empty_env("DUYA_KERNEL_SOCKET")?;
        let actor_id = non_empty_env("DUYA_ACTOR_ID")?;
        let lease_token = non_empty_env("DUYA_LEASE_TOKEN")?;
        Self::connect(socket_path, actor_id, lease_token).await
    }

    /// Connects to `duya-kerneld` and performs the `hello` handshake with no optional features.
    pub async fn connect(
        socket_path: impl AsRef<Path>,
        actor_id: impl Into<String>,
        lease_token: impl Into<String>,
    ) -> Result<Self, HarnessSdkError> {
        Self::connect_with_features(socket_path, actor_id, lease_token, Vec::new()).await
    }

    /// Connects to `duya-kerneld` and negotiates optional protocol features during `hello`.
    pub async fn connect_with_features(
        socket_path: impl AsRef<Path>,
        actor_id: impl Into<String>,
        lease_token: impl Into<String>,
        supported_features: Vec<String>,
    ) -> Result<Self, HarnessSdkError> {
        let actor_id = actor_id.into();
        let lease_token = lease_token.into();
        let (read_half, mut write_half) = connect_local(socket_path.as_ref()).await?;
        let mut reader = BufReader::new(read_half);

        // Build and parse hello as dynamic JSON so the handshake remains wire-compatible
        // across protocol versions that add optional feature-negotiation fields.
        let hello_call_id = "call_1".to_owned();
        let hello_frame = WireFrame::Call {
            id: hello_call_id.clone(),
            epoch: None,
            op: "hello".to_owned(),
            payload: json!({
                "actor_id": actor_id,
                "lease_token": lease_token,
                "protocol_version": PROTOCOL_VERSION,
                "supported_features": supported_features,
            }),
        };
        let mut line = serde_json::to_string(&hello_frame)?;
        line.push('\n');
        write_half.write_all(line.as_bytes()).await?;
        write_half.flush().await?;

        let reply_val = read_hello_reply(&mut reader, &hello_call_id).await?;
        let epoch = reply_val
            .get("epoch")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| HarnessSdkError::Protocol("hello reply missing integer 'epoch'".into()))?;
        let connection_id = reply_val
            .get("connection_id")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .ok_or_else(|| {
                HarnessSdkError::Protocol("hello reply missing string 'connection_id'".into())
            })?;
        let heartbeat_interval_ms = reply_val
            .get("heartbeat_interval_ms")
            .and_then(|v| v.as_i64())
            .filter(|ms| *ms > 0)
            .unwrap_or(DEFAULT_HEARTBEAT_INTERVAL_MS);
        let server_version = reply_val
            .get("server_version")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .ok_or_else(|| {
                HarnessSdkError::Protocol("hello reply missing string 'server_version'".into())
            })?;
        let protocol_version = reply_val
            .get("protocol_version")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| PROTOCOL_VERSION.to_owned());
        let negotiated_features = reply_val
            .get("negotiated_features")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();

        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WireFrame>();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let deltas: Arc<Mutex<DeltaMap>> = Arc::new(Mutex::new(HashMap::new()));
        let cancel_token = Arc::new(Mutex::new(CancellationToken::new()));
        let lease_lost_token = CancellationToken::new();
        let closed_token = CancellationToken::new();
        let shutdown_token = CancellationToken::new();

        let writer_closed = closed_token.clone();
        let writer_shutdown = shutdown_token.clone();
        let writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = writer_shutdown.cancelled() => break,
                    maybe_frame = out_rx.recv() => {
                        let Some(frame) = maybe_frame else { break };
                        let Ok(mut encoded) = serde_json::to_string(&frame) else { continue };
                        encoded.push('\n');
                        if write_half.write_all(encoded.as_bytes()).await.is_err() {
                            writer_closed.cancel();
                            break;
                        }
                    }
                }
            }
        });

        let reader_pending = Arc::clone(&pending);
        let reader_deltas = Arc::clone(&deltas);
        let reader_cancel = Arc::clone(&cancel_token);
        let reader_lease_lost = lease_lost_token.clone();
        let reader_closed = closed_token.clone();
        let reader_shutdown = shutdown_token.clone();
        let reader_task = tokio::spawn(async move {
            let mut line_buf = Vec::new();
            loop {
                line_buf.clear();
                let bytes_read = tokio::select! {
                    _ = reader_shutdown.cancelled() => break,
                    res = reader.read_until(b'\n', &mut line_buf) => match res {
                        Ok(n) => n,
                        Err(_) => break,
                    }
                };
                if bytes_read == 0 {
                    break;
                }
                if line_buf.len() > MAX_FRAME_BYTES {
                    fail_all_pending(
                        &reader_pending,
                        "frame exceeded MAX_FRAME_BYTES limit",
                    );
                    break;
                }
                let frame: WireFrame = match serde_json::from_slice(&line_buf) {
                    Ok(f) => f,
                    Err(_) => continue,
                };
                match frame {
                    WireFrame::Reply {
                        id,
                        ok,
                        result,
                        error,
                    } => {
                        let res = if ok {
                            Ok(result.unwrap_or(JsonValue::Null))
                        } else {
                            let err = error.unwrap_or_else(|| {
                                KernelError::new(
                                    KernelErrorCode::InternalError,
                                    "error reply missing error payload",
                                )
                            });
                            let sdk_err = HarnessSdkError::Kernel(err);
                            if sdk_err.is_lease_lost() {
                                reader_lease_lost.cancel();
                            }
                            Err(sdk_err)
                        };
                        if let Some(tx) = reader_pending
                            .lock()
                            .ok()
                            .and_then(|mut map| map.remove(&id))
                        {
                            let _ = tx.send(res);
                        }
                    }
                    WireFrame::Push { event } => match event {
                        PushEvent::Signal { signal, .. } => {
                            if matches!(signal, OutOfBandSignal::Cancel | OutOfBandSignal::Kill)
                                && let Ok(guard) = reader_cancel.lock()
                            {
                                guard.cancel();
                            }
                        }
                        PushEvent::Delta {
                            call_id,
                            chunk_index,
                            data,
                            ..
                        } => {
                            if let Ok(mut guard) = reader_deltas.lock()
                                && let Some(cb) = guard.get_mut(&call_id)
                            {
                                cb(data, chunk_index);
                            }
                        }
                        PushEvent::Ephemeral { .. } | PushEvent::JournalEvent { .. } => {}
                    },
                    WireFrame::Call { .. } => {}
                }
            }

            reader_closed.cancel();
            if let Ok(mut guard) = reader_deltas.lock() {
                guard.clear();
            }
            if let Ok(mut guard) = reader_pending.lock() {
                for (_, tx) in guard.drain() {
                    let _ = tx.send(Err(HarnessSdkError::Closed));
                }
            }
        });

        let hb_interval_ms = u64::try_from(heartbeat_interval_ms)
            .unwrap_or(DEFAULT_HEARTBEAT_INTERVAL_MS as u64)
            .max(1);
        let hb_out_tx = out_tx.clone();
        let hb_pending = Arc::clone(&pending);
        let hb_lease_lost = lease_lost_token.clone();
        let hb_closed = closed_token.clone();
        let hb_shutdown = shutdown_token.clone();
        let mut hb_seq = 1_u64;
        let heartbeat_task = tokio::spawn(async move {
            let period = Duration::from_millis(hb_interval_ms);
            let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    _ = hb_shutdown.cancelled() => break,
                    _ = hb_closed.cancelled() => break,
                    _ = hb_lease_lost.cancelled() => break,
                    _ = ticker.tick() => {
                        hb_seq += 1;
                        let call_id = format!("hb_{hb_seq}");
                        let (tx, rx) = oneshot::channel();
                        if let Ok(mut map) = hb_pending.lock() {
                            map.insert(call_id.clone(), tx);
                        } else {
                            break;
                        }
                        let frame = WireFrame::Call {
                            id: call_id.clone(),
                            epoch: Some(epoch),
                            op: "heartbeat".to_owned(),
                            payload: json!({}),
                        };
                        if hb_out_tx.send(frame).is_err() {
                            if let Ok(mut map) = hb_pending.lock() {
                                map.remove(&call_id);
                            }
                            break;
                        }
                        let outcome = tokio::select! {
                            _ = hb_shutdown.cancelled() => break,
                            _ = hb_closed.cancelled() => break,
                            _ = hb_lease_lost.cancelled() => break,
                            res = rx => res,
                        };
                        match outcome {
                            Ok(Ok(_)) => {}
                            Ok(Err(err)) if err.is_lease_lost() => {
                                hb_lease_lost.cancel();
                                break;
                            }
                            Ok(Err(HarnessSdkError::Closed | HarnessSdkError::Io(_))) | Err(_) => {
                                break;
                            }
                            Ok(Err(_)) => {}
                        }
                    }
                }
            }
        });

        Ok(Self {
            actor_id,
            epoch,
            connection_id,
            server_version,
            protocol_version,
            negotiated_features,
            out_tx,
            pending,
            deltas,
            cancel_token,
            lease_lost_token,
            closed_token,
            shutdown_token,
            next_call_id: AtomicU64::new(2),
            reader_task: Some(reader_task),
            writer_task: Some(writer_task),
            heartbeat_task: Some(heartbeat_task),
        })
    }

    pub fn actor_id(&self) -> &str {
        &self.actor_id
    }

    pub fn epoch(&self) -> LeaseEpoch {
        self.epoch
    }

    pub fn connection_id(&self) -> &str {
        &self.connection_id
    }

    pub fn server_version(&self) -> &str {
        &self.server_version
    }

    pub fn protocol_version(&self) -> &str {
        &self.protocol_version
    }

    pub fn negotiated_features(&self) -> &[String] {
        &self.negotiated_features
    }

    /// Returns a clone of the current turn cancellation token.
    ///
    /// Triggered by out-of-band `CANCEL` or `KILL` push signals without closing the socket.
    pub fn cancel_token(&self) -> CancellationToken {
        self.cancel_token
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Replaces the current turn cancellation token with a fresh uncancelled token.
    pub fn reset_cancel_token(&self) {
        if let Ok(mut guard) = self.cancel_token.lock() {
            *guard = CancellationToken::new();
        }
    }

    /// Returns the token that is cancelled once `STALE_EPOCH` or `LEASE_EXPIRED` is observed.
    pub fn lease_lost_token(&self) -> CancellationToken {
        self.lease_lost_token.clone()
    }

    /// Returns `true` if this connection has observed `STALE_EPOCH` or `LEASE_EXPIRED`.
    pub fn is_lease_lost(&self) -> bool {
        self.lease_lost_token.is_cancelled()
    }

    pub async fn bootstrap(&self) -> Result<BootstrapReply, HarnessSdkError> {
        let val = self.call_raw("bootstrap", json!({}), None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn list_resources(
        &self,
        prefix: Option<&str>,
    ) -> Result<Vec<ResourceDescriptor>, HarnessSdkError> {
        let payload = match prefix {
            Some(p) => json!({ "prefix": p }),
            None => json!({}),
        };
        let val = self.call_raw("resources.list", payload, None).await?;
        let resources = val
            .get("resources")
            .cloned()
            .ok_or_else(|| {
                HarnessSdkError::Protocol("resources.list reply missing 'resources'".into())
            })?;
        Ok(serde_json::from_value(resources)?)
    }

    pub async fn receive(
        &self,
        timeout_ms: u64,
    ) -> Result<Option<ChannelMessage>, HarnessSdkError> {
        let val = self
            .call_raw("receive", json!({ "timeout_ms": timeout_ms }), None)
            .await?;
        match val.get("message") {
            Some(JsonValue::Null) | None => Ok(None),
            Some(msg) => Ok(Some(serde_json::from_value(msg.clone())?)),
        }
    }

    pub async fn poll_steer(&self, limit: usize) -> Result<Vec<ChannelMessage>, HarnessSdkError> {
        let val = self
            .call_raw("poll_steer", json!({ "limit": limit }), None)
            .await?;
        let messages = val
            .get("messages")
            .cloned()
            .ok_or_else(|| HarnessSdkError::Protocol("poll_steer reply missing 'messages'".into()))?;
        Ok(serde_json::from_value(messages)?)
    }

    pub async fn invoke(&self, req: InvokeRequest) -> Result<InvokeReply, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        let val = self.call_raw("invoke", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    /// Invokes a resource with `stream: true` and delivers each pushed `Delta` chunk to `on_delta`.
    pub async fn invoke_streaming<F>(
        &self,
        mut req: InvokeRequest,
        on_delta: F,
    ) -> Result<InvokeReply, HarnessSdkError>
    where
        F: FnMut(JsonValue, u64) + Send + 'static,
    {
        req.stream = true;
        let payload = serde_json::to_value(req)?;
        let val = self
            .call_raw("invoke", payload, Some(Box::new(on_delta)))
            .await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn commit(&self, req: CommitRequest) -> Result<CommitReply, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        let val = self.call_raw("commit", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn park(&self, req: ParkRequest) -> Result<ParkReply, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        let val = self.call_raw("park", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn resolve_effect(
        &self,
        req: ResolveEffectRequest,
    ) -> Result<JsonValue, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        self.call_raw("resolve_effect", payload, None).await
    }

    pub async fn emit(&self, req: EmitRequest) -> Result<JsonValue, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        self.call_raw("emit", payload, None).await
    }

    pub async fn spawn(
        &self,
        req: SyscallSpawnRequest,
    ) -> Result<SyscallSpawnReply, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        let val = self.call_raw("spawn", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn send(&self, req: SyscallSendRequest) -> Result<JsonValue, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        self.call_raw("send", payload, None).await
    }

    pub async fn cancel_traps(
        &self,
        trap_ids: Vec<String>,
    ) -> Result<CancelTrapsReply, HarnessSdkError> {
        let payload = serde_json::to_value(CancelTrapsRequest { trap_ids })?;
        let val = self.call_raw("cancel_traps", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn schedule_alarm(
        &self,
        req: ScheduleAlarmRequest,
    ) -> Result<AlarmRecord, HarnessSdkError> {
        let payload = serde_json::to_value(req)?;
        let val = self.call_raw("alarm.schedule", payload, None).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn cancel_alarm(&self, key: &str) -> Result<bool, HarnessSdkError> {
        let payload = serde_json::to_value(CancelAlarmRequest {
            key: key.to_owned(),
        })?;
        let val = self.call_raw("alarm.cancel", payload, None).await?;
        val.get("cancelled")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| {
                HarnessSdkError::Protocol("alarm.cancel reply missing boolean 'cancelled'".into())
            })
    }

    pub async fn list_alarms(&self) -> Result<Vec<AlarmRecord>, HarnessSdkError> {
        let val = self.call_raw("alarm.list", json!({}), None).await?;
        let reply: ListAlarmsReply = serde_json::from_value(val)?;
        Ok(reply.alarms)
    }

    /// Stops background tasks and closes the kernel connection.
    pub async fn close(mut self) {
        self.shutdown_token.cancel();
        self.closed_token.cancel();
        if let Some(task) = self.heartbeat_task.take() {
            let _ = task.await;
        }
        if let Some(task) = self.writer_task.take() {
            let _ = task.await;
        }
        if let Some(task) = self.reader_task.take() {
            let _ = task.await;
        }
    }

    async fn call_raw(
        &self,
        op: &str,
        payload: JsonValue,
        on_delta: Option<DeltaCallback>,
    ) -> Result<JsonValue, HarnessSdkError> {
        if self.closed_token.is_cancelled() || self.shutdown_token.is_cancelled() {
            return Err(HarnessSdkError::Closed);
        }

        let seq = self.next_call_id.fetch_add(1, Ordering::Relaxed);
        let call_id = format!("call_{seq}");
        let (tx, rx) = oneshot::channel();

        if let Ok(mut map) = self.pending.lock() {
            map.insert(call_id.clone(), tx);
        } else {
            return Err(HarnessSdkError::Closed);
        }

        // Register the delta listener before sending the frame so fast servers cannot race ahead.
        let _delta_guard = on_delta.map(|cb| {
            if let Ok(mut map) = self.deltas.lock() {
                map.insert(call_id.clone(), cb);
            }
            DeltaGuard {
                deltas: Arc::clone(&self.deltas),
                call_id: call_id.clone(),
            }
        });

        let frame = WireFrame::Call {
            id: call_id.clone(),
            epoch: Some(self.epoch),
            op: op.to_owned(),
            payload,
        };
        if self.out_tx.send(frame).is_err() {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&call_id);
            }
            return Err(HarnessSdkError::Closed);
        }

        let result = rx.await.map_err(|_| HarnessSdkError::Closed)?;
        if let Err(ref err) = result
            && err.is_lease_lost()
        {
            self.lease_lost_token.cancel();
        }
        result
    }
}

impl Drop for HarnessConnection {
    fn drop(&mut self) {
        self.shutdown_token.cancel();
        self.closed_token.cancel();
        if let Some(task) = self.heartbeat_task.take() {
            task.abort();
        }
        if let Some(task) = self.writer_task.take() {
            task.abort();
        }
        if let Some(task) = self.reader_task.take() {
            task.abort();
        }
    }
}

#[cfg(unix)]
async fn connect_local(
    path: &Path,
) -> std::io::Result<(tokio::net::unix::OwnedReadHalf, tokio::net::unix::OwnedWriteHalf)> {
    Ok(tokio::net::UnixStream::connect(path).await?.into_split())
}

#[cfg(not(unix))]
async fn connect_local(
    _path: &Path,
) -> std::io::Result<(
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
)> {
    // No unprotected TCP fallback: hello carries an actor lease credential.
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "No protected native Kernel transport is available on this platform",
    ))
}

#[cfg(test)]
#[cfg(not(unix))]
#[tokio::test]
async fn non_unix_local_connection_fails_closed_before_sending_credentials() {
    let result = HarnessConnection::connect("unsupported", "actor", "lease").await;
    assert!(matches!(result, Err(HarnessSdkError::Io(error)) if error.kind() == std::io::ErrorKind::Unsupported));
}

fn non_empty_env(name: &'static str) -> Result<String, HarnessSdkError> {
    match std::env::var(name) {
        Ok(value) if !value.trim().is_empty() => Ok(value),
        _ => Err(HarnessSdkError::MissingEnv(name)),
    }
}

async fn read_hello_reply<R>(
    reader: &mut BufReader<R>,
    hello_call_id: &str,
) -> Result<JsonValue, HarnessSdkError>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut line_buf = Vec::new();
    loop {
        line_buf.clear();
        let bytes_read = reader.read_until(b'\n', &mut line_buf).await?;
        if bytes_read == 0 {
            return Err(HarnessSdkError::Closed);
        }
        if line_buf.len() > MAX_FRAME_BYTES {
            return Err(HarnessSdkError::Protocol(
                "hello reply exceeded MAX_FRAME_BYTES limit".into(),
            ));
        }
        let frame: WireFrame = serde_json::from_slice(&line_buf)?;
        match frame {
            WireFrame::Reply {
                id,
                ok,
                result,
                error,
            } if id == hello_call_id => {
                if ok {
                    return Ok(result.unwrap_or(JsonValue::Null));
                }
                let err = error.unwrap_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::InternalError,
                        "hello error reply missing error payload",
                    )
                });
                return Err(HarnessSdkError::Kernel(err));
            }
            WireFrame::Push { .. } => continue,
            other => {
                return Err(HarnessSdkError::Protocol(format!(
                    "unexpected frame during hello handshake: {other:?}"
                )));
            }
        }
    }
}

fn fail_all_pending(pending: &Arc<Mutex<PendingMap>>, reason: &str) {
    if let Ok(mut guard) = pending.lock() {
        for (_, tx) in guard.drain() {
            let _ = tx.send(Err(HarnessSdkError::Protocol(reason.to_owned())));
        }
    }
}
