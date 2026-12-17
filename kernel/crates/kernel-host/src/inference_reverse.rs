//! Inference-only reverse dispatch on the same protected local control connection that owns the mount.

use std::sync::Arc;

use dashmap::DashMap;
use duya_protocol::{
    KernelError, KernelErrorCode, ProviderEndpoint, RegisterProviderRequest, UsageTotals, WireFrame,
};
use kernel_drivers::{DriverOutcome, ReverseInvokeFn};
use serde_json::json;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use ulid::Ulid;

use crate::host::KernelHost;

pub(crate) const PREFIX: &str = "/ext/model-inference/";
pub(crate) const REGISTER: &str = "resources.register_inference_host";
const ACTION: &str = "open_model_inference";
const MAX_ROUTES: usize = 32;
const MAX_PAYLOAD: usize = 512 * 1024 - 512;

/// Bound at the authenticated Harness invoke and compared again before delivery.
pub(crate) struct InvocationIdentity {
    pub actor_id: String,
    pub epoch: duya_protocol::LeaseEpoch,
    pub cancel_gen: u64,
}
tokio::task_local! {
    pub(crate) static INVOCATION_IDENTITY: InvocationIdentity;
}

pub(crate) fn reserved_prefix(raw: &str) -> bool {
    let normalized = format!(
        "{}/",
        raw.trim().trim_end_matches('*').trim_end_matches('/')
    );
    PREFIX.starts_with(&normalized) || normalized.starts_with(PREFIX)
}

fn failure(code: KernelErrorCode, message: &'static str) -> KernelError {
    KernelError::new(code, message)
}

pub(crate) fn validate(request: &RegisterProviderRequest) -> Result<(), KernelError> {
    if request.prefix != PREFIX
        || !matches!(request.endpoint, ProviderEndpoint::CurrentConnection)
        || request.descriptors.is_empty()
        || request.descriptors.len() > MAX_ROUTES
    {
        return Err(failure(
            KernelErrorCode::InvalidArgument,
            "invalid inference host mount",
        ));
    }
    let mut resources = std::collections::HashSet::new();
    for descriptor in &request.descriptors {
        let hash = descriptor.resource.strip_prefix(PREFIX).unwrap_or_default();
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || descriptor.action != ACTION
            || descriptor.side_effect
            || descriptor.fast_path
            || !resources.insert(&descriptor.resource)
        {
            return Err(failure(
                KernelErrorCode::InvalidArgument,
                "invalid inference host route",
            ));
        }
    }
    Ok(())
}

pub(crate) struct ReverseInference {
    pending: DashMap<String, oneshot::Sender<WireFrame>>,
    slots: Semaphore,
    closed: CancellationToken,
}

