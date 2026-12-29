//! Storage trait and atomic transaction parameter/result contracts (spec §9.3).

use std::collections::BTreeMap;

use duya_protocol::{
    ActorId, ActorRecord, ActorRewindReply, ActorStatus, ActorWaitBarrier, AlarmRecord,
    AlarmTrigger, BudgetSpec, CallId, CapabilityGrant, CausationRef, ChannelMessage, ChannelSeq,
    CheckpointRecord, CheckpointSeq, ChildActorInfo, ClientControlSignal,
    ClientListActorEntriesReply, ClientListActorEntriesRequest, ConnectionId, CorrelationId,
    EffectIntentRecord, EffectResolution, EntryId, EnvironmentBinding, GrantId, GrantPolicy,
    GrantSpec, HarnessSpec, JournalEvent, JournalSeq, JsonValue, KernelError, LeaseEpoch,
    MessagePriority, MessageStage, MountSpec, SenderIdentity, StateEntryDraft, StateEntryRecord,
    SupervisionPolicy, SyscallSendRequest, SyscallSpawnReply, TimestampMs, TrapDecision, TrapId,
    TrapRecord, UsageTotals, UserJournalEventDraft, WaitTrapsBarrier,
};

#[derive(Debug, Clone)]
pub struct ProcessJobState {
    pub detached: bool,
    pub outcome: Option<JsonValue>,
}

#[derive(Debug, Default)]
pub struct GrantRevocationOutcome {
    pub grants: BTreeMap<ActorId, Vec<GrantId>>,
    pub denied_traps: Vec<ResolveTrapOutcome>,
}

