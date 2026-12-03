//! Rust SDK for `duya-kerneld`.
//!
//! The crate is split into two layers:
//!
//! - [`protocol`] exposes the raw v1 wire frames, payloads, and schemas for
//!   advanced integrations.
//! - [`KernelClient`] is the control-plane client, while [`HarnessClient`] is
//!   the actor-side syscall client. Both speak UTF-8 NDJSON over Unix domain
//!   sockets without depending on kernel runtime or storage internals.

pub use duya_protocol as protocol;

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{Mutex, mpsc, oneshot};

use duya_protocol::{
    ActorId, ActorSpawnReply, BootstrapReply, ChannelMessage, ClientControlSignal,
    ClientSendChannelRequest, ClientSpawnActorRequest, CommitReply, CommitRequest, HeartbeatReply,
    HelloReply, HelloRequest, InvokeReply, InvokeRequest, JsonValue, KernelError,
    KernelHealthReply, LeaseEpoch, MAX_FRAME_BYTES, PROTOCOL_VERSION, ParkReply, ParkRequest,
    PushEvent, RegisterProviderRequest, ResolveTrapRequest, ResourceDescriptor, SendChannelReply,
    WireFrame,
};

#[derive(Debug, Error)]
pub enum SdkError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("kernel error ({:?}): {}", .0.code, .0.message)]
    Kernel(KernelError),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("missing required environment variable: {0}")]
    MissingEnv(&'static str),
}

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<JsonValue, KernelError>>>>>;

struct UdsWireSession {
    write_tx: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    push_rx: Mutex<mpsc::UnboundedReceiver<PushEvent>>,
    seq: AtomicU64,
}

impl UdsWireSession {
    async fn connect(socket_path: impl AsRef<Path>) -> Result<Self, SdkError> {
        let stream = UnixStream::connect(socket_path).await?;
        let (read_half, mut write_half) = stream.into_split();
        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<String>();
        let (push_tx, push_rx) = mpsc::unbounded_channel::<PushEvent>();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));

        tokio::spawn(async move {
            while let Some(line) = write_rx.recv().await {
                if write_half.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut reader = BufReader::new(read_half);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if buf.len() > MAX_FRAME_BYTES {
                            break;
                        }
                        if let Ok(frame) = serde_json::from_slice::<WireFrame>(&buf) {
                            match frame {
                                WireFrame::Reply {
                                    id,
                                    ok,
                                    result,
                                    error,
                                } => {
                                    if let Some(tx) = pending_reader.lock().await.remove(&id) {
                                        if ok {
                                            let _ = tx.send(Ok(result.unwrap_or(JsonValue::Null)));
                                        } else {
                                            let err = error.unwrap_or_else(|| {
                                                KernelError::new(
                                                    duya_protocol::KernelErrorCode::InternalError,
                                                    "kernel returned error reply without payload",
                                                )
                                            });
                                            let _ = tx.send(Err(err));
                                        }
                                    }
                                }
                                WireFrame::Push { event } => {
                                    let _ = push_tx.send(event);
                                }
                                WireFrame::Call { .. } => {}
                            }
                        }
                    }
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(KernelError::new(
                    duya_protocol::KernelErrorCode::InternalError,
                    "kernel socket closed",
                )));
            }
        });

        Ok(Self {
            write_tx,
            pending,
            push_rx: Mutex::new(push_rx),
            seq: AtomicU64::new(0),
        })
    }

    async fn call_raw(
        &self,
        op: &str,
        epoch: Option<LeaseEpoch>,
        payload: JsonValue,
    ) -> Result<JsonValue, SdkError> {
        let id = format!("rs_{}", self.seq.fetch_add(1, Ordering::Relaxed) + 1);
        let frame = WireFrame::Call {
            id: id.clone(),
            epoch,
            op: op.to_string(),
            payload,
        };
        let mut line = serde_json::to_string(&frame)?;
        line.push('\n');

        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);
        if self.write_tx.send(line).is_err() {
            self.pending.lock().await.remove(&id);
            return Err(SdkError::Protocol("kernel writer closed".into()));
        }

        let res = rx
            .await
            .map_err(|_| SdkError::Protocol("response channel closed".into()))?;
        res.map_err(SdkError::Kernel)
    }

    async fn call_typed<Req: Serialize, Resp: DeserializeOwned>(
        &self,
        op: &str,
        epoch: Option<LeaseEpoch>,
        req: &Req,
    ) -> Result<Resp, SdkError> {
        let payload = serde_json::to_value(req)?;
        let raw = self.call_raw(op, epoch, payload).await?;
        Ok(serde_json::from_value(raw)?)
    }

    async fn next_push(&self) -> Option<PushEvent> {
        self.push_rx.lock().await.recv().await
    }
}

