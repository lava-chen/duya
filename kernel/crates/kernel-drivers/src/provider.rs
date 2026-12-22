//! Dynamic FUSE-style Resource Provider registry and out-of-process UDS proxy
//! for `/models/*` and `/ext/*` (spec §8.7).

use std::collections::HashMap;
use std::future::Future;
#[cfg(unix)]
use std::io::ErrorKind;
use std::pin::Pin;
use std::sync::Arc;
#[cfg(unix)]
use std::sync::Mutex;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant as StdInstant;

#[cfg(any(unix, test))]
use serde_json::json;
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::sync::RwLock;
use tokio::time::{Instant, timeout_at};

use duya_protocol::{
    JsonValue, KernelError, KernelErrorCode, ProviderEndpoint, ResourceDescriptor,
};
#[cfg(unix)]
use duya_protocol::{MAX_FRAME_BYTES, PushEvent};
#[cfg(any(unix, test))]
use duya_protocol::{UsageTotals, WireFrame};

use crate::model_service_routes::{Admission, ColdLoad, ModelServiceRoutes};
use crate::{DispatchContext, DriverOutcome};

#[cfg(any(windows, test))]
mod trusted_model;
#[cfg(any(windows, test))]
use trusted_model::TrustedModelMount;
#[cfg(any(windows, test))]
pub use trusted_model::{TrustedModelExchange, TrustedModelExchangeError};

/// Callback invoked for `ProviderEndpoint::CurrentConnection` reverse-RPC calls.
pub type ReverseInvokeFn = Arc<
    dyn Fn(
            String,
            String,
            JsonValue,
            DispatchContext,
        ) -> Pin<Box<dyn Future<Output = Result<DriverOutcome, KernelError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
struct MountedProvider {
    prefix: String,
    endpoint: ProviderEndpoint,
    owner_connection_id: Option<String>,
    reverse_invoke: Option<ReverseInvokeFn>,
    descriptors: Vec<ResourceDescriptor>,
}

#[cfg(unix)]
const UDS_POOL_MAX_IDLE_PER_PATH: usize = 4;
#[cfg(unix)]
const UDS_POOL_IDLE_TTL: Duration = Duration::from_secs(60);

#[cfg(unix)]
#[derive(Default)]
struct UdsConnPool {
    idle: Mutex<HashMap<String, Vec<(UnixStream, StdInstant)>>>,
}

#[cfg(unix)]
impl UdsConnPool {
    fn pop_healthy(&self, socket_path: &str) -> Option<UnixStream> {
        loop {
            let candidate = {
                let mut map = self.idle.lock().unwrap_or_else(|e| e.into_inner());
                let list = map.get_mut(socket_path)?;
                let item = list.pop();
                if list.is_empty() {
                    map.remove(socket_path);
                }
                item?
            };
            let (stream, idle_since) = candidate;
            if idle_since.elapsed() > UDS_POOL_IDLE_TTL {
                continue;
            }
            // A healthy idle stream has no unread bytes and is not at EOF.
            let mut probe = [0u8; 1];
            match stream.try_read(&mut probe) {
                Err(e) if e.kind() == ErrorKind::WouldBlock => return Some(stream),
                _ => continue,
            }
        }
    }

    fn return_idle(&self, socket_path: &str, stream: UnixStream) {
        let now = StdInstant::now();
        let mut map = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let list = map.entry(socket_path.to_string()).or_default();
        list.retain(|(_, since)| now.duration_since(*since) <= UDS_POOL_IDLE_TTL);
        while list.len() >= UDS_POOL_MAX_IDLE_PER_PATH {
            list.remove(0);
        }
        list.push((stream, now));
    }

    fn clear_path(&self, socket_path: &str) {
        let mut map = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(socket_path);
    }
}

#[cfg(not(unix))]
#[derive(Default)]
struct UdsConnPool;

#[cfg(not(unix))]
impl UdsConnPool {
    fn clear_path(&self, _: &str) {}
}

fn uds_unavailable() -> KernelError {
    KernelError::new(
        KernelErrorCode::InvalidArgument,
        "Unix socket provider endpoints are unavailable on this platform",
    )
}

fn validate_transport(endpoint: &ProviderEndpoint, supports_uds: bool) -> Result<(), KernelError> {
    if !supports_uds && matches!(endpoint, ProviderEndpoint::UnixSocket { .. }) {
        return Err(uds_unavailable());
    }
    Ok(())
}

#[derive(Default)]
pub struct ProviderRegistry {
    providers: RwLock<HashMap<String, MountedProvider>>,
    uds_pool: UdsConnPool,
    pub model_services: ModelServiceRoutes,
    #[cfg(any(windows, test))]
    trusted_models: RwLock<HashMap<String, TrustedModelMount>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_model_services(model_services: ModelServiceRoutes) -> Self {
        Self {
            model_services,
            ..Self::default()
        }
    }

