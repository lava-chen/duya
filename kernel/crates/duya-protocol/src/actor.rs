//! Actor lifecycle, mounts, supervision, budget, checkpoints, and state entries.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::environment::EnvironmentBinding;
use crate::ids::{
    ActorId, ChannelSeq, CheckpointSeq, CorrelationId, EntryId, JournalSeq, JsonValue, LeaseEpoch,
    TimestampMs,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ActorStatus {
    Created,
    Starting,
    Active,
    Parked,
    Stopping,
    Terminated,
    Failed,
}

impl ActorStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "CREATED",
            Self::Starting => "STARTING",
            Self::Active => "ACTIVE",
            Self::Parked => "PARKED",
            Self::Stopping => "STOPPING",
            Self::Terminated => "TERMINATED",
            Self::Failed => "FAILED",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "CREATED" => Some(Self::Created),
            "STARTING" => Some(Self::Starting),
            "ACTIVE" => Some(Self::Active),
            "PARKED" => Some(Self::Parked),
            "STOPPING" => Some(Self::Stopping),
            "TERMINATED" => Some(Self::Terminated),
            "FAILED" => Some(Self::Failed),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Terminated | Self::Failed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum MountMode {
    ReadOnly,
    ReadWrite,
}

/// Control-plane mount specification; `host_path` is never exposed to harnesses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct MountSpec {
    pub virtual_path: String,
    pub host_path: String,
    pub mode: MountMode,
}

/// Harness-visible mount projection returned by `bootstrap()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VisibleMount {
    pub virtual_path: String,
    pub mode: MountMode,
}

impl From<&MountSpec> for VisibleMount {
    fn from(m: &MountSpec) -> Self {
        Self {
            virtual_path: m.virtual_path.clone(),
            mode: m.mode,
        }
    }
}

