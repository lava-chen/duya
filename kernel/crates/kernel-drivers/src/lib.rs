//! Built-in OS/security-boundary drivers (`/fs`, `/process`, `/net`, `/secrets`)
//! and FUSE-style dynamic Resource Provider proxy (`/models/*`, `/ext/*`).

pub mod egress;
pub mod fs;
pub mod model_service;
pub mod model_service_routes;
pub mod net;
pub mod process;
pub mod provider;
pub mod sandbox;
pub mod secrets;
pub mod shell_snapshot;

use std::sync::Arc;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use duya_protocol::{
    JsonValue, KernelError, KernelErrorCode, LeaseEpoch, MountSpec, ResourceDescriptor, UsageTotals,
};
use kernel_environment::{EffectivePolicy, Environment};

pub use fs::LocalFsDriver;
pub use net::NetDriver;
pub use process::ProcessDriver;
pub use provider::{ProviderRegistry, ReverseInvokeFn};
pub use sandbox::SandboxMode;
pub use secrets::SecretStore;

/// Channel receiving best-effort streaming `Delta` chunks during driver execution.
pub type DeltaSender = mpsc::UnboundedSender<JsonValue>;

#[derive(Debug, Clone)]
pub struct DriverOutcome {
    pub output: JsonValue,
    pub usage: UsageTotals,
    /// Bytes read during fast-path `/fs` calls (accumulated in memory, flushed on commit/park).
    pub read_bytes: u64,
}

#[derive(Clone)]
pub struct DispatchContext {
    /// Only populated by KernelHost after verifying the active actor, connection and lease.
    /// Detached helpers and environment workers carry None, never promote request arguments.
    pub actor_epoch: Option<LeaseEpoch>,
    pub actor_id: String,
    pub call_id: String,
    pub mounts: Vec<MountSpec>,
    pub stream: bool,
    /// Host-classified effects may need reconciliation when a reply is lost.
    pub side_effect: bool,
    pub timeout_ms: Option<u64>,
    pub cancel: CancellationToken,
    pub delta_tx: Option<DeltaSender>,
    /// Derived strictly from GrantConstraints.extra["allow_private_ips"] == true.
    pub allow_private_ips: bool,
    /// Derived from GrantConstraints.max_bytes.
    pub max_response_bytes: Option<u64>,
    /// Restricts the complete environment visible to a process.
    pub process_env_allowlist: Option<Vec<String>>,
    /// Resolved Environment handle when the actor has an `EnvironmentBinding`.
    pub environment: Option<Arc<dyn Environment>>,
    /// Per-invocation compiled security policy (RFC 0001).
    pub effective_policy: Option<Arc<EffectivePolicy>>,
}

/// Top-level dispatcher combining built-in drivers and dynamically mounted providers.
pub struct DriverDispatcher {
    pub fs: Arc<LocalFsDriver>,
    pub process: Arc<ProcessDriver>,
    pub net: Arc<NetDriver>,
    pub secrets: Arc<SecretStore>,
    pub providers: Arc<ProviderRegistry>,
}

impl Default for DriverDispatcher {
    fn default() -> Self {
        Self::with_sandbox_mode(SandboxMode::BestEffort)
    }
}

impl DriverDispatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_sandbox_mode(sandbox_mode: SandboxMode) -> Self {
        let secrets = Arc::new(SecretStore::new());
        let net = Arc::new(NetDriver::new(Arc::clone(&secrets)));
        Self {
            fs: Arc::new(LocalFsDriver::new()),
            process: Arc::new(ProcessDriver::new(sandbox_mode)),
            net,
            secrets,
            providers: Arc::new(ProviderRegistry::new()),
        }
    }

    /// Returns whether `(resource, action)` is declared side-effecting and whether it is fast-path eligible.
    pub async fn classify_action(&self, resource: &str, action: &str) -> Result<(bool, bool), KernelError> {
        match resource {
            "/fs" => match action {
                "stat" | "read" | "readdir" => Ok((false, true)),
                "write" | "mkdir" | "remove" | "rename" => Ok((true, false)),
                _ => Err(KernelError::new(
                    KernelErrorCode::ResourceNotFound,
                    format!("unknown /fs action: {action}"),
                )),
            },
            "/process" => match action {
                "run" => Ok((true, false)),
                _ => Err(KernelError::new(
                    KernelErrorCode::ResourceNotFound,
                    format!("unknown /process action: {action}"),
                )),
            },
            "/net" => match action {
                "http" => Ok((true, false)),
                _ => Err(KernelError::new(
                    KernelErrorCode::ResourceNotFound,
                    format!("unknown /net action: {action}"),
                )),
            },
            "/secrets" => match action {
                "list_refs" => Ok((false, true)),
                _ => Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("action /secrets:{action} is not permitted"),
                )),
            },
            _ => {
                if let Some(desc) = self.providers.find_descriptor(resource, action).await {
                    Ok((desc.side_effect, desc.fast_path))
                } else if self.providers.has_provider_for(resource).await {
                    Ok((true, false))
                } else {
                    Err(KernelError::new(
                        KernelErrorCode::ResourceNotFound,
                        format!("no driver or provider mounted for resource: {resource}"),
                    ))
                }
            }
        }
    }

    pub async fn list_all_descriptors(&self) -> Vec<ResourceDescriptor> {
        let mut out = Vec::new();
        out.extend(LocalFsDriver::descriptors());
        out.extend(ProcessDriver::descriptors());
        out.extend(NetDriver::descriptors());
        out.extend(SecretStore::descriptors());
        out.extend(self.providers.list_all_descriptors().await);
        out
    }

    pub async fn dispatch(
        &self,
        resource: &str,
        action: &str,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        match resource {
            "/fs" => self.fs.invoke(action, args, &ctx).await,
            "/process" => self.process.invoke(action, args, &ctx).await,
            "/net" => self.net.invoke(action, args, &ctx).await,
            "/secrets" => match action {
                "list_refs" => {
                    let refs = self.secrets.list_refs();
                    Ok(DriverOutcome {
                        output: serde_json::json!({ "refs": refs }),
                        usage: UsageTotals::default(),
                        read_bytes: 0,
                    })
                }
                _ => Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("action /secrets:{action} is not permitted"),
                )),
            },
            _ => self.providers.invoke(resource, action, args, ctx).await,
        }
    }
}
