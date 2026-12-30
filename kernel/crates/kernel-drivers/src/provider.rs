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
#[cfg(unix)]
use std::time::{Duration, Instant as StdInstant};

#[cfg(unix)]
use serde_json::json;
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::sync::RwLock;
#[cfg(unix)]
use tokio::time::{Instant, timeout_at};

use duya_protocol::{JsonValue, KernelError, KernelErrorCode, ProviderEndpoint, ResourceDescriptor};
#[cfg(unix)]
use duya_protocol::{MAX_FRAME_BYTES, PushEvent, UsageTotals, WireFrame};

#[cfg(unix)]
use crate::model_service_routes::{Admission, ColdLoad};
use crate::model_service_routes::ModelServiceRoutes;
#[cfg(windows)]
use crate::model_service_routes::WindowsDirectModelSnapshot;
use crate::{DispatchContext, DriverOutcome};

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

#[cfg(windows)]
#[derive(Clone)]
struct WindowsHostModel {
    descriptor: ResourceDescriptor,
    invoke: ReverseInvokeFn,
}

#[derive(Default)]
pub struct ProviderRegistry {
    providers: RwLock<HashMap<String, MountedProvider>>,
    #[cfg(windows)]
    windows_host_models: RwLock<HashMap<String, WindowsHostModel>>,
    #[cfg(unix)]
    uds_pool: UdsConnPool,
    pub model_services: ModelServiceRoutes,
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

    pub async fn count(&self) -> usize {
        #[cfg(windows)]
        {
            self.providers.read().await.len() + self.windows_host_models.read().await.len()
        }
        #[cfg(not(windows))]
        {
            self.providers.read().await.len()
        }
    }

    /// Trusted Rust host-only registration; never reachable from a wire
    /// provider registration. Snapshot must come from the verified state
    /// lease, and callback must re-verify signed package provenance before
    /// launch. No generic endpoint, prefix, alternate action or overwrite.
    #[cfg(windows)]
    pub async fn install_host_windows_model(
        &self,
        snapshot: &WindowsDirectModelSnapshot,
        invoke: ReverseInvokeFn,
    ) -> Result<(), KernelError> {
        let resource = snapshot.resource().to_string();
        let descriptor = ResourceDescriptor {
            resource: resource.clone(),
            action: "complete".into(),
            description: Some("Host-owned verified Windows model completion".into()),
            args_schema: serde_json::json!({"type":"object"}),
            result_schema: None,
            // A paid remote call with a lost receipt must not be retried
            // automatically. Keep an unresolved effect if transport fails.
            side_effect: true,
            fast_path: false,
        };
        let mut models = self.windows_host_models.write().await;
        if models.contains_key(&resource) {
            return Err(KernelError::new(KernelErrorCode::ProviderConflict, "exact Windows model is already installed"));
        }
        models.insert(resource, WindowsHostModel { descriptor, invoke });
        Ok(())
    }