    /// Whether the host owns the exact endpoint binding for this operation.
    pub fn is_managed_model_operation(&self, resource: &str, action: &str) -> bool {
        action == "complete" && self.model_services.route(resource).is_some()
    }

    pub async fn count(&self) -> usize {
        self.providers.read().await.len()
    }

    /// Registers a provider prefix under `/models/` or `/ext/` (no overlapping prefixes).
    pub async fn register(
        &self,
        prefix: String,
        endpoint: ProviderEndpoint,
        descriptors: Vec<ResourceDescriptor>,
        owner_connection_id: Option<String>,
        reverse_invoke: Option<ReverseInvokeFn>,
    ) -> Result<(), KernelError> {
        let norm = normalize_prefix(&prefix)?;
        validate_transport(&endpoint, cfg!(unix))?;
        let mut map = self.providers.write().await;
        // Add routes to the same model worker without interrupting existing calls.
        let mounted_model_worker = map.get_mut(&norm).filter(|mounted| {
            norm == "/models/"
                && matches!(&endpoint, ProviderEndpoint::UnixSocket { .. })
                && mounted.endpoint == endpoint
                && mounted.owner_connection_id == owner_connection_id
                && mounted.reverse_invoke.is_none()
                && reverse_invoke.is_none()
                && !descriptors.is_empty()
        });
        if let Some(mounted) = mounted_model_worker {
            let mut additions = Vec::new();
            for descriptor in descriptors {
                if !descriptor.resource.starts_with("/models/")
                    || descriptor.action != "complete"
                    || descriptor.side_effect
                    || descriptor.fast_path
                {
                    return Err(KernelError::new(
                        KernelErrorCode::ProviderConflict,
                        "invalid model descriptor",
                    ));
                }
                let existing = mounted
                    .descriptors
                    .iter()
                    .chain(additions.iter())
                    .find(|d| d.resource == descriptor.resource && d.action == descriptor.action);
                match existing {
                    Some(d) if d == &descriptor => {}
                    Some(_) => {
                        return Err(KernelError::new(
                            KernelErrorCode::ProviderConflict,
                            "cannot replace a mounted model descriptor",
                        ));
                    }
                    None => additions.push(descriptor),
                }
            }
            mounted.descriptors.extend(additions);
            return Ok(());
        }
        for existing in map.keys() {
            if prefixes_overlap(existing, &norm) {
                return Err(KernelError::new(
                    KernelErrorCode::ProviderConflict,
                    format!("provider prefix '{norm}' overlaps existing '{existing}'"),
                ));
            }
        }
        map.insert(
            norm.clone(),
            MountedProvider {
                prefix: norm,
                endpoint,
                owner_connection_id,
                reverse_invoke,
                descriptors,
            },
        );
        Ok(())
    }

    pub async fn unregister(&self, prefix: &str) -> Result<bool, KernelError> {
        let norm = normalize_prefix(prefix)?;
        let mut map = self.providers.write().await;
        let removed = map.remove(&norm);
        if let Some(MountedProvider {
            endpoint: ProviderEndpoint::UnixSocket { path },
            ..
        }) = &removed
        {
            let still_used = map.values().any(|p| {
                matches!(&p.endpoint, ProviderEndpoint::UnixSocket { path: other } if other == path)
            });
            if !still_used {
                self.uds_pool.clear_path(path);
            }
        }
        Ok(removed.is_some())
    }

    /// Unmounts connection-scoped providers owned by a disconnected client.
    pub async fn unregister_by_connection(&self, connection_id: &str) -> Vec<String> {
        let mut map = self.providers.write().await;
        let to_remove: Vec<String> = map
            .iter()
            .filter(|(_, p)| p.owner_connection_id.as_deref() == Some(connection_id))
            .map(|(k, _)| k.clone())
            .collect();
        let mut removed_paths = Vec::new();
        for k in &to_remove {
            if let Some(MountedProvider {
                endpoint: ProviderEndpoint::UnixSocket { path },
                ..
            }) = map.remove(k)
            {
                removed_paths.push(path);
            }
        }
        for path in removed_paths {
            let still_used = map.values().any(|p| {
                matches!(&p.endpoint, ProviderEndpoint::UnixSocket { path: other } if other == &path)
            });
            if !still_used {
                self.uds_pool.clear_path(&path);
            }
        }
        to_remove
    }

    pub async fn has_provider_for(&self, resource: &str) -> bool {
        #[cfg(any(windows, test))]
        if let Some(m) = self.trusted_mount(resource, "complete").await {
            return !m.owner_closed.is_cancelled();
        }
        self.find_provider(resource).await.is_some()
    }

