//! Atomic SQLite transaction implementations (spec §9.3 Transactions A–G).
//!
//! Every function here runs inside an active SQLite transaction / SAVEPOINT on
//! the dedicated writer thread (or on a read-only connection for pure queries).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};

thread_local! {
    static CAPTURE_JOURNAL: Cell<bool> = const { Cell::new(false) };
    static PENDING_JOURNAL: RefCell<Vec<JournalEvent>> = const { RefCell::new(Vec::new()) };
}

pub(crate) fn set_journal_capture(enabled: bool) {
    CAPTURE_JOURNAL.with(|flag| flag.set(enabled));
}

pub(crate) fn pending_journal_len() -> usize {
    PENDING_JOURNAL.with(|buf| buf.borrow().len())
}

pub(crate) fn truncate_pending_journal(len: usize) {
    PENDING_JOURNAL.with(|buf| buf.borrow_mut().truncate(len));
}

pub(crate) fn take_pending_journal() -> Vec<JournalEvent> {
    PENDING_JOURNAL.with(|buf| std::mem::take(&mut *buf.borrow_mut()))
}

pub(crate) fn clear_pending_journal() {
    PENDING_JOURNAL.with(|buf| buf.borrow_mut().clear());
}

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use ulid::Ulid;

use kernel_core::{
    AUTO_WORKSPACE_APPLY_TRAP_KIND, AcceptHelloOutcome, AcceptHelloParams, AdmitMessageOutcome,
    AdmitMessageParams, AutoWorkspaceApplyApproval, BeginEffectOutcome, BeginEffectParams,
    BootstrapSnapshot, CancelAlarmParams, CancelTrapsParams, ClaimLeaseOutcome, ClaimLeaseParams,
    CommitOutcome, CommitParams, CreateActorParams, ForkActorParams, GrantRevocationOutcome,
    HandleCrashOutcome, HandleCrashParams, LeaseFence, PARK_WAKE_ALARM_KEY, ParkOutcome,
    ParkParams, ReconcileEffectParams, ResolveTrapOutcome, ResolveTrapParams, RewindActorOutcome,
    RewindActorParams, ScheduleAlarmParams, SettleEffectKind, SettleEffectParams,
    SignalActorOutcome, SignalActorParams, SpawnChildParams, attenuate_spawn_depth,
    compute_crash_backoff_ms, compute_initial_fire_ms, compute_next_fire_ms, compute_request_hash,
    evaluate_capability, sha256_hex, validate_child_budget, validate_child_grants,
};

use duya_protocol::{
    ActorId, ActorRecord, ActorRewindReply, ActorStatus, ActorWaitBarrier, ActorWaitMode,
    AlarmRecord, AlarmTrigger, CapabilityGrant, ChannelMessage, ChannelSeq, CheckpointRecord,
    CheckpointSeq, ChildActorInfo, ClientControlSignal, ClientListActorEntriesReply,
    ClientListActorEntriesRequest, EffectFailureEvent, EffectIntentRecord, EffectResolution,
    EffectStatus, EntryId, ForkSource, GrantConstraints, GrantId, GrantPolicy, GrantSpec,
    JournalEvent, JournalSeq, JsonValue, KernelError, KernelErrorCode, LeaseEpoch, MessagePriority,
    MessageStage, SenderIdentity, SenderKind, StateEntryDraft, StateEntryRecord, SyscallSendRequest,
    SyscallSpawnReply, TimestampMs, TrapBarrierMode, TrapDecision, TrapId, TrapRecord, TrapStatus,
    UsageTotals, WaitTrapsBarrier, event_types,
};

use crate::codec::{decode_json_blob, encode_json_blob};
use crate::schema::db_err;

fn json_err(ctx: &str, err: serde_json::Error) -> KernelError {
    KernelError::new(KernelErrorCode::InternalError, format!("{ctx}: {err}"))
}

fn to_json_str<T: serde::Serialize>(ctx: &str, v: &T) -> Result<String, KernelError> {
    serde_json::to_string(v).map_err(|e| json_err(ctx, e))
}

fn from_json_str<T: serde::de::DeserializeOwned>(ctx: &str, s: &str) -> Result<T, KernelError> {
    serde_json::from_str(s).map_err(|e| json_err(ctx, e))
}

struct FencedActor {
    actor: ActorRecord,
    committed_in_epoch: bool,
    lease_connection_id: Option<String>,
    timeline_gen: u64,
}

fn load_actor_internal(
    conn: &Connection,
    actor_id: &str,
) -> Result<Option<FencedActor>, KernelError> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT actor_id, parent_actor_id, fork_source_actor_id, fork_source_cp_seq,
                    fork_source_entry_id, root_correlation_id, status, harness_spec_json,
                    mounts_json, supervision_json, metadata_json, lease_epoch,
                    lease_connection_id, lease_expires_at_ms, consecutive_failures,
                    max_consecutive_failures, committed_in_epoch, last_channel_seq,
                    last_journal_seq, latest_cp_seq, wake_at_ms, pause_requested,
                    kill_requested, cancel_gen, budget_json, usage_json,
                    reserved_usage_json, created_at_ms, updated_at_ms, environment_json,
                    timeline_gen
             FROM actors WHERE actor_id = ?1",
        )
        .map_err(db_err)?;

    let row = stmt
        .query_row(params![actor_id], |r| {
            let fork_actor: Option<String> = r.get(2)?;
            let fork_cp: Option<i64> = r.get(3)?;
            let fork_entry: Option<String> = r.get(4)?;
            let status_str: String = r.get(6)?;
            let harness_json: String = r.get(7)?;
            let mounts_json: String = r.get(8)?;
            let sup_json: String = r.get(9)?;
            let meta_json: String = r.get(10)?;
            let lease_epoch: i64 = r.get(11)?;
            let lease_conn_id: Option<String> = r.get(12)?;
            let lease_exp: Option<i64> = r.get(13)?;
            let cons_fail: i64 = r.get(14)?;
            let max_fail: i64 = r.get(15)?;
            let committed_in_epoch: i64 = r.get(16)?;
            let last_ch: i64 = r.get(17)?;
            let last_j: i64 = r.get(18)?;
            let latest_cp: i64 = r.get(19)?;
            let wake_at: Option<i64> = r.get(20)?;
            let pause_req: i64 = r.get(21)?;
            let kill_req: i64 = r.get(22)?;
            let cancel_gen: i64 = r.get(23)?;
            let budget_json: String = r.get(24)?;
            let usage_json: String = r.get(25)?;
            let reserved_json: String = r.get(26)?;
            let created_at: i64 = r.get(27)?;
            let updated_at: i64 = r.get(28)?;
            let environment_json: Option<String> = r.get(29)?;
            let timeline_gen: i64 = r.get(30)?;

            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                fork_actor,
                fork_cp,
                fork_entry,
                r.get::<_, String>(5)?,
                status_str,
                harness_json,
                mounts_json,
                sup_json,
                meta_json,
                lease_epoch,
                lease_conn_id,
                lease_exp,
                cons_fail,
                max_fail,
                committed_in_epoch,
                last_ch,
                last_j,
                latest_cp,
                wake_at,
                pause_req,
                kill_req,
                cancel_gen,
                budget_json,
                usage_json,
                reserved_json,
                created_at,
                updated_at,
                environment_json,
                timeline_gen,
            ))
        })
        .optional()
        .map_err(db_err)?;

    let Some(t) = row else {
        return Ok(None);
    };

    let status = ActorStatus::from_db_str(&t.6).ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("invalid actor status in db: {}", t.6),
        )
    })?;
    let fork_source = match (t.2, t.3) {
        (Some(actor_id), Some(cp_seq)) => Some(ForkSource {
            actor_id,
            cp_seq: cp_seq as CheckpointSeq,
            entry_id: t.4,
        }),
        _ => None,
    };
    let timeline_gen = t.30.max(0) as u64;

    let actor = ActorRecord {
        actor_id: t.0,
        parent_actor_id: t.1,
        fork_source,
        root_correlation_id: t.5,
        status,
        harness_spec: from_json_str("harness_spec", &t.7)?,
        mounts: from_json_str("mounts", &t.8)?,
        environment: t
            .29
            .as_deref()
            .map(|s| from_json_str("environment", s))
            .transpose()?,
        supervision: from_json_str("supervision", &t.9)?,
        metadata: from_json_str("metadata", &t.10)?,
        lease_epoch: t.11 as LeaseEpoch,
        lease_expires_at_ms: t.13,
        consecutive_failures: t.14 as u32,
        max_consecutive_failures: t.15 as u32,
        last_channel_seq: t.17 as ChannelSeq,
        last_journal_seq: t.18 as JournalSeq,
        latest_cp_seq: t.19 as CheckpointSeq,
        timeline_gen: if timeline_gen > 0 { Some(timeline_gen) } else { None },
        wake_at_ms: t.20,
        pause_requested: t.21 != 0,
        kill_requested: t.22 != 0,
        cancel_gen: t.23 as u64,
        budget: from_json_str("budget", &t.24)?,
        usage: from_json_str("usage", &t.25)?,
        reserved_usage: from_json_str("reserved_usage", &t.26)?,
        created_at_ms: t.27,
        updated_at_ms: t.28,
    };

    Ok(Some(FencedActor {
        actor,
        committed_in_epoch: t.16 != 0,
        lease_connection_id: t.12,
        timeline_gen,
    }))
}

pub fn get_actor(conn: &Connection, actor_id: &str) -> Result<Option<ActorRecord>, KernelError> {
    Ok(load_actor_internal(conn, actor_id)?.map(|f| f.actor))
}

/// Verifies the full 4-tuple lease fence (spec Invariant 2).
fn verify_lease_fence(conn: &Connection, fence: &LeaseFence) -> Result<FencedActor, KernelError> {
    let fenced = load_actor_internal(conn, &fence.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", fence.actor_id),
        )
    })?;

    if fenced.actor.status.is_terminal() {
        return Err(KernelError::new(
            KernelErrorCode::ActorTerminated,
            format!(
                "actor {} is terminal ({:?})",
                fence.actor_id, fenced.actor.status
            ),
        ));
    }

    if fenced.actor.status != ActorStatus::Active || fenced.actor.lease_epoch != fence.epoch {
        return Err(KernelError::new(
            KernelErrorCode::StaleEpoch,
            format!(
                "stale lease: expected epoch {} in ACTIVE, got epoch {} in {:?}",
                fenced.actor.lease_epoch, fence.epoch, fenced.actor.status
            ),
        ));
    }

    if wall_budget_elapsed(&fenced.actor, fence.now_ms) {
        return Err(KernelError::new(
            KernelErrorCode::QuotaExceeded,
            "actor wall-time budget exhausted",
        ));
    }

    match fenced.actor.lease_expires_at_ms {
        Some(exp) if exp > fence.now_ms => {}
        _ => {
            return Err(KernelError::new(
                KernelErrorCode::LeaseExpired,
                format!("lease expired for actor {}", fence.actor_id),
            ));
        }
    }

    if fenced.lease_connection_id.as_deref() != Some(fence.connection_id.as_str()) {
        return Err(KernelError::new(
            KernelErrorCode::Unauthorized,
            "connection_id does not match active lease holder",
        ));
    }

    Ok(fenced)
}

#[allow(clippy::too_many_arguments)]
fn append_journal(
    conn: &Connection,
    actor_id: &str,
    epoch: LeaseEpoch,
    event_type: &str,
    correlation_id: Option<&str>,
    causation_ref: Option<&str>,
    payload: &JsonValue,
    now_ms: TimestampMs,
) -> Result<JournalSeq, KernelError> {
    let next_seq: i64 = {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE actors SET last_journal_seq = last_journal_seq + 1, updated_at_ms = ?2
                 WHERE actor_id = ?1 RETURNING last_journal_seq",
            )
            .map_err(db_err)?;
        stmt.query_row(params![actor_id, now_ms], |r| r.get(0))
            .map_err(db_err)?
    };

    let payload_json = to_json_str("journal payload", payload)?;
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO journal_events
                (actor_id, seq, epoch, event_type, correlation_id, causation_ref, payload_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .map_err(db_err)?;
    stmt.execute(params![
        actor_id,
        next_seq,
        epoch as i64,
        event_type,
        correlation_id,
        causation_ref,
        payload_json,
        now_ms
    ])
    .map_err(db_err)?;

    if CAPTURE_JOURNAL.with(|flag| flag.get()) {
        PENDING_JOURNAL.with(|buf| {
            buf.borrow_mut().push(JournalEvent {
                actor_id: actor_id.to_string(),
                seq: next_seq as JournalSeq,
                epoch,
                event_type: event_type.to_string(),
                correlation_id: correlation_id.map(str::to_owned),
                causation_ref: causation_ref.map(str::to_owned),
                payload: payload.clone(),
                created_at_ms: now_ms,
            });
        });
    }

    Ok(next_seq as JournalSeq)
}

fn insert_grant(
    conn: &Connection,
    actor_id: &str,
    grant: &GrantSpec,
    now_ms: TimestampMs,
) -> Result<CapabilityGrant, KernelError> {
    let grant_id = Ulid::new().to_string();
    let actions_json = to_json_str("grant actions", &grant.actions)?;
    let constraints_json = to_json_str("grant constraints", &grant.constraints)?;

    conn.execute(
        "INSERT INTO capability_grants
            (grant_id, actor_id, resource_pattern, actions_json, policy, constraints_json, expires_at_ms, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            grant_id,
            actor_id,
            grant.resource_pattern,
            actions_json,
            grant.policy.as_str(),
            constraints_json,
            grant.expires_at_ms,
            now_ms
        ],
    )
    .map_err(db_err)?;

    Ok(CapabilityGrant {
        grant_id,
        actor_id: actor_id.to_string(),
        resource_pattern: grant.resource_pattern.clone(),
        actions: grant.actions.clone(),
        policy: grant.policy,
        constraints: grant.constraints.clone(),
        expires_at_ms: grant.expires_at_ms,
        revoked_at_ms: None,
        created_at_ms: now_ms,
    })
}

pub fn child_spawn_reply(
    conn: &Connection,
    fence: &LeaseFence,
    key: &str,
    hash: &str,
) -> Result<Option<SyscallSpawnReply>, KernelError> {
    verify_lease_fence(conn, fence)?;
    let previous = conn
        .query_row(
            "SELECT request_hash, child_actor_id, journal_seq FROM child_spawns
         WHERE parent_actor_id = ?1 AND idempotency_key = ?2",
            params![fence.actor_id, key],
            |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get::<_, u64>(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    previous
        .map(|(request_hash, child_actor_id, journal_seq)| {
            if request_hash != hash {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "spawn key reused with different arguments",
                ));
            }
            Ok(SyscallSpawnReply {
                child_actor_id,
                journal_seq,
            })
        })
        .transpose()
}

pub fn spawn_child(
    conn: &Connection,
    mut p: SpawnChildParams,
) -> Result<SyscallSpawnReply, KernelError> {
    if let Some(reply) = child_spawn_reply(conn, &p.fence, &p.idempotency_key, &p.request_hash)? {
        return Ok(reply);
    }
    let parent = verify_lease_fence(conn, &p.fence)?.actor;
    let now = p.fence.now_ms;
    if p.actor.supervision.on_parent_terminate == duya_protocol::ParentTerminatePolicy::Detach {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "child actors inherit their parent's budget",
        ));
    }
    let duya_protocol::HarnessSpec::Template { name } = &p.actor.harness_spec else {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "child actors require a harness template",
        ));
    };
    let grants = list_grants(conn, &parent.actor_id)?;
    let context = kernel_core::capability::ConstraintCheckContext {
        harness_template: Some(name),
        ..Default::default()
    };
    if !matches!(
        evaluate_capability(&grants, "/actors", "spawn", &context, now),
        kernel_core::CapabilityDecision::Allow { .. }
    ) {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "spawn capability denied",
        ));
    }
    validate_child_grants(&grants, &p.actor.grants, now)?;
    let depth = actor_spawn_depth(conn, &parent.actor_id)?;
    p.actor.budget.max_spawn_depth = attenuate_spawn_depth(
        depth,
        parent.budget.max_spawn_depth,
        p.actor.budget.max_spawn_depth,
    )?;
    let (usage, reserved, steps) = subtree_usage(conn, &parent.actor_id)?;
    let used = usage.saturating_add(&reserved);
    if p.budget_ratio_bps
        .is_some_and(|ratio| !(1..=10_000).contains(&ratio))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "invalid budget ratio",
        ));
    }
    let portion = |remaining: u64| -> Result<u64, KernelError> {
        let Some(ratio) = p.budget_ratio_bps else {
            return Ok(remaining);
        };
        let value = ((remaining as u128 * ratio as u128) / 10_000) as u64;
        if value == 0 {
            return Err(KernelError::new(
                KernelErrorCode::QuotaExceeded,
                "insufficient remaining budget for ratio",
            ));
        }
        Ok(value)
    };
    for (cap, child, consumed) in [
        (
            parent.budget.max_input_tokens,
            &mut p.actor.budget.max_input_tokens,
            used.input_tokens,
        ),
        (
            parent.budget.max_output_tokens,
            &mut p.actor.budget.max_output_tokens,
            used.output_tokens,
        ),
        (
            parent.budget.max_cost_micros_usd,
            &mut p.actor.budget.max_cost_micros_usd,
            used.cost_micros_usd,
        ),
        (
            parent.budget.max_invocations,
            &mut p.actor.budget.max_invocations,
            used.invocations,
        ),
        (
            parent.budget.max_read_bytes,
            &mut p.actor.budget.max_read_bytes,
            used.read_bytes,
        ),
    ] {
        if let Some(cap) = cap {
            let remaining = portion(cap.saturating_sub(consumed))?;
            if p.budget_ratio_bps.is_some() {
                *child = Some(child.map_or(remaining, |requested| requested.min(remaining)));
            } else {
                child.get_or_insert(remaining);
            }
        }
    }
    validate_child_budget(&parent.budget, &usage, &reserved, &p.actor.budget)?;
    let elapsed_ms = now.saturating_sub(parent.created_at_ms).max(0) as u64;
    for (maximum, requested, consumed) in [
        (
            parent.budget.max_steps,
            &mut p.actor.budget.max_steps,
            steps,
        ),
        (
            parent.budget.max_wall_time_ms,
            &mut p.actor.budget.max_wall_time_ms,
            elapsed_ms,
        ),
    ] {
        if let Some(maximum) = maximum {
            let remaining = portion(maximum.saturating_sub(consumed))?;
            if requested.is_some_and(|requested| requested > remaining) {
                return Err(KernelError::new(
                    KernelErrorCode::QuotaExceeded,
                    "child budget exceeds parent remaining quota",
                ));
            }
            *requested = Some(requested.unwrap_or(remaining));
        }
    }
    p.actor.parent_actor_id = Some(parent.actor_id.clone());
    p.actor.root_correlation_id = parent.root_correlation_id.clone();
    let child = create_actor(conn, p.actor)?;
    let journal_seq = parent.last_journal_seq + 1;
    conn.execute(
        "INSERT INTO child_spawns VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            parent.actor_id,
            p.idempotency_key,
            p.request_hash,
            child.actor_id,
            journal_seq
        ],
    )
    .map_err(db_err)?;
    if let Some(payload) = p.initial_message {
        admit_message(
            conn,
            AdmitMessageParams {
                actor_id: child.actor_id.clone(),
                idempotency_key: format!("init:{}", p.idempotency_key),
                priority: MessagePriority::Normal,
                sender: SenderIdentity {
                    kind: SenderKind::Actor,
                    id: parent.actor_id.clone(),
                },
                correlation_id: Some(parent.root_correlation_id),
                causation_ref: Some(format!("{}:{journal_seq}", parent.actor_id)),
                payload,
                now_ms: now,
            },
        )?;
    }
    Ok(SyscallSpawnReply {
        child_actor_id: child.actor_id,
        journal_seq,
    })
}

pub fn create_actor(conn: &Connection, p: CreateActorParams) -> Result<ActorRecord, KernelError> {
    let harness_json = to_json_str("harness_spec", &p.harness_spec)?;
    let mounts_json = to_json_str("mounts", &p.mounts)?;
    let environment_json = p
        .environment
        .as_ref()
        .map(|e| to_json_str("environment", e))
        .transpose()?;
    let sup_json = to_json_str("supervision", &p.supervision)?;
    let meta_json = to_json_str("metadata", &p.metadata)?;
    let budget_json = to_json_str("budget", &p.budget)?;
    let zero_usage = to_json_str("usage", &UsageTotals::default())?;

    conn.execute(
        "INSERT INTO actors (
            actor_id, parent_actor_id, root_correlation_id, status,
            harness_spec_json, mounts_json, environment_json, supervision_json, metadata_json,
            max_consecutive_failures, budget_json, usage_json, reserved_usage_json,
            created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, 'CREATED', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?12)",
        params![
            p.actor_id,
            p.parent_actor_id,
            p.root_correlation_id,
            harness_json,
            mounts_json,
            environment_json,
            sup_json,
            meta_json,
            p.max_consecutive_failures as i64,
            budget_json,
            zero_usage,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    for grant in &p.grants {
        insert_grant(conn, &p.actor_id, grant, p.now_ms)?;
    }

    if let Some(parent_id) = &p.parent_actor_id {
        let parent = load_actor_internal(conn, parent_id)?.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ActorNotFound,
                format!("parent actor not found: {parent_id}"),
            )
        })?;
        append_journal(
            conn,
            parent_id,
            parent.actor.lease_epoch,
            event_types::CHILD_SPAWNED,
            Some(&p.root_correlation_id),
            None,
            &json!({ "child_actor_id": p.actor_id }),
            p.now_ms,
        )?;
    }

    append_journal(
        conn,
        &p.actor_id,
        0,
        event_types::ACTOR_CREATED,
        Some(&p.root_correlation_id),
        None,
        &json!({ "parent_actor_id": p.parent_actor_id }),
        p.now_ms,
    )?;

    get_actor(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            "created actor vanished inside transaction",
        )
    })
}

