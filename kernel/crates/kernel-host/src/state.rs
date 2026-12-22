//! In-memory active actor handles, harness template registry, and watch broadcaster.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64};

use dashmap::DashMap;
use tokio::sync::{Notify, RwLock, broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use duya_protocol::{
    ActorId, CallId, CapabilityGrant, ConnectionId, ContractSlotBindingRecord, EnvironmentBinding,
    GrantId, HarnessSpec, JournalEvent, JsonValue, LeaseEpoch, MountSpec, TrapDecision, TrapId,
    WireFrame,
};
use kernel_environment::EffectivePolicy;

/// Live in-memory handle for an `ACTIVE` (or `STARTING`) actor.
/// `PARKED`, `TERMINATED`, and `FAILED` actors hold ZERO entries here (spec Invariant 13).
pub struct ActiveActorHandle {
    pub actor_id: ActorId,
    pub epoch: LeaseEpoch,
    pub connection_id: ConnectionId,
    pub lease_expires_at_ms: AtomicI64,
    /// Last lease expiry durably persisted in SQLite (used to skip redundant heartbeat fsyncs).
    pub persisted_lease_expires_at_ms: AtomicI64,
    pub pending_read_bytes: AtomicU64,
    pub has_read_byte_budget: bool,
    pub mounts: RwLock<Vec<MountSpec>>,
    pub environment: RwLock<Option<EnvironmentBinding>>,
    pub grants: RwLock<Vec<CapabilityGrant>>,
    /// Per-grant compiled security policy cache, cleared synchronously on grant mutations.
    pub policy_cache: DashMap<Option<GrantId>, Arc<EffectivePolicy>>,
    /// Out-of-band push channel to the harness UDS writer task.
    pub push_tx: mpsc::UnboundedSender<WireFrame>,
    /// Wakes a blocked `receive()` call immediately on new message or signal.
    pub receive_notify: Arc<Notify>,
    pub shutdown: CancellationToken,
    /// Cancellation tokens for all currently in-flight `invoke()` calls.
    pub in_flight_calls: DashMap<CallId, CancellationToken>,
    /// Managed model calls additionally bind their cancellation to the granting lease.
    pub managed_model_calls: DashMap<CallId, (GrantId, CancellationToken)>,
    /// Optional trap waiters for `on_trap = "wait"` invocations.
    pub trap_waiters: DashMap<TrapId, tokio::sync::oneshot::Sender<TrapDecision>>,
}

impl ActiveActorHandle {
    pub fn cancel_all_in_flight(&self) {
        for entry in self.in_flight_calls.iter() {
            entry.value().cancel();
        }
        self.receive_notify.notify_waiters();
    }
}

/// Control-plane registered harness template and its trusted contract slot bindings.
#[derive(Debug, Clone)]
pub struct RegisteredHarnessTemplate {
    pub spec: HarnessSpec,
    pub contract_slots: BTreeMap<String, ContractSlotBindingRecord>,
}

/// Control-plane registered named harness templates (`harnesses.register`).
#[derive(Default)]
pub struct HarnessTemplateRegistry {
    templates: RwLock<HashMap<String, RegisteredHarnessTemplate>>,
}

impl HarnessTemplateRegistry {
    pub async fn register(&self, name: String, spec: HarnessSpec) {
        self.register_with_slots(name, spec, BTreeMap::new()).await;
    }

    pub async fn register_with_slots(
        &self,
        name: String,
        spec: HarnessSpec,
        contract_slots: BTreeMap<String, ContractSlotBindingRecord>,
    ) {
        self.templates.write().await.insert(
            name,
            RegisteredHarnessTemplate {
                spec,
                contract_slots,
            },
        );
    }

    pub async fn unregister(&self, name: &str) -> bool {
        self.templates.write().await.remove(name).is_some()
    }

    pub async fn resolve(&self, name: &str) -> Option<HarnessSpec> {
        self.templates
            .read()
            .await
            .get(name)
            .map(|entry| entry.spec.clone())
    }

    pub async fn resolve_entry(&self, name: &str) -> Option<RegisteredHarnessTemplate> {
        self.templates.read().await.get(name).cloned()
    }
}

#[derive(Debug, Clone)]
pub enum LiveBroadcastItem {
    Journal(JournalEvent),
    Delta {
        actor_id: ActorId,
        call_id: CallId,
        chunk_index: u64,
        data: JsonValue,
    },
    Ephemeral {
        actor_id: ActorId,
        topic: String,
        correlation_id: Option<String>,
        coalesce: bool,
        payload: JsonValue,
    },
}

/// Lineage-aware live event broadcaster for `journal.watch` (spec Transaction E).
pub struct WatchBroadcaster {
    tx: broadcast::Sender<LiveBroadcastItem>,
    /// Tracks parent -> children relationships for live `include_children` filtering.
    children_of: RwLock<HashMap<ActorId, HashSet<ActorId>>>,
}

impl Default for WatchBroadcaster {
    fn default() -> Self {
        Self::new()
    }
}

impl WatchBroadcaster {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(4096);
        Self {
            tx,
            children_of: RwLock::new(HashMap::new()),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LiveBroadcastItem> {
        self.tx.subscribe()
    }

    pub async fn record_lineage(&self, parent: &str, child: &str) {
        self.children_of
            .write()
            .await
            .entry(parent.to_string())
            .or_default()
            .insert(child.to_string());
    }

    pub fn publish_journal(&self, ev: JournalEvent) {
        let _ = self.tx.send(LiveBroadcastItem::Journal(ev));
    }

    pub fn publish_delta(&self, actor_id: ActorId, call_id: CallId, chunk_index: u64, data: JsonValue) {
        let _ = self.tx.send(LiveBroadcastItem::Delta {
            actor_id,
            call_id,
            chunk_index,
            data,
        });
    }

    pub fn publish_ephemeral(
        &self,
        actor_id: ActorId,
        topic: String,
        correlation_id: Option<String>,
        coalesce: bool,
        payload: JsonValue,
    ) {
        let _ = self.tx.send(LiveBroadcastItem::Ephemeral {
            actor_id,
            topic,
            correlation_id,
            coalesce,
            payload,
        });
    }

    pub async fn is_descendant_of(&self, root: &str, candidate: &str) -> bool {
        if root == candidate {
            return true;
        }
        let map = self.children_of.read().await;
        let mut stack = vec![root];
        let mut visited = HashSet::new();
        while let Some(cur) = stack.pop() {
            if !visited.insert(cur) {
                continue;
            }
            if let Some(kids) = map.get(cur) {
                if kids.contains(candidate) {
                    return true;
                }
                for k in kids {
                    stack.push(k.as_str());
                }
            }
        }
        false
    }
}