/// 4-tuple lease validation input required on every fenced harness mutation.
#[derive(Debug, Clone)]
pub struct LeaseFence {
    pub actor_id: ActorId,
    pub epoch: LeaseEpoch,
    pub connection_id: ConnectionId,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct CreateActorParams {
    pub actor_id: ActorId,
    pub parent_actor_id: Option<ActorId>,
    pub root_correlation_id: CorrelationId,
    pub harness_spec: HarnessSpec,
    pub mounts: Vec<MountSpec>,
    pub environment: Option<EnvironmentBinding>,
    pub grants: Vec<GrantSpec>,
    pub budget: BudgetSpec,
    pub supervision: SupervisionPolicy,
    pub metadata: JsonValue,
    pub max_consecutive_failures: u32,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct SpawnChildParams {
    pub fence: LeaseFence,
    pub actor: CreateActorParams,
    pub idempotency_key: String,
    pub request_hash: String,
    pub initial_message: Option<JsonValue>,
    pub budget_ratio_bps: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct ForkActorParams {
    pub new_actor_id: ActorId,
    pub source_actor_id: ActorId,
    pub at_cp_seq: Option<CheckpointSeq>,
    pub harness_spec: Option<HarnessSpec>,
    pub mounts: Option<Vec<MountSpec>>,
    pub environment: Option<EnvironmentBinding>,
    pub grants: Option<Vec<GrantSpec>>,
    pub budget: Option<BudgetSpec>,
    pub supervision: Option<SupervisionPolicy>,
    pub metadata: Option<JsonValue>,
    pub max_consecutive_failures: u32,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct RewindActorParams {
    pub actor_id: ActorId,
    pub to_cp_seq: CheckpointSeq,
    pub expected_checkpoint_seq: Option<CheckpointSeq>,
    pub idempotency_key: String,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct RewindActorOutcome {
    pub reply: ActorRewindReply,
    pub deduplicated: bool,
    pub evicted_active_lease: bool,
}

#[derive(Debug, Clone)]
pub struct ClaimLeaseParams {
    pub actor_id: ActorId,
    pub lease_token_hash: String,
    pub ttl_ms: i64,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct ClaimLeaseOutcome {
    pub epoch: LeaseEpoch,
    pub lease_expires_at_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct AcceptHelloParams {
    pub actor_id: ActorId,
    pub lease_token_hash: String,
    pub connection_id: ConnectionId,
    pub ttl_ms: i64,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct AcceptHelloOutcome {
    pub epoch: LeaseEpoch,
    pub lease_expires_at_ms: TimestampMs,
    pub has_read_byte_budget: bool,
}

#[derive(Debug, Clone)]
pub struct HandleCrashParams {
    pub actor_id: ActorId,
    pub expected_epoch: LeaseEpoch,
    pub reason: String,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct HandleCrashOutcome {
    pub status: ActorStatus,
    pub consecutive_failures: u32,
    pub wake_at_ms: Option<TimestampMs>,
    pub cascaded_actor_ids: Vec<ActorId>,
}

#[derive(Debug, Clone)]
pub struct AdmitMessageParams {
    pub actor_id: ActorId,
    pub idempotency_key: String,
    pub priority: MessagePriority,
    pub sender: SenderIdentity,
    pub correlation_id: Option<CorrelationId>,
    pub causation_ref: Option<CausationRef>,
    pub payload: JsonValue,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct AdmitMessageOutcome {
    pub seq: ChannelSeq,
    pub stage: MessageStage,
    pub deduplicated: bool,
    pub should_wake: bool,
    pub is_steer: bool,
}

#[derive(Debug, Clone)]
pub struct BeginEffectParams {
    pub fence: LeaseFence,
    pub idempotency_key: String,
    pub resource: String,
    pub action: String,
    pub args: JsonValue,
    pub side_effect: bool,
    pub budget_estimate: UsageTotals,
    pub ask_trap: bool,
    pub trap_kind: Option<String>,
    pub trap_prompt: Option<JsonValue>,
}

#[derive(Debug, Clone)]
pub enum BeginEffectOutcome {
    /// Ready to invoke driver off-DB.
    Execute {
        request_hash: String,
        attempt_count: u32,
        reserved: UsageTotals,
    },
    /// Hit `SETTLED` idempotency cache.
    CachedResult {
        result: JsonValue,
        usage: UsageTotals,
    },
    /// Hit non-retryable `FAILED` idempotency cache.
    CachedError { error: KernelError },
    /// Hit `policy = ask` (new or still-open trap).
    TrapPending { trap_id: TrapId },
}

#[derive(Debug, Clone)]
pub struct SettleEffectParams {
    pub fence: LeaseFence,
    pub call_id: CallId,
    pub idempotency_key: String,
    pub outcome: SettleEffectKind,
    pub actual_usage: UsageTotals,
}

#[derive(Debug, Clone)]
pub enum SettleEffectKind {
    Settled { result: JsonValue },
    Failed { error: KernelError, retryable: bool },
    Cancelled { retryable: bool },
    Unknown { reason: String },
}

#[derive(Debug, Clone)]
pub struct ReconcileEffectParams {
    pub actor_id: ActorId,
    pub fence: Option<LeaseFence>,
    pub idempotency_key: String,
    pub resolution: EffectResolution,
    pub reconciled_by: String,
    pub evidence: Option<JsonValue>,
    pub result: Option<JsonValue>,
    pub actual_usage: Option<UsageTotals>,
    pub now_ms: TimestampMs,
}

/// Control-plane-only approval. Host review applies the exact approved digest;
/// the Kernel records authorization without running repository operations.
pub const AUTO_WORKSPACE_APPLY_TRAP_KIND: &str = "workspace_auto_apply";

#[derive(Debug, Clone)]
pub struct AutoWorkspaceApplyApproval {
    pub workspace_id: String,
    pub digest: String,
    pub connection_id: String,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct ResolveTrapParams {
    pub trap_id: TrapId,
    pub decision: TrapDecision,
    pub payload: Option<JsonValue>,
    pub resolved_by: String,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct ResolveTrapOutcome {
    pub trap: TrapRecord,
    pub control_msg_seq: ChannelSeq,
    pub should_wake: bool,
}

#[derive(Debug, Clone)]
pub struct CommitParams {
    pub fence: LeaseFence,
    pub expected_checkpoint_seq: CheckpointSeq,
    pub control_state: Option<JsonValue>,
    pub append_entries: Vec<StateEntryDraft>,
    pub head_entry_id: Option<Option<EntryId>>,
    pub base_entry_id: Option<Option<EntryId>>,
    pub acked_seqs: Vec<ChannelSeq>,
    pub flush_read_bytes: u64,
    pub events: Vec<UserJournalEventDraft>,
    pub terminal: bool,
    pub terminal_result: Option<JsonValue>,
}

#[derive(Debug, Clone)]
pub struct CommitOutcome {
    pub journal_seq: JournalSeq,
    pub cp_seq: CheckpointSeq,
    pub cascaded_actor_ids: Vec<ActorId>,
}

#[derive(Debug, Clone)]
pub struct CancelTrapsParams {
    pub fence: LeaseFence,
    pub trap_ids: Vec<TrapId>,
}

#[derive(Debug, Clone)]
pub struct ScheduleAlarmParams {
    pub fence: LeaseFence,
    pub key: String,
    pub trigger: AlarmTrigger,
    pub payload: JsonValue,
}

#[derive(Debug, Clone)]
pub struct CancelAlarmParams {
    pub fence: LeaseFence,
    pub key: String,
}

#[derive(Debug, Clone)]
pub struct ParkParams {
    pub fence: LeaseFence,
    pub expected_checkpoint_seq: CheckpointSeq,
    pub control_state: Option<JsonValue>,
    pub append_entries: Vec<StateEntryDraft>,
    pub head_entry_id: Option<Option<EntryId>>,
    pub base_entry_id: Option<Option<EntryId>>,
    pub acked_seqs: Vec<ChannelSeq>,
    pub flush_read_bytes: u64,
    pub wake_at_ms: Option<TimestampMs>,
    pub wait_traps: Option<WaitTrapsBarrier>,
    pub wait_actors: Option<ActorWaitBarrier>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ParkOutcome {
    ActorsReady {
        cp_seq: CheckpointSeq,
        correlation_id: CorrelationId,
        results: Vec<ChildActorInfo>,
    },
    Parked {
        cp_seq: CheckpointSeq,
        terminated: bool,
        cascaded_actor_ids: Vec<ActorId>,
    },
    Refused {
        cp_seq: CheckpointSeq,
        next_messages: Vec<ChannelMessage>,
    },
}

#[derive(Debug, Clone)]
pub struct SignalActorParams {
    pub actor_id: ActorId,
    pub signal: ClientControlSignal,
    pub reason: Option<String>,
    pub now_ms: TimestampMs,
}

#[derive(Debug, Clone)]
pub struct SignalActorOutcome {
    pub status: ActorStatus,
    pub cancel_gen: u64,
    pub propagated_actor_ids: Vec<ActorId>,
    pub should_wake: bool,
}

#[derive(Debug, Clone)]
pub struct BootstrapSnapshot {
    pub actor: ActorRecord,
    pub checkpoint: Option<CheckpointRecord>,
    pub entries: Vec<StateEntryRecord>,
    pub unacked_count: u64,
    pub unresolved_effects: Vec<EffectIntentRecord>,
    pub pending_traps: Vec<TrapRecord>,
    pub grants: Vec<CapabilityGrant>,
}

/// Core storage contract implemented by `kernel-storage-sqlite`.
pub trait KernelStorage: Send + Sync {
    fn create_actor(&self, params: CreateActorParams) -> Result<ActorRecord, KernelError>;
    fn spawn_child(&self, params: SpawnChildParams) -> Result<SyscallSpawnReply, KernelError>;
    fn child_spawn_reply(
        &self,
        fence: &LeaseFence,
        key: &str,
        hash: &str,
    ) -> Result<Option<SyscallSpawnReply>, KernelError>;
    fn fork_actor(&self, params: ForkActorParams) -> Result<ActorRecord, KernelError>;
    fn rewind_actor(&self, params: RewindActorParams) -> Result<RewindActorOutcome, KernelError>;
    fn get_actor(&self, actor_id: &str) -> Result<Option<ActorRecord>, KernelError>;

    fn claim_lease(&self, params: ClaimLeaseParams) -> Result<ClaimLeaseOutcome, KernelError>;
    fn accept_hello(&self, params: AcceptHelloParams) -> Result<AcceptHelloOutcome, KernelError>;
    fn heartbeat(&self, fence: &LeaseFence, ttl_ms: i64) -> Result<TimestampMs, KernelError>;
    fn handle_crash(&self, params: HandleCrashParams) -> Result<HandleCrashOutcome, KernelError>;

    fn bootstrap(&self, fence: &LeaseFence) -> Result<BootstrapSnapshot, KernelError>;

    fn actor_grants(&self, fence: &LeaseFence) -> Result<Vec<CapabilityGrant>, KernelError>;
    fn send_actor_message(
        &self,
        fence: &LeaseFence,
        request: SyscallSendRequest,
    ) -> Result<AdmitMessageOutcome, KernelError>;
    fn admit_message(&self, params: AdmitMessageParams)
    -> Result<AdmitMessageOutcome, KernelError>;
    /// Record the job and its idempotent launch reply in a single transaction.
    fn start_process_job(
        &self,
        job_id: String,
        detached: bool,
        launch: SettleEffectParams,
    ) -> Result<(), KernelError>;
    fn process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<Option<ProcessJobState>, KernelError>;
    fn detach_process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<Option<ProcessJobState>, KernelError>;
    /// Persist one terminal event and remove the active recovery marker atomically.
    fn finish_process_job(
        &self,
        job_id: &str,
        outcome: JsonValue,
        now_ms: TimestampMs,
    ) -> Result<Option<(ActorId, AdmitMessageOutcome)>, KernelError>;
    /// This daemon is the sole owner of the data directory; these jobs belonged to its predecessor.
    fn recover_process_jobs(&self, now_ms: TimestampMs) -> Result<(), KernelError>;

    fn deliver_next_message(
        &self,
        fence: &LeaseFence,
    ) -> Result<Option<ChannelMessage>, KernelError>;
    fn poll_steer(
        &self,
        fence: &LeaseFence,
        limit: u32,
    ) -> Result<Vec<ChannelMessage>, KernelError>;

    fn charge_read_bytes(&self, fence: &LeaseFence, bytes: u64) -> Result<bool, KernelError>;
    fn begin_effect(&self, params: BeginEffectParams) -> Result<BeginEffectOutcome, KernelError>;
    fn settle_effect(&self, params: SettleEffectParams) -> Result<EffectIntentRecord, KernelError>;
    fn reconcile_effect(
        &self,
        params: ReconcileEffectParams,
    ) -> Result<EffectIntentRecord, KernelError>;
    fn prepare_auto_workspace_apply(
        &self,
        actor_id: ActorId,
        approval: AutoWorkspaceApplyApproval,
    ) -> Result<TrapId, KernelError>;

    fn consume_auto_workspace_apply(
        &self,
        trap_id: TrapId,
        approval: AutoWorkspaceApplyApproval,
    ) -> Result<ActorId, KernelError>;

    fn resolve_trap(&self, params: ResolveTrapParams) -> Result<ResolveTrapOutcome, KernelError>;
    fn cancel_traps(&self, params: CancelTrapsParams) -> Result<Vec<TrapId>, KernelError>;

    fn schedule_alarm(&self, params: ScheduleAlarmParams) -> Result<AlarmRecord, KernelError>;
    fn cancel_alarm(&self, params: CancelAlarmParams) -> Result<bool, KernelError>;
    fn list_alarms(&self, fence: &LeaseFence) -> Result<Vec<AlarmRecord>, KernelError>;
    fn has_due_alarms(&self, now_ms: TimestampMs) -> Result<bool, KernelError>;
    fn fire_due_alarms(&self, now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError>;
    fn actor_spawn_depth(&self, actor_id: &str) -> Result<u32, KernelError>;

    fn commit(&self, params: CommitParams) -> Result<CommitOutcome, KernelError>;
    fn exit_actor(
        &self,
        fence: LeaseFence,
        request: duya_protocol::ActorExitRequest,
        flush_read_bytes: u64,
    ) -> Result<CommitOutcome, KernelError>;

    fn try_park(&self, params: ParkParams) -> Result<ParkOutcome, KernelError>;
    fn signal_child(
        &self,
        fence: &LeaseFence,
        child_id: ActorId,
        reason: Option<String>,
        force: bool,
    ) -> Result<SignalActorOutcome, KernelError>;
    fn signal_actor(&self, params: SignalActorParams) -> Result<SignalActorOutcome, KernelError>;

    fn add_grant(
        &self,
        actor_id: &str,
        grant: GrantSpec,
        now_ms: TimestampMs,
    ) -> Result<CapabilityGrant, KernelError>;
    fn revoke_grant(
        &self,
        actor_id: &str,
        grant_id: &GrantId,
        now_ms: TimestampMs,
    ) -> Result<GrantRevocationOutcome, KernelError>;
    fn list_grants(&self, actor_id: &str) -> Result<Vec<CapabilityGrant>, KernelError>;
    fn set_grant_policies(
        &self,
        actor_id: &str,
        policies: BTreeMap<GrantId, GrantPolicy>,
        now_ms: TimestampMs,
    ) -> Result<Vec<CapabilityGrant>, KernelError>;

    /// Drains journal events committed for `actor_id` since the last drain.
    /// Returns `None` if unsupported or if the in-memory buffer overflowed.
    fn drain_committed_journal(&self, actor_id: &str) -> Option<Vec<JournalEvent>> {
        let _ = actor_id;
        None
    }

    fn read_journal(
        &self,
        actor_id: &str,
        from_seq: JournalSeq,
        include_children: bool,
    ) -> Result<Vec<JournalEvent>, KernelError>;

    fn list_actors(
        &self,
        status: Option<ActorStatus>,
        parent_actor_id: Option<&str>,
        limit: u32,
        before: Option<(i64, &str)>,
    ) -> Result<Vec<ActorRecord>, KernelError>;
    fn list_actor_entries(
        &self,
        req: &ClientListActorEntriesRequest,
    ) -> Result<ClientListActorEntriesReply, KernelError>;
    fn list_child_entries(
        &self,
        fence: &LeaseFence,
        req: &ClientListActorEntriesRequest,
    ) -> Result<ClientListActorEntriesReply, KernelError>;
    fn list_effects(
        &self,
        actor_id: &str,
        status: Option<duya_protocol::EffectStatus>,
    ) -> Result<Vec<EffectIntentRecord>, KernelError>;
    fn list_traps(
        &self,
        actor_id: Option<&str>,
        status: Option<duya_protocol::TrapStatus>,
    ) -> Result<Vec<TrapRecord>, KernelError>;
    fn has_reapable_actors(&self, now_ms: TimestampMs) -> Result<bool, KernelError>;
    fn reap_actors(&self, now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError>;
    fn complete_actor_cleanup(&self, actor_id: &str) -> Result<(), KernelError>;
    fn find_due_wake_actors(&self, now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError>;
    fn find_expired_lease_actors(
        &self,
        now_ms: TimestampMs,
    ) -> Result<Vec<(ActorId, LeaseEpoch)>, KernelError>;
}
