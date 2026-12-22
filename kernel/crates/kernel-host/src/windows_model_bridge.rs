//! Windows host-only attachment of a native managed model bridge.
//! The caller owns trusted executable selection and shutdown. This module does
//! not discover binaries from actor requests, register a wire-visible endpoint,
//! or use a TCP fallback.

use std::{process::Command, sync::Arc};

use duya_protocol::{KernelError, KernelErrorCode, ResourceDescriptor, WireFrame};
use kernel_drivers::{
    ProviderRegistry,
    provider::{TrustedModelExchange, TrustedModelExchangeError},
};
use kernel_local_ipc::{
    windows::{LocalRequestError, request_frame_from_child},
    windows_bootstrap::TrustedBridge,
};
use serde_json::json;
use tokio::{
    sync::Mutex,
    task::JoinHandle,
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;

const BRIDGE_HEALTH_OP: &str = "provider.bridge.health";
const BRIDGE_PROTOCOL_VERSION: u64 = 1;

/// Keep this handle for the service lifetime. Dropping it retires the mount
/// and asks the supervisor to terminate the exact bridge child.
pub struct WindowsModelBridge {
    closed: CancellationToken,
    supervisor: Option<JoinHandle<()>>,
}

impl WindowsModelBridge {
    pub async fn shutdown(mut self) {
        self.closed.cancel();
        if let Some(supervisor) = self.supervisor.take() {
            let _ = supervisor.await;
        }
    }
}

impl Drop for WindowsModelBridge {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

/// Start from trusted host-provided configuration and demand a correlated
/// protocol health reply from the authenticated native child before mounting.
/// The child's health command must be implemented by its private bridge
/// entrypoint, not by probing a user-supplied socket path.
pub async fn start_windows_model_bridge(
    registry: &ProviderRegistry,
    descriptor: ResourceDescriptor,
    command: Command,
    kernel_shutdown: &CancellationToken,
    startup_deadline: Instant,
) -> Result<WindowsModelBridge, KernelError> {
    if kernel_shutdown.is_cancelled() || Instant::now() >= startup_deadline {
        return Err(startup_error(
            "managed model bridge start cancelled or timed out",
        ));
    }
    let mut bridge = TrustedBridge::spawn(command)
        .map_err(|_| startup_error("cannot launch managed model bridge"))?;
    let child_exit = bridge
        .child_exit_watch()
        .map_err(|_| startup_error("cannot monitor managed model bridge child"))?;
    let health = WireFrame::Call {
        id: "windows-provider-bridge-startup".into(),
        epoch: None,
        op: BRIDGE_HEALTH_OP.to_owned(),
        payload: json!({}),
    };
    let (suffix, child) = bridge.connection_parts();
    let reply = tokio::select! {
        biased;
        _ = kernel_shutdown.cancelled() => {
            return Err(startup_error("managed model bridge start cancelled"));
        }
        result = request_frame_from_child(suffix, child, &health, startup_deadline) => {
            result.map_err(|_| startup_error("managed model bridge failed authenticated health check"))?
        }
    };
    if !matches!(
        reply,
        WireFrame::Reply { ok: true, result: Some(result), .. }
            if result.get("protocol_version").and_then(|version| version.as_u64())
                == Some(BRIDGE_PROTOCOL_VERSION)
    ) {
        return Err(startup_error(
            "managed model bridge protocol version mismatch",
        ));
    }

    let closed = kernel_shutdown.child_token();
    let bridge = Arc::new(Mutex::new(Some(bridge)));
    let weak_bridge = Arc::downgrade(&bridge);
    let exchange_closed = closed.clone();
    let exchange: TrustedModelExchange = Arc::new(move |call, deadline| {
        let weak_bridge = weak_bridge.clone();
        let closed = exchange_closed.clone();
        Box::pin(async move {
            let bridge = weak_bridge
                .upgrade()
                .ok_or(TrustedModelExchangeError::NotSent)?;
            let mut bridge = tokio::select! {
                biased;
                _ = closed.cancelled() => return Err(TrustedModelExchangeError::NotSent),
                acquired = timeout_at(deadline, bridge.lock()) => {
                    acquired.map_err(|_| TrustedModelExchangeError::NotSent)?
                }
            };
            if closed.is_cancelled() || Instant::now() >= deadline {
                return Err(TrustedModelExchangeError::NotSent);
            }
            let bridge = bridge.as_mut().ok_or(TrustedModelExchangeError::NotSent)?;
            let (suffix, child) = bridge.connection_parts();
            // Once the exchange future could have written, losing its response
            // is conservatively unknown. Do not start a replacement request.
            tokio::select! {
                biased;
                _ = closed.cancelled() => Err(TrustedModelExchangeError::ReceiptUnknown),
                result = request_frame_from_child(suffix, child, &call, deadline) => match result {
                    Ok(reply) => Ok(reply),
                    Err(LocalRequestError::NotSent(_)) => Err(TrustedModelExchangeError::NotSent),
                    Err(LocalRequestError::ReceiptUnknown(_)) => Err(TrustedModelExchangeError::ReceiptUnknown),
                }
            }
        })
    });
    registry
        .mount_trusted_model_bridge(descriptor, closed.clone(), exchange)
        .await?;
    let task_closed = closed.clone();
    let supervisor = tokio::spawn(async move {
        tokio::select! {
            _ = task_closed.cancelled() => {},
            _ = child_exit => task_closed.cancel(),
        }
        // Cancellation wakes in-flight and queued calls. Taking the exact
        // child under the lock lets shutdown await its actual teardown.
        let child = bridge.lock().await.take();
        let _ = tokio::task::spawn_blocking(move || drop(child)).await;
    });
    Ok(WindowsModelBridge {
        closed,
        supervisor: Some(supervisor),
    })
}

fn startup_error(message: &'static str) -> KernelError {
    KernelError::new(KernelErrorCode::DriverError, message)
}
