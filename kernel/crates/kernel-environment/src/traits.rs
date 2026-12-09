//! Async, transport-agnostic `Environment` and `EnvironmentProvider` traits (RFC 0001 §4, §6).
//!
//! All methods return `Send` futures with serializable requests/outcomes so a
//! remote SSH/container worker can implement the exact same trait over RPC
//! without leaking local file descriptors or shared memory into `kernel-core`.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::{RwLock, mpsc};
use tokio_util::sync::CancellationToken;

use duya_protocol::{EnvironmentSpec, JsonValue, KernelError, KernelErrorCode, SecurityProfile};

use crate::policy::EffectivePolicy;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentCapabilities {
    pub fs: bool,
    pub process: bool,
    pub remote: bool,
    pub sandbox_backends: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessRequest {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub stream: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessSandboxInfo {
    pub backend: String,
    pub profile: SecurityProfile,
    pub rev: String,
    pub sandboxed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessOutcome {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    #[serde(default)]
    pub stdout_omitted_bytes: u64,
    #[serde(default)]
    pub stderr_omitted_bytes: u64,
    #[serde(default)]
    pub output_incomplete: bool,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub sandbox: ProcessSandboxInfo,
}

/// In-process observer used by a local job supervisor; does not queue output.
pub type ProcessOutputObserver = Arc<dyn Fn(&'static str, &[u8]) + Send + Sync>;

pub struct ProcessIo {
    pub actor_id: String,
    pub call_id: String,
    pub cancel: CancellationToken,
    pub delta_tx: Option<mpsc::UnboundedSender<JsonValue>>,
    pub observe_output: Option<ProcessOutputObserver>,
}

/// Long-lived handle to an execution environment (local machine, SSH worker, container).
/// Security policy is NOT baked into the handle; it is passed dynamically on every call.
pub trait Environment: Send + Sync {
    fn id(&self) -> &str;
    fn kind(&self) -> &'static str;

    fn run_process<'a>(
        &'a self,
        req: ProcessRequest,
        policy: &'a EffectivePolicy,
        io: ProcessIo,
    ) -> BoxFuture<'a, Result<ProcessOutcome, KernelError>>;

    /// Best-effort cleanup of per-actor ephemeral resources (e.g. scratch dirs)
    /// when an actor terminates.
    fn cleanup_actor<'a>(&'a self, _actor_id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

/// Factory opening `Environment` handles for a given `EnvironmentSpec` kind.
pub trait EnvironmentProvider: Send + Sync {
    fn kind(&self) -> &'static str;
    fn capabilities(&self) -> EnvironmentCapabilities;

    fn open<'a>(
        &'a self,
        spec: &'a EnvironmentSpec,
    ) -> BoxFuture<'a, Result<Arc<dyn Environment>, KernelError>>;
}

/// Capability probe returned by a platform `SandboxBackend`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendSupport {
    pub available: bool,
    pub deny_read: bool,
    pub write_restrict: bool,
    pub net_isolate: bool,
    pub reason: Option<String>,
}

/// Platform-specific OS sandbox compiler (e.g. Linux `bwrap`, macOS Seatbelt).
pub trait SandboxBackend: Send + Sync {
    fn name(&self) -> &'static str;
    fn probe(&self) -> BackendSupport;
}

struct CachedEnvironment {
    spec: EnvironmentSpec,
    handle: Arc<dyn Environment>,
}

impl CachedEnvironment {
    fn get(&self, requested: &EnvironmentSpec) -> Result<Arc<dyn Environment>, KernelError> {
        if requested != &self.spec {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!(
                    "environment id '{}' is already bound to a different target",
                    requested.id()
                ),
            ));
        }
        Ok(Arc::clone(&self.handle))
    }
}

/// Runtime registry of providers and cached open `Environment` handles.
/// Handles are ephemeral and rebuilt from persisted `EnvironmentSpec` after restart.
#[derive(Default)]
pub struct EnvironmentRegistry {
    providers: RwLock<HashMap<String, Arc<dyn EnvironmentProvider>>>,
    handles: RwLock<HashMap<String, CachedEnvironment>>,
}

impl EnvironmentRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_providers(providers: Vec<Arc<dyn EnvironmentProvider>>) -> Self {
        let mut map = HashMap::with_capacity(providers.len());
        for p in providers {
            map.insert(p.kind().to_string(), p);
        }
        Self {
            providers: RwLock::new(map),
            handles: RwLock::new(HashMap::new()),
        }
    }

    pub async fn register_provider(&self, provider: Arc<dyn EnvironmentProvider>) {
        self.providers
            .write()
            .await
            .insert(provider.kind().to_string(), provider);
    }

    /// Returns a cached `Environment` handle for `spec.id()`, or opens one via
    /// the registered provider for `spec.kind()`.
    pub async fn resolve(
        &self,
        spec: &EnvironmentSpec,
    ) -> Result<Arc<dyn Environment>, KernelError> {
        if let Some(existing) = self.handles.read().await.get(spec.id()) {
            return existing.get(spec);
        }
        let provider = self
            .providers
            .read()
            .await
            .get(spec.kind())
            .cloned()
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::ResourceNotFound,
                    format!(
                        "no environment provider registered for kind '{}'",
                        spec.kind()
                    ),
                )
            })?;
        let env = provider.open(spec).await?;
        let mut handles = self.handles.write().await;
        handles
            .entry(spec.id().to_string())
            .or_insert_with(|| CachedEnvironment {
                spec: spec.clone(),
                handle: env,
            })
            .get(spec)
    }

    /// Runs `cleanup_actor` across all currently open environments.
    pub async fn cleanup_actor(&self, actor_id: &str) {
        let envs: Vec<Arc<dyn Environment>> = self
            .handles
            .read()
            .await
            .values()
            .map(|cached| Arc::clone(&cached.handle))
            .collect();
        for env in envs {
            env.cleanup_actor(actor_id).await;
        }
    }
}