    /// Registers a provider prefix under `/models/` or `/ext/` (no overlapping prefixes).
    #[cfg(unix)]
    pub async fn register(
        &self,
        prefix: String,
        endpoint: ProviderEndpoint,
        descriptors: Vec<ResourceDescriptor>,
        owner_connection_id: Option<String>,
        reverse_invoke: Option<ReverseInvokeFn>,
    ) -> Result<(), KernelError> {
        let norm = normalize_prefix(&prefix)?;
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

    #[cfg(not(unix))]
    pub async fn register(
        &self,
        _prefix: String,
        _endpoint: ProviderEndpoint,
        _descriptors: Vec<ResourceDescriptor>,
        _owner_connection_id: Option<String>,
        _reverse_invoke: Option<ReverseInvokeFn>,
    ) -> Result<(), KernelError> {
        Err(provider_transport_unavailable())
    }

    pub async fn unregister(&self, prefix: &str) -> Result<bool, KernelError> {
        let norm = normalize_prefix(prefix)?;
        let mut map = self.providers.write().await;
        let removed = map.remove(&norm);
        #[cfg(unix)]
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
        #[cfg(unix)]
        let mut removed_paths = Vec::new();
        for k in &to_remove {
            #[cfg(not(unix))]
            map.remove(k);
            #[cfg(unix)]
            if let Some(MountedProvider {
                endpoint: ProviderEndpoint::UnixSocket { path },
                ..
            }) = map.remove(k)
            {
                removed_paths.push(path);
            }
        }
        #[cfg(unix)]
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
        #[cfg(windows)]
        if self.windows_host_models.read().await.contains_key(resource) {
            return true;
        }
        self.find_provider(resource).await.is_some()
    }

    pub async fn find_descriptor(
        &self,
        resource: &str,
        action: &str,
    ) -> Option<ResourceDescriptor> {
        #[cfg(windows)]
        if let Some(model) = self.windows_host_models.read().await.get(resource) {
            return (action == "complete").then(|| model.descriptor.clone());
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
        out.extend(self.windows_host_models.read().await.values().map(|model| model.descriptor.clone()));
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

    #[cfg(unix)]
    pub async fn invoke(
        &self,
        resource: &str,
        action: &str,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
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
                invoke_uds_provider(&self.uds_pool, path, resource, action, args, ctx, None, None)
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

    #[cfg(windows)]
    pub async fn invoke(
        &self,
        resource: &str,
        action: &str,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        if ctx.actor_epoch.is_none_or(|epoch| epoch == 0) || action != "complete" || !ctx.side_effect {
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied, "verified Windows model requires exact actor lease and effect ledger"));
        }
        if ctx.cancel.is_cancelled() {
            return Err(KernelError::new(KernelErrorCode::Cancelled, "Windows model actor revoked"));
        }
        let model = self.windows_host_models.read().await.get(resource).cloned()
            .ok_or_else(provider_transport_unavailable)?;
        (model.invoke)(resource.to_string(), action.to_string(), args, ctx).await
    }

    #[cfg(not(any(unix, windows)))]
    pub async fn invoke(
        &self,
        _resource: &str,
        _action: &str,
        _args: JsonValue,
        _ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        Err(provider_transport_unavailable())
    }
}

#[cfg(not(unix))]
fn provider_transport_unavailable() -> KernelError {
    KernelError::new(
        KernelErrorCode::DriverError,
        "Provider registration and dispatch require an authenticated platform transport",
    )
}

/// After the request may have reached a side-effecting provider, transport failure is
/// not proof that the operation failed. Leave the durable intent unresolved.
#[cfg(unix)]
fn missing_provider_receipt(
    ctx: &DispatchContext,
    code: KernelErrorCode,
    message: String,
) -> KernelError {
    if ctx.side_effect {
        KernelError::new(KernelErrorCode::EffectUnknown, "provider execution has no valid receipt")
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
                if can_reuse
                    && let Ok(stream) = reader.into_inner().reunite(write_half)
                {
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
                actor_epoch: None,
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
        let worker = ProviderEndpoint::UnixSocket { path: "/tmp/duya-model.sock".into() };
        let default = model("/models/default");
        let extra = model("/models/catalog-extra");
        registry.register("/models/".into(), worker.clone(), vec![default.clone()], None, None).await.unwrap();
        for _ in 0..2 {
            registry.register("/models/".into(), worker.clone(), vec![extra.clone()], None, None).await.unwrap();
        }
        assert_eq!(registry.list_all_descriptors().await, vec![default.clone(), extra]);
        assert!(registry
            .register(
                "/models/".into(),
                worker.clone(),
                vec![model("/models/wrong-owner")],
                Some("different-owner".into()),
                None,
            )
            .await
            .is_err());
        assert!(registry.find_descriptor("/models/wrong-owner", "complete").await.is_none());
        let mut changed = default.clone();
        changed.description = Some("different".into());
        assert!(registry.register("/models/".into(), worker.clone(), vec![model("/models/uncommitted"), changed], None, None).await.is_err());
        assert!(registry.find_descriptor("/models/uncommitted", "complete").await.is_none());
        assert_eq!(registry.find_descriptor("/models/default", "complete").await, Some(default));
        let another = ProviderEndpoint::UnixSocket { path: "/tmp/another.sock".into() };
        assert!(registry.register("/models/".into(), another, vec![model("/models/other")], None, None).await.is_err());
    }
}


#[cfg(all(test, not(unix)))]
mod unavailable_transport_tests {
    use super::*;

    #[tokio::test]
    async fn provider_registration_rejects_all_unverified_endpoints_without_mounting() {
        let registry = ProviderRegistry::new();
        for endpoint in [
            ProviderEndpoint::UnixSocket {
                path: "not-a-provider".into(),
            },
            ProviderEndpoint::CurrentConnection,
        ] {
            let reverse: ReverseInvokeFn =
                Arc::new(|_, _, _, _| panic!("unverified provider was dispatched"));
            let error = registry
                .register(
                    "/ext/fixture/".into(),
                    endpoint,
                    Vec::new(),
                    Some("unverified-owner".into()),
                    Some(reverse),
                )
                .await
                .unwrap_err();
            assert!(error.message.contains("authenticated platform transport"));
            assert_eq!(registry.count().await, 0);
            assert!(registry.list_all_descriptors().await.is_empty());
        }
    }
}
