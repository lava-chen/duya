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

/// Reserved for local, server-owned admission. The public registration RPC
/// must not retarget a previously persisted managed template name.
pub(crate) const PINNED_TEMPLATE_PREFIX: &str = "duya.app.pinned.v1:";

impl HarnessTemplateRegistry {
    pub async fn register(&self, name: String, spec: HarnessSpec) {
        self.register_with_slots(name, spec, BTreeMap::new()).await;
    }

    pub async fn register_with_slots(
        &self,
        name: String,
        spec: HarnessSpec,
        contract_slots: BTreeMap<String, ContractSlotBindingRecord>,
    ) -> bool {
        if name.starts_with(PINNED_TEMPLATE_PREFIX) {
            return false;
        }
        self.templates.write().await.insert(
            name,
            RegisteredHarnessTemplate {
                spec,
                contract_slots,
            },
        );
        true
    }

    /// Register a version-specific identity from an independently verified
    /// Host admission. Persist the returned name in the Actor's Template spec,
    /// so a subsequent wake does not fall forward to another registration.
    /// Not exposed through RPC. Linux verified-bundle admission supplies a
    /// binding digest here; the Host additionally checks the exact bundle bytes
    /// and Actor identity at wake.
    #[cfg(any(test, target_os = "linux"))]
    pub(crate) async fn register_pinned(
        &self,
        artifact_sha256: &str,
        spec: HarnessSpec,
        contract_slots: BTreeMap<String, ContractSlotBindingRecord>,
    ) -> Option<String> {
        if artifact_sha256.len() != 64
            || !artifact_sha256
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            || !matches!(
                &spec,
                HarnessSpec::Command { .. } | HarnessSpec::IsolatedCommand { .. }
            )
        {
            return None;
        }
        let identity = serde_json::to_vec(&(artifact_sha256, &spec, &contract_slots)).ok()?;
        let name = format!(
            "{PINNED_TEMPLATE_PREFIX}{}",
            kernel_core::jcs::sha256_hex(&identity)
        );
        self.templates
            .write()
            .await
            .entry(name.clone())
            .or_insert(RegisteredHarnessTemplate {
                spec,
                contract_slots,
            });
        Some(name)
    }

    pub async fn unregister(&self, name: &str) -> bool {
        if name.starts_with(PINNED_TEMPLATE_PREFIX) {
            return false;
        }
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

    pub fn publish_delta(
        &self,
        actor_id: ActorId,
        call_id: CallId,
        chunk_index: u64,
        data: JsonValue,
    ) {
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

#[cfg(test)]
mod pinned_template_tests {
    use super::*;

    fn command(path: &str) -> HarnessSpec {
        HarnessSpec::Command {
            program: "node".into(),
            args: vec![path.into()],
            cwd: None,
            env: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn pinned_wake_does_not_fall_forward_to_a_different_registration() {
        let registry = HarnessTemplateRegistry::default();
        let old = command("/approved/v1/entry.mjs");
        let new = command("/approved/v2/entry.mjs");
        let pinned = registry
            .register_pinned(&"a".repeat(64), old.clone(), BTreeMap::new())
            .await
            .unwrap();
        // The same serializable spec shape is already persisted in ActorRecord.
        let persisted = serde_json::to_vec(&HarnessSpec::Template {
            name: pinned.clone(),
        })
        .unwrap();
        let HarnessSpec::Template { name } = serde_json::from_slice(&persisted).unwrap() else {
            panic!("expected retained template name")
        };
        assert!(
            !registry
                .register_with_slots(name.clone(), new.clone(), BTreeMap::new())
                .await
        );
        let updated = registry
            .register_pinned(&"b".repeat(64), new.clone(), BTreeMap::new())
            .await
            .unwrap();
        assert_ne!(name, updated);
        assert_eq!(registry.resolve(&name).await, Some(old.clone()));
        assert_eq!(registry.resolve(&updated).await, Some(new.clone()));
        assert!(!registry.unregister(&name).await);
        assert_eq!(registry.resolve(&name).await, Some(old.clone()));

        let after_restart = HarnessTemplateRegistry::default();
        after_restart
            .register_pinned(&"b".repeat(64), new, BTreeMap::new())
            .await
            .unwrap();
        assert_eq!(after_restart.resolve(&name).await, None);
        assert_eq!(
            after_restart
                .register_pinned(&"a".repeat(64), old.clone(), BTreeMap::new())
                .await
                .unwrap(),
            name
        );
        assert_eq!(after_restart.resolve(&name).await, Some(old));
    }

    #[tokio::test]
    async fn ordinary_template_registration_is_unchanged() {
        let registry = HarnessTemplateRegistry::default();
        let replacement = command("replacement");
        assert!(
            registry
                .register_with_slots("builtin".into(), command("before"), BTreeMap::new())
                .await
        );
        assert!(
            registry
                .register_with_slots("builtin".into(), replacement.clone(), BTreeMap::new())
                .await
        );
        assert_eq!(registry.resolve("builtin").await, Some(replacement));
    }
}
