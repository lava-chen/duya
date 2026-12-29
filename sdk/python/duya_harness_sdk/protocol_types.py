"""Generated protocol types for `duya-kerneld`.

DO NOT EDIT BY HAND. Regenerate with:
    node scripts/generate-python-types.mjs
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict, Union

PROTOCOL_VERSION: str = "1"
MAX_FRAME_BYTES: int = 4194304
DEFAULT_LEASE_TTL_MS: int = 15000
DEFAULT_HEARTBEAT_INTERVAL_MS: int = 5000

class ActorExitRequest(TypedDict):
    expected_checkpoint_seq: int
    reason: ActorExitReason

class _ActorRecordRequired(TypedDict):
    actor_id: str
    budget: BudgetSpec
    cancel_gen: int
    consecutive_failures: int
    created_at_ms: int
    harness_spec: HarnessSpec
    kill_requested: bool
    last_channel_seq: int
    last_journal_seq: int
    latest_cp_seq: int
    lease_epoch: int
    max_consecutive_failures: int
    metadata: Any
    mounts: List[MountSpec]
    pause_requested: bool
    reserved_usage: UsageTotals
    root_correlation_id: str
    status: ActorStatus
    supervision: SupervisionPolicy
    updated_at_ms: int
    usage: UsageTotals

class ActorRecord(_ActorRecordRequired, total=False):
    environment: Optional[EnvironmentBinding]
    fork_source: Optional[ForkSource]
    lease_expires_at_ms: Optional[int]
    parent_actor_id: Optional[str]
    timeline_gen: Optional[int]
    wake_at_ms: Optional[int]

class _ActorRewindReplyRequired(TypedDict):
    actor_id: str
    cp_seq: int
    journal_seq: int
    rewound_to_cp_seq: int
    status: ActorStatus

class ActorRewindReply(_ActorRewindReplyRequired, total=False):
    base_entry_id: Optional[str]
    head_entry_id: Optional[str]

class _ActorWaitBarrierRequired(TypedDict):
    child_actor_ids: List[str]
    correlation_id: str
    mode: ActorWaitMode

class ActorWaitBarrier(_ActorWaitBarrierRequired, total=False):
    message_correlations: Dict[str, str]

class AlarmRecord(TypedDict):
    actor_id: str
    created_at_ms: int
    key: str
    next_fire_at_ms: int
    payload: Any
    trigger: AlarmTrigger
    updated_at_ms: int

class AlarmTriggerAt(TypedDict):
    kind: Literal["at"]
    timestamp_ms: int

class AlarmTriggerCron(TypedDict):
    expression: str
    kind: Literal["cron"]

class AlarmTriggerDelay(TypedDict):
    delay_ms: int
    kind: Literal["delay"]

class AlarmTriggerInterval(TypedDict):
    interval_ms: int
    kind: Literal["interval"]

class _BootstrapReplyRequired(TypedDict):
    budget: BudgetSpec
    entries: List[StateEntryRecord]
    grants: List[CapabilityGrant]
    mounts: List[VisibleMount]
    pending_traps: List[TrapRecord]
    unacked_count: int
    unresolved_effects: List[EffectIntentRecord]
    usage: UsageTotals

class BootstrapReply(_BootstrapReplyRequired, total=False):
    checkpoint: Optional[CheckpointRecord]
    contract_slots: Optional[Dict[str, ContractSlotBindingRecord]]
    workspace: Optional[VisibleWorkspace]

class BudgetSpec(TypedDict, total=False):
    max_cost_micros_usd: Optional[int]
    max_input_tokens: Optional[int]
    max_invocations: Optional[int]
    max_output_tokens: Optional[int]
    max_read_bytes: Optional[int]
    max_spawn_depth: Optional[int]
    max_steps: Optional[int]
    max_wall_time_ms: Optional[int]

class CancelAlarmRequest(TypedDict):
    key: str

class CancelTrapsReply(TypedDict):
    cancelled_trap_ids: List[str]

class CancelTrapsRequest(TypedDict):
    trap_ids: List[str]

class _CapabilityGrantRequired(TypedDict):
    actions: List[str]
    actor_id: str
    constraints: GrantConstraints
    created_at_ms: int
    grant_id: str
    policy: GrantPolicy
    resource_pattern: str

class CapabilityGrant(_CapabilityGrantRequired, total=False):
    expires_at_ms: Optional[int]
    revoked_at_ms: Optional[int]

class _ChannelMessageRequired(TypedDict):
    actor_id: str
    created_at_ms: int
    idempotency_key: str
    payload: Any
    priority: MessagePriority
    sender: SenderIdentity
    seq: int
    stage: MessageStage

class ChannelMessage(_ChannelMessageRequired, total=False):
    acked_at_ms: Optional[int]
    causation_ref: Optional[str]
    correlation_id: Optional[str]
    delivered_epoch: Optional[int]

class _CheckpointRecordRequired(TypedDict):
    actor_id: str
    control_state: Any
    cp_seq: int
    created_at_ms: int

class CheckpointRecord(_CheckpointRecordRequired, total=False):
    base_entry_id: Optional[str]
    head_entry_id: Optional[str]
    parent_cp_seq: Optional[int]

class ChildActorInfo(TypedDict):
    child_actor_id: str
    cp_seq: int
    status: ActorStatus

class ChildMountSpec(TypedDict):
    """Plan 9-style virtual mount mapping submitted by untrusted `syscall.spawn`."""
    from_parent_path: str
    mode: MountMode
    virtual_path: str

class _ClientForkActorRequestRequired(TypedDict):
    idempotency_key: str
    source_actor_id: str

class ClientForkActorRequest(_ClientForkActorRequestRequired, total=False):
    at_cp_seq: Optional[int]
    budget: Optional[BudgetSpec]
    environment: Optional[EnvironmentBinding]
    grants: Optional[List[GrantSpec]]
    harness_spec: Optional[HarnessSpec]
    metadata: Any
    mounts: Optional[List[MountSpec]]
    supervision: Optional[SupervisionPolicy]

class _ClientListActorEntriesReplyRequired(TypedDict):
    actor_id: str
    actor_last_entry_seq: int
    cp_seq: int
    entries: List[StateEntryRecord]

class ClientListActorEntriesReply(_ClientListActorEntriesReplyRequired, total=False):
    base_entry_id: Optional[str]
    head_entry_id: Optional[str]
    status: Optional[ActorStatus]
    terminal_reason: Any
    usage: Optional[UsageTotals]

class _ClientListActorEntriesRequestRequired(TypedDict):
    actor_id: str

class ClientListActorEntriesRequest(_ClientListActorEntriesRequestRequired, total=False):
    after_seq: Optional[int]
    head_entry_id: Optional[str]
    limit: Optional[int]

class _ClientRewindActorRequestRequired(TypedDict):
    actor_id: str
    idempotency_key: str
    to_cp_seq: int

class ClientRewindActorRequest(_ClientRewindActorRequestRequired, total=False):
    expected_checkpoint_seq: Optional[int]

class _ClientSpawnActorRequestRequired(TypedDict):
    harness_spec: HarnessSpec
    idempotency_key: str

class ClientSpawnActorRequest(_ClientSpawnActorRequestRequired, total=False):
    budget: BudgetSpec
    correlation_id: Optional[str]
    environment: Optional[EnvironmentBinding]
    grants: List[GrantSpec]
    metadata: Any
    mounts: List[MountSpec]
    supervision: SupervisionPolicy

class _CommitRequestRequired(TypedDict):
    expected_checkpoint_seq: int

class CommitRequest(_CommitRequestRequired, total=False):
    acked_seqs: List[int]
    append_entries: List[StateEntryDraft]
    base_entry_id: Optional[str]
    control_state: Any
    events: List[UserJournalEventDraft]
    head_entry_id: Optional[str]
    terminal: bool
    terminal_result: Any

class _ContractSlotBindingRecordRequired(TypedDict):
    capability: str
    kind: str
    provider_plugin_id: str
    resolved_capability: str
    slot: str

class ContractSlotBindingRecord(_ContractSlotBindingRecordRequired, total=False):
    """Trusted contract slot binding owned by a registered harness template."""
    actions: Optional[List[str]]
    authority: Optional[SlotAuthorityCeiling]
    harness_template: Optional[str]
    optional: bool
    resource: Optional[str]

class EffectFailureEvent(TypedDict):
    """The wire request id identifies a single invocation attempt. The ledger key is stable across retries of the same effect."""
    call_id: str
    idempotency_key: str
    retryable: bool

class _EffectIntentRecordRequired(TypedDict):
    action: str
    actor_id: str
    attempt_count: int
    created_at_ms: int
    idempotency_key: str
    intent_epoch: int
    request_hash: str
    reserved: UsageTotals
    resource: str
    retryable: bool
    side_effect: bool
    status: EffectStatus

class EffectIntentRecord(_EffectIntentRecordRequired, total=False):
    error: Optional[KernelError]
    reconciled_at_ms: Optional[int]
    reconciled_by: Optional[str]
    result: Any
    settled_at_ms: Optional[int]
    usage: Optional[UsageTotals]

class _EmitRequestRequired(TypedDict):
    payload: Any
    topic: str

class EmitRequest(_EmitRequestRequired, total=False):
    coalesce: bool
    correlation_id: Optional[str]

class _EnvironmentBindingRequired(TypedDict):
    environment: EnvironmentSpec
    workspace: WorkspaceSpec

class EnvironmentBinding(_EnvironmentBindingRequired, total=False):
    """Persisted actor binding (`actors.environment_json`). Runtime handles are never persisted; the kernel re-opens the environment from this spec."""
    overrides: PolicyOverrides
    profile: SecurityProfile

class EnvironmentSpecContainer(TypedDict):
    """Container instance (`docker`, `podman`, ...) (reserved)."""
    id: str
    kind: Literal["container"]
    runtime: str
    target: str

class _EnvironmentSpecLocalRequired(TypedDict):
    kind: Literal["local"]

class EnvironmentSpecLocal(_EnvironmentSpecLocalRequired, total=False):
    """The machine running `duya-kerneld`."""
    id: str

class EnvironmentSpecManagedContainer(TypedDict):
    """On-demand container confined to a dedicated local project snapshot."""
    id: str
    image: str
    kind: Literal["managed_container"]
    runtime: str

class _EnvironmentSpecSshRequired(TypedDict):
    host: str
    id: str
    kind: Literal["ssh"]

class EnvironmentSpecSsh(_EnvironmentSpecSshRequired, total=False):
    """Remote host reached through a kernel-spawned environment worker (reserved)."""
    port: Optional[int]
    user: Optional[str]

class _ForkSourceRequired(TypedDict):
    actor_id: str
    cp_seq: int

class ForkSource(_ForkSourceRequired, total=False):
    entry_id: Optional[str]

class GrantConstraints(TypedDict, total=False):
    allowed_arg_prefixes: Optional[List[List[str]]]
    allowed_env_vars: Optional[List[str]]
    allowed_harnesses: Optional[List[str]]
    allowed_hosts: Optional[List[str]]
    allowed_methods: Optional[List[str]]
    allowed_programs: Optional[List[str]]
    allowed_secrets: Optional[List[str]]
    denied_arg_prefixes: Optional[List[str]]
    denied_args: Optional[List[str]]
    extra: Any
    max_bytes: Optional[int]
    max_timeout_ms: Optional[int]
    path_prefixes: Optional[List[str]]
    required_env_vars: Optional[Dict[str, str]]

class _GrantSpecRequired(TypedDict):
    actions: List[str]
    policy: GrantPolicy
    resource_pattern: str

class GrantSpec(_GrantSpecRequired, total=False):
    constraints: GrantConstraints
    expires_at_ms: Optional[int]

class _HelloReplyRequired(TypedDict):
    connection_id: str
    epoch: int
    heartbeat_interval_ms: int
    lease_ttl_ms: int
    server_version: str

class HelloReply(_HelloReplyRequired, total=False):
    negotiated_features: List[str]
    protocol_version: Optional[str]

class _HelloRequestRequired(TypedDict):
    actor_id: str
    lease_token: str
    protocol_version: str

class HelloRequest(_HelloRequestRequired, total=False):
    supported_features: List[str]

class _InvokeReplyRequired(TypedDict):
    effect_status: InvokeEffectStatus

class InvokeReply(_InvokeReplyRequired, total=False):
    output: Any
    trap_id: Optional[str]
    usage: Optional[UsageTotals]

class _InvokeRequestRequired(TypedDict):
    action: str
    args: Any
    resource: str

class InvokeRequest(_InvokeRequestRequired, total=False):
    budget_estimate: Optional[UsageTotals]
    idempotency_key: Optional[str]
    on_trap: OnTrapMode
    side_effect: Optional[bool]
    stream: bool
    timeout_ms: Optional[int]

class _JournalEventRequired(TypedDict):
    actor_id: str
    created_at_ms: int
    epoch: int
    event_type: str
    payload: Any
    seq: int

class JournalEvent(_JournalEventRequired, total=False):
    causation_ref: Optional[str]
    correlation_id: Optional[str]

class _KernelErrorRequired(TypedDict):
    code: KernelErrorCode
    message: str
    retryable: bool

class KernelError(_KernelErrorRequired, total=False):
    details: Any

class _KernelHealthReplyRequired(TypedDict):
    active_actors: int
    capabilities: List[str]
    durability_mode: str
    mounted_providers: int
    protocol_version: str
    uptime_ms: int
    version: str

class KernelHealthReply(_KernelHealthReplyRequired, total=False):
    sandbox_backend: Optional[str]
    sandbox_mode: Optional[str]

class ListAlarmsReply(TypedDict):
    alarms: List[AlarmRecord]

class MountSpec(TypedDict):
    """Control-plane mount specification; `host_path` is never exposed to harnesses."""
    host_path: str
    mode: MountMode
    virtual_path: str

class _ParkRequestRequired(TypedDict):
    expected_checkpoint_seq: int

class ParkRequest(_ParkRequestRequired, total=False):
    acked_seqs: List[int]
    append_entries: List[StateEntryDraft]
    base_entry_id: Optional[str]
    control_state: Any
    head_entry_id: Optional[str]
    reason: Optional[str]
    wait_traps: Optional[WaitTrapsBarrier]
    wake_at_ms: Optional[int]

class PolicyOverrides(TypedDict, total=False):
    """Session-level, control-plane adjustments layered over the base profile."""
    caches: Optional[CacheMode]
    deny_read: List[str]
    env: Optional[EnvPolicy]
    env_vars: Dict[str, str]
    network: Optional[NetworkAccess]
    network_hosts: Optional[List[str]]
    read_roots: List[str]
    write_roots: List[str]

class ProtocolSchemaBundle(TypedDict):
    """Root bundle used by schema export tooling to emit `protocol/v1/schema.json` and TypeScript bindings via `ts-rs`."""
    actor: ActorRecord
    actor_exit_req: ActorExitRequest
    actor_rewind_reply: ActorRewindReply
    alarm_record: AlarmRecord
    bootstrap_reply: BootstrapReply
    cancel_alarm_req: CancelAlarmRequest
    cancel_call_id: str
    cancel_traps_reply: CancelTrapsReply
    cancel_traps_req: CancelTrapsRequest
    channel_message: ChannelMessage
    checkpoint: CheckpointRecord
    client_fork_req: ClientForkActorRequest
    client_list_entries_reply: ClientListActorEntriesReply
    client_list_entries_req: ClientListActorEntriesRequest
    client_rewind_req: ClientRewindActorRequest
    client_spawn_req: ClientSpawnActorRequest
    commit_req: CommitRequest
    effect_failure_event: EffectFailureEvent
    effect_intent: EffectIntentRecord
    effect_resolution: EffectResolution
    emit_req: EmitRequest
    environment_binding: EnvironmentBinding
    grant: CapabilityGrant
    grant_id: str
    hello_reply: HelloReply
    hello_req: HelloRequest
    invoke_reply: InvokeReply
    invoke_req: InvokeRequest
    kernel_health_reply: KernelHealthReply
    list_alarms_reply: ListAlarmsReply
    park_req: ParkRequest
    register_provider_req: RegisterProviderRequest
    resolve_trap_req: ResolveTrapRequest
    schedule_alarm_req: ScheduleAlarmRequest
    security_policy: SecurityPolicy
    state_entry: StateEntryRecord
    sub_id: str
    syscall_cancel_actor_reply: SyscallCancelActorReply
    syscall_cancel_actor_req: SyscallCancelActorRequest
    syscall_capabilities_reply: SyscallCapabilitiesReply
    syscall_list_actors_reply: SyscallListActorsReply
    syscall_list_actors_req: SyscallListActorsRequest
    syscall_send_req: SyscallSendRequest
    syscall_spawn_reply: SyscallSpawnReply
    syscall_spawn_req: SyscallSpawnRequest
    syscall_wait_actors_reply: SyscallWaitActorsReply
    syscall_wait_actors_req: SyscallWaitActorsRequest
    trap: TrapRecord
    visible_workspace: VisibleWorkspace
    wire_frame: WireFrame

class _ReadScopeHostRequired(TypedDict):
    mode: Literal["host"]

class ReadScopeHost(_ReadScopeHostRequired, total=False):
    """Whole environment readable except `deny` paths/patterns."""
    deny: List[str]

class _ReadScopeRootsRequired(TypedDict):
    mode: Literal["roots"]
    roots: List[str]

class ReadScopeRoots(_ReadScopeRootsRequired, total=False):
    """Only `roots` (plus the OS runtime needed to execute programs) readable."""
    deny: List[str]

class _RegisterProviderRequestRequired(TypedDict):
    endpoint: ProviderEndpoint
    prefix: str

class RegisterProviderRequest(_RegisterProviderRequestRequired, total=False):
    descriptors: List[ResourceDescriptor]
    disconnect_with_owner: Optional[bool]

class _ResolveTrapRequestRequired(TypedDict):
    decision: TrapDecision
    idempotency_key: str
    trap_id: str

class ResolveTrapRequest(_ResolveTrapRequestRequired, total=False):
    payload: Any

class _ResourceDescriptorRequired(TypedDict):
    action: str
    args_schema: Any
    fast_path: bool
    resource: str
    side_effect: bool

class ResourceDescriptor(_ResourceDescriptorRequired, total=False):
    description: Optional[str]
    result_schema: Any

class _ScheduleAlarmRequestRequired(TypedDict):
    key: str
    trigger: AlarmTrigger

class ScheduleAlarmRequest(_ScheduleAlarmRequestRequired, total=False):
    payload: Any

class SecurityPolicy(TypedDict):
    """Declarative, backend-neutral OS policy compiled by each sandbox backend."""
    caches: CacheMode
    env: EnvPolicy
    network: NetworkAccess
    read: ReadScope
    sandbox: SandboxRequirement
    write_roots: List[str]

class SenderIdentity(TypedDict):
    id: str
    kind: SenderKind

class SlotAuthorityCeiling(TypedDict, total=False):
    """Trusted slot-level authority ceiling registered by the host control plane and enforced by the Kernel during slot-targeted delegation."""
    allowed_actions: Optional[List[str]]
    max_grants: Optional[List[SlotGrantCeiling]]
    max_spawn_depth: Optional[int]
    read_only_workspace: bool

class SlotGrantCeiling(TypedDict):
    """One resource/action ceiling rule declared for a contract slot."""
    actions: List[str]
    resource_pattern: str

class _StateEntryDraftRequired(TypedDict):
    data: Any
    entry_id: str
    kind: str

class StateEntryDraft(_StateEntryDraftRequired, total=False):
    parent_id: Optional[str]

class _StateEntryRecordRequired(TypedDict):
    actor_id: str
    created_at_ms: int
    data: Any
    entry_id: str
    entry_seq: int
    kind: str

class StateEntryRecord(_StateEntryRecordRequired, total=False):
    parent_id: Optional[str]

class SupervisionPolicy(TypedDict):
    on_child_failure: ChildFailurePolicy
    on_parent_cancel: ParentCancelPolicy
    on_parent_terminate: ParentTerminatePolicy

class SyscallCancelActorReply(TypedDict):
    cancel_gen: int
    status: ActorStatus

class _SyscallCancelActorRequestRequired(TypedDict):
    child_actor_id: str

class SyscallCancelActorRequest(_SyscallCancelActorRequestRequired, total=False):
    force: bool
    reason: Optional[str]

class SyscallCapabilitiesReply(TypedDict):
    grants: List[CapabilityGrant]

class SyscallListActorsReply(TypedDict):
    actors: List[ChildActorInfo]

class SyscallListActorsRequest(TypedDict, total=False):
    limit: Optional[int]
    status: Optional[ActorStatus]

class _SyscallSendRequestRequired(TypedDict):
    idempotency_key: str
    payload: Any
    target_actor_id: str

class SyscallSendRequest(_SyscallSendRequestRequired, total=False):
    correlation_id: Optional[str]
    priority: Optional[MessagePriority]

class SyscallSpawnReply(TypedDict):
    child_actor_id: str
    journal_seq: int

class _SyscallSpawnRequestRequired(TypedDict):
    idempotency_key: str

class SyscallSpawnRequest(_SyscallSpawnRequestRequired, total=False):
    budget: Optional[BudgetSpec]
    budget_ratio_bps: Optional[int]
    grants: List[GrantSpec]
    harness_template: str
    initial_message: Any
    metadata: Any
    mounts: List[ChildMountSpec]
    security_profile: Optional[SecurityProfile]
    slot: Optional[str]
    supervision: SupervisionPolicy

class SyscallWaitActorsReplyInterrupted(TypedDict):
    cp_seq: int
    next_messages: List[ChannelMessage]
    status: Literal["interrupted"]

class SyscallWaitActorsReplyParked(TypedDict):
    cp_seq: int
    status: Literal["parked"]
    terminated: bool

class SyscallWaitActorsReplyReady(TypedDict):
    correlation_id: str
    cp_seq: int
    results: List[ChildActorInfo]
    status: Literal["ready"]

class SyscallWaitActorsRequest(TypedDict):
    barrier: ActorWaitBarrier
    park: ParkRequest

class _TrapRecordRequired(TypedDict):
    action: str
    actor_id: str
    created_at_ms: int
    effect_key: str
    epoch: int
    kind: str
    prompt: Any
    request_hash: str
    resource: str
    status: TrapStatus
    trap_id: str

class TrapRecord(_TrapRecordRequired, total=False):
    consumed_at_ms: Optional[int]
    decision: Any
    resolved_at_ms: Optional[int]
    resolved_by: Optional[str]

class UsageTotals(TypedDict):
    cost_micros_usd: int
    input_tokens: int
    invocations: int
    output_tokens: int
    read_bytes: int

class UserJournalEventDraft(TypedDict):
    event_type: str
    payload: Any

class VisibleMount(TypedDict):
    """Harness-visible mount projection returned by `bootstrap()`."""
    mode: MountMode
    virtual_path: str

class _VisibleWorkspaceRequired(TypedDict):
    cwd: str
    environment_id: str
    environment_kind: str
    network: NetworkAccess
    profile: SecurityProfile
    roots: List[WorkspaceRoot]

class VisibleWorkspace(_VisibleWorkspaceRequired, total=False):
    """Harness-visible projection of the binding returned by `bootstrap()`."""
    alias: Optional[str]

class _WaitTrapsBarrierRequired(TypedDict):
    trap_ids: List[str]

class WaitTrapsBarrier(_WaitTrapsBarrierRequired, total=False):
    mode: TrapBarrierMode

class _WireFrameCallRequired(TypedDict):
    frame: Literal["call"]
    id: str
    op: str
    payload: Any

class WireFrameCall(_WireFrameCallRequired, total=False):
    epoch: Optional[int]

class WireFramePushDelta(TypedDict):
    actor_id: str
    call_id: str
    chunk_index: int
    data: Any
    frame: Literal["push"]
    kind: Literal["delta"]

class _WireFramePushEphemeralRequired(TypedDict):
    actor_id: str
    frame: Literal["push"]
    kind: Literal["ephemeral"]
    payload: Any
    topic: str

class WireFramePushEphemeral(_WireFramePushEphemeralRequired, total=False):
    coalesce: bool
    correlation_id: Optional[str]

class WireFramePushJournalEvent(TypedDict):
    event: JournalEvent
    frame: Literal["push"]
    kind: Literal["journal_event"]
    subscription_id: str

class _WireFramePushSignalRequired(TypedDict):
    frame: Literal["push"]
    kind: Literal["signal"]
    signal: OutOfBandSignal

class WireFramePushSignal(_WireFramePushSignalRequired, total=False):
    cancel_gen: Optional[int]
    reason: Optional[str]

class _WireFrameReplyRequired(TypedDict):
    frame: Literal["reply"]
    id: str
    ok: bool

class WireFrameReply(_WireFrameReplyRequired, total=False):
    error: Optional[KernelError]
    result: Any

class _WorkspaceRootRequired(TypedDict):
    path: str

class WorkspaceRoot(_WorkspaceRootRequired, total=False):
    """One working directory inside the environment, addressed by its real path."""
    mode: MountMode

class _WorkspaceSpecRequired(TypedDict):
    roots: List[WorkspaceRoot]

class WorkspaceSpec(_WorkspaceSpecRequired, total=False):
    alias: Optional[str]
    cwd: Optional[str]

ActorExitReason = Literal["completed", "cancelled"]

ActorStatus = Literal["CREATED", "STARTING", "ACTIVE", "PARKED", "STOPPING", "TERMINATED", "FAILED"]

ActorWaitMode = Literal["all", "any"]

AlarmTrigger = Union[AlarmTriggerAt, AlarmTriggerDelay, AlarmTriggerInterval, AlarmTriggerCron]

# How toolchain caches (`~/.cache`, `~/.npm`, `~/.cargo/registry`, ...) are handled.
CacheMode = Literal["shared", "isolated"]

ChildFailurePolicy = Literal["notify_parent", "fail_parent"]

EffectResolution = Literal["confirmed_settled", "confirmed_not_executed", "abandoned"]

EffectStatus = Literal["INTENT", "AWAITING_TRAP", "SETTLED", "FAILED", "CANCELLED", "UNKNOWN", "INTERRUPTED_RETRYABLE"]

# Which variables of the kernel's own environment reach child processes.
EnvPolicy = Literal["inherit", "core", "clean"]

# Where an actor's `/fs` and `/process` resources physically live.
EnvironmentSpec = Union[EnvironmentSpecLocal, EnvironmentSpecSsh, EnvironmentSpecContainer, EnvironmentSpecManagedContainer]

GrantPolicy = Literal["allow", "ask", "deny"]

HarnessSpecCommand = TypedDict("HarnessSpecCommand", {"args": List[str], "cwd": Optional[str], "env": Dict[str, str], "program": str, "type": Literal["command"]}, total=False)

HarnessSpecIsolatedCommand = TypedDict("HarnessSpecIsolatedCommand", {"args": List[str], "program": str, "type": Literal["isolated_command"]}, total=False)

HarnessSpecRemoteWorker = TypedDict("HarnessSpecRemoteWorker", {"pool": str, "type": Literal["remote_worker"]})

HarnessSpecTemplate = TypedDict("HarnessSpecTemplate", {"name": str, "type": Literal["template"]})

HarnessSpec = Union[HarnessSpecCommand, HarnessSpecIsolatedCommand, HarnessSpecTemplate, HarnessSpecRemoteWorker]

InvokeEffectStatus = Literal["fast_read", "settled", "trap_pending"]

KernelErrorCode = Literal["STALE_EPOCH", "LEASE_EXPIRED", "UNAUTHORIZED", "CAPABILITY_DENIED", "QUOTA_EXCEEDED", "CHECKPOINT_CONFLICT", "ENTRY_CONFLICT", "VERSION_CONFLICT", "CROSS_MOUNT_RENAME", "EFFECT_CONFLICT", "EFFECT_UNKNOWN", "TRAP_DENIED", "ACTOR_NOT_FOUND", "ACTOR_TERMINATED", "RESOURCE_NOT_FOUND", "PROVIDER_CONFLICT", "CANCELLED", "DRIVER_TIMEOUT", "DRIVER_ERROR", "SANDBOX_UNAVAILABLE", "INVALID_FRAME", "FRAME_TOO_LARGE", "INVALID_ARGUMENT", "INTERNAL_ERROR"]

MessagePriority = Literal["control", "steer", "normal"]

MessageStage = Literal["persisted", "delivered", "acked", "rejected"]

MountMode = Literal["read_only", "read_write"]

NetworkAccess = Literal["allow", "deny", "proxy"]

OnTrapMode = Literal["wait", "return_pending"]

OutOfBandSignal = Literal["CANCEL", "PAUSE", "STEER_READY", "LEASE_EXPIRING", "KILL", "SHUTDOWN"]

ParentCancelPolicy = Literal["propagate_cancel", "independent"]

ParentTerminatePolicy = Literal["cascade_kill", "detach"]

ProviderEndpointCurrentConnection = TypedDict("ProviderEndpointCurrentConnection", {"type": Literal["current_connection"]})

ProviderEndpointUnixSocket = TypedDict("ProviderEndpointUnixSocket", {"path": str, "type": Literal["unix_socket"]})

ProviderEndpoint = Union[ProviderEndpointUnixSocket, ProviderEndpointCurrentConnection]

ReadScope = Union[ReadScopeHost, ReadScopeRoots]

SandboxRequirement = Literal["required", "disabled"]

# Base security profile; ordered from least to most restrictive.
SecurityProfile = Literal["host", "workspace", "read_only", "strict"]

SenderKind = Literal["client", "actor", "system"]

SyscallWaitActorsReply = Union[SyscallWaitActorsReplyReady, SyscallWaitActorsReplyParked, SyscallWaitActorsReplyInterrupted]

TrapBarrierMode = Literal["all", "any"]

TrapDecision = Literal["approve", "deny"]

TrapStatus = Literal["OPEN", "APPROVED", "DENIED", "EXPIRED", "CANCELLED"]

WireFrame = Union[WireFrameCall, WireFrameReply, Union[WireFramePushSignal, WireFramePushDelta, WireFramePushEphemeral, WireFramePushJournalEvent]]

__all__ = [
    "ActorExitReason",
    "ActorExitRequest",
    "ActorRecord",
    "ActorRewindReply",
    "ActorStatus",
    "ActorWaitBarrier",
    "ActorWaitMode",
    "AlarmRecord",
    "AlarmTrigger",
    "AlarmTriggerAt",
    "AlarmTriggerCron",
    "AlarmTriggerDelay",
    "AlarmTriggerInterval",
    "BootstrapReply",
    "BudgetSpec",
    "CacheMode",
    "CancelAlarmRequest",
    "CancelTrapsReply",
    "CancelTrapsRequest",
    "CapabilityGrant",
    "ChannelMessage",
    "CheckpointRecord",
    "ChildActorInfo",
    "ChildFailurePolicy",
    "ChildMountSpec",
    "ClientForkActorRequest",
    "ClientListActorEntriesReply",
    "ClientListActorEntriesRequest",
    "ClientRewindActorRequest",
    "ClientSpawnActorRequest",
    "CommitRequest",
    "ContractSlotBindingRecord",
    "DEFAULT_HEARTBEAT_INTERVAL_MS",
    "DEFAULT_LEASE_TTL_MS",
    "EffectFailureEvent",
    "EffectIntentRecord",
    "EffectResolution",
    "EffectStatus",
    "EmitRequest",
    "EnvPolicy",
    "EnvironmentBinding",
    "EnvironmentSpec",
    "EnvironmentSpecContainer",
    "EnvironmentSpecLocal",
    "EnvironmentSpecManagedContainer",
    "EnvironmentSpecSsh",
    "ForkSource",
    "GrantConstraints",
    "GrantPolicy",
    "GrantSpec",
    "HarnessSpec",
    "HarnessSpecCommand",
    "HarnessSpecIsolatedCommand",
    "HarnessSpecRemoteWorker",
    "HarnessSpecTemplate",
    "HelloReply",
    "HelloRequest",
    "InvokeEffectStatus",
    "InvokeReply",
    "InvokeRequest",
    "JournalEvent",
    "KernelError",
    "KernelErrorCode",
    "KernelHealthReply",
    "ListAlarmsReply",
    "MAX_FRAME_BYTES",
    "MessagePriority",
    "MessageStage",
    "MountMode",
    "MountSpec",
    "NetworkAccess",
    "OnTrapMode",
    "OutOfBandSignal",
    "PROTOCOL_VERSION",
    "ParentCancelPolicy",
    "ParentTerminatePolicy",
    "ParkRequest",
    "PolicyOverrides",
    "ProtocolSchemaBundle",
    "ProviderEndpoint",
    "ProviderEndpointCurrentConnection",
    "ProviderEndpointUnixSocket",
    "ReadScope",
    "ReadScopeHost",
    "ReadScopeRoots",
    "RegisterProviderRequest",
    "ResolveTrapRequest",
    "ResourceDescriptor",
    "SandboxRequirement",
    "ScheduleAlarmRequest",
    "SecurityPolicy",
    "SecurityProfile",
    "SenderIdentity",
    "SenderKind",
    "SlotAuthorityCeiling",
    "SlotGrantCeiling",
    "StateEntryDraft",
    "StateEntryRecord",
    "SupervisionPolicy",
    "SyscallCancelActorReply",
    "SyscallCancelActorRequest",
    "SyscallCapabilitiesReply",
    "SyscallListActorsReply",
    "SyscallListActorsRequest",
    "SyscallSendRequest",
    "SyscallSpawnReply",
    "SyscallSpawnRequest",
    "SyscallWaitActorsReply",
    "SyscallWaitActorsReplyInterrupted",
    "SyscallWaitActorsReplyParked",
    "SyscallWaitActorsReplyReady",
    "SyscallWaitActorsRequest",
    "TrapBarrierMode",
    "TrapDecision",
    "TrapRecord",
    "TrapStatus",
    "UsageTotals",
    "UserJournalEventDraft",
    "VisibleMount",
    "VisibleWorkspace",
    "WaitTrapsBarrier",
    "WireFrame",
    "WireFrameCall",
    "WireFramePushDelta",
    "WireFramePushEphemeral",
    "WireFramePushJournalEvent",
    "WireFramePushSignal",
    "WireFrameReply",
    "WorkspaceRoot",
    "WorkspaceSpec",
]