/// Plan 9-style virtual mount mapping submitted by untrusted `syscall.spawn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ChildMountSpec {
    pub virtual_path: String,
    pub from_parent_path: String,
    pub mode: MountMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ParentTerminatePolicy {
    CascadeKill,
    Detach,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ParentCancelPolicy {
    PropagateCancel,
    Independent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChildFailurePolicy {
    NotifyParent,
    FailParent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SupervisionPolicy {
    pub on_parent_terminate: ParentTerminatePolicy,
    pub on_parent_cancel: ParentCancelPolicy,
    pub on_child_failure: ChildFailurePolicy,
}

impl Default for SupervisionPolicy {
    fn default() -> Self {
        Self {
            on_parent_terminate: ParentTerminatePolicy::CascadeKill,
            on_parent_cancel: ParentCancelPolicy::PropagateCancel,
            on_child_failure: ChildFailurePolicy::NotifyParent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HarnessSpec {
    /// Control-plane only; untrusted `syscall.spawn` must reference a registered `Template`.
    Command {
        program: String,
        #[serde(default)]
        args: Vec<String>,
        cwd: Option<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
    /// Local packaged harness with an isolated OS runtime and harness-only IPC.
    IsolatedCommand {
        program: String,
        #[serde(default)]
        args: Vec<String>,
    },
    /// Named template registered by control plane via `harnesses.register`.
    Template { name: String },
    /// Reserved for remote worker pools (post-P0).
    RemoteWorker { pool: String },
}

/// One resource/action ceiling rule declared for a contract slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SlotGrantCeiling {
    pub resource_pattern: String,
    pub actions: Vec<String>,
}

/// Trusted slot-level authority ceiling registered by the host control plane
/// and enforced by the Kernel during slot-targeted delegation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SlotAuthorityCeiling {
    /// When present, every non-deny child grant (aside from the exact parent
    /// receipt channel `/actors/<parent_id>` `send`) must be covered by at least
    /// one ceiling rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_grants: Option<Vec<SlotGrantCeiling>>,
    /// When true, delegated children on this slot are restricted to read-only mounts/workspace.
    #[serde(default)]
    pub read_only_workspace: bool,
    /// Optional cap on child `budget.max_spawn_depth`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_spawn_depth: Option<u32>,
    /// Optional action ceiling for non-harness resource/service contract slots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed_actions: Option<Vec<String>>,
}

/// Trusted contract slot binding owned by a registered harness template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ContractSlotBindingRecord {
    pub slot: String,
    pub capability: String,
    pub resolved_capability: String,
    pub kind: String,
    pub provider_plugin_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub harness_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resource: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actions: Option<Vec<String>>,
    #[serde(default)]
    pub optional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub authority: Option<SlotAuthorityCeiling>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BudgetSpec {
    /// Maximum number of durable checkpoint advances.
    #[serde(default)]
    #[ts(optional = nullable, type = "number | null")]
    pub max_steps: Option<u64>,
    /// Elapsed wall time since creation, including parked time.
    #[serde(default)]
    #[ts(optional = nullable, type = "number | null")]
    pub max_wall_time_ms: Option<u64>,
    #[ts(type = "number | null")]
    pub max_input_tokens: Option<u64>,
    #[ts(type = "number | null")]
    pub max_output_tokens: Option<u64>,
    #[ts(type = "number | null")]
    pub max_cost_micros_usd: Option<u64>,
    #[ts(type = "number | null")]
    pub max_invocations: Option<u64>,
    #[ts(type = "number | null")]
    pub max_read_bytes: Option<u64>,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub max_spawn_depth: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct UsageTotals {
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[ts(type = "number")]
    pub cost_micros_usd: u64,
    #[ts(type = "number")]
    pub invocations: u64,
    #[ts(type = "number")]
    pub read_bytes: u64,
}

impl UsageTotals {
    pub fn saturating_add(&self, other: &Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_add(other.input_tokens),
            output_tokens: self.output_tokens.saturating_add(other.output_tokens),
            cost_micros_usd: self.cost_micros_usd.saturating_add(other.cost_micros_usd),
            invocations: self.invocations.saturating_add(other.invocations),
            read_bytes: self.read_bytes.saturating_add(other.read_bytes),
        }
    }

    pub fn saturating_sub(&self, other: &Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_sub(other.input_tokens),
            output_tokens: self.output_tokens.saturating_sub(other.output_tokens),
            cost_micros_usd: self.cost_micros_usd.saturating_sub(other.cost_micros_usd),
            invocations: self.invocations.saturating_sub(other.invocations),
            read_bytes: self.read_bytes.saturating_sub(other.read_bytes),
        }
    }

    pub fn exceeds(&self, budget: &BudgetSpec) -> Option<&'static str> {
        if let Some(max) = budget.max_input_tokens
            && self.input_tokens > max
        {
            return Some("max_input_tokens");
        }
        if let Some(max) = budget.max_output_tokens
            && self.output_tokens > max
        {
            return Some("max_output_tokens");
        }
        if let Some(max) = budget.max_cost_micros_usd
            && self.cost_micros_usd > max
        {
            return Some("max_cost_micros_usd");
        }
        if let Some(max) = budget.max_invocations
            && self.invocations > max
        {
            return Some("max_invocations");
        }
        if let Some(max) = budget.max_read_bytes
            && self.read_bytes > max
        {
            return Some("max_read_bytes");
        }
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ForkSource {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
    pub entry_id: Option<EntryId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActorRecord {
    pub actor_id: ActorId,
    pub parent_actor_id: Option<ActorId>,
    pub fork_source: Option<ForkSource>,
    pub root_correlation_id: CorrelationId,
    pub status: ActorStatus,
    pub harness_spec: HarnessSpec,
    pub mounts: Vec<MountSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub environment: Option<EnvironmentBinding>,
    pub supervision: SupervisionPolicy,
    pub metadata: JsonValue,
    #[ts(type = "number")]
    pub lease_epoch: LeaseEpoch,
    #[ts(type = "number | null")]
    pub lease_expires_at_ms: Option<TimestampMs>,
    pub consecutive_failures: u32,
    pub max_consecutive_failures: u32,
    #[ts(type = "number")]
    pub last_channel_seq: ChannelSeq,
    #[ts(type = "number")]
    pub last_journal_seq: JournalSeq,
    #[ts(type = "number")]
    pub latest_cp_seq: CheckpointSeq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub timeline_gen: Option<u64>,
    #[ts(type = "number | null")]
    pub wake_at_ms: Option<TimestampMs>,
    pub pause_requested: bool,
    pub kill_requested: bool,
    #[ts(type = "number")]
    pub cancel_gen: u64,
    pub budget: BudgetSpec,
    pub usage: UsageTotals,
    pub reserved_usage: UsageTotals,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
    #[ts(type = "number")]
    pub updated_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct StateEntryDraft {
    pub entry_id: EntryId,
    pub parent_id: Option<EntryId>,
    pub kind: String,
    pub data: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct StateEntryRecord {
    pub actor_id: ActorId,
    pub entry_id: EntryId,
    #[ts(type = "number")]
    pub entry_seq: u64,
    pub parent_id: Option<EntryId>,
    pub kind: String,
    pub data: JsonValue,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CheckpointRecord {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
    #[ts(type = "number | null")]
    pub parent_cp_seq: Option<CheckpointSeq>,
    pub head_entry_id: Option<EntryId>,
    pub base_entry_id: Option<EntryId>,
    pub control_state: JsonValue,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
}
