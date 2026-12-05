//! Two-phase effect ledger, capability grants, and trap records.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::actor::UsageTotals;
use crate::ids::{ActorId, GrantId, JsonValue, LeaseEpoch, TimestampMs, TrapId};
use crate::wire::KernelError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EffectStatus {
    Intent,
    AwaitingTrap,
    Settled,
    Failed,
    Cancelled,
    Unknown,
    InterruptedRetryable,
}

impl EffectStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Intent => "INTENT",
            Self::AwaitingTrap => "AWAITING_TRAP",
            Self::Settled => "SETTLED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
            Self::Unknown => "UNKNOWN",
            Self::InterruptedRetryable => "INTERRUPTED_RETRYABLE",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "INTENT" => Some(Self::Intent),
            "AWAITING_TRAP" => Some(Self::AwaitingTrap),
            "SETTLED" => Some(Self::Settled),
            "FAILED" => Some(Self::Failed),
            "CANCELLED" => Some(Self::Cancelled),
            "UNKNOWN" => Some(Self::Unknown),
            "INTERRUPTED_RETRYABLE" => Some(Self::InterruptedRetryable),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum EffectResolution {
    ConfirmedSettled,
    ConfirmedNotExecuted,
    Abandoned,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct EffectIntentRecord {
    pub actor_id: ActorId,
    pub idempotency_key: String,
    #[ts(type = "number")]
    pub intent_epoch: LeaseEpoch,
    pub attempt_count: u32,
    pub resource: String,
    pub action: String,
    pub side_effect: bool,
    pub request_hash: String,
    pub status: EffectStatus,
    pub retryable: bool,
    pub reserved: UsageTotals,
    pub result: Option<JsonValue>,
    pub error: Option<KernelError>,
    pub usage: Option<UsageTotals>,
    pub reconciled_by: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
    #[ts(type = "number | null")]
    pub settled_at_ms: Option<TimestampMs>,
    #[ts(type = "number | null")]
    pub reconciled_at_ms: Option<TimestampMs>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum GrantPolicy {
    Allow,
    Ask,
    Deny,
}

impl GrantPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct GrantConstraints {
    pub path_prefixes: Option<Vec<String>>,
    pub allowed_hosts: Option<Vec<String>>,
    pub allowed_methods: Option<Vec<String>>,
    pub allowed_programs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed_arg_prefixes: Option<Vec<Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub denied_args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub denied_arg_prefixes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed_env_vars: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub required_env_vars: Option<std::collections::BTreeMap<String, String>>,
    pub allowed_harnesses: Option<Vec<String>>,
    #[ts(type = "number | null")]
    pub max_timeout_ms: Option<u64>,
    #[ts(type = "number | null")]
    pub max_bytes: Option<u64>,
    pub allowed_secrets: Option<Vec<String>>,
    #[serde(default)]
    pub extra: JsonValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct GrantSpec {
    pub resource_pattern: String,
    pub actions: Vec<String>,
    pub policy: GrantPolicy,
    #[serde(default)]
    pub constraints: GrantConstraints,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<TimestampMs>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CapabilityGrant {
    pub grant_id: GrantId,
    pub actor_id: ActorId,
    pub resource_pattern: String,
    pub actions: Vec<String>,
    pub policy: GrantPolicy,
    pub constraints: GrantConstraints,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<TimestampMs>,
    #[ts(type = "number | null")]
    pub revoked_at_ms: Option<TimestampMs>,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TrapStatus {
    Open,
    Approved,
    Denied,
    Expired,
    Cancelled,
}

impl TrapStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "OPEN",
            Self::Approved => "APPROVED",
            Self::Denied => "DENIED",
            Self::Expired => "EXPIRED",
            Self::Cancelled => "CANCELLED",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "OPEN" => Some(Self::Open),
            "APPROVED" => Some(Self::Approved),
            "DENIED" => Some(Self::Denied),
            "EXPIRED" => Some(Self::Expired),
            "CANCELLED" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TrapDecision {
    Approve,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct TrapRecord {
    pub trap_id: TrapId,
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub epoch: LeaseEpoch,
    pub effect_key: String,
    pub request_hash: String,
    pub kind: String,
    pub resource: String,
    pub action: String,
    pub prompt: JsonValue,
    pub status: TrapStatus,
    pub decision: Option<JsonValue>,
    pub resolved_by: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
    #[ts(type = "number | null")]
    pub resolved_at_ms: Option<TimestampMs>,
    #[ts(type = "number | null")]
    pub consumed_at_ms: Option<TimestampMs>,
}