/// Transaction G: O(1) zero-copy actor fork referencing ancestor `state_entries`.
pub fn fork_actor(conn: &Connection, p: ForkActorParams) -> Result<ActorRecord, KernelError> {
    let source = get_actor(conn, &p.source_actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("source actor not found: {}", p.source_actor_id),
        )
    })?;

    let target_cp_seq = p.at_cp_seq.unwrap_or(source.latest_cp_seq);
    let source_cp = if target_cp_seq > 0 {
        load_checkpoint(conn, &p.source_actor_id, target_cp_seq)?.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!(
                    "checkpoint {target_cp_seq} not found on actor {}",
                    p.source_actor_id
                ),
            )
        })?
    } else {
        CheckpointRecord {
            actor_id: p.source_actor_id.clone(),
            cp_seq: 0,
            parent_cp_seq: None,
            head_entry_id: None,
            base_entry_id: None,
            control_state: json!({}),
            created_at_ms: p.now_ms,
        }
    };

    let harness_spec = p.harness_spec.unwrap_or(source.harness_spec);
    let mounts = p.mounts.unwrap_or(source.mounts);
    let budget = p.budget.unwrap_or(source.budget);
    let supervision = p.supervision.unwrap_or(source.supervision);
    let metadata = p.metadata.unwrap_or(source.metadata);
    let grants = match p.grants {
        Some(g) => g,
        None => list_grants(conn, &p.source_actor_id)?
            .into_iter()
            .filter(|g| g.revoked_at_ms.is_none())
            .map(|g| GrantSpec {
                resource_pattern: g.resource_pattern,
                actions: g.actions,
                policy: g.policy,
                constraints: g.constraints,
                expires_at_ms: g.expires_at_ms,
            })
            .collect(),
    };

    let harness_json = to_json_str("harness_spec", &harness_spec)?;
    let mounts_json = to_json_str("mounts", &mounts)?;
    let environment = p.environment.or(source.environment);
    let environment_json = environment
        .as_ref()
        .map(|e| to_json_str("environment", e))
        .transpose()?;
    let sup_json = to_json_str("supervision", &supervision)?;
    let meta_json = to_json_str("metadata", &metadata)?;
    let budget_json = to_json_str("budget", &budget)?;
    let zero_usage = to_json_str("usage", &UsageTotals::default())?;

    let initial_cp_seq: i64 = if target_cp_seq > 0 { 1 } else { 0 };
    conn.execute(
        "INSERT INTO actors (
            actor_id, fork_source_actor_id, fork_source_cp_seq, fork_source_entry_id,
            root_correlation_id, status, harness_spec_json, mounts_json, environment_json,
            supervision_json, metadata_json, max_consecutive_failures,
            latest_cp_seq, budget_json, usage_json, reserved_usage_json,
            created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'CREATED', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15, ?15)",
        params![
            p.new_actor_id,
            p.source_actor_id,
            target_cp_seq as i64,
            source_cp.head_entry_id,
            source.root_correlation_id,
            harness_json,
            mounts_json,
            environment_json,
            sup_json,
            meta_json,
            p.max_consecutive_failures as i64,
            initial_cp_seq,
            budget_json,
            zero_usage,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    if target_cp_seq > 0 {
        let (enc, bytes) = encode_json_blob(&source_cp.control_state)?;
        conn.execute(
            "INSERT INTO checkpoints
                (actor_id, cp_seq, parent_cp_seq, head_entry_id, base_entry_id, encoding, control_state_bytes, created_at_ms)
             VALUES (?1, 1, NULL, ?2, ?3, ?4, ?5, ?6)",
            params![
                p.new_actor_id,
                source_cp.head_entry_id,
                source_cp.base_entry_id,
                enc,
                bytes,
                p.now_ms
            ],
        )
        .map_err(db_err)?;
    }

    for grant in &grants {
        insert_grant(conn, &p.new_actor_id, grant, p.now_ms)?;
    }

    append_journal(
        conn,
        &p.new_actor_id,
        0,
        event_types::ACTOR_FORKED,
        Some(&source.root_correlation_id),
        None,
        &json!({
            "source_actor_id": p.source_actor_id,
            "at_cp_seq": target_cp_seq,
            "entry_id": source_cp.head_entry_id,
        }),
        p.now_ms,
    )?;

    get_actor(conn, &p.new_actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            "forked actor vanished inside transaction",
        )
    })
}

/// Transaction G2: durable in-place actor rewind appending a checkpoint copying `to_cp_seq`
/// and advancing `timeline_gen` so `effect_intents` from the discarded timeline stay isolated.
pub fn rewind_actor(
    conn: &Connection,
    p: RewindActorParams,
) -> Result<RewindActorOutcome, KernelError> {
    let req_payload = to_json_str(
        "rewind request",
        &json!({
            "to_cp_seq": p.to_cp_seq,
            "expected_checkpoint_seq": p.expected_checkpoint_seq,
        }),
    )?;
    let req_hash = sha256_hex(req_payload.as_bytes());

    if let Some((saved_hash, new_cp, rewound_to, head_entry_id, base_entry_id, jseq)) = conn
        .query_row(
            "SELECT request_hash, new_cp_seq, rewound_to_cp_seq, head_entry_id, base_entry_id, journal_seq
             FROM actor_rewinds WHERE actor_id = ?1 AND idempotency_key = ?2",
            params![p.actor_id, p.idempotency_key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()
        .map_err(db_err)?
    {
        if saved_hash != req_hash {
            return Err(KernelError::new(
                KernelErrorCode::EffectConflict,
                "rewind idempotency_key reused with different parameters",
            ));
        }
        let status = get_actor(conn, &p.actor_id)?
            .map(|a| a.status)
            .unwrap_or(ActorStatus::Parked);
        return Ok(RewindActorOutcome {
            reply: ActorRewindReply {
                actor_id: p.actor_id,
                status,
                cp_seq: new_cp as CheckpointSeq,
                rewound_to_cp_seq: rewound_to as CheckpointSeq,
                head_entry_id,
                base_entry_id,
                journal_seq: jseq as JournalSeq,
            },
            deduplicated: true,
            evicted_active_lease: false,
        });
    }

    let fenced = load_actor_internal(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;
    let actor = &fenced.actor;

    if actor.kill_requested || actor.status.is_terminal() || actor.status == ActorStatus::Stopping {
        return Err(KernelError::new(
            KernelErrorCode::ActorTerminated,
            format!("actor {} is terminal or stopping", p.actor_id),
        ));
    }
    if actor.status == ActorStatus::Starting {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "cannot rewind while actor is starting",
        ));
    }
    if let Some(expected) = p.expected_checkpoint_seq
        && actor.latest_cp_seq != expected
    {
        return Err(KernelError::new(
            KernelErrorCode::CheckpointConflict,
            format!(
                "expected checkpoint {}, got {}",
                expected, actor.latest_cp_seq
            ),
        ));
    }
    if p.to_cp_seq > actor.latest_cp_seq {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!(
                "target checkpoint {} exceeds latest checkpoint {}",
                p.to_cp_seq, actor.latest_cp_seq
            ),
        ));
    }

    let unknown_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM effect_intents
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND status = 'UNKNOWN'",
            params![p.actor_id, fenced.timeline_gen as i64],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    if unknown_count > 0 {
        return Err(KernelError::new(
            KernelErrorCode::EffectUnknown,
            "cannot rewind actor with unresolved UNKNOWN effects",
        ));
    }

    let inflight_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM effect_intents
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND status IN ('INTENT', 'AWAITING_TRAP')",
            params![p.actor_id, fenced.timeline_gen as i64],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    if inflight_count > 0 {
        return Err(KernelError::new(
            KernelErrorCode::EffectConflict,
            "cannot rewind actor with in-flight effects; cancel the current turn first",
        ));
    }

    let open_traps: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM traps
             WHERE actor_id = ?1 AND status = 'OPEN' AND kind != ?2",
            params![p.actor_id, AUTO_WORKSPACE_APPLY_TRAP_KIND],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    if open_traps > 0 {
        return Err(KernelError::new(
            KernelErrorCode::EffectConflict,
            "cannot rewind actor with open traps",
        ));
    }

    let (head_entry_id, base_entry_id, encoding, control_state_bytes): (
        Option<String>,
        Option<String>,
        String,
        Vec<u8>,
    ) = if p.to_cp_seq == 0 {
        (None, None, "raw".to_string(), b"{}".to_vec())
    } else {
        conn.query_row(
            "SELECT head_entry_id, base_entry_id, encoding, control_state_bytes
             FROM checkpoints WHERE actor_id = ?1 AND cp_seq = ?2",
            params![p.actor_id, p.to_cp_seq as i64],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(db_err)?
        .ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!(
                    "checkpoint {} not found on actor {}",
                    p.to_cp_seq, p.actor_id
                ),
            )
        })?
    };

    let new_cp_seq = actor.latest_cp_seq + 1;
    let parent_cp_seq = if p.to_cp_seq > 0 {
        Some(p.to_cp_seq as i64)
    } else {
        None
    };

    conn.execute(
        "INSERT INTO checkpoints
            (actor_id, cp_seq, parent_cp_seq, head_entry_id, base_entry_id, encoding, control_state_bytes, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            p.actor_id,
            new_cp_seq as i64,
            parent_cp_seq,
            head_entry_id,
            base_entry_id,
            encoding,
            control_state_bytes,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    // Reject unacked channel messages, cancel unconsumed approved traps, and clear alarms from the discarded timeline.
    conn.execute(
        "UPDATE channel_messages SET stage = 'rejected'
         WHERE actor_id = ?1 AND stage IN ('persisted', 'delivered')",
        params![p.actor_id],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE traps SET status = 'CANCELLED', resolved_at_ms = ?2, resolved_by = 'kernel:rewind'
         WHERE actor_id = ?1 AND status = 'APPROVED' AND consumed_at_ms IS NULL AND kind != ?3",
        params![p.actor_id, p.now_ms, AUTO_WORKSPACE_APPLY_TRAP_KIND],
    )
    .map_err(db_err)?;
    conn.execute(
        "DELETE FROM actor_alarms WHERE actor_id = ?1",
        params![p.actor_id],
    )
    .map_err(db_err)?;

    let evicted_active_lease = actor.status == ActorStatus::Active;
    let next_epoch = if evicted_active_lease {
        actor.lease_epoch + 1
    } else {
        actor.lease_epoch
    };
    let next_timeline_gen = fenced.timeline_gen + 1;
    let next_status = if actor.status == ActorStatus::Created && p.to_cp_seq == 0 {
        ActorStatus::Created
    } else {
        ActorStatus::Parked
    };

    conn.execute(
        "UPDATE actors
         SET status = ?2,
             lease_epoch = ?3,
             lease_token_hash = NULL,
             lease_connection_id = NULL,
             lease_expires_at_ms = NULL,
             consecutive_failures = 0,
             committed_in_epoch = 0,
             latest_cp_seq = ?4,
             timeline_gen = ?5,
             wake_at_ms = NULL,
             pause_requested = 0,
             wait_traps_json = NULL,
             wait_actors_json = NULL,
             updated_at_ms = ?6
         WHERE actor_id = ?1",
        params![
            p.actor_id,
            next_status.as_str(),
            next_epoch as i64,
            new_cp_seq as i64,
            next_timeline_gen as i64,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    let jseq = append_journal(
        conn,
        &p.actor_id,
        next_epoch,
        event_types::CHECKPOINT_REWOUND,
        Some(&actor.root_correlation_id),
        None,
        &json!({
            "cp_seq": new_cp_seq,
            "rewound_to_cp_seq": p.to_cp_seq,
            "head_entry_id": head_entry_id,
            "base_entry_id": base_entry_id,
            "timeline_gen": next_timeline_gen,
        }),
        p.now_ms,
    )?;

    conn.execute(
        "INSERT INTO actor_rewinds
            (actor_id, idempotency_key, request_hash, new_cp_seq, rewound_to_cp_seq, head_entry_id, base_entry_id, journal_seq, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            p.actor_id,
            p.idempotency_key,
            req_hash,
            new_cp_seq as i64,
            p.to_cp_seq as i64,
            head_entry_id,
            base_entry_id,
            jseq as i64,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    Ok(RewindActorOutcome {
        reply: ActorRewindReply {
            actor_id: p.actor_id,
            status: next_status,
            cp_seq: new_cp_seq,
            rewound_to_cp_seq: p.to_cp_seq,
            head_entry_id,
            base_entry_id,
            journal_seq: jseq,
        },
        deduplicated: false,
        evicted_active_lease,
    })
}

/// Transaction A1: claim lease (ignores AWAITING_TRAP; converts dangling INTENT).
pub fn claim_lease(
    conn: &Connection,
    p: ClaimLeaseParams,
) -> Result<ClaimLeaseOutcome, KernelError> {
    let fenced = load_actor_internal(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;

    if fenced.actor.kill_requested || fenced.actor.status.is_terminal() {
        return Err(KernelError::new(
            KernelErrorCode::ActorTerminated,
            "cannot claim lease on terminal/killed actor",
        ));
    }
    if fenced.actor.pause_requested {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "cannot claim lease while actor is paused",
        ));
    }
    if !matches!(
        fenced.actor.status,
        ActorStatus::Created | ActorStatus::Parked
    ) {
        return Err(KernelError::new(
            KernelErrorCode::StaleEpoch,
            format!("actor status {:?} cannot claim lease", fenced.actor.status),
        ));
    }

    if wall_budget_elapsed(&fenced.actor, p.now_ms) {
        return Err(KernelError::new(
            KernelErrorCode::QuotaExceeded,
            "actor wall-time budget exhausted",
        ));
    }

    // Reconcile dangling INTENT rows (explicitly leaves AWAITING_TRAP untouched).
    let mut stmt = conn
        .prepare(
            "SELECT idempotency_key, side_effect, reserved_json
             FROM effect_intents
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND status = 'INTENT'",
        )
        .map_err(db_err)?;
    let dangling: Vec<(String, i64, String)> = stmt
        .query_map(params![p.actor_id, fenced.timeline_gen as i64], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(stmt);

    let mut reserved_usage = fenced.actor.reserved_usage.clone();
    for (key, side_effect, res_json) in dangling {
        if side_effect != 0 {
            conn.execute(
                "UPDATE effect_intents SET status = 'UNKNOWN', retryable = 0
                 WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
                params![p.actor_id, fenced.timeline_gen as i64, key],
            )
            .map_err(db_err)?;
            append_journal(
                conn,
                &p.actor_id,
                fenced.actor.lease_epoch,
                event_types::EFFECT_UNKNOWN,
                Some(&fenced.actor.root_correlation_id),
                None,
                &json!({ "idempotency_key": key, "reason": "lease_reclaimed_mid_intent" }),
                p.now_ms,
            )?;
        } else {
            let res: UsageTotals = from_json_str("effect reserved", &res_json)?;
            reserved_usage = reserved_usage.saturating_sub(&res);
            let zero_json = to_json_str("zero", &UsageTotals::default())?;
            conn.execute(
                "UPDATE effect_intents
                 SET status = 'INTERRUPTED_RETRYABLE', retryable = 1, reserved_json = ?4
                 WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
                params![p.actor_id, fenced.timeline_gen as i64, key, zero_json],
            )
            .map_err(db_err)?;
        }
    }

    let next_epoch = fenced.actor.lease_epoch + 1;
    let expires_at = p.now_ms + p.ttl_ms;
    let reserved_usage_json = to_json_str("reserved_usage", &reserved_usage)?;

    conn.execute(
        "UPDATE actors
         SET status = 'STARTING',
             lease_epoch = ?2,
             lease_token_hash = ?3,
             lease_connection_id = NULL,
             lease_expires_at_ms = ?4,
             committed_in_epoch = 0,
             wake_at_ms = NULL,
             reserved_usage_json = ?5,
             updated_at_ms = ?6
         WHERE actor_id = ?1",
        params![
            p.actor_id,
            next_epoch as i64,
            p.lease_token_hash,
            expires_at,
            reserved_usage_json,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    append_journal(
        conn,
        &p.actor_id,
        next_epoch,
        event_types::ACTOR_LEASE_GRANTED,
        Some(&fenced.actor.root_correlation_id),
        None,
        &json!({ "epoch": next_epoch, "lease_expires_at_ms": expires_at }),
        p.now_ms,
    )?;

    Ok(ClaimLeaseOutcome {
        epoch: next_epoch,
        lease_expires_at_ms: expires_at,
    })
}

/// Transaction A2: `hello()` handshake burns one-time `lease_token_hash` and binds `connection_id`.
pub fn accept_hello(
    conn: &Connection,
    p: AcceptHelloParams,
) -> Result<AcceptHelloOutcome, KernelError> {
    struct HelloRow {
        status: String,
        epoch: i64,
        token_hash: Option<String>,
        expires_at: Option<i64>,
        corr: String,
    }
    let row = conn
        .query_row(
            "SELECT status, lease_epoch, lease_token_hash, lease_expires_at_ms, root_correlation_id
             FROM actors WHERE actor_id = ?1",
            params![p.actor_id],
            |r| {
                Ok(HelloRow {
                    status: r.get(0)?,
                    epoch: r.get(1)?,
                    token_hash: r.get(2)?,
                    expires_at: r.get(3)?,
                    corr: r.get(4)?,
                })
            },
        )
        .optional()
        .map_err(db_err)?;

    let HelloRow {
        status: status_s,
        epoch: epoch_i,
        token_hash,
        expires_at: exp_opt,
        corr,
    } = row.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;

    if status_s != "STARTING" {
        return Err(KernelError::new(
            KernelErrorCode::Unauthorized,
            format!("actor is not STARTING (status={status_s})"),
        ));
    }
    if token_hash.as_deref() != Some(p.lease_token_hash.as_str()) {
        return Err(KernelError::new(
            KernelErrorCode::Unauthorized,
            "invalid or already-consumed lease_token",
        ));
    }
    match exp_opt {
        Some(exp) if exp > p.now_ms => {}
        _ => {
            return Err(KernelError::new(
                KernelErrorCode::LeaseExpired,
                "lease expired before hello handshake",
            ));
        }
    }

    let expires_at = p.now_ms + p.ttl_ms;
    let epoch = epoch_i as LeaseEpoch;
    conn.execute(
        "UPDATE actors
         SET status = 'ACTIVE',
             lease_token_hash = NULL,
             lease_connection_id = ?2,
             lease_expires_at_ms = ?3,
             updated_at_ms = ?4
         WHERE actor_id = ?1",
        params![p.actor_id, p.connection_id, expires_at, p.now_ms],
    )
    .map_err(db_err)?;

    append_journal(
        conn,
        &p.actor_id,
        epoch,
        event_types::ACTOR_ACTIVE,
        Some(&corr),
        None,
        &json!({ "connection_id": p.connection_id }),
        p.now_ms,
    )?;

    let has_read_byte_budget = budget_ancestors(conn, &p.actor_id)?
        .into_iter()
        .any(|actor| actor.budget.max_read_bytes.is_some());

    Ok(AcceptHelloOutcome {
        epoch,
        lease_expires_at_ms: expires_at,
        has_read_byte_budget,
    })
}

pub fn heartbeat(
    conn: &Connection,
    fence: &LeaseFence,
    ttl_ms: i64,
) -> Result<TimestampMs, KernelError> {
    verify_lease_fence(conn, fence)?;
    let new_exp = fence.now_ms + ttl_ms;
    conn.execute(
        "UPDATE actors SET lease_expires_at_ms = ?2, updated_at_ms = ?3 WHERE actor_id = ?1",
        params![fence.actor_id, new_exp, fence.now_ms],
    )
    .map_err(db_err)?;
    Ok(new_exp)
}

/// Cascades `KILL` across all non-terminal `CascadeKill` descendants atomically.
fn terminalize(
    conn: &Connection,
    actor: &ActorRecord,
    status: ActorStatus,
    reason: &JsonValue,
    now_ms: TimestampMs,
) -> Result<JournalSeq, KernelError> {
    conn.execute(
        "UPDATE actors SET status = ?2, kill_requested = 1, lease_token_hash = NULL,
            lease_connection_id = NULL, lease_expires_at_ms = NULL, wake_at_ms = NULL,
            wait_traps_json = NULL, wait_actors_json = NULL, updated_at_ms = ?3
         WHERE actor_id = ?1",
        params![actor.actor_id, status.as_str(), now_ms],
    )
    .map_err(db_err)?;
    conn.execute(
        "DELETE FROM actor_alarms WHERE actor_id = ?1",
        [&actor.actor_id],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE traps SET status = 'CANCELLED', resolved_at_ms = ?2, resolved_by = 'kernel'
         WHERE actor_id = ?1 AND status IN ('OPEN', 'APPROVED') AND consumed_at_ms IS NULL
           AND kind != ?3",
        params![actor.actor_id, now_ms, AUTO_WORKSPACE_APPLY_TRAP_KIND],
    )
    .map_err(db_err)?;
    let zero = to_json_str("empty usage", &UsageTotals::default())?;
    conn.execute(
        "UPDATE effect_intents
         SET status = CASE WHEN status = 'INTENT' AND side_effect = 1 THEN 'UNKNOWN' ELSE 'CANCELLED' END,
             reserved_json = CASE WHEN status = 'INTENT' AND side_effect = 1 THEN reserved_json ELSE ?2 END,
             retryable = 0, settled_at_ms = ?3
         WHERE actor_id = ?1 AND status IN ('INTENT', 'AWAITING_TRAP')",
        params![actor.actor_id, zero, now_ms],
    ).map_err(db_err)?;
    let mut stmt = conn
        .prepare(
            "SELECT reserved_json FROM effect_intents WHERE actor_id = ?1 AND status = 'UNKNOWN'",
        )
        .map_err(db_err)?;
    let mut reserved = UsageTotals::default();
    for value in stmt
        .query_map([&actor.actor_id], |r| r.get::<_, String>(0))
        .map_err(db_err)?
    {
        reserved = reserved.saturating_add(&from_json_str(
            "unknown effect reserve",
            &value.map_err(db_err)?,
        )?);
    }
    conn.execute(
        "UPDATE actors SET reserved_usage_json = ?2 WHERE actor_id = ?1",
        params![actor.actor_id, to_json_str("unresolved usage", &reserved)?],
    )
    .map_err(db_err)?;
    conn.execute(
        "INSERT OR IGNORE INTO actor_cleanup VALUES (?1)",
        [&actor.actor_id],
    )
    .map_err(db_err)?;
    append_journal(
        conn,
        &actor.actor_id,
        actor.lease_epoch,
        if status == ActorStatus::Failed {
            event_types::ACTOR_FAILED
        } else {
            event_types::ACTOR_TERMINATED
        },
        Some(&actor.root_correlation_id),
        None,
        reason,
        now_ms,
    )
}

fn cascade_kill_descendants(
    conn: &Connection,
    root_actor_id: &str,
    now_ms: TimestampMs,
) -> Result<Vec<ActorId>, KernelError> {
    let mut stmt = conn
        .prepare(
            "WITH RECURSIVE sub(actor_id) AS (
            SELECT actor_id FROM actors WHERE parent_actor_id = ?1
            UNION ALL SELECT a.actor_id FROM actors a JOIN sub s ON a.parent_actor_id = s.actor_id
         ) SELECT sub.actor_id FROM sub JOIN actors a USING (actor_id)
           WHERE a.status NOT IN ('TERMINATED', 'FAILED')",
        )
        .map_err(db_err)?;
    let targets = stmt
        .query_map([root_actor_id], |r| r.get::<_, String>(0))
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;
    for id in &targets {
        if let Some(actor) = get_actor(conn, id)? {
            terminalize(
                conn,
                &actor,
                ActorStatus::Terminated,
                &json!({ "reason": "parent_cascade_kill", "root_actor_id": root_actor_id }),
                now_ms,
            )?;
        }
    }
    Ok(targets)
}

fn subtree_usage(
    conn: &Connection,
    root: &str,
) -> Result<(UsageTotals, UsageTotals, u64), KernelError> {
    let mut stmt = conn
        .prepare_cached(
            "WITH RECURSIVE tree(actor_id) AS (
           SELECT ?1 UNION ALL SELECT a.actor_id FROM actors a JOIN tree t ON a.parent_actor_id = t.actor_id
         ) SELECT usage_json, reserved_usage_json,
             MAX(0, latest_cp_seq - (fork_source_actor_id IS NOT NULL) - timeline_gen)
           FROM tree JOIN actors USING (actor_id)",
    ).map_err(db_err)?;
    let rows = stmt
        .query_map([root], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, u64>(2)?,
            ))
        })
        .map_err(db_err)?;
    let mut usage = UsageTotals::default();
    let mut reserved = UsageTotals::default();
    let mut steps = 0_u64;
    for row in rows {
        let (u, r, cp) = row.map_err(db_err)?;
        usage = usage.saturating_add(&from_json_str("subtree usage", &u)?);
        reserved = reserved.saturating_add(&from_json_str("subtree reserve", &r)?);
        steps = steps.saturating_add(cp);
    }
    Ok((usage, reserved, steps))
}

fn budget_ancestors(conn: &Connection, id: &str) -> Result<Vec<ActorRecord>, KernelError> {
    let mut actors = Vec::new();
    let mut current = get_actor(conn, id)?;
    while let Some(actor) = current {
        current = match &actor.parent_actor_id {
            Some(parent) => get_actor(conn, parent)?,
            None => None,
        };
        actors.push(actor);
    }
    Ok(actors)
}

fn wall_budget_elapsed(actor: &ActorRecord, now_ms: TimestampMs) -> bool {
    actor
        .budget
        .max_wall_time_ms
        .is_some_and(|limit| now_ms.saturating_sub(actor.created_at_ms).max(0) as u64 >= limit)
}

fn exhausted_budget(
    usage: &UsageTotals,
    steps: u64,
    elapsed_ms: u64,
    budget: &duya_protocol::BudgetSpec,
) -> Option<&'static str> {
    [
        ("max_steps", budget.max_steps, steps),
        ("max_wall_time_ms", budget.max_wall_time_ms, elapsed_ms),
        (
            "max_input_tokens",
            budget.max_input_tokens,
            usage.input_tokens,
        ),
        (
            "max_output_tokens",
            budget.max_output_tokens,
            usage.output_tokens,
        ),
        ("max_invocations", budget.max_invocations, usage.invocations),
        ("max_read_bytes", budget.max_read_bytes, usage.read_bytes),
        (
            "max_cost_micros_usd",
            budget.max_cost_micros_usd,
            usage.cost_micros_usd,
        ),
    ]
    .into_iter()
    .find_map(|(field, max, used)| max.filter(|max| used >= *max).map(|_| field))
}

fn terminate_exhausted(
    conn: &Connection,
    actor: &ActorRecord,
    field: &str,
    now_ms: TimestampMs,
) -> Result<(), KernelError> {
    append_journal(
        conn,
        &actor.actor_id,
        actor.lease_epoch,
        event_types::BUDGET_EXHAUSTED,
        Some(&actor.root_correlation_id),
        None,
        &json!({ "field": field }),
        now_ms,
    )?;
    let seq = terminalize(
        conn,
        actor,
        ActorStatus::Terminated,
        &json!({ "reason": "budget_exhausted", "field": field }),
        now_ms,
    )?;
    cascade_kill_descendants(conn, &actor.actor_id, now_ms)?;
    notify_parent_child_exited(conn, actor, ActorStatus::Terminated, seq, now_ms)
}

fn enforce_actor_budgets(
    conn: &Connection,
    id: &str,
    now_ms: TimestampMs,
) -> Result<(), KernelError> {
    let actors = budget_ancestors(conn, id)?;
    for actor in actors.into_iter().rev() {
        if actor.status.is_terminal() || actor.budget == duya_protocol::BudgetSpec::default() {
            continue;
        }
        let (usage, _, steps) = subtree_usage(conn, &actor.actor_id)?;
        let elapsed = now_ms.saturating_sub(actor.created_at_ms).max(0) as u64;
        if let Some(field) = exhausted_budget(&usage, steps, elapsed, &actor.budget) {
            // An exhausted ancestor has already covered this actor's subtree.
            return terminate_exhausted(conn, &actor, field, now_ms);
        }
    }
    Ok(())
}

pub fn has_reapable_actors(conn: &Connection, now_ms: TimestampMs) -> Result<bool, KernelError> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM actors
                WHERE status NOT IN ('TERMINATED', 'FAILED')
                  AND (kill_requested OR (
                      json_extract(budget_json, '$.max_wall_time_ms') IS NOT NULL
                      AND ?1 - created_at_ms >= json_extract(budget_json, '$.max_wall_time_ms')
                  ))
            ) OR EXISTS(SELECT 1 FROM actor_cleanup)",
        )
        .map_err(db_err)?;
    stmt.query_row([now_ms], |r| r.get(0)).map_err(db_err)
}

