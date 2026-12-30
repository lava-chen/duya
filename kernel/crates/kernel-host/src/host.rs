//! Core Tokio runtime orchestration for `duya-kerneld`:
//! scheduler, process supervisor, fast-path Resource Gateway, and API handlers.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dashmap::{DashMap, DashSet};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Notify, RwLock, mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use ulid::Ulid;

use kernel_core::{
    AcceptHelloParams, AdmitMessageParams, BeginEffectOutcome, BeginEffectParams,
    CancelAlarmParams, CancelTrapsParams, CapabilityDecision, ClaimLeaseParams, CommitParams,
    CreateActorParams, ForkActorParams, HandleCrashParams, KernelStorage, LeaseFence, ParkOutcome,
    ParkParams, ReconcileEffectParams, ResolveTrapParams, RewindActorParams, ScheduleAlarmParams,
    SettleEffectKind, SettleEffectParams, SignalActorOutcome, SignalActorParams, SpawnChildParams,
    capability::ConstraintCheckContext, compute_request_hash, evaluate_capability, sha256_hex,
    validate_child_mounts, validate_slot_grants_ceiling,
};
use kernel_drivers::{DispatchContext, DriverDispatcher, ReverseInvokeFn};
use kernel_env_local::LocalEnvironmentProvider;
use kernel_environment::{
    CompileOptions, EffectivePolicy, EnvironmentProvider, EnvironmentRegistry,
    attenuate_child_binding, compile_effective_policy, validate_binding, visible_workspace,
};

use duya_protocol::{
    ActorId, ActorRewindReply, ActorSpawnReply, ActorStatus, ActorWaitBarrier, AlarmRecord,
    BootstrapReply, CallId, CapabilityGrant, CancelAlarmRequest, CancelTrapsReply,
    CancelTrapsRequest, ChildActorInfo, ClientControlSignal, ClientForkActorRequest,
    ClientRewindActorRequest, ClientSendChannelRequest, ClientSignalActorRequest,
    ClientSpawnActorRequest, CommitReply, CommitRequest, ConnectionId, ContractSlotBindingRecord,
    DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_LEASE_TTL_MS, DEFAULT_MAX_CONSECUTIVE_FAILURES,
    EffectIntentRecord, EmitRequest, GrantId, GrantPolicy, GrantSpec, HarnessSpec, HeartbeatReply,
    HelloReply, HelloRequest, InvokeEffectStatus, InvokeReply, InvokeRequest, JournalEvent,
    JournalSeq, JsonValue, KernelError, KernelErrorCode, KernelHealthReply,
    KERNEL_PROTOCOL_FEATURES, LeaseEpoch, ListAlarmsReply, MountMode, OnTrapMode,
    OutOfBandSignal, PROTOCOL_VERSION, ParkReply, ParkRequest, PushEvent,
    RegisterProviderRequest, ResolveEffectRequest, ResolveTrapReply, ResolveTrapRequest,
    ResourceDescriptor, ScheduleAlarmRequest, SendChannelReply, SenderIdentity, SenderKind,
    SetSecretRequest, SyscallCancelActorReply, SyscallCancelActorRequest, SyscallCapabilitiesReply,
    SyscallListActorsReply, SyscallListActorsRequest, SyscallSendRequest, SyscallSpawnReply,
    SyscallSpawnRequest, SyscallWaitActorsReply, SyscallWaitActorsRequest, TimestampMs,
    TrapDecision, UsageTotals, VisibleMount, WireFrame, is_supported_protocol_version,
};

use crate::state::{ActiveActorHandle, HarnessTemplateRegistry, WatchBroadcaster};

#[path = "process_jobs.rs"]
mod process_jobs;
use process_jobs::{BackgroundLaunch, BackgroundProcess, FinishedJobLogs};

#[derive(Debug, Clone)]
pub struct KernelHostConfig {
    pub socket_path: PathBuf,
    pub durability_mode: String,
    pub lease_ttl_ms: i64,
    pub heartbeat_interval_ms: i64,
    pub allow_sandbox_bypass: bool,
    pub process_job_log_dir: Option<PathBuf>,
    pub egress_upstream: Option<kernel_drivers::egress::EgressUpstream>,
}

impl KernelHostConfig {
    pub fn new(socket_path: impl Into<PathBuf>, durability_mode: impl Into<String>) -> Self {
        Self {
            socket_path: socket_path.into(),
            durability_mode: durability_mode.into(),
            lease_ttl_ms: DEFAULT_LEASE_TTL_MS,
            heartbeat_interval_ms: DEFAULT_HEARTBEAT_INTERVAL_MS,
            allow_sandbox_bypass: false,
            process_job_log_dir: None,
            egress_upstream: None,
        }
    }
}

const WARM_POOL_MAX_READY_PER_TEMPLATE: usize = 1;
const WARM_POOL_READY_TTL: Duration = Duration::from_secs(600);

const KERNEL_CAPABILITIES: &[&str] = &[
    "process-jobs-v1",
    "connection-scoped-providers-v1",
    "environment-first-v1",
    "grant-policy-update-v1",
    "network-policy-v1",
    "workspace-review-v1",
    "attachments-v1",
    "remote-environment-v1",
    "harness-sandbox-v1",
    "actor-rewind-v1",
    "capability-negotiation-v1",
    "sandbox-status-v1",
];

fn negotiate_features(requested: &[String]) -> Vec<String> {
    if requested.is_empty() {
        return Vec::new();
    }
    let mut negotiated = Vec::new();
    for feat in requested {
        let supported = KERNEL_PROTOCOL_FEATURES.contains(&feat.as_str())
            || KERNEL_CAPABILITIES.contains(&feat.as_str());
        if supported && !negotiated.contains(feat) {
            negotiated.push(feat.clone());
        }
    }
    negotiated
}

type AssignedActorSlot = Arc<tokio::sync::Mutex<Option<(ActorId, LeaseEpoch)>>>;

struct WarmPending {
    template_name: String,
    pid: u32,
    stop_token: CancellationToken,
    assigned_actor: AssignedActorSlot,
}

struct WarmReadyWorker {
    assign_tx: oneshot::Sender<(ActorId, String)>,
    pid: u32,
    stop_token: CancellationToken,
    ready_at: Instant,
    assigned_actor: AssignedActorSlot,
}

#[cfg(not(windows))]
fn is_warm_pool_opted_in(spec: &HarnessSpec) -> bool {
    if std::env::var("DUYA_WARM_HARNESS_POOL").ok().as_deref() == Some("0") {
        return false;
    }
    matches!(
        spec,
        HarnessSpec::Command { env, .. }
            if env.get("DUYA_HARNESS_WARM_POOL").map(String::as_str) == Some("1")
    )
}

#[cfg(windows)]
fn is_warm_pool_opted_in(_spec: &HarnessSpec) -> bool { false }

#[cfg(windows)]
#[derive(Clone)]
struct WindowsActorAdmission {
    launch: WindowsActorLaunch,
    model_resource: Option<String>,
    gate: Arc<WindowsLaunchGate>,
}
#[cfg(windows)]
#[derive(Clone)]
enum WindowsActorLaunch {
    // Historical fixtures only, never in the default product build.
    #[cfg(feature = "windows-runtime-fixture")]
    Direct(Arc<dyn Fn() -> Command + Send + Sync>),
    Lpac {
        stage: Arc<kernel_environment::trusted_config::WindowsLpacStage>,
        broker: Arc<kernel_environment::trusted_config::PrivateConsoleProof>,
        approval: Option<Arc<kernel_environment::trusted_config::WindowsApprovedHarness>>,
    },
}
#[cfg(windows)]
pub(crate) struct WindowsLaunchGate {
    revoked: std::sync::Mutex<bool>,
    stop: CancellationToken,
}
#[cfg(windows)]
impl WindowsLaunchGate {
    fn new(parent:&CancellationToken)->Self {Self{revoked:std::sync::Mutex::new(false),stop:parent.child_token()}}
    pub(crate) fn launch<T>(&self, start:impl FnOnce()->std::io::Result<T>)->std::io::Result<T>{
        let revoked=self.revoked.lock().map_err(|_|std::io::Error::other("Windows launch gate poisoned"))?;
        if *revoked||self.stop.is_cancelled(){return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied,"Windows launch revoked"));}
        // Revocation and creating the restricted process are ordered. An
        // already-created process is cancelled; none starts after revocation.
        start()
    }
    fn revoke(&self){
        // Fence the suspended-launch check even when launch holds the mutex.
        self.stop.cancel();
        if let Ok(mut revoked)=self.revoked.lock(){*revoked=true;}
    }
}
pub struct KernelHost {
    pub config: KernelHostConfig,
    pub storage: Arc<dyn KernelStorage>,
    pub drivers: Arc<DriverDispatcher>,
    pub environments: Arc<EnvironmentRegistry>,
    pub compile_opts: CompileOptions,
    pub active: DashMap<ActorId, Arc<ActiveActorHandle>>,
    actor_processes: DashMap<ActorId, (LeaseEpoch, CancellationToken)>,
    #[cfg(windows)]
    windows_admitted_actors: DashMap<ActorId, WindowsActorAdmission>,
    #[cfg(windows)]
    windows_revoked_harnesses: DashSet<String>,
    #[cfg(windows)]
    windows_artifact_gates: DashMap<String, Arc<WindowsLaunchGate>>,
    #[cfg(windows)]
    windows_generation_stop: CancellationToken,
    #[cfg(windows)]
    windows_claim_barrier: tokio::sync::Mutex<()>,
    #[cfg(windows)]
    windows_lpac_slot: Arc<tokio::sync::Mutex<()>>,
    background_processes: DashMap<String, BackgroundProcess>,
    background_shutdown: CancellationToken,
    finished_process_logs: FinishedJobLogs,
    terminating: DashMap<ActorId, Arc<ActiveActorHandle>>,
    pub templates: HarnessTemplateRegistry,
    warm_pending: DashMap<String, WarmPending>,
    warm_ready: tokio::sync::Mutex<HashMap<String, VecDeque<WarmReadyWorker>>>,
    warm_spawning: DashSet<String>,
    warm_unsupported: DashSet<String>,
    pub broadcaster: Arc<WatchBroadcaster>,
    pub start_time: Instant,
    /// Serializes policy changes with initializing active actor handles.
    grant_updates: RwLock<()>,
    /// Tracks last published journal seq per actor so new DB journal rows push live to watchers.
    last_published_seq: DashMap<ActorId, JournalSeq>,
    #[cfg(target_os = "linux")]
    verified_bundles: DashMap<String, crate::verified_bundle::ApprovedBundle>,
    #[cfg(all(test, target_os = "linux"))]
    test_receipt_gates: DashMap<String, private_admission_broker_test::ReceiptGate>,
}

impl KernelHost {
    pub fn new(
        config: KernelHostConfig,
        storage: Arc<dyn KernelStorage>,
        drivers: Arc<DriverDispatcher>,
    ) -> Arc<Self> {
        let compile_opts = CompileOptions::from_host_env(config.allow_sandbox_bypass);
        let mut providers: Vec<Arc<dyn EnvironmentProvider>> = vec![Arc::new(
            LocalEnvironmentProvider::default().with_egress_upstream(config.egress_upstream.clone()),
        )];
        #[cfg(target_os = "linux")]
        providers.push(Arc::new(kernel_env_local::managed_container::ManagedContainerProvider::new(
            config.egress_upstream.clone(),
        )));
        let environments = Arc::new(EnvironmentRegistry::from_providers(providers));
        Arc::new(Self {
            config,
            storage,
            drivers,
            environments,
            compile_opts,
            active: DashMap::new(),
            actor_processes: DashMap::new(),
            #[cfg(windows)]
            windows_admitted_actors: DashMap::new(),
            #[cfg(windows)]
            windows_revoked_harnesses: DashSet::new(),
            #[cfg(windows)]
            windows_artifact_gates: DashMap::new(),
            #[cfg(windows)]
            windows_generation_stop: CancellationToken::new(),
            #[cfg(windows)]
            windows_claim_barrier: tokio::sync::Mutex::new(()),
            #[cfg(windows)]
            windows_lpac_slot: Arc::new(tokio::sync::Mutex::new(())),
            background_processes: DashMap::new(),
            background_shutdown: CancellationToken::new(),
            finished_process_logs: FinishedJobLogs::default(),
            terminating: DashMap::new(),
            templates: HarnessTemplateRegistry::default(),
            warm_pending: DashMap::new(),
            warm_ready: tokio::sync::Mutex::new(HashMap::new()),
            warm_spawning: DashSet::new(),
            warm_unsupported: DashSet::new(),
            broadcaster: Arc::new(WatchBroadcaster::new()),
            start_time: Instant::now(),
            grant_updates: RwLock::new(()),
            last_published_seq: DashMap::new(),
            #[cfg(target_os = "linux")]
            verified_bundles: DashMap::new(),
            #[cfg(all(test, target_os = "linux"))]
            test_receipt_gates: DashMap::new(),
        })
    }

