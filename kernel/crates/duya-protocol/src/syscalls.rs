//! Typed request/response payloads for Harness Syscall ABI and Client Control API.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::actor::{
    ActorRecord, ActorStatus, BudgetSpec, CheckpointRecord, ChildMountSpec,
    ContractSlotBindingRecord, HarnessSpec, MountSpec, StateEntryDraft, StateEntryRecord,
    SupervisionPolicy, UsageTotals, VisibleMount,
};
use crate::channel::{ChannelMessage, MessagePriority, MessageStage};
use crate::effect::{
    CapabilityGrant, EffectIntentRecord, EffectResolution, GrantSpec, TrapDecision, TrapRecord,
    TrapStatus,
};
use crate::environment::{EnvironmentBinding, SecurityPolicy, SecurityProfile, VisibleWorkspace};
use crate::ids::{
    ActorId, CallId, ChannelSeq, CheckpointSeq, ConnectionId, CorrelationId, EntryId, GrantId,
    JournalSeq, JsonValue, LeaseEpoch, SubscriptionId, TimestampMs, TrapId,
};
use crate::journal::UserJournalEventDraft;
use crate::resource::{ProviderEndpoint, ResourceDescriptor};
use crate::wire::{ClientControlSignal, WireFrame};

// --- Harness Syscall ABI ---

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct HelloRequest {
    pub actor_id: ActorId,
    pub lease_token: String,
    pub protocol_version: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_features: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct HelloReply {
    #[ts(type = "number")]
    pub epoch: LeaseEpoch,
    pub connection_id: ConnectionId,
    #[ts(type = "number")]
    pub lease_ttl_ms: i64,
    #[ts(type = "number")]
    pub heartbeat_interval_ms: i64,
    pub server_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub protocol_version: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub negotiated_features: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct HeartbeatReply {
    #[ts(type = "number")]
    pub lease_expires_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct BootstrapReply {
    pub checkpoint: Option<CheckpointRecord>,
    pub entries: Vec<StateEntryRecord>,
    #[ts(type = "number")]
    pub unacked_count: u64,
    pub unresolved_effects: Vec<EffectIntentRecord>,
    pub pending_traps: Vec<TrapRecord>,
    pub mounts: Vec<VisibleMount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<VisibleWorkspace>,
    pub grants: Vec<CapabilityGrant>,
    pub budget: BudgetSpec,
    pub usage: UsageTotals,
    /// Trusted contract slot bindings registered for this actor's harness template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub contract_slots: Option<std::collections::BTreeMap<String, ContractSlotBindingRecord>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum OnTrapMode {
    #[default]
    Wait,
    ReturnPending,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct InvokeRequest {
    pub resource: String,
    pub action: String,
    pub args: JsonValue,
    pub idempotency_key: Option<String>,
    pub side_effect: Option<bool>,
    pub budget_estimate: Option<UsageTotals>,
    #[serde(default)]
    pub stream: bool,
    #[serde(default)]
    pub on_trap: OnTrapMode,
    #[ts(type = "number | null")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum InvokeEffectStatus {
    FastRead,
    Settled,
    TrapPending,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct InvokeReply {
    pub effect_status: InvokeEffectStatus,
    pub output: Option<JsonValue>,
    pub usage: Option<UsageTotals>,
    pub trap_id: Option<TrapId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolveEffectRequest {
    pub idempotency_key: String,
    pub resolution: EffectResolution,
    pub evidence: Option<JsonValue>,
    pub result: Option<JsonValue>,
    pub actual_usage: Option<UsageTotals>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommitRequest {
    #[ts(type = "number")]
    pub expected_checkpoint_seq: CheckpointSeq,
    pub control_state: Option<JsonValue>,
    #[serde(default)]
    pub append_entries: Vec<StateEntryDraft>,
    pub head_entry_id: Option<Option<EntryId>>,
    pub base_entry_id: Option<Option<EntryId>>,
    #[serde(default)]
    #[ts(type = "number[]")]
    pub acked_seqs: Vec<ChannelSeq>,
    #[serde(default)]
    pub events: Vec<UserJournalEventDraft>,
    #[serde(default)]
    pub terminal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal_result: Option<JsonValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommitReply {
    #[ts(type = "number")]
    pub journal_seq: JournalSeq,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActorExitReason {
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActorExitRequest {
    #[ts(type = "number")]
    pub expected_checkpoint_seq: CheckpointSeq,
    pub reason: ActorExitReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TrapBarrierMode {
    #[default]
    All,
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct WaitTrapsBarrier {
    pub trap_ids: Vec<TrapId>,
    #[serde(default)]
    pub mode: TrapBarrierMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ParkRequest {
    #[ts(type = "number")]
    pub expected_checkpoint_seq: CheckpointSeq,
    pub control_state: Option<JsonValue>,
    #[serde(default)]
    pub append_entries: Vec<StateEntryDraft>,
    pub head_entry_id: Option<Option<EntryId>>,
    pub base_entry_id: Option<Option<EntryId>>,
    #[serde(default)]
    #[ts(type = "number[]")]
    pub acked_seqs: Vec<ChannelSeq>,
    #[ts(type = "number | null")]
    pub wake_at_ms: Option<TimestampMs>,
    #[serde(default)]
    pub wait_traps: Option<WaitTrapsBarrier>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct EmitRequest {
    pub topic: String,
    #[serde(default)]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub coalesce: bool,
    pub payload: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CancelTrapsRequest {
    pub trap_ids: Vec<TrapId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CancelTrapsReply {
    pub cancelled_trap_ids: Vec<TrapId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AlarmTrigger {
    At {
        #[ts(type = "number")]
        timestamp_ms: TimestampMs,
    },
    Delay {
        #[ts(type = "number")]
        delay_ms: u64,
    },
    Interval {
        #[ts(type = "number")]
        interval_ms: u64,
    },
    Cron {
        expression: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct AlarmRecord {
    pub actor_id: ActorId,
    pub key: String,
    pub trigger: AlarmTrigger,
    pub payload: JsonValue,
    #[ts(type = "number")]
    pub next_fire_at_ms: TimestampMs,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
    #[ts(type = "number")]
    pub updated_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ScheduleAlarmRequest {
    pub key: String,
    pub trigger: AlarmTrigger,
    #[serde(default)]
    pub payload: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct CancelAlarmRequest {
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ListAlarmsReply {
    pub alarms: Vec<AlarmRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(untagged)]
pub enum ParkReply {
    Parked {
        parked: bool,
        terminated: bool,
        #[ts(type = "number")]
        cp_seq: CheckpointSeq,
    },
    Refused {
        parked: bool,
        #[ts(type = "number")]
        cp_seq: CheckpointSeq,
        next_messages: Vec<ChannelMessage>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallSpawnRequest {
    /// Target harness template name. May be empty when `slot` is provided so the
    /// Kernel resolves the target from the parent's trusted contract binding table.
    #[serde(default)]
    pub harness_template: String,
    /// Optional contract slot name resolved against the parent's trusted binding table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub slot: Option<String>,
    #[serde(default)]
    pub mounts: Vec<ChildMountSpec>,
    #[serde(default)]
    pub grants: Vec<GrantSpec>,
    /// Optional request to narrow the inherited OS isolation profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub security_profile: Option<SecurityProfile>,
    pub budget: Option<BudgetSpec>,
    /// Optional fraction of remaining parent quota in basis points (1..=10000).
    #[serde(default)]
    #[ts(optional)]
    pub budget_ratio_bps: Option<u32>,
    #[serde(default)]
    pub supervision: SupervisionPolicy,
    #[serde(default)]
    pub metadata: JsonValue,
    pub initial_message: Option<JsonValue>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallSendRequest {
    pub target_actor_id: ActorId,
    pub payload: JsonValue,
    pub priority: Option<MessagePriority>,
    pub idempotency_key: String,
    #[serde(default)]
    #[ts(optional)]
    pub correlation_id: Option<CorrelationId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallSpawnReply {
    pub child_actor_id: ActorId,
    #[ts(type = "number")]
    pub journal_seq: JournalSeq,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallListActorsRequest {
    pub status: Option<ActorStatus>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ChildActorInfo {
    pub child_actor_id: ActorId,
    pub status: ActorStatus,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallListActorsReply {
    pub actors: Vec<ChildActorInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallCancelActorRequest {
    pub child_actor_id: ActorId,
    pub reason: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallCancelActorReply {
    pub status: ActorStatus,
    #[ts(type = "number")]
    pub cancel_gen: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallCapabilitiesReply {
    pub grants: Vec<CapabilityGrant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ActorWaitMode {
    All,
    Any,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActorWaitBarrier {
    pub child_actor_ids: Vec<ActorId>,
    pub mode: ActorWaitMode,
    /// Stable caller-supplied identifier for a wait across leases.
    pub correlation_id: CorrelationId,
    /// Optional per-child receipt correlation identifiers.
    #[serde(default)]
    pub message_correlations: std::collections::BTreeMap<ActorId, CorrelationId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SyscallWaitActorsRequest {
    pub barrier: ActorWaitBarrier,
    pub park: ParkRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SyscallWaitActorsReply {
    Ready {
        #[ts(type = "number")]
        cp_seq: CheckpointSeq,
        correlation_id: CorrelationId,
        results: Vec<ChildActorInfo>,
    },
    Parked {
        terminated: bool,
        #[ts(type = "number")]
        cp_seq: CheckpointSeq,
    },
    Interrupted {
        #[ts(type = "number")]
        cp_seq: CheckpointSeq,
        next_messages: Vec<ChannelMessage>,
    },
}

/// The wire request id identifies a single invocation attempt. The ledger key
/// is stable across retries of the same effect.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct EffectFailureEvent {
    pub call_id: CallId,
    pub idempotency_key: String,
    pub retryable: bool,
}

// --- Client Control & Observation API ---

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientSpawnActorRequest {
    pub harness_spec: HarnessSpec,
    #[serde(default)]
    pub mounts: Vec<MountSpec>,
    #[serde(default)]
    #[ts(optional)]
    pub environment: Option<EnvironmentBinding>,
    #[serde(default)]
    pub grants: Vec<GrantSpec>,
    #[serde(default)]
    pub budget: BudgetSpec,
    #[serde(default)]
    pub supervision: SupervisionPolicy,
    #[serde(default)]
    pub metadata: JsonValue,
    pub correlation_id: Option<CorrelationId>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientForkActorRequest {
    pub source_actor_id: ActorId,
    #[ts(type = "number | null")]
    pub at_cp_seq: Option<CheckpointSeq>,
    pub harness_spec: Option<HarnessSpec>,
    pub mounts: Option<Vec<MountSpec>>,
    #[serde(default)]
    #[ts(optional)]
    pub environment: Option<EnvironmentBinding>,
    pub grants: Option<Vec<GrantSpec>>,
    pub budget: Option<BudgetSpec>,
    pub supervision: Option<SupervisionPolicy>,
    pub metadata: Option<JsonValue>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientRewindActorRequest {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub to_cp_seq: CheckpointSeq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub expected_checkpoint_seq: Option<CheckpointSeq>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActorRewindReply {
    pub actor_id: ActorId,
    pub status: ActorStatus,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
    #[ts(type = "number")]
    pub rewound_to_cp_seq: CheckpointSeq,
    pub head_entry_id: Option<EntryId>,
    pub base_entry_id: Option<EntryId>,
    #[ts(type = "number")]
    pub journal_seq: JournalSeq,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientSignalActorRequest {
    pub actor_id: ActorId,
    pub signal: ClientControlSignal,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientSendChannelRequest {
    pub actor_id: ActorId,
    pub payload: JsonValue,
    pub priority: MessagePriority,
    pub correlation_id: Option<CorrelationId>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SendChannelReply {
    #[ts(type = "number")]
    pub seq: ChannelSeq,
    pub stage: MessageStage,
    pub actor_woken: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct WatchJournalRequest {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub from_seq: JournalSeq,
    #[serde(default)]
    pub include_ephemeral: bool,
    #[serde(default)]
    pub include_children: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct WatchJournalReply {
    pub subscription_id: SubscriptionId,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct RegisterProviderRequest {
    pub prefix: String,
    pub endpoint: ProviderEndpoint,
    #[serde(default)]
    pub descriptors: Vec<ResourceDescriptor>,
    /// Release this mount when the registering client disconnects, including Unix endpoints.
    #[serde(default)]
    #[ts(optional)]
    pub disconnect_with_owner: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SetSecretRequest {
    pub name: String,
    pub value: String,
    pub allowed_targets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolveTrapRequest {
    pub trap_id: TrapId,
    pub decision: TrapDecision,
    pub payload: Option<JsonValue>,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolveTrapReply {
    pub trap_status: TrapStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActorSpawnReply {
    pub actor_id: ActorId,
    pub status: ActorStatus,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct KernelHealthReply {
    pub version: String,
    pub protocol_version: String,
    pub capabilities: Vec<String>,
    pub durability_mode: String,
    #[ts(type = "number")]
    pub active_actors: u64,
    #[ts(type = "number")]
    pub mounted_providers: u64,
    #[ts(type = "number")]
    pub uptime_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sandbox_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sandbox_backend: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientListActorEntriesRequest {
    pub actor_id: ActorId,
    #[serde(default)]
    pub head_entry_id: Option<EntryId>,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub after_seq: Option<u64>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ClientListActorEntriesReply {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub cp_seq: CheckpointSeq,
    pub head_entry_id: Option<EntryId>,
    pub base_entry_id: Option<EntryId>,
    #[ts(type = "number")]
    pub actor_last_entry_seq: u64,
    pub entries: Vec<StateEntryRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<ActorStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal_reason: Option<JsonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub usage: Option<UsageTotals>,
}

/// Root bundle used by schema export tooling to emit `protocol/v1/schema.json`
/// and TypeScript bindings via `ts-rs`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ProtocolSchemaBundle {
    pub wire_frame: WireFrame,
    pub actor: ActorRecord,
    pub checkpoint: CheckpointRecord,
    pub state_entry: StateEntryRecord,
    pub channel_message: ChannelMessage,
    pub effect_intent: EffectIntentRecord,
    pub effect_resolution: EffectResolution,
    pub grant: CapabilityGrant,
    pub trap: TrapRecord,
    pub hello_req: HelloRequest,
    pub hello_reply: HelloReply,
    pub kernel_health_reply: KernelHealthReply,
    pub bootstrap_reply: BootstrapReply,
    pub invoke_req: InvokeRequest,
    pub invoke_reply: InvokeReply,
    pub commit_req: CommitRequest,
    pub actor_exit_req: ActorExitRequest,
    pub park_req: ParkRequest,
    pub emit_req: EmitRequest,
    pub cancel_traps_req: CancelTrapsRequest,
    pub cancel_traps_reply: CancelTrapsReply,
    pub alarm_record: AlarmRecord,
    pub schedule_alarm_req: ScheduleAlarmRequest,
    pub cancel_alarm_req: CancelAlarmRequest,
    pub list_alarms_reply: ListAlarmsReply,
    pub syscall_spawn_req: SyscallSpawnRequest,
    pub syscall_spawn_reply: SyscallSpawnReply,
    pub syscall_send_req: SyscallSendRequest,
    pub syscall_list_actors_req: SyscallListActorsRequest,
    pub syscall_list_actors_reply: SyscallListActorsReply,
    pub syscall_cancel_actor_req: SyscallCancelActorRequest,
    pub syscall_cancel_actor_reply: SyscallCancelActorReply,
    pub syscall_capabilities_reply: SyscallCapabilitiesReply,
    pub syscall_wait_actors_req: SyscallWaitActorsRequest,
    pub syscall_wait_actors_reply: SyscallWaitActorsReply,
    pub effect_failure_event: EffectFailureEvent,
    pub client_spawn_req: ClientSpawnActorRequest,
    pub client_fork_req: ClientForkActorRequest,
    pub client_rewind_req: ClientRewindActorRequest,
    pub actor_rewind_reply: ActorRewindReply,
    pub client_list_entries_req: ClientListActorEntriesRequest,
    pub client_list_entries_reply: ClientListActorEntriesReply,
    pub register_provider_req: RegisterProviderRequest,
    pub resolve_trap_req: ResolveTrapRequest,
    pub environment_binding: EnvironmentBinding,
    pub security_policy: SecurityPolicy,
    pub visible_workspace: VisibleWorkspace,
    pub cancel_call_id: CallId,
    pub grant_id: GrantId,
    pub sub_id: SubscriptionId,
}