pub fn reap_actors(conn: &Connection, now_ms: TimestampMs) -> Result<Vec<ActorId>, KernelError> {
    let mut stmt = conn
        .prepare(
            "SELECT actor_id FROM actors WHERE status NOT IN ('TERMINATED', 'FAILED')
         AND (kill_requested OR (
            json_extract(budget_json, '$.max_wall_time_ms') IS NOT NULL
            AND ?1 - created_at_ms >= json_extract(budget_json, '$.max_wall_time_ms')
         )) ORDER BY created_at_ms, actor_id",
        )
        .map_err(db_err)?;
    let ids = stmt
        .query_map([now_ms], |r| r.get::<_, String>(0))
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;
    for id in ids {
        let Some(actor) = get_actor(conn, &id)? else {
            continue;
        };
        if actor.status.is_terminal() {
            continue;
        }
        if actor.kill_requested {
            let seq = terminalize(
                conn,
                &actor,
                ActorStatus::Terminated,
                &json!({ "reason": "kill_requested" }),
                now_ms,
            )?;
            cascade_kill_descendants(conn, &id, now_ms)?;
            notify_parent_child_exited(conn, &actor, ActorStatus::Terminated, seq, now_ms)?;
        } else {
            enforce_actor_budgets(conn, &id, now_ms)?;
        }
    }
    let mut stmt = conn
        .prepare("SELECT actor_id FROM actor_cleanup")
        .map_err(db_err)?;
    stmt.query_map([], |r| r.get(0))
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)
}

pub fn complete_actor_cleanup(conn: &Connection, id: &str) -> Result<(), KernelError> {
    conn.execute("DELETE FROM actor_cleanup WHERE actor_id = ?1", [id])
        .map_err(db_err)?;
    Ok(())
}

fn notify_parent_child_exited(
    conn: &Connection,
    child: &ActorRecord,
    final_status: ActorStatus,
    child_journal_seq: JournalSeq,
    now_ms: TimestampMs,
) -> Result<(), KernelError> {
    deliver_child_exit(conn, child, final_status, child_journal_seq, now_ms, None)
}

fn deliver_child_exit(
    conn: &Connection,
    child: &ActorRecord,
    final_status: ActorStatus,
    child_journal_seq: JournalSeq,
    now_ms: TimestampMs,
    result: Option<&JsonValue>,
) -> Result<(), KernelError> {
    let Some(parent_id) = &child.parent_actor_id else {
        return Ok(());
    };
    let Some(parent) = get_actor(conn, parent_id)? else {
        return Ok(());
    };
    if parent.status.is_terminal() || parent.kill_requested {
        return Ok(());
    }

    let waiting = conn
        .query_row(
            "SELECT wait_actors_json FROM actors WHERE actor_id = ?1",
            [parent_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .map_err(db_err)?;
    let correlation_id = waiting
        .as_deref()
        .map(|data| from_json_str::<ActorWaitBarrier>("actor wait barrier", data))
        .transpose()?
        .filter(|barrier| barrier.child_actor_ids.contains(&child.actor_id))
        .map_or_else(
            || child.root_correlation_id.clone(),
            |barrier| barrier.correlation_id,
        );
    let checkpoint =
        get_actor(conn, &child.actor_id)?.map_or(child.latest_cp_seq, |row| row.latest_cp_seq);
    let causation = format!("{}:{child_journal_seq}", child.actor_id);
    let mut payload = json!({
        "kind": "child_exited",
        "child_actor_id": child.actor_id,
        "status": final_status,
        "cp_seq": checkpoint,
    });
    if let Some(result) = result {
        payload["result"] = result.clone();
    }
    let _ = admit_message(
        conn,
        AdmitMessageParams {
            actor_id: parent_id.clone(),
            idempotency_key: format!("child_exited:{}", child.actor_id),
            priority: MessagePriority::Control,
            sender: SenderIdentity {
                kind: SenderKind::System,
                id: "kernel".into(),
            },
            correlation_id: Some(correlation_id),
            causation_ref: Some(causation),
            payload,
            now_ms,
        },
    )?;

    if final_status == ActorStatus::Failed
        && child.supervision.on_child_failure == duya_protocol::ChildFailurePolicy::FailParent
    {
        let seq = terminalize(
            conn,
            &parent,
            ActorStatus::Failed,
            &json!({ "reason": "child_failed", "child_actor_id": child.actor_id }),
            now_ms,
        )?;
        cascade_kill_descendants(conn, parent_id, now_ms)?;
        notify_parent_child_exited(conn, &parent, ActorStatus::Failed, seq, now_ms)?;
    }

    Ok(())
}

/// Transaction A3: crash/timeout/lease-expiry recovery with exponential backoff.
pub fn handle_crash(
    conn: &Connection,
    p: HandleCrashParams,
) -> Result<HandleCrashOutcome, KernelError> {
    let fenced = load_actor_internal(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;

    if fenced.actor.lease_epoch != p.expected_epoch
        || !matches!(
            fenced.actor.status,
            ActorStatus::Starting | ActorStatus::Active
        )
    {
        return Ok(HandleCrashOutcome {
            status: fenced.actor.status,
            consecutive_failures: fenced.actor.consecutive_failures,
            wake_at_ms: fenced.actor.wake_at_ms,
            cascaded_actor_ids: Vec::new(),
        });
    }

    let failures = fenced.actor.consecutive_failures + 1;
    if failures >= fenced.actor.max_consecutive_failures {
        conn.execute(
            "UPDATE actors SET consecutive_failures = ?2 WHERE actor_id = ?1",
            params![p.actor_id, failures],
        )
        .map_err(db_err)?;
        let jseq = terminalize(
            conn,
            &fenced.actor,
            ActorStatus::Failed,
            &json!({ "consecutive_failures": failures, "reason": p.reason }),
            p.now_ms,
        )?;
        let cascaded = cascade_kill_descendants(conn, &p.actor_id, p.now_ms)?;
        notify_parent_child_exited(conn, &fenced.actor, ActorStatus::Failed, jseq, p.now_ms)?;

        Ok(HandleCrashOutcome {
            status: ActorStatus::Failed,
            consecutive_failures: failures,
            wake_at_ms: None,
            cascaded_actor_ids: cascaded,
        })
    } else {
        let backoff = compute_crash_backoff_ms(failures);
        let wake_at = p.now_ms + backoff;
        conn.execute(
            "UPDATE actors
             SET status = 'PARKED',
                 consecutive_failures = ?2,
                 lease_token_hash = NULL,
                 lease_connection_id = NULL,
                 lease_expires_at_ms = NULL,
                 wake_at_ms = ?3,
                 updated_at_ms = ?4
             WHERE actor_id = ?1",
            params![p.actor_id, failures as i64, wake_at, p.now_ms],
        )
        .map_err(db_err)?;

        append_journal(
            conn,
            &p.actor_id,
            p.expected_epoch,
            event_types::ACTOR_CRASH_BACKOFF,
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({
                "consecutive_failures": failures,
                "backoff_ms": backoff,
                "wake_at_ms": wake_at,
                "reason": p.reason
            }),
            p.now_ms,
        )?;

        Ok(HandleCrashOutcome {
            status: ActorStatus::Parked,
            consecutive_failures: failures,
            wake_at_ms: Some(wake_at),
            cascaded_actor_ids: Vec::new(),
        })
    }
}

pub fn actor_grants(
    conn: &Connection,
    fence: &LeaseFence,
) -> Result<Vec<CapabilityGrant>, KernelError> {
    verify_lease_fence(conn, fence)?;
    Ok(list_grants(conn, &fence.actor_id)?
        .into_iter()
        .filter(|grant| {
            grant.revoked_at_ms.is_none()
                && grant
                    .expires_at_ms
                    .is_none_or(|expiry| expiry > fence.now_ms)
        })
        .collect())
}

pub fn send_actor_message(
    conn: &Connection,
    fence: &LeaseFence,
    request: SyscallSendRequest,
) -> Result<AdmitMessageOutcome, KernelError> {
    let caller = verify_lease_fence(conn, fence)?.actor;
    if request.idempotency_key.starts_with("init:") {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "reserved child launch idempotency key",
        ));
    }
    if request
        .correlation_id
        .as_ref()
        .is_some_and(|id| id.is_empty() || id.len() > 256)
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "invalid message correlation id",
        ));
    }
    let grants = list_grants(conn, &caller.actor_id)?;
    let target = format!("/actors/{}", request.target_actor_id);
    if !matches!(
        evaluate_capability(
            &grants,
            &target,
            "send",
            &kernel_core::capability::ConstraintCheckContext::default(),
            fence.now_ms
        ),
        kernel_core::CapabilityDecision::Allow { .. }
    ) {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            format!("actor lacks {target}:send permission"),
        ));
    }
    admit_message(
        conn,
        AdmitMessageParams {
            actor_id: request.target_actor_id,
            idempotency_key: request.idempotency_key,
            priority: request.priority.unwrap_or(MessagePriority::Normal),
            sender: SenderIdentity {
                kind: SenderKind::Actor,
                id: caller.actor_id.clone(),
            },
            correlation_id: request.correlation_id.or(Some(caller.root_correlation_id)),
            causation_ref: Some(format!("{}:{}", caller.actor_id, caller.last_journal_seq)),
            payload: request.payload,
            now_ms: fence.now_ms,
        },
    )
}

/// Keep the bounded durable marker and the launch reply inseparable. If the
/// daemon goes away after this commit, recovery reports unknown, not a retry.
pub fn start_process_job(
    conn: &Connection,
    job_id: &str,
    detached: bool,
    launch: SettleEffectParams,
) -> Result<(), KernelError> {
    const MAX_JOBS_PER_ACTOR: i64 = 4;
    const MAX_JOBS_PER_DAEMON: i64 = 32;
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM process_jobs WHERE finished_at_ms IS NULL",
            [],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    let owned: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM process_jobs WHERE actor_id = ?1 AND finished_at_ms IS NULL",
            [&launch.fence.actor_id],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    if owned >= MAX_JOBS_PER_ACTOR || total >= MAX_JOBS_PER_DAEMON {
        return Err(KernelError::new(
            KernelErrorCode::QuotaExceeded,
            "background process job limit reached",
        ));
    }
    conn.execute(
        "INSERT INTO process_jobs(job_id, actor_id, detached) VALUES (?1, ?2, ?3)",
        params![job_id, launch.fence.actor_id, detached],
    )
    .map_err(db_err)?;
    settle_effect(conn, launch)?;
    Ok(())
}

pub fn process_job(
    conn: &Connection,
    actor_id: &str,
    job_id: &str,
) -> Result<Option<kernel_core::ProcessJobState>, KernelError> {
    let row = conn
        .query_row(
            "SELECT detached, outcome_json FROM process_jobs WHERE actor_id = ?1 AND job_id = ?2",
            params![actor_id, job_id],
            |r| Ok((r.get::<_, bool>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    row.map(|(detached, outcome)| {
        Ok(kernel_core::ProcessJobState {
            detached,
            outcome: outcome
                .as_deref()
                .map(|text| from_json_str("process job outcome", text))
                .transpose()?,
        })
    })
    .transpose()
}

pub fn detach_process_job(
    conn: &Connection,
    actor_id: &str,
    job_id: &str,
) -> Result<Option<kernel_core::ProcessJobState>, KernelError> {
    conn.execute(
        "UPDATE process_jobs SET detached = 1 WHERE actor_id = ?1 AND job_id = ?2 AND finished_at_ms IS NULL",
        params![actor_id, job_id],
    ).map_err(db_err)?;
    process_job(conn, actor_id, job_id)
}

pub fn finish_process_job(
    conn: &Connection,
    job_id: &str,
    outcome: JsonValue,
    now_ms: TimestampMs,
) -> Result<Option<(ActorId, AdmitMessageOutcome)>, KernelError> {
    const MAX_FINISHED_JOBS: i64 = 256;
    let Some(actor_id): Option<String> = conn
        .query_row(
            "UPDATE process_jobs SET finished_at_ms = ?2, outcome_json = ?3
         WHERE job_id = ?1 AND finished_at_ms IS NULL RETURNING actor_id",
            params![
                job_id,
                now_ms,
                to_json_str("process job outcome", &outcome)?
            ],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?
    else {
        return Ok(None);
    };
    conn.execute(
        "DELETE FROM process_jobs WHERE job_id IN (
           SELECT job_id FROM process_jobs WHERE finished_at_ms IS NOT NULL
           ORDER BY finished_at_ms DESC, job_id DESC LIMIT -1 OFFSET ?1
         )",
        [MAX_FINISHED_JOBS],
    )
    .map_err(db_err)?;
    let Some(actor) = get_actor(conn, &actor_id)? else {
        return Ok(None);
    };
    if actor.status.is_terminal() || actor.kill_requested {
        return Ok(None);
    }
    let mut payload = outcome;
    payload["kind"] = json!("process_job_exited");
    payload["job_id"] = json!(job_id);
    let admitted = admit_message(
        conn,
        AdmitMessageParams {
            actor_id: actor_id.clone(),
            idempotency_key: format!("process_job_exited:{job_id}"),
            priority: MessagePriority::Control,
            sender: SenderIdentity {
                kind: SenderKind::System,
                id: "kernel".into(),
            },
            correlation_id: None,
            causation_ref: None,
            payload,
            now_ms,
        },
    )?;
    Ok(Some((actor_id, admitted)))
}

pub fn recover_process_jobs(conn: &Connection, now_ms: TimestampMs) -> Result<(), KernelError> {
    let job_ids = {
        let mut stmt = conn
            .prepare("SELECT job_id FROM process_jobs WHERE finished_at_ms IS NULL ORDER BY job_id")
            .map_err(db_err)?;
        stmt.query_map([], |r| r.get::<_, String>(0))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?
    };
    for job_id in job_ids {
        finish_process_job(
            conn,
            &job_id,
            json!({
                "status": "unknown",
                "error": "Kernel restarted before recording the outcome; command was not restarted",
                "truncated": true,
            }),
            now_ms,
        )?;
    }
    Ok(())
}

/// Transaction B1: unified idempotent channel admission.
pub fn admit_message(
    conn: &Connection,
    p: AdmitMessageParams,
) -> Result<AdmitMessageOutcome, KernelError> {
    if (p.sender.kind != SenderKind::System
        && (p.idempotency_key.starts_with("child_exited:")
            || p.idempotency_key.starts_with("signal_cancel:")
            || p.idempotency_key.starts_with("process_job_exited:")))
        || (p.sender.kind == SenderKind::Client && p.idempotency_key.starts_with("init:"))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "reserved mailbox idempotency key",
        ));
    }
    if let Some((seq_i, stage_s)) = conn
        .query_row(
            "SELECT seq, stage FROM channel_messages WHERE actor_id = ?1 AND idempotency_key = ?2",
            params![p.actor_id, p.idempotency_key],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_err)?
    {
        let stage = MessageStage::from_db_str(&stage_s).unwrap_or(MessageStage::Persisted);
        return Ok(AdmitMessageOutcome {
            seq: seq_i as ChannelSeq,
            stage,
            deduplicated: true,
            should_wake: false,
            is_steer: false,
        });
    }

    let actor = get_actor(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;

    if actor.status.is_terminal() || actor.kill_requested {
        return Err(KernelError::new(
            KernelErrorCode::ActorTerminated,
            format!("actor {} is terminal", p.actor_id),
        ));
    }

    let next_seq: i64 = conn
        .query_row(
            "UPDATE actors SET last_channel_seq = last_channel_seq + 1, updated_at_ms = ?2
             WHERE actor_id = ?1 RETURNING last_channel_seq",
            params![p.actor_id, p.now_ms],
            |r| r.get(0),
        )
        .map_err(db_err)?;

    let corr = p
        .correlation_id
        .unwrap_or_else(|| actor.root_correlation_id.clone());
    let payload_json = to_json_str("channel payload", &p.payload)?;

    conn.execute(
        "INSERT INTO channel_messages
            (actor_id, seq, idempotency_key, priority, sender_kind, sender_id,
             correlation_id, causation_ref, payload_json, stage, delivered_epoch, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'persisted', NULL, ?10)",
        params![
            p.actor_id,
            next_seq,
            p.idempotency_key,
            p.priority.as_str(),
            p.sender.kind.as_str(),
            p.sender.id,
            corr,
            p.causation_ref,
            payload_json,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    append_journal(
        conn,
        &p.actor_id,
        actor.lease_epoch,
        event_types::MSG_ADMITTED,
        Some(&corr),
        p.causation_ref.as_deref(),
        &json!({
            "seq": next_seq,
            "priority": p.priority,
            "sender": p.sender,
            "idempotency_key": p.idempotency_key,
        }),
        p.now_ms,
    )?;

    let wait_json: Option<String> = conn
        .query_row(
            "SELECT wait_actors_json FROM actors WHERE actor_id = ?1",
            [&p.actor_id],
            |row| row.get(0),
        )
        .map_err(db_err)?;
    let awaited_child = wait_json
        .as_deref()
        .map(|json| from_json_str::<ActorWaitBarrier>("actor wait barrier", json))
        .transpose()?
        .is_some_and(|barrier| {
            (p.sender.kind == SenderKind::Actor && barrier.child_actor_ids.contains(&p.sender.id))
                || (p.sender.kind == SenderKind::System
                    && barrier
                        .child_actor_ids
                        .iter()
                        .any(|id| p.idempotency_key == format!("child_exited:{id}")))
        });

    // Expected child receipts belong to the barrier; unrelated user messages may preempt it.
    if p.priority != MessagePriority::Control && !awaited_child {
        conn.execute(
            "UPDATE actors SET wait_traps_json = NULL, wait_actors_json = NULL WHERE actor_id = ?1",
            params![p.actor_id],
        )
        .map_err(db_err)?;
    }

    let should_wake = matches!(actor.status, ActorStatus::Created | ActorStatus::Parked)
        && !actor.pause_requested
        && (!awaited_child || !due_wake_actors(conn, p.now_ms, Some(&p.actor_id))?.is_empty());
    Ok(AdmitMessageOutcome {
        seq: next_seq as ChannelSeq,
        stage: MessageStage::Persisted,
        deduplicated: false,
        should_wake,
        is_steer: p.priority == MessagePriority::Steer,
    })
}

fn row_to_channel_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<ChannelMessage> {
    let prio_s: String = r.get(3)?;
    let skind_s: String = r.get(4)?;
    let payload_s: String = r.get(8)?;
    let stage_s: String = r.get(9)?;
    let del_ep: Option<i64> = r.get(10)?;
    Ok(ChannelMessage {
        actor_id: r.get(0)?,
        seq: r.get::<_, i64>(1)? as ChannelSeq,
        idempotency_key: r.get(2)?,
        priority: MessagePriority::from_db_str(&prio_s).unwrap_or(MessagePriority::Normal),
        sender: SenderIdentity {
            kind: SenderKind::from_db_str(&skind_s).unwrap_or(SenderKind::System),
            id: r.get(5)?,
        },
        correlation_id: r.get(6)?,
        causation_ref: r.get(7)?,
        payload: serde_json::from_str(&payload_s).unwrap_or(JsonValue::Null),
        stage: MessageStage::from_db_str(&stage_s).unwrap_or(MessageStage::Persisted),
        delivered_epoch: del_ep.map(|v| v as LeaseEpoch),
        created_at_ms: r.get(11)?,
        acked_at_ms: r.get(12)?,
    })
}

pub fn has_pending_deliverable_message(
    conn: &Connection,
    fence: &LeaseFence,
) -> Result<bool, KernelError> {
    verify_lease_fence(conn, fence)?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM channel_messages
                WHERE actor_id = ?1
                  AND priority IN ('control', 'normal')
                  AND (stage = 'persisted' OR (stage = 'delivered' AND COALESCE(delivered_epoch, 0) < ?2))
            )",
        )
        .map_err(db_err)?;
    stmt.query_row(params![fence.actor_id, fence.epoch as i64], |r| r.get(0))
        .map_err(db_err)
}

pub fn deliver_next_message(
    conn: &Connection,
    fence: &LeaseFence,
) -> Result<Option<ChannelMessage>, KernelError> {
    verify_lease_fence(conn, fence)?;

    let msg = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT actor_id, seq, idempotency_key, priority, sender_kind, sender_id,
                        correlation_id, causation_ref, payload_json, stage, delivered_epoch,
                        created_at_ms, acked_at_ms
                 FROM channel_messages
                 WHERE actor_id = ?1
                   AND priority IN ('control', 'normal')
                   AND (stage = 'persisted' OR (stage = 'delivered' AND COALESCE(delivered_epoch, 0) < ?2))
                 ORDER BY CASE priority WHEN 'control' THEN 0 ELSE 1 END ASC, seq ASC
                 LIMIT 1",
            )
            .map_err(db_err)?;
        stmt.query_row(
            params![fence.actor_id, fence.epoch as i64],
            row_to_channel_message,
        )
        .optional()
        .map_err(db_err)?
    };

    let Some(mut msg) = msg else {
        return Ok(None);
    };

    {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE channel_messages
                 SET stage = 'delivered', delivered_epoch = ?3
                 WHERE actor_id = ?1 AND seq = ?2",
            )
            .map_err(db_err)?;
        stmt.execute(params![fence.actor_id, msg.seq as i64, fence.epoch as i64])
            .map_err(db_err)?;
    }

    msg.stage = MessageStage::Delivered;
    msg.delivered_epoch = Some(fence.epoch);
    Ok(Some(msg))
}