    /// Explicit opt-in from trusted Rust embedding code only. Not an RPC,
    /// package/daemon flag or renderer API. The embedder must verify owner
    /// approval for this exact actor, entry path, digest and interpreter.
    #[cfg(target_os = "linux")]
    pub async fn admit_verified_local_bundle(
        &self,
        actor_id: &str,
        approved_entry: &std::path::Path,
        approved_digest: [u8; 32],
        system_node: &std::path::Path,
    ) -> std::io::Result<String> {
        use std::io::{Error, ErrorKind};
        if actor_id.is_empty() || !approved_entry.is_absolute() {
            return Err(Error::new(ErrorKind::InvalidInput, "invalid bundle approval"));
        }
        #[cfg(test)]
        if let Some(gate) = self.test_receipt_gates.get(actor_id) {
            gate.authorize_at(Self::now_ms())?;
            let approval = &gate.approval;
            if approval.reviewed_entry != approved_entry || approval.entry_digest != approved_digest
                || approval.root_owned_node != system_node
            {
                return Err(Error::new(ErrorKind::PermissionDenied, "receipt binding mismatch"));
            }
        }
        let interpreter = crate::verified_bundle::trusted_interpreter(system_node)?;
        let program = interpreter.path.to_str()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "invalid interpreter path"))?
            .to_owned();
        let entry = approved_entry.to_str()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "invalid entry path"))?;
        let identity = serde_json::to_vec(&(actor_id, &approved_digest[..], entry, &interpreter))
            .map_err(Error::other)?;
        #[cfg(test)]
        let identity = if let Some(gate) = self.test_receipt_gates.get(actor_id) {
            serde_json::to_vec(&(identity, gate.binding()?)).map_err(Error::other)?
        } else {
            identity
        };
        let bundle = crate::verified_bundle::ApprovedBundle {
            actor_id: actor_id.to_owned(),
            path: approved_entry.to_owned(),
            digest: approved_digest,
            interpreter,
        };
        // Refuse admission when reading, digesting, or sealing is unavailable.
        drop(bundle.sealed_snapshot()?);
        drop(bundle.sealed_runtime()?);
        let name = self.templates.register_pinned(
            &sha256_hex(&identity),
            HarnessSpec::IsolatedCommand { program, args: vec!["-".into()] },
            BTreeMap::new(),
        ).await.ok_or_else(|| Error::other("invalid template identity"))?;
        let _grant_update = self.grant_updates.write().await;
        let expected = HarnessSpec::Template { name: name.clone() };
        if let Some(actor) = self.storage.get_actor(actor_id).map_err(Error::other)? {
            if actor.harness_spec != expected || !actor.mounts.is_empty()
                || actor.environment.is_some()
                || !self.storage.list_grants(actor_id).map_err(Error::other)?.is_empty()
            {
                return Err(Error::new(ErrorKind::PermissionDenied, "invalid reserved Actor admission"));
            }
        } else {
            self.storage.create_actor(CreateActorParams {
                actor_id: actor_id.to_owned(),
                parent_actor_id: None,
                root_correlation_id: format!("corr_{}", Ulid::new()),
                harness_spec: expected,
                mounts: vec![],
                environment: None,
                grants: vec![],
                budget: Default::default(),
                supervision: Default::default(),
                metadata: json!({}),
                max_consecutive_failures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
                now_ms: Self::now_ms(),
            }).map_err(Error::other)?;
        }
        self.verified_bundles.entry(name.clone()).or_insert(bundle);
        Ok(name)
    }

    pub fn now_ms() -> TimestampMs {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    /// Runs blocking storage operations on Tokio's blocking pool so async workers stay responsive.
    async fn run_db<T: Send + 'static>(
        &self,
        f: impl FnOnce(Arc<dyn KernelStorage>) -> T + Send + 'static,
    ) -> Result<T, KernelError> {
        let storage = Arc::clone(&self.storage);
        tokio::task::spawn_blocking(move || f(storage))
            .await
            .map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InternalError,
                    format!("db blocking task failed: {e}"),
                )
            })
    }

    /// Publishes any newly committed SQLite journal events for `actor_id` to live watchers.
    /// Drains the writer's in-memory post-COMMIT buffer first to avoid redundant SELECTs.
    pub fn publish_new_journal_events(&self, actor_id: &str) {
        let from_seq = self
            .last_published_seq
            .get(actor_id)
            .map(|r| *r.value())
            .unwrap_or(0);
        let events = match self.storage.drain_committed_journal(actor_id) {
            Some(events) => events,
            None => match self.storage.read_journal(actor_id, from_seq, false) {
                Ok(events) => events,
                Err(_) => return,
            },
        };
        let mut max_seq = from_seq;
        for ev in events {
            if ev.seq <= from_seq {
                continue;
            }
            if ev.seq > max_seq {
                max_seq = ev.seq;
            }
            self.broadcaster.publish_journal(ev);
        }
        if max_seq > from_seq {
            self.last_published_seq
                .insert(actor_id.to_string(), max_seq);
        }
    }

    // --- Generic Warm Harness Pool ---

    pub async fn handle_client_register_harness(
        self: &Arc<Self>,
        name: String,
        spec: HarnessSpec,
        contract_slots: BTreeMap<String, ContractSlotBindingRecord>,
    ) {
        self.warm_unsupported.remove(&name);
        self.drain_warm_template(&name).await;
        let should_warm = is_warm_pool_opted_in(&spec);
        self.templates
            .register_with_slots(name.clone(), spec, contract_slots)
            .await;
        if should_warm {
            let host = Arc::clone(self);
            tokio::spawn(async move {
                host.ensure_warm_worker(name).await;
            });
        }
    }

    pub async fn handle_client_unregister_harness(&self, name: &str) -> bool {
        let removed = self.templates.unregister(name).await;
        self.warm_unsupported.remove(name);
        self.drain_warm_template(name).await;
        removed
    }

    async fn drain_warm_template(&self, name: &str) {
        let mut to_cancel = Vec::new();
        {
            let mut ready = self.warm_ready.lock().await;
            if let Some(queue) = ready.remove(name) {
                for worker in queue {
                    to_cancel.push(worker.stop_token);
                }
            }
        }
        let pending_keys: Vec<String> = self
            .warm_pending
            .iter()
            .filter(|entry| entry.value().template_name == name)
            .map(|entry| entry.key().clone())
            .collect();
        for key in pending_keys {
            if let Some((_, pending)) = self.warm_pending.remove(&key) {
                to_cancel.push(pending.stop_token);
            }
        }
        for tok in to_cancel {
            tok.cancel();
        }
    }

    pub async fn shutdown_warm_pool(&self) {
        let mut to_cancel = Vec::new();
        {
            let mut ready = self.warm_ready.lock().await;
            for (_, queue) in ready.drain() {
                for worker in queue {
                    to_cancel.push(worker.stop_token);
                }
            }
        }
        let pending_keys: Vec<String> = self
            .warm_pending
            .iter()
            .map(|entry| entry.key().clone())
            .collect();
        for key in pending_keys {
            if let Some((_, pending)) = self.warm_pending.remove(&key) {
                to_cancel.push(pending.stop_token);
            }
        }
        for tok in to_cancel {
            tok.cancel();
        }
    }

    async fn prune_expired_warm_workers(&self) {
        let mut to_cancel = Vec::new();
        {
            let mut ready = self.warm_ready.lock().await;
            ready.retain(|_, queue| {
                let mut keep = VecDeque::with_capacity(queue.len());
                while let Some(worker) = queue.pop_front() {
                    if worker.ready_at.elapsed() > WARM_POOL_READY_TTL
                        || worker.assign_tx.is_closed()
                        || worker.stop_token.is_cancelled()
                    {
                        to_cancel.push(worker.stop_token);
                    } else {
                        keep.push_back(worker);
                    }
                }
                *queue = keep;
                !queue.is_empty()
            });
        }
        for tok in to_cancel {
            tok.cancel();
        }
    }

    pub async fn register_warm_ready(
        &self,
        template: &str,
        warm_token: &str,
    ) -> Result<(oneshot::Receiver<(ActorId, String)>, CancellationToken), KernelError> {
        let token_hash = sha256_hex(warm_token.as_bytes());
        let Some((_, pending)) = self.warm_pending.remove(&token_hash) else {
            return Err(KernelError::new(
                KernelErrorCode::Unauthorized,
                "invalid or expired warm harness token",
            ));
        };
        if pending.template_name != template {
            pending.stop_token.cancel();
            return Err(KernelError::new(
                KernelErrorCode::Unauthorized,
                "warm harness template mismatch",
            ));
        }
        if pending.stop_token.is_cancelled() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "warm harness standby was cancelled",
            ));
        }
        let (assign_tx, assign_rx) = oneshot::channel();
        let stop_token = pending.stop_token.clone();
        let mut evicted = Vec::new();
        {
            let mut ready = self.warm_ready.lock().await;
            let queue = ready.entry(template.to_string()).or_default();
            let mut keep = VecDeque::with_capacity(queue.len());
            while let Some(worker) = queue.pop_front() {
                if worker.ready_at.elapsed() > WARM_POOL_READY_TTL
                    || worker.assign_tx.is_closed()
                    || worker.stop_token.is_cancelled()
                {
                    evicted.push(worker.stop_token);
                } else {
                    keep.push_back(worker);
                }
            }
            while keep.len() >= WARM_POOL_MAX_READY_PER_TEMPLATE {
                if let Some(old) = keep.pop_front() {
                    evicted.push(old.stop_token);
                }
            }
            keep.push_back(WarmReadyWorker {
                assign_tx,
                pid: pending.pid,
                stop_token: pending.stop_token,
                ready_at: Instant::now(),
                assigned_actor: pending.assigned_actor,
            });
            *queue = keep;
        }
        for tok in evicted {
            tok.cancel();
        }
        debug!(%template, pid = pending.pid, "warm harness standby ready");
        Ok((assign_rx, stop_token))
    }

    async fn ensure_warm_worker(self: &Arc<Self>, name: String) {
        if std::env::var("DUYA_WARM_HARNESS_POOL").ok().as_deref() == Some("0") {
            return;
        }
        if self.warm_unsupported.contains(&name) {
            return;
        }
        if !self.warm_spawning.insert(name.clone()) {
            return;
        }
        struct SpawningGuard {
            host: Arc<KernelHost>,
            name: String,
        }
        impl Drop for SpawningGuard {
            fn drop(&mut self) {
                self.host.warm_spawning.remove(&self.name);
            }
        }
        let _guard = SpawningGuard {
            host: Arc::clone(self),
            name: name.clone(),
        };

        let Some(spec) = self.templates.resolve(&name).await else {
            return;
        };
        let HarnessSpec::Command {
            program,
            args,
            cwd,
            env,
        } = spec
        else {
            return;
        };
        if env.get("DUYA_HARNESS_WARM_POOL").map(String::as_str) != Some("1") {
            return;
        }
        // Skip if a healthy ready worker or pending spawn already exists for this template.
        let mut stale = Vec::new();
        let has_ready = {
            let mut ready = self.warm_ready.lock().await;
            if let Some(queue) = ready.get_mut(&name) {
                let mut keep = VecDeque::with_capacity(queue.len());
                while let Some(worker) = queue.pop_front() {
                    if worker.ready_at.elapsed() > WARM_POOL_READY_TTL
                        || worker.assign_tx.is_closed()
                        || worker.stop_token.is_cancelled()
                    {
                        stale.push(worker.stop_token);
                    } else {
                        keep.push_back(worker);
                    }
                }
                let ok = !keep.is_empty();
                if ok {
                    *queue = keep;
                } else {
                    ready.remove(&name);
                }
                ok
            } else {
                false
            }
        };
        for tok in stale {
            tok.cancel();
        }
        if has_ready {
            return;
        }
        if self
            .warm_pending
            .iter()
            .any(|entry| entry.value().template_name == name && !entry.value().stop_token.is_cancelled())
        {
            return;
        }

        self.spawn_warm_worker(name, program, args, cwd, env);
    }

    fn spawn_warm_worker(
        self: &Arc<Self>,
        template_name: String,
        program: String,
        args: Vec<String>,
        cwd: Option<String>,
        env: BTreeMap<String, String>,
    ) {
        let warm_token = format!("wt_{}_{}", Ulid::new(), Ulid::new());
        let token_hash = sha256_hex(warm_token.as_bytes());
        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .env("DUYA_KERNEL_SOCKET", &self.config.socket_path)
            .env("DUYA_WARM_TEMPLATE", &template_name)
            .env("DUYA_WARM_TOKEN", &warm_token)
            .env_remove("DUYA_ACTOR_ID")
            .env_remove("DUYA_LEASE_TOKEN")
            .env_remove("DUYA_KERNEL_WS_TOKEN")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(target_os = "linux")]
        {
            let daemon_pid = std::process::id();
            // Keep standby workers tied to the daemon lifetime.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::getppid() as u32 != daemon_pid {
                        return Err(std::io::Error::from(std::io::ErrorKind::Interrupted));
                    }
                    Ok(())
                });
            }
        }
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (key, value) in env {
            if !key.starts_with("DUYA_") {
                cmd.env(key, value);
            }
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                warn!(template = %template_name, %program, error = %err, "failed to spawn warm harness standby");
                return;
            }
        };
        let pid = child.id().unwrap_or(0);
        let stop_token = CancellationToken::new();
        let assigned_actor: AssignedActorSlot = Arc::new(tokio::sync::Mutex::new(None));
        self.warm_pending.insert(
            token_hash.clone(),
            WarmPending {
                template_name: template_name.clone(),
                pid,
                stop_token: stop_token.clone(),
                assigned_actor: Arc::clone(&assigned_actor),
            },
        );
        info!(template = %template_name, pid, %program, "spawned warm harness standby");

        if let Some(stdout) = child.stdout.take() {
            let tpl = template_name.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(warm_template = %tpl, stream = "stdout", "{line}");
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let tpl = template_name.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(warm_template = %tpl, stream = "stderr", "{line}");
                }
            });
        }

        let host = Arc::clone(self);
        tokio::spawn(async move {
            let status = tokio::select! {
                biased;
                () = stop_token.cancelled() => {
                    #[cfg(unix)]
                    if pid > 0 {
                        // The standby is the leader of its own process group.
                        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
                    }
                    let _ = child.start_kill();
                    child.wait().await
                }
                status = child.wait() => status,
            };

            let assigned = assigned_actor.lock().await.clone();
            if let Some((aid, epoch)) = assigned {
                if let Some((_, handle)) = host
                    .active
                    .remove_if(&aid, |_, handle| handle.epoch == epoch)
                {
                    handle.shutdown.cancel();
                    handle.cancel_all_in_flight();
                    if !handle.in_flight_calls.is_empty() {
                        host.terminating.insert(aid.clone(), handle);
                    }
                }
                host.actor_processes
                    .remove_if(&aid, |_, (ep, _)| *ep == epoch);
                let reason = match status {
                    Ok(s) => format!("process exited ({s})"),
                    Err(e) => format!("process wait error: {e}"),
                };
                let aid_db = aid.clone();
                let _ = host
                    .run_db(move |s| {
                        s.handle_crash(HandleCrashParams {
                            actor_id: aid_db,
                            expected_epoch: epoch,
                            reason,
                            now_ms: Self::now_ms(),
                        })
                    })
                    .await;
                host.publish_new_journal_events(&aid);
            } else {
                let exited_before_ready = host.warm_pending.remove(&token_hash).is_some();
                if exited_before_ready && !stop_token.is_cancelled() {
                    warn!(template = %template_name, pid, "warm harness standby exited before warm.ready; disabling warm pool for template");
                    host.warm_unsupported.insert(template_name.clone());
                }
                let mut ready = host.warm_ready.lock().await;
                if let Some(queue) = ready.get_mut(&template_name) {
                    queue.retain(|w| !Arc::ptr_eq(&w.assigned_actor, &assigned_actor));
                    if queue.is_empty() {
                        ready.remove(&template_name);
                    }
                }
            }
        });
    }

    async fn take_warm_worker(
        &self,
        template: &str,
        actor_id: &str,
        epoch: LeaseEpoch,
        raw_token: &str,
        process_stop: &CancellationToken,
    ) -> bool {
        let mut discarded = Vec::new();
        let claimed = loop {
            let candidate = {
                let mut ready = self.warm_ready.lock().await;
                let Some(queue) = ready.get_mut(template) else {
                    break None;
                };
                let item = queue.pop_front();
                if queue.is_empty() {
                    ready.remove(template);
                }
                item
            };
            let Some(worker) = candidate else {
                break None;
            };
            if worker.ready_at.elapsed() > WARM_POOL_READY_TTL
                || worker.assign_tx.is_closed()
                || worker.stop_token.is_cancelled()
            {
                discarded.push(worker.stop_token);
                continue;
            }
            if process_stop.is_cancelled() {
                // Actor was stopped before assignment; return worker to pool? Better cancel if stale.
                let mut ready = self.warm_ready.lock().await;
                ready.entry(template.to_string()).or_default().push_front(worker);
                break None;
            }
            // Hold assigned_actor across the send so the exit monitor cannot observe None
            // after the worker receives its lease token.
            let mut slot = worker.assigned_actor.lock().await;
            if worker.stop_token.is_cancelled() || worker.assign_tx.is_closed() {
                drop(slot);
                discarded.push(worker.stop_token);
                continue;
            }
            *slot = Some((actor_id.to_string(), epoch));
            self.actor_processes
                .insert(actor_id.to_string(), (epoch, worker.stop_token.clone()));
            if worker
                .assign_tx
                .send((actor_id.to_string(), raw_token.to_string()))
                .is_ok()
            {
                info!(%actor_id, epoch, pid = worker.pid, %template, "assigned warm harness worker");
                break Some(());
            }
            // Roll back on send failure and try the next entry if any.
            *slot = None;
            self.actor_processes
                .insert(actor_id.to_string(), (epoch, process_stop.clone()));
            discarded.push(worker.stop_token);
        };
        for tok in discarded {
            tok.cancel();
        }
        claimed.is_some()
    }

    /// Spawns background scheduler tick loop for wake_at timers and expired leases.
    pub fn spawn_scheduler_loop(self: &Arc<Self>, shutdown: CancellationToken) {
        let _=self.spawn_owned_scheduler_loop(shutdown);
    }

    /// Owner generation can join this exact scheduler before reporting stop.
    pub fn spawn_owned_scheduler_loop(self: &Arc<Self>, shutdown: CancellationToken)->tokio::task::JoinHandle<()> {
        let cleanup_host = Arc::clone(self);
        let cleanup_shutdown = shutdown.clone();
        tokio::spawn(async move {
            let mut timer = tokio::time::interval(Duration::from_secs(60));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = cleanup_shutdown.cancelled() => break,
                    _ = timer.tick() => cleanup_host.prune_process_logs().await,
                }
            }
        });
        let host = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(150));
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => {
                        #[cfg(windows)]
                        for entry in host.actor_processes.iter() { entry.value().1.cancel(); }
                        host.shutdown_warm_pool().await;
                        break;
                    }
                    _ = ticker.tick() => {
                        host.scheduler_tick().await;
                    }
                }
            }
        })
    }

    async fn scheduler_tick(self: &Arc<Self>) {
        let now = Self::now_ms();
        self.prune_expired_warm_workers().await;
        self.terminating
            .retain(|_, handle| !handle.in_flight_calls.is_empty());
        // Finish persisted termination work before waking any more actors.
        match self.run_db(move |s| s.has_reapable_actors(now)).await {
            Ok(Ok(true)) => match self.run_db(move |s| s.reap_actors(now)).await {
                Ok(Ok(actors)) => {
                    for actor_id in actors {
                        self.notify_killed_actor(&actor_id);
                        self.publish_new_journal_events(&actor_id);
                        let aid_get = actor_id.clone();
                        if let Ok(Ok(Some(actor))) =
                            self.run_db(move |s| s.get_actor(&aid_get)).await
                            && let Some(parent) = actor.parent_actor_id
                        {
                            self.publish_new_journal_events(&parent);
                            if let Some(handle) = self.active.get(&parent) {
                                handle.receive_notify.notify_waiters();
                            }
                        }
                        if !self.actor_processes.contains_key(&actor_id)
                            && !self.has_background_processes(&actor_id)
                            && !self
                                .terminating
                                .get(&actor_id)
                                .is_some_and(|handle| !handle.in_flight_calls.is_empty())
                        {
                            self.terminating.remove(&actor_id);
                            self.environments.cleanup_actor(&actor_id).await;
                            if let Err(error) = kernel_env_local::cleanup_local_scratch(&actor_id) {
                                warn!(%actor_id, %error, "could not remove actor scratch");
                                continue;
                            }
                            let aid_clean = actor_id.clone();
                            match self
                                .run_db(move |s| s.complete_actor_cleanup(&aid_clean))
                                .await
                            {
                                Ok(Ok(())) => {}
                                Ok(Err(error)) | Err(error) => {
                                    warn!(%actor_id, %error, "could not commit actor cleanup");
                                }
                            }
                        }
                    }
                }
                Ok(Err(error)) | Err(error) => warn!(%error, "could not reap actors"),
            },
            Ok(Ok(false)) => {}
            Ok(Err(error)) | Err(error) => warn!(%error, "could not check reapable actors"),
        }
        // 1. Reclaim expired leases.
        if let Ok(Ok(expired)) = self.run_db(move |s| s.find_expired_lease_actors(now)).await {
            for (actor_id, epoch) in expired {
                warn!(%actor_id, epoch, "reclaiming expired lease");
                // The worker lease can be reclaimed without terminating its owning Actor.
                self.stop_actor_harness(&actor_id);
                let aid_crash = actor_id.clone();
                let _ = self
                    .run_db(move |s| {
                        s.handle_crash(HandleCrashParams {
                            actor_id: aid_crash,
                            expected_epoch: epoch,
                            reason: "lease_expired".into(),
                            now_ms: now,
                        })
                    })
                    .await;
                self.publish_new_journal_events(&actor_id);
            }
        }
        // 2. Fire due persistent alarms (unified clock including `__park_wake__`).
        if matches!(self.run_db(move |s| s.has_due_alarms(now)).await, Ok(Ok(true)))
            && let Ok(Ok(alarm_actors)) = self.run_db(move |s| s.fire_due_alarms(now)).await
        {
            for actor_id in alarm_actors {
                self.publish_new_journal_events(&actor_id);
                if let Some(h) = self.active.get(&actor_id) {
                    h.receive_notify.notify_waiters();
                } else {
                    self.try_wake_actor(&actor_id).await;
                }
            }
        }
        // 3. Wake due CREATED/PARKED actors.
        if let Ok(Ok(due)) = self.run_db(move |s| s.find_due_wake_actors(now)).await {
            for actor_id in due {
                self.try_wake_actor(&actor_id).await;
            }
        }
    }

    #[cfg(windows)]
    fn windows_scope_valid(&self, actor:&duya_protocol::ActorRecord, admission:&WindowsActorAdmission)->bool {
        if self.windows_generation_stop.is_cancelled()||!actor.mounts.is_empty()||actor.environment.is_some()||admission.gate.stop.is_cancelled(){return false;}
        let Some(approval)=(match &admission.launch {
            WindowsActorLaunch::Lpac{approval,..}=>approval.as_ref(),
            #[cfg(feature="windows-runtime-fixture")]
            WindowsActorLaunch::Direct(_)=>None,
        }) else {
            #[cfg(feature="windows-runtime-fixture")]
            {return matches!(&actor.harness_spec,HarnessSpec::Template{name} if name=="windows-owned-fixture")&&
                self.storage.list_grants(&actor.actor_id).is_ok_and(|grants|grants.iter().all(|grant|admission.model_resource.as_ref().is_some_and(|resource|
                    grant.resource_pattern==*resource&&grant.actions.len()==1&&grant.actions[0]=="complete"&&grant.policy==GrantPolicy::Allow)))}
            #[cfg(not(feature="windows-runtime-fixture"))]
            {return false;}
        };
        let p=approval.preview();
        if self.windows_revoked_harnesses.contains(&p.id)||actor.parent_actor_id.is_some()||!matches!(&actor.harness_spec,HarnessSpec::Template{name} if name==&p.harness_name)||
            actor.metadata.get("windows_harness_id").and_then(|v|v.as_str())!=Some(p.id.as_str())||
            actor.metadata.get("windows_harness_integrity").and_then(|v|v.as_str())!=Some(p.integrity.as_str())||
            admission.model_resource.is_some()&&!p.requests_default_model {return false;}
        self.storage.list_grants(&actor.actor_id).is_ok_and(|grants|match &admission.model_resource{
            None=>grants.is_empty(),
            Some(resource)=>grants.len()==1&&grants[0].resource_pattern==*resource&&grants[0].actions.len()==1&&grants[0].actions[0]=="complete"&&
                grants[0].policy==GrantPolicy::Allow&&grants[0].revoked_at_ms.is_none()&&
                grants[0].expires_at_ms.is_none_or(|expiry|expiry>Self::now_ms())&&grants[0].constraints==duya_protocol::GrantConstraints::default(),
        })
    }

    /// Trusted native embedding only. The caller must separately verify the
    /// signed installed Node and obtain user approval for an exact model
    /// session; no wire command can supply a stage, program, argv or grant.
    /// Product Serve is still gated until this is wired to its real owner UI.
    #[cfg(windows)]
    pub async fn admit_windows_scoped_actor(&self,actor_id:&str,model_resource:Option<String>,
        approval:Arc<kernel_environment::trusted_config::WindowsApprovedHarness>,
        stage:Arc<kernel_environment::trusted_config::WindowsLpacStage>,
        broker:Arc<kernel_environment::trusted_config::PrivateConsoleProof>,
    )->Result<(),KernelError>{
        if approval.verify_enabled().is_err()||approval.preview().entry_sha256!=stage.bundle_digest(){
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied,"Windows approved artifact or staged digest invalid"));
        }
        let id=approval.preview().id.clone();
        self.admit_windows_actor(actor_id,model_resource,WindowsActorLaunch::Lpac{stage,broker,approval:Some(approval)}).await?;
        if self.windows_revoked_harnesses.contains(&id){
            self.revoke_windows_scoped_harness(&id).await;
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied,"Windows Harness revoked during admission"));
        }
        Ok(())
    }

    /// Native owner must revoke before persisting disable and await actual
    /// generation exit separately before claiming the process stopped.
    #[cfg(windows)]
    pub async fn revoke_windows_scoped_harness(&self,id:&str)->Vec<String>{
        self.windows_revoked_harnesses.insert(id.to_string());
        let gate=self.windows_artifact_gates.entry(id.to_string()).or_insert_with(||Arc::new(WindowsLaunchGate::new(&self.windows_generation_stop))).clone();
        gate.revoke();
        // Prevent a tick already preparing a lease from becoming invisible
        // to the exact revocation receipt. It has either published tracking
        // before this lock or sees the cancelled gate before claiming.
        let _claims=self.windows_claim_barrier.lock().await;
        let admissions:Vec<_>=self.windows_admitted_actors.iter().filter_map(|entry|match &entry.launch{
            WindowsActorLaunch::Lpac{approval:Some(approval),..} if approval.preview().id==id=>Some((entry.key().clone(),entry.gate.clone())),
            _=>None,
        }).collect();
        let mut actors=Vec::new();
        for (actor,gate) in admissions {
            gate.revoke();
            self.windows_admitted_actors.remove_if(&actor,|_,current|Arc::ptr_eq(&current.gate,&gate));
            actors.push(actor);
        }
        actors
    }
    /// Cancel the owner generation before waiting on any per-receipt mutex.
    /// A scheduler tick or native prepare already in flight cannot arm a new
    /// uncancelled gate. This is intentionally irreversible for the host.
    #[cfg(windows)]
    pub fn revoke_windows_owner_generation(&self){
        self.windows_generation_stop.cancel();
        for gate in self.windows_artifact_gates.iter(){gate.revoke();}
        self.windows_admitted_actors.clear();
        for actor in self.actor_processes.iter(){actor.value().1.cancel();}
    }
    #[cfg(windows)]
    pub fn windows_owner_generation_live(&self)->bool{!self.windows_generation_stop.is_cancelled()}
    #[cfg(windows)]
    pub async fn await_windows_owner_exit(&self,timeout:Duration)->bool{
        tokio::time::timeout(timeout,async{
            while !self.actor_processes.is_empty()||!self.active.is_empty(){tokio::time::sleep(Duration::from_millis(40)).await;}
        }).await.is_ok()
    }
    #[cfg(windows)]
    pub async fn await_windows_scoped_exit(&self,actors:&[String],timeout:Duration)->bool{
        tokio::time::timeout(timeout,async{
            loop{
                if actors.iter().all(|actor|!self.actor_processes.contains_key(actor)&&!self.active.contains_key(actor)){break;}
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }).await.is_ok()
    }

    #[cfg(all(windows,feature="windows-runtime-fixture"))]
    pub async fn admit_windows_diagnostic_actor(&self,actor_id:&str,model_resource:Option<String>,launch:Arc<dyn Fn()->Command+Send+Sync>)->Result<(),KernelError>{
        self.admit_windows_actor(actor_id,model_resource,WindowsActorLaunch::Direct(launch)).await
    }
    #[cfg(all(windows,feature="windows-runtime-fixture"))]
    pub async fn admit_windows_lpac_diagnostic_actor(&self,actor_id:&str,model_resource:Option<String>,
        stage:Arc<kernel_environment::trusted_config::WindowsLpacStage>,broker:Arc<kernel_environment::trusted_config::PrivateConsoleProof>)->Result<(),KernelError>{
        self.admit_windows_actor(actor_id,model_resource,WindowsActorLaunch::Lpac{stage,broker,approval:None}).await
    }
    #[cfg(windows)]
    async fn admit_windows_actor(&self,actor_id:&str,model_resource:Option<String>,launch:WindowsActorLaunch)->Result<(),KernelError>{
        let actor=self.storage.get_actor(actor_id)?.ok_or_else(||KernelError::new(KernelErrorCode::ActorNotFound,"Windows actor missing"))?;
        let gate=match &launch{
            WindowsActorLaunch::Lpac{approval:Some(approval),..}=>self.windows_artifact_gates.entry(approval.preview().id.clone()).or_insert_with(||Arc::new(WindowsLaunchGate::new(&self.windows_generation_stop))).clone(),
            _=>Arc::new(WindowsLaunchGate::new(&self.windows_generation_stop)),
        };
        let admission=WindowsActorAdmission{launch,model_resource,gate};
        if !self.windows_scope_valid(&actor,&admission)||!matches!(actor.status,ActorStatus::Created|ActorStatus::Parked){
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied,"Windows actor scope invalid"));
        }
        if let Some(resource)=&admission.model_resource&&self.drivers.providers.find_descriptor(resource,"complete").await.is_none(){
            return Err(KernelError::new(KernelErrorCode::ResourceNotFound,"Windows exact model not installed"));
        }
        use dashmap::mapref::entry::Entry;
        if self.windows_generation_stop.is_cancelled()||admission.gate.stop.is_cancelled(){return Err(KernelError::new(KernelErrorCode::CapabilityDenied,"Windows owner generation revoked"));}
        match self.windows_admitted_actors.entry(actor_id.to_string()){
            Entry::Occupied(_)=>Err(KernelError::new(KernelErrorCode::ProviderConflict,"Windows actor already admitted")),
            Entry::Vacant(entry)=>{entry.insert(admission);Ok(())}
        }
    }

    /// On Windows only explicitly admitted actors can wake. The default
    /// daemon does not have an admission caller; never run persisted commands.
    #[cfg(windows)]
    pub fn try_wake_actor<'a>(self:&'a Arc<Self>,actor_id:&'a str)->std::pin::Pin<Box<dyn std::future::Future<Output=()>+Send+'a>>{
        Box::pin(async move {
        let claims=self.windows_claim_barrier.lock().await;
        if self.windows_generation_stop.is_cancelled()||self.active.contains_key(actor_id)||self.actor_processes.contains_key(actor_id){return;}
        let Some(admission)=self.windows_admitted_actors.get(actor_id).map(|v|v.value().clone()) else{return};
        let lpac_slot=if matches!(&admission.launch,WindowsActorLaunch::Lpac{..}){
            match self.windows_lpac_slot.clone().try_lock_owned(){Ok(guard)=>Some(guard),Err(_)=>return}
        }else{None};
        let aid=actor_id.to_string();
        let Ok(Ok(Some(actor)))=self.run_db(move|s|s.get_actor(&aid)).await else{return};
        if !matches!(actor.status,ActorStatus::Created|ActorStatus::Parked)||actor.pause_requested||actor.kill_requested||!self.windows_scope_valid(&actor,&admission){return;}
        if let WindowsActorLaunch::Lpac{approval:Some(approval),..}=&admission.launch{
            let proof=approval.clone();
            if !tokio::task::spawn_blocking(move||proof.verify_enabled().is_ok()).await.unwrap_or(false){return;}
        }
        if admission.gate.stop.is_cancelled(){return;}
        let token=format!("lt_{}_{}",Ulid::new(),Ulid::new());
        let hash=sha256_hex(token.as_bytes());let aid=actor_id.to_string();let ttl_ms=self.config.lease_ttl_ms;let now=Self::now_ms();
        let Ok(Ok(claim))=self.run_db(move|s|s.claim_lease(ClaimLeaseParams{actor_id:aid,lease_token_hash:hash,ttl_ms,now_ms:now})).await else{return};
        self.publish_new_journal_events(actor_id);
        let stop=admission.gate.stop.child_token();
        self.actor_processes.insert(actor_id.to_string(),(claim.epoch,stop.clone()));
        drop(claims);
        #[cfg(feature="windows-runtime-fixture")]
        if std::env::var("DUYA_TEST_SCOPED_PAUSE_PHASE").as_deref()==Ok("claim"){
            if let Some(marker)=std::env::var_os("DUYA_TEST_SCOPED_PAUSE_MARKER"){
                let _=std::fs::write(marker,b"lease claimed, child not spawned");
                tokio::select!{_ = stop.cancelled()=>{},_ = tokio::time::sleep(Duration::from_secs(30))=>{}}
            }
        }
        let check=actor_id.to_string();
        let valid=self.run_db(move|s|s.get_actor(&check)).await.is_ok_and(|r|r.is_ok_and(|a|a.is_some_and(|a|a.status==ActorStatus::Starting&&a.lease_epoch==claim.epoch)));
        if !valid{self.actor_processes.remove_if(actor_id,|_,(epoch,_)|*epoch==claim.epoch);return;}
        let host=self.clone();let actor_id=actor_id.to_string();
        tokio::spawn(async move{
            let _lpac_slot=lpac_slot;
            let gate=admission.gate.clone();
            let result=match admission.launch{
                #[cfg(feature="windows-runtime-fixture")]
                WindowsActorLaunch::Direct(make_command)=>{
                    let command=make_command();
                    match admission.model_resource {
                        Some(resource)=>crate::server::run_windows_owned_model_harness_preflight(host.clone(),command,actor_id.clone(),token,claim.epoch,stop,resource).await,
                        None=>crate::server::run_windows_owned_harness_preflight(host.clone(),command,actor_id.clone(),token,claim.epoch,stop).await,
                    }
                },
                WindowsActorLaunch::Lpac{stage,broker,approval}=>crate::server::run_windows_lpac_harness_preflight(host.clone(),stage,broker,actor_id.clone(),token,claim.epoch,stop,admission.model_resource,gate.clone(),approval).await,
            };
            let aid=actor_id.clone();
            let _=host.run_db(move|s|s.handle_crash(HandleCrashParams{actor_id:aid,expected_epoch:claim.epoch,reason:"windows_native_generation_ended".into(),now_ms:Self::now_ms()})).await;
            host.publish_new_journal_events(&actor_id);
            if host.storage.get_actor(&actor_id).is_ok_and(|actor|actor.is_some_and(|actor|matches!(actor.status,ActorStatus::Terminated|ActorStatus::Failed))){
                host.windows_admitted_actors.remove_if(&actor_id,|_,current|Arc::ptr_eq(&current.gate,&gate));
            }
            // Publish and reconcile the exact lease before reporting the generation stopped.
            host.actor_processes.remove_if(&actor_id,|_,(epoch,_)|*epoch==claim.epoch);
            if let Err(error)=result{warn!(%actor_id,%error,"Windows owned generation failed");}
        });
        })
    }

    /// Attempts to claim a lease and spawn the local harness process for `actor_id`.
    #[cfg(not(windows))]
    pub async fn try_wake_actor(self: &Arc<Self>, actor_id: &str) {
        if self.active.contains_key(actor_id) || self.actor_processes.contains_key(actor_id) {
            return;
        }
        let aid_get = actor_id.to_string();
        let Ok(Ok(Some(actor))) = self.run_db(move |s| s.get_actor(&aid_get)).await else {
            return;
        };
        if !matches!(actor.status, ActorStatus::Created | ActorStatus::Parked)
            || actor.pause_requested
            || actor.kill_requested
        {
            return;
        }

        let (template_name, resolved_spec) = match &actor.harness_spec {
            HarnessSpec::Command { .. } | HarnessSpec::IsolatedCommand { .. } => {
                (None, actor.harness_spec.clone())
            }
            HarnessSpec::Template { name } => match self.templates.resolve(name).await {
                Some(spec) => (Some(name.clone()), spec),
                None => {
                    warn!(%actor_id, template = %name, "harness template not registered; skipping wake");
                    return;
                }
            },
            HarnessSpec::RemoteWorker { .. } => return,
        };

        let should_warm = template_name.is_some() && is_warm_pool_opted_in(&resolved_spec);

        let (program, args, cwd, env, isolated) = match resolved_spec {
            HarnessSpec::Command {
                program,
                args,
                cwd,
                env,
            } => (program, args, cwd, env, false),
            HarnessSpec::IsolatedCommand { program, args } => {
                (program, args, None, Default::default(), true)
            }
            _ => return,
        };

        #[cfg(target_os = "linux")]
        let (mut verified_input, mut verified_runtime) = (None, None);
        #[cfg(not(target_os = "linux"))]
        let verified_input: Option<Stdio> = None;
        if let HarnessSpec::Template { name } = &actor.harness_spec
            && name.starts_with(crate::state::PINNED_TEMPLATE_PREFIX)
        {
            #[cfg(target_os = "linux")]
            {
                if !actor.mounts.is_empty() || actor.environment.is_some()
                    || !self.storage.list_grants(actor_id).is_ok_and(|grants| grants.is_empty())
                {
                    return;
                }
                let bundle = self.verified_bundles.get(name).map(|entry| entry.value().clone());
                let Some(bundle) = bundle else { return };
                if bundle.actor_id != actor_id || !isolated || args != ["-"]
                    || bundle.interpreter.path.to_str() != Some(&program)
                {
                    return;
                }
                let Ok(snapshot) = bundle.sealed_snapshot() else { return };
                let Ok(runtime) = bundle.sealed_runtime() else { return };
                verified_input = Some(Stdio::from(snapshot));
                verified_runtime = Some(runtime);
            }
            #[cfg(not(target_os = "linux"))]
            return;
        }

        #[cfg(all(test, target_os = "linux"))]
        if let Some(gate) = self.test_receipt_gates.get(actor_id)
            && gate.authorize_at(Self::now_ms()).is_err()
        {
            return;
        }

        let raw_token = format!("lt_{}_{}", Ulid::new(), Ulid::new());
        let token_hash = sha256_hex(raw_token.as_bytes());
        let now = Self::now_ms();
        let aid_claim = actor_id.to_string();
        let ttl_ms = self.config.lease_ttl_ms;
        let Ok(Ok(claim)) = self
            .run_db(move |s| {
                s.claim_lease(ClaimLeaseParams {
                    actor_id: aid_claim,
                    lease_token_hash: token_hash,
                    ttl_ms,
                    now_ms: now,
                })
            })
            .await
        else {
            return;
        };
        self.publish_new_journal_events(actor_id);

        let process_stop = CancellationToken::new();
        self.actor_processes
            .insert(actor_id.to_string(), (claim.epoch, process_stop.clone()));
        let aid_check = actor_id.to_string();
        if !self
            .run_db(move |s| s.get_actor(&aid_check))
            .await
            .is_ok_and(|res| {
                res.is_ok_and(|actor| {
                    actor.is_some_and(|actor| {
                        actor.status == ActorStatus::Starting && actor.lease_epoch == claim.epoch
                    })
                })
            })
        {
            self.actor_processes
                .remove_if(actor_id, |_, (ep, _)| *ep == claim.epoch);
            return;
        }

        if !isolated
            && let Some(ref tpl_name) = template_name
            && self
                .take_warm_worker(tpl_name, actor_id, claim.epoch, &raw_token, &process_stop)
                .await
        {
            if should_warm {
                let host = Arc::clone(self);
                let tpl = tpl_name.clone();
                tokio::spawn(async move { host.ensure_warm_worker(tpl).await; });
            }
            return;
        }
        let standard_command = || if isolated {            crate::harness_sandbox::command(&self.config.socket_path, &program, &args)
        } else {
            let mut cmd = Command::new(&program);
            cmd.args(&args)
                .env("DUYA_KERNEL_SOCKET", &self.config.socket_path);
            Ok(cmd)
        };
        #[cfg(target_os = "linux")]
        let cmd = if let Some(runtime) = verified_runtime {
            crate::harness_sandbox::command_with_runtime(&self.config.socket_path, runtime)
        } else {
            standard_command()
        };
        #[cfg(not(target_os = "linux"))]
        let cmd = standard_command();
        let child = cmd.and_then(|mut cmd| {
            cmd.env("DUYA_ACTOR_ID", actor_id)
                .env("DUYA_LEASE_TOKEN", &raw_token)
                .env_remove("DUYA_KERNEL_WS_TOKEN")
                .stdin(verified_input.unwrap_or_else(Stdio::null))
                .stdout(if isolated {
                    Stdio::null()
                } else {
                    Stdio::piped()
                })
                .stderr(if isolated {
                    Stdio::null()
                } else {
                    Stdio::piped()
                })
                .kill_on_drop(true);
            #[cfg(unix)]
            cmd.process_group(0);
            #[cfg(target_os = "linux")]
            {
                let daemon_pid = std::process::id();
                // Keep the harness tied to the daemon even if the daemon cannot run its reaper.
                unsafe {
                    cmd.pre_exec(move || {
                        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::getppid() as u32 != daemon_pid {
                            return Err(std::io::Error::from(std::io::ErrorKind::Interrupted));
                        }
                        Ok(())
                    });
                }
            }
            if let Some(dir) = cwd {
                cmd.current_dir(dir);
            }
            for (key, value) in env {
                if !key.starts_with("DUYA_") {
                    cmd.env(key, value);
                }
            }
            cmd.spawn()
        });

        match child {
            Ok(mut child) => {
                let pid = child.id().unwrap_or(0);
                info!(%actor_id, epoch = claim.epoch, pid, %program, "spawned harness process");

                if let Some(stdout) = child.stdout.take() {
                    let aid = actor_id.to_string();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(stdout).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            debug!(actor_id = %aid, stream = "stdout", "{line}");
                        }
                    });
                }
                if let Some(stderr) = child.stderr.take() {
                    let aid = actor_id.to_string();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(stderr).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            debug!(actor_id = %aid, stream = "stderr", "{line}");
                        }
                    });
                }

                let host = Arc::clone(self);
                let aid = actor_id.to_string();
                let epoch = claim.epoch;
                tokio::spawn(async move {
                    let status = tokio::select! {
                        biased;
                        () = process_stop.cancelled() => {
                            #[cfg(unix)]
                            if pid > 0 {
                                // The harness is the leader of its own group for its entire lifetime.
                                unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
                            }
                            let _ = child.start_kill();
                            child.wait().await
                        }
                        status = child.wait() => status,
                    };
                    if let Some((_, handle)) = host
                        .active
                        .remove_if(&aid, |_, handle| handle.epoch == epoch)
                    {
                        handle.shutdown.cancel();
                        handle.cancel_all_in_flight();
                        if !handle.in_flight_calls.is_empty() {
                            host.terminating.insert(aid.clone(), handle);
                        }
                    }
                    host.actor_processes
                        .remove_if(&aid, |_, (ep, _)| *ep == epoch);
                    let reason = match status {
                        Ok(s) => format!("process exited ({s})"),
                        Err(e) => format!("process wait error: {e}"),
                    };
                    // `handle_crash` is a no-op if actor already cleanly parked or terminated.
                    let aid_db = aid.clone();
                    let _ = host
                        .run_db(move |s| {
                            s.handle_crash(HandleCrashParams {
                                actor_id: aid_db,
                                expected_epoch: epoch,
                                reason,
                                now_ms: Self::now_ms(),
                            })
                        })
                        .await;
                    host.publish_new_journal_events(&aid);
                });

                if should_warm && let Some(tpl) = template_name {
                    let host = Arc::clone(self);
                    tokio::spawn(async move {
                        host.ensure_warm_worker(tpl).await;
                    });
                }
            }
            Err(err) => {
                self.actor_processes
                    .remove_if(actor_id, |_, (ep, _)| *ep == claim.epoch);
                warn!(%actor_id, %program, error = %err, "failed to spawn harness");
                let aid_db = actor_id.to_string();
                let reason = format!("spawn failed: {err}");
                let epoch = claim.epoch;
                let _ = self
                    .run_db(move |s| {
                        s.handle_crash(HandleCrashParams {
                            actor_id: aid_db,
                            expected_epoch: epoch,
                            reason,
                            now_ms: Self::now_ms(),
                        })
                    })
                    .await;
                self.publish_new_journal_events(actor_id);
            }
        }
    }

    // --- Harness Syscall Handlers ---

    pub async fn handle_hello(
        &self,
        req: HelloRequest,
        connection_id: ConnectionId,
        push_tx: mpsc::UnboundedSender<WireFrame>,
    ) -> Result<HelloReply, KernelError> {
        if !is_supported_protocol_version(&req.protocol_version) {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("unsupported protocol_version {}", req.protocol_version),
            ));
        }
        let negotiated_features = negotiate_features(&req.supported_features);
        let token_hash = sha256_hex(req.lease_token.as_bytes());
        // Loading the initial grants and publishing the handle must see the same policy.
        let _grant_update = self.grant_updates.read().await;
        let now = Self::now_ms();
        let aid_db = req.actor_id.clone();
        let conn_db = connection_id.clone();
        let ttl_ms = self.config.lease_ttl_ms;
        let (accepted, actor, grants) = self
            .run_db(move |s| -> Result<_, KernelError> {
                let accepted = s.accept_hello(AcceptHelloParams {
                    actor_id: aid_db.clone(),
                    lease_token_hash: token_hash,
                    connection_id: conn_db,
                    ttl_ms,
                    now_ms: now,
                })?;
                let actor = s.get_actor(&aid_db)?.ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::ActorNotFound,
                        "actor disappeared after hello",
                    )
                })?;
                let grants = s.list_grants(&aid_db)?;
                Ok((accepted, actor, grants))
            })
            .await??;

        let handle = Arc::new(ActiveActorHandle {
            actor_id: req.actor_id.clone(),
            epoch: accepted.epoch,
            connection_id: connection_id.clone(),
            lease_expires_at_ms: AtomicI64::new(accepted.lease_expires_at_ms),
            persisted_lease_expires_at_ms: AtomicI64::new(accepted.lease_expires_at_ms),
            pending_read_bytes: AtomicU64::new(0),
            has_read_byte_budget: accepted.has_read_byte_budget,
            mounts: RwLock::new(actor.mounts),
            environment: RwLock::new(actor.environment),
            grants: RwLock::new(grants),
            policy_cache: DashMap::new(),
            push_tx,
            receive_notify: Arc::new(Notify::new()),
            shutdown: CancellationToken::new(),
            in_flight_calls: DashMap::new(),
            trap_waiters: DashMap::new(),
        });
        self.active.insert(req.actor_id.clone(), handle);
        self.publish_new_journal_events(&req.actor_id);

        Ok(HelloReply {
            epoch: accepted.epoch,
            connection_id,
            lease_ttl_ms: self.config.lease_ttl_ms,
            heartbeat_interval_ms: self.config.heartbeat_interval_ms,
            server_version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: Some(PROTOCOL_VERSION.to_string()),
            negotiated_features,
        })
    }

    pub async fn on_harness_disconnect(&self, actor_id: &str, epoch: LeaseEpoch, conn_id: &str) {
        let Some((_, handle)) = self.active.remove_if(actor_id, |_, handle| {
            handle.epoch == epoch && handle.connection_id == conn_id
        }) else {
            return;
        };
        handle.shutdown.cancel();
        handle.cancel_all_in_flight();
        if !handle.in_flight_calls.is_empty() {
            self.terminating.insert(actor_id.to_string(), handle);
        }
        if let Some(process) = self.actor_processes.get(actor_id)
            && process.value().0 == epoch
        {
            process.value().1.cancel();
        }
        let aid_db = actor_id.to_string();
        let _ = self
            .run_db(move |s| {
                s.handle_crash(HandleCrashParams {
                    actor_id: aid_db,
                    expected_epoch: epoch,
                    reason: "harness_socket_disconnected".into(),
                    now_ms: Self::now_ms(),
                })
            })
            .await;
        self.publish_new_journal_events(actor_id);
    }

    fn make_fence(actor_id: &str, epoch: LeaseEpoch, conn_id: &str) -> LeaseFence {
        LeaseFence {
            actor_id: actor_id.to_string(),
            epoch,
            connection_id: conn_id.to_string(),
            now_ms: Self::now_ms(),
        }
    }

    pub async fn handle_heartbeat(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
    ) -> Result<HeartbeatReply, KernelError> {
        // Skip durable SQLite heartbeat writes while more than half the lease TTL remains.
        if let Ok(h) = self.verify_fast_path_handle(actor_id, epoch, conn_id) {
            let now = Self::now_ms();
            let persisted_exp = h.persisted_lease_expires_at_ms.load(Ordering::Acquire);
            if persisted_exp.saturating_sub(now) > self.config.lease_ttl_ms / 2 {
                return Ok(HeartbeatReply {
                    lease_expires_at_ms: persisted_exp,
                });
            }
        }
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let ttl_ms = self.config.lease_ttl_ms;
        let new_exp = self.run_db(move |s| s.heartbeat(&fence, ttl_ms)).await??;
        if let Some(h) = self.active.get(actor_id)
            && h.epoch == epoch
            && h.connection_id == conn_id
        {
            h.persisted_lease_expires_at_ms
                .store(new_exp, Ordering::Release);
            h.lease_expires_at_ms.store(new_exp, Ordering::Release);
        }
        Ok(HeartbeatReply {
            lease_expires_at_ms: new_exp,
        })
    }

    pub async fn handle_bootstrap(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
    ) -> Result<BootstrapReply, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let snap = self.run_db(move |s| s.bootstrap(&fence)).await??;
        let visible_mounts: Vec<VisibleMount> =
            snap.actor.mounts.iter().map(VisibleMount::from).collect();
        let workspace = snap
            .actor
            .environment
            .as_ref()
            .map(|b| visible_workspace(b, &self.compile_opts))
            .transpose()?;
        let contract_slots = match &snap.actor.harness_spec {
            HarnessSpec::Template { name } => self
                .templates
                .resolve_entry(name)
                .await
                .map(|entry| entry.contract_slots)
                .filter(|slots| !slots.is_empty()),
            _ => None,
        };
        Ok(BootstrapReply {
            checkpoint: snap.checkpoint,
            entries: snap.entries,
            unacked_count: snap.unacked_count,
            unresolved_effects: snap.unresolved_effects,
            pending_traps: snap.pending_traps,
            mounts: visible_mounts,
            workspace,
            grants: snap.grants,
            budget: snap.actor.budget,
            usage: snap.actor.usage,
            contract_slots,
        })
    }

    pub async fn handle_harness_resources_list(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        prefix: Option<&str>,
    ) -> Result<Vec<ResourceDescriptor>, KernelError> {
        let handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let grants = handle.grants.read().await.clone();
        let all = self.drivers.list_all_descriptors().await;
        let now = Self::now_ms();
        let filtered = all
            .into_iter()
            .filter(|d| prefix.is_none_or(|p| d.resource.starts_with(p)))
            .filter(|d| {
                !matches!(
                    evaluate_capability(
                        &grants,
                        &d.resource,
                        &d.action,
                        &ConstraintCheckContext::default(),
                        now
                    ),
                    CapabilityDecision::Deny { .. }
                )
            })
            .collect();
        Ok(filtered)
    }

    pub async fn handle_receive(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        timeout_ms: u64,
    ) -> Result<JsonValue, KernelError> {
        let handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

        let notified = handle.receive_notify.notified();
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        if let Some(msg) = self
            .run_db(move |s| s.deliver_next_message(&fence))
            .await??
        {
            return Ok(json!({ "message": msg, "woke_by": "message" }));
        }
        if tokio::time::Instant::now() >= deadline {
            return Ok(json!({ "message": null, "woke_by": "timeout" }));
        }
        tokio::select! {
            _ = notified => {
                let fence2 = Self::make_fence(actor_id, epoch, conn_id);
                if let Some(msg) = self.run_db(move |s| s.deliver_next_message(&fence2)).await?? {
                    Ok(json!({ "message": msg, "woke_by": "message" }))
                } else {
                    Ok(json!({ "message": null, "woke_by": "cancel" }))
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                Ok(json!({ "message": null, "woke_by": "timeout" }))
            }
        }
    }

    pub async fn handle_poll_steer(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        limit: u32,
    ) -> Result<JsonValue, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let msgs = self.run_db(move |s| s.poll_steer(&fence, limit)).await??;
        Ok(json!({ "messages": msgs }))
    }

    fn verify_fast_path_handle(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
    ) -> Result<Arc<ActiveActorHandle>, KernelError> {
        let handle = self
            .active
            .get(actor_id)
            .map(|r| Arc::clone(r.value()))
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::StaleEpoch,
                    "actor has no active in-memory lease",
                )
            })?;
        if handle.epoch != epoch {
            return Err(KernelError::new(
                KernelErrorCode::StaleEpoch,
                format!("stale epoch: expected {}, got {epoch}", handle.epoch),
            ));
        }
        if handle.connection_id != conn_id {
            return Err(KernelError::new(
                KernelErrorCode::Unauthorized,
                "connection_id mismatch on active handle",
            ));
        }
        if handle.lease_expires_at_ms.load(Ordering::Acquire) <= Self::now_ms() {
            return Err(KernelError::new(
                KernelErrorCode::LeaseExpired,
                "lease expired",
            ));
        }
        Ok(handle)
    }

    async fn dispatch_environment(
        &self,
        remote: Option<&duya_protocol::EnvironmentBinding>,
        grant: Option<&duya_protocol::CapabilityGrant>,
        resource: &str,
        action: &str,
        args: JsonValue,
        ctx: DispatchContext,
    ) -> Result<kernel_drivers::DriverOutcome, KernelError> {
        if let Some(binding) = remote
            && matches!(resource, "/fs" | "/process")
        {
            return crate::remote_environment::invoke(
                binding, grant, resource, action, args, &ctx, false,
            )
            .await;
        }
        #[cfg(target_os = "linux")]
        let _workspace_lease = if resource == "/fs"
            && ctx
                .environment
                .as_ref()
                .is_some_and(|env| env.kind() == "managed_container")
        {
            let root = &ctx
                .effective_policy
                .as_ref()
                .ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::CapabilityDenied,
                        "Missing managed workspace policy",
                    )
                })?
                .workspace_roots[0]
                .path;
            Some(kernel_env_local::managed_container::lock_workspace(root)?.1)
        } else {
            None
        };
        self.drivers.dispatch(resource, action, args, ctx).await
    }

    /// Caller must hold `self.grant_updates.read()` so cache fills linearize with invalidation.
    fn resolve_effective_policy(
        &self,
        handle: &ActiveActorHandle,
        binding: &duya_protocol::EnvironmentBinding,
        matched_grant: Option<&CapabilityGrant>,
    ) -> Result<Arc<EffectivePolicy>, KernelError> {
        let key = matched_grant.map(|g| g.grant_id.clone());
        if let Some(cached) = handle.policy_cache.get(&key) {
            return Ok(Arc::clone(cached.value()));
        }
        let compiled = Arc::new(compile_effective_policy(
            binding,
            matched_grant,
            &self.compile_opts,
        )?);
        handle.policy_cache.insert(key, Arc::clone(&compiled));
        Ok(compiled)
    }

    async fn ensure_invoke_grant_current(
        handle: &ActiveActorHandle,
        matched: Option<&CapabilityGrant>,
    ) -> Result<(), KernelError> {
        let now = Self::now_ms();
        if let Some(matched) = matched
            && matched.expires_at_ms.is_none_or(|expiry| expiry > now)
            && handle.grants.read().await.iter().any(|current| current == matched)
        {
            return Ok(());
        }
        Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "capability grant changed before dispatch",
        ))
    }

    pub async fn handle_invoke(
        self: &Arc<Self>,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        call_id: CallId,
        mut req: InvokeRequest,
    ) -> Result<InvokeReply, KernelError> {
        let handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let (driver_side_effect, driver_fast_path) = self
            .drivers
            .classify_action(&req.resource, &req.action)
            .await?;

        let process_mode = if req.resource == "/process" && req.action == "run" {
            process_jobs::process_mode(&req.args)?
        } else {
            None
        };
        // Caller may escalate side_effect false -> true, never downgrade driver's true.
        let side_effect = driver_side_effect || req.side_effect.unwrap_or(false);
        let fast_path = driver_fast_path && !side_effect;

        let grants = handle.grants.read().await.clone();
        let mounts = handle.mounts.read().await.clone();
        let env_binding = handle.environment.read().await.clone();
        let mut background = match process_mode {
            Some(true) => process_jobs::background_timeout(&req.args, req.timeout_ms)?,
            Some(false)
                if env_binding.as_ref().is_some_and(|binding| {
                    binding.environment.kind() == "local"
                        && binding.profile != duya_protocol::SecurityProfile::Host
                        && req.args.get("stdin").is_none_or(JsonValue::is_null)
                }) =>
            {
                process_jobs::background_timeout(&req.args, req.timeout_ms)?
            }
            _ => None,
        };
        let now = Self::now_ms();

        // Extract constraint context from args for capability evaluation.
        let vpath_arg = req
            .args
            .get("path")
            .or_else(|| req.args.get("cwd"))
            .or_else(|| req.args.get("from"))
            .and_then(|v| v.as_str());
        let prog_arg = req.args.get("program").and_then(|v| v.as_str());
        let parsed_url = if req.resource == "/net" {
            req.args
                .get("url")
                .and_then(|v| v.as_str())
                .and_then(|u| url::Url::parse(u).ok())
        } else {
            None
        };
        let host_arg = parsed_url.as_ref().and_then(|u| u.host_str());
        let method_arg = if req.resource == "/net" {
            req.args.get("method").and_then(|v| v.as_str())
        } else {
            None
        };
        let secret_names = if req.resource == "/net" {
            kernel_drivers::NetDriver::extract_secret_refs(&req.args)
        } else {
            Vec::new()
        };
        let secret_slices: Vec<&str> = secret_names.iter().map(|s| s.as_str()).collect();

        let process_args = if req.resource == "/process" && req.action == "run" {
            let args: kernel_drivers::process::ProcessRunArgs =
                serde_json::from_value(req.args.clone()).map_err(|e| {
                    KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        format!("invalid /process.run args: {e}"),
                    )
                })?;
            Some(args)
        } else {
            None
        };
        let ctx_check = ConstraintCheckContext {
            virtual_path: process_args
                .as_ref()
                .map(|args| args.cwd.as_str())
                .or(vpath_arg),
            host: host_arg,
            method: method_arg,
            program: prog_arg,
            process_args: process_args.as_ref().map(|args| args.args.as_slice()),
            process_env: process_args.as_ref().map(|args| &args.env),
            timeout_ms: background.or_else(|| {
                process_args
                    .as_ref()
                    .map(|args| args.effective_timeout_ms(req.timeout_ms))
                    .or(req.timeout_ms)
            }),
            secret_refs: &secret_slices,
            ..Default::default()
        };

        let decision = evaluate_capability(&grants, &req.resource, &req.action, &ctx_check, now);
        let (ask_trap, matched_grant_id) = match decision {
            CapabilityDecision::Allow { grant_id } => (false, grant_id),
            CapabilityDecision::Ask { grant_id } => (true, grant_id),
            CapabilityDecision::Deny { reason } => {
                return Err(KernelError::new(KernelErrorCode::CapabilityDenied, reason));
            }
        };
        let ask_trap = ask_trap || (env_binding.as_ref().is_some_and(|binding| {
            matches!(binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { .. })
        }) && !matches!(req.resource.as_str(), "/process" | "/fs" | "/actors" | "/models")
            && !req.resource.starts_with("/models/")
            && !req.resource.starts_with("/actors/"))
            || env_binding.as_ref().is_some_and(|binding| {
                requires_host_effect_approval(binding.profile, &req.resource, driver_side_effect)
            });
        let matched_grant = grants.iter().find(|g| g.grant_id == matched_grant_id);
        let allow_private_ips = matched_grant
            .and_then(|g| g.constraints.extra.get("allow_private_ips"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let max_response_bytes = matched_grant.and_then(|g| g.constraints.max_bytes);

        let remote_binding = env_binding
            .as_ref()
            .filter(|binding| !binding.environment.has_local_workspace());
        if remote_binding.is_some() && req.resource == "/net" {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "/net requires a worker network driver for remote environments",
            ));
        }
        let resolved_env = match &env_binding {
            Some(binding) if remote_binding.is_none() => {
                #[cfg(target_os = "linux")]
                if matches!(binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { .. }) {
                    kernel_env_local::managed_container::validate_workspace(&binding.workspace.roots[0].path)?;
                }
                Some(self.environments.resolve(&binding.environment).await?)
            }
            _ => None,
        };

        // Grant mutations and admissions share a linearization point. A stale
        // policy snapshot cannot start a new effect or populate policy_cache after revoke returns.
        let grant_update = self.grant_updates.read().await;
        Self::ensure_invoke_grant_current(&handle, matched_grant).await?;
        let effective_policy = match &env_binding {
            Some(binding) if remote_binding.is_none() => {
                Some(self.resolve_effective_policy(&handle, binding, matched_grant)?)
            }
            _ => None,
        };

        if background.is_some()
            && effective_policy.as_ref().is_none_or(|policy| {
                policy.policy.sandbox != duya_protocol::SandboxRequirement::Required
            })
        {
            if process_mode == Some(true) {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "background processes require a local sandboxed execution environment",
                ));
            }
            // Explicit foreground compatibility for legacy/remote/host or a policy
            // that intentionally disables the sandbox. No managed job has started.
            background = None;
        }
        // Bind managed launch approval/replay to the timeout, including the
        // outer InvokeRequest field when it constrained the request.
        if let Some(timeout_ms) = background {
            req.args["timeout_ms"] = json!(timeout_ms);
        }

        // Pure reads skip the effect ledger. Bytes still count against the durable subtree budget.
        if fast_path && !ask_trap {
            let cancel = handle.shutdown.child_token();
            handle
                .in_flight_calls
                .insert(call_id.clone(), cancel.clone());
            let dctx = DispatchContext {
                actor_epoch: Some(handle.epoch),
                actor_id: actor_id.to_string(),
                call_id: call_id.clone(),
                mounts,
                stream: false,
                side_effect,
                timeout_ms: req.timeout_ms,
                cancel,
                delta_tx: None,
                allow_private_ips,
                max_response_bytes,
                process_env_allowlist: matched_grant
                    .and_then(|grant| grant.constraints.allowed_env_vars.clone()),
                environment: resolved_env,
                effective_policy,
            };
            drop(grant_update);
            let outcome = self
                .dispatch_environment(
                    remote_binding,
                    matched_grant,
                    &req.resource,
                    &req.action,
                    req.args,
                    dctx,
                )
                .await;
            handle.in_flight_calls.remove(&call_id);
            let outcome = outcome?;

            if outcome.read_bytes > 0 {
                if !handle.has_read_byte_budget {
                    handle
                        .pending_read_bytes
                        .fetch_add(outcome.read_bytes, Ordering::Relaxed);
                } else {
                    let fence = Self::make_fence(actor_id, epoch, conn_id);
                    let bytes = outcome.read_bytes;
                    let allowed = self
                        .run_db(move |s| s.charge_read_bytes(&fence, bytes))
                        .await??;
                    self.publish_new_journal_events(actor_id);
                    if !allowed {
                        return Err(KernelError::new(
                            KernelErrorCode::QuotaExceeded,
                            "read byte budget exhausted",
                        ));
                    }
                }
            }

            return Ok(InvokeReply {
                effect_status: InvokeEffectStatus::FastRead,
                output: Some(outcome.output),
                usage: Some(outcome.usage),
                trap_id: None,
            });
        }

        // Mutating / non-fast-path call: requires idempotency_key and two-phase ledger.
        let idempotency_key = req.idempotency_key.clone().ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                "idempotency_key is required for mutating or trapped invoke()",
            )
        })?;

        let estimate = req.budget_estimate.clone().unwrap_or(UsageTotals {
            invocations: 1,
            ..Default::default()
        });

        // Phase 1: ACID begin_effect.
        let fence1 = Self::make_fence(actor_id, epoch, conn_id);
        let begin_params = BeginEffectParams {
            fence: fence1,
            idempotency_key: idempotency_key.clone(),
            resource: req.resource.clone(),
            action: req.action.clone(),
            args: req.args.clone(),
            side_effect,
            budget_estimate: estimate.clone(),
            ask_trap,
            trap_kind: if ask_trap {
                Some("permission_approval".into())
            } else {
                None
            },
            trap_prompt: Some(json!({
                "resource": req.resource, "action": req.action, "args": req.args,
                "grant_id": matched_grant_id,
            })),
        };
        let begin = self.run_db(move |s| s.begin_effect(begin_params)).await??;
        self.publish_new_journal_events(actor_id);

        match begin {
            BeginEffectOutcome::CachedResult { result, usage } => {
                return Ok(InvokeReply {
                    effect_status: InvokeEffectStatus::Settled,
                    output: Some(result),
                    usage: Some(usage),
                    trap_id: None,
                });
            }
            BeginEffectOutcome::CachedError { error } => return Err(error),
            BeginEffectOutcome::TrapPending { trap_id } => {
                if req.on_trap == OnTrapMode::ReturnPending {
                    return Ok(InvokeReply {
                        effect_status: InvokeEffectStatus::TrapPending,
                        output: None,
                        usage: None,
                        trap_id: Some(trap_id),
                    });
                }
                // `on_trap == Wait`: suspend in memory awaiting `traps.resolve` or CANCEL.
                let (tx, rx) = tokio::sync::oneshot::channel();
                handle.trap_waiters.insert(trap_id.clone(), tx);
                let cancel = handle.shutdown.child_token();
                handle
                    .in_flight_calls
                    .insert(call_id.clone(), cancel.clone());
                drop(grant_update);
                let wait_res = tokio::select! {
                    d = rx => d.ok(),
                    _ = cancel.cancelled() => None,
                };
                handle.trap_waiters.remove(&trap_id);
                handle.in_flight_calls.remove(&call_id);

                match wait_res {
                    Some(TrapDecision::Approve) => {
                        let _grant_update = self.grant_updates.read().await;
                        Self::ensure_invoke_grant_current(&handle, matched_grant).await?;
                        // Re-enter Phase 1 to atomically burn `consumed_at_ms` & move AWAITING_TRAP -> INTENT.
                        let fence_r = Self::make_fence(actor_id, epoch, conn_id);
                        let retry_params = BeginEffectParams {
                            fence: fence_r,
                            idempotency_key: idempotency_key.clone(),
                            resource: req.resource.clone(),
                            action: req.action.clone(),
                            args: req.args.clone(),
                            side_effect,
                            budget_estimate: estimate,
                            ask_trap: true,
                            trap_kind: None,
                            trap_prompt: Some(json!({ "grant_id": matched_grant_id })),
                        };
                        match self.run_db(move |s| s.begin_effect(retry_params)).await?? {
                            BeginEffectOutcome::Execute { .. } => {}
                            BeginEffectOutcome::CachedResult { result, usage } => {
                                return Ok(InvokeReply {
                                    effect_status: InvokeEffectStatus::Settled,
                                    output: Some(result),
                                    usage: Some(usage),
                                    trap_id: None,
                                });
                            }
                            BeginEffectOutcome::CachedError { error } => return Err(error),
                            BeginEffectOutcome::TrapPending { trap_id } => {
                                return Ok(InvokeReply {
                                    effect_status: InvokeEffectStatus::TrapPending,
                                    output: None,
                                    usage: None,
                                    trap_id: Some(trap_id),
                                });
                            }
                        }
                    }
                    Some(TrapDecision::Deny) => {
                        return Err(KernelError::new(
                            KernelErrorCode::TrapDenied,
                            "trap denied by resolver",
                        ));
                    }
                    None => {
                        return Err(KernelError::new(
                            KernelErrorCode::Cancelled,
                            "invoke cancelled while awaiting trap",
                        ));
                    }
                }
            }
            BeginEffectOutcome::Execute { .. } => drop(grant_update),
        }

        // A background launch commits its owner marker and idempotent reply
        // before scheduling the command. Other invokes retain their wait semantics.
        let dispatch_res = if let Some(timeout_ms) = background {
            match self
                .start_background_process(BackgroundLaunch {
                    fence: Self::make_fence(actor_id, epoch, conn_id),
                    req: &req,
                    call_id: &call_id,
                    idempotency_key: &idempotency_key,
                    expected_grant_id: &matched_grant_id,
                    approved: ask_trap,
                    timeout_ms,
                    detached: process_mode == Some(true),
                })
                .await
            {
                Ok(reply) => return Ok(reply),
                Err(err) => Err(err),
            }
        } else {
            // Phase 2: off-DB driver dispatch with Delta streaming & Cancel support.
            let cancel = handle.shutdown.child_token();
            handle
                .in_flight_calls
                .insert(call_id.clone(), cancel.clone());

            let (delta_tx, delta_task) = if req.stream {
                let (tx, mut rx) = mpsc::unbounded_channel::<JsonValue>();
                let push_tx = handle.push_tx.clone();
                let broadcaster = Arc::clone(&self.broadcaster);
                let aid = actor_id.to_string();
                let cid = call_id.clone();
                let delta_cancel = cancel.clone();
                let delta_handle = Arc::clone(&handle);
                let jh = tokio::spawn(async move {
                    let mut chunk_index = 0_u64;
                    while let Some(data) = crate::state::next_live_delta(
                        &mut rx,
                        &delta_cancel,
                        &delta_handle.lease_expires_at_ms,
                        Self::now_ms,
                    )
                    .await
                    {
                        let frame = WireFrame::Push {
                            event: PushEvent::Delta {
                                actor_id: aid.clone(),
                                call_id: cid.clone(),
                                chunk_index,
                                data: data.clone(),
                            },
                        };
                        let _ = push_tx.send(frame);
                        broadcaster.publish_delta(aid.clone(), cid.clone(), chunk_index, data);
                        chunk_index += 1;
                    }
                });
                (Some(tx), Some(jh))
            } else {
                (None, None)
            };

            let dctx = DispatchContext {
                actor_epoch: Some(handle.epoch),
                actor_id: actor_id.to_string(),
                call_id: call_id.clone(),
                mounts,
                stream: req.stream,
                side_effect,
                timeout_ms: req.timeout_ms,
                cancel,
                delta_tx,
                allow_private_ips,
                max_response_bytes,
                process_env_allowlist: matched_grant
                    .and_then(|grant| grant.constraints.allowed_env_vars.clone()),
                environment: resolved_env,
                effective_policy,
            };
            let dispatch_res = self
                .dispatch_environment(
                    remote_binding,
                    matched_grant,
                    &req.resource,
                    &req.action,
                    req.args,
                    dctx,
                )
                .await;
            handle.in_flight_calls.remove(&call_id);
            if let Some(jh) = delta_task {
                let _ = jh.await;
            }

            dispatch_res
        };

        // Phase 3: ACID settle_effect.
        let fence2 = Self::make_fence(actor_id, epoch, conn_id);
        match dispatch_res {
            Ok(mut outcome) => {
                outcome.usage.invocations = outcome.usage.invocations.max(1);
                let settle_params = SettleEffectParams {
                    fence: fence2,
                    call_id: call_id.clone(),
                    idempotency_key,
                    outcome: SettleEffectKind::Settled {
                        result: outcome.output.clone(),
                    },
                    actual_usage: outcome.usage.clone(),
                };
                self.run_db(move |s| s.settle_effect(settle_params)).await??;
                self.publish_new_journal_events(actor_id);
                Ok(InvokeReply {
                    effect_status: InvokeEffectStatus::Settled,
                    output: Some(outcome.output),
                    usage: Some(outcome.usage),
                    trap_id: None,
                })
            }
            Err(err) => {
                let settle_kind = if err.code == KernelErrorCode::Cancelled {
                    if side_effect {
                        SettleEffectKind::Unknown {
                            reason: "cancelled_mid_side_effect".into(),
                        }
                    } else {
                        SettleEffectKind::Cancelled { retryable: true }
                    }
                } else if side_effect
                    && matches!(
                        err.code,
                        KernelErrorCode::DriverTimeout | KernelErrorCode::EffectUnknown
                    )
                {
                    SettleEffectKind::Unknown {
                        reason: if err.code == KernelErrorCode::DriverTimeout {
                            "timeout_mid_side_effect".into()
                        } else {
                            "unconfirmed_side_effect".into()
                        },
                    }
                } else {
                    SettleEffectKind::Failed {
                        error: err.clone(),
                        retryable: err.retryable && !side_effect,
                    }
                };
                let settle_params = SettleEffectParams {
                    fence: fence2,
                    call_id: call_id.clone(),
                    idempotency_key,
                    outcome: settle_kind,
                    actual_usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                };
                let _ = self.run_db(move |s| s.settle_effect(settle_params)).await;
                self.publish_new_journal_events(actor_id);
                Err(err)
            }
        }
    }

    pub fn handle_cancel_call(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        target_call_id: &str,
    ) -> Result<bool, KernelError> {
        let handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        if let Some(tok) = handle.in_flight_calls.get(target_call_id) {
            tok.cancel();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn handle_resolve_effect(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: ResolveEffectRequest,
    ) -> Result<EffectIntentRecord, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let rec = self.storage.reconcile_effect(ReconcileEffectParams {
            actor_id: actor_id.to_string(),
            fence: Some(fence),
            idempotency_key: req.idempotency_key,
            resolution: req.resolution,
            reconciled_by: format!("actor:{actor_id}"),
            evidence: req.evidence,
            result: req.result,
            actual_usage: req.actual_usage,
            now_ms: Self::now_ms(),
        })?;
        self.publish_new_journal_events(actor_id);
        Ok(rec)
    }

    pub async fn handle_commit(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: CommitRequest,
    ) -> Result<CommitReply, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let pending = self
            .active
            .get(actor_id)
            .map(|h| h.pending_read_bytes.swap(0, Ordering::AcqRel))
            .unwrap_or(0);
        let commit_params = CommitParams {
            fence,
            expected_checkpoint_seq: req.expected_checkpoint_seq,
            control_state: req.control_state,
            append_entries: req.append_entries,
            head_entry_id: req.head_entry_id,
            base_entry_id: req.base_entry_id,
            acked_seqs: req.acked_seqs,
            flush_read_bytes: pending,
            events: req.events,
            terminal: req.terminal,
            terminal_result: req.terminal_result,
        };
        let out = match self.run_db(move |s| s.commit(commit_params)).await {
            Ok(Ok(out)) => out,
            Ok(Err(err)) | Err(err) => {
                if pending > 0
                    && let Some(h) = self.active.get(actor_id)
                {
                    h.pending_read_bytes.fetch_add(pending, Ordering::Relaxed);
                }
                return Err(err);
            }
        };
        self.publish_new_journal_events(actor_id);
        for cid in &out.cascaded_actor_ids {
            self.notify_killed_actor(cid);
            self.publish_new_journal_events(cid);
        }
        // Leave the current request alive long enough to return its commit result.
        // Terminal process cleanup runs from the durable reaper queue.
        Ok(CommitReply {
            journal_seq: out.journal_seq,
            cp_seq: out.cp_seq,
        })
    }

    pub fn handle_exit_actor(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        request: duya_protocol::ActorExitRequest,
    ) -> Result<CommitReply, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let pending = self
            .active
            .get(actor_id)
            .map(|h| h.pending_read_bytes.swap(0, Ordering::AcqRel))
            .unwrap_or(0);
        let outcome = match self.storage.exit_actor(
            Self::make_fence(actor_id, epoch, conn_id),
            request,
            pending,
        ) {
            Ok(outcome) => outcome,
            Err(err) => {
                if pending > 0
                    && let Some(h) = self.active.get(actor_id)
                {
                    h.pending_read_bytes.fetch_add(pending, Ordering::Relaxed);
                }
                return Err(err);
            }
        };
        self.publish_new_journal_events(actor_id);
        for child_id in outcome.cascaded_actor_ids {
            self.notify_killed_actor(&child_id);
            self.publish_new_journal_events(&child_id);
        }
        Ok(CommitReply {
            journal_seq: outcome.journal_seq,
            cp_seq: outcome.cp_seq,
        })
    }

    async fn park_actor(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: ParkRequest,
        wait_actors: Option<ActorWaitBarrier>,
    ) -> Result<ParkOutcome, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let pending = self
            .active
            .get(actor_id)
            .map(|h| h.pending_read_bytes.swap(0, Ordering::AcqRel))
            .unwrap_or(0);
        let park_params = ParkParams {
            fence,
            expected_checkpoint_seq: req.expected_checkpoint_seq,
            control_state: req.control_state,
            append_entries: req.append_entries,
            head_entry_id: req.head_entry_id,
            base_entry_id: req.base_entry_id,
            acked_seqs: req.acked_seqs,
            flush_read_bytes: pending,
            wake_at_ms: req.wake_at_ms,
            wait_traps: req.wait_traps,
            wait_actors,
            reason: req.reason,
        };
        let out = match self.run_db(move |s| s.try_park(park_params)).await {
            Ok(Ok(out)) => out,
            Ok(Err(err)) | Err(err) => {
                if pending > 0
                    && let Some(h) = self.active.get(actor_id)
                {
                    h.pending_read_bytes.fetch_add(pending, Ordering::Relaxed);
                }
                return Err(err);
            }
        };
        self.publish_new_journal_events(actor_id);

        if let ParkOutcome::Parked {
            terminated,
            cascaded_actor_ids,
            ..
        } = &out
        {
            if !terminated {
                self.active.remove_if(actor_id, |_, h| h.epoch == epoch);
                // A Windows park commits durable state but the actual LPAC
                // process may still be exiting. Keep the tracking entry
                // until the native job has terminated and lease reconciliation
                // completes; disable/owner shutdown cannot report early.
                #[cfg(not(windows))]
                self.actor_processes
                    .remove_if(actor_id, |_, (ep, _)| *ep == epoch);
                #[cfg(windows)]
                if let Some(stop)=self.actor_processes.get(actor_id).and_then(|process| (process.value().0==epoch).then(||process.value().1.clone())){
                    // A parked lease cannot keep the single restricted
                    // process slot indefinitely. Allow the park reply to
                    // drain, then cancel only this exact generation.
                    tokio::spawn(async move{tokio::time::sleep(Duration::from_secs(2)).await;stop.cancel();});
                }
            }
            for id in cascaded_actor_ids {
                self.notify_killed_actor(id);
                self.publish_new_journal_events(id);
            }
        }
        Ok(out)
    }

    pub async fn handle_park(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: ParkRequest,
    ) -> Result<ParkReply, KernelError> {
        match self.park_actor(actor_id, epoch, conn_id, req, None).await? {
            ParkOutcome::Parked {
                cp_seq, terminated, ..
            } => Ok(ParkReply::Parked {
                parked: true,
                terminated,
                cp_seq,
            }),
            ParkOutcome::Refused {
                cp_seq,
                next_messages,
            } => Ok(ParkReply::Refused {
                parked: false,
                cp_seq,
                next_messages,
            }),
            ParkOutcome::ActorsReady { .. } => Err(KernelError::new(
                KernelErrorCode::InternalError,
                "unexpected actor wait result",
            )),
        }
    }

    pub async fn handle_syscall_wait(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: SyscallWaitActorsRequest,
    ) -> Result<SyscallWaitActorsReply, KernelError> {
        match self
            .park_actor(actor_id, epoch, conn_id, req.park, Some(req.barrier))
            .await?
        {
            ParkOutcome::ActorsReady {
                cp_seq,
                correlation_id,
                results,
            } => Ok(SyscallWaitActorsReply::Ready {
                cp_seq,
                correlation_id,
                results,
            }),
            ParkOutcome::Parked {
                cp_seq, terminated, ..
            } => Ok(SyscallWaitActorsReply::Parked { cp_seq, terminated }),
            ParkOutcome::Refused {
                cp_seq,
                next_messages,
            } => Ok(SyscallWaitActorsReply::Interrupted {
                cp_seq,
                next_messages,
            }),
        }
    }

    pub fn handle_syscall_child_entries(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: duya_protocol::ClientListActorEntriesRequest,
    ) -> Result<duya_protocol::ClientListActorEntriesReply, KernelError> {
        self.storage
            .list_child_entries(&Self::make_fence(actor_id, epoch, conn_id), &req)
    }

    pub fn handle_syscall_list(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: SyscallListActorsRequest,
    ) -> Result<SyscallListActorsReply, KernelError> {
        let capabilities = self.handle_syscall_capabilities(actor_id, epoch, conn_id)?;
        if !matches!(
            evaluate_capability(
                &capabilities.grants,
                "/actors",
                "list",
                &ConstraintCheckContext::default(),
                Self::now_ms(),
            ),
            CapabilityDecision::Allow { .. }
        ) {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "list capability denied",
            ));
        }
        let actors = self
            .storage
            .list_actors(
                req.status,
                Some(actor_id),
                req.limit.unwrap_or(50).clamp(1, 256),
                None,
            )?
            .into_iter()
            .map(|actor| ChildActorInfo {
                child_actor_id: actor.actor_id,
                status: actor.status,
                cp_seq: actor.latest_cp_seq,
            })
            .collect();
        Ok(SyscallListActorsReply { actors })
    }

    pub fn handle_syscall_capabilities(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
    ) -> Result<SyscallCapabilitiesReply, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let grants = self.storage.actor_grants(&fence)?;
        Ok(SyscallCapabilitiesReply { grants })
    }

    pub async fn handle_syscall_cancel(
        self: &Arc<Self>,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: SyscallCancelActorRequest,
    ) -> Result<SyscallCancelActorReply, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let signal = if req.force {
            ClientControlSignal::Kill
        } else {
            ClientControlSignal::Cancel
        };
        let outcome = self.storage.signal_child(
            &fence,
            req.child_actor_id.clone(),
            req.reason.clone(),
            req.force,
        )?;
        self.deliver_control_signal(&req.child_actor_id, signal, req.reason.as_ref(), &outcome)
            .await;
        Ok(SyscallCancelActorReply {
            status: outcome.status,
            cancel_gen: outcome.cancel_gen,
        })
    }

    pub async fn handle_syscall_spawn(
        self: &Arc<Self>,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: SyscallSpawnRequest,
    ) -> Result<SyscallSpawnReply, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let request = serde_json::to_value(&req).map_err(|error| {
            KernelError::new(KernelErrorCode::InvalidArgument, error.to_string())
        })?;
        let request_hash = compute_request_hash("/actors", "spawn", &request);
        if let Some(reply) =
            self.storage
                .child_spawn_reply(&fence, &req.idempotency_key, &request_hash)?
        {
            return Ok(reply);
        }
        let parent = self.storage.get_actor(actor_id)?.ok_or_else(|| {
            KernelError::new(KernelErrorCode::ActorNotFound, "parent actor not found")
        })?;

        // Look up trusted contract slot bindings owned by the parent actor's harness template.
        let (parent_template_name, parent_slots) = match &parent.harness_spec {
            HarnessSpec::Template { name } => (
                Some(name.as_str()),
                self.templates
                    .resolve_entry(name)
                    .await
                    .map(|entry| entry.contract_slots)
                    .unwrap_or_default(),
            ),
            _ => (None, BTreeMap::new()),
        };

        let mut child_budget = req.budget.unwrap_or_default();
        let mut slot_read_only_workspace = false;

        let target_template = if let Some(slot_name) = req.slot.as_deref() {
            let trimmed_slot = slot_name.trim();
            if trimmed_slot.is_empty() {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "contract slot name must be non-empty",
                ));
            }
            let binding = parent_slots.get(trimmed_slot).ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("contract slot '{trimmed_slot}' is not bound for this harness"),
                )
            })?;
            if binding.kind != "harness" {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("contract slot '{trimmed_slot}' is not a harness delegation target"),
                ));
            }
            let bound_template = binding.harness_template.as_deref().ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("contract slot '{trimmed_slot}' has no target harness template"),
                )
            })?;
            if !req.harness_template.is_empty() && req.harness_template != bound_template {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!(
                        "harness_template '{}' does not match contract slot '{trimmed_slot}' target '{bound_template}'",
                        req.harness_template
                    ),
                ));
            }
            if let Some(authority) = &binding.authority {
                if let Some(ceiling) = &authority.max_grants {
                    validate_slot_grants_ceiling(trimmed_slot, ceiling, &req.grants, actor_id)?;
                }
                if authority.read_only_workspace {
                    if req.mounts.iter().any(|m| m.mode == MountMode::ReadWrite) {
                        return Err(KernelError::new(
                            KernelErrorCode::CapabilityDenied,
                            format!(
                                "contract slot '{trimmed_slot}' requires read-only workspace mounts"
                            ),
                        ));
                    }
                    slot_read_only_workspace = true;
                }
                if let Some(slot_max_depth) = authority.max_spawn_depth {
                    if let Some(requested_depth) = child_budget.max_spawn_depth {
                        if requested_depth > slot_max_depth {
                            return Err(KernelError::new(
                                KernelErrorCode::CapabilityDenied,
                                format!(
                                    "child max_spawn_depth ({requested_depth}) exceeds contract slot '{trimmed_slot}' ceiling ({slot_max_depth})"
                                ),
                            ));
                        }
                    } else {
                        let effective_cap = match parent.budget.max_spawn_depth {
                            Some(parent_depth) if parent_depth > 0 => {
                                slot_max_depth.min(parent_depth - 1)
                            }
                            _ => slot_max_depth,
                        };
                        child_budget.max_spawn_depth = Some(effective_cap);
                    }
                }
            }
            bound_template.to_string()
        } else {
            let trimmed_template = req.harness_template.trim();
            if trimmed_template.is_empty() {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "either slot or harness_template is required",
                ));
            }
            // Anti-bypass: any external harness bound to a contract slot (or any
            // slot with an authority ceiling) must be delegated via `slot`.
            let bypasses_slot = parent_slots.values().any(|binding| {
                binding.kind == "harness"
                    && binding.harness_template.as_deref() == Some(trimmed_template)
                    && (parent_template_name != Some(trimmed_template)
                        || binding.authority.is_some())
            });
            if bypasses_slot {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!(
                        "harness template '{trimmed_template}' is bound to a contract slot and must be delegated via `slot`"
                    ),
                ));
            }
            trimmed_template.to_string()
        };

        if self.templates.resolve(&target_template).await.is_none() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "child harness template is not registered",
            ));
        }

        let (mut child_mounts, mut child_environment) = match &parent.environment {
            Some(parent_env) => {
                let child_env =
                    attenuate_child_binding(parent_env, &req.mounts, req.security_profile)?;
                if child_env.profile != parent_env.profile
                    && req.grants.iter().any(|grant| {
                        grant.policy != GrantPolicy::Deny
                            && grant.constraints.extra.get("environment").is_some()
                    })
                {
                    return Err(KernelError::new(
                        KernelErrorCode::CapabilityDenied,
                        "a narrower child profile cannot inherit environment grant overrides",
                    ));
                }
                let child_mounts = if !req.mounts.is_empty()
                    && req
                        .mounts
                        .iter()
                        .all(|mount| mount.from_parent_path == mount.virtual_path)
                    && req
                        .mounts
                        .iter()
                        .zip(&child_env.workspace.roots)
                        .all(|(mount, root)| {
                            mount.from_parent_path == root.path
                                && parent_env
                                    .workspace
                                    .roots
                                    .iter()
                                    .any(|parent_root| parent_root.path == root.path)
                        }) {
                    // Environment roots were already attenuated against the parent binding.
                    child_env
                        .workspace
                        .roots
                        .iter()
                        .map(|root| duya_protocol::MountSpec {
                            virtual_path: root.path.clone(),
                            host_path: root.path.clone(),
                            mode: root.mode,
                        })
                        .collect()
                } else if parent.mounts.is_empty() {
                    Vec::new()
                } else {
                    validate_child_mounts(&parent.mounts, &req.mounts)?
                };
                (child_mounts, Some(child_env))
            }
            None if req.security_profile.is_some() => {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "a child cannot select a security profile without a parent environment",
                ));
            }
            None => (validate_child_mounts(&parent.mounts, &req.mounts)?, None),
        };
        if slot_read_only_workspace {
            for mount in &mut child_mounts {
                mount.mode = MountMode::ReadOnly;
            }
            if let Some(env) = &mut child_environment {
                for root in &mut env.workspace.roots {
                    root.mode = MountMode::ReadOnly;
                }
            }
        }
        let child_id = format!("act_{}", Ulid::new());
        self.broadcaster.record_lineage(actor_id, &child_id).await;
        let has_initial_message = req.initial_message.is_some();
        let reply = self.storage.spawn_child(SpawnChildParams {
            actor: CreateActorParams {
                actor_id: child_id,
                parent_actor_id: Some(actor_id.to_string()),
                root_correlation_id: parent.root_correlation_id,
                harness_spec: HarnessSpec::Template {
                    name: target_template,
                },
                mounts: child_mounts,
                environment: child_environment,
                grants: req.grants,
                budget: child_budget,
                supervision: req.supervision,
                metadata: req.metadata,
                max_consecutive_failures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
                now_ms: fence.now_ms,
            },
            fence,
            idempotency_key: req.idempotency_key,
            request_hash,
            initial_message: req.initial_message,
            budget_ratio_bps: req.budget_ratio_bps,
        })?;
        self.publish_new_journal_events(actor_id);
        self.publish_new_journal_events(&reply.child_actor_id);
        if has_initial_message {
            self.try_wake_actor(&reply.child_actor_id).await;
        }
        Ok(reply)
    }

    /// Best-effort ephemeral broadcast from an active actor to subscribed clients.
    /// Zero SQLite writes and zero Effect Ledger entries.
    pub fn handle_emit(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: EmitRequest,
    ) -> Result<JsonValue, KernelError> {
        let _handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        if req.topic.trim().is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "emit topic must be non-empty",
            ));
        }
        self.broadcaster.publish_ephemeral(
            actor_id.to_string(),
            req.topic,
            req.correlation_id,
            req.coalesce,
            req.payload,
        );
        Ok(json!({ "ok": true }))
    }

    /// Revokes OPEN traps owned by the calling actor and clears any in-memory waiters.
    pub fn handle_cancel_traps(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: CancelTrapsRequest,
    ) -> Result<CancelTrapsReply, KernelError> {
        let handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let cancelled_trap_ids = self.storage.cancel_traps(CancelTrapsParams {
            fence,
            trap_ids: req.trap_ids,
        })?;
        for tid in &cancelled_trap_ids {
            handle.trap_waiters.remove(tid);
        }
        self.publish_new_journal_events(actor_id);
        Ok(CancelTrapsReply { cancelled_trap_ids })
    }

    pub fn handle_alarm_schedule(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: ScheduleAlarmRequest,
    ) -> Result<AlarmRecord, KernelError> {
        let _handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let alarm = self.storage.schedule_alarm(ScheduleAlarmParams {
            fence,
            key: req.key,
            trigger: req.trigger,
            payload: req.payload,
        })?;
        self.publish_new_journal_events(actor_id);
        Ok(alarm)
    }

    pub fn handle_alarm_cancel(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: CancelAlarmRequest,
    ) -> Result<JsonValue, KernelError> {
        let _handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let cancelled = self.storage.cancel_alarm(CancelAlarmParams {
            fence,
            key: req.key,
        })?;
        self.publish_new_journal_events(actor_id);
        Ok(json!({ "cancelled": cancelled }))
    }

    pub fn handle_alarm_list(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
    ) -> Result<ListAlarmsReply, KernelError> {
        let _handle = self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let alarms = self.storage.list_alarms(&fence)?;
        Ok(ListAlarmsReply { alarms })
    }

    pub async fn handle_syscall_send(
        self: &Arc<Self>,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        req: SyscallSendRequest,
    ) -> Result<JsonValue, KernelError> {
        let fence = Self::make_fence(actor_id, epoch, conn_id);
        let target = req.target_actor_id.clone();
        let out = self.storage.send_actor_message(&fence, req)?;
        self.publish_new_journal_events(&target);
        self.post_admit_notify(&target, out.should_wake, out.is_steer)
            .await;

        Ok(json!({ "seq": out.seq, "stage": out.stage }))
    }

    // --- Client Control-Plane Handlers ---

    pub async fn handle_client_spawn(
        self: &Arc<Self>,
        req: ClientSpawnActorRequest,
    ) -> Result<ActorSpawnReply, KernelError> {
        if let Some(binding) = &req.environment {
            validate_execution_binding(binding)?;
        }
        let actor_id = format!("act_{}", Ulid::new());
        let corr = req
            .correlation_id
            .unwrap_or_else(|| format!("corr_{}", Ulid::new()));
        let create_params = CreateActorParams {
            actor_id: actor_id.clone(),
            parent_actor_id: None,
            root_correlation_id: corr,
            harness_spec: req.harness_spec,
            mounts: req.mounts,
            environment: req.environment,
            grants: req.grants,
            budget: req.budget,
            supervision: req.supervision,
            metadata: req.metadata,
            max_consecutive_failures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
            now_ms: Self::now_ms(),
        };
        let created = self.run_db(move |s| s.create_actor(create_params)).await??;
        self.publish_new_journal_events(&actor_id);
        Ok(ActorSpawnReply {
            actor_id: created.actor_id,
            status: created.status,
            cp_seq: created.latest_cp_seq,
        })
    }

    pub async fn handle_client_fork(
        self: &Arc<Self>,
        req: ClientForkActorRequest,
    ) -> Result<ActorSpawnReply, KernelError> {
        if let Some(binding) = &req.environment {
            validate_execution_binding(binding)?;
        }
        let new_id = format!("act_{}", Ulid::new());
        let created = self.storage.fork_actor(ForkActorParams {
            new_actor_id: new_id.clone(),
            source_actor_id: req.source_actor_id,
            at_cp_seq: req.at_cp_seq,
            harness_spec: req.harness_spec,
            mounts: req.mounts,
            environment: req.environment,
            grants: req.grants,
            budget: req.budget,
            supervision: req.supervision,
            metadata: req.metadata,
            max_consecutive_failures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
            now_ms: Self::now_ms(),
        })?;
        self.publish_new_journal_events(&new_id);
        Ok(ActorSpawnReply {
            actor_id: created.actor_id,
            status: created.status,
            cp_seq: created.latest_cp_seq,
        })
    }

    pub async fn handle_client_rewind(
        self: &Arc<Self>,
        req: ClientRewindActorRequest,
    ) -> Result<ActorRewindReply, KernelError> {
        let out = self.storage.rewind_actor(RewindActorParams {
            actor_id: req.actor_id.clone(),
            to_cp_seq: req.to_cp_seq,
            expected_checkpoint_seq: req.expected_checkpoint_seq,
            idempotency_key: req.idempotency_key,
            now_ms: Self::now_ms(),
        })?;
        if !out.deduplicated {
            if out.evicted_active_lease {
                // Storage has already bumped lease_epoch and moved status to PARKED, so stopping the idle harness cannot trip handle_crash.
                self.stop_actor_harness(&req.actor_id);
            }
            self.publish_new_journal_events(&req.actor_id);
        }
        Ok(out.reply)
    }

    pub async fn handle_client_send_channel(
        self: &Arc<Self>,
        client_id: &str,
        req: ClientSendChannelRequest,
    ) -> Result<SendChannelReply, KernelError> {
        let admit_params = AdmitMessageParams {
            actor_id: req.actor_id.clone(),
            idempotency_key: req.idempotency_key,
            priority: req.priority,
            sender: SenderIdentity {
                kind: SenderKind::Client,
                id: client_id.to_string(),
            },
            correlation_id: req.correlation_id,
            causation_ref: None,
            payload: req.payload,
            now_ms: Self::now_ms(),
        };
        let out = self.run_db(move |s| s.admit_message(admit_params)).await??;
        self.publish_new_journal_events(&req.actor_id);
        self.post_admit_notify(&req.actor_id, out.should_wake, out.is_steer)
            .await;

        Ok(SendChannelReply {
            seq: out.seq,
            stage: out.stage,
            actor_woken: out.should_wake,
        })
    }

    async fn post_admit_notify(
        self: &Arc<Self>,
        actor_id: &str,
        should_wake: bool,
        is_steer: bool,
    ) {
        if let Some(h) = self.active.get(actor_id) {
            if is_steer {
                let _ = h.push_tx.send(WireFrame::Push {
                    event: PushEvent::Signal {
                        signal: OutOfBandSignal::SteerReady,
                        cancel_gen: None,
                        reason: None,
                    },
                });
            }
            h.receive_notify.notify_waiters();
        }
        // On Windows the owner scheduler is the sole spawn authority.
        // Do not detach a post-admission wake that could outlive its join barrier.
        #[cfg(windows)]
        let _ = should_wake;
        #[cfg(not(windows))]
        if should_wake {
            let host = Arc::clone(self);
            let id = actor_id.to_string();
            tokio::spawn(async move {
                host.try_wake_actor(&id).await;
            });
        }
    }

    #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
    pub async fn notify_private_app_message(self: &Arc<Self>, actor_id: &str, should_wake: bool) {
        self.publish_new_journal_events(actor_id);
        self.post_admit_notify(actor_id, should_wake, false).await;
    }

    /// Called only by the private Linux broker after the same database
    /// transaction fenced this Actor's exact lease and committed revocation.
    #[cfg(all(target_os = "linux", feature = "linux-app-admission"))]
    pub fn request_private_app_stop(&self, actor_id: &str, epoch: LeaseEpoch) {
        if let Some(target) = self.actor_processes.get(actor_id)
            && target.value().0 == epoch
        {
            target.value().1.cancel();
        }
        if let Some((_, handle)) = self.active.remove_if(actor_id, |_, h| h.epoch == epoch) {
            handle.shutdown.cancel();
            handle.cancel_all_in_flight();
            handle.trap_waiters.clear();
        }
        self.publish_new_journal_events(actor_id);
    }

    fn notify_killed_actor(&self, actor_id: &str) {
        self.cancel_background_processes(actor_id, None);
        self.stop_actor_harness(actor_id);
    }

    fn stop_actor_harness(&self, actor_id: &str) {
        if let Some(process) = self.actor_processes.get(actor_id) {
            process.value().1.cancel();
        }
        if let Some((_, h)) = self.active.remove(actor_id) {
            let _ = h.push_tx.send(WireFrame::Push {
                event: PushEvent::Signal {
                    signal: OutOfBandSignal::Kill,
                    cancel_gen: None,
                    reason: Some("killed".into()),
                },
            });
            h.shutdown.cancel();
            h.cancel_all_in_flight();
            h.trap_waiters.clear();
            if !h.in_flight_calls.is_empty() {
                self.terminating.insert(actor_id.to_string(), h);
            }
        }
    }

    pub async fn handle_client_signal(
        self: &Arc<Self>,
        req: ClientSignalActorRequest,
    ) -> Result<JsonValue, KernelError> {
        let out = self.storage.signal_actor(SignalActorParams {
            actor_id: req.actor_id.clone(),
            signal: req.signal,
            reason: req.reason.clone(),
            now_ms: Self::now_ms(),
        })?;
        self.deliver_control_signal(&req.actor_id, req.signal, req.reason.as_ref(), &out)
            .await;
        Ok(json!({
            "delivered": true,
            "status": out.status,
            "cancel_gen": out.cancel_gen
        }))
    }

    async fn deliver_control_signal(
        self: &Arc<Self>,
        actor_id: &str,
        signal: ClientControlSignal,
        reason: Option<&String>,
        out: &SignalActorOutcome,
    ) {
        self.publish_new_journal_events(actor_id);

        match signal {
            ClientControlSignal::Cancel => {
                self.cancel_background_processes(actor_id, None);
                if let Some(h) = self.active.get(actor_id) {
                    let _ = h.push_tx.send(WireFrame::Push {
                        event: PushEvent::Signal {
                            signal: OutOfBandSignal::Cancel,
                            cancel_gen: Some(out.cancel_gen),
                            reason: reason.cloned(),
                        },
                    });
                    h.cancel_all_in_flight();
                }
                for cid in &out.propagated_actor_ids {
                    self.cancel_background_processes(cid, None);
                    if let Some(h) = self.active.get(cid) {
                        let _ = h.push_tx.send(WireFrame::Push {
                            event: PushEvent::Signal {
                                signal: OutOfBandSignal::Cancel,
                                cancel_gen: None,
                                reason: Some("parent_cancel".into()),
                            },
                        });
                        h.cancel_all_in_flight();
                    }
                }
                if out.should_wake {
                    self.try_wake_actor(actor_id).await;
                }
            }
            ClientControlSignal::Pause => {
                if let Some(h) = self.active.get(actor_id) {
                    let _ = h.push_tx.send(WireFrame::Push {
                        event: PushEvent::Signal {
                            signal: OutOfBandSignal::Pause,
                            cancel_gen: None,
                            reason: reason.cloned(),
                        },
                    });
                    h.receive_notify.notify_waiters();
                }
            }
            ClientControlSignal::Resume => {
                if out.should_wake {
                    self.try_wake_actor(actor_id).await;
                }
            }
            ClientControlSignal::Kill => {
                self.notify_killed_actor(actor_id);
                for cid in &out.propagated_actor_ids {
                    self.notify_killed_actor(cid);
                    self.publish_new_journal_events(cid);
                }
            }
        }
    }

    pub async fn handle_client_add_grant(
        &self,
        actor_id: &str,
        grant: GrantSpec,
    ) -> Result<JsonValue, KernelError> {
        let _grant_update = self.grant_updates.write().await;
        if let Some(actor) = self.storage.get_actor(actor_id)?
            && matches!(actor.harness_spec, HarnessSpec::Template { ref name }
                if name.starts_with(crate::state::PINNED_TEMPLATE_PREFIX))
        {
            return Err(KernelError::new(KernelErrorCode::Unauthorized,
                "reserved bundle Actor cannot receive grants"));
        }
        let rec = self.storage.add_grant(actor_id, grant, Self::now_ms())?;
        // Synchronously update in-memory fast-path handle (spec Invariant 5).
        if let Some(h) = self.active.get(actor_id) {
            h.grants.write().await.push(rec.clone());
            h.policy_cache.clear();
        }
        self.publish_new_journal_events(actor_id);
        Ok(json!({ "grant_id": rec.grant_id }))
    }

    pub async fn handle_client_revoke_grant(
        self: &Arc<Self>,
        actor_id: &str,
        grant_id: &str,
    ) -> Result<JsonValue, KernelError> {
        let _grant_update = self.grant_updates.write().await;
        let now = Self::now_ms();
        let revoked = self
            .storage
            .revoke_grant(actor_id, &grant_id.to_string(), now)?;
        for (affected_actor_id, grant_ids) in &revoked.grants {
            let handle = self
                .active
                .get(affected_actor_id)
                .map(|entry| Arc::clone(entry.value()));
            if let Some(handle) = handle {
                let mut grants = handle.grants.write().await;
                for grant in grants.iter_mut().filter(|grant| grant_ids.contains(&grant.grant_id)) {
                    grant.revoked_at_ms = Some(now);
                }
                handle.policy_cache.clear();
            }
            for id in grant_ids {
                self.cancel_background_processes(affected_actor_id, Some(id));
            }
            self.publish_new_journal_events(affected_actor_id);
        }
        drop(_grant_update);
        for out in &revoked.denied_traps {
            self.notify_resolved_trap(out, TrapDecision::Deny).await;
        }
        Ok(json!({ "revoked": !revoked.grants.is_empty() }))
    }

    pub async fn handle_client_set_grant_policies(
        &self,
        actor_id: &str,
        policies: BTreeMap<GrantId, GrantPolicy>,
    ) -> Result<JsonValue, KernelError> {
        let _grant_update = self.grant_updates.write().await;
        let handle = self
            .active
            .get(actor_id)
            .map(|entry| Arc::clone(entry.value()));
        let mut active_grants = match &handle {
            Some(handle) => Some(handle.grants.write().await),
            None => None,
        };
        let grants = self
            .storage
            .set_grant_policies(actor_id, policies.clone(), Self::now_ms())?;
        for (grant_id, policy) in policies {
            if policy != GrantPolicy::Allow {
                self.cancel_background_processes(actor_id, Some(&grant_id));
            }
        }
        if let Some(active_grants) = &mut active_grants {
            **active_grants = grants;
        }
        if let Some(handle) = &handle {
            handle.policy_cache.clear();
        }
        self.publish_new_journal_events(actor_id);
        Ok(json!({ "updated": true }))
    }

    pub async fn handle_client_resolve_trap(
        self: &Arc<Self>,
        client_id: &str,
        req: ResolveTrapRequest,
    ) -> Result<ResolveTrapReply, KernelError> {
        let grant_update = self.grant_updates.write().await;
        let out = self.storage.resolve_trap(ResolveTrapParams {
            trap_id: req.trap_id.clone(),
            decision: req.decision,
            payload: req.payload,
            resolved_by: format!("client:{client_id}"),
            now_ms: Self::now_ms(),
        })?;
        drop(grant_update);
        self.notify_resolved_trap(&out, req.decision).await;
        Ok(ResolveTrapReply {
            trap_status: out.trap.status,
        })
    }

    async fn notify_resolved_trap(
        self: &Arc<Self>,
        out: &kernel_core::ResolveTrapOutcome,
        decision: TrapDecision,
    ) {
        self.publish_new_journal_events(&out.trap.actor_id);
        if out.trap.kind == kernel_core::AUTO_WORKSPACE_APPLY_TRAP_KIND {
            return;
        }
        if let Some(h) = self.active.get(&out.trap.actor_id) {
            if let Some((_, tx)) = h.trap_waiters.remove(&out.trap.trap_id) {
                let _ = tx.send(decision);
            }
            h.receive_notify.notify_waiters();
        }
        if out.should_wake {
            self.try_wake_actor(&out.trap.actor_id).await;
        }
    }

    pub async fn handle_client_register_provider(
        &self,
        req: RegisterProviderRequest,
        owner_conn_id: Option<String>,
        reverse_invoke: Option<ReverseInvokeFn>,
    ) -> Result<JsonValue, KernelError> {
        let connection_scoped = req.disconnect_with_owner.unwrap_or(false)
            || matches!(&req.endpoint, duya_protocol::ProviderEndpoint::CurrentConnection);
        self.drivers
            .providers
            .register(
                req.prefix.clone(),
                req.endpoint,
                req.descriptors,
                owner_conn_id.filter(|_| connection_scoped),
                reverse_invoke,
            )
            .await?;
        Ok(json!({ "registered": true, "prefix": req.prefix }))
    }

    pub async fn handle_client_set_secret(&self, req: SetSecretRequest) -> JsonValue {
        self.drivers
            .secrets
            .set(req.name.clone(), req.value, req.allowed_targets);
        json!({ "ok": true, "name": req.name })
    }

    pub async fn handle_health(&self) -> KernelHealthReply {
        let sandbox_mode = self.drivers.process.sandbox_mode();
        KernelHealthReply {
            version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            capabilities: KERNEL_CAPABILITIES
                .iter()
                .map(|cap| (*cap).to_string())
                .collect(),
            durability_mode: self.config.durability_mode.clone(),
            active_actors: self.active.len() as u64,
            mounted_providers: self.drivers.providers.count().await as u64,
            uptime_ms: self.start_time.elapsed().as_millis() as u64,
            sandbox_mode: Some(sandbox_mode.as_str().to_string()),
            sandbox_backend: Some(
                kernel_drivers::sandbox::active_backend_name(sandbox_mode).to_string(),
            ),
        }
    }

    pub fn read_journal_backfill(
        &self,
        actor_id: &str,
        from_seq: JournalSeq,
        include_children: bool,
    ) -> Result<Vec<JournalEvent>, KernelError> {
        self.storage
            .read_journal(actor_id, from_seq, include_children)
    }
}