    pub async fn find_descriptor(
        &self,
        resource: &str,
        action: &str,
    ) -> Option<ResourceDescriptor> {
        #[cfg(any(windows, test))]
        if let Some(m) = self.trusted_mount(resource, action).await {
            return (!m.owner_closed.is_cancelled()).then_some(m.descriptor);
        }
        #[cfg(windows)]
        if self.is_managed_model_operation(resource, action) {
            return None;
        }
        let p = self.find_provider(resource).await?;
        p.descriptors
            .into_iter()
            .find(|d| d.resource == resource && (d.action == action || d.action == "*"))
    }

    pub async fn list_all_descriptors(&self) -> Vec<ResourceDescriptor> {
        let map = self.providers.read().await;
        let mut out = Vec::new();
        for p in map.values() {
            out.extend(p.descriptors.clone());
        }
        drop(map);
        #[cfg(windows)]
        out.retain(|d| d.action != "complete" || self.model_services.route(&d.resource).is_none());
        #[cfg(any(windows, test))]
        for mounted in self.trusted_models.read().await.values() {
            out.retain(|d| {
                d.resource != mounted.descriptor.resource || d.action != mounted.descriptor.action
            });
            if !mounted.owner_closed.is_cancelled() {
                out.push(mounted.descriptor.clone());
            }
        }
        out
    }

    async fn find_provider(&self, resource: &str) -> Option<MountedProvider> {
        let map = self.providers.read().await;
        let mut best: Option<(&MountedProvider, usize)> = None;
        for p in map.values() {
            if resource_matches_prefix(resource, &p.prefix)
                && best.as_ref().is_none_or(|(_, len)| p.prefix.len() > *len)
            {
                best = Some((p, p.prefix.len()));
            }
        }
        best.map(|(p, _)| p.clone())
    }

    pub async fn invoke(
        &self,
        resource: &str,
        action: &str,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        #[cfg(any(windows, test))]
        if let Some(mounted) = self.trusted_mount(resource, action).await {
            let route = self
                .model_services
                .route(resource)
                .cloned()
                .ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::DriverError,
                        "trusted model binding unavailable",
                    )
                })?;
            return self.invoke_trusted_model(route, mounted, args, ctx).await;
        }
        #[cfg(windows)]
        if self.is_managed_model_operation(resource, action) {
            return Err(KernelError::new(
                KernelErrorCode::DriverError,
                "configured local model requires a trusted Windows bridge",
            ));
        }
        let provider = self.find_provider(resource).await.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("no provider mounted for {resource}"),
            )
        })?;

        let managed = if action == "complete" {
            self.model_services.route(resource).cloned()
        } else {
            None
        };
        if let Some(route) = managed {
            let ProviderEndpoint::UnixSocket { path } = &provider.endpoint else {
                return Err(KernelError::new(
                    KernelErrorCode::DriverError,
                    "configured local model requires an endpoint-bound Unix-socket provider",
                ));
            };
            if !provider
                .descriptors
                .iter()
                .any(|d| d.resource == resource && d.action == action)
            {
                return Err(KernelError::new(
                    KernelErrorCode::ResourceNotFound,
                    "configured local model profile is not mounted",
                ));
            }
            let deadline =
                Instant::now() + Duration::from_millis(ctx.timeout_ms.unwrap_or(120_000));
            let future = async {
                let Admission {
                    route,
                    cold,
                    _permit,
                } = self.model_services.admit(route, &ctx.cancel).await?;
                let mut ctx = ctx;
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis() as u64;
                ctx.timeout_ms = Some(remaining.max(1));
                invoke_uds_provider(
                    &self.uds_pool,
                    path,
                    resource,
                    action,
                    args,
                    ctx,
                    Some((route.endpoint(), route.load_timeout_ms())),
                    cold,
                )
                .await
            };
            return timeout_at(deadline, future).await.unwrap_or_else(|_| {
                Err(KernelError::new(
                    KernelErrorCode::DriverTimeout,
                    "local model request exceeded its deadline",
                )
                .retryable(true))
            });
        }

        match &provider.endpoint {
            ProviderEndpoint::UnixSocket { path } => {
                invoke_uds_provider(
                    &self.uds_pool,
                    path,
                    resource,
                    action,
                    args,
                    ctx,
                    None,
                    None,
                )
                .await
            }
            ProviderEndpoint::CurrentConnection => {
                let f = provider.reverse_invoke.ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::DriverError,
                        "CurrentConnection provider has no active reverse dispatcher",
                    )
                })?;
                f(resource.to_string(), action.to_string(), args, ctx).await
            }
        }
    }
}