pub fn has_pending_steer_messages(
    conn: &Connection,
    fence: &LeaseFence,
    limit: u32,
) -> Result<bool, KernelError> {
    verify_lease_fence(conn, fence)?;
    if limit == 0 {
        return Ok(false);
    }
    let mut stmt = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM channel_messages
                WHERE actor_id = ?1
                  AND priority = 'steer'
                  AND (stage = 'persisted' OR (stage = 'delivered' AND COALESCE(delivered_epoch, 0) < ?2))
            )",
        )
        .map_err(db_err)?;
    stmt.query_row(params![fence.actor_id, fence.epoch as i64], |r| r.get(0))
        .map_err(db_err)
}

pub fn poll_steer(
    conn: &Connection,
    fence: &LeaseFence,
    limit: u32,
) -> Result<Vec<ChannelMessage>, KernelError> {
    verify_lease_fence(conn, fence)?;

    let mut msgs: Vec<ChannelMessage> = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT actor_id, seq, idempotency_key, priority, sender_kind, sender_id,
                        correlation_id, causation_ref, payload_json, stage, delivered_epoch,
                        created_at_ms, acked_at_ms
                 FROM channel_messages
                 WHERE actor_id = ?1
                   AND priority = 'steer'
                   AND (stage = 'persisted' OR (stage = 'delivered' AND COALESCE(delivered_epoch, 0) < ?2))
                 ORDER BY seq ASC
                 LIMIT ?3",
            )
            .map_err(db_err)?;
        stmt.query_map(
            params![fence.actor_id, fence.epoch as i64, limit as i64],
            row_to_channel_message,
        )
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?
    };

    if !msgs.is_empty() {
        let mut update_stmt = conn
            .prepare_cached(
                "UPDATE channel_messages
                 SET stage = 'delivered', delivered_epoch = ?3
                 WHERE actor_id = ?1 AND seq = ?2",
            )
            .map_err(db_err)?;
        for m in &mut msgs {
            update_stmt
                .execute(params![fence.actor_id, m.seq as i64, fence.epoch as i64])
                .map_err(db_err)?;
            m.stage = MessageStage::Delivered;
            m.delivered_epoch = Some(fence.epoch);
        }
    }

    Ok(msgs)
}

fn load_effect(
    conn: &Connection,
    actor_id: &str,
    timeline_gen: u64,
    idempotency_key: &str,
) -> Result<Option<EffectIntentRecord>, KernelError> {
    let row = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT actor_id, idempotency_key, intent_epoch, attempt_count, resource, action,
                        side_effect, request_hash, status, retryable, reserved_json,
                        result_encoding, result_bytes, error_json, usage_json, reconciled_by,
                        created_at_ms, settled_at_ms, reconciled_at_ms
                 FROM effect_intents WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
            )
            .map_err(db_err)?;
        stmt.query_row(
            params![actor_id, timeline_gen as i64, idempotency_key],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, i64>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, Option<Vec<u8>>>(12)?,
                    r.get::<_, Option<String>>(13)?,
                    r.get::<_, Option<String>>(14)?,
                    r.get::<_, Option<String>>(15)?,
                    r.get::<_, i64>(16)?,
                    r.get::<_, Option<i64>>(17)?,
                    r.get::<_, Option<i64>>(18)?,
                ))
            },
        )
        .optional()
        .map_err(db_err)?
    };

    let Some(t) = row else {
        return Ok(None);
    };

    let result = match t.12 {
        Some(bytes) => Some(decode_json_blob(&t.11, &bytes)?),
        None => None,
    };
    let error = match t.13 {
        Some(s) => Some(from_json_str("effect error", &s)?),
        None => None,
    };
    let usage = match t.14 {
        Some(s) => Some(from_json_str("effect usage", &s)?),
        None => None,
    };
    let status = EffectStatus::from_db_str(&t.8).ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("invalid effect status: {}", t.8),
        )
    })?;

    Ok(Some(EffectIntentRecord {
        actor_id: t.0,
        idempotency_key: t.1,
        intent_epoch: t.2 as LeaseEpoch,
        attempt_count: t.3 as u32,
        resource: t.4,
        action: t.5,
        side_effect: t.6 != 0,
        request_hash: t.7,
        status,
        retryable: t.9 != 0,
        reserved: from_json_str("effect reserved", &t.10)?,
        result,
        error,
        usage,
        reconciled_by: t.15,
        created_at_ms: t.16,
        settled_at_ms: t.17,
        reconciled_at_ms: t.18,
    }))
}

fn load_trap(conn: &Connection, trap_id: &str) -> Result<Option<TrapRecord>, KernelError> {
    let row = conn
        .query_row(
            "SELECT trap_id, actor_id, epoch, effect_key, request_hash, kind, resource, action,
                    prompt_json, status, decision_json, resolved_by, created_at_ms,
                    resolved_at_ms, consumed_at_ms
             FROM traps WHERE trap_id = ?1",
            params![trap_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, i64>(12)?,
                    r.get::<_, Option<i64>>(13)?,
                    r.get::<_, Option<i64>>(14)?,
                ))
            },
        )
        .optional()
        .map_err(db_err)?;

    let Some(t) = row else {
        return Ok(None);
    };
    let status = TrapStatus::from_db_str(&t.9).ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("invalid trap status: {}", t.9),
        )
    })?;
    let decision = match t.10 {
        Some(s) => Some(from_json_str("trap decision", &s)?),
        None => None,
    };

    Ok(Some(TrapRecord {
        trap_id: t.0,
        actor_id: t.1,
        epoch: t.2 as LeaseEpoch,
        effect_key: t.3,
        request_hash: t.4,
        kind: t.5,
        resource: t.6,
        action: t.7,
        prompt: from_json_str("trap prompt", &t.8)?,
        status,
        decision,
        resolved_by: t.11,
        created_at_ms: t.12,
        resolved_at_ms: t.13,
        consumed_at_ms: t.14,
    }))
}

pub fn charge_read_bytes(
    conn: &Connection,
    fence: &LeaseFence,
    bytes: u64,
) -> Result<bool, KernelError> {
    let mut actor = verify_lease_fence(conn, fence)?.actor;
    actor.usage.read_bytes = actor.usage.read_bytes.saturating_add(bytes);
    conn.execute(
        "UPDATE actors SET usage_json = ?2, updated_at_ms = ?3 WHERE actor_id = ?1",
        params![
            actor.actor_id,
            to_json_str("read usage", &actor.usage)?,
            fence.now_ms
        ],
    )
    .map_err(db_err)?;
    let mut allowed = true;
    for owner in budget_ancestors(conn, &actor.actor_id)? {
        if let Some(limit) = owner.budget.max_read_bytes {
            let (usage, _, _) = subtree_usage(conn, &owner.actor_id)?;
            allowed &= usage.read_bytes <= limit;
        }
    }
    enforce_actor_budgets(conn, &actor.actor_id, fence.now_ms)?;
    Ok(allowed)
}

fn check_and_add_budget_reserve(
    conn: &Connection,
    actor: &ActorRecord,
    estimate: &UsageTotals,
    now_ms: TimestampMs,
) -> Result<UsageTotals, KernelError> {
    for owner in budget_ancestors(conn, &actor.actor_id)? {
        if owner.budget == duya_protocol::BudgetSpec::default() {
            continue;
        }
        let (usage, reserved, steps) = subtree_usage(conn, &owner.actor_id)?;
        let elapsed = now_ms.saturating_sub(owner.created_at_ms).max(0) as u64;
        let exhausted = exhausted_budget(&usage, steps, elapsed, &owner.budget);
        let projected = usage.saturating_add(&reserved).saturating_add(estimate);
        if let Some(field) = exhausted.or_else(|| projected.exceeds(&owner.budget)) {
            return Err(KernelError::new(
                KernelErrorCode::QuotaExceeded,
                format!("budget exceeded on field {field}"),
            ));
        }
    }
    let new_reserved = actor.reserved_usage.saturating_add(estimate);
    let new_reserved_json = to_json_str("reserved_usage", &new_reserved)?;
    conn.execute(
        "UPDATE actors SET reserved_usage_json = ?2, updated_at_ms = ?3 WHERE actor_id = ?1",
        params![actor.actor_id, new_reserved_json, now_ms],
    )
    .map_err(db_err)?;
    Ok(new_reserved)
}

/// Transaction C1: two-phase effect begin, budget reservation, and `AwaitingTrap` one-time burn.
#[allow(dead_code)]
pub fn begin_effect(
    conn: &Connection,
    p: BeginEffectParams,
) -> Result<BeginEffectOutcome, KernelError> {
    let req_hash = compute_request_hash(&p.resource, &p.action, &p.args);
    begin_effect_with_hash(conn, p, &req_hash)
}

pub fn begin_effect_with_hash(
    conn: &Connection,
    p: BeginEffectParams,
    req_hash: &str,
) -> Result<BeginEffectOutcome, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;

    let mut estimate = p.budget_estimate.clone();
    if estimate.invocations == 0 {
        estimate.invocations = 1;
    }

    if let Some(existing) = load_effect(
        conn,
        &p.fence.actor_id,
        fenced.timeline_gen,
        &p.idempotency_key,
    )? {
        if existing.request_hash != req_hash {
            return Err(KernelError::new(
                KernelErrorCode::EffectConflict,
                "idempotency_key reused with mismatched resource/action/args",
            ));
        }

        match existing.status {
            EffectStatus::Settled => {
                return Ok(BeginEffectOutcome::CachedResult {
                    result: existing.result.unwrap_or(JsonValue::Null),
                    usage: existing.usage.unwrap_or_default(),
                });
            }
            EffectStatus::Failed if !existing.retryable => {
                return Ok(BeginEffectOutcome::CachedError {
                    error: existing.error.unwrap_or_else(|| {
                        KernelError::new(KernelErrorCode::DriverError, "cached failure")
                    }),
                });
            }
            EffectStatus::Unknown => {
                return Err(KernelError::new(
                    KernelErrorCode::EffectUnknown,
                    "effect is UNKNOWN and must be reconciled via resolve_effect",
                ));
            }
            EffectStatus::Intent => {
                return Err(KernelError::new(
                    KernelErrorCode::EffectConflict,
                    "effect is already in flight",
                ));
            }
            EffectStatus::AwaitingTrap => {
                // Find latest trap bound to this effect_key.
                let trap_id_opt: Option<String> = conn
                    .query_row(
                        "SELECT trap_id FROM traps
                         WHERE actor_id = ?1 AND effect_key = ?2 AND kind != ?3
                         ORDER BY created_at_ms DESC LIMIT 1",
                        params![
                            p.fence.actor_id,
                            p.idempotency_key,
                            AUTO_WORKSPACE_APPLY_TRAP_KIND
                        ],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(db_err)?;

                let trap = trap_id_opt
                    .and_then(|tid| load_trap(conn, &tid).ok().flatten())
                    .ok_or_else(|| {
                        KernelError::new(
                            KernelErrorCode::TrapDenied,
                            "missing trap record for AWAITING_TRAP effect",
                        )
                    })?;

                if trap.kind == "permission_approval"
                    && p.trap_prompt.as_ref().and_then(|prompt| prompt.get("grant_id"))
                        != trap.prompt.get("grant_id")
                {
                    return Err(KernelError::new(
                        KernelErrorCode::TrapDenied,
                        "permission request is bound to a different grant; start a new invocation",
                    ));
                }

                match trap.status {
                    TrapStatus::Open => {
                        return Ok(BeginEffectOutcome::TrapPending {
                            trap_id: trap.trap_id,
                        });
                    }
                    TrapStatus::Approved
                        if trap.request_hash == req_hash && trap.consumed_at_ms.is_none() =>
                    {
                        // Atomically burn approval once and transition AWAITING_TRAP -> INTENT,
                        // reusing the already-held budget reservation.
                        conn.execute(
                            "UPDATE traps SET consumed_at_ms = ?2 WHERE trap_id = ?1",
                            params![trap.trap_id, p.fence.now_ms],
                        )
                        .map_err(db_err)?;
                        conn.execute(
                            "UPDATE effect_intents
                             SET status = 'INTENT', intent_epoch = ?4
                             WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
                            params![
                                p.fence.actor_id,
                                fenced.timeline_gen as i64,
                                p.idempotency_key,
                                p.fence.epoch as i64
                            ],
                        )
                        .map_err(db_err)?;
                        if existing.side_effect {
                            append_journal(
                                conn,
                                &p.fence.actor_id,
                                p.fence.epoch,
                                event_types::EFFECT_INTENT,
                                Some(&fenced.actor.root_correlation_id),
                                None,
                                &json!({
                                    "idempotency_key": p.idempotency_key,
                                    "resource": p.resource,
                                    "action": p.action,
                                    "trap_id": trap.trap_id,
                                }),
                                p.fence.now_ms,
                            )?;
                        }
                        return Ok(BeginEffectOutcome::Execute {
                            request_hash: req_hash.to_string(),
                            attempt_count: existing.attempt_count,
                            reserved: existing.reserved,
                        });
                    }
                    _ => {
                        return Err(KernelError::new(
                            KernelErrorCode::TrapDenied,
                            "trap is denied, expired, or already consumed",
                        ));
                    }
                }
            }
            EffectStatus::Failed | EffectStatus::Cancelled | EffectStatus::InterruptedRetryable
                if existing.retryable =>
            {
                check_and_add_budget_reserve(conn, &fenced.actor, &estimate, p.fence.now_ms)?;
                let next_attempt = existing.attempt_count + 1;
                let res_json = to_json_str("reserved", &estimate)?;
                conn.execute(
                    "UPDATE effect_intents
                     SET status = 'INTENT',
                         intent_epoch = ?4,
                         attempt_count = ?5,
                         retryable = 0,
                         reserved_json = ?6,
                         error_json = NULL
                     WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
                    params![
                        p.fence.actor_id,
                        fenced.timeline_gen as i64,
                        p.idempotency_key,
                        p.fence.epoch as i64,
                        next_attempt as i64,
                        res_json
                    ],
                )
                .map_err(db_err)?;

                if p.side_effect {
                    append_journal(
                        conn,
                        &p.fence.actor_id,
                        p.fence.epoch,
                        event_types::EFFECT_INTENT,
                        Some(&fenced.actor.root_correlation_id),
                        None,
                        &json!({
                            "idempotency_key": p.idempotency_key,
                            "resource": p.resource,
                            "action": p.action,
                            "attempt_count": next_attempt,
                        }),
                        p.fence.now_ms,
                    )?;
                }
                return Ok(BeginEffectOutcome::Execute {
                    request_hash: req_hash.to_string(),
                    attempt_count: next_attempt,
                    reserved: estimate,
                });
            }
            _ => {
                return Err(KernelError::new(
                    KernelErrorCode::EffectConflict,
                    "effect cannot be retried",
                ));
            }
        }
    }

    // Fresh invocation: reserve budget first.
    check_and_add_budget_reserve(conn, &fenced.actor, &estimate, p.fence.now_ms)?;
    let res_json = to_json_str("reserved", &estimate)?;
    let initial_status = if p.ask_trap {
        EffectStatus::AwaitingTrap
    } else {
        EffectStatus::Intent
    };

    let mut insert_stmt = conn
        .prepare_cached(
            "INSERT INTO effect_intents (
                actor_id, timeline_gen, idempotency_key, intent_epoch, attempt_count, resource, action,
                side_effect, request_hash, status, retryable, reserved_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)",
        )
        .map_err(db_err)?;
    insert_stmt
        .execute(params![
            p.fence.actor_id,
            fenced.timeline_gen as i64,
            p.idempotency_key,
            p.fence.epoch as i64,
            p.resource,
            p.action,
            if p.side_effect { 1_i64 } else { 0_i64 },
            req_hash,
            initial_status.as_str(),
            res_json,
            p.fence.now_ms
        ])
        .map_err(db_err)?;
    drop(insert_stmt);

    if p.ask_trap {
        let trap_id = Ulid::new().to_string();
        let prompt_json = to_json_str(
            "trap prompt",
            &p.trap_prompt.unwrap_or_else(|| json!({ "args": p.args })),
        )?;
        let kind = p
            .trap_kind
            .unwrap_or_else(|| "permission_approval".to_string());
        conn.execute(
            "INSERT INTO traps (
                trap_id, actor_id, epoch, effect_key, request_hash, kind,
                resource, action, prompt_json, status, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'OPEN', ?10)",
            params![
                trap_id,
                p.fence.actor_id,
                p.fence.epoch as i64,
                p.idempotency_key,
                req_hash,
                kind,
                p.resource,
                p.action,
                prompt_json,
                p.fence.now_ms
            ],
        )
        .map_err(db_err)?;

        let jseq = append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            event_types::TRAP_RAISED,
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({
                "trap_id": trap_id,
                "effect_key": p.idempotency_key,
                "resource": p.resource,
                "action": p.action,
            }),
            p.fence.now_ms,
        )?;

        if let Some(parent_id) = &fenced.actor.parent_actor_id
            && let Some(parent) = get_actor(conn, parent_id)?
            && !parent.status.is_terminal()
        {
            let _ = admit_message(
                conn,
                AdmitMessageParams {
                    actor_id: parent_id.clone(),
                    idempotency_key: format!("child_trap:{trap_id}"),
                    priority: MessagePriority::Control,
                    sender: SenderIdentity {
                        kind: SenderKind::System,
                        id: "kernel".into(),
                    },
                    correlation_id: Some(fenced.actor.root_correlation_id.clone()),
                    causation_ref: Some(format!("{}:{jseq}", p.fence.actor_id)),
                    payload: json!({
                        "kind": "child_trap",
                        "child_actor_id": p.fence.actor_id,
                        "trap_id": trap_id,
                    }),
                    now_ms: p.fence.now_ms,
                },
            )?;
        }

        return Ok(BeginEffectOutcome::TrapPending { trap_id });
    }

    if p.side_effect {
        append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            event_types::EFFECT_INTENT,
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({
                "idempotency_key": p.idempotency_key,
                "resource": p.resource,
                "action": p.action,
            }),
            p.fence.now_ms,
        )?;
    }

    Ok(BeginEffectOutcome::Execute {
        request_hash: req_hash.to_string(),
        attempt_count: 1,
        reserved: estimate,
    })
}

/// Transaction C2: settle an in-flight `INTENT`, releasing budget reserve (except on `Unknown`).
pub fn settle_effect(
    conn: &Connection,
    p: SettleEffectParams,
) -> Result<EffectIntentRecord, KernelError> {
    settle_effect_with_encoded(conn, p, None)
}