fn validate_execution_binding(
    binding: &duya_protocol::EnvironmentBinding,
) -> Result<(), KernelError> {
    validate_binding(binding)?;
    if let duya_protocol::EnvironmentSpec::ManagedContainer { runtime, image, .. } = &binding.environment {
        #[cfg(target_os = "linux")]
        {
            kernel_env_local::managed_container::validate_runtime_image(runtime, image)?;
            return kernel_env_local::managed_container::validate_workspace(&binding.workspace.roots[0].path).map(|_| ());
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (runtime, image);
            return Err(KernelError::new(KernelErrorCode::SandboxUnavailable, "Managed containers currently require Linux"));
        }
    }
    crate::remote_environment::validate(&binding.environment)
}

// Host Exec runs with the OS user's authority. A permissive capability grant
// authorizes requesting the effect, but not silently performing it.
fn requires_host_effect_approval(
    profile: duya_protocol::SecurityProfile,
    resource: &str,
    driver_side_effect: bool,
) -> bool {
    profile == duya_protocol::SecurityProfile::Host
        && driver_side_effect
        && resource != "/models"
        && !resource.starts_with("/models/")
}

#[cfg(test)]
mod host_profile_tests {
    use super::requires_host_effect_approval;
    use duya_protocol::SecurityProfile;