#[cfg(unix)]
/// After the request may have reached a side-effecting provider, transport failure is
/// not proof that the operation failed. Leave the durable intent unresolved.
fn missing_provider_receipt(
    ctx: &DispatchContext,
    code: KernelErrorCode,
    message: String,
) -> KernelError {
    if ctx.side_effect {
        KernelError::new(
            KernelErrorCode::EffectUnknown,
            "provider execution has no valid receipt",
        )
    } else {
        KernelError::new(code, message)
    }
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
async fn invoke_uds_provider(
    uds_pool: &UdsConnPool,
    socket_path: &str,
    resource: &str,
    action: &str,
    args: JsonValue,
    ctx: DispatchContext,
    required_endpoint: Option<(&str, u64)>,
    mut cold: Option<ColdLoad>,
) -> Result<DriverOutcome, KernelError> {
    let stream = match uds_pool.pop_healthy(socket_path) {
        Some(pooled) => pooled,
        None => UnixStream::connect(socket_path).await.map_err(|e| {
            KernelError::new(
                KernelErrorCode::DriverError,
                format!("failed to connect to provider socket {socket_path}: {e}"),
            )
            .retryable(true)
        })?,
    };

    let (read_half, mut write_half) = stream.into_split();
    let mut payload = json!({
        "actor_id": ctx.actor_id,
        "resource": resource,
        "action": action,
        "args": args,
        "stream": ctx.stream,
    });
    if let Some((endpoint, _)) = required_endpoint {
        payload["required_model_endpoint"] = json!(endpoint);
    }
    let call_frame = WireFrame::Call {
        id: ctx.call_id.clone(),
        epoch: None,
        op: "provider.invoke".into(),
        payload,
    };
    let mut line = serde_json::to_string(&call_frame).map_err(|e| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("serialize provider call: {e}"),
        )
    })?;
    line.push('\n');
    if required_endpoint.is_some() && ctx.cancel.is_cancelled() {
        return Err(KernelError::new(
            KernelErrorCode::Cancelled,
            "managed model invoke cancelled before provider write",
        ));
    }
    write_half.write_all(line.as_bytes()).await.map_err(|e| {
        missing_provider_receipt(
            &ctx,
            KernelErrorCode::DriverError,
            format!("write provider call: {e}"),
        )
    })?;
    write_half.flush().await.map_err(|e| {
        missing_provider_receipt(
            &ctx,
            KernelErrorCode::DriverError,
            format!("flush provider call: {e}"),
        )
    })?;

    let mut reader = BufReader::new(read_half);
    let mut buf = Vec::new();
    let timeout_ms = ctx.timeout_ms.unwrap_or(120_000);
    let sleep = tokio::time::sleep(std::time::Duration::from_millis(timeout_ms));
    tokio::pin!(sleep);
    let cold_timeout = tokio::time::sleep(Duration::from_millis(
        required_endpoint.map(|(_, ms)| ms).unwrap_or(0),
    ));
    tokio::pin!(cold_timeout);

    loop {
        buf.clear();
        let read_res = tokio::select! {
            r = reader.read_until(b'\n', &mut buf) => r,
            _ = ctx.cancel.cancelled() => {
                if required_endpoint.is_some() {
                    // This call has already written provider bytes. Drop the
                    // socket without waiting for another write during revoke.
                    return Err(missing_provider_receipt(
                        &ctx,
                        KernelErrorCode::Cancelled,
                        "managed model invoke cancelled after provider write".into(),
                    ));
                }
                // Best-effort cancel signal to provider before closing.
                let cancel_frame = WireFrame::Call {
                    id: format!("cancel-{}", ctx.call_id),
                    epoch: None,
                    op: "provider.cancel".into(),
                    payload: json!({ "target_call_id": ctx.call_id }),
                };
                if let Ok(mut s) = serde_json::to_string(&cancel_frame) {
                    s.push('\n');
                    let _ = write_half.write_all(s.as_bytes()).await;
                }
                return Err(KernelError::new(KernelErrorCode::Cancelled, "provider invoke cancelled"));
            }
            _ = &mut sleep => {
                return Err(KernelError::new(KernelErrorCode::DriverTimeout, "provider invoke timed out").retryable(true));
            }
            _ = &mut cold_timeout, if cold.is_some() => {
                return Err(KernelError::new(KernelErrorCode::DriverTimeout, "local model did not produce its first response before the load deadline").retryable(true));
            }
        };

        let n = read_res.map_err(|e| {
            missing_provider_receipt(
                &ctx,
                KernelErrorCode::DriverError,
                format!("read provider frame: {e}"),
            )
        })?;
        if n == 0 {
            return Err(missing_provider_receipt(
                &ctx,
                KernelErrorCode::DriverError,
                "provider closed connection before replying".into(),
            ));
        }
        if buf.len() > MAX_FRAME_BYTES {
            return Err(missing_provider_receipt(
                &ctx,
                KernelErrorCode::FrameTooLarge,
                "provider frame exceeded 4 MiB limit".into(),
            ));
        }

        let frame: WireFrame = serde_json::from_slice(&buf).map_err(|e| {
            missing_provider_receipt(
                &ctx,
                KernelErrorCode::InvalidFrame,
                format!("invalid provider frame: {e}"),
            )
        })?;

        match frame {
            WireFrame::Push {
                event: PushEvent::Delta { call_id, data, .. },
            } if call_id == ctx.call_id => {
                if let Some(load) = cold.take() {
                    load.ready();
                }
                if let Some(tx) = &ctx.delta_tx {
                    let _ = tx.send(data);
                }
            }
            WireFrame::Reply {
                id,
                ok,
                result,
                error,
            } if id == ctx.call_id => {
                // Only reuse the socket when framing ended cleanly with no buffered tail bytes.
                let can_reuse = reader.buffer().is_empty() && (ok || error.is_some());
                if can_reuse && let Ok(stream) = reader.into_inner().reunite(write_half) {
                    uds_pool.return_idle(socket_path, stream);
                }
                if !ok {
                    return Err(error.unwrap_or_else(|| {
                        missing_provider_receipt(
                            &ctx,
                            KernelErrorCode::DriverError,
                            "provider returned error without a receipt".into(),
                        )
                    }));
                }
                if let Some(load) = cold.take() {
                    load.ready();
                }
                let val = result.unwrap_or(JsonValue::Null);
                let output = val.get("output").cloned().unwrap_or_else(|| val.clone());
                let usage: UsageTotals = val
                    .get("usage")
                    .cloned()
                    .and_then(|u| serde_json::from_value(u).ok())
                    .unwrap_or(UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    });
                return Ok(DriverOutcome {
                    output,
                    usage,
                    read_bytes: 0,
                });
            }
            _ => {}
        }
    }
}