pub fn settle_effect_with_encoded(
    conn: &Connection,
    p: SettleEffectParams,
    pre_encoded: Option<(&'static str, Vec<u8>)>,
) -> Result<EffectIntentRecord, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    let existing = load_effect(
        conn,
        &p.fence.actor_id,
        fenced.timeline_gen,
        &p.idempotency_key,
    )?
    .ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("effect not found: {}", p.idempotency_key),
        )
    })?;

    if existing.status != EffectStatus::Intent || existing.intent_epoch != p.fence.epoch {
        return Err(KernelError::new(
            KernelErrorCode::StaleEpoch,
            "effect is no longer in INTENT for this epoch",
        ));
    }

    let mut usage = fenced.actor.usage.clone();
    let mut reserved = fenced.actor.reserved_usage.clone();
    let zero_json = to_json_str("zero", &UsageTotals::default())?;

    let (
        status,
        retryable,
        keep_reserve,
        enc,
        res_bytes,
        err_json,
        settled_result,
        settled_error,
        event_type,
        event_payload,
    ) = match p.outcome {
        SettleEffectKind::Settled { result } => {
            let (enc, bytes) = match pre_encoded {
                Some(pair) => pair,
                None => encode_json_blob(&result)?,
            };
            (
                EffectStatus::Settled,
                false,
                false,
                enc,
                Some(bytes),
                None,
                Some(result),
                None,
                event_types::EFFECT_SETTLED,
                json!({ "idempotency_key": p.idempotency_key, "usage": p.actual_usage }),
            )
        }
        SettleEffectKind::Failed { error, retryable } => {
            let err_s = to_json_str("effect error", &error)?;
            (
                EffectStatus::Failed,
                retryable,
                false,
                "raw",
                None,
                Some(err_s),
                None,
                Some(error),
                event_types::EFFECT_FAILED,
                serde_json::to_value(EffectFailureEvent {
                    call_id: p.call_id.clone(),
                    idempotency_key: p.idempotency_key.clone(),
                    retryable,
                })
                .map_err(|error| json_err("effect failure event", error))?,
            )
        }
        SettleEffectKind::Cancelled { retryable } => (
            EffectStatus::Cancelled,
            retryable,
            false,
            "raw",
            None,
            None,
            None,
            None,
            event_types::EFFECT_CANCELLED,
            serde_json::to_value(EffectFailureEvent {
                call_id: p.call_id.clone(),
                idempotency_key: p.idempotency_key.clone(),
                retryable,
            })
            .map_err(|error| json_err("effect failure event", error))?,
        ),
        SettleEffectKind::Unknown { reason } => (
            EffectStatus::Unknown,
            false,
            true,
            "raw",
            None,
            None,
            None,
            None,
            event_types::EFFECT_UNKNOWN,
            json!({ "call_id": p.call_id, "idempotency_key": p.idempotency_key, "reason": reason }),
        ),
    };

    let next_effect_reserved_json = if keep_reserve {
        to_json_str("reserved", &existing.reserved)?
    } else {
        reserved = reserved.saturating_sub(&existing.reserved);
        usage = usage.saturating_add(&p.actual_usage);
        zero_json
    };

    let usage_json = to_json_str("usage", &usage)?;
    let reserved_json = to_json_str("reserved_usage", &reserved)?;
    let actual_usage_json = to_json_str("actual_usage", &p.actual_usage)?;

    {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE actors SET usage_json = ?2, reserved_usage_json = ?3, updated_at_ms = ?4 WHERE actor_id = ?1",
            )
            .map_err(db_err)?;
        stmt.execute(params![
            p.fence.actor_id,
            usage_json,
            reserved_json,
            p.fence.now_ms
        ])
        .map_err(db_err)?;
    }

    {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE effect_intents
                 SET status = ?4,
                     retryable = ?5,
                     reserved_json = ?6,
                     result_encoding = ?7,
                     result_bytes = ?8,
                     error_json = ?9,
                     usage_json = ?10,
                     settled_at_ms = ?11
                 WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
            )
            .map_err(db_err)?;
        stmt.execute(params![
            p.fence.actor_id,
            fenced.timeline_gen as i64,
            p.idempotency_key,
            status.as_str(),
            if retryable { 1_i64 } else { 0_i64 },
            next_effect_reserved_json,
            enc,
            res_bytes,
            err_json,
            actual_usage_json,
            p.fence.now_ms
        ])
        .map_err(db_err)?;
    }

    append_journal(
        conn,
        &p.fence.actor_id,
        p.fence.epoch,
        event_type,
        Some(&fenced.actor.root_correlation_id),
        None,
        &event_payload,
        p.fence.now_ms,
    )?;

    enforce_actor_budgets(conn, &p.fence.actor_id, p.fence.now_ms)?;
    Ok(EffectIntentRecord {
        actor_id: existing.actor_id,
        idempotency_key: existing.idempotency_key,
        intent_epoch: existing.intent_epoch,
        attempt_count: existing.attempt_count,
        resource: existing.resource,
        action: existing.action,
        side_effect: existing.side_effect,
        request_hash: existing.request_hash,
        status,
        retryable,
        reserved: if keep_reserve {
            existing.reserved
        } else {
            UsageTotals::default()
        },
        result: settled_result,
        error: settled_error,
        usage: Some(p.actual_usage),
        reconciled_by: existing.reconciled_by,
        created_at_ms: existing.created_at_ms,
        settled_at_ms: Some(p.fence.now_ms),
        reconciled_at_ms: existing.reconciled_at_ms,
    })
}

/// Transaction C3: explicit reconciliation of an `UNKNOWN` effect.
pub fn reconcile_effect(
    conn: &Connection,
    p: ReconcileEffectParams,
) -> Result<EffectIntentRecord, KernelError> {
    let fenced = if let Some(fence) = &p.fence {
        verify_lease_fence(conn, fence)?
    } else {
        load_actor_internal(conn, &p.actor_id)?.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ActorNotFound,
                format!("actor not found: {}", p.actor_id),
            )
        })?
    };
    let actor = fenced.actor;

    let existing = load_effect(conn, &p.actor_id, fenced.timeline_gen, &p.idempotency_key)?
        .ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("effect not found: {}", p.idempotency_key),
            )
        })?;

    if existing.status != EffectStatus::Unknown {
        return Err(KernelError::new(
            KernelErrorCode::EffectConflict,
            format!("effect status is {:?}, expected UNKNOWN", existing.status),
        ));
    }

    let released_reserved = actor.reserved_usage.saturating_sub(&existing.reserved);
    let actual_usage = p.actual_usage.unwrap_or_default();
    let new_usage = match p.resolution {
        EffectResolution::ConfirmedNotExecuted => actor.usage.clone(),
        EffectResolution::ConfirmedSettled | EffectResolution::Abandoned => {
            actor.usage.saturating_add(&actual_usage)
        }
    };

    let (new_status, retryable, enc, res_bytes, err_json) = match p.resolution {
        EffectResolution::ConfirmedSettled => {
            let val = p.result.unwrap_or(JsonValue::Null);
            let (enc, bytes) = encode_json_blob(&val)?;
            (EffectStatus::Settled, false, enc, Some(bytes), None)
        }
        EffectResolution::ConfirmedNotExecuted => {
            (EffectStatus::InterruptedRetryable, true, "raw", None, None)
        }
        EffectResolution::Abandoned => {
            let err = KernelError::new(
                KernelErrorCode::EffectUnknown,
                "abandoned by explicit reconciliation",
            );
            (
                EffectStatus::Failed,
                false,
                "raw",
                None,
                Some(to_json_str("abandoned error", &err)?),
            )
        }
    };

    let zero_json = to_json_str("zero", &UsageTotals::default())?;
    let usage_json = to_json_str("usage", &new_usage)?;
    let reserved_json = to_json_str("reserved_usage", &released_reserved)?;
    let actual_usage_json = to_json_str("actual_usage", &actual_usage)?;

    conn.execute(
        "UPDATE actors SET usage_json = ?2, reserved_usage_json = ?3, updated_at_ms = ?4 WHERE actor_id = ?1",
        params![p.actor_id, usage_json, reserved_json, p.now_ms],
    )
    .map_err(db_err)?;

    conn.execute(
        "UPDATE effect_intents
         SET status = ?4,
             retryable = ?5,
             reserved_json = ?6,
             result_encoding = ?7,
             result_bytes = ?8,
             error_json = ?9,
             usage_json = ?10,
             reconciled_by = ?11,
             reconciled_at_ms = ?12
         WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
        params![
            p.actor_id,
            fenced.timeline_gen as i64,
            p.idempotency_key,
            new_status.as_str(),
            if retryable { 1_i64 } else { 0_i64 },
            zero_json,
            enc,
            res_bytes,
            err_json,
            actual_usage_json,
            p.reconciled_by,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    append_journal(
        conn,
        &p.actor_id,
        actor.lease_epoch,
        event_types::EFFECT_RECONCILED,
        Some(&actor.root_correlation_id),
        None,
        &json!({
            "idempotency_key": p.idempotency_key,
            "resolution": p.resolution,
            "reconciled_by": p.reconciled_by,
            "evidence": p.evidence,
        }),
        p.now_ms,
    )?;

    enforce_actor_budgets(conn, &p.actor_id, p.now_ms)?;
    load_effect(conn, &p.actor_id, fenced.timeline_gen, &p.idempotency_key)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InternalError,
            "reconciled effect disappeared",
        )
    })
}

const AUTO_APPLY_MAX_AGE_MS: i64 = 5 * 60 * 1000;
const AUTO_APPLY_RESOURCE: &str = "/workspace/auto";
const AUTO_APPLY_ACTION: &str = "apply";

fn workspace_apply_error(message: &str) -> KernelError {
    KernelError::new(KernelErrorCode::CapabilityDenied, message)
}

fn check_auto_approval_scope(
    trap: &TrapRecord,
    connection_id: &str,
    now_ms: TimestampMs,
) -> Result<(), KernelError> {
    if trap.kind != AUTO_WORKSPACE_APPLY_TRAP_KIND
        || trap.effect_key != format!("client:{connection_id}")
        || now_ms < trap.created_at_ms
        || now_ms.saturating_sub(trap.created_at_ms) > AUTO_APPLY_MAX_AGE_MS
    {
        return Err(workspace_apply_error(
            "workspace apply approval expired or belongs to a different connection",
        ));
    }
    Ok(())
}

pub fn prepare_auto_workspace_apply(
    conn: &Connection,
    actor_id: &str,
    approval: AutoWorkspaceApplyApproval,
) -> Result<TrapId, KernelError> {
    if approval.digest.len() != 64
        || !approval
            .digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "expected a lowercase SHA-256 digest",
        ));
    }
    let actor = get_actor(conn, actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            "workspace owner Actor not found",
        )
    })?;
    let managed = actor.environment.as_ref().is_some_and(|binding| {
        matches!(&binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { id, .. }
            if id == &approval.workspace_id)
    });
    if !managed {
        return Err(workspace_apply_error(
            "Actor is not bound to this isolated workspace",
        ));
    }

    // Host-only traps share durable authorization but have no effect intent,
    // budget reservation or scheduler message.
    conn.execute(
        "UPDATE traps SET status = 'EXPIRED', resolved_at_ms = ?2
         WHERE actor_id = ?1 AND kind = ?3 AND status IN ('OPEN','APPROVED')
           AND consumed_at_ms IS NULL AND created_at_ms < ?4",
        params![
            actor_id,
            approval.now_ms,
            AUTO_WORKSPACE_APPLY_TRAP_KIND,
            approval.now_ms.saturating_sub(AUTO_APPLY_MAX_AGE_MS)
        ],
    )
    .map_err(db_err)?;
    let trap_id = Ulid::new().to_string();
    let prompt = json!({ "workspace_id": approval.workspace_id, "digest": approval.digest });
    conn.execute(
        "INSERT INTO traps (
            trap_id, actor_id, epoch, effect_key, request_hash, kind,
            resource, action, prompt_json, status, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'OPEN', ?10)",
        params![
            trap_id,
            actor_id,
            actor.lease_epoch as i64,
            format!("client:{}", approval.connection_id),
            approval.digest,
            AUTO_WORKSPACE_APPLY_TRAP_KIND,
            AUTO_APPLY_RESOURCE,
            AUTO_APPLY_ACTION,
            to_json_str("workspace apply prompt", &prompt)?,
            approval.now_ms
        ],
    )
    .map_err(db_err)?;
    append_journal(
        conn,
        actor_id,
        actor.lease_epoch,
        "workspace.auto.apply_approval_requested",
        Some(&actor.root_correlation_id),
        None,
        &json!({ "trap_id": trap_id, "scope": prompt }),
        approval.now_ms,
    )?;
    Ok(trap_id)
}

pub fn consume_auto_workspace_apply(
    conn: &Connection,
    trap_id: &str,
    approval: AutoWorkspaceApplyApproval,
) -> Result<ActorId, KernelError> {
    let trap = load_trap(conn, trap_id)?
        .ok_or_else(|| workspace_apply_error("workspace apply approval not found"))?;
    check_auto_approval_scope(&trap, &approval.connection_id, approval.now_ms)?;
    if trap.request_hash != approval.digest
        || trap
            .prompt
            .get("workspace_id")
            .and_then(|value| value.as_str())
            != Some(approval.workspace_id.as_str())
        || trap.status != TrapStatus::Approved
        || trap.consumed_at_ms.is_some()
    {
        return Err(workspace_apply_error(
            "workspace and patch must match an unused approved request",
        ));
    }
    let updated = conn
        .execute(
            "UPDATE traps SET consumed_at_ms = ?2
         WHERE trap_id = ?1 AND status = 'APPROVED' AND consumed_at_ms IS NULL",
            params![trap_id, approval.now_ms],
        )
        .map_err(db_err)?;
    if updated != 1 {
        return Err(workspace_apply_error(
            "workspace apply approval was already consumed",
        ));
    }
    append_journal(
        conn,
        &trap.actor_id,
        trap.epoch,
        "workspace.auto.apply_approval_consumed",
        None,
        None,
        &json!({ "trap_id": trap_id, "workspace_id": approval.workspace_id, "digest": approval.digest }),
        approval.now_ms,
    )?;
    Ok(trap.actor_id)
}

const GRANT_REVOCATION_RESOLVER: &str = "kernel:grant_revoked";

/// Transaction B2: resolve a trap and write a scheduler message for Actor effects only.
pub fn resolve_trap(
    conn: &Connection,
    p: ResolveTrapParams,
) -> Result<ResolveTrapOutcome, KernelError> {
    let trap = load_trap(conn, &p.trap_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("trap not found: {}", p.trap_id),
        )
    })?;

    let revoking_grant = p.resolved_by == GRANT_REVOCATION_RESOLVER;
    if !(trap.status == TrapStatus::Open
        || (revoking_grant
            && p.decision == TrapDecision::Deny
            && trap.kind == "permission_approval"
            && trap.status == TrapStatus::Approved
            && trap.consumed_at_ms.is_none()))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("trap {} is already {:?}", p.trap_id, trap.status),
        ));
    }

    let fenced_actor = load_actor_internal(conn, &trap.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", trap.actor_id),
        )
    })?;
    let actor = fenced_actor.actor;

    let new_status = match p.decision {
        TrapDecision::Approve => TrapStatus::Approved,
        TrapDecision::Deny => TrapStatus::Denied,
    };
    if trap.kind == AUTO_WORKSPACE_APPLY_TRAP_KIND {
        let connection = p.resolved_by.strip_prefix("client:").ok_or_else(|| {
            workspace_apply_error("workspace apply must be resolved by its requesting client")
        })?;
        check_auto_approval_scope(&trap, connection, p.now_ms)?;
        if p.payload.is_some() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "workspace apply approval does not accept replacement arguments",
            ));
        }
        conn.execute(
            "UPDATE traps SET status = ?2, resolved_by = ?3, resolved_at_ms = ?4 WHERE trap_id = ?1",
            params![p.trap_id, new_status.as_str(), p.resolved_by, p.now_ms],
        ).map_err(db_err)?;
        append_journal(
            conn,
            &trap.actor_id,
            actor.lease_epoch,
            "workspace.auto.apply_approval_resolved",
            Some(&actor.root_correlation_id),
            None,
            &json!({ "trap_id": p.trap_id, "decision": p.decision }),
            p.now_ms,
        )?;
        let resolved = load_trap(conn, &p.trap_id)?.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InternalError,
                "resolved workspace apply trap disappeared",
            )
        })?;
        return Ok(ResolveTrapOutcome {
            trap: resolved,
            control_msg_seq: 0,
            should_wake: false,
        });
    }
    let decision_json = p
        .payload
        .as_ref()
        .map(|v| to_json_str("trap decision", v))
        .transpose()?;

    conn.execute(
        "UPDATE traps
         SET status = ?2, decision_json = ?3, resolved_by = ?4, resolved_at_ms = ?5
         WHERE trap_id = ?1",
        params![
            p.trap_id,
            new_status.as_str(),
            decision_json,
            p.resolved_by,
            p.now_ms
        ],
    )
    .map_err(db_err)?;

    // On Deny, settle linked AWAITING_TRAP effect immediately and release budget reserve.
    if new_status == TrapStatus::Denied
        && let Some(effect) = load_effect(
            conn,
            &trap.actor_id,
            fenced_actor.timeline_gen,
            &trap.effect_key,
        )?
        && effect.status == EffectStatus::AwaitingTrap
    {
        let released = actor.reserved_usage.saturating_sub(&effect.reserved);
        let released_json = to_json_str("reserved_usage", &released)?;
        let zero_json = to_json_str("zero", &UsageTotals::default())?;
        let err_json = to_json_str(
            "trap denied",
            &KernelError::new(KernelErrorCode::TrapDenied, "trap denied by resolver"),
        )?;
        conn.execute(
            "UPDATE actors SET reserved_usage_json = ?2, updated_at_ms = ?3 WHERE actor_id = ?1",
            params![trap.actor_id, released_json, p.now_ms],
        )
        .map_err(db_err)?;
        conn.execute(
            "UPDATE effect_intents
             SET status = 'FAILED', retryable = 0, reserved_json = ?4, error_json = ?5, settled_at_ms = ?6
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
            params![
                trap.actor_id,
                fenced_actor.timeline_gen as i64,
                trap.effect_key,
                zero_json,
                err_json,
                p.now_ms
            ],
        )
        .map_err(db_err)?;
    }

    let jseq = append_journal(
        conn,
        &trap.actor_id,
        actor.lease_epoch,
        event_types::TRAP_RESOLVED,
        Some(&actor.root_correlation_id),
        None,
        &json!({
            "trap_id": p.trap_id,
            "decision": p.decision,
            "resolved_by": p.resolved_by,
        }),
        p.now_ms,
    )?;

    // Unconditionally admit a `control` message into channel_messages (zero lost wakeups).
    let admit = admit_message(
        conn,
        AdmitMessageParams {
            actor_id: trap.actor_id.clone(),
            idempotency_key: if revoking_grant {
                format!("grant_revoked:{}", p.trap_id)
            } else {
                format!("trap_resolved:{}", p.trap_id)
            },
            priority: MessagePriority::Control,
            sender: SenderIdentity {
                kind: SenderKind::System,
                id: "kernel".into(),
            },
            correlation_id: Some(actor.root_correlation_id),
            causation_ref: Some(format!("{}:{jseq}", trap.actor_id)),
            payload: json!({
                "kind": "trap_resolved",
                "trap_id": p.trap_id,
                "effect_key": trap.effect_key,
                "decision": p.decision,
                "payload": p.payload,
            }),
            now_ms: p.now_ms,
        },
    )?;

    // Evaluate wait_traps barrier (if parked on a multi-trap barrier).
    let wait_traps_raw: Option<String> = conn
        .query_row(
            "SELECT wait_traps_json FROM actors WHERE actor_id = ?1",
            params![trap.actor_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?
        .flatten();

    let mut barrier_allows_wake = true;
    if let Some(raw) = wait_traps_raw {
        let barrier: WaitTrapsBarrier = from_json_str("wait_traps", &raw)?;
        if barrier.mode == TrapBarrierMode::All {
            let mut still_open = false;
            for tid in &barrier.trap_ids {
                if let Some(t) = load_trap(conn, tid)?
                    && t.status == TrapStatus::Open
                {
                    still_open = true;
                    break;
                }
            }
            if still_open {
                barrier_allows_wake = false;
            } else {
                conn.execute(
                    "UPDATE actors SET wait_traps_json = NULL WHERE actor_id = ?1",
                    params![trap.actor_id],
                )
                .map_err(db_err)?;
            }
        } else {
            conn.execute(
                "UPDATE actors SET wait_traps_json = NULL WHERE actor_id = ?1",
                params![trap.actor_id],
            )
            .map_err(db_err)?;
        }
    }

    let updated_trap = load_trap(conn, &p.trap_id)?.ok_or_else(|| {
        KernelError::new(KernelErrorCode::InternalError, "resolved trap disappeared")
    })?;

    Ok(ResolveTrapOutcome {
        trap: updated_trap,
        control_msg_seq: admit.seq,
        should_wake: admit.should_wake && barrier_allows_wake,
    })
}

fn load_checkpoint(
    conn: &Connection,
    actor_id: &str,
    cp_seq: CheckpointSeq,
) -> Result<Option<CheckpointRecord>, KernelError> {
    let row = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT actor_id, cp_seq, parent_cp_seq, head_entry_id, base_entry_id,
                        encoding, control_state_bytes, created_at_ms
                 FROM checkpoints WHERE actor_id = ?1 AND cp_seq = ?2",
            )
            .map_err(db_err)?;
        stmt.query_row(params![actor_id, cp_seq as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Vec<u8>>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })
        .optional()
        .map_err(db_err)?
    };

    let Some(t) = row else {
        return Ok(None);
    };
    let control_state = decode_json_blob(&t.5, &t.6)?;
    Ok(Some(CheckpointRecord {
        actor_id: t.0,
        cp_seq: t.1 as CheckpointSeq,
        parent_cp_seq: t.2.map(|v| v as CheckpointSeq),
        head_entry_id: t.3,
        base_entry_id: t.4,
        control_state,
        created_at_ms: t.7,
    }))
}

fn entry_exists(conn: &Connection, entry_id: &str) -> Result<bool, KernelError> {
    let mut stmt = conn
        .prepare_cached("SELECT 1 FROM state_entries WHERE entry_id = ?1")
        .map_err(db_err)?;
    let found: Option<i64> = stmt
        .query_row(params![entry_id], |r| r.get(0))
        .optional()
        .map_err(db_err)?;
    Ok(found.is_some())
}

