# Duya Kernel specification

`duya-kernel` is a local-first, language-neutral microkernel for durable agent
actors. This document is normative.

Canonical wire types live in `crates/duya-protocol` (Rust) and generate
TypeScript and Python SDK types (section 10.3). `duya-kerneld` owns no user
configuration file; it takes CLI flags only (`--data-dir`, `--socket`,
`--durability`, `--log-level`), and upper-layer control planes mount providers,
harness templates, ephemeral secrets, and grants dynamically over the control
API.

> Internally, the kernel is an async ACID state machine; across its process
> boundary, it exposes a multiplexed imperative syscall ABI. Every mutation is
> fenced by a valid active lease, budgets are reserved before driver execution
> and settled after, and idle actors cooperate via atomic `park()` to exit to
> zero RAM.

## 1. Terms and invariants

- **Actor**: unit of scheduling, isolation, durability, capability, and budget.
- **Harness**: user-space process holding one active lease; owns the reasoning
  loop, prompt/context policy, and custom tools.
- **Client**: control-plane or observer process (Desktop, CLI/TUI, Web, Bot
  gateway, Plugin Manager); never runs an actor loop.
- **Channel**: an actor's single durable inbound queue (`control`, `steer`,
  `normal`) ordered by per-actor `ChannelSeq`.
- **Journal**: append-only durable event log ordered by `JournalSeq`.
- **Control Checkpoint (`checkpoints`)**: immutable versioned record holding
  small `control_state` (1–4 KiB) and `head_entry_id`/`base_entry_id` pointers;
  `actors.latest_cp_seq` is `HEAD`.
- **State Entry (`state_entries`)**: immutable opaque tree node with a globally
  unique `entry_id` (ULID/UUIDv7) appended incrementally by `commit()` ($O(1)$ I/O).
- **Resource Gateway**: kernel boundary authorizing, metering, journaling
  (mutations), trapping, and dispatching `invoke()` to built-in OS drivers
  (`/fs`, `/process`, `/net`, `/secrets`) or dynamically mounted user-space
  **Resource Providers** (`/models/*`, `/ext/*`).
- **Mount Table**: per-actor virtual-to-host filesystem mounts shared
  identically by `/fs` and `/process`; `host_path` is never exposed to harnesses.
- **Trap**: durable suspension point (`AwaitingTrap`) raised when `invoke()`
  hits `policy = ask`, bound one-to-one to `request_hash`.

Required invariants:

1. **Single active lease**: at most one `lease_epoch` is active per actor;
   every claim increments `lease_epoch` and mints a one-time `lease_token`.
2. **4-tuple lease fence**: every fenced syscall verifies `lease_epoch`,
   `status == ACTIVE`, `lease_expires_at_ms > now`, and `lease_connection_id ==
   conn.id` (else `STALE_EPOCH`, `LEASE_EXPIRED`, or `UNAUTHORIZED`).
3. **Token burn**: `hello()` atomically sets `ACTIVE`, binds
   `lease_connection_id`, and clears `lease_token_hash = NULL`.
4. **Effect isolation & budget reserve**: drivers never hold DB locks; Phase 1
   reserves `usage + reserved + estimate <= budget` and records `EFFECT_INTENT`
   (or `AwaitingTrap`); Phase 3 releases reservation and charges actual usage.
5. **Fast-path reads**: fast-path pure reads (`/fs` read/stat/readdir,
   `secrets.list_refs`) validate against the in-memory `ActiveActorHandle` and
   skip SQLite writes. Lease/grant/mount mutations synchronously invalidate
   that handle before replying; accumulated `read_bytes` flush into
   `actors.usage_json` on the next `commit()` or `park()`.
6. **Request-scoped idempotency**: `idempotency_key` binds
   `request_hash = SHA256(JCS_RFC8785({ resource, action, args }))`.
7. **Immutable checkpoints & globally unique entries**: `commit()`/`park()`
   require `expected_checkpoint_seq`, append a new `checkpoints` row, and
   validate `append_entries` as an acyclic tree with globally unique `entry_id`
   (`CHECKPOINT_CONFLICT` / `ENTRY_CONFLICT`).
8. **Trap safety & `UNKNOWN` reconciliation**: `AwaitingTrap` is never turned
   into `UNKNOWN` on lease reclaim; approvals are bound to `request_hash` and
   consumed once (`consumed_at_ms`). Uncertain `side_effect = true` calls enter
   `UNKNOWN` holding their budget reserve until resolved via `resolve_effect` /
   `effects.resolve`.
9. **Explicit ack**: channel messages are acknowledged strictly by
   `acked_seqs: Vec<ChannelSeq>`; scalar high-watermark ack is forbidden.
10. **Lost-wakeup freedom**: `park()` atomically commits, honors
    `kill_requested`, and refuses to park if any unacked channel message
    remains (including `trap_resolved` or child exit `control` messages).
11. **`CANCEL` != `KILL`**: `CANCEL` aborts in-flight invokes and wakes
    `receive()` while keeping the actor `ACTIVE`; only `KILL` or terminal
    `commit` terminates the actor.
12. **Derived identity & hidden host paths**: `sender` is kernel-derived;
    harnesses see only `{ virtual_path, mode }` and spawn children only from
    registered harness templates and virtual sub-paths of their own mounts.
13. **Zero idle RAM**: `PARKED`/`TERMINATED`/`FAILED` actors hold zero entries
    in `ActiveActorRegistry`.
14. **Honest sandbox boundary**: Linux `bwrap` and macOS Seatbelt
    (`sandbox-exec`) OS-enforced isolation driven by `MountSpec` are implemented
    with `Enforce` / `BestEffort` / `Disabled` modes reported via `kernel.health`
    (`sandbox_mode`, `sandbox_backend`); Windows OS sandboxing is not yet
    implemented (`Enforce` fails closed) (section 8.8).
15. **Kernel minimalism**: no config file, no built-in LLM vendor adapter, no
    MCP protocol, no Plugin concept, and no agent loops inside `duya-kerneld`.

## 2. Core records

IDs are opaque UTF-8 strings; `EntryId` MUST be globally unique (ULID/UUIDv7).
Sequences and epochs are `u64` (`<= 2^53 - 1`). Timestamps are Unix epoch ms (`i64`).

```rust
pub type ActorId = String;
pub type EntryId = String; // globally unique (ULID/UUIDv7) across multi-hop forks
pub type GrantId = String;
pub type TrapId = String;
pub type CallId = String;
pub type ConnectionId = String;
pub type SubscriptionId = String;
pub type CorrelationId = String;
pub type CausationRef = String; // "<source_actor_id>:<source_journal_seq>"
pub type LeaseEpoch = u64;
pub type ChannelSeq = u64;
pub type JournalSeq = u64;
pub type CheckpointSeq = u64;
pub type TimestampMs = i64;
pub type JsonValue = serde_json::Value;
```

### 2.1 Actor, mounts, supervision, checkpoints, and entries

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ActorStatus { Created, Starting, Active, Parked, Stopping, Terminated, Failed }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MountMode { ReadOnly, ReadWrite }

/// Control-plane mount record (host_path is never sent to harnesses).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountSpec {
    pub virtual_path: String, // e.g. "/workspace"
    pub host_path: String,    // canonical host dir
    pub mode: MountMode,
}

/// Harness-visible mount view returned by `bootstrap()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisibleMount {
    pub virtual_path: String,
    pub mode: MountMode,
}