// Defensive backstop: such endpoints are already rejected at registration.
#[cfg(not(unix))]
#[allow(clippy::too_many_arguments)]
async fn invoke_uds_provider(
    _: &UdsConnPool,
    _: &str,
    _: &str,
    _: &str,
    _: JsonValue,
    _: DispatchContext,
    _: Option<(&str, u64)>,
    _: Option<ColdLoad>,
) -> Result<DriverOutcome, KernelError> {
    Err(uds_unavailable())
}

fn normalize_prefix(raw: &str) -> Result<String, KernelError> {
    let trimmed = raw.trim().trim_end_matches('*').trim_end_matches('/');
    if trimmed.starts_with("/models") || trimmed.starts_with("/ext") {
        Ok(format!("{trimmed}/"))
    } else {
        Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("provider prefix must start with /models/ or /ext/: {raw}"),
        ))
    }
}

fn prefixes_overlap(a: &str, b: &str) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn resource_matches_prefix(resource: &str, prefix: &str) -> bool {
    let base = prefix.trim_end_matches('/');
    resource == base || resource.starts_with(prefix)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disconnect_releases_only_the_owners_provider() {
        let registry = ProviderRegistry::new();
        for (name, owner) in [
            ("first", Some("first-connection")),
            ("second", Some("second-connection")),
            ("shared", None),
        ] {
            registry
                .register(
                    format!("/ext/{name}/"),
                    ProviderEndpoint::UnixSocket {
                        path: format!("/tmp/{name}.sock"),
                    },
                    vec![],
                    owner.map(str::to_owned),
                    None,
                )
                .await
                .unwrap();
        }
        assert_eq!(
            registry.unregister_by_connection("first-connection").await,
            vec!["/ext/first/".to_string()]
        );
        assert!(!registry.has_provider_for("/ext/first/project").await);
        assert!(registry.has_provider_for("/ext/second/project").await);
        assert!(registry.has_provider_for("/ext/shared/project").await);
    }

    #[tokio::test]
    async fn uds_provider_pool_reuses_idle_connection() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::UnixListener;
        use tokio_util::sync::CancellationToken;

        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("provider.sock");
        let sock_str = sock_path.to_string_lossy().into_owned();
        let listener = UnixListener::bind(&sock_path).unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_server = Arc::clone(&accepted);

        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                accepted_server.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let (read_half, mut write_half) = stream.into_split();
                    let mut reader = BufReader::new(read_half);
                    let mut buf = Vec::new();
                    loop {
                        buf.clear();
                        match reader.read_until(b'\n', &mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let frame: WireFrame = serde_json::from_slice(&buf).unwrap();
                                if let WireFrame::Call { id, .. } = frame {
                                    let reply = WireFrame::Reply {
                                        id,
                                        ok: true,
                                        result: Some(json!({ "output": { "ok": true } })),
                                        error: None,
                                    };
                                    let mut line = serde_json::to_string(&reply).unwrap();
                                    line.push('\n');
                                    if write_half.write_all(line.as_bytes()).await.is_err() {
                                        break;
                                    }
                                    let _ = write_half.flush().await;
                                }
                            }
                        }
                    }
                });
            }
        });

        let registry = ProviderRegistry::new();
        registry
            .register(
                "/ext/pool/".into(),
                ProviderEndpoint::UnixSocket { path: sock_str },
                vec![ResourceDescriptor {
                    resource: "/ext/pool/echo".into(),
                    action: "call".into(),
                    description: None,
                    args_schema: json!({}),
                    result_schema: None,
                    side_effect: false,
                    fast_path: false,
                }],
                None,
                None,
            )
            .await
            .unwrap();

        for i in 0..2 {
            let ctx = DispatchContext {
                actor_id: "act_pool".into(),
                call_id: format!("call_{i}"),
                mounts: vec![],
                stream: false,
                side_effect: false,
                timeout_ms: Some(5_000),
                cancel: CancellationToken::new(),
                delta_tx: None,
                allow_private_ips: false,
                max_response_bytes: None,
                process_env_allowlist: None,
                environment: None,
                effective_policy: None,
            };
            let outcome = registry
                .invoke("/ext/pool/echo", "call", json!({ "n": i }), ctx)
                .await
                .unwrap();
            assert_eq!(outcome.output, json!({ "ok": true }));
        }

        assert_eq!(accepted.load(Ordering::SeqCst), 1);
        server.abort();
    }
}