#[allow(clippy::too_many_arguments)]
fn apply_commit_core(
    conn: &Connection,
    fenced: &FencedActor,
    expected_checkpoint_seq: CheckpointSeq,
    control_state: Option<JsonValue>,
    append_entries: &[StateEntryDraft],
    head_entry_id: Option<Option<EntryId>>,
    base_entry_id: Option<Option<EntryId>>,
    acked_seqs: &[ChannelSeq],
    flush_read_bytes: u64,
    now_ms: TimestampMs,
) -> Result<CheckpointSeq, KernelError> {
    if fenced.actor.latest_cp_seq != expected_checkpoint_seq {
        return Err(KernelError::new(
            KernelErrorCode::CheckpointConflict,
            format!(
                "checkpoint conflict: expected {}, actual {}",
                expected_checkpoint_seq, fenced.actor.latest_cp_seq
            ),
        )
        .with_details(json!({ "actual_cp_seq": fenced.actor.latest_cp_seq })));
    }

    // Validate and append incremental state_entries (globally unique entry_id + DAG parent check).
    let mut batch_ids: Vec<&str> = Vec::with_capacity(append_entries.len());
    for entry in append_entries {
        if entry.entry_id.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "state entry_id cannot be empty",
            ));
        }
        if batch_ids.contains(&entry.entry_id.as_str()) || entry_exists(conn, &entry.entry_id)? {
            return Err(KernelError::new(
                KernelErrorCode::EntryConflict,
                format!("duplicate state entry_id: {}", entry.entry_id),
            ));
        }
        if let Some(pid) = &entry.parent_id
            && !batch_ids.contains(&pid.as_str())
            && !entry_exists(conn, pid)?
        {
            return Err(KernelError::new(
                KernelErrorCode::EntryConflict,
                format!("parent entry_id not found: {pid}"),
            ));
        }
        let next_entry_seq: i64 = {
            let mut stmt = conn
                .prepare_cached(
                    "UPDATE actors SET last_entry_seq = last_entry_seq + 1 WHERE actor_id = ?1 RETURNING last_entry_seq",
                )
                .map_err(db_err)?;
            stmt.query_row(params![fenced.actor.actor_id], |r| r.get(0))
                .map_err(db_err)?
        };
        let (enc, bytes) = encode_json_blob(&entry.data)?;
        {
            let mut stmt = conn
                .prepare_cached(
                    "INSERT INTO state_entries (entry_id, actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(db_err)?;
            stmt.execute(params![
                entry.entry_id,
                fenced.actor.actor_id,
                next_entry_seq,
                entry.parent_id,
                entry.kind,
                enc,
                bytes,
                now_ms
            ])
            .map_err(db_err)?;
        }
        batch_ids.push(&entry.entry_id);
    }

    let prev_cp = if fenced.actor.latest_cp_seq > 0 {
        load_checkpoint(conn, &fenced.actor.actor_id, fenced.actor.latest_cp_seq)?
    } else {
        None
    };

    let next_cp_seq = fenced.actor.latest_cp_seq + 1;
    let parent_cp_seq = if fenced.actor.latest_cp_seq > 0 {
        Some(fenced.actor.latest_cp_seq as i64)
    } else {
        None
    };
    let next_head = match head_entry_id {
        Some(v) => v,
        None => prev_cp.as_ref().and_then(|c| c.head_entry_id.clone()),
    };
    let next_base = match base_entry_id {
        Some(v) => v,
        None => prev_cp.as_ref().and_then(|c| c.base_entry_id.clone()),
    };
    let next_control = match control_state {
        Some(v) => v,
        None => prev_cp
            .as_ref()
            .map(|c| c.control_state.clone())
            .unwrap_or_else(|| json!({})),
    };

    let (cp_enc, cp_bytes) = encode_json_blob(&next_control)?;
    {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO checkpoints
                    (actor_id, cp_seq, parent_cp_seq, head_entry_id, base_entry_id, encoding, control_state_bytes, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(db_err)?;
        stmt.execute(params![
            fenced.actor.actor_id,
            next_cp_seq as i64,
            parent_cp_seq,
            next_head,
            next_base,
            cp_enc,
            cp_bytes,
            now_ms
        ])
        .map_err(db_err)?;
    }

    // Explicitly ack ONLY `seq IN acked_seqs` (never scalar <= high-watermark).
    if !acked_seqs.is_empty() {
        let mut ack_stmt = conn
            .prepare_cached(
                "UPDATE channel_messages
                 SET stage = 'acked', acked_at_ms = ?3
                 WHERE actor_id = ?1 AND seq = ?2 AND stage != 'acked'",
            )
            .map_err(db_err)?;
        for seq in acked_seqs {
            ack_stmt
                .execute(params![fenced.actor.actor_id, *seq as i64, now_ms])
                .map_err(db_err)?;
        }
    }

    // Flush fast-path read_bytes and clear consecutive_failures on first commit of this epoch.
    let mut usage = fenced.actor.usage.clone();
    usage.read_bytes = usage.read_bytes.saturating_add(flush_read_bytes);
    let usage_json = to_json_str("usage", &usage)?;
    let next_failures = if !fenced.committed_in_epoch {
        0_i64
    } else {
        fenced.actor.consecutive_failures as i64
    };

    {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE actors
                 SET latest_cp_seq = ?2,
                     committed_in_epoch = 1,
                     consecutive_failures = ?3,
                     usage_json = ?4,
                     updated_at_ms = ?5
                 WHERE actor_id = ?1",
            )
            .map_err(db_err)?;
        stmt.execute(params![
            fenced.actor.actor_id,
            next_cp_seq as i64,
            next_failures,
            usage_json,
            now_ms
        ])
        .map_err(db_err)?;
    }

    Ok(next_cp_seq)
}

/// Transaction D1: incremental checkpoint commit.
pub fn commit(conn: &Connection, p: CommitParams) -> Result<CommitOutcome, KernelError> {
    commit_with_exit_reason(conn, p, None)
}

pub fn exit_actor(
    conn: &Connection,
    fence: LeaseFence,
    request: duya_protocol::ActorExitRequest,
    flush_read_bytes: u64,
) -> Result<CommitOutcome, KernelError> {
    commit_with_exit_reason(
        conn,
        CommitParams {
            fence,
            expected_checkpoint_seq: request.expected_checkpoint_seq,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes,
            events: vec![duya_protocol::UserJournalEventDraft {
                event_type: "actor.exit".into(),
                payload: json!({ "reason": request.reason }),
            }],
            terminal: true,
            terminal_result: None,
        },
        Some(request.reason),
    )
}

fn commit_with_exit_reason(
    conn: &Connection,
    p: CommitParams,
    exit_reason: Option<duya_protocol::ActorExitReason>,
) -> Result<CommitOutcome, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    if let Some(result) = &p.terminal_result {
        if !p.terminal
            || fenced.actor.parent_actor_id.is_none()
            || to_json_str("terminal result", result)?.len() > 16 * 1024
        {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "terminal result requires a supervised actor terminal commit and must fit 16 KiB",
            ));
        }
    }
    let cp_seq = apply_commit_core(
        conn,
        &fenced,
        p.expected_checkpoint_seq,
        p.control_state,
        &p.append_entries,
        p.head_entry_id,
        p.base_entry_id,
        &p.acked_seqs,
        p.flush_read_bytes,
        p.fence.now_ms,
    )?;

    for ev in &p.events {
        append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            &ev.event_type,
            Some(&fenced.actor.root_correlation_id),
            None,
            &ev.payload,
            p.fence.now_ms,
        )?;
    }

    let mut journal_seq = append_journal(
        conn,
        &p.fence.actor_id,
        p.fence.epoch,
        event_types::CHECKPOINT_COMMITTED,
        Some(&fenced.actor.root_correlation_id),
        None,
        &json!({ "cp_seq": cp_seq, "acked_seqs": p.acked_seqs }),
        p.fence.now_ms,
    )?;

    let mut cascaded = Vec::new();
    enforce_actor_budgets(conn, &p.fence.actor_id, p.fence.now_ms)?;
    if p.terminal
        && !get_actor(conn, &p.fence.actor_id)?.is_some_and(|actor| actor.status.is_terminal())
    {
        journal_seq = terminalize(
            conn,
            &fenced.actor,
            ActorStatus::Terminated,
            &json!({ "reason": exit_reason.map_or_else(|| json!("terminal_commit"), |reason| json!(reason)) }),
            p.fence.now_ms,
        )?;
        cascaded = cascade_kill_descendants(conn, &p.fence.actor_id, p.fence.now_ms)?;
        // The result and parent inbox admission commit together with the child's terminal state.
        let result = if fenced.actor.kill_requested { None } else { p.terminal_result.as_ref() };
        deliver_child_exit(
            conn,
            &fenced.actor,
            ActorStatus::Terminated,
            journal_seq,
            p.fence.now_ms,
            result,
        )?;
    }

    Ok(CommitOutcome {
        journal_seq,
        cp_seq,
        cascaded_actor_ids: cascaded,
    })
}

fn supervised_child(
    conn: &Connection,
    parent_id: &str,
    child_id: &str,
    action: &str,
    now_ms: TimestampMs,
) -> Result<ActorRecord, KernelError> {
    let denied = || {
        KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "actor is outside the permitted supervision scope",
        )
    };
    let child = get_actor(conn, child_id)?
        .filter(|actor| actor.parent_actor_id.as_deref() == Some(parent_id))
        .ok_or_else(denied)?;
    let grants = list_grants(conn, parent_id)?;
    if !matches!(
        evaluate_capability(
            &grants,
            &format!("/actors/{child_id}"),
            action,
            &kernel_core::capability::ConstraintCheckContext::default(),
            now_ms
        ),
        kernel_core::CapabilityDecision::Allow { .. }
    ) {
        return Err(denied());
    }
    Ok(child)
}

pub fn signal_child(
    conn: &Connection,
    fence: &LeaseFence,
    child_id: ActorId,
    reason: Option<String>,
    force: bool,
) -> Result<SignalActorOutcome, KernelError> {
    verify_lease_fence(conn, fence)?;
    supervised_child(
        conn,
        &fence.actor_id,
        &child_id,
        if force { "kill" } else { "cancel" },
        fence.now_ms,
    )?;
    signal_actor(
        conn,
        SignalActorParams {
            actor_id: child_id,
            signal: if force {
                ClientControlSignal::Kill
            } else {
                ClientControlSignal::Cancel
            },
            reason,
            now_ms: fence.now_ms,
        },
    )
}

// An acknowledged receipt is still durable evidence. Only messages stamped by
// the owning direct child's lease can count, never client-supplied payloads.
macro_rules! matching_child_receipt {
    ($parent:literal, $child:literal, $correlation:literal) => {
        concat!(
            "EXISTS(SELECT 1 FROM channel_messages receipt WHERE receipt.actor_id = ",
            $parent,
            " AND receipt.sender_kind = 'actor' AND receipt.sender_id = ",
            $child,
            " AND receipt.correlation_id = ",
            $correlation,
            " AND receipt.stage IN ('persisted', 'delivered', 'acked'))"
        )
    };
}

fn child_wait_results(
    conn: &Connection,
    fence: &LeaseFence,
    barrier: &ActorWaitBarrier,
) -> Result<Option<Vec<ChildActorInfo>>, KernelError> {
    let ids: std::collections::HashSet<_> = barrier.child_actor_ids.iter().collect();
    if ids.is_empty()
        || ids.len() > 256
        || ids.len() != barrier.child_actor_ids.len()
        || barrier.correlation_id.is_empty()
        || barrier.correlation_id.len() > 256
        || barrier
            .message_correlations
            .iter()
            .any(|(id, correlation)| {
                !ids.contains(id) || correlation.is_empty() || correlation.len() > 256
            })
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "invalid actor wait barrier",
        ));
    }
    let mut results = Vec::new();
    for id in &barrier.child_actor_ids {
        let child = supervised_child(conn, &fence.actor_id, id, "wait", fence.now_ms)?;
        let has_receipt: bool = conn
            .query_row(
                concat!("SELECT ", matching_child_receipt!("?1", "?2", "?3")),
                params![
                    fence.actor_id,
                    id,
                    barrier
                        .message_correlations
                        .get(id)
                        .unwrap_or(&barrier.correlation_id)
                ],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        if child.status.is_terminal() || has_receipt {
            results.push(ChildActorInfo {
                child_actor_id: child.actor_id,
                status: child.status,
                cp_seq: child.latest_cp_seq,
            });
        }
    }
    let ready = match barrier.mode {
        ActorWaitMode::All => results.len() == ids.len(),
        ActorWaitMode::Any => !results.is_empty(),
    };
    Ok(ready.then_some(results))
}

/// Transaction D2: lost-wakeup-free atomic `park()` (checks `kill_requested` first, then unacked msgs).
pub fn try_park(conn: &Connection, p: ParkParams) -> Result<ParkOutcome, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    let wait_results = match &p.wait_actors {
        Some(_) if p.wait_traps.is_some() => {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "cannot combine actor and trap waits",
            ));
        }
        Some(barrier) => child_wait_results(conn, &p.fence, barrier)?,
        None => None,
    };
    let cp_seq = apply_commit_core(
        conn,
        &fenced,
        p.expected_checkpoint_seq,
        p.control_state,
        &p.append_entries,
        p.head_entry_id,
        p.base_entry_id,
        &p.acked_seqs,
        p.flush_read_bytes,
        p.fence.now_ms,
    )?;

    enforce_actor_budgets(conn, &p.fence.actor_id, p.fence.now_ms)?;
    if get_actor(conn, &p.fence.actor_id)?.is_some_and(|actor| actor.status.is_terminal()) {
        return Ok(ParkOutcome::Parked {
            cp_seq,
            terminated: true,
            cascaded_actor_ids: Vec::new(),
        });
    }

    if let (Some(barrier), Some(results)) = (&p.wait_actors, wait_results)
        // A parked wait is retried after wake. If cancel already preempted
        // that wait, a later receipt must not overtake the durable control.
        && !conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM channel_messages
             WHERE actor_id = ?1 AND stage IN ('persisted', 'delivered')
               AND priority = 'control' AND sender_kind = 'system' AND sender_id = 'kernel'
               AND idempotency_key GLOB 'signal_cancel:*'
               AND json_extract(payload_json, '$.kind') = 'cancelled')",
            [&p.fence.actor_id],
            |row| row.get::<_, bool>(0),
        ).map_err(db_err)?
    {
        conn.execute(
            "UPDATE actors SET wait_actors_json = NULL WHERE actor_id = ?1",
            [&p.fence.actor_id],
        )
        .map_err(db_err)?;
        append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            event_types::CHECKPOINT_COMMITTED,
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({ "cp_seq": cp_seq }),
            p.fence.now_ms,
        )?;
        return Ok(ParkOutcome::ActorsReady {
            cp_seq,
            correlation_id: barrier.correlation_id.clone(),
            results,
        });
    }

    // 2. If not paused, check for ANY remaining unacked channel message (control/steer/normal).
    if !fenced.actor.pause_requested {
        let mut stmt = conn
            .prepare(
                "SELECT actor_id, seq, idempotency_key, priority, sender_kind, sender_id,
                        correlation_id, causation_ref, payload_json, stage, delivered_epoch,
                        created_at_ms, acked_at_ms
                 FROM channel_messages
                 WHERE actor_id = ?1 AND stage IN ('persisted', 'delivered')
                 ORDER BY CASE priority WHEN 'control' THEN 0 WHEN 'steer' THEN 1 ELSE 2 END ASC, seq ASC",
            )
            .map_err(db_err)?;
        let mut unacked: Vec<ChannelMessage> = stmt
            .query_map(params![p.fence.actor_id], row_to_channel_message)
            .map_err(db_err)?
            .collect::<Result<_, _>>()
            .map_err(db_err)?;
        drop(stmt);

        if let Some(barrier) = &p.wait_actors {
            unacked.retain(|message| {
                let expected_exit = message.sender.kind == SenderKind::System
                    && barrier
                        .child_actor_ids
                        .iter()
                        .any(|id| message.idempotency_key == format!("child_exited:{id}"));
                let expected_receipt = message.sender.kind == SenderKind::Actor
                    && barrier.child_actor_ids.contains(&message.sender.id);
                !expected_exit && !expected_receipt
            });
        }

        if !unacked.is_empty() {
            for m in &mut unacked {
                conn.execute(
                    "UPDATE channel_messages
                     SET stage = 'delivered', delivered_epoch = ?3
                     WHERE actor_id = ?1 AND seq = ?2",
                    params![p.fence.actor_id, m.seq as i64, p.fence.epoch as i64],
                )
                .map_err(db_err)?;
                m.stage = MessageStage::Delivered;
                m.delivered_epoch = Some(p.fence.epoch);
            }
            append_journal(
                conn,
                &p.fence.actor_id,
                p.fence.epoch,
                event_types::CHECKPOINT_COMMITTED,
                Some(&fenced.actor.root_correlation_id),
                None,
                &json!({ "cp_seq": cp_seq, "park_refused": true }),
                p.fence.now_ms,
            )?;
            return Ok(ParkOutcome::Refused {
                cp_seq,
                next_messages: unacked,
            });
        }

        // 2b. If parking on a `wait_traps` barrier, refuse immediately if the barrier is already settled.
        if let Some(ref barrier) = p.wait_traps
            && !barrier.trap_ids.is_empty()
        {
            let mut open_count = 0usize;
            for tid in &barrier.trap_ids {
                if let Some(t) = load_trap(conn, tid)?
                    && t.actor_id == p.fence.actor_id
                    && t.status == TrapStatus::Open
                {
                    open_count += 1;
                }
            }
            let already_settled = match barrier.mode {
                TrapBarrierMode::All => open_count == 0,
                TrapBarrierMode::Any => open_count < barrier.trap_ids.len(),
            };
            if already_settled {
                return Ok(ParkOutcome::Refused {
                    cp_seq,
                    next_messages: Vec::new(),
                });
            }
        }
    }

    let wait_traps_json = p
        .wait_traps
        .as_ref()
        .filter(|b| !b.trap_ids.is_empty())
        .map(|b| to_json_str("wait_traps", b))
        .transpose()?;

    let wait_actors_json = p
        .wait_actors
        .as_ref()
        .map(|barrier| to_json_str("actor wait barrier", barrier))
        .transpose()?;

    // 3. Truly idle (or paused): atomically transition to PARKED and release lease.
    conn.execute(
        "UPDATE actors
         SET status = 'PARKED',
             lease_token_hash = NULL,
             lease_connection_id = NULL,
             lease_expires_at_ms = NULL,
             wake_at_ms = ?2,
             wait_traps_json = ?3,
             wait_actors_json = ?5,
             updated_at_ms = ?4
         WHERE actor_id = ?1",
        params![
            p.fence.actor_id,
            p.wake_at_ms,
            wait_traps_json,
            p.fence.now_ms,
            wait_actors_json
        ],
    )
    .map_err(db_err)?;

    // Unify park(wake_at_ms) with the persistent `actor_alarms` table under reserved key `__park_wake__`.
    if let Some(ts) = p.wake_at_ms {
        let trigger = AlarmTrigger::At { timestamp_ms: ts };
        let trigger_json = to_json_str("park_wake_trigger", &trigger)?;
        conn.execute(
            "INSERT INTO actor_alarms
                (actor_id, alarm_key, trigger_json, payload_json, next_fire_at_ms, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, 'null', ?4, ?5, ?5)
             ON CONFLICT(actor_id, alarm_key) DO UPDATE SET
                trigger_json = excluded.trigger_json,
                next_fire_at_ms = excluded.next_fire_at_ms,
                updated_at_ms = excluded.updated_at_ms",
            params![p.fence.actor_id, PARK_WAKE_ALARM_KEY, trigger_json, ts, p.fence.now_ms],
        )
        .map_err(db_err)?;
    } else {
        conn.execute(
            "DELETE FROM actor_alarms WHERE actor_id = ?1 AND alarm_key = ?2",
            params![p.fence.actor_id, PARK_WAKE_ALARM_KEY],
        )
        .map_err(db_err)?;
    }

    append_journal(
        conn,
        &p.fence.actor_id,
        p.fence.epoch,
        event_types::ACTOR_PARKED,
        Some(&fenced.actor.root_correlation_id),
        None,
        &json!({ "cp_seq": cp_seq, "wake_at_ms": p.wake_at_ms, "reason": p.reason }),
        p.fence.now_ms,
    )?;

    Ok(ParkOutcome::Parked {
        cp_seq,
        terminated: false,
        cascaded_actor_ids: Vec::new(),
    })
}