    #[test]
    fn host_effects_require_approval_even_with_an_allow_grant() {
        for resource in ["/process", "/fs", "/net", "/mcp/example"] {
            assert!(requires_host_effect_approval(SecurityProfile::Host, resource, true));
            assert!(!requires_host_effect_approval(SecurityProfile::Workspace, resource, true));
        }
        assert!(!requires_host_effect_approval(SecurityProfile::Host, "/fs", false));
        assert!(!requires_host_effect_approval(SecurityProfile::Host, "/models/default", true));
    }
}

#[cfg(all(test, unix))]
mod pinned_actor_wake_tests {
    use super::*;
    use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};

    #[tokio::test]
    async fn persisted_actor_without_exact_registration_is_not_leased_after_host_restart() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("kernel.db");
        let make_host = || {
            KernelHost::new(
                KernelHostConfig::new(dir.path().join("kernel.sock"), "full"),
                Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db)).unwrap()),
                Arc::new(DriverDispatcher::default()),
            )
        };
        let command = |name: &str| HarnessSpec::Command {
            program: dir.path().join(name).to_string_lossy().into_owned(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
        };
        let host = make_host();
        let template = host
            .templates
            .register_pinned(&"a".repeat(64), command("v1-not-launched"), BTreeMap::new())
            .await
            .unwrap();
        let original = host
            .storage
            .create_actor(CreateActorParams {
                actor_id: "act_pinned".into(),
                parent_actor_id: None,
                root_correlation_id: "corr_pinned".into(),
                harness_spec: HarnessSpec::Template {
                    name: template.clone(),
                },
                mounts: vec![],
                environment: None,
                grants: vec![],
                budget: Default::default(),
                supervision: Default::default(),
                metadata: json!({}),
                max_consecutive_failures: 3,
                now_ms: KernelHost::now_ms(),
            })
            .unwrap();
        drop(host);

        let host = make_host();
        let replacement = host
            .templates
            .register_pinned(&"b".repeat(64), command("v2-not-launched"), BTreeMap::new())
            .await
            .unwrap();
        assert_ne!(replacement, template);
        assert!(
            !host
                .templates
                .register_with_slots(
                    template.clone(),
                    command("replacement-not-launched"),
                    BTreeMap::new(),
                )
                .await
        );
        host.try_wake_actor(&original.actor_id).await;
        let retained = host.storage.get_actor(&original.actor_id).unwrap().unwrap();
        assert_eq!(
            retained.harness_spec,
            HarnessSpec::Template { name: template }
        );
        assert_eq!(retained.status, ActorStatus::Created);
        assert_eq!(retained.lease_epoch, original.lease_epoch);
        assert_eq!(retained.last_journal_seq, original.last_journal_seq);
        assert!(!host.active.contains_key(&original.actor_id));
        assert!(!host.actor_processes.contains_key(&original.actor_id));
    }
}