#[cfg(all(test, unix))]
mod model_registration_tests {
    use super::*;

    fn model(resource: &str) -> ResourceDescriptor {
        ResourceDescriptor {
            resource: resource.into(),
            action: "complete".into(),
            description: None,
            args_schema: json!({}),
            result_schema: None,
            side_effect: false,
            fast_path: false,
        }
    }

    #[tokio::test]
    async fn model_worker_extends_without_replacing_routes() {
        let registry = ProviderRegistry::new();
        let worker = ProviderEndpoint::UnixSocket {
            path: "/tmp/duya-model.sock".into(),
        };
        let default = model("/models/default");
        let extra = model("/models/catalog-extra");
        registry
            .register(
                "/models/".into(),
                worker.clone(),
                vec![default.clone()],
                None,
                None,
            )
            .await
            .unwrap();
        for _ in 0..2 {
            registry
                .register(
                    "/models/".into(),
                    worker.clone(),
                    vec![extra.clone()],
                    None,
                    None,
                )
                .await
                .unwrap();
        }
        assert_eq!(
            registry.list_all_descriptors().await,
            vec![default.clone(), extra]
        );
        assert!(
            registry
                .register(
                    "/models/".into(),
                    worker.clone(),
                    vec![model("/models/wrong-owner")],
                    Some("different-owner".into()),
                    None,
                )
                .await
                .is_err()
        );
        assert!(
            registry
                .find_descriptor("/models/wrong-owner", "complete")
                .await
                .is_none()
        );
        let mut changed = default.clone();
        changed.description = Some("different".into());
        assert!(
            registry
                .register(
                    "/models/".into(),
                    worker.clone(),
                    vec![model("/models/uncommitted"), changed],
                    None,
                    None
                )
                .await
                .is_err()
        );
        assert!(
            registry
                .find_descriptor("/models/uncommitted", "complete")
                .await
                .is_none()
        );
        assert_eq!(
            registry
                .find_descriptor("/models/default", "complete")
                .await,
            Some(default)
        );
        let another = ProviderEndpoint::UnixSocket {
            path: "/tmp/another.sock".into(),
        };
        assert!(
            registry
                .register(
                    "/models/".into(),
                    another,
                    vec![model("/models/other")],
                    None,
                    None
                )
                .await
                .is_err()
        );
    }
}

#[cfg(test)]
mod transport_policy_tests {
    use super::*;
    use duya_protocol::UsageTotals;
    use tokio_util::sync::CancellationToken;

    fn ctx() -> DispatchContext {
        DispatchContext {
            actor_id: "fixture".into(),
            call_id: "provider-test".into(),
            mounts: vec![],
            stream: false,
            side_effect: false,
            timeout_ms: Some(500),
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        }
    }