/// Transaction F: control signals (`CANCEL`, `PAUSE`, `RESUME`, `KILL`) without cross-interference.
pub fn signal_actor(
    conn: &Connection,
    p: SignalActorParams,
) -> Result<SignalActorOutcome, KernelError> {
    let actor = get_actor(conn, &p.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", p.actor_id),
        )
    })?;

    if actor.status.is_terminal() {
        return Err(KernelError::new(
            KernelErrorCode::ActorTerminated,
            format!("actor {} is already terminal", p.actor_id),
        ));
    }

    match p.signal {
        ClientControlSignal::Cancel => {
            let next_gen = actor.cancel_gen + 1;
            conn.execute(
                "UPDATE actors SET cancel_gen = ?2, updated_at_ms = ?3 WHERE actor_id = ?1",
                params![p.actor_id, next_gen as i64, p.now_ms],
            )
            .map_err(db_err)?;
            append_journal(
                conn,
                &p.actor_id,
                actor.lease_epoch,
                event_types::ACTOR_CANCELLED,
                Some(&actor.root_correlation_id),
                None,
                &json!({ "cancel_gen": next_gen, "reason": p.reason }),
                p.now_ms,
            )?;

            // Propagate CANCEL to active children with on_parent_cancel == propagate_cancel.
            let mut stmt = conn
                .prepare(
                    "WITH RECURSIVE sub(actor_id) AS (
                        SELECT actor_id FROM actors
                        WHERE parent_actor_id = ?1
                          AND status = 'ACTIVE'
                          AND json_extract(supervision_json, '$.on_parent_cancel') = 'propagate_cancel'
                        UNION ALL
                        SELECT a.actor_id FROM actors a
                        JOIN sub s ON a.parent_actor_id = s.actor_id
                        WHERE a.status = 'ACTIVE'
                          AND json_extract(a.supervision_json, '$.on_parent_cancel') = 'propagate_cancel'
                     )
                     SELECT actor_id FROM sub",
                )
                .map_err(db_err)?;
            let children: Vec<String> = stmt
                .query_map(params![p.actor_id], |r| r.get(0))
                .map_err(db_err)?
                .collect::<Result<_, _>>()
                .map_err(db_err)?;
            drop(stmt);

            for cid in &children {
                conn.execute(
                    "UPDATE actors SET cancel_gen = cancel_gen + 1, updated_at_ms = ?2 WHERE actor_id = ?1",
                    params![cid, p.now_ms],
                )
                .map_err(db_err)?;
            }

            // If parked on a wait_traps barrier, preempt the barrier and wake the actor with a cancel control message.
            let was_waiting_traps: bool = conn
                .query_row(
                    "SELECT wait_traps_json IS NOT NULL OR wait_actors_json IS NOT NULL FROM actors WHERE actor_id = ?1",
                    params![p.actor_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db_err)?
                .unwrap_or(false);

            let mut should_wake = false;
            if actor.status == ActorStatus::Parked && was_waiting_traps {
                conn.execute(
                    "UPDATE actors SET wait_traps_json = NULL, wait_actors_json = NULL, updated_at_ms = ?2 WHERE actor_id = ?1",
                    params![p.actor_id, p.now_ms],
                )
                .map_err(db_err)?;
                let admit = admit_message(
                    conn,
                    AdmitMessageParams {
                        actor_id: p.actor_id.clone(),
                        idempotency_key: format!("signal_cancel:{next_gen}"),
                        priority: MessagePriority::Control,
                        sender: SenderIdentity {
                            kind: SenderKind::System,
                            id: "kernel".into(),
                        },
                        correlation_id: Some(actor.root_correlation_id.clone()),
                        causation_ref: None,
                        payload: json!({
                            "kind": "cancelled",
                            "cancel_gen": next_gen,
                            "reason": p.reason,
                        }),
                        now_ms: p.now_ms,
                    },
                )?;
                should_wake = admit.should_wake;
            }

            Ok(SignalActorOutcome {
                status: actor.status,
                cancel_gen: next_gen,
                propagated_actor_ids: children,
                should_wake,
            })
        }
        ClientControlSignal::Pause => {
            conn.execute(
                "UPDATE actors SET pause_requested = 1, updated_at_ms = ?2 WHERE actor_id = ?1",
                params![p.actor_id, p.now_ms],
            )
            .map_err(db_err)?;
            append_journal(
                conn,
                &p.actor_id,
                actor.lease_epoch,
                event_types::ACTOR_PAUSED,
                Some(&actor.root_correlation_id),
                None,
                &json!({ "reason": p.reason }),
                p.now_ms,
            )?;
            Ok(SignalActorOutcome {
                status: actor.status,
                cancel_gen: actor.cancel_gen,
                propagated_actor_ids: Vec::new(),
                should_wake: false,
            })
        }
        ClientControlSignal::Resume => {
            conn.execute(
                "UPDATE actors SET pause_requested = 0, updated_at_ms = ?2 WHERE actor_id = ?1",
                params![p.actor_id, p.now_ms],
            )
            .map_err(db_err)?;
            append_journal(
                conn,
                &p.actor_id,
                actor.lease_epoch,
                event_types::ACTOR_RESUMED,
                Some(&actor.root_correlation_id),
                None,
                &json!({ "reason": p.reason }),
                p.now_ms,
            )?;
            let unacked: i64 = conn
                .query_row(
                    "SELECT COUNT(1) FROM channel_messages WHERE actor_id = ?1 AND stage IN ('persisted', 'delivered')",
                    params![p.actor_id],
                    |r| r.get(0),
                )
                .map_err(db_err)?;
            let should_wake = matches!(actor.status, ActorStatus::Created | ActorStatus::Parked)
                && (unacked > 0 || actor.wake_at_ms.is_some_and(|w| w <= p.now_ms));
            Ok(SignalActorOutcome {
                status: actor.status,
                cancel_gen: actor.cancel_gen,
                propagated_actor_ids: Vec::new(),
                should_wake,
            })
        }
        ClientControlSignal::Kill => {
            let seq = terminalize(
                conn,
                &actor,
                ActorStatus::Terminated,
                &json!({ "reason": p.reason }),
                p.now_ms,
            )?;
            let cascaded = cascade_kill_descendants(conn, &p.actor_id, p.now_ms)?;
            notify_parent_child_exited(conn, &actor, ActorStatus::Terminated, seq, p.now_ms)?;
            Ok(SignalActorOutcome {
                status: ActorStatus::Terminated,
                cancel_gen: actor.cancel_gen,
                propagated_actor_ids: cascaded,
                should_wake: false,
            })
        }
    }
}

fn walk_branch_entries(
    conn: &Connection,
    head_entry_id: &str,
    base_entry_id: Option<&str>,
) -> Result<Vec<StateEntryRecord>, KernelError> {
    walk_branch_page(conn, head_entry_id, base_entry_id, 100001)
}

fn walk_branch_page(
    conn: &Connection,
    head_entry_id: &str,
    base_entry_id: Option<&str>,
    limit: i64,
) -> Result<Vec<StateEntryRecord>, KernelError> {
    let mut stmt = conn
        .prepare_cached(
            "WITH RECURSIVE branch(entry_id, actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms, depth, visited) AS (
                SELECT entry_id, actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms,
                       0, char(30) || entry_id || char(30)
                FROM state_entries
                WHERE entry_id = ?1
                UNION ALL
                SELECT p.entry_id, p.actor_id, p.entry_seq, p.parent_id, p.kind, p.encoding, p.data_bytes, p.created_at_ms,
                       b.depth + 1, b.visited || p.entry_id || char(30)
                FROM state_entries p
                JOIN branch b ON p.entry_id = b.parent_id
                WHERE (?2 IS NULL OR b.entry_id != ?2)
                  AND instr(b.visited, char(30) || p.entry_id || char(30)) = 0
                  AND b.depth + 1 < ?3
            )
            SELECT entry_id, actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms
            FROM branch
            ORDER BY depth DESC",
        )
        .map_err(db_err)?;

    let rows = stmt
        .query_map(params![head_entry_id, base_entry_id, limit], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Vec<u8>>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })
        .map_err(db_err)?;

    let mut entries = Vec::new();
    for row in rows {
        let t = row.map_err(db_err)?;
        entries.push(StateEntryRecord {
            entry_id: t.0,
            actor_id: t.1,
            entry_seq: t.2 as u64,
            parent_id: t.3,
            kind: t.4,
            data: decode_json_blob(&t.5, &t.6)?,
            created_at_ms: t.7,
        });
    }
    Ok(entries)
}

pub fn list_child_entries(
    conn: &Connection,
    fence: &LeaseFence,
    req: &ClientListActorEntriesRequest,
) -> Result<ClientListActorEntriesReply, KernelError> {
    verify_lease_fence(conn, fence)?;
    supervised_child(
        conn,
        &fence.actor_id,
        &req.actor_id,
        "read_entries",
        fence.now_ms,
    )?;
    let actor = get_actor(conn, &req.actor_id)?
        .ok_or_else(|| KernelError::new(KernelErrorCode::ActorNotFound, "child not found"))?;
    let checkpoint = if actor.latest_cp_seq > 0 {
        load_checkpoint(conn, &req.actor_id, actor.latest_cp_seq)?
    } else {
        None
    };
    if let Some(cursor) = &req.head_entry_id {
        let checkpoint_head = checkpoint
            .as_ref()
            .and_then(|cp| cp.head_entry_id.as_deref());
        let checkpoint_base = checkpoint
            .as_ref()
            .and_then(|cp| cp.base_entry_id.as_deref());
        let on_branch: bool = conn.query_row(
            "WITH RECURSIVE branch(entry_id, parent_id) AS (
                SELECT entry_id, parent_id FROM state_entries WHERE entry_id = ?1 AND actor_id = ?2
                UNION ALL
                SELECT parent.entry_id, parent.parent_id FROM state_entries parent JOIN branch child ON parent.entry_id = child.parent_id
                WHERE parent.actor_id = ?2 AND (?3 IS NULL OR child.entry_id != ?3)
             ) SELECT EXISTS(SELECT 1 FROM branch WHERE entry_id = ?4)",
            params![checkpoint_head, req.actor_id, checkpoint_base, cursor], |row| row.get(0),
        ).map_err(db_err)?;
        if !on_branch {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "entry cursor outside child checkpoint",
            ));
        }
    }
    let head = req
        .head_entry_id
        .clone()
        .or_else(|| checkpoint.as_ref().and_then(|cp| cp.head_entry_id.clone()));
    let base = checkpoint.as_ref().and_then(|cp| cp.base_entry_id.clone());
    let last_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(entry_seq), 0) FROM state_entries WHERE actor_id = ?1",
            [&req.actor_id],
            |row| row.get(0),
        )
        .map_err(db_err)?;
    let mut cursor = head.clone();
    let mut entries = Vec::new();
    let limit = req.limit.unwrap_or(100).clamp(1, 100) as usize;
    // Leave room for the envelope and terminal metadata. An older page can
    // be read from the parent pointer of the first returned entry.
    const ENTRY_PAGE_BUDGET: usize = duya_protocol::MAX_FRAME_BYTES - 128 * 1024;
    let mut serialized_bytes = 0usize;
    while let Some(id) = cursor {
        if entries.len() >= limit {
            break;
        }
        let row = conn.query_row(
            "SELECT actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms FROM state_entries WHERE entry_id = ?1",
            [&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, Vec<u8>>(5)?, r.get::<_, i64>(6)?)),
        ).optional().map_err(db_err)?;
        let Some((owner, seq, parent, kind, encoding, data, created_at_ms)) = row else {
            break;
        };
        if owner != req.actor_id || req.after_seq.is_some_and(|after| (seq as u64) <= after) {
            break;
        }
        let at_base = base.as_deref() == Some(id.as_str());
        let record = StateEntryRecord {
            actor_id: owner,
            entry_id: id,
            entry_seq: seq as u64,
            parent_id: parent.clone(),
            kind,
            data: decode_json_blob(&encoding, &data)?,
            created_at_ms,
        };
        let entry_bytes = serde_json::to_vec(&record)
            .map_err(|err| json_err("child entry page", err))?
            .len()
            + 1;
        if serialized_bytes.saturating_add(entry_bytes) > ENTRY_PAGE_BUDGET {
            if entries.is_empty() {
                return Err(KernelError::new(
                    KernelErrorCode::FrameTooLarge,
                    "child entry exceeds the supervision page limit",
                ));
            }
            break;
        }
        serialized_bytes += entry_bytes;
        entries.push(record);
        if at_base {
            break;
        }
        cursor = parent;
    }
    entries.reverse();
    let terminal_reason = if actor.status.is_terminal() {
        conn.query_row(
            "SELECT payload_json FROM journal_events WHERE actor_id = ?1 AND event_type IN ('ACTOR_TERMINATED', 'ACTOR_FAILED') ORDER BY seq DESC LIMIT 1",
            [&req.actor_id], |row| row.get::<_, String>(0),
        ).optional().map_err(db_err)?.map(|value| from_json_str("terminal reason", &value)).transpose()?
    } else {
        None
    };
    let (usage, _, _) = subtree_usage(conn, &req.actor_id)?;
    Ok(ClientListActorEntriesReply {
        actor_id: req.actor_id.clone(),
        cp_seq: actor.latest_cp_seq,
        head_entry_id: head,
        base_entry_id: base,
        actor_last_entry_seq: last_seq as u64,
        entries,
        status: Some(actor.status),
        terminal_reason,
        usage: Some(usage),
    })
}

pub fn list_actor_entries(
    conn: &Connection,
    req: &ClientListActorEntriesRequest,
) -> Result<ClientListActorEntriesReply, KernelError> {
    let actor = get_actor(conn, &req.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {}", req.actor_id),
        )
    })?;
    let checkpoint = if actor.latest_cp_seq > 0 {
        load_checkpoint(conn, &req.actor_id, actor.latest_cp_seq)?
    } else {
        None
    };

    // Only track entries authored by req.actor_id so forked children with reset
    // entry_seq values maintain a monotonic incremental sync cursor.
    let actor_last_entry_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(entry_seq), 0) FROM state_entries WHERE actor_id = ?1",
            params![req.actor_id],
            |r| r.get(0),
        )
        .map_err(db_err)?;

    let resolved_head = req
        .head_entry_id
        .clone()
        .or_else(|| checkpoint.as_ref().and_then(|c| c.head_entry_id.clone()));
    let base_entry_id = checkpoint.as_ref().and_then(|c| c.base_entry_id.clone());

    let limit = req.limit.unwrap_or(500).clamp(1, 2000);
    let entries = match (&resolved_head, req.after_seq) {
        (None, _) => Vec::new(),
        // Incremental pages start at the oldest unseen entry, including across forks.
        (Some(head), Some(after_seq)) => {
            let mut entries = walk_branch_entries(conn, head, base_entry_id.as_deref())?;
            entries.retain(|e| e.actor_id == req.actor_id && e.entry_seq > after_seq);
            entries.truncate(limit as usize);
            entries
        }
        (Some(head), None) => {
            walk_branch_page(conn, head, base_entry_id.as_deref(), i64::from(limit))?
        }
    };

    Ok(ClientListActorEntriesReply {
        actor_id: actor.actor_id,
        cp_seq: actor.latest_cp_seq,
        head_entry_id: resolved_head,
        base_entry_id,
        actor_last_entry_seq: actor_last_entry_seq as u64,
        entries,
        status: None,
        terminal_reason: None,
        usage: None,
    })
}

pub fn bootstrap(conn: &Connection, fence: &LeaseFence) -> Result<BootstrapSnapshot, KernelError> {
    let fenced = verify_lease_fence(conn, fence)?;
    let checkpoint = if fenced.actor.latest_cp_seq > 0 {
        load_checkpoint(conn, &fence.actor_id, fenced.actor.latest_cp_seq)?
    } else {
        None
    };

    // Walk active branch from head_entry_id backwards to base_entry_id (transparent across forks).
    let entries = if let Some(cp) = &checkpoint
        && let Some(head) = &cp.head_entry_id
    {
        walk_branch_entries(conn, head, cp.base_entry_id.as_deref())?
    } else {
        Vec::new()
    };

    let unacked_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM channel_messages WHERE actor_id = ?1 AND stage IN ('persisted', 'delivered')",
            params![fence.actor_id],
            |r| r.get(0),
        )
        .map_err(db_err)?;

    let mut eff_stmt = conn
        .prepare(
            "SELECT idempotency_key FROM effect_intents
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND status = 'UNKNOWN'",
        )
        .map_err(db_err)?;
    let eff_keys: Vec<String> = eff_stmt
        .query_map(params![fence.actor_id, fenced.timeline_gen as i64], |r| r.get(0))
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(eff_stmt);
    let mut unresolved_effects = Vec::with_capacity(eff_keys.len());
    for k in eff_keys {
        if let Some(eff) = load_effect(conn, &fence.actor_id, fenced.timeline_gen, &k)? {
            unresolved_effects.push(eff);
        }
    }

    let mut trap_stmt = conn
        .prepare(
            "SELECT trap_id FROM traps
             WHERE actor_id = ?1 AND status IN ('OPEN', 'APPROVED') AND consumed_at_ms IS NULL
               AND kind != ?2",
        )
        .map_err(db_err)?;
    let trap_ids: Vec<String> = trap_stmt
        .query_map(
            params![fence.actor_id, AUTO_WORKSPACE_APPLY_TRAP_KIND],
            |r| r.get(0),
        )
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(trap_stmt);
    let mut pending_traps = Vec::with_capacity(trap_ids.len());
    for tid in trap_ids {
        if let Some(tr) = load_trap(conn, &tid)? {
            pending_traps.push(tr);
        }
    }

    let grants = list_grants(conn, &fence.actor_id)?;

    Ok(BootstrapSnapshot {
        actor: fenced.actor,
        checkpoint,
        entries,
        unacked_count: unacked_count as u64,
        unresolved_effects,
        pending_traps,
        grants,
    })
}

pub fn add_grant(
    conn: &Connection,
    actor_id: &str,
    grant: GrantSpec,
    now_ms: TimestampMs,
) -> Result<CapabilityGrant, KernelError> {
    let actor = get_actor(conn, actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {actor_id}"),
        )
    })?;
    let rec = insert_grant(conn, actor_id, &grant, now_ms)?;
    append_journal(
        conn,
        actor_id,
        actor.lease_epoch,
        event_types::GRANT_ADDED,
        Some(&actor.root_correlation_id),
        None,
        &json!({ "grant_id": rec.grant_id, "resource_pattern": rec.resource_pattern }),
        now_ms,
    )?;
    Ok(rec)
}

pub fn revoke_grant(
    conn: &Connection,
    actor_id: &str,
    grant_id: &GrantId,
    now_ms: TimestampMs,
) -> Result<GrantRevocationOutcome, KernelError> {
    let actor = get_actor(conn, actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {actor_id}"),
        )
    })?;
    let before = list_grants(conn, actor_id)?;
    let mut revoked = BTreeMap::new();
    if !revoke_actor_grant(conn, &actor, grant_id, now_ms)? {
        return Ok(GrantRevocationOutcome::default());
    }
    revoked.insert(actor.actor_id.clone(), vec![grant_id.clone()]);
    let mut pending = VecDeque::from([(actor.actor_id, before)]);
    while let Some((parent_id, parent_before)) = pending.pop_front() {
        let parent_after = list_grants(conn, &parent_id)?;
        let mut stmt = conn
            .prepare("SELECT actor_id FROM actors WHERE parent_actor_id = ?1")
            .map_err(db_err)?;
        let children = stmt
            .query_map([&parent_id], |row| row.get::<_, ActorId>(0))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        for child_id in children {
            let Some(child) = get_actor(conn, &child_id)? else { continue };
            let child_before = list_grants(conn, &child_id)?;
            let mut lost = Vec::new();
            for grant in &child_before {
                if grant.policy == GrantPolicy::Deny
                    || grant.revoked_at_ms.is_some()
                    || grant.expires_at_ms.is_some_and(|expiry| expiry <= now_ms)
                {
                    continue;
                }
                let spec = GrantSpec {
                    resource_pattern: grant.resource_pattern.clone(),
                    actions: grant.actions.clone(),
                    policy: grant.policy,
                    constraints: grant.constraints.clone(),
                    expires_at_ms: grant.expires_at_ms,
                };
                // Keep grants that are still covered by another parent rule and
                // grants that were independently provisioned by the trusted host.
                if validate_child_grants(&parent_before, std::slice::from_ref(&spec), now_ms).is_ok()
                    && validate_child_grants(&parent_after, &[spec], now_ms).is_err()
                    && revoke_actor_grant(conn, &child, &grant.grant_id, now_ms)?
                {
                    lost.push(grant.grant_id.clone());
                }
            }
            if !lost.is_empty() {
                revoked.insert(child_id.clone(), lost);
                pending.push_back((child_id, child_before));
            }
        }
    }
    let mut denied_traps = Vec::new();
    for (id, grant_ids) in &revoked {
        let mut stmt = conn.prepare(
            "SELECT t.trap_id FROM traps t JOIN effect_intents e
                 ON t.actor_id = e.actor_id AND t.effect_key = e.idempotency_key
             WHERE t.actor_id = ?1 AND t.kind = 'permission_approval'
                 AND t.status IN ('OPEN', 'APPROVED') AND t.consumed_at_ms IS NULL
                 AND e.timeline_gen = (SELECT timeline_gen FROM actors WHERE actor_id = t.actor_id)
                 AND e.status = 'AWAITING_TRAP'",
        ).map_err(db_err)?;
        let ids = stmt.query_map([id], |row| row.get::<_, TrapId>(0))
            .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
        for trap_id in ids {
            if let Some(trap) = load_trap(conn, &trap_id)?
                && trap.prompt.get("grant_id").and_then(JsonValue::as_str)
                    .is_some_and(|grant| grant_ids.iter().any(|id| id == grant))
            {
                denied_traps.push(resolve_trap(conn, ResolveTrapParams {
                    trap_id,
                    decision: TrapDecision::Deny,
                    payload: None,
                    resolved_by: GRANT_REVOCATION_RESOLVER.into(),
                    now_ms,
                })?);
            }
        }
    }
    Ok(GrantRevocationOutcome { grants: revoked, denied_traps })
}

fn revoke_actor_grant(
    conn: &Connection,
    actor: &ActorRecord,
    grant_id: &GrantId,
    now_ms: TimestampMs,
) -> Result<bool, KernelError> {
    let actor_id = &actor.actor_id;
    let changed = conn
        .execute(
            "UPDATE capability_grants SET revoked_at_ms = ?3
             WHERE actor_id = ?1 AND grant_id = ?2 AND revoked_at_ms IS NULL",
            params![actor_id, grant_id, now_ms],
        )
        .map_err(db_err)?;
    if changed > 0 {
        append_journal(
            conn,
            actor_id,
            actor.lease_epoch,
            event_types::GRANT_REVOKED,
            Some(&actor.root_correlation_id),
            None,
            &json!({ "grant_id": grant_id }),
            now_ms,
        )?;
    }
    Ok(changed > 0)
}

pub fn set_grant_policies(
    conn: &Connection,
    actor_id: &str,
    policies: BTreeMap<GrantId, GrantPolicy>,
    now_ms: TimestampMs,
) -> Result<Vec<CapabilityGrant>, KernelError> {
    let actor = get_actor(conn, actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            format!("actor not found: {actor_id}"),
        )
    })?;
    let mut grants = list_grants(conn, actor_id)?;
    for (id, policy) in policies {
        let grant = grants
            .iter_mut()
            .find(|grant| {
                grant.grant_id == id
                    && grant.revoked_at_ms.is_none()
                    && grant.expires_at_ms.is_none_or(|expiry| expiry > now_ms)
            })
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("grant {id} is not active for this actor"),
                )
            })?;
        let previous = grant.policy;
        if previous == GrantPolicy::Deny || policy == GrantPolicy::Deny {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "only allow and ask grants can be switched",
            ));
        }
        if previous == policy {
            continue;
        }
        conn.execute(
            "UPDATE capability_grants SET policy = ?3 WHERE actor_id = ?1 AND grant_id = ?2",
            params![actor_id, id, policy.as_str()],
        )
        .map_err(db_err)?;
        append_journal(
            conn,
            actor_id,
            actor.lease_epoch,
            event_types::GRANT_POLICY_CHANGED,
            Some(&actor.root_correlation_id),
            None,
            &json!({
                "grant_id": id,
                "resource_pattern": grant.resource_pattern,
                "previous_policy": previous,
                "policy": policy,
            }),
            now_ms,
        )?;
        grant.policy = policy;
    }
    Ok(grants)
}

pub fn list_grants(conn: &Connection, actor_id: &str) -> Result<Vec<CapabilityGrant>, KernelError> {
    let mut stmt = conn
        .prepare(
            "SELECT grant_id, actor_id, resource_pattern, actions_json, policy,
                    constraints_json, expires_at_ms, revoked_at_ms, created_at_ms
             FROM capability_grants WHERE actor_id = ?1 ORDER BY created_at_ms ASC",
        )
        .map_err(db_err)?;

    let rows = stmt
        .query_map(params![actor_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, Option<i64>>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;

    let mut out = Vec::with_capacity(rows.len());
    for t in rows {
        let policy = GrantPolicy::from_db_str(&t.4).ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::InternalError,
                format!("invalid grant policy: {}", t.4),
            )
        })?;
        let constraints: GrantConstraints = from_json_str("grant constraints", &t.5)?;
        out.push(CapabilityGrant {
            grant_id: t.0,
            actor_id: t.1,
            resource_pattern: t.2,
            actions: from_json_str("grant actions", &t.3)?,
            policy,
            constraints,
            expires_at_ms: t.6,
            revoked_at_ms: t.7,
            created_at_ms: t.8,
        });
    }
    Ok(out)
}