/// Harness child mount request in `syscall.spawn` (strictly virtual, Plan 9 style).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildMountSpec {
    pub virtual_path: String,     // child's mount point, e.g. "/sub"
    pub from_parent_path: String, // virtual path inside parent, e.g. "/workspace/src"
    pub mode: MountMode,          // cannot widen parent ReadOnly to ReadWrite
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentTerminatePolicy { CascadeKill, Detach }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentCancelPolicy { PropagateCancel, Independent }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildFailurePolicy { NotifyParent, FailParent }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupervisionPolicy {
    pub on_parent_terminate: ParentTerminatePolicy, // default: CascadeKill
    pub on_parent_cancel: ParentCancelPolicy,       // default: PropagateCancel
    pub on_child_failure: ChildFailurePolicy,       // default: NotifyParent
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HarnessSpec {
    /// Control-plane only; untrusted `syscall.spawn` must reference a registered Template.
    Command {
        program: String,
        #[serde(default)] args: Vec<String>,
        cwd: Option<String>,
        #[serde(default)] env: BTreeMap<String, String>,
    },
    /// Named template registered by control plane via `harnesses.register`.
    Template { name: String },
    RemoteWorker { pool: String }, // reserved post-P0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BudgetSpec {
    pub max_input_tokens: Option<u64>,
    pub max_output_tokens: Option<u64>,
    pub max_cost_micros_usd: Option<u64>,
    pub max_invocations: Option<u64>,
    pub max_read_bytes: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_micros_usd: u64,
    pub invocations: u64,
    pub read_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForkSource {
    pub actor_id: ActorId,
    pub cp_seq: CheckpointSeq,
    pub entry_id: Option<EntryId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActorRecord {
    pub actor_id: ActorId,
    pub parent_actor_id: Option<ActorId>,
    pub fork_source: Option<ForkSource>,
    pub root_correlation_id: CorrelationId,
    pub status: ActorStatus,
    pub harness_spec: HarnessSpec,
    pub mounts: Vec<MountSpec>, // projected to Vec<VisibleMount> in harness bootstrap()
    pub supervision: SupervisionPolicy,
    pub metadata: JsonValue,
    pub lease_epoch: LeaseEpoch,
    pub lease_expires_at_ms: Option<TimestampMs>,
    pub consecutive_failures: u32,
    pub max_consecutive_failures: u32,
    pub last_channel_seq: ChannelSeq,
    pub last_journal_seq: JournalSeq,
    pub latest_cp_seq: CheckpointSeq,
    pub wake_at_ms: Option<TimestampMs>,
    pub pause_requested: bool,
    pub kill_requested: bool,
    pub cancel_gen: u64,
    pub budget: BudgetSpec,
    pub usage: UsageTotals,
    pub reserved_usage: UsageTotals,
    pub created_at_ms: TimestampMs,
    pub updated_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateEntryDraft {
    pub entry_id: EntryId, // globally unique ULID/UUIDv7
    pub parent_id: Option<EntryId>,
    pub kind: String,
    pub data: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateEntryRecord {
    pub actor_id: ActorId,
    pub entry_id: EntryId,
    pub entry_seq: u64,
    pub parent_id: Option<EntryId>,
    pub kind: String,
    pub data: JsonValue,
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointRecord {
    pub actor_id: ActorId,
    pub cp_seq: CheckpointSeq,
    pub parent_cp_seq: Option<CheckpointSeq>,
    pub head_entry_id: Option<EntryId>,
    pub base_entry_id: Option<EntryId>,
    pub control_state: JsonValue,
    pub created_at_ms: TimestampMs,
}
```

### 2.2 Channel, journal, effects, grants, traps, and providers

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessagePriority { Control, Steer, Normal }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderKind { Client, Actor, System }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SenderIdentity { pub kind: SenderKind, pub id: String }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageStage { Persisted, Delivered, Acked, Rejected }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelMessage {
    pub actor_id: ActorId,
    pub seq: ChannelSeq,
    pub idempotency_key: String,
    pub priority: MessagePriority,
    pub sender: SenderIdentity,
    pub correlation_id: Option<CorrelationId>,
    pub causation_ref: Option<CausationRef>,
    pub payload: JsonValue,
    pub stage: MessageStage,
    pub delivered_epoch: Option<LeaseEpoch>,
    pub created_at_ms: TimestampMs,
    pub acked_at_ms: Option<TimestampMs>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JournalEvent {
    pub actor_id: ActorId,
    pub seq: JournalSeq,
    pub epoch: LeaseEpoch,
    pub event_type: String, // built-in SCREAMING_SNAKE_CASE; user events require domain prefix
    pub correlation_id: Option<CorrelationId>,
    pub causation_ref: Option<CausationRef>,
    pub payload: JsonValue,
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EffectStatus {
    Intent,
    AwaitingTrap, // parked waiting for human/parent approval; never becomes Unknown on reclaim
    Settled,
    Failed,
    Cancelled,
    Unknown,
    InterruptedRetryable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectResolution { ConfirmedSettled, ConfirmedNotExecuted, Abandoned }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EffectIntentRecord {
    pub actor_id: ActorId,
    pub idempotency_key: String,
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
    pub created_at_ms: TimestampMs,
    pub settled_at_ms: Option<TimestampMs>,
    pub reconciled_at_ms: Option<TimestampMs>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantPolicy { Allow, Ask, Deny }

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GrantConstraints {
    pub path_prefixes: Option<Vec<String>>,
    pub allowed_hosts: Option<Vec<String>>,
    pub allowed_methods: Option<Vec<String>>,
    pub allowed_programs: Option<Vec<String>>,
    /// Required for `/actors:spawn`: allowed registered harness template names.
    pub allowed_harnesses: Option<Vec<String>>,
    pub max_timeout_ms: Option<u64>,
    pub max_bytes: Option<u64>,
    pub allowed_secrets: Option<Vec<String>>,
    #[serde(default)] pub extra: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapabilityGrant {
    pub grant_id: GrantId,
    pub actor_id: ActorId,
    pub resource_pattern: String,
    pub actions: Vec<String>,
    pub policy: GrantPolicy,
    pub constraints: GrantConstraints,
    pub expires_at_ms: Option<TimestampMs>,
    pub revoked_at_ms: Option<TimestampMs>,
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TrapStatus { Open, Approved, Denied, Expired, Cancelled }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrapRecord {
    pub trap_id: TrapId,
    pub actor_id: ActorId,
    pub epoch: LeaseEpoch,
    pub effect_key: String,
    pub request_hash: String, // binds approval strictly to exact { resource, action, args }
    pub kind: String,
    pub resource: String,
    pub action: String,
    pub prompt: JsonValue,
    pub status: TrapStatus,
    pub decision: Option<JsonValue>,
    pub resolved_by: Option<String>,
    pub created_at_ms: TimestampMs,
    pub resolved_at_ms: Option<TimestampMs>,
    pub consumed_at_ms: Option<TimestampMs>, // one-time burn when effect resumes
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderEndpoint {
    /// Persistent out-of-process provider (mandatory for shared/background tools & models).
    UnixSocket { path: String },
    /// Reverse-mounted on caller's control connection; strictly for ephemeral client-bound UI resources.
    CurrentConnection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResourceDescriptor {
    pub resource: String, // e.g. "/fs", "/models/default", "/ext/mcp/github/create_issue"
    pub action: String,
    pub description: Option<String>,
    pub args_schema: JsonValue,
    pub result_schema: Option<JsonValue>,
    pub side_effect: bool,
    pub fast_path: bool,
}
```

Built-in `JournalEvent.event_type` values: `ACTOR_CREATED`, `ACTOR_FORKED`,
`ACTOR_LEASE_GRANTED`, `ACTOR_ACTIVE`, `ACTOR_PARKED`, `ACTOR_CRASH_BACKOFF`,
`ACTOR_CANCELLED`, `ACTOR_PAUSED`, `ACTOR_RESUMED`, `ACTOR_STOPPING`,
`ACTOR_TERMINATED`, `ACTOR_FAILED`, `CHILD_SPAWNED`, `CHILD_EXITED`,
`MSG_ADMITTED`, `CHECKPOINT_COMMITTED`, `EFFECT_INTENT`, `EFFECT_SETTLED`,
`EFFECT_FAILED`, `EFFECT_CANCELLED`, `EFFECT_UNKNOWN`, `EFFECT_RECONCILED`,
`GRANT_ADDED`, `GRANT_REVOKED`, `TRAP_RAISED`, `TRAP_RESOLVED`,
`PROVIDER_REGISTERED`, `PROVIDER_UNREGISTERED`.

## 3. Wire protocol

- **Transports**: UDS (`AF_UNIX` / Windows Named Pipe) for local harnesses,
  providers, and clients; WebSocket over TLS for Web/remote clients. Child
  `stdout`/`stderr` is strictly diagnostic logs—never wire frames.
- **Framing**: UTF-8 NDJSON (`\n`-delimited), **4 MiB** hard cap per frame
  (`FRAME_TOO_LARGE`). Full-duplex multiplexed: concurrent `Call` frames and
  out-of-band `Push` frames share one connection.
- **Canonical request hash**:
  `request_hash = hex_lower(SHA256(JCS_RFC8785({ "resource": resource, "action": action, "args": args })))`.

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "frame", rename_all = "snake_case")]
pub enum WireFrame {
    Call { id: CallId, epoch: Option<LeaseEpoch>, op: String, payload: JsonValue },
    Reply {
        id: CallId,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")] result: Option<JsonValue>,
        #[serde(skip_serializing_if = "Option::is_none")] error: Option<KernelError>,
    },
    Push { #[serde(flatten)] event: PushEvent },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PushEvent {
    Signal { signal: OutOfBandSignal, cancel_gen: Option<u64>, reason: Option<String> },
    Delta { actor_id: ActorId, call_id: CallId, chunk_index: u64, data: JsonValue },
    JournalEvent { subscription_id: SubscriptionId, event: JournalEvent },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OutOfBandSignal { Cancel, Pause, SteerReady, LeaseExpiring, Kill, Shutdown }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum KernelErrorCode {
    StaleEpoch, LeaseExpired, Unauthorized, CapabilityDenied, QuotaExceeded,
    CheckpointConflict, EntryConflict, VersionConflict, CrossMountRename,
    EffectConflict, EffectUnknown, TrapDenied, ActorNotFound, ActorTerminated,
    ResourceNotFound, ProviderConflict, Cancelled, DriverTimeout, DriverError,
    InvalidFrame, FrameTooLarge, InvalidArgument, InternalError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KernelError {
    pub code: KernelErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")] pub details: Option<JsonValue>,
}
```

## 4. Harness Syscall ABI

`ProcessSupervisor` injects exactly three env vars into a local harness:
`DUYA_KERNEL_SOCKET`, `DUYA_ACTOR_ID`, `DUYA_LEASE_TOKEN`. No API keys, DB
paths, or host mount paths are injected. Every syscall except `hello` enforces
the 4-tuple lease fence (invariant 2).

| `op` | Request | Reply | Rule |
| :--- | :--- | :--- | :--- |
| `hello` | `{ actor_id, lease_token, protocol_version: "1", supported_features?: string[] }` | `{ epoch, connection_id, lease_ttl_ms, heartbeat_interval_ms, server_version, protocol_version, negotiated_features: string[] }` | Must be first frame; accepts `"1"` or `"1.<minor>"`; negotiates optional capabilities via `supported_features`/`negotiated_features`; burns `lease_token_hash`, binds `lease_connection_id`, sets `ACTIVE` |
| `heartbeat` | `{}` | `{ lease_expires_at_ms }` | Extends lease by `lease_ttl_ms` (default 15s; heartbeat 5s) |
| `bootstrap` | `{}` | `{ checkpoint, entries[], unacked_count, unresolved_effects[], pending_traps[], mounts: VisibleMount[], grants[], budget, usage, contract_slots? }` | Loads `HEAD` checkpoint, walks `[base_entry_id .. head_entry_id]` across `fork_source`, hides `host_path`, returns `UNKNOWN` effects and open/approved traps |
| `resources.list` | `{ prefix? }` | `{ resources: ResourceDescriptor[] }` | Returns built-in + mounted providers filtered by caller's active grants; harness freely decides prompt injection |
| `receive` | `{ timeout_ms }` | `{ message \| null, woke_by? }` | Earliest eligible `control` then `normal` (`stage='persisted'` or `delivered_epoch < epoch`); stamps `delivered_epoch`; wakes on `CANCEL`/`PAUSE`/`KILL` |
| `poll_steer` | `{ limit? }` | `{ messages[] }` | Non-blocking drain of eligible `steer` messages; stamps `delivered_epoch` |
| `invoke` | `{ resource, action, args, idempotency_key?, side_effect?, budget_estimate?, stream?, on_trap?, timeout_ms? }` | `{ effect_status: "fast_read"\|"settled"\|"trap_pending", output?, usage?, trap_id? }` | Fast-path reads charge bytes without an effect intent; mutations require `idempotency_key` and run two-phase ledger + budget reserve + trap burn (section 8) |
| `cancel_call` | `{ target_call_id }` | `{ cancelled }` | Aborts an in-flight `invoke` on this connection |
| `resolve_effect` | `{ idempotency_key, resolution, evidence?, result?, actual_usage? }` | `{ effect }` | Explicitly resolves an `UNKNOWN` effect and releases budget reserve (section 8.3) |
| `commit` | `{ expected_checkpoint_seq, control_state?, append_entries?, head_entry_id?, base_entry_id?, acked_seqs[], events?, terminal? }` | `{ journal_seq, cp_seq }` | Verifies `latest_cp_seq`, appends `state_entries` + immutable `checkpoints` row, acks `seq IN acked_seqs`, clears `consecutive_failures` on first commit |
| `park` | `{ expected_checkpoint_seq, control_state?, append_entries?, head_entry_id?, base_entry_id?, acked_seqs[], wake_at_ms?, reason? }` | `{ parked: true, terminated, cp_seq } \| { parked: false, cp_seq, next_messages[] }` | Atomic commit + `kill_requested` check + unacked check (section 9.3 D); harness exits `0` when `parked: true` |
| `spawn` | `{ harness_template: String, slot?: String, mounts?: ChildMountSpec[], grants[], budget?, supervision?, metadata?, initial_message?, idempotency_key }` | `{ child_actor_id, journal_seq }` | Requires `/actors:spawn` and an allowed template. Creation and the initial message share a transaction. A repeated parent-scoped key returns the original reply if the request matches. Mounts and authority are attenuated. If a slot is supplied, the Kernel uses the registered slot binding and checks its authority ceilings. |
| `send` | `{ target_actor_id, payload, priority?, idempotency_key }` | `{ seq, stage }` | Requires `/actors/<target>:send`; derives `sender = actor` and propagates causal refs |
| `actors.list_children` | `{ status?, limit? }` | `{ actors[] }` | Requires `/actors:list` and returns direct child IDs, statuses and checkpoint cursors. |
| `actors.capabilities_self` | `{}` | `{ grants[] }` | Returns the caller's current grants. |
| `actors.cancel_child` | `{ child_actor_id, reason?, force? }` | `{ status, cancel_gen }` | Requires direct lineage and the child's resource action `cancel` or `kill` when forced. |
| `actors.wait_children` | `{ barrier: { child_actor_ids, mode, correlation_id }, park: ParkRequest }` | `SyscallWaitActorsReply` | Requires direct lineage and `wait` on each child. Atomically commits and returns terminal results, parks the actor, or returns interrupting mailbox messages. |

A parked wait stores its requested set and mode. A child exit writes a durable
control message before the Scheduler considers that exit for wakeup. A wait
can return terminal results even when the child exited before the wait was
registered. Result cursors identify the child's final checkpoint. For effect
failure or cancellation, `call_id` identifies the invocation attempt and
`idempotency_key` identifies the stable effect ledger record.

### 4.1 Reference TypeScript Harness SDK (`@duya-ai/harness-sdk`)

```ts
export interface HarnessConnection {
  readonly actorId: string;
  readonly epoch: number;
  readonly connectionId: string;
  readonly abortSignal: AbortSignal; // fires on Push(CANCEL)

  bootstrap<TState = unknown>(): Promise<BootstrapResult<TState>>;
  listResources(prefix?: string): Promise<ResourceDescriptor[]>;
  receive(options?: { timeoutMs?: number }): Promise<ChannelMessage | null>;
  pollSteer(options?: { limit?: number }): Promise<ChannelMessage[]>;
  invoke<TOut = unknown>(resource: string, action: string, args: JsonValue, options?: InvokeOptions): Promise<InvokeResult<TOut>>;
  resolveEffect(input: ResolveEffectInput): Promise<EffectIntentRecord>;
  /** SDK caches last committed controlState hash and omits unchanged controlState on wire. */
  commit(input: CommitInput): Promise<{ journalSeq: number; cpSeq: number }>;
  park(input: ParkInput): Promise<{ parked: true; terminated: boolean; cpSeq: number } | { parked: false; cpSeq: number; nextMessages: ChannelMessage[] }>;
  spawn(input: SpawnChildInput): Promise<{ childActorId: string }>;
  send(input: SendActorMessageInput): Promise<{ seq: number; stage: MessageStage }>;
  close(): Promise<void>;
}


```

## 5. Client control and observation surface

`@duya-ai/client-sdk` connects to the control-plane endpoint (physically separate
package and trust domain from `@duya-ai/harness-sdk`).

- `harnesses.register({ name, spec: HarnessSpec::Command })` / `harnesses.unregister({ name })` — in-memory named harness template registry used by `actors.spawn` and untrusted `syscall.spawn`.
- `actors.spawn({ harness_spec, mounts?: MountSpec[], grants[], budget?, supervision?, metadata?, correlation_id?, idempotency_key })` / `actors.get` / `actors.list` / `actors.signal` (`CANCEL` | `PAUSE` | `RESUME` | `KILL`).
- `actors.fork({ source_actor_id, at_cp_seq?, ... })` -> $O(1)$ zero-copy fork with a fresh `actor_id`, clean `channel_messages`, clean `effect_intents`, and independent `budget`.
- `actors.rewind({ actor_id, to_cp_seq, expected_checkpoint_seq?, idempotency_key })` -> durable in-place rewind appending a checkpoint copying `to_cp_seq`, advancing `timeline_gen` for `effect_intents` isolation, rejecting unacked channel messages, and emitting `CHECKPOINT_REWOUND`.
- `channels.send({ actor_id, payload, priority: "normal"|"steer", correlation_id?, idempotency_key })`.
- `journal.watch({ actor_id, from_seq, include_ephemeral, include_children? })` / `journal.unwatch`.
- `resources.register_provider({ prefix, endpoint, descriptors?, disconnect_with_owner? })` / `resources.unregister_provider({ prefix })` — mounts user-space providers at `/models/*` or `/ext/*` (`PROVIDER_CONFLICT` on overlap).
- `resources.list({ actor_id?, prefix? })` / `resources.grant` / `resources.revoke` (synchronously updates/invalidates fast-path cache).
- `secrets.set({ name, value, allowed_targets[] })` / `secrets.delete({ name })` — injects or zeroizes **in-memory ephemeral** secret bindings for built-in `/net` (never persisted to `kernel.db`, never logged, never readable).
- `effects.list` / `effects.resolve`.
- `traps.list` / `traps.resolve` (updates trap + unconditionally writes `control` message `trap_resolved:<trap_id>`).
- `kernel.health` -> `{ version, protocol_version, capabilities[], durability_mode, sandbox_mode, sandbox_backend, active_actors, mounted_providers, uptime_ms }`.

Client watch projection tracks `lastCommittedSeq[actorId]` for gap-free
reconnect and discards ephemeral `Delta` buffers for a `call_id` once its
committed journal event lands.

## 6. Actor lifecycle, leases, signals, and supervision

```text
CREATED  --[claim_lease (epoch+1)]-----------------------> STARTING
STARTING --[hello() ok (burn token, bind conn_id)]-------> ACTIVE
STARTING --[timeout / exit, failures < max]--------------> PARKED (wake_at = now + backoff)
STARTING --[timeout / exit, failures >= max]-------------> FAILED (+ parent notify/cascade)
ACTIVE   --[signal(CANCEL)]------------------------------> ACTIVE (abort invokes, wake receive)
ACTIVE   --[atomic park() ok]----------------------------> PARKED (0 RAM)
ACTIVE   --[crash / lease expiry, failures < max]--------> PARKED (wake_at = now + backoff)
ACTIVE   --[crash / lease expiry, failures >= max]-------> FAILED (+ parent notify/cascade)
PARKED   --[msg / trap_resolved / RESUME / wake_at<=now]-> STARTING (claim_lease, epoch+1)
ACTIVE   --[signal(KILL) / terminal commit]--------------> TERMINATED (+ cascade)
STARTING --[signal(KILL)]--------------------------------> TERMINATED (+ cascade)
PARKED   --[signal(KILL)]--------------------------------> TERMINATED (+ cascade)
CREATED  --[signal(KILL)]--------------------------------> TERMINATED (+ cascade)
```

- **Signals do not overwrite each other**: stored as separate columns
  `cancel_gen` (monotonic), `pause_requested` (bool), and `kill_requested`
  (irreversible bool). `CANCEL` leaves the actor `ACTIVE`; `PAUSE` suppresses
  auto-wake until `RESUME`. `KILL` records the terminal state and clears
  leases in one transaction. Durable cleanup work lets the host cancel effects,
  stop local harness processes and reclaim actor scratch after the commit.
- **Crash backoff**: defaults `lease_ttl_ms = 15_000`, `heartbeat = 5_000`,
  `max_consecutive_failures = 5`. `ProcessSupervisor` triggers `handle_crash`
  immediately on unexpected child exit (TTL is only for hung/remote workers).
  Backoff is `min(1_000 * 2^(n-1), 60_000)` ms. `consecutive_failures` clears
  **only** on the first successful `commit()` or `park()` in the epoch.
- **Supervision**. Explicit kill, terminal commit, final failure and budget
  exhaustion terminate the inherited subtree. This ABI has no independently
  allocated child budgets, so child spawn rejects `Detach`. `PropagateCancel`
  continues to signal active children cooperatively. A surviving parent receives
  its child's terminal result in its Mailbox.
- **Budget exhaustion**. Token, cost, invocation and read byte usage are charged
  to the actor and checked against each ancestor's subtree budget. `max_steps`
  counts durable checkpoint advances. `max_wall_time_ms` counts elapsed time
  since actor creation, including parked time. Reaching a configured limit
  persists `BUDGET_EXHAUSTED` and schedules the same forced cleanup as kill.
  An estimate that cannot be reserved is rejected before dispatch.

## 7. Channel admission and explicit acknowledgement

- `admit_message` deduplicates on `(actor_id, idempotency_key)`, rejects
  terminal actors (`ACTOR_TERMINATED`), allocates `seq`, inserts
  `stage = 'persisted', delivered_epoch = NULL`, and appends `MSG_ADMITTED`.
  Post-commit: `steer` sends out-of-band `Push(STEER_READY)` to active actors;
  `CREATED`/`PARKED` actors wake unless `pause_requested = 1`.
- **Why scalar `ack_seq` is forbidden**: `control`, `steer`, and `normal` share
  one `seq`. Draining `steer(seq=3)` while `normal(seq=2)` is still unread and
  acking `<= 3` would drop `seq=2`. Instead, `receive()`/`poll_steer()` stamp
  `delivered_epoch = epoch` (no duplicate delivery within an epoch; automatic
  redelivery on `epoch + 1` after crash), `commit()`/`park()` ack strictly
  `seq IN acked_seqs`, and `try_park()` refuses to park if any row has
  `stage IN ('persisted', 'delivered')`.

## 8. Resource Gateway, providers, effects, and traps

### 8.1 Layering: Harness Tools vs. Kernel Gateway vs. User-Space Providers

```text
User Space (Product Control Plane / Plugin Manager — reads ~/.duya/ & .duya/)
  │  mount:    resources.register_provider("/models/" | "/ext/mcp/", UnixSocket)
  │  template: harnesses.register("pi-mock", CommandSpec)
  │  secret:   secrets.set(name, value, allowed_targets)   [in-memory only]
  │  grant:    resources.grant(actor_id, "/models/*", policy="allow")
  ▼
Harness (Tool Registry · Edit/Patch/Custom Tools · Free Prompt/Codemode Injection)
  │  discover: resources.list(prefix?)
  │  execute:  invoke(resource, action, args, options)
  ▼
Resource Gateway (duya-kerneld)
  ├── Capability Engine   (pattern + action + GrantConstraints + attenuation)
  ├── Budget Manager      (atomic reserve on begin -> settle/release on exit)
  ├── Fast Path vs Ledger (pure reads skip SQLite; mutations enter Effect Ledger)
  ├── Trap Manager        (policy=ask -> AwaitingTrap -> one-time approval burn)
  └── Dispatcher
        ├── Built-in OS Drivers: /fs, /process, /net, /secrets (ephemeral RAM)
        └── Dynamic Providers:   /models/*, /ext/* (out-of-process FUSE bridges)
```

Plugins live strictly in the Product Control Plane (`apt` + `systemd` model),
mapping manifests onto the four kernel sockets: **Resource**
(`register_provider`), **Actor** (`harnesses.register` + `actors.spawn`),
**Channel + Journal** (client-SDK triggers/gateways), and pure UI surfaces.

### 8.2 Two-phase effect invocation and budget reservation

```text
[Tx 1] 4-tuple lease check + capability/constraints + request_hash check
       + reserve budget (usage + reserved + estimate <= budget)
       -> EFFECT_INTENT (or AwaitingTrap if policy = ask)
[Off-DB] dispatch built-in driver or mounted provider (stream Push(Delta), watch Cancel)
[Tx 2] 4-tuple lease check -> settle effect + release reserve + charge actual usage -> Reply
```

Phase 1 resolution on `(actor_id, idempotency_key)`:
- `request_hash` mismatch -> `EFFECT_CONFLICT`.
- `SETTLED` -> return cached `result`/`usage` (0 driver calls).
- `FAILED (retryable=0)` -> return cached `error`.
- `AwaitingTrap`:
  - if linked `traps` row is still `OPEN` -> return `{ effect_status: "trap_pending", trap_id }` (no duplicate trap created);
  - if linked `traps` row is `APPROVED`, matches `request_hash`, and `consumed_at_ms IS NULL` -> atomically stamp `consumed_at_ms = now`, transition `AwaitingTrap -> INTENT` (reusing its held budget reserve), and dispatch driver;
  - otherwise -> reject `TRAP_DENIED`.
- `FAILED/CANCELLED (retryable=1)` or `INTERRUPTED_RETRYABLE` -> reserve budget,
  increment `attempt_count`, re-enter `INTENT`.
- `UNKNOWN` -> reject `EFFECT_UNKNOWN` (never auto-replay).
- `INTENT (intent_epoch == epoch)` -> `EFFECT_CONFLICT`.

Crash/abort mapping:
- `claim_lease` explicitly **ignores `AwaitingTrap`** (driver never ran; keeps
  budget reserve and awaits resolution).
- Crash while `INTENT` moves `side_effect = true` to `UNKNOWN` (keeping
  `reserved` locked until reconciled) and `side_effect = false` to
  `INTERRUPTED_RETRYABLE` (releasing `reserved`).
- Ambiguous timeout/`CANCEL` on `side_effect = true` settles as `UNKNOWN`;
  proven non-execution or `side_effect = false` settles as retryable
  `FAILED`/`CANCELLED` and releases `reserved`.

### 8.3 Reconciling `UNKNOWN` effects

`resolve_effect` (harness) or `effects.resolve` (client) atomically transitions
`UNKNOWN`, releases `reserved`, records `reconciled_by`/`evidence`, and appends
`EFFECT_RECONCILED`:
- `confirmed_settled` -> `SETTLED` (charges `actual_usage`, caches `result`).
- `confirmed_not_executed` -> `INTERRUPTED_RETRYABLE` (charges `0`, unlocks
  retry with same `idempotency_key`).
- `abandoned` -> `FAILED (retryable = 0)` (closes key permanently).

### 8.4 Capability engine, constraints, and delegation

- Precedence: most-specific pattern wins; ties resolve `deny > ask > allow`;
  default is `deny`. Expired/revoked grants are ignored. Explicit revocation
  atomically removes descendant grants that lost their parent coverage; another
  covering parent grant preserves them. It does not revoke independent host
  grants that were outside that coverage. Pending or unconsumed approvals bound
  to any revoked grant are denied and cannot authorize later calls. Returning
  from revoke fences future admissions but does not undo committed effects.
- `GrantConstraints` (section 2.2) enforce virtual `path_prefixes`, HTTP
  `allowed_hosts`/`allowed_methods`, `allowed_programs`, `allowed_harnesses`,
  `max_timeout_ms`, `max_bytes`, and `allowed_secrets` before dispatch.
- **`spawn` attenuation**: child mounts, grants, and budgets are never
  implicitly inherited. `syscall.spawn` accepts only registered
  `harness_template` names listed in `allowed_harnesses` (never arbitrary
  binaries/env) and `ChildMountSpec { virtual_path, from_parent_path, mode }`
  resolved strictly within parent mounts (`ReadOnly` cannot widen to
  `ReadWrite`, `ask` cannot widen to `allow`, `expires_at_ms <= parent`).

### 8.5 Traps (`AwaitingTrap` + one-time `request_hash` burn)

1. When Phase 1 hits `policy = ask`, it reserves budget, inserts
   `effect_intents(status = 'AwaitingTrap', request_hash)` and
   `traps(status = 'OPEN', effect_key, request_hash, consumed_at_ms = NULL)`,
   and emits `TRAP_RAISED`.
2. In `on_trap = "wait"` (default), `invoke()` suspends in host memory; in
   `"return_pending"`, it returns `{ effect_status: "trap_pending", trap_id }`
   so the harness may `park()` cleanly (`claim_lease` leaves `AwaitingTrap`
   untouched).
3. `traps.resolve(trap_id, decision)` atomically:
   - updates `traps.status` to `APPROVED` or `DENIED`;
   - if `DENIED`, transitions `effect_intents` from `AwaitingTrap` to
     `FAILED (retryable = 0, error = TRAP_DENIED)` and releases its budget
     reserve;
   - appends `TRAP_RESOLVED` and **unconditionally** inserts a `control`
     message (`idempotency_key = "trap_resolved:<trap_id>"`) into
     `channel_messages`.
4. If `invoke()` is waiting in host memory, host immediately runs the
   `AwaitingTrap -> INTENT` transition (stamping `consumed_at_ms = now`) or
   returns `TRAP_DENIED`, and acks that control message. If the harness parked
   (or raced into `park()`), `try_park()` refuses to park or the scheduler
   wakes the actor; the harness re-invokes with the same
   `(idempotency_key, resource, action, args)`, which verifies `request_hash`,
   burns `consumed_at_ms`, and executes once. Zero deadlocks, zero loops, zero
   argument-swap bypass.

### 8.6 Built-in OS & security-boundary namespaces

#### 8.6.1 `/fs` — Capability-scoped VFS (P0 frozen contract)

Anchored to each `MountSpec` via `cap-std` (`openat` + `O_NOFOLLOW`), rejecting
any symlink resolving outside the mount root with `CAPABILITY_DENIED`. Pure
reads (`stat`, `read`, `readdir`) use the fast path, accumulating `read_bytes`
in `ActiveActorHandle` (checked immediately against `max_read_bytes` and
flushed to `actors.usage_json` on the next `commit()`/`park()`). Mutations
(`write`, `mkdir`, `remove`, `rename`) enter the Effect Ledger and serialize
per canonical path via a striped async mutex for linearizable intra-kernel CAS.

`etag` is always full-file `"sha256:<64-hex>"` (never slice hash or `mtime`).
Whole-file `fs.read` computes it for free; `fs.stat` / partial `fs.read` compute
it automatically for files `<= 16 MiB` (cached by `(dev, ino, size, mtime_ns)`)
and return `null` above 16 MiB unless `compute_etag: true` (directories always
`null`).

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileEncoding { Utf8, Base64 }

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum WritePrecondition {
    #[default] Any,
    MustNotExist,                // OS-atomic O_CREAT | O_EXCL
    IfMatch { etag: String },    // fails with VERSION_CONFLICT { actual_etag }
}
```

| `action` | `args` | Result | Mode |
| :--- | :--- | :--- | :--- |
| `stat` | `{ path, compute_etag? }` | `{ exists, kind?, size?, mtime_ms?, etag? }` | Fast-path read |
| `read` | `{ path, offset?, max_bytes? (<= 1 MiB), encoding? }` | `{ data, encoding, bytes_read, total_size, eof, etag? }` | Fast-path read |
| `readdir` | `{ path, cursor?, limit? (256..2048) }` | `{ entries[], next_cursor? }` | Fast-path read |
| `write` | `{ path, data, encoding?, precondition?, create_parents? }` | `{ etag, bytes_written }` | Mutation; temp + fsync + atomic rename |
| `mkdir` | `{ path, recursive? }` | `{ created }` | Mutation |
| `remove` | `{ path, recursive?, precondition? }` | `{ removed }` | Mutation |
| `rename` | `{ from, to, overwrite? }` | `{ ok: true }` | Mutation; cross-mount fails `CROSS_MOUNT_RENAME` |

#### 8.6.2 `/process`, `/net`, `/secrets`

- **`/process`**: `process.run({ program, args?, cwd, env?, stdin?, timeout_ms?, stream? })` -> `{ exit_code, stdout, stderr, timed_out, duration_ms }`. `cwd` is a virtual path validated against `MountSpec`; executes `env_clear()` + allowlist; streams `Push(Delta)`; respects `CANCEL`. Interactive `spawn/stdin/wait` deferred to P1.
- **`/net`**: `net.http({ method, url, headers?, body?, encoding?, timeout_ms?, stream? })`. Implemented with `allowed_hosts`/`allowed_methods` enforcement, default private-IP SSRF deny, and out-of-band `secret://<name>` substitution only when `url` matches the secret's `allowed_targets`.
- **`/secrets`**: in-memory ephemeral store populated solely by control-plane `secrets.set` / `secrets.delete` (zeroized on delete/shutdown; never written to `kernel.db`). Strictly NO `read`/`get`. Exposes only fast-path `secrets.list_refs({})` -> `{ refs: [{ name, configured, allowed_targets[] }] }`. Built-in `/net` resolves `secret://<name>` out-of-band only when both actor grant and `allowed_targets` match; user-space providers (`/models/*`, `/ext/*`) manage their own credentials directly in user space.

### 8.7 Dynamic Resource Providers (FUSE model: `/models/*`, `/ext/*`)

The kernel implements zero LLM vendor wire protocols and zero external tool
protocols (including MCP). User-space providers mount subtrees via
`resources.register_provider(prefix, endpoint)`:

1. `prefix` MUST start with `/models/` or `/ext/` (built-ins `/fs`, `/process`,
   `/net`, `/secrets` cannot be shadowed). Overlapping prefixes reject with
   `PROVIDER_CONFLICT`.
2. External providers run strictly **out-of-process** over `UnixSocket` or
   `CurrentConnection` (never `StdioCommand`, avoiding `stdout` frame pollution
   and duplicate subprocess supervision).
   - **`UnixSocket`**: used for shared/background providers (`/models/*`,
     MCP bridges). Shared mounts are not automatically tied to a UI
     connection. A temporary Unix provider may opt into
     `disconnect_with_owner: true`: the Kernel removes that registration
     when its registering client connection closes. This flag controls
     lifetime only; Actor grants are still checked separately.
   - **`CurrentConnection`**: strictly for ephemeral client-bound resources
     (e.g., active IDE selection or live window UI actions); auto-unmounts when
     that client disconnects.
3. Provider ABI has two operations: `provider.list() -> ResourceDescriptor[]`
   and `provider.invoke(resource, action, args, call_id) -> { output, usage?: UsageTotals } + DeltaStream`.
   Any provider reports `usage`, and the kernel's Budget Manager settles it
   against `BudgetSpec` with zero model-specific code in Rust.
4. All `invoke()` calls targeting mounted providers traverse the Capability
   Engine, Budget Manager, Trap Manager, and two-phase Effect Ledger before
   forwarding.
5. `resources.unregister_provider(prefix)` unmounts the subtree (new calls fail
   `ResourceNotFound`; in-flight calls cancel/drain).

### 8.8 Sandbox boundary (Platform & Mode Matrix)

OS-enforced process isolation generated from `MountSpec` and `/net` grants runs
in three modes (`--sandbox enforce | best_effort | disabled`), with both
`sandbox_mode` and `sandbox_backend` reported by `kernel.health`:

- **Linux (`bwrap`)**: Implemented via Bubblewrap (`--ro-bind` / `--bind` per
  `MountSpec` with isolated mount, PID, IPC, UTS, and network namespaces).
  `Enforce` fails closed with `SANDBOX_UNAVAILABLE` if `bwrap` is absent;
  `BestEffort` falls back to `env_clear()` + virtual `cwd` confinement.
- **macOS (Seatbelt)**: Implemented via `sandbox-exec` profile generation from
  `MountSpec`. `Enforce` fails closed if unavailable; `BestEffort` falls back to
  `env_clear()` + virtual `cwd` confinement.
- **Windows**: OS sandbox not yet implemented. `Enforce` fails closed with
  `SANDBOX_UNAVAILABLE`; `BestEffort` falls back to `env_clear()` + virtual
  `cwd` confinement.
- **`Disabled`**: Explicit opt-out for trusted local tests only.

## 9. Storage contract and SQLite backend

### 9.1 Group commit, durability, compression, and archival

```text
<data_root>/
  kernel.db           # single authoritative SQLite WAL database
  kernel.db-wal
  kernel.db-shm
  archive/            # cold .jsonl.zst archives + sha256 checksums (P1)
  kernel.sock         # default UDS path (overridable via --socket)
```

Default pragmas (`--durability full`; `--durability normal` opt-out for
ephemeral tests):

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

- **Single-writer Group Commit + read pool**: one dedicated writer thread drains
  up to `64` queued writes into one `BEGIN IMMEDIATE ... COMMIT` transaction.
  Each logical op runs inside its own `SAVEPOINT` so individual rejections do
  not abort sibling ops. One `fsync` (~0.5–2ms NVMe) commits the whole batch,
  giving power-loss durability by default. A read-only pool serves watches,
  `bootstrap`, and queries concurrently.
- **Inline `zstd` compression (P0)**: payloads `> 4 KiB` (`control_state`,
  `state_entries.data`, `effect_intents.result`) are compressed with fast `zstd`
  and stored inline as SQLite `BLOB` (`encoding = 'raw' | 'zstd'`). External
  CAS file spillover (`> 64 KiB` + `blob_refs` + 24h Mark-and-Sweep GC) is a
  transparent P1 storage optimization with zero ABI impact.
- **Hot/cold archival (P1)**: rows outside the hot window (30 days / last `N`
  checkpoints) and strictly older than every live/forked actor's `base_entry_id`
  export to checksummed `archive/*.jsonl.zst`, delete atomically, and reclaim
  pages via `PRAGMA incremental_vacuum(N)`.

### 9.2 Schema DDL (schema version 1 — 8 tables)

```sql
CREATE TABLE actors (
    actor_id                 TEXT PRIMARY KEY,
    parent_actor_id          TEXT REFERENCES actors(actor_id),
    fork_source_actor_id     TEXT REFERENCES actors(actor_id),
    fork_source_cp_seq       INTEGER,
    fork_source_entry_id     TEXT,
    root_correlation_id      TEXT NOT NULL,
    status                   TEXT NOT NULL CHECK (status IN ('CREATED','STARTING','ACTIVE','PARKED','STOPPING','TERMINATED','FAILED')),
    harness_spec_json        TEXT NOT NULL,
    mounts_json              TEXT NOT NULL DEFAULT '[]',
    supervision_json         TEXT NOT NULL DEFAULT '{}',
    metadata_json            TEXT NOT NULL DEFAULT '{}',
    lease_epoch              INTEGER NOT NULL DEFAULT 0,
    lease_token_hash         TEXT,
    lease_connection_id      TEXT,
    lease_expires_at_ms      INTEGER,
    consecutive_failures     INTEGER NOT NULL DEFAULT 0,
    max_consecutive_failures INTEGER NOT NULL DEFAULT 5,
    committed_in_epoch       INTEGER NOT NULL DEFAULT 0 CHECK (committed_in_epoch IN (0, 1)),
    last_channel_seq         INTEGER NOT NULL DEFAULT 0,
    last_journal_seq         INTEGER NOT NULL DEFAULT 0,
    last_entry_seq           INTEGER NOT NULL DEFAULT 0,
    latest_cp_seq            INTEGER NOT NULL DEFAULT 0,
    wake_at_ms               INTEGER,
    pause_requested          INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0, 1)),
    kill_requested           INTEGER NOT NULL DEFAULT 0 CHECK (kill_requested IN (0, 1)),
    cancel_gen               INTEGER NOT NULL DEFAULT 0,
    budget_json              TEXT NOT NULL DEFAULT '{}',
    usage_json               TEXT NOT NULL DEFAULT '{}',
    reserved_usage_json      TEXT NOT NULL DEFAULT '{}',
    created_at_ms            INTEGER NOT NULL,
    updated_at_ms            INTEGER NOT NULL
);
CREATE INDEX idx_actors_sched ON actors(status, wake_at_ms, lease_expires_at_ms) WHERE status IN ('CREATED','PARKED','STARTING','ACTIVE');
CREATE INDEX idx_actors_parent ON actors(parent_actor_id) WHERE parent_actor_id IS NOT NULL;
CREATE INDEX idx_actors_fork_source ON actors(fork_source_actor_id) WHERE fork_source_actor_id IS NOT NULL;

CREATE TABLE checkpoints (
    actor_id                 TEXT NOT NULL REFERENCES actors(actor_id),
    cp_seq                   INTEGER NOT NULL,
    parent_cp_seq            INTEGER,
    head_entry_id            TEXT,
    base_entry_id            TEXT,
    encoding                 TEXT NOT NULL DEFAULT 'raw' CHECK (encoding IN ('raw', 'zstd')),
    control_state_bytes      BLOB NOT NULL,
    created_at_ms            INTEGER NOT NULL,
    PRIMARY KEY (actor_id, cp_seq)
);

-- Globally unique entry_id (ULID/UUIDv7) prevents collisions across multi-hop forks.
CREATE TABLE state_entries (
    entry_id                 TEXT PRIMARY KEY,
    actor_id                 TEXT NOT NULL REFERENCES actors(actor_id),
    entry_seq                INTEGER NOT NULL,
    parent_id                TEXT REFERENCES state_entries(entry_id),
    kind                     TEXT NOT NULL,
    encoding                 TEXT NOT NULL DEFAULT 'raw' CHECK (encoding IN ('raw', 'zstd')),
    data_bytes               BLOB NOT NULL,
    created_at_ms            INTEGER NOT NULL,
    UNIQUE (actor_id, entry_seq)
);
CREATE INDEX idx_state_entries_actor_parent ON state_entries(actor_id, parent_id);

CREATE TABLE channel_messages (
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    seq                 INTEGER NOT NULL,
    idempotency_key     TEXT NOT NULL,
    priority            TEXT NOT NULL CHECK (priority IN ('control', 'steer', 'normal')),
    sender_kind         TEXT NOT NULL CHECK (sender_kind IN ('client', 'actor', 'system')),
    sender_id           TEXT NOT NULL,
    correlation_id      TEXT,
    causation_ref       TEXT,
    payload_json        TEXT NOT NULL,
    stage               TEXT NOT NULL CHECK (stage IN ('persisted', 'delivered', 'acked', 'rejected')),
    delivered_epoch     INTEGER,
    created_at_ms       INTEGER NOT NULL,
    acked_at_ms         INTEGER,
    PRIMARY KEY (actor_id, seq),
    UNIQUE (actor_id, idempotency_key)
);
CREATE INDEX idx_channel_unacked ON channel_messages(actor_id, priority, seq) WHERE stage IN ('persisted', 'delivered');

CREATE TABLE journal_events (
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    seq                 INTEGER NOT NULL,
    epoch               INTEGER NOT NULL,
    event_type          TEXT NOT NULL,
    correlation_id      TEXT,
    causation_ref       TEXT,
    payload_json        TEXT NOT NULL,
    created_at_ms       INTEGER NOT NULL,
    PRIMARY KEY (actor_id, seq)
);
CREATE INDEX idx_journal_correlation ON journal_events(correlation_id, created_at_ms) WHERE correlation_id IS NOT NULL;

CREATE TABLE effect_intents (
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    idempotency_key     TEXT NOT NULL,
    intent_epoch        INTEGER NOT NULL,
    attempt_count       INTEGER NOT NULL DEFAULT 1,
    resource            TEXT NOT NULL,
    action              TEXT NOT NULL,
    side_effect         INTEGER NOT NULL CHECK (side_effect IN (0, 1)),
    request_hash        TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('INTENT','AWAITING_TRAP','SETTLED','FAILED','CANCELLED','UNKNOWN','INTERRUPTED_RETRYABLE')),
    retryable           INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
    reserved_json       TEXT NOT NULL DEFAULT '{}',
    result_encoding     TEXT NOT NULL DEFAULT 'raw' CHECK (result_encoding IN ('raw', 'zstd')),
    result_bytes        BLOB,
    error_json          TEXT,
    usage_json          TEXT,
    reconciled_by       TEXT,
    created_at_ms       INTEGER NOT NULL,
    settled_at_ms       INTEGER,
    reconciled_at_ms    INTEGER,
    PRIMARY KEY (actor_id, idempotency_key)
);
CREATE INDEX idx_effects_unresolved ON effect_intents(actor_id, status) WHERE status IN ('INTENT', 'AWAITING_TRAP', 'UNKNOWN');

CREATE TABLE capability_grants (
    grant_id            TEXT PRIMARY KEY,
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    resource_pattern    TEXT NOT NULL,
    actions_json        TEXT NOT NULL,
    policy              TEXT NOT NULL CHECK (policy IN ('allow', 'ask', 'deny')),
    constraints_json    TEXT NOT NULL DEFAULT '{}',
    expires_at_ms       INTEGER,
    revoked_at_ms       INTEGER,
    created_at_ms       INTEGER NOT NULL
);
CREATE INDEX idx_grants_actor_active ON capability_grants(actor_id) WHERE revoked_at_ms IS NULL;

CREATE TABLE traps (
    trap_id             TEXT PRIMARY KEY,
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    epoch               INTEGER NOT NULL,
    effect_key          TEXT NOT NULL,
    request_hash        TEXT NOT NULL,
    kind                TEXT NOT NULL,
    resource            TEXT NOT NULL,
    action              TEXT NOT NULL,
    prompt_json         TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('OPEN','APPROVED','DENIED','EXPIRED','CANCELLED')),
    decision_json       TEXT,
    resolved_by         TEXT,
    created_at_ms       INTEGER NOT NULL,
    resolved_at_ms      INTEGER,
    consumed_at_ms      INTEGER
);
CREATE INDEX idx_traps_actor_open ON traps(actor_id, status) WHERE status IN ('OPEN', 'APPROVED');
```

### 9.3 Atomic transaction contracts

All mutating ops run inside per-op `SAVEPOINT`s within the writer thread's Group
Commit and synchronously update/invalidate `ActiveActorHandle` post-`COMMIT`:

- **A (`claim_lease` / `accept_hello` / `handle_crash`)**: `claim_lease` leaves
  `AWAITING_TRAP` untouched, moves dangling `INTENT` rows (`side_effect=1 ->
  UNKNOWN` keeping reserve; `side_effect=0 -> INTERRUPTED_RETRYABLE` releasing
  reserve), bumps `lease_epoch`, sets `STARTING`. `accept_hello` verifies
  token+TTL, sets `ACTIVE`, binds `lease_connection_id`, nulls
  `lease_token_hash`. `handle_crash` increments `consecutive_failures`, moving
  to `FAILED` (+ cascade + parent notify) at limit or `PARKED` with exponential
  `wake_at_ms`.
- **B (`admit_message` / `resolve_trap`)**: `admit_message` enforces
  `(actor_id, idempotency_key)` uniqueness and rejects terminal actors.
  `resolve_trap` updates `traps` (`OPEN -> APPROVED | DENIED`), on `DENIED`
  settles the linked `AWAITING_TRAP` effect to `FAILED (TRAP_DENIED)` releasing
  its budget reserve, appends `TRAP_RESOLVED`, and unconditionally calls
  `admit_message` for `priority = control, idempotency_key = "trap_resolved:<trap_id>"`.
- **C (`begin_effect` / `settle_effect` / `reconcile_effect`)**: enforces
  4-tuple lease, grants/constraints, `request_hash` idempotency, budget reserve
  / release, `AWAITING_TRAP -> INTENT` one-time `consumed_at_ms` burn, and
  `UNKNOWN` reconciliation (`EFFECT_RECONCILED`).
- **D (`commit` / `try_park`)**: enforces 4-tuple lease + `latest_cp_seq ==
  expected_checkpoint_seq`, validates globally unique `append_entries`, appends
  immutable `checkpoints` row (inheriting omitted fields), flushes accumulated
  in-memory `read_bytes` into `actors.usage_json`, acks `seq IN acked_seqs`,
  clears `consecutive_failures` on first commit. `try_park` checks
  `kill_requested == 1` first -> transitions directly to `TERMINATED` (with
  `CascadeKill` + parent `CHILD_EXITED`) returning `{ parked: true, terminated:
  true, cp_seq }`; otherwise if `pause_requested == 0` and any channel row is
  in `('persisted', 'delivered')`, stamps `delivered_epoch = epoch` and returns
  `{ parked: false, cp_seq, next_messages }`; otherwise sets `PARKED`, clears
  lease fields, and records `wake_at_ms`.
- **E (`journal.watch` handover)**: registers live broadcast receiver (plus
  `CHILD_SPAWNED` lineage hook when `include_children = true` before child
  `seq = 1`) **before** querying SQLite read pool; deduplicates live events by
  `event.seq <= last_sent_seq[actor_id]`; re-backfills on broadcast `Lagged`.
- **F (`signal_actor`)**: `CANCEL` bumps `cancel_gen` and propagates to
  `PropagateCancel` children (`ACTIVE` unchanged); `PAUSE`/`RESUME` toggle
  `pause_requested`. `KILL` clears leases and writes terminal journal entries
  and durable cleanup work for the entire inherited subtree.
- **G (`fork_actor`)**: reads `source_cp` at `at_cp_seq`, creates a fresh
  `actor_id` with `fork_source` and seeds `checkpoints(cp_seq = 1)` without
  copying `state_entries` ($O(1)$), giving the fork clean `channel_messages`,
  `effect_intents`, and `budget`.

## 10. Workspace layout, crate graph, and code generation

### 10.1 Monorepo layout and package boundary

`duya` is a unified monorepo separating the Rust microkernel and language-neutral
SDKs from product apps and agents:

- **`kernel/`**: Rust microkernel workspace, protocol schema (`kernel/protocol/v1/`),
  `duya-protocol`, `duya-harness-sdk`, `duya-kerneld`, and conformance examples.
  Zero dependency on product apps or agents.
- **`sdk/typescript/packages/`**: Official TypeScript SDKs (`@duya-ai/protocol`,
  `@duya-ai/harness-sdk`, `@duya-ai/client-sdk`).
- **`sdk/python/`**: Zero-dependency Python SDK (`duya-sdk`, import
  `duya_harness_sdk`).
- **`apps/`**, **`packages/`**, **`agents/`**: Product control planes (Desktop,
  CLI/TUI, Web), user config (`~/.duya/`, `.duya/`), Plugin Manager, Model/MCP
  Provider bridges, and agent plugins consuming the versioned SDKs and
  `duya-kerneld`.

### 10.2 Layout and crate DAG

```text
duya/
├── kernel/
│   ├── Cargo.toml
│   ├── docs/spec.md
│   ├── protocol/v1/{schema.json, schema.baseline.json}
│   ├── crates/
│   │   ├── duya-protocol/          # serde + ts-rs + schemars only
│   │   ├── duya-harness-sdk/       # Rust Harness SDK (Beta)
│   │   ├── kernel-core/            # pure state machines, JCS hash, capability matcher, traits (zero I/O)
│   │   ├── kernel-environment/     # environment provider & sandbox compiler traits
│   │   ├── kernel-env-local/       # local environment + bwrap / Seatbelt sandbox backends
│   │   ├── kernel-storage-sqlite/  # WAL Group Commit (FULL) + read pool + inline zstd
│   │   ├── kernel-drivers/         # built-in /fs (cap-std), /process, /net, /secrets (RAM), provider proxy
│   │   ├── kernel-host/            # tokio scheduler, lease mgr, supervisor, UDS/WS, lineage watch
│   │   └── kerneld/                # duya-kerneld CLI (serve / inspect / doctor; flags only, no config file)
│   └── examples/
├── sdk/
│   ├── typescript/packages/{protocol, harness-sdk, client-sdk}/
│   └── python/duya_harness_sdk/
├── apps/{desktop, cli, web}/
├── packages/
└── agents/
```

Acyclic crate DAG:
`duya-protocol <- kernel-core <- {kernel-storage-sqlite, kernel-drivers} <- kernel-host <- kerneld`;
`duya-protocol <- duya-harness-sdk`.

### 10.3 Codegen & compatibility gates

`kernel/crates/duya-protocol` is the sole handwritten protocol source:

- `npm run kernel:codegen` regenerates `kernel/protocol/v1/schema.json`
  (`schemars`) and TypeScript bindings (`ts-rs`) under
  `sdk/typescript/packages/protocol/`.
- `npm run kernel:codegen:check` fails CI on any drift between Rust types and
  checked-in schema/TypeScript artifacts.
- `npm run protocol:compat:check` diffs the current schema against
  `kernel/protocol/v1/schema.baseline.json` to block backwards-incompatible v1
  changes. See [docs/compatibility.md](../../docs/compatibility.md).

## 11. Verification and conformance gates

### 11.1 P0 mandatory conformance suite (real `duya-kerneld` over UDS)

1. **Turn & replay**: `spawn` -> `send` -> `receive` -> streaming `invoke` ->
   `commit` -> `journal.watch(0)` matches stored history bit-for-bit.
2. **4-tuple lease fence**: reject stale `epoch` (`STALE_EPOCH`), expired TTL
   (`LEASE_EXPIRED`), replayed `lease_token` (`UNAUTHORIZED`), and wrong
   `connection_id` (`UNAUTHORIZED`).
3. **Concurrent budget reserve**: two concurrent calls estimated at `70` under
   budget `100` -> one runs, second fails `QUOTA_EXCEEDED`; settling at `40`
   allows a next `50` call.
4. **Incremental state tree, CAS & multi-hop fork**: `commit({ append_entries })`
   + `bootstrap()` branch walk; concurrent `commit` hits `CHECKPOINT_CONFLICT`;
   duplicate/orphan `entry_id` hits `ENTRY_CONFLICT`; `A -> B -> C` multi-hop
   `actors.fork` resolves full ancestry with zero entry copies and isolated
   `effect_intents`.
5. **Cross-priority explicit ack**: acking `steer(seq=3)` leaves unread
   `normal(seq=2)` intact for subsequent `receive()`.
6. **`CANCEL` vs `KILL` & cascade**: `CANCEL` aborts a 10s tool in <200ms while
   actor stays `ACTIVE`. Parent `KILL` terminates all descendants with
   inherited budgets.
7. **`SIGKILL` mid-effect & `UNKNOWN` reconciliation**: `kill -9` mid-mutation
   -> `UNKNOWN` holds budget reserve -> `EFFECT_UNKNOWN` on duplicate key ->
   `resolve_effect(confirmed_not_executed)` frees reserve and unlocks retry.
8. **Request-scoped idempotency & retryable `FAILED`**: post-settle dropped
   reply replays from cache (driver count = `1`); mutating `resource`, `action`,
   or `args` fails `EFFECT_CONFLICT`; `side_effect=false` `FAILED(retryable=1)`
   retries cleanly.
9. **`/fs` fast path, ETag CAS, `host_path` hiding & `spawn` confinement**:
   reads skip the effect ledger, persist charged bytes before returning, and honor immediate
   `resources.revoke`; `MustNotExist` & `IfMatch` return `VERSION_CONFLICT`
   under contention; external symlinks fail `CAPABILITY_DENIED`; cross-mount
   `rename` fails `CROSS_MOUNT_RENAME`; `bootstrap()` exposes zero `host_path`;
   `syscall.spawn` rejects unregistered templates and widening `ChildMountSpec`.
10. **Dynamic provider mount (`/models/*` & `/ext/mock/*`) + `AwaitingTrap`
    lifecycle**: mount `mock-provider-ts` over `UnixSocket` -> verify streaming
    `Delta` + `usage` settlement on `/models/mock` -> hit `policy="ask"` with
    `on_trap="return_pending"` -> `park()` -> `traps.resolve(approve)` ->
    verify `claim_lease` did NOT mark `AwaitingTrap` as `UNKNOWN` -> verify
    mutated `args` fails `EFFECT_CONFLICT` -> verify exact re-invoke burns
    `consumed_at_ms` once and executes -> `unregister_provider` unmounts.
11. **`park()`, `TRAP_PENDING` & crash backoff races**: 100-round `park()` vs
    `channels.send` (including `kill_requested` termination), 50-round
    `TRAP_PENDING` + `park()` vs `traps.resolve`, and crash-loop exponential
    backoff to `FAILED`.
12. **Language neutrality & subtree watch**: `pi-minimal-ts` (with custom tools)
    and `mock-actor-py` run unmodified against one `duya-kerneld`;
    `journal.watch(parent, include_children = true)` captures child `seq = 1`
    with intact `correlation_id` and `causation_ref`.

### 11.2 Implementation status & remaining 1.0 milestones

**Implemented on `master`**:
- Linux `bwrap` OS sandboxing and macOS Seatbelt (`sandbox-exec`) profile
  backend driven by `MountSpec` (`Enforce` / `BestEffort` / `Disabled` modes
  exposed via `kernel.health`).
- Production `/net` driver with host/method allowlists, private-IP SSRF deny,
  and out-of-band `secret://<name>` substitution.
- WebSocket transport (`@duya-ai/client-sdk/ws`) alongside Unix domain socket
  control plane.
- Official user-space Model Provider (`/models/*`) and MCP Provider (`/ext/mcp/*`)
  bridges.
- P2 cutover completed: Desktop, CLI/TUI, and Web run against `duya-kerneld`;
  legacy TypeScript Host `router.ts`, `http-server.ts`, `db-bridge.ts`, and
  `packages/agent` have been removed.

**Remaining for 1.0**:
- Interactive `/process` PTY / streaming `stdin` sessions.
- Windows AppContainer / Job Object OS sandbox backend (`Enforce` currently
  fails closed on Windows).
- Cold `.jsonl.zst` archival and automated mark-and-sweep GC for external CAS
  blobs.

## 12. API footguns

- **High-watermark ack drops messages**: pass only exact consumed `seq` values
  in `acked_seqs`, never `1..=maxSeqSeen`.
- **Unacked message before `park()`**: `try_park()` returns `parked: false` if
  any processed message was omitted from `acked_seqs`.
- **Stuffing history into `control_state`**: keep `control_state` to 1–4 KiB of
  pointers/flags; append growing history via `append_entries` using globally
  unique ULID/UUIDv7 `entry_id`s.
- **Concurrent commits inside one harness**: serialize commits per actor or
  handle `CHECKPOINT_CONFLICT` using `expected_checkpoint_seq`.
- **Mounting shared tools over `CurrentConnection`**: closing the UI client
  auto-unmounts `CurrentConnection` providers and breaks background actors; use
  `UnixSocket` for shared/background providers.
- **Auto-retrying `EFFECT_UNKNOWN` with a fresh key**: risks duplicate side
  effects and leaks held budget reserve; reconcile via `resolve_effect` first.
- **Mutating args under an approved trap or reused key**: rejected with
  `EFFECT_CONFLICT` via `request_hash`.
- **Expecting fast-path reads in Journal**: `/fs` reads skip SQLite by design;
  emit explicit domain events in `commit()` if read-auditing is required.
- **`fs.write` CAS vs external host editors**: striped locking makes `IfMatch`
  linearizable across kernel actors, not against concurrent host editors; only
  `MustNotExist` (`O_CREAT|O_EXCL`) is external-process atomic.
- **Exiting on `CANCEL`**: `process.exit()` on `Push(CANCEL)` triggers
  `handle_crash` and burns `consecutive_failures`; abort the turn and stay alive.
- **Ignoring `STALE_EPOCH`/`LEASE_EXPIRED`**: exit immediately; another
  incarnation owns the actor.
- **Running untrusted code without verifying sandbox status**: always inspect
  `kernel.health` (`sandbox_mode` and `sandbox_backend`) at runtime. Use
  `--sandbox enforce` for untrusted workloads; `BestEffort` falls back to
  `env_clear()` + `cwd` confinement when `bwrap` (Linux) or `sandbox-exec`
  (macOS) is unavailable, and Windows OS sandboxing is not yet implemented
  (`Enforce` fails closed).
- **Opting into `--durability normal` in production**: sacrifices power-loss
  safety; keep default Group Commit `FULL`.
- **Writing logs to protocol socket or protocol to `stdout`**: local harnesses
  speak strictly on `DUYA_KERNEL_SOCKET`; `stdout`/`stderr` are logs.
- **Hand-editing generated SDK types**: always regenerate via
  `npm run kernel:codegen` and verify with `npm run kernel:codegen:check` and
  `npm run protocol:compat:check`.

## 13. Non-goals

`duya-kernel` has no:

- user-facing kernel config file (`kernel.toml` / `drivers.toml`);
- built-in LLM vendor adapters, MCP protocol implementation, or `Plugin`
  concept (all live in user space via `resources.register_provider` and the
  product control plane);
- built-in prompt builder, compaction policy, agent loop, or high-level file
  editing tools (`Edit`/`ApplyPatch`/`Tree`);
- product-specific DB tables (projects, tasks, bots, marketplaces, UI state);
- persisted plaintext secrets in `kernel.db` or readable secret APIs
  (`secret.read` / `secret.get`);
- in-process JS/Python/WASM plugin or driver execution inside `duya-kerneld`;
- `StdioCommand` wire framing for harnesses or external providers;
- direct kernel protocol adapters for unmodified external harnesses (Pi, Codex,
  Claude Code)—those bridge via user-space adapters;
- Temporal-style deterministic code replay across process restarts;
- dual-authoritative JSONL + SQLite write paths;
- multi-node consensus or CRDT replication in v1;
- backward-compatibility shims for legacy `duya` v1 routes.