/// Control-plane client connected to `duya-kerneld` over UDS.
pub struct KernelClient {
    session: UdsWireSession,
}

impl KernelClient {
    pub async fn connect_uds(socket_path: impl AsRef<Path>) -> Result<Self, SdkError> {
        Ok(Self {
            session: UdsWireSession::connect(socket_path).await?,
        })
    }

    pub async fn call(&self, op: &str, payload: JsonValue) -> Result<JsonValue, SdkError> {
        self.session.call_raw(op, None, payload).await
    }

    pub async fn health(&self) -> Result<KernelHealthReply, SdkError> {
        self.session.call_typed("kernel.health", None, &json!({})).await
    }

    pub async fn spawn_actor(
        &self,
        req: &ClientSpawnActorRequest,
    ) -> Result<ActorSpawnReply, SdkError> {
        self.session.call_typed("actors.spawn", None, req).await
    }

    pub async fn signal_actor(
        &self,
        actor_id: &str,
        signal: ClientControlSignal,
        reason: Option<String>,
    ) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw(
                "actors.signal",
                None,
                json!({ "actor_id": actor_id, "signal": signal, "reason": reason }),
            )
            .await
    }

    pub async fn send_message(
        &self,
        req: &ClientSendChannelRequest,
    ) -> Result<SendChannelReply, SdkError> {
        self.session.call_typed("channels.send", None, req).await
    }

    pub async fn register_provider(
        &self,
        req: &RegisterProviderRequest,
    ) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw(
                "resources.register_provider",
                None,
                serde_json::to_value(req)?,
            )
            .await
    }

    pub async fn unregister_provider(&self, prefix: &str) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw("resources.unregister_provider", None, json!({ "prefix": prefix }))
            .await
    }

    pub async fn list_resources(
        &self,
        prefix: Option<&str>,
    ) -> Result<Vec<ResourceDescriptor>, SdkError> {
        let payload = match prefix {
            Some(p) => json!({ "prefix": p }),
            None => json!({}),
        };
        let raw = self.session.call_raw("resources.list", None, payload).await?;
        let arr = raw
            .get("resources")
            .cloned()
            .unwrap_or_else(|| JsonValue::Array(Vec::new()));
        Ok(serde_json::from_value(arr)?)
    }

    pub async fn set_secret(
        &self,
        name: &str,
        value: &str,
        allowed_targets: Vec<String>,
    ) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw(
                "secrets.set",
                None,
                json!({
                    "name": name,
                    "value": value,
                    "allowed_targets": allowed_targets,
                }),
            )
            .await
    }

    pub async fn delete_secret(&self, name: &str) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw("secrets.delete", None, json!({ "name": name }))
            .await
    }

    pub async fn resolve_trap(&self, req: &ResolveTrapRequest) -> Result<JsonValue, SdkError> {
        self.session
            .call_raw("traps.resolve", None, serde_json::to_value(req)?)
            .await
    }

    pub async fn next_push(&self) -> Option<PushEvent> {
        self.session.next_push().await
    }
}

/// Harness syscall client connected to `duya-kerneld` over UDS.
pub struct HarnessClient {
    session: UdsWireSession,
    actor_id: ActorId,
    epoch: LeaseEpoch,
    hello: HelloReply,
}

impl HarnessClient {
    /// Connects using the three kernel-injected environment variables:
    /// `DUYA_KERNEL_SOCKET`, `DUYA_ACTOR_ID`, and `DUYA_LEASE_TOKEN`.
    pub async fn connect_from_env() -> Result<Self, SdkError> {
        let socket =
            std::env::var("DUYA_KERNEL_SOCKET").map_err(|_| SdkError::MissingEnv("DUYA_KERNEL_SOCKET"))?;
        let actor_id =
            std::env::var("DUYA_ACTOR_ID").map_err(|_| SdkError::MissingEnv("DUYA_ACTOR_ID"))?;
        let lease_token = std::env::var("DUYA_LEASE_TOKEN")
            .map_err(|_| SdkError::MissingEnv("DUYA_LEASE_TOKEN"))?;
        Self::connect(socket, actor_id, lease_token).await
    }

    pub async fn connect(
        socket_path: impl AsRef<Path>,
        actor_id: ActorId,
        lease_token: String,
    ) -> Result<Self, SdkError> {
        let session = UdsWireSession::connect(socket_path).await?;
        let req = HelloRequest {
            actor_id: actor_id.clone(),
            lease_token,
            protocol_version: PROTOCOL_VERSION.to_string(),
        };
        let hello: HelloReply = session.call_typed("hello", None, &req).await?;
        let epoch = hello.epoch;
        Ok(Self {
            session,
            actor_id,
            epoch,
            hello,
        })
    }