pub fn list_actors(
    conn: &Connection,
    status: Option<ActorStatus>,
    parent_actor_id: Option<&str>,
    limit: u32,
    before: Option<(i64, &str)>,
) -> Result<Vec<ActorRecord>, KernelError> {
    let mut stmt = conn
        .prepare(
            "SELECT actor_id FROM actors
             WHERE (?1 IS NULL OR status = ?1)
               AND (?2 IS NULL OR parent_actor_id = ?2)
               AND (?4 IS NULL OR created_at_ms < ?4 OR (created_at_ms = ?4 AND actor_id < ?5))
             ORDER BY created_at_ms DESC, actor_id DESC
             LIMIT ?3",
        )
        .map_err(db_err)?;
    let status_s = status.map(|s| s.as_str().to_string());
    let ids: Vec<String> = stmt
        .query_map(
            params![
                status_s,
                parent_actor_id,
                limit.clamp(1, 500) as i64,
                before.map(|v| v.0),
                before.map(|v| v.1)
            ],
            |r| r.get(0),
        )
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(stmt);

    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(a) = get_actor(conn, &id)? {
            out.push(a);
        }
    }
    Ok(out)
}

pub fn list_effects(
    conn: &Connection,
    actor_id: &str,
    status: Option<EffectStatus>,
) -> Result<Vec<EffectIntentRecord>, KernelError> {
    let Some(fenced) = load_actor_internal(conn, actor_id)? else {
        return Ok(Vec::new());
    };
    let status_s = status.map(|s| s.as_str().to_string());
    let mut stmt = conn
        .prepare(
            "SELECT idempotency_key FROM effect_intents
             WHERE actor_id = ?1 AND timeline_gen = ?2 AND (?3 IS NULL OR status = ?3)
             ORDER BY created_at_ms ASC",
        )
        .map_err(db_err)?;
    let keys: Vec<String> = stmt
        .query_map(params![actor_id, fenced.timeline_gen as i64, status_s], |r| r.get(0))
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(stmt);

    let mut out = Vec::with_capacity(keys.len());
    for k in keys {
        if let Some(e) = load_effect(conn, actor_id, fenced.timeline_gen, &k)? {
            out.push(e);
        }
    }
    Ok(out)
}

pub fn list_traps(
    conn: &Connection,
    actor_id: Option<&str>,
    status: Option<TrapStatus>,
) -> Result<Vec<TrapRecord>, KernelError> {
    let status_s = status.map(|s| s.as_str().to_string());
    let mut stmt = conn
        .prepare(
            "SELECT trap_id FROM traps
             WHERE (?1 IS NULL OR actor_id = ?1)
               AND (?2 IS NULL OR status = ?2)
             ORDER BY created_at_ms ASC",
        )
        .map_err(db_err)?;
    let ids: Vec<String> = stmt
        .query_map(params![actor_id, status_s], |r| r.get(0))
        .map_err(db_err)?
        .collect::<Result<_, _>>()
        .map_err(db_err)?;
    drop(stmt);

    let mut out = Vec::with_capacity(ids.len());
    for tid in ids {
        if let Some(t) = load_trap(conn, &tid)? {
            out.push(t);
        }
    }
    Ok(out)
}

pub fn find_due_wake_actors(
    conn: &Connection,
    now_ms: TimestampMs,
) -> Result<Vec<ActorId>, KernelError> {
    due_wake_actors(conn, now_ms, None)
}

fn due_wake_actors(
    conn: &Connection,
    now_ms: TimestampMs,
    actor_id: Option<&str>,
) -> Result<Vec<ActorId>, KernelError> {
    let mut stmt = conn
        .prepare(concat!(
            "SELECT actor_id FROM actors
             WHERE (?2 IS NULL OR actor_id = ?2)
               AND status IN ('CREATED', 'PARKED')
               AND pause_requested = 0
               AND kill_requested = 0
               AND wait_traps_json IS NULL
               AND (
                   (wake_at_ms IS NOT NULL AND wake_at_ms <= ?1)
                   OR (
                       wake_at_ms IS NULL
                       AND EXISTS (
                           SELECT 1 FROM channel_messages c
                           WHERE c.actor_id = actors.actor_id
                             AND c.stage IN ('persisted', 'delivered')
                             AND (
                                 wait_actors_json IS NULL OR NOT EXISTS (
                                     SELECT 1 FROM json_each(actors.wait_actors_json, '$.child_actor_ids') waited
                                     WHERE (c.sender_kind = 'system' AND c.idempotency_key = 'child_exited:' || waited.value)
                                        OR (c.sender_kind = 'actor' AND c.sender_id = waited.value)
                                 )
                             )
                       )
                   )
                   OR (
                       wait_actors_json IS NOT NULL
                       AND (
                           SELECT COUNT(*) FROM json_each(actors.wait_actors_json, '$.child_actor_ids') waited
                           JOIN actors child ON child.actor_id = waited.value AND child.parent_actor_id = actors.actor_id
                           WHERE child.status IN ('TERMINATED', 'FAILED') OR ",
                           matching_child_receipt!(
                               "actors.actor_id",
                               "child.actor_id",
                               "COALESCE((SELECT value FROM json_each(actors.wait_actors_json, '$.message_correlations') WHERE key = child.actor_id), json_extract(actors.wait_actors_json, '$.correlation_id'))"
                           ),
                        ") >= CASE json_extract(wait_actors_json, '$.mode')
                           WHEN 'all' THEN json_array_length(wait_actors_json, '$.child_actor_ids')
                           ELSE 1 END
                   )
               )",
        ))
        .map_err(db_err)?;
    let ids = stmt
        .query_map(params![now_ms, actor_id], |r| r.get(0))
        .map_err(db_err)?
        .collect::<Result<Vec<String>, _>>()
        .map_err(db_err)?;
    Ok(ids)
}

/// Revokes OPEN traps owned by `fence.actor_id` (e.g. zombie traps after preemption/cancel),
/// settles linked `AWAITING_TRAP` effects to `CANCELLED`, and releases reserved budget.
pub fn cancel_traps(conn: &Connection, p: CancelTrapsParams) -> Result<Vec<TrapId>, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    let mut cancelled = Vec::new();
    let mut current_reserved = fenced.actor.reserved_usage.clone();

    for trap_id in &p.trap_ids {
        let Some(trap) = load_trap(conn, trap_id)? else {
            continue;
        };
        if trap.actor_id != p.fence.actor_id
            || trap.status != TrapStatus::Open
            || trap.kind == AUTO_WORKSPACE_APPLY_TRAP_KIND
        {
            continue;
        }
        conn.execute(
            "UPDATE traps
             SET status = 'CANCELLED', resolved_by = 'actor:cancel_traps', resolved_at_ms = ?2
             WHERE trap_id = ?1",
            params![trap_id, p.fence.now_ms],
        )
        .map_err(db_err)?;

        if let Some(effect) = load_effect(
            conn,
            &trap.actor_id,
            fenced.timeline_gen,
            &trap.effect_key,
        )?
            && effect.status == EffectStatus::AwaitingTrap
        {
            current_reserved = current_reserved.saturating_sub(&effect.reserved);
            let zero_json = to_json_str("zero", &UsageTotals::default())?;
            conn.execute(
                "UPDATE effect_intents
                 SET status = 'CANCELLED', retryable = 0, reserved_json = ?4, settled_at_ms = ?5
                 WHERE actor_id = ?1 AND timeline_gen = ?2 AND idempotency_key = ?3",
                params![
                    trap.actor_id,
                    fenced.timeline_gen as i64,
                    trap.effect_key,
                    zero_json,
                    p.fence.now_ms
                ],
            )
            .map_err(db_err)?;
        }

        append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            "trap.cancelled",
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({ "trap_id": trap_id, "effect_key": trap.effect_key }),
            p.fence.now_ms,
        )?;
        cancelled.push(trap_id.clone());
    }

    if !cancelled.is_empty() {
        let reserved_json = to_json_str("reserved_usage", &current_reserved)?;
        conn.execute(
            "UPDATE actors
             SET reserved_usage_json = ?2, wait_traps_json = NULL, updated_at_ms = ?3
             WHERE actor_id = ?1",
            params![p.fence.actor_id, reserved_json, p.fence.now_ms],
        )
        .map_err(db_err)?;
    }

    Ok(cancelled)
}

/// Schedules (or idempotently replaces) a persistent named alarm for the actor.
pub fn schedule_alarm(
    conn: &Connection,
    p: ScheduleAlarmParams,
) -> Result<AlarmRecord, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    if p.key.trim().is_empty() || p.key == PARK_WAKE_ALARM_KEY {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("invalid alarm key '{}'", p.key),
        ));
    }
    let next_fire_at_ms = compute_initial_fire_ms(&p.trigger, p.fence.now_ms)?;
    let trigger_json = to_json_str("alarm_trigger", &p.trigger)?;
    let payload_json = to_json_str("alarm_payload", &p.payload)?;

    conn.execute(
        "INSERT INTO actor_alarms
            (actor_id, alarm_key, trigger_json, payload_json, next_fire_at_ms, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(actor_id, alarm_key) DO UPDATE SET
            trigger_json = excluded.trigger_json,
            payload_json = excluded.payload_json,
            next_fire_at_ms = excluded.next_fire_at_ms,
            updated_at_ms = excluded.updated_at_ms",
        params![
            p.fence.actor_id,
            p.key,
            trigger_json,
            payload_json,
            next_fire_at_ms,
            p.fence.now_ms
        ],
    )
    .map_err(db_err)?;

    append_journal(
        conn,
        &p.fence.actor_id,
        p.fence.epoch,
        "alarm.scheduled",
        Some(&fenced.actor.root_correlation_id),
        None,
        &json!({ "key": p.key, "next_fire_at_ms": next_fire_at_ms }),
        p.fence.now_ms,
    )?;

    Ok(AlarmRecord {
        actor_id: p.fence.actor_id,
        key: p.key,
        trigger: p.trigger,
        payload: p.payload,
        next_fire_at_ms,
        created_at_ms: p.fence.now_ms,
        updated_at_ms: p.fence.now_ms,
    })
}

pub fn cancel_alarm(conn: &Connection, p: CancelAlarmParams) -> Result<bool, KernelError> {
    let fenced = verify_lease_fence(conn, &p.fence)?;
    let changed = conn
        .execute(
            "DELETE FROM actor_alarms WHERE actor_id = ?1 AND alarm_key = ?2",
            params![p.fence.actor_id, p.key],
        )
        .map_err(db_err)?;
    if changed > 0 {
        append_journal(
            conn,
            &p.fence.actor_id,
            p.fence.epoch,
            "alarm.cancelled",
            Some(&fenced.actor.root_correlation_id),
            None,
            &json!({ "key": p.key }),
            p.fence.now_ms,
        )?;
    }
    Ok(changed > 0)
}

pub fn list_alarms(conn: &Connection, fence: &LeaseFence) -> Result<Vec<AlarmRecord>, KernelError> {
    verify_lease_fence(conn, fence)?;
    let mut stmt = conn
        .prepare(
            "SELECT actor_id, alarm_key, trigger_json, payload_json, next_fire_at_ms, created_at_ms, updated_at_ms
             FROM actor_alarms
             WHERE actor_id = ?1 AND alarm_key != ?2
             ORDER BY next_fire_at_ms ASC, alarm_key ASC",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map(params![fence.actor_id, PARK_WAKE_ALARM_KEY], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;

    let mut out = Vec::with_capacity(rows.len());
    for (actor_id, key, trigger_s, payload_s, next_fire_at_ms, created_at_ms, updated_at_ms) in rows
    {
        out.push(AlarmRecord {
            actor_id,
            key,
            trigger: from_json_str("alarm_trigger", &trigger_s)?,
            payload: from_json_str("alarm_payload", &payload_s)?,
            next_fire_at_ms,
            created_at_ms,
            updated_at_ms,
        });
    }
    Ok(out)
}

pub fn has_due_alarms(conn: &Connection, now_ms: TimestampMs) -> Result<bool, KernelError> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1
                FROM actor_alarms a
                JOIN actors act ON act.actor_id = a.actor_id
                WHERE a.next_fire_at_ms <= ?1
                  AND act.status NOT IN ('TERMINATED', 'FAILED')
                  AND act.kill_requested = 0
            )",
        )
        .map_err(db_err)?;
    stmt.query_row(params![now_ms], |r| r.get(0))
        .map_err(db_err)
}

/// Atomically fires all due alarms across `actor_alarms` (including unified `__park_wake__`),
/// admitting `alarm_fired` messages for named alarms and advancing recurring schedules.
pub fn fire_due_alarms(
    conn: &Connection,
    now_ms: TimestampMs,
) -> Result<Vec<ActorId>, KernelError> {
    let mut stmt = conn
        .prepare(
            "SELECT a.actor_id, a.alarm_key, a.trigger_json, a.payload_json, a.next_fire_at_ms
             FROM actor_alarms a
             JOIN actors act ON act.actor_id = a.actor_id
             WHERE a.next_fire_at_ms <= ?1
               AND act.status NOT IN ('TERMINATED', 'FAILED')
               AND act.kill_requested = 0
             ORDER BY a.next_fire_at_ms ASC",
        )
        .map_err(db_err)?;
    let due = stmt
        .query_map(params![now_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;
    drop(stmt);

    let mut wake_actors = Vec::new();
    for (actor_id, key, trigger_s, payload_s, scheduled_at_ms) in due {
        if key == PARK_WAKE_ALARM_KEY {
            conn.execute(
                "DELETE FROM actor_alarms WHERE actor_id = ?1 AND alarm_key = ?2",
                params![actor_id, key],
            )
            .map_err(db_err)?;
            conn.execute(
                "UPDATE actors SET wake_at_ms = NULL, updated_at_ms = ?2 WHERE actor_id = ?1",
                params![actor_id, now_ms],
            )
            .map_err(db_err)?;
            if !wake_actors.contains(&actor_id) {
                wake_actors.push(actor_id);
            }
            continue;
        }

        let trigger: AlarmTrigger = from_json_str("alarm_trigger", &trigger_s)?;
        let payload: JsonValue = from_json_str("alarm_payload", &payload_s)?;

        if let Some(next_ms) = compute_next_fire_ms(&trigger, scheduled_at_ms, now_ms)? {
            conn.execute(
                "UPDATE actor_alarms SET next_fire_at_ms = ?3, updated_at_ms = ?4
                 WHERE actor_id = ?1 AND alarm_key = ?2",
                params![actor_id, key, next_ms, now_ms],
            )
            .map_err(db_err)?;
        } else {
            conn.execute(
                "DELETE FROM actor_alarms WHERE actor_id = ?1 AND alarm_key = ?2",
                params![actor_id, key],
            )
            .map_err(db_err)?;
        }

        let admit = admit_message(
            conn,
            AdmitMessageParams {
                actor_id: actor_id.clone(),
                idempotency_key: format!("alarm:{key}:{scheduled_at_ms}"),
                priority: MessagePriority::Normal,
                sender: SenderIdentity {
                    kind: SenderKind::System,
                    id: "kernel:alarm".into(),
                },
                correlation_id: None,
                causation_ref: None,
                payload: json!({
                    "kind": "alarm_fired",
                    "key": key,
                    "scheduled_at_ms": scheduled_at_ms,
                    "fired_at_ms": now_ms,
                    "payload": payload,
                }),
                now_ms,
            },
        )?;
        if admit.should_wake && !wake_actors.contains(&actor_id) {
            wake_actors.push(actor_id);
        }
    }

    Ok(wake_actors)
}

/// Computes an actor's recursion depth in the `parent_actor_id` lineage tree (root = 0).
pub fn actor_spawn_depth(conn: &Connection, actor_id: &str) -> Result<u32, KernelError> {
    let depth: i64 = conn
        .query_row(
            "WITH RECURSIVE anc(id, parent_id, d) AS (
                SELECT actor_id, parent_actor_id, 0 FROM actors WHERE actor_id = ?1
                UNION ALL
                SELECT a.actor_id, a.parent_actor_id, anc.d + 1
                FROM actors a
                JOIN anc ON a.actor_id = anc.parent_id
                WHERE anc.d < 64
             )
             SELECT COALESCE(MAX(d), 0) FROM anc",
            params![actor_id],
            |r| r.get(0),
        )
        .map_err(db_err)?;
    Ok(depth.max(0) as u32)
}

pub fn find_expired_lease_actors(
    conn: &Connection,
    now_ms: TimestampMs,
) -> Result<Vec<(ActorId, LeaseEpoch)>, KernelError> {
    let mut stmt = conn
        .prepare(
            "SELECT actor_id, lease_epoch FROM actors
             WHERE status IN ('STARTING', 'ACTIVE')
               AND lease_expires_at_ms IS NOT NULL
               AND lease_expires_at_ms <= ?1",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map(params![now_ms], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as LeaseEpoch))
        })
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;
    Ok(rows)
}

/// Transaction E read query: single-actor or recursive subtree journal backfill.
pub fn read_journal(
    conn: &Connection,
    actor_id: &str,
    from_seq: JournalSeq,
    include_children: bool,
) -> Result<Vec<JournalEvent>, KernelError> {
    let mut out = Vec::new();
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<JournalEvent> {
        let payload_s: String = r.get(6)?;
        Ok(JournalEvent {
            actor_id: r.get(0)?,
            seq: r.get::<_, i64>(1)? as JournalSeq,
            epoch: r.get::<_, i64>(2)? as LeaseEpoch,
            event_type: r.get(3)?,
            correlation_id: r.get(4)?,
            causation_ref: r.get(5)?,
            payload: serde_json::from_str(&payload_s).unwrap_or(JsonValue::Null),
            created_at_ms: r.get(7)?,
        })
    };

    if !include_children {
        let mut stmt = conn
            .prepare_cached(
                "SELECT actor_id, seq, epoch, event_type, correlation_id, causation_ref, payload_json, created_at_ms
                 FROM journal_events
                 WHERE actor_id = ?1 AND seq > ?2
                 ORDER BY seq ASC",
            )
            .map_err(db_err)?;
        for ev in stmt
            .query_map(params![actor_id, from_seq as i64], map_row)
            .map_err(db_err)?
        {
            out.push(ev.map_err(db_err)?);
        }
    } else {
        let mut stmt = conn
            .prepare_cached(
                "WITH RECURSIVE tree(actor_id, is_root) AS (
                    SELECT actor_id, 1 FROM actors WHERE actor_id = ?1
                    UNION ALL
                    SELECT a.actor_id, 0 FROM actors a
                    JOIN tree t ON a.parent_actor_id = t.actor_id
                 )
                 SELECT j.actor_id, j.seq, j.epoch, j.event_type, j.correlation_id,
                        j.causation_ref, j.payload_json, j.created_at_ms
                 FROM journal_events j
                 JOIN tree t ON j.actor_id = t.actor_id
                 WHERE (t.is_root = 1 AND j.seq > ?2) OR (t.is_root = 0 AND j.seq > 0)
                 ORDER BY j.created_at_ms ASC, j.actor_id ASC, j.seq ASC",
            )
            .map_err(db_err)?;
        for ev in stmt
            .query_map(params![actor_id, from_seq as i64], map_row)
            .map_err(db_err)?
        {
            out.push(ev.map_err(db_err)?);
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::migrate;
    use duya_protocol::{BudgetSpec, HarnessSpec, SupervisionPolicy};

    fn setup_actor(conn: &Connection, actor_id: &str) {
        let now = 1_000_i64;
        create_actor(
            conn,
            CreateActorParams {
                actor_id: actor_id.into(),
                parent_actor_id: None,
                root_correlation_id: "corr-walk".into(),
                harness_spec: HarnessSpec::Template {
                    name: "test".into(),
                },
                mounts: vec![],
                environment: None,
                grants: vec![],
                budget: BudgetSpec::default(),
                supervision: SupervisionPolicy::default(),
                metadata: json!({}),
                max_consecutive_failures: 3,
                now_ms: now,
            },
        )
        .unwrap();
    }

    fn insert_entry(
        conn: &Connection,
        actor_id: &str,
        entry_id: &str,
        seq: i64,
        parent_id: Option<&str>,
    ) {
        let (enc, bytes) = encode_json_blob(&json!({ "id": entry_id })).unwrap();
        conn.execute(
            "INSERT INTO state_entries (entry_id, actor_id, entry_seq, parent_id, kind, encoding, data_bytes, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, 'msg', ?5, ?6, 1000)",
            params![entry_id, actor_id, seq, parent_id, enc, bytes],
        )
        .unwrap();
    }

    #[test]
    fn walk_branch_entries_handles_missing_base_inclusive_and_cycles() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        migrate(&conn).unwrap();
        setup_actor(&conn, "act-walk");

        assert!(walk_branch_entries(&conn, "missing", None).unwrap().is_empty());

        insert_entry(&conn, "act-walk", "e1", 1, None);
        insert_entry(&conn, "act-walk", "e2", 2, Some("e1"));
        insert_entry(&conn, "act-walk", "e3", 3, Some("e2"));
        insert_entry(&conn, "act-walk", "e4", 4, Some("e3"));

        let page = walk_branch_page(&conn, "e4", None, 2).unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].entry_id, "e3");
        assert_eq!(page[1].entry_id, "e4");
        assert_eq!(walk_branch_page(&conn, "e4", Some("e4"), 2).unwrap().len(), 1);

        let full: Vec<_> = walk_branch_entries(&conn, "e4", None)
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(full, vec!["e1", "e2", "e3", "e4"]);

        let bounded: Vec<_> = walk_branch_entries(&conn, "e4", Some("e2"))
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(bounded, vec!["e2", "e3", "e4"]);

        let single: Vec<_> = walk_branch_entries(&conn, "e4", Some("e4"))
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(single, vec!["e4"]);

        let off_branch: Vec<_> = walk_branch_entries(&conn, "e4", Some("not-on-branch"))
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(off_branch, vec!["e1", "e2", "e3", "e4"]);

        // Missing intermediate parent stops cleanly.
        insert_entry(&conn, "act-walk", "e5", 5, Some("missing-parent"));
        insert_entry(&conn, "act-walk", "e6", 6, Some("e5"));
        let partial: Vec<_> = walk_branch_entries(&conn, "e6", None)
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(partial, vec!["e5", "e6"]);

        // Cycle guard terminates without looping infinitely.
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        insert_entry(&conn, "act-walk", "c1", 7, Some("c2"));
        insert_entry(&conn, "act-walk", "c2", 8, Some("c1"));
        let cycled: Vec<_> = walk_branch_entries(&conn, "c2", None)
            .unwrap()
            .into_iter()
            .map(|e| e.entry_id)
            .collect();
        assert_eq!(cycled, vec!["c1", "c2"]);
    }
}
