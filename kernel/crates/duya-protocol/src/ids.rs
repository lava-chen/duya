//! Core identifier aliases and built-in journal event type names.

pub type ActorId = String;
/// Globally unique (ULID/UUIDv7) entry identifier across multi-hop forks.
pub type EntryId = String;
pub type GrantId = String;
pub type TrapId = String;
pub type CallId = String;
pub type ConnectionId = String;
pub type SubscriptionId = String;
pub type CorrelationId = String;
/// Causal reference formatted as `"<source_actor_id>:<source_journal_seq>"`.
pub type CausationRef = String;

pub type LeaseEpoch = u64;
pub type ChannelSeq = u64;
pub type JournalSeq = u64;
pub type CheckpointSeq = u64;
pub type TimestampMs = i64;
pub type JsonValue = serde_json::Value;

/// Built-in kernel `JournalEvent.event_type` constants.
pub mod event_types {
    pub const BUDGET_EXHAUSTED: &str = "BUDGET_EXHAUSTED";
    pub const ACTOR_CREATED: &str = "ACTOR_CREATED";
    pub const ACTOR_FORKED: &str = "ACTOR_FORKED";
    pub const ACTOR_LEASE_GRANTED: &str = "ACTOR_LEASE_GRANTED";
    pub const ACTOR_ACTIVE: &str = "ACTOR_ACTIVE";
    pub const ACTOR_PARKED: &str = "ACTOR_PARKED";
    pub const ACTOR_CRASH_BACKOFF: &str = "ACTOR_CRASH_BACKOFF";
    pub const ACTOR_CANCELLED: &str = "ACTOR_CANCELLED";
    pub const ACTOR_PAUSED: &str = "ACTOR_PAUSED";
    pub const ACTOR_RESUMED: &str = "ACTOR_RESUMED";
    pub const ACTOR_STOPPING: &str = "ACTOR_STOPPING";
    pub const ACTOR_TERMINATED: &str = "ACTOR_TERMINATED";
    pub const ACTOR_FAILED: &str = "ACTOR_FAILED";
    pub const CHILD_SPAWNED: &str = "CHILD_SPAWNED";
    pub const CHILD_EXITED: &str = "CHILD_EXITED";

    pub const MSG_ADMITTED: &str = "MSG_ADMITTED";
    pub const CHECKPOINT_COMMITTED: &str = "CHECKPOINT_COMMITTED";
    pub const CHECKPOINT_REWOUND: &str = "CHECKPOINT_REWOUND";

    pub const EFFECT_INTENT: &str = "EFFECT_INTENT";
    pub const EFFECT_SETTLED: &str = "EFFECT_SETTLED";
    pub const EFFECT_FAILED: &str = "EFFECT_FAILED";
    pub const EFFECT_CANCELLED: &str = "EFFECT_CANCELLED";
    pub const EFFECT_UNKNOWN: &str = "EFFECT_UNKNOWN";
    pub const EFFECT_RECONCILED: &str = "EFFECT_RECONCILED";

    pub const GRANT_ADDED: &str = "GRANT_ADDED";
    pub const GRANT_REVOKED: &str = "GRANT_REVOKED";
    pub const GRANT_POLICY_CHANGED: &str = "GRANT_POLICY_CHANGED";
    pub const TRAP_RAISED: &str = "TRAP_RAISED";
    pub const TRAP_RESOLVED: &str = "TRAP_RESOLVED";

    pub const PROVIDER_REGISTERED: &str = "PROVIDER_REGISTERED";
    pub const PROVIDER_UNREGISTERED: &str = "PROVIDER_UNREGISTERED";
}