    #[test]
    fn non_unix_denies_unix_endpoint_without_substitution() {
        let endpoint = ProviderEndpoint::UnixSocket {
            path: "/does-not-exist".into(),
        };
        assert_eq!(
            validate_transport(&endpoint, false).unwrap_err().code,
            KernelErrorCode::InvalidArgument,
        );
        assert!(validate_transport(&endpoint, true).is_ok());
        assert!(validate_transport(&ProviderEndpoint::CurrentConnection, false).is_ok());
    }

    #[tokio::test]
    async fn same_connection_provider_disappears_when_its_owner_disconnects() {
        let registry = ProviderRegistry::new();
        let reverse: ReverseInvokeFn = Arc::new(|_, _, args, _| {
            Box::pin(async move {
                Ok(DriverOutcome {
                    output: args,
                    usage: UsageTotals::default(),
                    read_bytes: 0,
                })
            })
        });
        registry
            .register(
                "/ext/reverse/".into(),
                ProviderEndpoint::CurrentConnection,
                vec![],
                Some("correct-owner".into()),
                Some(reverse),
            )
            .await
            .unwrap();
        assert!(
            registry
                .unregister_by_connection("other-owner")
                .await
                .is_empty()
        );
        assert_eq!(
            registry
                .invoke("/ext/reverse/ping", "call", json!({"ok": true}), ctx())
                .await
                .unwrap()
                .output,
            json!({"ok": true}),
        );
        assert_eq!(
            registry.unregister_by_connection("correct-owner").await,
            vec!["/ext/reverse/"]
        );
        assert_eq!(
            registry
                .invoke("/ext/reverse/ping", "call", JsonValue::Null, ctx())
                .await
                .unwrap_err()
                .code,
            KernelErrorCode::ResourceNotFound,
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn managed_model_cannot_fall_back_to_unbound_reverse_connection() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("model-services.toml");
        std::fs::write(
            &config,
            r#"
[providers.fixture]
type = "openai-compatible"
profiles = ["local:fixture"]
mode = "external"
endpoint = "http://127.0.0.1:18889/v1"
health_path = "/v1/models"
on_exit = "stop"
startup_timeout_ms = 15000
load_timeout_ms = 60000
max_concurrency = 1
"#,
        )
        .unwrap();
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o600)).unwrap();
        let registry =
            ProviderRegistry::with_model_services(ModelServiceRoutes::load(root.path()).unwrap());
        assert!(
            registry
                .model_services
                .route("/models/local:fixture")
                .is_some()
        );
        let never: ReverseInvokeFn = Arc::new(|_, _, _, _| panic!("unbound provider invoked"));
        registry
            .register(
                "/models/".into(),
                ProviderEndpoint::CurrentConnection,
                vec![],
                Some("unbound-fixture".into()),
                Some(never),
            )
            .await
            .unwrap();
        let err = registry
            .invoke("/models/local:fixture", "complete", JsonValue::Null, ctx())
            .await
            .unwrap_err();
        assert_eq!(err.code, KernelErrorCode::DriverError);
    }

    #[cfg(unix)]
    async fn trusted_model_fixture() -> (ProviderRegistry, String, tokio::task::JoinHandle<()>) {
        use std::os::unix::fs::PermissionsExt;
        use tokio::{io::AsyncReadExt, net::TcpListener};
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut next = [0];
                while socket.read(&mut next).await.unwrap_or(0) == 1 {
                    request.push(next[0]);
                    if request.ends_with(b"\r\n\r\n") || request.len() > 8192 {
                        break;
                    }
                }
                let body = br#"{"data":[{"id":"fixture"}]}"#;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(body).await;
            }
        });
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("model-services.toml");
        std::fs::write(
            &config,
            format!(
                r#"
[providers.fixture]
profiles = ["local:fixture"]
mode = "external"
endpoint = "{endpoint}"
health_path = "/v1/models"
on_exit = "stop"
startup_timeout_ms = 15000
load_timeout_ms = 60000
max_concurrency = 1
"#
            ),
        )
        .unwrap();
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o600)).unwrap();
        let registry =
            ProviderRegistry::with_model_services(ModelServiceRoutes::load(root.path()).unwrap());
        (registry, endpoint, server)
    }

    #[cfg(unix)]
    fn model_descriptor() -> ResourceDescriptor {
        ResourceDescriptor {
            resource: "/models/local:fixture".into(),
            action: "complete".into(),
            description: None,
            args_schema: json!({}),
            result_schema: None,
            side_effect: false,
            fast_path: false,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn trusted_bridge_preserves_endpoint_and_call_and_never_falls_back() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (registry, endpoint, server) = trusted_model_fixture().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_exchange = Arc::clone(&calls);
        let exchange: TrustedModelExchange = Arc::new(move |frame, _| {
            calls_for_exchange.fetch_add(1, Ordering::SeqCst);
            let WireFrame::Call {
                id, op, payload, ..
            } = frame
            else {
                panic!("expected call")
            };
            assert_eq!(op, "provider.invoke");
            assert_eq!(payload["required_model_endpoint"], endpoint);
            assert_eq!(payload["actor_id"], "fixture");
            assert_eq!(
                payload["args"]["required_model_endpoint"],
                "caller-supplied"
            );
            Box::pin(async move {
                Ok(WireFrame::Reply {
                    id,
                    ok: true,
                    result: Some(json!({"output":"success","usage":{"input_tokens":1}})),
                    error: None,
                })
            })
        });
        let owner = CancellationToken::new();
        let mut disallowed = model_descriptor();
        disallowed.resource.push_str("/wrong");
        assert!(
            registry
                .mount_trusted_model_bridge(disallowed, owner.clone(), exchange.clone())
                .await
                .is_err()
        );
        registry
            .mount_trusted_model_bridge(model_descriptor(), owner.clone(), exchange.clone())
            .await
            .unwrap();
        assert!(
            registry
                .mount_trusted_model_bridge(model_descriptor(), owner.clone(), exchange)
                .await
                .is_err()
        );
        let resource = "/models/local:fixture";
        let untrusted: ReverseInvokeFn =
            Arc::new(|_, _, _, _| panic!("unprotected reverse invoked"));
        registry
            .register(
                "/models/".into(),
                ProviderEndpoint::CurrentConnection,
                vec![model_descriptor()],
                Some("untrusted".into()),
                Some(untrusted),
            )
            .await
            .unwrap();
        let mut streaming = ctx();
        streaming.stream = true;
        assert_eq!(
            registry
                .invoke(resource, "complete", JsonValue::Null, streaming)
                .await
                .unwrap_err()
                .code,
            KernelErrorCode::InvalidArgument
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            registry
                .invoke(
                    resource,
                    "complete",
                    json!({"required_model_endpoint":"caller-supplied"}),
                    ctx()
                )
                .await
                .unwrap()
                .output,
            "success"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        owner.cancel();
        assert!(
            registry
                .find_descriptor(resource, "complete")
                .await
                .is_none()
        );
        assert!(registry.list_all_descriptors().await.is_empty());
        assert_eq!(
            registry
                .invoke(resource, "complete", JsonValue::Null, ctx())
                .await
                .unwrap_err()
                .code,
            KernelErrorCode::Cancelled
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        server.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn trusted_bridge_bad_receipt_and_cancellation_never_replay() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (registry, _, server) = trusted_model_fixture().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_at_exchange = Arc::clone(&calls);
        let owner = CancellationToken::new();
        let exchange: TrustedModelExchange = Arc::new(move |_, _| {
            let call = calls_at_exchange.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if call == 0 {
                    Ok(WireFrame::Reply {
                        id: "stale".into(),
                        ok: true,
                        result: None,
                        error: None,
                    })
                } else {
                    std::future::pending().await
                }
            })
        });
        registry
            .mount_trusted_model_bridge(model_descriptor(), owner.clone(), exchange)
            .await
            .unwrap();
        let resource = "/models/local:fixture";
        let already_cancelled = ctx();
        already_cancelled.cancel.cancel();
        assert_eq!(
            registry
                .invoke(resource, "complete", JsonValue::Null, already_cancelled)
                .await
                .unwrap_err()
                .code,
            KernelErrorCode::Cancelled
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let error = registry
            .invoke(resource, "complete", JsonValue::Null, ctx())
            .await
            .unwrap_err();
        assert_eq!(error.code, KernelErrorCode::EffectUnknown);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let cancellation = ctx();
        let cancel = cancellation.cancel.clone();
        let observer = calls.clone();
        let cancelling = tokio::spawn(async move {
            while observer.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
            cancel.cancel();
        });
        assert_eq!(
            registry
                .invoke(resource, "complete", JsonValue::Null, cancellation)
                .await
                .unwrap_err()
                .code,
            KernelErrorCode::EffectUnknown
        );
        cancelling.await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        server.abort();
    }

    #[cfg(not(unix))]
    #[tokio::test]
    async fn unix_endpoint_rejection_leaves_registry_empty() {
        let registry = ProviderRegistry::new();
        let result = registry
            .register(
                "/ext/bad/".into(),
                ProviderEndpoint::UnixSocket {
                    path: "not-a-local-provider".into(),
                },
                vec![],
                None,
                None,
            )
            .await;
        assert_eq!(result.unwrap_err().code, KernelErrorCode::InvalidArgument);
        assert_eq!(registry.count().await, 0);
    }
}