    pub fn actor_id(&self) -> &str {
        &self.actor_id
    }

    pub fn epoch(&self) -> LeaseEpoch {
        self.epoch
    }

    pub fn hello_reply(&self) -> &HelloReply {
        &self.hello
    }

    pub async fn heartbeat(&self) -> Result<HeartbeatReply, SdkError> {
        self.session
            .call_typed("heartbeat", Some(self.epoch), &json!({}))
            .await
    }

    pub async fn bootstrap(&self) -> Result<BootstrapReply, SdkError> {
        self.session
            .call_typed("bootstrap", Some(self.epoch), &json!({}))
            .await
    }

    pub async fn receive(&self, timeout_ms: u64) -> Result<Option<ChannelMessage>, SdkError> {
        let raw = self
            .session
            .call_raw("receive", Some(self.epoch), json!({ "timeout_ms": timeout_ms }))
            .await?;
        let msg = raw.get("message").cloned().unwrap_or(JsonValue::Null);
        if msg.is_null() {
            Ok(None)
        } else {
            Ok(Some(serde_json::from_value(msg)?))
        }
    }

    pub async fn poll_steer(&self, limit: u32) -> Result<Vec<ChannelMessage>, SdkError> {
        let raw = self
            .session
            .call_raw("poll_steer", Some(self.epoch), json!({ "limit": limit }))
            .await?;
        let msgs = raw
            .get("messages")
            .cloned()
            .unwrap_or_else(|| JsonValue::Array(Vec::new()));
        Ok(serde_json::from_value(msgs)?)
    }

    pub async fn invoke(&self, req: &InvokeRequest) -> Result<InvokeReply, SdkError> {
        self.session.call_typed("invoke", Some(self.epoch), req).await
    }

    pub async fn commit(&self, req: &CommitRequest) -> Result<CommitReply, SdkError> {
        self.session.call_typed("commit", Some(self.epoch), req).await
    }

    pub async fn park(&self, req: &ParkRequest) -> Result<ParkReply, SdkError> {
        self.session.call_typed("park", Some(self.epoch), req).await
    }

    pub async fn list_resources(
        &self,
        prefix: Option<&str>,
    ) -> Result<Vec<ResourceDescriptor>, SdkError> {
        let payload = match prefix {
            Some(p) => json!({ "prefix": p }),
            None => json!({}),
        };
        let raw = self
            .session
            .call_raw("resources.list", Some(self.epoch), payload)
            .await?;
        let arr = raw
            .get("resources")
            .cloned()
            .unwrap_or_else(|| JsonValue::Array(Vec::new()));
        Ok(serde_json::from_value(arr)?)
    }

    pub async fn next_push(&self) -> Option<PushEvent> {
        self.session.next_push().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn client_and_harness_uds_wire_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("mock-kernel.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (r, mut w) = stream.into_split();
            let mut reader = BufReader::new(r);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap() > 0 {
                let frame: WireFrame = serde_json::from_str(&line).unwrap();
                line.clear();
                if let WireFrame::Call { id, op, .. } = frame {
                    let reply = if op == "hello" {
                        WireFrame::Reply {
                            id,
                            ok: true,
                            result: Some(json!({
                                "epoch": 7,
                                "connection_id": "conn_test",
                                "lease_ttl_ms": 15000,
                                "heartbeat_interval_ms": 5000,
                                "server_version": "0.1.0"
                            })),
                            error: None,
                        }
                    } else if op == "heartbeat" {
                        WireFrame::Reply {
                            id,
                            ok: true,
                            result: Some(json!({ "lease_expires_at_ms": 123456 })),
                            error: None,
                        }
                    } else {
                        WireFrame::Reply {
                            id,
                            ok: true,
                            result: Some(json!({ "ok": true })),
                            error: None,
                        }
                    };
                    let mut out = serde_json::to_string(&reply).unwrap();
                    out.push('\n');
                    w.write_all(out.as_bytes()).await.unwrap();
                }
            }
        });

        let harness = HarnessClient::connect(&sock_path, "act_1".into(), "tok_1".into())
            .await
            .unwrap();
        assert_eq!(harness.epoch(), 7);
        assert_eq!(harness.actor_id(), "act_1");
        let hb = harness.heartbeat().await.unwrap();
        assert_eq!(hb.lease_expires_at_ms, 123456);
        drop(harness);
        let _ = server.await;
    }
}
