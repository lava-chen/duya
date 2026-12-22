//! Managed request dispatch through an explicitly host-owned local bridge.

use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use duya_protocol::{
    JsonValue, KernelError, KernelErrorCode, ResourceDescriptor, UsageTotals, WireFrame,
};
use serde_json::json;
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

use super::ProviderRegistry;
use crate::{
    DispatchContext, DriverOutcome,
    model_service_routes::{Admission, Route},
};

/// The trusted host installs an exchange implementation backed by a retained
/// process handle. This is deliberately not a serialized ProviderEndpoint.
pub type TrustedModelExchange = Arc<
    dyn Fn(
            WireFrame,
            Instant,
        )
            -> Pin<Box<dyn Future<Output = Result<WireFrame, TrustedModelExchangeError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug)]
pub enum TrustedModelExchangeError {
    /// No request bytes could have reached the provider.
    NotSent,
    /// No valid receipt after an attempted write. Never retry automatically.
    ReceiptUnknown,
}

#[derive(Clone)]
pub(super) struct TrustedModelMount {
    pub(super) descriptor: ResourceDescriptor,
    exchange: TrustedModelExchange,
    pub(super) owner_closed: CancellationToken,
}

impl ProviderRegistry {
    /// Only callable in-process by the trusted host after OS peer admission.
    /// No user-supplied path, PID, or reverse connection can install a bridge.
    pub async fn mount_trusted_model_bridge(
        &self,
        descriptor: ResourceDescriptor,
        owner_closed: CancellationToken,
        exchange: TrustedModelExchange,
    ) -> Result<(), KernelError> {
        if descriptor.action != "complete"
            || descriptor.side_effect
            || descriptor.fast_path
            || self.model_services.route(&descriptor.resource).is_none()
            || owner_closed.is_cancelled()
        {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "trusted model bridge requires an exact configured model and live owner",
            ));
        }
        let mut models = self.trusted_models.write().await;
        if models
            .get(&descriptor.resource)
            .is_some_and(|m| !m.owner_closed.is_cancelled())
        {
            return Err(KernelError::new(
                KernelErrorCode::ProviderConflict,
                "trusted model bridge already mounted",
            ));
        }
        models.insert(
            descriptor.resource.clone(),
            TrustedModelMount {
                descriptor,
                exchange,
                owner_closed,
            },
        );
        Ok(())
    }

    pub(super) async fn trusted_mount(
        &self,
        resource: &str,
        action: &str,
    ) -> Option<TrustedModelMount> {
        if action != "complete" {
            return None;
        }
        self.trusted_models.read().await.get(resource).cloned()
    }

    pub(super) async fn invoke_trusted_model(
        &self,
        route: Arc<Route>,
        mounted: TrustedModelMount,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        if ctx.stream {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "the one-shot trusted model bridge does not support streaming",
            ));
        }
        let deadline = Instant::now()
            .checked_add(Duration::from_millis(ctx.timeout_ms.unwrap_or(120_000)))
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "invalid trusted model timeout",
                )
            })?;
        let shutdown = self.model_services.shutdown_signal();
        let closed =
            || KernelError::new(KernelErrorCode::Cancelled, "trusted model owner is closed");
        let timeout = || {
            KernelError::new(
                KernelErrorCode::DriverTimeout,
                "timed out before dispatch to trusted model",
            )
        };
        let admission = tokio::select! {
            biased;
            _ = mounted.owner_closed.cancelled() => return Err(closed()),
            _ = shutdown.cancelled() => return Err(closed()),
            res = timeout_at(deadline, self.model_services.admit(route, &ctx.cancel)) =>
                res.map_err(|_| timeout())??,
        };
        let Admission {
            route,
            cold,
            _permit,
        } = admission;
        let deadline = if cold.is_some() {
            let now = Instant::now();
            now + deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(route.load_timeout_ms()))
        } else {
            deadline
        };
        if Instant::now() >= deadline {
            return Err(timeout());
        }
        let call = WireFrame::Call {
            id: ctx.call_id.clone(),
            epoch: None,
            op: "provider.invoke".into(),
            payload: json!({
                "actor_id": ctx.actor_id,
                "resource": mounted.descriptor.resource,
                "action": mounted.descriptor.action,
                "args": args,
                "stream": false,
                "required_model_endpoint": route.endpoint(),
            }),
        };
        let unknown = || {
            KernelError::new(
                KernelErrorCode::EffectUnknown,
                "trusted model has no valid receipt",
            )
        };
        let cancelled = || {
            KernelError::new(
                KernelErrorCode::Cancelled,
                "trusted model request cancelled before dispatch",
            )
        };
        if mounted.owner_closed.is_cancelled() || shutdown.is_cancelled() {
            return Err(closed());
        }
        if ctx.cancel.is_cancelled() {
            return Err(cancelled());
        }
        let mut exchange_started = false;
        let result = tokio::select! {
            biased;
            _ = mounted.owner_closed.cancelled() => return Err(if exchange_started { unknown() } else { closed() }),
            _ = shutdown.cancelled() => return Err(if exchange_started { unknown() } else { closed() }),
            _ = ctx.cancel.cancelled() => return Err(if exchange_started { unknown() } else { cancelled() }),
            res = timeout_at(deadline, async {
                exchange_started = true;
                (mounted.exchange)(call, deadline).await
            }) => res,
        };
        let reply = match result {
            Ok(Ok(frame)) => frame,
            Ok(Err(TrustedModelExchangeError::NotSent)) => {
                return Err(KernelError::new(
                    KernelErrorCode::DriverError,
                    "trusted model call was not sent",
                ));
            }
            Err(_) if !exchange_started => return Err(timeout()),
            _ => return Err(unknown()),
        };
        if mounted.owner_closed.is_cancelled()
            || shutdown.is_cancelled()
            || ctx.cancel.is_cancelled()
        {
            return Err(unknown());
        }
        // Enforce the actor-specific response limit before returning the reply.
        if let Some(max) = ctx.max_response_bytes
            && serde_json::to_vec(&reply).map_err(|_| unknown())?.len() as u64 > max
        {
            return Err(unknown());
        }
        match reply {
            WireFrame::Reply {
                id,
                ok: true,
                result,
                error: None,
            } if id == ctx.call_id => {
                if let Some(load) = cold {
                    load.ready();
                }
                let val = result.unwrap_or(JsonValue::Null);
                Ok(DriverOutcome {
                    output: val.get("output").cloned().unwrap_or_else(|| val.clone()),
                    usage: val
                        .get("usage")
                        .cloned()
                        .and_then(|u| serde_json::from_value(u).ok())
                        .unwrap_or(UsageTotals {
                            invocations: 1,
                            ..Default::default()
                        }),
                    read_bytes: 0,
                })
            }
            WireFrame::Reply {
                id,
                ok: false,
                result: None,
                error: Some(error),
            } if id == ctx.call_id => Err(error),
            _ => Err(unknown()),
        }
    }
}