#[cfg(all(test, target_os = "linux"))]
#[path = "verified_fixture_wake_test.rs"]
mod verified_fixture_wake_test;

#[cfg(all(test, target_os = "linux"))]
#[path = "private_admission_broker_test.rs"]
mod private_admission_broker_test;


#[cfg(test)]
mod policy_cache_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, AtomicU64};

    use dashmap::DashMap;
    use tokio::sync::{Notify, RwLock, mpsc};
    use tokio_util::sync::CancellationToken;

    use duya_protocol::{
        ActorId, ActorRecord, ActorStatus, CapabilityGrant, ClientListActorEntriesReply,
        ClientListActorEntriesRequest, EffectIntentRecord, EnvironmentBinding, EnvironmentSpec,
        GrantConstraints, GrantId, GrantPolicy, GrantSpec, JournalEvent, JournalSeq, JsonValue,
        KernelError, LeaseEpoch, MountMode, PolicyOverrides, SecurityProfile, TimestampMs,
        TrapRecord, WorkspaceRoot, WorkspaceSpec,
    };
    use kernel_core::{
        AcceptHelloOutcome, AcceptHelloParams, AdmitMessageOutcome, AdmitMessageParams,
        AutoWorkspaceApplyApproval, BeginEffectOutcome, BeginEffectParams, CancelAlarmParams,
        CancelTrapsParams, ClaimLeaseOutcome, ClaimLeaseParams, CommitOutcome, CommitParams,
        CreateActorParams, ForkActorParams, GrantRevocationOutcome, HandleCrashOutcome,
        HandleCrashParams, KernelStorage, LeaseFence, ParkOutcome, ParkParams, ProcessJobState,
        ReconcileEffectParams, ResolveTrapOutcome, ResolveTrapParams, RewindActorOutcome,
        RewindActorParams, ScheduleAlarmParams, SettleEffectParams, SignalActorOutcome,
        SignalActorParams, SpawnChildParams,
    };
    use kernel_drivers::DriverDispatcher;

    use super::{ActiveActorHandle, KernelHost, KernelHostConfig};

    struct StubGrantStorage;

    impl KernelStorage for StubGrantStorage {
        fn add_grant(
            &self,
            actor_id: &str,
            grant: GrantSpec,
            now_ms: TimestampMs,
        ) -> Result<CapabilityGrant, KernelError> {
            Ok(CapabilityGrant {
                grant_id: "g_added".into(),
                actor_id: actor_id.to_string(),
                resource_pattern: grant.resource_pattern,
                actions: grant.actions,
                policy: grant.policy,
                constraints: grant.constraints,
                created_at_ms: now_ms,
                expires_at_ms: grant.expires_at_ms,
                revoked_at_ms: None,
            })
        }

        fn revoke_grant(
            &self,
            actor_id: &str,
            grant_id: &GrantId,
            _now_ms: TimestampMs,
        ) -> Result<GrantRevocationOutcome, KernelError> {
            let mut grants = BTreeMap::new();
            grants.insert(actor_id.to_string(), vec![grant_id.clone()]);
            grants.insert("child".to_string(), vec!["g_child".into()]);
            Ok(GrantRevocationOutcome {
                grants,
                denied_traps: Vec::new(),
            })
        }

        fn set_grant_policies(
            &self,
            actor_id: &str,
            policies: BTreeMap<GrantId, GrantPolicy>,
            now_ms: TimestampMs,
        ) -> Result<Vec<CapabilityGrant>, KernelError> {
            Ok(policies
                .into_iter()
                .map(|(grant_id, policy)| CapabilityGrant {
                    grant_id,
                    actor_id: actor_id.to_string(),
                    resource_pattern: "/fs".into(),
                    actions: vec!["read".into()],
                    policy,
                    constraints: GrantConstraints::default(),
                    created_at_ms: now_ms,
                    expires_at_ms: None,
                    revoked_at_ms: None,
                })
                .collect())
        }

        fn read_journal(
            &self,
            _actor_id: &str,
            _from_seq: JournalSeq,
            _include_children: bool,
        ) -> Result<Vec<JournalEvent>, KernelError> {
            Ok(Vec::new())
        }

        fn create_actor(&self, _params: CreateActorParams) -> Result<ActorRecord, KernelError> { unimplemented!() }
        fn spawn_child(&self, _params: SpawnChildParams) -> Result<duya_protocol::SyscallSpawnReply, KernelError> { unimplemented!() }
        fn child_spawn_reply(&self, _fence: &LeaseFence, _key: &str, _hash: &str) -> Result<Option<duya_protocol::SyscallSpawnReply>, KernelError> { unimplemented!() }
        fn fork_actor(&self, _params: ForkActorParams) -> Result<ActorRecord, KernelError> { unimplemented!() }
        fn rewind_actor(&self, _params: RewindActorParams) -> Result<RewindActorOutcome, KernelError> { unimplemented!() }
        fn get_actor(&self, _actor_id: &str) -> Result<Option<ActorRecord>, KernelError> { Ok(None) }
        fn claim_lease(&self, _params: ClaimLeaseParams) -> Result<ClaimLeaseOutcome, KernelError> { unimplemented!() }
        fn accept_hello(&self, _params: AcceptHelloParams) -> Result<AcceptHelloOutcome, KernelError> { unimplemented!() }
        fn heartbeat(&self, _fence: &LeaseFence, _ttl_ms: i64) -> Result<TimestampMs, KernelError> { unimplemented!() }
        fn handle_crash(&self, _params: HandleCrashParams) -> Result<HandleCrashOutcome, KernelError> { unimplemented!() }
        fn bootstrap(&self, _fence: &LeaseFence) -> Result<kernel_core::BootstrapSnapshot, KernelError> { unimplemented!() }
        fn actor_grants(&self, _fence: &LeaseFence) -> Result<Vec<CapabilityGrant>, KernelError> { unimplemented!() }
        fn send_actor_message(&self, _fence: &LeaseFence, _request: duya_protocol::SyscallSendRequest) -> Result<AdmitMessageOutcome, KernelError> { unimplemented!() }
        fn admit_message(&self, _params: AdmitMessageParams) -> Result<AdmitMessageOutcome, KernelError> { unimplemented!() }
        fn start_process_job(&self, _job_id: String, _detached: bool, _launch: SettleEffectParams) -> Result<(), KernelError> { unimplemented!() }
        fn process_job(&self, _actor_id: &str, _job_id: &str) -> Result<Option<ProcessJobState>, KernelError> { unimplemented!() }
        fn detach_process_job(&self, _actor_id: &str, _job_id: &str) -> Result<Option<ProcessJobState>, KernelError> { unimplemented!() }
        fn finish_process_job(&self, _job_id: &str, _outcome: JsonValue, _now_ms: TimestampMs) -> Result<Option<(ActorId, AdmitMessageOutcome)>, KernelError> { unimplemented!() }
        fn recover_process_jobs(&self, _now_ms: TimestampMs) -> Result<(), KernelError> { unimplemented!() }
        fn deliver_next_message(&self, _fence: &LeaseFence) -> Result<Option<duya_protocol::ChannelMessage>, KernelError> { unimplemented!() }
        fn poll_steer(&self, _fence: &LeaseFence, _limit: u32) -> Result<Vec<duya_protocol::ChannelMessage>, KernelError> { unimplemented!() }
        fn charge_read_bytes(&self, _fence: &LeaseFence, _bytes: u64) -> Result<bool, KernelError> { unimplemented!() }
        fn begin_effect(&self, _params: BeginEffectParams) -> Result<BeginEffectOutcome, KernelError> { unimplemented!() }
        fn settle_effect(&self, _params: SettleEffectParams) -> Result<EffectIntentRecord, KernelError> { unimplemented!() }
        fn reconcile_effect(&self, _params: ReconcileEffectParams) -> Result<EffectIntentRecord, KernelError> { unimplemented!() }
        fn prepare_auto_workspace_apply(&self, _actor_id: ActorId, _approval: AutoWorkspaceApplyApproval) -> Result<duya_protocol::TrapId, KernelError> { unimplemented!() }
        fn consume_auto_workspace_apply(&self, _trap_id: duya_protocol::TrapId, _approval: AutoWorkspaceApplyApproval) -> Result<ActorId, KernelError> { unimplemented!() }
        fn resolve_trap(&self, _params: ResolveTrapParams) -> Result<ResolveTrapOutcome, KernelError> { unimplemented!() }
        fn cancel_traps(&self, _params: CancelTrapsParams) -> Result<Vec<duya_protocol::TrapId>, KernelError> { unimplemented!() }
        fn schedule_alarm(&self, _params: ScheduleAlarmParams) -> Result<duya_protocol::AlarmRecord, KernelError> { unimplemented!() }
        fn cancel_alarm(&self, _params: CancelAlarmParams) -> Result<bool, KernelError> { unimplemented!() }
        fn list_alarms(&self, _fence: &LeaseFence) -> Result<Vec<duya_protocol::AlarmRecord>, KernelError> { unimplemented!() }
        fn has_due_alarms(&self, _now_ms: TimestampMs) -> Result<bool, KernelError> { unimplemented!() }
        fn fire_due_alarms(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn actor_spawn_depth(&self, _actor_id: &str) -> Result<u32, KernelError> { unimplemented!() }
        fn commit(&self, _params: CommitParams) -> Result<CommitOutcome, KernelError> { unimplemented!() }
        fn exit_actor(&self, _fence: LeaseFence, _request: duya_protocol::ActorExitRequest, _flush_read_bytes: u64) -> Result<CommitOutcome, KernelError> { unimplemented!() }
        fn try_park(&self, _params: ParkParams) -> Result<ParkOutcome, KernelError> { unimplemented!() }
        fn signal_child(&self, _fence: &LeaseFence, _child_id: ActorId, _reason: Option<String>, _force: bool) -> Result<SignalActorOutcome, KernelError> { unimplemented!() }
        fn signal_actor(&self, _params: SignalActorParams) -> Result<SignalActorOutcome, KernelError> { unimplemented!() }
        fn list_grants(&self, _actor_id: &str) -> Result<Vec<CapabilityGrant>, KernelError> { unimplemented!() }
        fn list_actors(&self, _status: Option<ActorStatus>, _parent_actor_id: Option<&str>, _limit: u32, _before: Option<(i64, &str)>) -> Result<Vec<ActorRecord>, KernelError> { unimplemented!() }
        fn list_actor_entries(&self, _req: &ClientListActorEntriesRequest) -> Result<ClientListActorEntriesReply, KernelError> { unimplemented!() }
        fn list_child_entries(&self, _fence: &LeaseFence, _req: &ClientListActorEntriesRequest) -> Result<ClientListActorEntriesReply, KernelError> { unimplemented!() }
        fn list_effects(&self, _actor_id: &str, _status: Option<duya_protocol::EffectStatus>) -> Result<Vec<EffectIntentRecord>, KernelError> { unimplemented!() }
        fn list_traps(&self, _actor_id: Option<&str>, _status: Option<duya_protocol::TrapStatus>) -> Result<Vec<TrapRecord>, KernelError> { unimplemented!() }
        fn has_reapable_actors(&self, _now_ms: TimestampMs) -> Result<bool, KernelError> { unimplemented!() }
        fn reap_actors(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn complete_actor_cleanup(&self, _actor_id: &str) -> Result<(), KernelError> { unimplemented!() }
        fn find_due_wake_actors(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn find_expired_lease_actors(&self, _now_ms: TimestampMs) -> Result<Vec<(ActorId, LeaseEpoch)>, KernelError> { unimplemented!() }
    }

    fn make_handle(actor_id: &str, binding: EnvironmentBinding, grant: CapabilityGrant) -> Arc<ActiveActorHandle> {
        let (push_tx, _push_rx) = mpsc::unbounded_channel();
        Arc::new(ActiveActorHandle {
            actor_id: actor_id.to_string(),
            epoch: 1,
            connection_id: "conn_1".into(),
            lease_expires_at_ms: AtomicI64::new(i64::MAX),
            persisted_lease_expires_at_ms: AtomicI64::new(i64::MAX),
            pending_read_bytes: AtomicU64::new(0),
            has_read_byte_budget: false,
            mounts: RwLock::new(Vec::new()),
            environment: RwLock::new(Some(binding)),
            grants: RwLock::new(vec![grant]),
            policy_cache: DashMap::new(),
            push_tx,
            receive_notify: Arc::new(Notify::new()),
            shutdown: CancellationToken::new(),
            in_flight_calls: DashMap::new(),
            trap_waiters: DashMap::new(),
        })
    }

    #[tokio::test]
    async fn policy_cache_reuses_arc_and_invalidates_on_grant_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let binding = EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: dir.path().to_string_lossy().into_owned(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: Some("/workspace".into()),
            },
            profile: SecurityProfile::Workspace,
            overrides: PolicyOverrides::default(),
        };
        let parent_grant = CapabilityGrant {
            grant_id: "g_parent".into(),
            actor_id: "parent".into(),
            resource_pattern: "/fs".into(),
            actions: vec!["read".into()],
            policy: GrantPolicy::Allow,
            constraints: GrantConstraints::default(),
            created_at_ms: 1,
            expires_at_ms: None,
            revoked_at_ms: None,
        };
        let child_grant = CapabilityGrant {
            grant_id: "g_child".into(),
            actor_id: "child".into(),
            ..parent_grant.clone()
        };

        let host = KernelHost::new(
            KernelHostConfig::new(dir.path().join("kernel.sock"), "full"),
            Arc::new(StubGrantStorage),
            Arc::new(DriverDispatcher::new()),
        );
        let parent = make_handle("parent", binding.clone(), parent_grant.clone());
        let child = make_handle("child", binding.clone(), child_grant.clone());
        host.active.insert("parent".into(), Arc::clone(&parent));
        host.active.insert("child".into(), Arc::clone(&child));

        // Repeated lookups reuse the exact cached Arc<EffectivePolicy>.
        let p1 = host
            .resolve_effective_policy(&parent, &binding, Some(&parent_grant))
            .unwrap();
        let p2 = host
            .resolve_effective_policy(&parent, &binding, Some(&parent_grant))
            .unwrap();
        assert!(Arc::ptr_eq(&p1, &p2));
        let p_none = host
            .resolve_effective_policy(&parent, &binding, None)
            .unwrap();
        assert!(!Arc::ptr_eq(&p1, &p_none));
        assert_eq!(parent.policy_cache.len(), 2);

        // add_grant clears parent policy_cache synchronously.
        host.handle_client_add_grant(
            "parent",
            GrantSpec {
                resource_pattern: "/fs".into(),
                actions: vec!["write".into()],
                policy: GrantPolicy::Allow,
                constraints: GrantConstraints::default(),
                expires_at_ms: None,
            },
        )
        .await
        .unwrap();
        assert!(parent.policy_cache.is_empty());

        let p3 = host
            .resolve_effective_policy(&parent, &binding, Some(&parent_grant))
            .unwrap();
        assert!(!Arc::ptr_eq(&p1, &p3));
        let c1 = host
            .resolve_effective_policy(&child, &binding, Some(&child_grant))
            .unwrap();
        assert_eq!(parent.policy_cache.len(), 1);
        assert_eq!(child.policy_cache.len(), 1);

        // revoke_grant clears policy_cache for every affected active actor (parent and child).
        host.handle_client_revoke_grant("parent", "g_parent")
            .await
            .unwrap();
        assert!(parent.policy_cache.is_empty());
        assert!(child.policy_cache.is_empty());

        let p4 = host
            .resolve_effective_policy(&parent, &binding, Some(&parent_grant))
            .unwrap();
        let c2 = host
            .resolve_effective_policy(&child, &binding, Some(&child_grant))
            .unwrap();
        assert!(!Arc::ptr_eq(&p3, &p4));
        assert!(!Arc::ptr_eq(&c1, &c2));

        // set_grant_policies clears policy_cache immediately.
        let mut policies = BTreeMap::new();
        policies.insert("g_parent".into(), GrantPolicy::Ask);
        host.handle_client_set_grant_policies("parent", policies)
            .await
            .unwrap();
        assert!(parent.policy_cache.is_empty());

        let p5 = host
            .resolve_effective_policy(&parent, &binding, Some(&parent_grant))
            .unwrap();
        assert!(!Arc::ptr_eq(&p4, &p5));
    }

    struct StubHelloStorage;

    impl KernelStorage for StubHelloStorage {
        fn accept_hello(&self, params: AcceptHelloParams) -> Result<AcceptHelloOutcome, KernelError> {
            Ok(AcceptHelloOutcome {
                epoch: 1,
                lease_expires_at_ms: params.now_ms + params.ttl_ms,
                has_read_byte_budget: false,
            })
        }

        fn get_actor(&self, actor_id: &str) -> Result<Option<ActorRecord>, KernelError> {
            Ok(Some(ActorRecord {
                actor_id: actor_id.to_string(),
                parent_actor_id: None,
                fork_source: None,
                root_correlation_id: "corr_1".into(),
                status: ActorStatus::Active,
                harness_spec: duya_protocol::HarnessSpec::Command {
                    program: "true".into(),
                    args: Vec::new(),
                    cwd: None,
                    env: BTreeMap::new(),
                },
                mounts: Vec::new(),
                environment: None,
                supervision: duya_protocol::SupervisionPolicy::default(),
                metadata: JsonValue::Null,
                lease_epoch: 1,
                lease_expires_at_ms: Some(i64::MAX),
                consecutive_failures: 0,
                max_consecutive_failures: 5,
                last_channel_seq: 0,
                last_journal_seq: 0,
                latest_cp_seq: 0,
                timeline_gen: None,
                wake_at_ms: None,
                pause_requested: false,
                kill_requested: false,
                cancel_gen: 0,
                budget: duya_protocol::BudgetSpec::default(),
                usage: duya_protocol::UsageTotals::default(),
                reserved_usage: duya_protocol::UsageTotals::default(),
                created_at_ms: 1,
                updated_at_ms: 1,
            }))
        }

        fn list_grants(&self, _actor_id: &str) -> Result<Vec<CapabilityGrant>, KernelError> {
            Ok(Vec::new())
        }

        fn read_journal(
            &self,
            _actor_id: &str,
            _from_seq: JournalSeq,
            _include_children: bool,
        ) -> Result<Vec<JournalEvent>, KernelError> {
            Ok(Vec::new())
        }

        fn create_actor(&self, _params: CreateActorParams) -> Result<ActorRecord, KernelError> { unimplemented!() }
        fn spawn_child(&self, _params: SpawnChildParams) -> Result<duya_protocol::SyscallSpawnReply, KernelError> { unimplemented!() }
        fn child_spawn_reply(&self, _fence: &LeaseFence, _key: &str, _hash: &str) -> Result<Option<duya_protocol::SyscallSpawnReply>, KernelError> { unimplemented!() }
        fn fork_actor(&self, _params: ForkActorParams) -> Result<ActorRecord, KernelError> { unimplemented!() }
        fn rewind_actor(&self, _params: RewindActorParams) -> Result<RewindActorOutcome, KernelError> { unimplemented!() }
        fn claim_lease(&self, _params: ClaimLeaseParams) -> Result<ClaimLeaseOutcome, KernelError> { unimplemented!() }
        fn heartbeat(&self, _fence: &LeaseFence, _ttl_ms: i64) -> Result<TimestampMs, KernelError> { unimplemented!() }
        fn handle_crash(&self, _params: HandleCrashParams) -> Result<HandleCrashOutcome, KernelError> { unimplemented!() }
        fn bootstrap(&self, _fence: &LeaseFence) -> Result<kernel_core::BootstrapSnapshot, KernelError> { unimplemented!() }
        fn actor_grants(&self, _fence: &LeaseFence) -> Result<Vec<CapabilityGrant>, KernelError> { unimplemented!() }
        fn send_actor_message(&self, _fence: &LeaseFence, _request: duya_protocol::SyscallSendRequest) -> Result<AdmitMessageOutcome, KernelError> { unimplemented!() }
        fn admit_message(&self, _params: AdmitMessageParams) -> Result<AdmitMessageOutcome, KernelError> { unimplemented!() }
        fn start_process_job(&self, _job_id: String, _detached: bool, _launch: SettleEffectParams) -> Result<(), KernelError> { unimplemented!() }
        fn process_job(&self, _actor_id: &str, _job_id: &str) -> Result<Option<ProcessJobState>, KernelError> { unimplemented!() }
        fn detach_process_job(&self, _actor_id: &str, _job_id: &str) -> Result<Option<ProcessJobState>, KernelError> { unimplemented!() }
        fn finish_process_job(&self, _job_id: &str, _outcome: JsonValue, _now_ms: TimestampMs) -> Result<Option<(ActorId, AdmitMessageOutcome)>, KernelError> { unimplemented!() }
        fn recover_process_jobs(&self, _now_ms: TimestampMs) -> Result<(), KernelError> { unimplemented!() }
        fn deliver_next_message(&self, _fence: &LeaseFence) -> Result<Option<duya_protocol::ChannelMessage>, KernelError> { unimplemented!() }
        fn poll_steer(&self, _fence: &LeaseFence, _limit: u32) -> Result<Vec<duya_protocol::ChannelMessage>, KernelError> { unimplemented!() }
        fn charge_read_bytes(&self, _fence: &LeaseFence, _bytes: u64) -> Result<bool, KernelError> { unimplemented!() }
        fn begin_effect(&self, _params: BeginEffectParams) -> Result<BeginEffectOutcome, KernelError> { unimplemented!() }
        fn settle_effect(&self, _params: SettleEffectParams) -> Result<EffectIntentRecord, KernelError> { unimplemented!() }
        fn reconcile_effect(&self, _params: ReconcileEffectParams) -> Result<EffectIntentRecord, KernelError> { unimplemented!() }
        fn prepare_auto_workspace_apply(&self, _actor_id: ActorId, _approval: AutoWorkspaceApplyApproval) -> Result<duya_protocol::TrapId, KernelError> { unimplemented!() }
        fn consume_auto_workspace_apply(&self, _trap_id: duya_protocol::TrapId, _approval: AutoWorkspaceApplyApproval) -> Result<ActorId, KernelError> { unimplemented!() }
        fn resolve_trap(&self, _params: ResolveTrapParams) -> Result<ResolveTrapOutcome, KernelError> { unimplemented!() }
        fn cancel_traps(&self, _params: CancelTrapsParams) -> Result<Vec<duya_protocol::TrapId>, KernelError> { unimplemented!() }
        fn schedule_alarm(&self, _params: ScheduleAlarmParams) -> Result<duya_protocol::AlarmRecord, KernelError> { unimplemented!() }
        fn cancel_alarm(&self, _params: CancelAlarmParams) -> Result<bool, KernelError> { unimplemented!() }
        fn list_alarms(&self, _fence: &LeaseFence) -> Result<Vec<duya_protocol::AlarmRecord>, KernelError> { unimplemented!() }
        fn has_due_alarms(&self, _now_ms: TimestampMs) -> Result<bool, KernelError> { unimplemented!() }
        fn fire_due_alarms(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn actor_spawn_depth(&self, _actor_id: &str) -> Result<u32, KernelError> { unimplemented!() }
        fn commit(&self, _params: CommitParams) -> Result<CommitOutcome, KernelError> { unimplemented!() }
        fn exit_actor(&self, _fence: LeaseFence, _request: duya_protocol::ActorExitRequest, _flush_read_bytes: u64) -> Result<CommitOutcome, KernelError> { unimplemented!() }
        fn try_park(&self, _params: ParkParams) -> Result<ParkOutcome, KernelError> { unimplemented!() }
        fn signal_child(&self, _fence: &LeaseFence, _child_id: ActorId, _reason: Option<String>, _force: bool) -> Result<SignalActorOutcome, KernelError> { unimplemented!() }
        fn signal_actor(&self, _params: SignalActorParams) -> Result<SignalActorOutcome, KernelError> { unimplemented!() }
        fn add_grant(&self, _actor_id: &str, _grant: GrantSpec, _now_ms: TimestampMs) -> Result<CapabilityGrant, KernelError> { unimplemented!() }
        fn revoke_grant(&self, _actor_id: &str, _grant_id: &GrantId, _now_ms: TimestampMs) -> Result<GrantRevocationOutcome, KernelError> { unimplemented!() }
        fn set_grant_policies(&self, _actor_id: &str, _policies: BTreeMap<GrantId, GrantPolicy>, _now_ms: TimestampMs) -> Result<Vec<CapabilityGrant>, KernelError> { unimplemented!() }
        fn list_actors(&self, _status: Option<ActorStatus>, _parent_actor_id: Option<&str>, _limit: u32, _before: Option<(i64, &str)>) -> Result<Vec<ActorRecord>, KernelError> { unimplemented!() }
        fn list_actor_entries(&self, _req: &ClientListActorEntriesRequest) -> Result<ClientListActorEntriesReply, KernelError> { unimplemented!() }
        fn list_child_entries(&self, _fence: &LeaseFence, _req: &ClientListActorEntriesRequest) -> Result<ClientListActorEntriesReply, KernelError> { unimplemented!() }
        fn list_effects(&self, _actor_id: &str, _status: Option<duya_protocol::EffectStatus>) -> Result<Vec<EffectIntentRecord>, KernelError> { unimplemented!() }
        fn list_traps(&self, _actor_id: Option<&str>, _status: Option<duya_protocol::TrapStatus>) -> Result<Vec<TrapRecord>, KernelError> { unimplemented!() }
        fn has_reapable_actors(&self, _now_ms: TimestampMs) -> Result<bool, KernelError> { unimplemented!() }
        fn reap_actors(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn complete_actor_cleanup(&self, _actor_id: &str) -> Result<(), KernelError> { unimplemented!() }
        fn find_due_wake_actors(&self, _now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> { unimplemented!() }
        fn find_expired_lease_actors(&self, _now_ms: TimestampMs) -> Result<Vec<(ActorId, LeaseEpoch)>, KernelError> { unimplemented!() }
    }

    #[tokio::test]
    async fn handle_hello_negotiates_version_and_features() {
        let dir = tempfile::tempdir().unwrap();
        let host = KernelHost::new(
            KernelHostConfig::new(dir.path().join("kernel.sock"), "full"),
            Arc::new(StubHelloStorage),
            Arc::new(DriverDispatcher::new()),
        );
        let (tx, _rx) = mpsc::unbounded_channel();

        // Empty supported_features yields empty negotiated_features.
        let reply = host
            .handle_hello(
                duya_protocol::HelloRequest {
                    actor_id: "act_1".into(),
                    lease_token: "tok".into(),
                    protocol_version: "1".into(),
                    supported_features: Vec::new(),
                },
                "conn_1".into(),
                tx.clone(),
            )
            .await
            .unwrap();
        assert_eq!(reply.protocol_version.as_deref(), Some("1"));
        assert!(reply.negotiated_features.is_empty());

        // Minor version "1.1" is accepted and features are intersected + deduplicated in order.
        let reply = host
            .handle_hello(
                duya_protocol::HelloRequest {
                    actor_id: "act_1".into(),
                    lease_token: "tok".into(),
                    protocol_version: "1.1".into(),
                    supported_features: vec![
                        "warm-pool-v1".into(),
                        "unknown-feature-v9".into(),
                        "process-jobs-v1".into(),
                        "warm-pool-v1".into(),
                        "capability-negotiation-v1".into(),
                    ],
                },
                "conn_2".into(),
                tx.clone(),
            )
            .await
            .unwrap();
        assert_eq!(reply.protocol_version.as_deref(), Some("1"));
        assert_eq!(
            reply.negotiated_features,
            vec!["warm-pool-v1", "process-jobs-v1", "capability-negotiation-v1"]
        );

        // Incompatible major version "2" is rejected.
        let err = host
            .handle_hello(
                duya_protocol::HelloRequest {
                    actor_id: "act_1".into(),
                    lease_token: "tok".into(),
                    protocol_version: "2".into(),
                    supported_features: Vec::new(),
                },
                "conn_3".into(),
                tx,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, duya_protocol::KernelErrorCode::InvalidArgument);
    }

    #[tokio::test]
    async fn handle_health_reports_sandbox_status_and_capabilities() {
        let dir = tempfile::tempdir().unwrap();
        let host = KernelHost::new(
            KernelHostConfig::new(dir.path().join("kernel.sock"), "full"),
            Arc::new(StubHelloStorage),
            Arc::new(DriverDispatcher::with_sandbox_mode(
                kernel_drivers::SandboxMode::Disabled,
            )),
        );
        let health = host.handle_health().await;
        assert_eq!(health.sandbox_mode.as_deref(), Some("disabled"));
        assert_eq!(health.sandbox_backend.as_deref(), Some("none"));
        assert!(health.capabilities.iter().any(|c| c == "capability-negotiation-v1"));
        assert!(health.capabilities.iter().any(|c| c == "sandbox-status-v1"));
    }
}