impl ReverseInference {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            pending: DashMap::new(),
            slots: Semaphore::new(MAX_ROUTES),
            closed: CancellationToken::new(),
        })
    }

    pub(crate) fn close(&self) {
        self.closed.cancel();
        self.pending.clear();
    }

    pub(crate) fn reply(&self, id: &str, frame: WireFrame) {
        if let Some((_, waiter)) = self.pending.remove(id) {
            let _ = waiter.send(frame);
        }
    }

    pub(crate) fn dispatcher(
        self: &Arc<Self>,
        kernel: &Arc<KernelHost>,
        output: mpsc::UnboundedSender<WireFrame>,
    ) -> ReverseInvokeFn {
        let reverse = self.clone();
        let kernel = Arc::downgrade(kernel);
        Arc::new(move |resource, action, args, ctx| {
            let reverse = reverse.clone();
            let kernel = kernel.clone();
            let output = output.clone();
            Box::pin(async move {
                let _permit = reverse
                    .slots
                    .try_acquire()
                    .map_err(|_| failure(KernelErrorCode::DriverError, "inference host is busy"))?;
                if ctx.side_effect || ctx.stream || reverse.closed.is_cancelled() {
                    return Err(failure(
                        KernelErrorCode::InvalidArgument,
                        "invalid inference host invocation",
                    ));
                }
                if ctx.cancel.is_cancelled() {
                    return Err(failure(
                        KernelErrorCode::Cancelled,
                        "inference invocation cancelled",
                    ));
                }
                let host = kernel
                    .upgrade()
                    .ok_or_else(|| failure(KernelErrorCode::DriverError, "kernel shutting down"))?;
                let actor = host.storage.get_actor(&ctx.actor_id)?.ok_or_else(|| {
                    failure(
                        KernelErrorCode::Unauthorized,
                        "inference actor no longer exists",
                    )
                })?;
                let current = INVOCATION_IDENTITY
                    .try_with(|identity| {
                        identity.actor_id == ctx.actor_id
                            && identity.epoch == actor.lease_epoch
                            && identity.cancel_gen == actor.cancel_gen
                    })
                    .unwrap_or(false);
                if !current || ctx.cancel.is_cancelled() {
                    return Err(failure(
                        KernelErrorCode::Cancelled,
                        "inference caller lifecycle changed",
                    ));
                }
                let payload = json!({
                    "actor_id": ctx.actor_id,
                    "actor_epoch": actor.lease_epoch,
                    "cancel_gen": actor.cancel_gen,
                    "resource": resource,
                    "action": action,
                    "args": args,
                });
                if payload.to_string().len() > MAX_PAYLOAD {
                    return Err(failure(
                        KernelErrorCode::FrameTooLarge,
                        "inference request too large",
                    ));
                }
                let id = format!("inference_{}", Ulid::new());
                let (tx, rx) = oneshot::channel();
                reverse.pending.insert(id.clone(), tx);
                // Remove on cancellation of the driver future too, not only on ordinary completion.
                let mut pending = Pending {
                    waiters: &reverse.pending,
                    id: &id,
                    output: &output,
                    cancel: true,
                };
                output
                    .send(WireFrame::Call {
                        id: id.clone(),
                        epoch: None,
                        op: "inference.invoke".into(),
                        payload,
                    })
                    .map_err(|_| {
                        failure(KernelErrorCode::DriverError, "inference host disconnected")
                    })?;
                let deadline =
                    std::time::Duration::from_millis(ctx.timeout_ms.unwrap_or(30_000).min(30_000));
                let reply = tokio::select! {
                    biased;
                    _ = ctx.cancel.cancelled() => Err(failure(KernelErrorCode::Cancelled, "inference invocation cancelled")),
                    _ = reverse.closed.cancelled() => Err(failure(KernelErrorCode::DriverError, "inference host disconnected")),
                    _ = tokio::time::sleep(deadline) => Err(failure(KernelErrorCode::DriverTimeout, "inference host deadline exceeded")),
                    frame = rx => frame.map_err(|_| failure(KernelErrorCode::DriverError, "inference host disconnected")),
                };
                pending.cancel = reply.is_err();
                drop(pending);
                match reply {
                    Ok(WireFrame::Reply {
                        ok: true,
                        result: Some(output),
                        ..
                    }) => Ok(DriverOutcome {
                        output,
                        usage: UsageTotals {
                            invocations: 1,
                            ..Default::default()
                        },
                        read_bytes: 0,
                    }),
                    Ok(WireFrame::Reply {
                        ok: false,
                        error: Some(error),
                        ..
                    }) => Err(error),
                    Ok(_) => Err(failure(
                        KernelErrorCode::DriverError,
                        "inference host returned no result",
                    )),
                    Err(error) => Err(error),
                }
            })
        })
    }
}

struct Pending<'a> {
    waiters: &'a DashMap<String, oneshot::Sender<WireFrame>>,
    id: &'a str,
    output: &'a mpsc::UnboundedSender<WireFrame>,
    cancel: bool,
}
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.waiters.remove(self.id);
        if self.cancel {
            let _ = self.output.send(WireFrame::Call {
                id: self.id.to_owned(),
                epoch: None,
                op: "inference.cancel".into(),
                payload: json!(null),
            });
        }
    }
}
