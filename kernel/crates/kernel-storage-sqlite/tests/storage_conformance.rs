//! Conformance tests for `kernel-storage-sqlite` covering spec §9.3 & §11.1 invariants.

use std::sync::Arc;
use std::thread;

use serde_json::json;
use tempfile::tempdir;
use ulid::Ulid;

use duya_protocol::{
    ActorStatus, BudgetSpec, ClientControlSignal, ClientListActorEntriesRequest, EffectResolution,
    EffectStatus, HarnessSpec, KernelErrorCode, MessagePriority, ParentCancelPolicy,
    ParentTerminatePolicy, SenderIdentity, SenderKind, StateEntryDraft, SupervisionPolicy,
    TrapDecision, UsageTotals,
};
use kernel_core::{
    AcceptHelloParams, AdmitMessageParams, BeginEffectOutcome, BeginEffectParams, ClaimLeaseParams,
    CommitParams, CreateActorParams, ForkActorParams, HandleCrashParams, KernelStorage, LeaseFence,
    ParkOutcome, ParkParams, ReconcileEffectParams, ResolveTrapParams, RewindActorParams,
    ScheduleAlarmParams, SettleEffectKind, SettleEffectParams, SignalActorParams, sha256_hex,
};
use kernel_storage_sqlite::{DurabilityMode, SqliteStorage, SqliteStorageConfig};

fn open_temp_store() -> (tempfile::TempDir, SqliteStorage) {
    let dir = tempdir().unwrap();
    let cfg = SqliteStorageConfig {
        db_path: dir.path().join("kernel.db"),
        durability: DurabilityMode::Full,
        max_group_size: 64,
        read_pool_size: 4,
        write_queue_capacity: 256,
    };
    let store = SqliteStorage::open(cfg).unwrap();
    (dir, store)
}

fn spawn_and_activate(
    store: &SqliteStorage,
    actor_id: &str,
    budget: BudgetSpec,
    now: i64,
) -> LeaseFence {
    store
        .create_actor(CreateActorParams {
            actor_id: actor_id.into(),
            parent_actor_id: None,
            root_correlation_id: format!("corr-{actor_id}"),
            harness_spec: HarnessSpec::Template {
                name: "test-harness".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget,
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: now,
        })
        .unwrap();

    activate_actor(store, actor_id, now)
}

fn activate_actor(store: &SqliteStorage, actor_id: &str, now: i64) -> LeaseFence {
    let token = format!("tok-{actor_id}-1");
    let token_hash = sha256_hex(token.as_bytes());
    let claim = store
        .claim_lease(ClaimLeaseParams {
            actor_id: actor_id.into(),
            lease_token_hash: token_hash.clone(),
            ttl_ms: 15_000,
            now_ms: now,
        })
        .unwrap();

    let hello = store
        .accept_hello(AcceptHelloParams {
            actor_id: actor_id.into(),
            lease_token_hash: token_hash,
            connection_id: "conn-1".into(),
            ttl_ms: 15_000,
            now_ms: now + 10,
        })
        .unwrap();
    assert_eq!(hello.epoch, claim.epoch);

    LeaseFence {
        actor_id: actor_id.into(),
        epoch: hello.epoch,
        connection_id: "conn-1".into(),
        now_ms: now + 20,
    }
}

#[test]
fn grant_revocation_preserves_alternatives_and_denies_unconsumed_approval() {
    use duya_protocol::{GrantPolicy, GrantSpec, TrapStatus};
    let (_dir, store) = open_temp_store();
    let grant = |policy| GrantSpec {
        resource_pattern: "/fs".into(),
        actions: vec!["write".into()],
        policy,
        constraints: Default::default(),
        expires_at_ms: None,
    };
    spawn_and_activate(&store, "root", BudgetSpec::default(), 1_000);
    let first = store.add_grant("root", grant(GrantPolicy::Allow), 1_030).unwrap();
    let second = store.add_grant("root", grant(GrantPolicy::Allow), 1_031).unwrap();
    store.create_actor(CreateActorParams {
        actor_id: "child".into(),
        parent_actor_id: Some("root".into()),
        root_correlation_id: "corr-root".into(),
        harness_spec: HarnessSpec::Template { name: "test".into() },
        mounts: vec![],
        environment: None,
        grants: vec![grant(GrantPolicy::Ask)],
        budget: BudgetSpec::default(),
        supervision: SupervisionPolicy::default(),
        metadata: json!({}),
        max_consecutive_failures: 3,
        now_ms: 1_040,
    }).unwrap();
    let child_grant = store.list_grants("child").unwrap().remove(0);
    let fence = activate_actor(&store, "child", 1_050);
    let mut invoke = BeginEffectParams {
        fence,
        idempotency_key: "write".into(),
        resource: "/fs".into(),
        action: "write".into(),
        args: json!({"path": "/workspace/test"}),
        side_effect: true,
        budget_estimate: UsageTotals { invocations: 1, ..Default::default() },
        ask_trap: true,
        trap_kind: Some("permission_approval".into()),
        trap_prompt: Some(json!({ "grant_id": child_grant.grant_id })),
    };
    let BeginEffectOutcome::TrapPending { trap_id } = store.begin_effect(invoke.clone()).unwrap() else {
        panic!("expected permission approval");
    };
    store.resolve_trap(ResolveTrapParams {
        trap_id,
        decision: TrapDecision::Approve,
        payload: None,
        resolved_by: "client:test".into(),
        now_ms: 1_080,
    }).unwrap();

    let outcome = store.revoke_grant("root", &first.grant_id, 1_090).unwrap();
    assert_eq!(outcome.grants.len(), 1);
    assert!(outcome.denied_traps.is_empty());
    assert_eq!(store.list_grants("child").unwrap()[0].revoked_at_ms, None);

    let outcome = store.revoke_grant("root", &second.grant_id, 1_100).unwrap();
    assert_eq!(outcome.grants["child"], [child_grant.grant_id]);
    assert_eq!(outcome.denied_traps[0].trap.status, TrapStatus::Denied);
    assert_eq!(store.get_actor("child").unwrap().unwrap().reserved_usage.invocations, 0);

    // A newly added grant has a different identity; it must not resurrect the
    // old child grant or reuse the cancelled approval under the same effect key.
    store.add_grant("root", grant(GrantPolicy::Allow), 1_110).unwrap();
    let new_grant = store.add_grant("child", grant(GrantPolicy::Ask), 1_111).unwrap();
    invoke.fence.now_ms = 1_120;
    invoke.trap_prompt = Some(json!({ "grant_id": new_grant.grant_id }));
    assert!(matches!(store.begin_effect(invoke).unwrap(),
        BeginEffectOutcome::CachedError { error } if error.code == KernelErrorCode::TrapDenied));
    assert_eq!(store.list_grants("child").unwrap()[0].revoked_at_ms, Some(1_100));
}

#[test]
fn actor_list_cursor_handles_equal_creation_times() {
    let (_dir, store) = open_temp_store();
    for id in ["a", "b", "c"] {
        spawn_and_activate(&store, id, BudgetSpec::default(), 1_000);
    }
    let first = store.list_actors(None, None, 2, None).unwrap();
    assert_eq!(
        first
            .iter()
            .map(|a| a.actor_id.as_str())
            .collect::<Vec<_>>(),
        ["c", "b"]
    );
    let last = first.last().unwrap();
    let next = store
        .list_actors(None, None, 2, Some((last.created_at_ms, &last.actor_id)))
        .unwrap();
    assert_eq!(
        next.iter().map(|a| a.actor_id.as_str()).collect::<Vec<_>>(),
        ["a"]
    );
}

#[test]
fn child_budget_ratio_uses_remaining_subtree_quota() {
    use duya_protocol::{GrantConstraints, GrantPolicy, GrantSpec};
    use kernel_core::SpawnChildParams;
    let (_dir, store) = open_temp_store();
    let parent = spawn_and_activate(
        &store,
        "ratio-parent",
        BudgetSpec {
            max_input_tokens: Some(1000),
            max_read_bytes: Some(1000),
            max_steps: Some(100),
            max_wall_time_ms: Some(1000),
            ..Default::default()
        },
        1_000,
    );
    store
        .add_grant(
            "ratio-parent",
            GrantSpec {
                resource_pattern: "/actors".into(),
                actions: vec!["spawn".into()],
                policy: GrantPolicy::Allow,
                constraints: GrantConstraints::default(),
                expires_at_ms: None,
            },
            1_010,
        )
        .unwrap();
    store.charge_read_bytes(&parent, 100).unwrap();
    let params = SpawnChildParams {
        fence: parent.clone(),
        actor: CreateActorParams {
            actor_id: "ratio-child".into(),
            parent_actor_id: Some("ratio-parent".into()),
            root_correlation_id: "root".into(),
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
            now_ms: 1_020,
        },
        idempotency_key: "ratio".into(),
        request_hash: "hash".into(),
        initial_message: None,
        budget_ratio_bps: Some(2500),
    };
    store.spawn_child(params.clone()).unwrap();
    let child = store.get_actor("ratio-child").unwrap().unwrap();
    assert_eq!(child.budget.max_input_tokens, Some(250));
    assert_eq!(child.budget.max_read_bytes, Some(225));
    assert_eq!(child.budget.max_steps, Some(25));
    assert_eq!(child.budget.max_wall_time_ms, Some(245));
    let mut invalid = params;
    invalid.idempotency_key = "invalid".into();
    invalid.budget_ratio_bps = Some(0);
    assert_eq!(
        store.spawn_child(invalid).unwrap_err().code,
        KernelErrorCode::InvalidArgument
    );
}

#[test]
fn actor_send_preserves_correlation_and_trusted_sender() {
    use duya_protocol::{GrantConstraints, GrantPolicy, GrantSpec, SyscallSendRequest};
    let (_dir, store) = open_temp_store();
    let sender = spawn_and_activate(&store, "sender", BudgetSpec::default(), 1_000);
    let receiver = spawn_and_activate(&store, "receiver", BudgetSpec::default(), 1_000);
    store
        .add_grant(
            "sender",
            GrantSpec {
                resource_pattern: "/actors/receiver".into(),
                actions: vec!["send".into()],
                policy: GrantPolicy::Allow,
                constraints: GrantConstraints::default(),
                expires_at_ms: None,
            },
            1_010,
        )
        .unwrap();
    store
        .send_actor_message(
            &sender,
            SyscallSendRequest {
                target_actor_id: "receiver".into(),
                payload: json!({"sender_actor_id": "forged"}),
                priority: None,
                idempotency_key: "task-1".into(),
                correlation_id: Some("task-1".into()),
            },
        )
        .unwrap();
    let message = store.deliver_next_message(&receiver).unwrap().unwrap();
    assert_eq!(message.correlation_id.as_deref(), Some("task-1"));
    assert_eq!(message.sender.kind, SenderKind::Actor);
    assert_eq!(message.sender.id, "sender");
}

#[test]
fn actor_wait_accepts_matching_durable_child_receipt_before_park() {
    use duya_protocol::{
        ActorWaitBarrier, ActorWaitMode, GrantConstraints, GrantPolicy, GrantSpec,
    };
    let (_dir, store) = open_temp_store();
    let parent = spawn_and_activate(&store, "parent-wait", BudgetSpec::default(), 1_000);
    store
        .create_actor(CreateActorParams {
            actor_id: "child-wait".into(),
            parent_actor_id: Some("parent-wait".into()),
            root_correlation_id: "root".into(),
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
            now_ms: 1_001,
        })
        .unwrap();
    store
        .add_grant(
            "parent-wait",
            GrantSpec {
                resource_pattern: "/actors/child-wait".into(),
                actions: vec!["wait".into()],
                policy: GrantPolicy::Allow,
                constraints: GrantConstraints::default(),
                expires_at_ms: None,
            },
            1_002,
        )
        .unwrap();
    store
        .admit_message(AdmitMessageParams {
            actor_id: "parent-wait".into(),
            idempotency_key: "receipt".into(),
            priority: MessagePriority::Normal,
            sender: SenderIdentity {
                kind: SenderKind::Actor,
                id: "child-wait".into(),
            },
            correlation_id: Some("task".into()),
            causation_ref: None,
            payload: json!({}),
            now_ms: 1_003,
        })
        .unwrap();
    let outcome = store
        .try_park(ParkParams {
            fence: parent,
            expected_checkpoint_seq: 0,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_traps: None,
            wait_actors: Some(ActorWaitBarrier {
                child_actor_ids: vec!["child-wait".into()],
                mode: ActorWaitMode::Any,
                correlation_id: "task".into(),
                message_correlations: Default::default(),
            }),
            reason: None,
        })
        .unwrap();
    assert!(matches!(outcome, ParkOutcome::ActorsReady { results, .. } if results.len() == 1));
}

#[test]
fn child_entries_require_direct_parent_and_explicit_grant() {
    use duya_protocol::{GrantConstraints, GrantPolicy, GrantSpec};
    let (_dir, store) = open_temp_store();
    let parent = spawn_and_activate(&store, "entries-parent", BudgetSpec::default(), 1_000);
    let stranger = spawn_and_activate(&store, "entries-stranger", BudgetSpec::default(), 1_000);
    store
        .create_actor(CreateActorParams {
            actor_id: "entries-child".into(),
            parent_actor_id: Some("entries-parent".into()),
            root_correlation_id: "root".into(),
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
            now_ms: 1_001,
        })
        .unwrap();
    let req = ClientListActorEntriesRequest {
        actor_id: "entries-child".into(),
        head_entry_id: None,
        after_seq: None,
        limit: Some(1000),
    };
    assert_eq!(
        store.list_child_entries(&parent, &req).unwrap_err().code,
        KernelErrorCode::CapabilityDenied
    );
    for id in ["entries-parent", "entries-stranger"] {
        store
            .add_grant(
                id,
                GrantSpec {
                    resource_pattern: "/actors/entries-child".into(),
                    actions: vec!["read_entries".into()],
                    policy: GrantPolicy::Allow,
                    constraints: GrantConstraints::default(),
                    expires_at_ms: None,
                },
                1_002,
            )
            .unwrap();
    }
    assert_eq!(
        store.list_child_entries(&stranger, &req).unwrap_err().code,
        KernelErrorCode::CapabilityDenied
    );
    assert!(
        store
            .list_child_entries(&parent, &req)
            .unwrap()
            .entries
            .is_empty()
    );
    let token = sha256_hex(b"entries-child-token");
    let claim = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "entries-child".into(),
            lease_token_hash: token.clone(),
            ttl_ms: 15_000,
            now_ms: 1_003,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "entries-child".into(),
            lease_token_hash: token,
            connection_id: "child-connection".into(),
            ttl_ms: 15_000,
            now_ms: 1_004,
        })
        .unwrap();
    let child = LeaseFence {
        actor_id: "entries-child".into(),
        epoch: claim.epoch,
        connection_id: "child-connection".into(),
        now_ms: 1_005,
    };
    store
        .commit(CommitParams {
            fence: child,
            expected_checkpoint_seq: 0,
            control_state: None,
            append_entries: vec![
                StateEntryDraft {
                    entry_id: "main-entry".into(),
                    parent_id: None,
                    kind: "test".into(),
                    data: json!("main"),
                },
                StateEntryDraft {
                    entry_id: "other-entry".into(),
                    parent_id: None,
                    kind: "test".into(),
                    data: json!("other"),
                },
            ],
            head_entry_id: Some(Some("main-entry".into())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();
    let mut cursor = req.clone();
    cursor.head_entry_id = Some("other-entry".into());
    assert_eq!(
        store.list_child_entries(&parent, &cursor).unwrap_err().code,
        KernelErrorCode::CapabilityDenied
    );
    cursor.head_entry_id = Some("main-entry".into());
    let page = store.list_child_entries(&parent, &cursor).unwrap();
    assert_eq!(page.entries.len(), 1);
    assert!(page.usage.is_some());
}

#[test]
fn actor_wait_all_requires_each_matching_child_receipt() {
    use duya_protocol::{
        ActorWaitBarrier, ActorWaitMode, GrantConstraints, GrantPolicy, GrantSpec,
    };
    let (dir, store) = open_temp_store();
    let parent = spawn_and_activate(&store, "wait-parent", BudgetSpec::default(), 1_000);
    for id in ["wait-a", "wait-b"] {
        store
            .create_actor(CreateActorParams {
                actor_id: id.into(),
                parent_actor_id: Some("wait-parent".into()),
                root_correlation_id: "root".into(),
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
                now_ms: 1_001,
            })
            .unwrap();
    }
    store
        .add_grant(
            "wait-parent",
            GrantSpec {
                resource_pattern: "/actors/*".into(),
                actions: vec!["wait".into()],
                policy: GrantPolicy::Allow,
                constraints: GrantConstraints::default(),
                expires_at_ms: None,
            },
            1_002,
        )
        .unwrap();
    let outcome = store
        .try_park(ParkParams {
            fence: parent,
            expected_checkpoint_seq: 0,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_traps: None,
            wait_actors: Some(ActorWaitBarrier {
                child_actor_ids: vec!["wait-a".into(), "wait-b".into()],
                mode: ActorWaitMode::All,
                correlation_id: "barrier".into(),
                message_correlations: [
                    ("wait-a".into(), "task-a".into()),
                    ("wait-b".into(), "task-b".into()),
                ]
                .into_iter()
                .collect(),
            }),
            reason: None,
        })
        .unwrap();
    assert!(matches!(outcome, ParkOutcome::Parked { .. }));
    let send = |id: &str, correlation: &str, key: &str| {
        store
            .admit_message(AdmitMessageParams {
                actor_id: "wait-parent".into(),
                idempotency_key: key.into(),
                priority: MessagePriority::Normal,
                sender: SenderIdentity {
                    kind: SenderKind::Actor,
                    id: id.into(),
                },
                correlation_id: Some(correlation.into()),
                causation_ref: None,
                payload: json!({}),
                now_ms: 1_003,
            })
            .unwrap()
    };
    assert!(!send("wait-a", "wrong", "wrong").should_wake);
    assert!(!send("wait-a", "task-a", "a").should_wake);
    assert!(
        !store
            .find_due_wake_actors(1_004)
            .unwrap()
            .contains(&"wait-parent".into())
    );
    drop(store);
    let store = SqliteStorage::open(SqliteStorageConfig {
        db_path: dir.path().join("kernel.db"),
        durability: DurabilityMode::Full,
        max_group_size: 64,
        read_pool_size: 4,
        write_queue_capacity: 256,
    })
    .unwrap();
    assert!(
        !store
            .find_due_wake_actors(1_004)
            .unwrap()
            .contains(&"wait-parent".into())
    );
    assert!(
        store
            .admit_message(AdmitMessageParams {
                actor_id: "wait-parent".into(),
                idempotency_key: "b".into(),
                priority: MessagePriority::Normal,
                sender: SenderIdentity {
                    kind: SenderKind::Actor,
                    id: "wait-b".into()
                },
                correlation_id: Some("task-b".into()),
                causation_ref: None,
                payload: json!({}),
                now_ms: 1_005
            })
            .unwrap()
            .should_wake
    );
    assert!(
        store
            .find_due_wake_actors(1_005)
            .unwrap()
            .contains(&"wait-parent".into())
    );
}

#[test]
fn four_tuple_lease_fence_and_token_burn() {
    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "a-lease", BudgetSpec::default(), 1_000);

    // Replaying the burned token must fail with UNAUTHORIZED.
    let err = store
        .accept_hello(AcceptHelloParams {
            actor_id: "a-lease".into(),
            lease_token_hash: sha256_hex(b"tok-a-lease-1"),
            connection_id: "conn-2".into(),
            ttl_ms: 15_000,
            now_ms: 1_050,
        })
        .unwrap_err();
    assert_eq!(err.code, KernelErrorCode::Unauthorized);

    // Wrong epoch -> STALE_EPOCH.
    let mut bad_epoch = fence.clone();
    bad_epoch.epoch = 99;
    assert_eq!(
        store.heartbeat(&bad_epoch, 15_000).unwrap_err().code,
        KernelErrorCode::StaleEpoch
    );

    // Expired TTL -> LEASE_EXPIRED.
    let mut expired = fence.clone();
    expired.now_ms = 20_000;
    assert_eq!(
        store.heartbeat(&expired, 15_000).unwrap_err().code,
        KernelErrorCode::LeaseExpired
    );

    // Wrong connection_id -> UNAUTHORIZED.
    let mut wrong_conn = fence.clone();
    wrong_conn.connection_id = "conn-hijack".into();
    assert_eq!(
        store.heartbeat(&wrong_conn, 15_000).unwrap_err().code,
        KernelErrorCode::Unauthorized
    );
}

#[test]
fn cross_priority_explicit_ack_preserves_unread_normal_message() {
    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "a-ack", BudgetSpec::default(), 1_000);

    let sender = SenderIdentity {
        kind: SenderKind::Client,
        id: "cli".into(),
    };

    // seq=1 normal, seq=2 normal (unread), seq=3 steer.
    for (k, prio) in [
        ("m1", MessagePriority::Normal),
        ("m2", MessagePriority::Normal),
        ("m3", MessagePriority::Steer),
    ] {
        store
            .admit_message(AdmitMessageParams {
                actor_id: "a-ack".into(),
                idempotency_key: k.into(),
                priority: prio,
                sender: sender.clone(),
                correlation_id: None,
                causation_ref: None,
                payload: json!({ "k": k }),
                now_ms: 1_015,
            })
            .unwrap();
    }

    let first = store.deliver_next_message(&fence).unwrap().unwrap();
    assert_eq!(first.seq, 1);

    // Drain steer (seq=3) while normal seq=2 has NOT been read.
    let steers = store.poll_steer(&fence, 10).unwrap();
    assert_eq!(steers.len(), 1);
    assert_eq!(steers[0].seq, 3);

    // Commit acking ONLY [1, 3].
    store
        .commit(CommitParams {
            fence: fence.clone(),
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "step": 1 })),
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![1, 3],
            flush_read_bytes: 512,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Attempting to park must be REFUSED because seq=2 is still unacked!
    let park = store
        .try_park(ParkParams {
            fence: fence.clone(),
            expected_checkpoint_seq: 1,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_actors: None,
            wait_traps: None,
            reason: None,
        })
        .unwrap();
    match park {
        ParkOutcome::Refused { next_messages, .. } => {
            assert_eq!(next_messages.len(), 1);
            assert_eq!(next_messages[0].seq, 2);
        }
        _ => panic!("park must refuse while seq=2 is unacked"),
    }

    // Verify read_bytes was flushed to actors.usage_json on commit.
    let actor = store.get_actor("a-ack").unwrap().unwrap();
    assert_eq!(actor.usage.read_bytes, 512);
}

#[test]
fn awaiting_trap_survives_park_and_burns_approval_once_with_request_hash() {
    let (_dir, store) = open_temp_store();
    let fence1 = spawn_and_activate(
        &store,
        "a-trap",
        BudgetSpec {
            max_cost_micros_usd: Some(100),
            ..Default::default()
        },
        1_000,
    );

    let args = json!({ "path": "/workspace/main.rs", "data": "fn main() {}" });
    let out = store
        .begin_effect(BeginEffectParams {
            fence: fence1.clone(),
            idempotency_key: "eff-1".into(),
            resource: "/fs".into(),
            action: "write".into(),
            args: args.clone(),
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 40,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: true,
            trap_kind: Some("permission_approval".into()),
            trap_prompt: Some(json!({ "msg": "allow write?" })),
        })
        .unwrap();
    let trap_id = match out {
        BeginEffectOutcome::TrapPending { trap_id } => trap_id,
        other => panic!("expected TrapPending, got {other:?}"),
    };

    // Harness parks cleanly while waiting for human approval.
    let parked = store
        .try_park(ParkParams {
            fence: fence1.clone(),
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "waiting_trap": trap_id })),
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_actors: None,
            wait_traps: None,
            reason: Some("awaiting_trap".into()),
        })
        .unwrap();
    assert!(matches!(
        parked,
        ParkOutcome::Parked {
            terminated: false,
            ..
        }
    ));

    // Human approves the trap -> unconditionally writes control message and requests wake.
    let resolved = store
        .resolve_trap(ResolveTrapParams {
            trap_id: trap_id.clone(),
            decision: TrapDecision::Approve,
            payload: Some(json!({ "ok": true })),
            resolved_by: "user-1".into(),
            now_ms: 2_000,
        })
        .unwrap();
    assert!(resolved.should_wake);

    // Kernel re-claims lease for epoch 2: AWAITING_TRAP must NOT become UNKNOWN!
    let tok2_hash = sha256_hex(b"tok-2");
    let claim2 = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "a-trap".into(),
            lease_token_hash: tok2_hash.clone(),
            ttl_ms: 15_000,
            now_ms: 2_010,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "a-trap".into(),
            lease_token_hash: tok2_hash,
            connection_id: "conn-2".into(),
            ttl_ms: 15_000,
            now_ms: 2_020,
        })
        .unwrap();
    let fence2 = LeaseFence {
        actor_id: "a-trap".into(),
        epoch: claim2.epoch,
        connection_id: "conn-2".into(),
        now_ms: 2_030,
    };

    let boot = store.bootstrap(&fence2).unwrap();
    assert!(
        boot.unresolved_effects.is_empty(),
        "AWAITING_TRAP must never be turned into UNKNOWN by claim_lease"
    );
    assert_eq!(boot.pending_traps.len(), 1);

    // Mutating args under same key must fail with EFFECT_CONFLICT!
    let err = store
        .begin_effect(BeginEffectParams {
            fence: fence2.clone(),
            idempotency_key: "eff-1".into(),
            resource: "/fs".into(),
            action: "write".into(),
            args: json!({ "path": "/workspace/evil.rs", "data": "pwned" }),
            side_effect: true,
            budget_estimate: UsageTotals::default(),
            ask_trap: true,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap_err();
    assert_eq!(err.code, KernelErrorCode::EffectConflict);

    // Exact args re-invoke burns approval once and transitions to INTENT without double-reserving!
    let exec = store
        .begin_effect(BeginEffectParams {
            fence: fence2.clone(),
            idempotency_key: "eff-1".into(),
            resource: "/fs".into(),
            action: "write".into(),
            args,
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 40,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: true,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap();
    assert!(matches!(exec, BeginEffectOutcome::Execute { .. }));

    // Budget reservation must still be 40 (not 80).
    let actor = store.get_actor("a-trap").unwrap().unwrap();
    assert_eq!(actor.reserved_usage.cost_micros_usd, 40);
}

#[test]
fn concurrent_budget_reservation_and_unknown_reconciliation() {
    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(
        &store,
        "a-budget",
        BudgetSpec {
            max_cost_micros_usd: Some(100),
            ..Default::default()
        },
        1_000,
    );

    // First call reserves 70.
    let e1 = store
        .begin_effect(BeginEffectParams {
            fence: fence.clone(),
            idempotency_key: "k1".into(),
            resource: "/models/mock".into(),
            action: "complete".into(),
            args: json!({ "prompt": "hi" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 70,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap();
    assert!(matches!(e1, BeginEffectOutcome::Execute { .. }));

    // Second concurrent call estimating 70 must immediately fail with QUOTA_EXCEEDED.
    let err = store
        .begin_effect(BeginEffectParams {
            fence: fence.clone(),
            idempotency_key: "k2".into(),
            resource: "/models/mock".into(),
            action: "complete".into(),
            args: json!({ "prompt": "hi2" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 70,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap_err();
    assert_eq!(err.code, KernelErrorCode::QuotaExceeded);

    // Crash while k1 is in INTENT -> reclaim moves k1 to UNKNOWN and KEEPS 70 reserved.
    store
        .handle_crash(HandleCrashParams {
            actor_id: "a-budget".into(),
            expected_epoch: fence.epoch,
            reason: "sigkill".into(),
            now_ms: 1_500,
        })
        .unwrap();
    let tok2 = sha256_hex(b"tok-budget-2");
    let c2 = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "a-budget".into(),
            lease_token_hash: tok2.clone(),
            ttl_ms: 15_000,
            now_ms: 3_000,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "a-budget".into(),
            lease_token_hash: tok2,
            connection_id: "conn-2".into(),
            ttl_ms: 15_000,
            now_ms: 3_010,
        })
        .unwrap();
    let fence2 = LeaseFence {
        actor_id: "a-budget".into(),
        epoch: c2.epoch,
        connection_id: "conn-2".into(),
        now_ms: 3_020,
    };

    let boot = store.bootstrap(&fence2).unwrap();
    assert_eq!(boot.unresolved_effects.len(), 1);
    assert_eq!(boot.unresolved_effects[0].status, EffectStatus::Unknown);
    assert_eq!(boot.actor.reserved_usage.cost_micros_usd, 70);

    // Explicit reconciliation: confirmed_not_executed releases reserve and unlocks retry.
    let rec = store
        .reconcile_effect(ReconcileEffectParams {
            actor_id: "a-budget".into(),
            fence: Some(fence2.clone()),
            idempotency_key: "k1".into(),
            resolution: EffectResolution::ConfirmedNotExecuted,
            reconciled_by: "harness".into(),
            evidence: Some(json!({ "etag_unchanged": true })),
            result: None,
            actual_usage: None,
            now_ms: 3_030,
        })
        .unwrap();
    assert_eq!(rec.status, EffectStatus::InterruptedRetryable);
    assert_eq!(
        store
            .get_actor("a-budget")
            .unwrap()
            .unwrap()
            .reserved_usage
            .cost_micros_usd,
        0
    );

    // Retry k1 succeeds and settles at actual cost 40 -> next 50 call fits in budget 100.
    let retry = store
        .begin_effect(BeginEffectParams {
            fence: fence2.clone(),
            idempotency_key: "k1".into(),
            resource: "/models/mock".into(),
            action: "complete".into(),
            args: json!({ "prompt": "hi" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 70,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap();
    assert!(matches!(
        retry,
        BeginEffectOutcome::Execute {
            attempt_count: 2,
            ..
        }
    ));
    store
        .settle_effect(SettleEffectParams {
            call_id: "budget-attempt".into(),
            fence: fence2.clone(),
            idempotency_key: "k1".into(),
            outcome: SettleEffectKind::Settled {
                result: json!({ "text": "hello" }),
            },
            actual_usage: UsageTotals {
                cost_micros_usd: 40,
                invocations: 1,
                ..Default::default()
            },
        })
        .unwrap();

    let k2 = store
        .begin_effect(BeginEffectParams {
            fence: fence2,
            idempotency_key: "k2".into(),
            resource: "/models/mock".into(),
            action: "complete".into(),
            args: json!({ "prompt": "hi2" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                cost_micros_usd: 50,
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap();
    assert!(matches!(k2, BeginEffectOutcome::Execute { .. }));
}

#[test]
fn incremental_state_tree_checkpoint_cas_and_multihop_fork() {
    let (_dir, store) = open_temp_store();
    let fence_a = spawn_and_activate(&store, "actor-A", BudgetSpec::default(), 1_000);

    let e1 = Ulid::new().to_string();
    let e2 = Ulid::new().to_string();
    // Large payload (> 4 KiB) to exercise inline zstd compression path.
    let big_text = "x".repeat(8_192);

    store
        .commit(CommitParams {
            fence: fence_a.clone(),
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "phase": "A1" })),
            append_entries: vec![
                StateEntryDraft {
                    entry_id: e1.clone(),
                    parent_id: None,
                    kind: "turn".into(),
                    data: json!({ "text": big_text }),
                },
                StateEntryDraft {
                    entry_id: e2.clone(),
                    parent_id: Some(e1.clone()),
                    kind: "turn".into(),
                    data: json!({ "text": "step-2" }),
                },
            ],
            head_entry_id: Some(Some(e2.clone())),
            base_entry_id: Some(Some(e1.clone())),
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Stale expected_checkpoint_seq must fail with CHECKPOINT_CONFLICT.
    let conflict = store
        .commit(CommitParams {
            fence: fence_a.clone(),
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "phase": "stale" })),
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap_err();
    assert_eq!(conflict.code, KernelErrorCode::CheckpointConflict);

    // Fork A -> B at cp_seq = 1, append e3 on B, then fork B -> C.
    store
        .fork_actor(ForkActorParams {
            new_actor_id: "actor-B".into(),
            source_actor_id: "actor-A".into(),
            at_cp_seq: Some(1),
            harness_spec: None,
            mounts: None,
            environment: None,
            grants: None,
            budget: None,
            supervision: None,
            metadata: None,
            max_consecutive_failures: 3,
            now_ms: 2_000,
        })
        .unwrap();

    let tok_b = sha256_hex(b"tok-b");
    let cb = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "actor-B".into(),
            lease_token_hash: tok_b.clone(),
            ttl_ms: 15_000,
            now_ms: 2_010,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "actor-B".into(),
            lease_token_hash: tok_b,
            connection_id: "conn-b".into(),
            ttl_ms: 15_000,
            now_ms: 2_020,
        })
        .unwrap();
    let fence_b = LeaseFence {
        actor_id: "actor-B".into(),
        epoch: cb.epoch,
        connection_id: "conn-b".into(),
        now_ms: 2_030,
    };

    let e3 = Ulid::new().to_string();
    store
        .commit(CommitParams {
            fence: fence_b,
            expected_checkpoint_seq: 1,
            control_state: None, // inherits control_state from cp_seq=1
            append_entries: vec![StateEntryDraft {
                entry_id: e3.clone(),
                parent_id: Some(e2.clone()),
                kind: "turn".into(),
                data: json!({ "text": "step-3-on-B" }),
            }],
            head_entry_id: Some(Some(e3.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Multi-hop fork B -> C.
    store
        .fork_actor(ForkActorParams {
            new_actor_id: "actor-C".into(),
            source_actor_id: "actor-B".into(),
            at_cp_seq: Some(2),
            harness_spec: None,
            mounts: None,
            environment: None,
            grants: None,
            budget: None,
            supervision: None,
            metadata: None,
            max_consecutive_failures: 3,
            now_ms: 3_000,
        })
        .unwrap();
    let tok_c = sha256_hex(b"tok-c");
    let cc = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "actor-C".into(),
            lease_token_hash: tok_c.clone(),
            ttl_ms: 15_000,
            now_ms: 3_010,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "actor-C".into(),
            lease_token_hash: tok_c,
            connection_id: "conn-c".into(),
            ttl_ms: 15_000,
            now_ms: 3_020,
        })
        .unwrap();
    let fence_c = LeaseFence {
        actor_id: "actor-C".into(),
        epoch: cc.epoch,
        connection_id: "conn-c".into(),
        now_ms: 3_030,
    };

    let boot_c = store.bootstrap(&fence_c).unwrap();
    assert_eq!(boot_c.entries.len(), 3);
    assert_eq!(boot_c.entries[0].entry_id, e1);
    assert_eq!(boot_c.entries[1].entry_id, e2);
    assert_eq!(boot_c.entries[2].entry_id, e3);
    assert_eq!(
        boot_c.entries[0].data["text"].as_str().unwrap().len(),
        8_192
    );
}

#[test]
fn cancel_keeps_active_while_kill_terminates_the_entire_inherited_subtree() {
    let (_dir, store) = open_temp_store();
    let parent_fence = spawn_and_activate(&store, "parent", BudgetSpec::default(), 1_000);

    // Spawn one CascadeKill child and one Detach child.
    store
        .create_actor(CreateActorParams {
            actor_id: "child-cascade".into(),
            parent_actor_id: Some("parent".into()),
            root_correlation_id: "corr-parent".into(),
            harness_spec: HarnessSpec::Template { name: "t".into() },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_050,
        })
        .unwrap();
    store
        .create_actor(CreateActorParams {
            actor_id: "child-detach".into(),
            parent_actor_id: Some("parent".into()),
            root_correlation_id: "corr-parent".into(),
            harness_spec: HarnessSpec::Template { name: "t".into() },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy {
                on_parent_terminate: ParentTerminatePolicy::Detach,
                on_parent_cancel: ParentCancelPolicy::Independent,
                on_child_failure: duya_protocol::ChildFailurePolicy::NotifyParent,
            },
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_060,
        })
        .unwrap();

    // CANCEL leaves parent ACTIVE.
    let cancel = store
        .signal_actor(SignalActorParams {
            actor_id: "parent".into(),
            signal: ClientControlSignal::Cancel,
            reason: Some("stop turn".into()),
            now_ms: 1_100,
        })
        .unwrap();
    assert_eq!(cancel.status, ActorStatus::Active);
    assert_eq!(cancel.cancel_gen, 1);

    // KILL atomically fences the entire inherited subtree, including legacy Detach records.
    let kill = store
        .signal_actor(SignalActorParams {
            actor_id: "parent".into(),
            signal: ClientControlSignal::Kill,
            reason: Some("shutdown".into()),
            now_ms: 1_200,
        })
        .unwrap();
    assert_eq!(kill.status, ActorStatus::Terminated);
    assert_eq!(
        store.get_actor("child-cascade").unwrap().unwrap().status,
        ActorStatus::Terminated
    );
    assert_eq!(
        store.get_actor("child-detach").unwrap().unwrap().status,
        ActorStatus::Terminated
    );

    // Calling try_park on an actor with kill_requested=1 terminates it atomically.
    let _ = parent_fence;
}

#[test]
fn crash_loop_exponential_backoff_trips_failed_and_notifies_parent() {
    let (_dir, store) = open_temp_store();
    let parent_fence = spawn_and_activate(&store, "supervisor", BudgetSpec::default(), 1_000);

    store
        .create_actor(CreateActorParams {
            actor_id: "flaky-child".into(),
            parent_actor_id: Some("supervisor".into()),
            root_correlation_id: "corr-supervisor".into(),
            harness_spec: HarnessSpec::Template { name: "bad".into() },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_050,
        })
        .unwrap();

    // Crash 1 -> PARKED, backoff 1_000 ms
    let c1 = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "flaky-child".into(),
            lease_token_hash: sha256_hex(b"f1"),
            ttl_ms: 15_000,
            now_ms: 1_100,
        })
        .unwrap();
    let h1 = store
        .handle_crash(HandleCrashParams {
            actor_id: "flaky-child".into(),
            expected_epoch: c1.epoch,
            reason: "exit 1".into(),
            now_ms: 1_200,
        })
        .unwrap();
    assert_eq!(h1.status, ActorStatus::Parked);
    assert_eq!(h1.consecutive_failures, 1);
    assert_eq!(h1.wake_at_ms, Some(2_200));

    // Crash 2 -> PARKED, backoff 2_000 ms
    let c2 = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "flaky-child".into(),
            lease_token_hash: sha256_hex(b"f2"),
            ttl_ms: 15_000,
            now_ms: 2_200,
        })
        .unwrap();
    let h2 = store
        .handle_crash(HandleCrashParams {
            actor_id: "flaky-child".into(),
            expected_epoch: c2.epoch,
            reason: "exit 1".into(),
            now_ms: 2_300,
        })
        .unwrap();
    assert_eq!(h2.status, ActorStatus::Parked);
    assert_eq!(h2.consecutive_failures, 2);
    assert_eq!(h2.wake_at_ms, Some(4_300));

    // Crash 3 -> FAILED (max_consecutive_failures == 3) + parent gets CHILD_EXITED control msg
    let c3 = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "flaky-child".into(),
            lease_token_hash: sha256_hex(b"f3"),
            ttl_ms: 15_000,
            now_ms: 4_300,
        })
        .unwrap();
    let h3 = store
        .handle_crash(HandleCrashParams {
            actor_id: "flaky-child".into(),
            expected_epoch: c3.epoch,
            reason: "exit 1".into(),
            now_ms: 4_400,
        })
        .unwrap();
    assert_eq!(h3.status, ActorStatus::Failed);
    assert_eq!(h3.wake_at_ms, None);

    let msg = store.deliver_next_message(&parent_fence).unwrap().unwrap();
    assert_eq!(msg.priority, MessagePriority::Control);
    assert_eq!(msg.payload["kind"], "child_exited");
    assert_eq!(msg.payload["child_actor_id"], "flaky-child");
    assert_eq!(msg.payload["status"], "FAILED");
}

#[test]
fn concurrent_group_commit_handles_16_writer_threads_without_sqlite_busy() {
    let (_dir, store) = open_temp_store();
    let store = Arc::new(store);
    spawn_and_activate(&store, "a-concurrent", BudgetSpec::default(), 1_000);

    let mut handles = Vec::new();
    for t in 0..16 {
        let s = Arc::clone(&store);
        handles.push(thread::spawn(move || {
            for i in 0..15 {
                let res = s
                    .admit_message(AdmitMessageParams {
                        actor_id: "a-concurrent".into(),
                        idempotency_key: format!("t{t}-m{i}"),
                        priority: MessagePriority::Normal,
                        sender: SenderIdentity {
                            kind: SenderKind::Client,
                            id: format!("c{t}"),
                        },
                        correlation_id: None,
                        causation_ref: None,
                        payload: json!({ "t": t, "i": i }),
                        now_ms: 2_000 + (t * 100 + i) as i64,
                    })
                    .unwrap();
                assert!(!res.deduplicated);
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }

    let actor = store.get_actor("a-concurrent").unwrap().unwrap();
    assert_eq!(actor.last_channel_seq, 16 * 15);
}

#[test]
fn list_actor_entries_supports_full_load_and_fork_safe_after_seq() {
    let (_dir, store) = open_temp_store();
    let fence_parent = spawn_and_activate(&store, "parent-entries", BudgetSpec::default(), 1_000);

    let p1 = Ulid::new().to_string();
    let p2 = Ulid::new().to_string();
    let p3 = Ulid::new().to_string();
    store
        .commit(CommitParams {
            fence: fence_parent,
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "step": 3 })),
            append_entries: vec![
                StateEntryDraft {
                    entry_id: p1.clone(),
                    parent_id: None,
                    kind: "turn".into(),
                    data: json!({ "n": 1 }),
                },
                StateEntryDraft {
                    entry_id: p2.clone(),
                    parent_id: Some(p1.clone()),
                    kind: "turn".into(),
                    data: json!({ "n": 2 }),
                },
                StateEntryDraft {
                    entry_id: p3.clone(),
                    parent_id: Some(p2.clone()),
                    kind: "turn".into(),
                    data: json!({ "n": 3 }),
                },
            ],
            head_entry_id: Some(Some(p3.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Parent full load & after_seq incremental load.
    let parent_full = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "parent-entries".into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert_eq!(parent_full.entries.len(), 3);
    assert_eq!(parent_full.actor_last_entry_seq, 3);
    assert_eq!(parent_full.head_entry_id.as_deref(), Some(p3.as_str()));

    let parent_inc = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "parent-entries".into(),
            head_entry_id: None,
            after_seq: Some(2),
            limit: None,
        })
        .unwrap();
    assert_eq!(parent_inc.entries.len(), 1);
    assert_eq!(parent_inc.entries[0].entry_id, p3);

    // Fork parent -> child at cp_seq = 1. Child entry_seq resets to 1.
    store
        .fork_actor(ForkActorParams {
            new_actor_id: "child-entries".into(),
            source_actor_id: "parent-entries".into(),
            at_cp_seq: Some(1),
            harness_spec: None,
            mounts: None,
            environment: None,
            grants: None,
            budget: None,
            supervision: None,
            metadata: None,
            max_consecutive_failures: 3,
            now_ms: 2_000,
        })
        .unwrap();

    // Before child commits anything, full load shows 3 ancestor entries and actor_last_entry_seq == 0.
    let child_before = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "child-entries".into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert_eq!(child_before.entries.len(), 3);
    assert_eq!(child_before.actor_last_entry_seq, 0);

    let tok_child = sha256_hex(b"tok-child-entries");
    let cc = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "child-entries".into(),
            lease_token_hash: tok_child.clone(),
            ttl_ms: 15_000,
            now_ms: 2_010,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "child-entries".into(),
            lease_token_hash: tok_child,
            connection_id: "conn-child".into(),
            ttl_ms: 15_000,
            now_ms: 2_020,
        })
        .unwrap();
    let fence_child = LeaseFence {
        actor_id: "child-entries".into(),
        epoch: cc.epoch,
        connection_id: "conn-child".into(),
        now_ms: 2_030,
    };

    let c1 = Ulid::new().to_string();
    store
        .commit(CommitParams {
            fence: fence_child,
            expected_checkpoint_seq: 1,
            control_state: None,
            append_entries: vec![StateEntryDraft {
                entry_id: c1.clone(),
                parent_id: Some(p3.clone()),
                kind: "turn".into(),
                data: json!({ "n": 4 }),
            }],
            head_entry_id: Some(Some(c1.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Full load on child returns all 4 entries in topological order, with actor_last_entry_seq == 1.
    let child_full = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "child-entries".into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert_eq!(
        child_full
            .entries
            .iter()
            .map(|e| e.entry_id.as_str())
            .collect::<Vec<_>>(),
        vec![p1.as_str(), p2.as_str(), p3.as_str(), c1.as_str()]
    );
    assert_eq!(child_full.actor_last_entry_seq, 1);

    // R4: Incremental sync with after_seq=0 returns only the child's entry (entry_seq=1).
    let child_inc = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "child-entries".into(),
            head_entry_id: None,
            after_seq: Some(0),
            limit: None,
        })
        .unwrap();
    assert_eq!(child_inc.entries.len(), 1);
    assert_eq!(child_inc.entries[0].entry_id, c1);
    assert_eq!(child_inc.actor_last_entry_seq, 1);

    // Incremental sync with after_seq=1 returns empty.
    let child_empty = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: "child-entries".into(),
            head_entry_id: None,
            after_seq: Some(1),
            limit: None,
        })
        .unwrap();
    assert!(child_empty.entries.is_empty());
    assert_eq!(child_empty.actor_last_entry_seq, 1);
}

#[test]
fn wait_traps_all_barrier_holds_wake_until_settled_and_preempts_on_external_event() {
    use duya_protocol::{TrapBarrierMode, WaitTrapsBarrier};

    let (_dir, store) = open_temp_store();
    let fence1 = spawn_and_activate(&store, "a-barrier", BudgetSpec::default(), 1_000);

    let open_trap = |fence: &LeaseFence, key: &str| -> String {
        match store
            .begin_effect(BeginEffectParams {
                fence: fence.clone(),
                idempotency_key: key.into(),
                resource: "/process".into(),
                action: "run".into(),
                args: json!({ "cmd": key }),
                side_effect: true,
                budget_estimate: UsageTotals {
                    invocations: 1,
                    ..Default::default()
                },
                ask_trap: true,
                trap_kind: Some("permission_approval".into()),
                trap_prompt: Some(json!({ "cmd": key })),
            })
            .unwrap()
        {
            BeginEffectOutcome::TrapPending { trap_id } => trap_id,
            other => panic!("expected TrapPending, got {other:?}"),
        }
    };

    let t1 = open_trap(&fence1, "eff-b1");
    let t2 = open_trap(&fence1, "eff-b2");

    let parked = store
        .try_park(ParkParams {
            fence: fence1,
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "pendingTraps": [t1, t2] })),
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_actors: None,
            wait_traps: Some(WaitTrapsBarrier {
                trap_ids: vec![t1.clone(), t2.clone()],
                mode: TrapBarrierMode::All,
            }),
            reason: Some("awaiting_traps".into()),
        })
        .unwrap();
    assert!(matches!(
        parked,
        ParkOutcome::Parked {
            terminated: false,
            ..
        }
    ));

    // Resolving t1 alone must NOT wake the actor (t2 is still OPEN).
    let r1 = store
        .resolve_trap(ResolveTrapParams {
            trap_id: t1.clone(),
            decision: TrapDecision::Approve,
            payload: None,
            resolved_by: "user".into(),
            now_ms: 1_100,
        })
        .unwrap();
    assert!(
        !r1.should_wake,
        "All barrier must not wake while t2 is open"
    );
    assert!(
        !store
            .find_due_wake_actors(1_200)
            .unwrap()
            .contains(&"a-barrier".to_string()),
        "scheduler tick must not spuriously wake actor held on wait_traps barrier"
    );

    // Resolving t2 satisfies the All barrier and wakes the actor once.
    let r2 = store
        .resolve_trap(ResolveTrapParams {
            trap_id: t2.clone(),
            decision: TrapDecision::Deny,
            payload: None,
            resolved_by: "user".into(),
            now_ms: 1_200,
        })
        .unwrap();
    assert!(
        r2.should_wake,
        "All barrier must wake once all traps settle"
    );

    // Scenario 2: Re-activate, park on 2 new traps, and preempt via Cancel signal.
    let claim = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "a-barrier".into(),
            lease_token_hash: "h2".into(),
            ttl_ms: 15_000,
            now_ms: 1_300,
        })
        .unwrap();
    let acc = store
        .accept_hello(AcceptHelloParams {
            actor_id: "a-barrier".into(),
            lease_token_hash: "h2".into(),
            connection_id: "c2".into(),
            ttl_ms: 15_000,
            now_ms: 1_300,
        })
        .unwrap();
    assert_eq!(claim.epoch, acc.epoch);
    let fence2 = LeaseFence {
        actor_id: "a-barrier".into(),
        epoch: acc.epoch,
        connection_id: "c2".into(),
        now_ms: 1_300,
    };

    let t3 = open_trap(&fence2, "eff-b3");
    let t4 = open_trap(&fence2, "eff-b4");
    let parked2 = store
        .try_park(ParkParams {
            fence: fence2,
            expected_checkpoint_seq: 1,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![r1.control_msg_seq, r2.control_msg_seq],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_actors: None,
            wait_traps: Some(WaitTrapsBarrier {
                trap_ids: vec![t3, t4],
                mode: TrapBarrierMode::All,
            }),
            reason: Some("awaiting_traps".into()),
        })
        .unwrap();
    assert!(matches!(parked2, ParkOutcome::Parked { .. }));

    let sig = store
        .signal_actor(SignalActorParams {
            actor_id: "a-barrier".into(),
            signal: ClientControlSignal::Cancel,
            reason: Some("user_cancelled".into()),
            now_ms: 1_400,
        })
        .unwrap();
    assert!(
        sig.should_wake,
        "Cancel must preempt parked wait_traps barrier"
    );
}

#[test]
fn cancel_traps_revokes_open_traps_and_releases_reserved_budget() {
    use duya_protocol::TrapStatus;
    use kernel_core::CancelTrapsParams;

    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "a-cancel-traps", BudgetSpec::default(), 2_000);

    let t1 = match store
        .begin_effect(BeginEffectParams {
            fence: fence.clone(),
            idempotency_key: "eff-ct1".into(),
            resource: "/process".into(),
            action: "run".into(),
            args: json!({ "cmd": "a" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                invocations: 2,
                cost_micros_usd: 50,
                ..Default::default()
            },
            ask_trap: true,
            trap_kind: Some("permission_approval".into()),
            trap_prompt: Some(json!({})),
        })
        .unwrap()
    {
        BeginEffectOutcome::TrapPending { trap_id } => trap_id,
        other => panic!("expected TrapPending, got {other:?}"),
    };

    let before = store.get_actor("a-cancel-traps").unwrap().unwrap();
    assert_eq!(before.reserved_usage.invocations, 2);

    let cancelled = store
        .cancel_traps(CancelTrapsParams {
            fence,
            trap_ids: vec![t1.clone()],
        })
        .unwrap();
    assert_eq!(cancelled, vec![t1]);

    let after = store.get_actor("a-cancel-traps").unwrap().unwrap();
    assert_eq!(after.reserved_usage.invocations, 0);
    assert_eq!(after.reserved_usage.cost_micros_usd, 0);
    let traps = store
        .list_traps(Some("a-cancel-traps"), Some(TrapStatus::Cancelled))
        .unwrap();
    assert_eq!(traps.len(), 1);
}

#[test]
fn unified_actor_alarms_and_park_wake_clock() {
    use duya_protocol::AlarmTrigger;
    use kernel_core::{CancelAlarmParams, ScheduleAlarmParams};

    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "a-alarm", BudgetSpec::default(), 10_000);
    let base = fence.now_ms;

    // Schedule one-shot Delay alarm (fires at base + 2_000) and recurring Interval alarm (fires at base + 5_000).
    let a1 = store
        .schedule_alarm(ScheduleAlarmParams {
            fence: fence.clone(),
            key: "remind_once".into(),
            trigger: AlarmTrigger::Delay { delay_ms: 2_000 },
            payload: json!({ "msg": "ping" }),
        })
        .unwrap();
    assert_eq!(a1.next_fire_at_ms, base + 2_000);

    let a2 = store
        .schedule_alarm(ScheduleAlarmParams {
            fence: fence.clone(),
            key: "heartbeat_job".into(),
            trigger: AlarmTrigger::Interval { interval_ms: 5_000 },
            payload: json!({ "kind": "poll" }),
        })
        .unwrap();
    assert_eq!(a2.next_fire_at_ms, base + 5_000);

    let listed = store.list_alarms(&fence).unwrap();
    assert_eq!(listed.len(), 2);

    // Park with wake_at_ms = base + 1_000 (unified under `__park_wake__`).
    let parked = store
        .try_park(ParkParams {
            fence: fence.clone(),
            expected_checkpoint_seq: 0,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            wake_at_ms: Some(base + 1_000),
            wait_actors: None,
            wait_traps: None,
            reason: Some("sleep".into()),
        })
        .unwrap();
    assert!(matches!(parked, ParkOutcome::Parked { .. }));

    // At base + 1_000: only __park_wake__ fires and clears actors.wake_at_ms without admitting spurious alarm_fired msg.
    let woken1 = store.fire_due_alarms(base + 1_000).unwrap();
    assert_eq!(woken1, vec!["a-alarm".to_string()]);
    assert_eq!(
        store.get_actor("a-alarm").unwrap().unwrap().wake_at_ms,
        None
    );

    // At base + 2_500: remind_once fires and admits `alarm_fired` message, then deletes itself.
    let woken2 = store.fire_due_alarms(base + 2_500).unwrap();
    assert_eq!(woken2, vec!["a-alarm".to_string()]);

    // At base + 5_000: heartbeat_job fires and reschedules to base + 10_000.
    let woken3 = store.fire_due_alarms(base + 5_000).unwrap();
    assert_eq!(woken3, vec!["a-alarm".to_string()]);

    // Re-activate actor and verify alarm list now only has heartbeat_job scheduled at base + 10_000, and cancel it.
    let _ = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "a-alarm".into(),
            lease_token_hash: "h2".into(),
            ttl_ms: 15_000,
            now_ms: base + 5_100,
        })
        .unwrap();
    let acc = store
        .accept_hello(AcceptHelloParams {
            actor_id: "a-alarm".into(),
            lease_token_hash: "h2".into(),
            connection_id: "c2".into(),
            ttl_ms: 15_000,
            now_ms: base + 5_100,
        })
        .unwrap();
    let fence2 = LeaseFence {
        actor_id: "a-alarm".into(),
        epoch: acc.epoch,
        connection_id: "c2".into(),
        now_ms: base + 5_100,
    };
    let remaining = store.list_alarms(&fence2).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].key, "heartbeat_job");
    assert_eq!(remaining[0].next_fire_at_ms, base + 10_000);
    assert!(
        store
            .cancel_alarm(CancelAlarmParams {
                fence: fence2.clone(),
                key: "heartbeat_job".into(),
            })
            .unwrap()
    );
    assert!(store.list_alarms(&fence2).unwrap().is_empty());

    // First delivered message is the `remind_once` alarm_fired payload!
    let msg = store.deliver_next_message(&fence2).unwrap().unwrap();
    assert_eq!(msg.payload["kind"], "alarm_fired");
    assert_eq!(msg.payload["key"], "remind_once");
}

#[test]
fn actual_child_usage_exhausts_ancestor_budget_and_queues_subtree_cleanup() {
    let (_dir, store) = open_temp_store();
    let parent = spawn_and_activate(
        &store,
        "budget-parent",
        BudgetSpec {
            max_output_tokens: Some(10),
            ..Default::default()
        },
        1_000,
    );
    store
        .create_actor(CreateActorParams {
            actor_id: "budget-child".into(),
            parent_actor_id: Some(parent.actor_id.clone()),
            root_correlation_id: "shared-trace".into(),
            harness_spec: HarnessSpec::Template {
                name: "child".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy {
                on_parent_terminate: ParentTerminatePolicy::Detach,
                ..Default::default()
            },
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_020,
        })
        .unwrap();
    let token = sha256_hex(b"child-lease");
    let lease = store
        .claim_lease(ClaimLeaseParams {
            actor_id: "budget-child".into(),
            lease_token_hash: token.clone(),
            ttl_ms: 15_000,
            now_ms: 1_030,
        })
        .unwrap();
    store
        .accept_hello(AcceptHelloParams {
            actor_id: "budget-child".into(),
            lease_token_hash: token,
            connection_id: "child-conn".into(),
            ttl_ms: 15_000,
            now_ms: 1_040,
        })
        .unwrap();
    let child = LeaseFence {
        actor_id: "budget-child".into(),
        epoch: lease.epoch,
        connection_id: "child-conn".into(),
        now_ms: 1_050,
    };
    let begin = |key: &str| {
        store
            .begin_effect(BeginEffectParams {
                fence: child.clone(),
                idempotency_key: key.into(),
                resource: "/test/example".into(),
                action: "call".into(),
                args: json!({}),
                side_effect: false,
                budget_estimate: UsageTotals {
                    output_tokens: 5,
                    ..Default::default()
                },
                ask_trap: false,
                trap_kind: None,
                trap_prompt: None,
            })
            .unwrap()
    };
    assert!(matches!(
        begin("stable-failure-key"),
        BeginEffectOutcome::Execute { .. }
    ));
    store
        .settle_effect(SettleEffectParams {
            fence: child.clone(),
            call_id: "failure-call".into(),
            idempotency_key: "stable-failure-key".into(),
            outcome: SettleEffectKind::Cancelled { retryable: true },
            actual_usage: UsageTotals::default(),
        })
        .unwrap();
    let event = store
        .read_journal(&child.actor_id, 0, false)
        .unwrap()
        .into_iter()
        .find(|event| event.event_type == "EFFECT_CANCELLED")
        .unwrap();
    assert_eq!(
        event.payload,
        json!({
            "call_id": "failure-call", "idempotency_key": "stable-failure-key", "retryable": true,
        })
    );
    assert!(matches!(
        begin("actual-overrun"),
        BeginEffectOutcome::Execute { .. }
    ));
    store
        .settle_effect(SettleEffectParams {
            fence: child.clone(),
            call_id: "effect-call".into(),
            idempotency_key: "actual-overrun".into(),
            outcome: SettleEffectKind::Settled {
                result: json!(null),
            },
            actual_usage: UsageTotals {
                output_tokens: 11,
                invocations: 1,
                ..Default::default()
            },
        })
        .unwrap();
    for id in [&parent.actor_id, &child.actor_id] {
        assert_eq!(
            store.get_actor(id).unwrap().unwrap().status,
            ActorStatus::Terminated
        );
    }
    let journal = store.read_journal(&parent.actor_id, 0, false).unwrap();
    assert!(
        journal
            .iter()
            .any(|event| event.event_type == "BUDGET_EXHAUSTED"
                && event.payload == json!({ "field": "max_output_tokens" }))
    );
    let mut reap = store.reap_actors(1_060).unwrap();
    reap.sort();
    assert_eq!(reap, vec!["budget-child", "budget-parent"]);
    store.complete_actor_cleanup("budget-child").unwrap();
    assert_eq!(store.reap_actors(1_070).unwrap(), vec!["budget-parent"]);
}

#[test]
fn terminal_result_is_atomic_with_child_exit_and_survives_reopen() {
    let (dir, store) = open_temp_store();
    let parent = spawn_and_activate(&store, "result-parent", BudgetSpec::default(), 1_000);
    let child = "result-child";
    store
        .create_actor(CreateActorParams {
            actor_id: child.into(),
            parent_actor_id: Some(parent.actor_id.clone()),
            root_correlation_id: "corr-result".into(),
            harness_spec: HarnessSpec::Template {
                name: "test-harness".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_030,
        })
        .unwrap();
    let hash = sha256_hex(b"child-result-token");
    store
        .claim_lease(ClaimLeaseParams {
            actor_id: child.into(),
            lease_token_hash: hash.clone(),
            ttl_ms: 15_000,
            now_ms: 1_035,
        })
        .unwrap();
    let hello = store
        .accept_hello(AcceptHelloParams {
            actor_id: child.into(),
            lease_token_hash: hash,
            connection_id: "child-conn".into(),
            ttl_ms: 15_000,
            now_ms: 1_040,
        })
        .unwrap();
    let finish = |terminal, result| {
        store.commit(CommitParams {
            fence: LeaseFence {
                actor_id: child.into(),
                epoch: hello.epoch,
                connection_id: "child-conn".into(),
                now_ms: 1_050,
            },
            expected_checkpoint_seq: 0,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal,
            terminal_result: Some(result),
        })
    };
    assert_eq!(
        finish(false, json!({"summary": "premature"}))
            .unwrap_err()
            .code,
        KernelErrorCode::InvalidArgument
    );
    assert_eq!(
        finish(true, json!("a".repeat(17 * 1024))).unwrap_err().code,
        KernelErrorCode::InvalidArgument
    );
    assert!(store.deliver_next_message(&parent).unwrap().is_none());
    assert_eq!(finish(true, json!({"summary": "done"})).unwrap().cp_seq, 1);
    assert!(finish(true, json!({"summary": "duplicate"})).is_err());

    drop(store);
    let reopened = SqliteStorage::open(SqliteStorageConfig {
        db_path: dir.path().join("kernel.db"),
        durability: DurabilityMode::Full,
        max_group_size: 64,
        read_pool_size: 4,
        write_queue_capacity: 256,
    })
    .unwrap();
    assert_eq!(
        reopened.get_actor(child).unwrap().unwrap().status,
        ActorStatus::Terminated
    );
    let message = reopened.deliver_next_message(&parent).unwrap().unwrap();
    assert_eq!(message.payload["result"], json!({"summary": "done"}));
    assert_eq!(message.payload["cp_seq"], 1);
    assert_eq!(message.idempotency_key, "child_exited:result-child");
    assert!(reopened.deliver_next_message(&parent).unwrap().is_none());
}

#[test]
fn process_job_launch_replay_and_durable_owner_completion() {
    let (_dir, store) = open_temp_store();
    let owner = spawn_and_activate(&store, "job-owner", BudgetSpec::default(), 1_000);
    let other = spawn_and_activate(&store, "other-actor", BudgetSpec::default(), 1_000);
    let prepare = |job_id: &str, detached: bool| {
        let params = || BeginEffectParams {
            fence: owner.clone(),
            idempotency_key: job_id.into(),
            resource: "/process".into(),
            action: "run".into(),
            args: json!({"background": true, "program": "/bin/true", "cwd": "/workspace"}),
            side_effect: true,
            budget_estimate: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        };
        assert!(matches!(
            store.begin_effect(params()).unwrap(),
            BeginEffectOutcome::Execute { .. }
        ));
        let output = json!({"job_id": job_id, "status": "running"});
        store
            .start_process_job(
                job_id.into(),
                detached,
                SettleEffectParams {
                    fence: owner.clone(),
                    call_id: "c_1".into(),
                    idempotency_key: job_id.into(),
                    outcome: SettleEffectKind::Settled {
                        result: output.clone(),
                    },
                    actual_usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                },
            )
            .unwrap();
        assert!(matches!(store.begin_effect(params()).unwrap(),
            BeginEffectOutcome::CachedResult { result, .. } if result == output));
    };

    prepare("job_finished", false);
    assert!(
        !store
            .process_job(&owner.actor_id, "job_finished")
            .unwrap()
            .unwrap()
            .detached
    );
    assert!(
        store
            .process_job(&other.actor_id, "job_finished")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .detach_process_job(&other.actor_id, "job_finished")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .detach_process_job(&owner.actor_id, "job_finished")
            .unwrap()
            .unwrap()
            .detached
    );
    let forged = store.admit_message(AdmitMessageParams {
        actor_id: owner.actor_id.clone(),
        idempotency_key: "process_job_exited:job_finished".into(),
        priority: MessagePriority::Control,
        sender: SenderIdentity { kind: SenderKind::Client, id: "test-client".into() },
        correlation_id: None,
        causation_ref: None,
        payload: json!({"kind": "process_job_exited", "job_id": "job_finished", "status": "unknown"}),
        now_ms: 1_025,
    }).unwrap_err();
    assert_eq!(forged.code, KernelErrorCode::InvalidArgument);
    assert!(
        store
            .finish_process_job("job_finished", json!({"status": "succeeded"}), 1_030)
            .unwrap()
            .is_some()
    );
    assert!(
        store
            .finish_process_job("job_finished", json!({"status": "failed"}), 1_035)
            .unwrap()
            .is_none()
    );

    prepare("job_lost", false);
    // Recovery must be safe to run twice and must not rerun either process.
    store.recover_process_jobs(1_040).unwrap();
    store.recover_process_jobs(1_045).unwrap();
    let recovered = store
        .process_job(&owner.actor_id, "job_lost")
        .unwrap()
        .unwrap();
    assert!(!recovered.detached);
    assert_eq!(recovered.outcome.unwrap()["status"], "unknown");
    let completed = store
        .process_job(&owner.actor_id, "job_finished")
        .unwrap()
        .unwrap();
    assert!(completed.detached);
    assert_eq!(completed.outcome.unwrap()["status"], "succeeded");
    assert!(
        !store
            .detach_process_job(&owner.actor_id, "job_lost")
            .unwrap()
            .unwrap()
            .detached,
        "terminal snapshots cannot be retroactively detached"
    );
    assert!(store.deliver_next_message(&other).unwrap().is_none());
    let done = store.deliver_next_message(&owner).unwrap().unwrap();
    let lost = store.deliver_next_message(&owner).unwrap().unwrap();
    assert_eq!(done.sender.kind, SenderKind::System);
    assert_eq!(done.sender.id, "kernel");
    assert_eq!(done.idempotency_key, "process_job_exited:job_finished");
    assert_eq!(done.payload["kind"], "process_job_exited");
    assert_eq!(done.payload["status"], "succeeded");
    assert_eq!(lost.idempotency_key, "process_job_exited:job_lost");
    assert_eq!(lost.payload["status"], "unknown");
    assert!(store.deliver_next_message(&owner).unwrap().is_none());
}

#[test]
fn host_workspace_patch_approval_is_scoped_one_shot_and_does_not_wake_actor() {
    use kernel_core::AutoWorkspaceApplyApproval;
    let (_dir, store) = open_temp_store();
    let workspace_id = "container:auto-fixture";
    let actor_id = "workspace-owner";
    let environment = serde_json::from_value(json!({
        "environment": { "kind": "managed_container", "id": workspace_id, "runtime": "podman", "image": "fixture" },
        "profile": "workspace",
        "workspace": { "roots": [{ "path": "/tmp/auto-fixture", "mode": "read_write" }], "alias": "/workspace" },
    })).unwrap();
    store
        .create_actor(CreateActorParams {
            actor_id: actor_id.into(),
            parent_actor_id: None,
            root_correlation_id: "test-workspace-approval".into(),
            harness_spec: HarnessSpec::Template {
                name: "test".into(),
            },
            mounts: vec![],
            environment: Some(environment),
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 10,
        })
        .unwrap();
    let request = AutoWorkspaceApplyApproval {
        workspace_id: workspace_id.into(),
        digest: "ab".repeat(32),
        connection_id: "requester".into(),
        now_ms: 20,
    };
    let mut altered = request.clone();
    altered.workspace_id = "different-workspace".into();
    assert_eq!(
        store
            .prepare_auto_workspace_apply(actor_id.into(), altered.clone())
            .unwrap_err()
            .code,
        KernelErrorCode::CapabilityDenied
    );
    let id = store
        .prepare_auto_workspace_apply(actor_id.into(), request.clone())
        .unwrap();
    assert!(
        store
            .consume_auto_workspace_apply(id.clone(), request.clone())
            .is_err()
    );
    let resolve = |trap_id: &str, connection: &str, decision, now_ms| {
        store.resolve_trap(ResolveTrapParams {
            trap_id: trap_id.into(),
            decision,
            payload: None,
            resolved_by: format!("client:{connection}"),
            now_ms,
        })
    };
    assert_eq!(
        resolve(&id, "different-connection", TrapDecision::Approve, 22)
            .unwrap_err()
            .code,
        KernelErrorCode::CapabilityDenied
    );
    let outcome = resolve(&id, "requester", TrapDecision::Approve, 22).unwrap();
    assert!(!outcome.should_wake);
    assert_eq!(outcome.control_msg_seq, 0);
    assert_eq!(
        store.get_actor(actor_id).unwrap().unwrap().last_channel_seq,
        0
    );
    assert!(
        store
            .consume_auto_workspace_apply(id.clone(), altered)
            .is_err()
    );
    let mut wrong_digest = request.clone();
    wrong_digest.digest = "ba".repeat(32);
    assert!(
        store
            .consume_auto_workspace_apply(id.clone(), wrong_digest)
            .is_err()
    );
    let mut wrong_connection = request.clone();
    wrong_connection.connection_id = "other".into();
    assert!(
        store
            .consume_auto_workspace_apply(id.clone(), wrong_connection)
            .is_err()
    );
    thread::scope(|scope| {
        let a = scope.spawn(|| store.consume_auto_workspace_apply(id.clone(), request.clone()));
        let b = scope.spawn(|| store.consume_auto_workspace_apply(id.clone(), request.clone()));
        let results = [a.join().unwrap(), b.join().unwrap()];
        assert_eq!(
            results
                .iter()
                .filter(|result| result.as_deref().ok() == Some(actor_id))
                .count(),
            1
        );
        assert_eq!(results.iter().filter(|result| result.is_err()).count(), 1);
    });
    assert!(
        store
            .consume_auto_workspace_apply(id, request.clone())
            .is_err()
    );

    let denied = store
        .prepare_auto_workspace_apply(actor_id.into(), request.clone())
        .unwrap();
    resolve(&denied, "requester", TrapDecision::Deny, 22).unwrap();
    assert!(
        store
            .consume_auto_workspace_apply(denied, request.clone())
            .is_err()
    );

    let expired = store
        .prepare_auto_workspace_apply(actor_id.into(), request.clone())
        .unwrap();
    assert!(resolve(&expired, "requester", TrapDecision::Approve, 320_000).is_err());
    let expired = store
        .prepare_auto_workspace_apply(actor_id.into(), request.clone())
        .unwrap();
    resolve(&expired, "requester", TrapDecision::Approve, 22).unwrap();
    let mut late = request;
    late.now_ms = 320_000;
    assert!(store.consume_auto_workspace_apply(expired, late).is_err());
}

#[test]
fn rewind_actor_restores_checkpoint_isolates_effects_and_cleans_stale_state() {
    use duya_protocol::AlarmTrigger;

    let (_dir, store) = open_temp_store();
    let actor_id = "rewind-actor";
    let fence1 = spawn_and_activate(&store, actor_id, BudgetSpec::default(), 1_000);

    // Commit cp=1 (entry e1) and cp=2 (entry e2) with a settled effect using key "eff-1".
    let e1 = Ulid::new().to_string();
    let e2 = Ulid::new().to_string();
    store
        .commit(CommitParams {
            fence: fence1.clone(),
            expected_checkpoint_seq: 0,
            control_state: Some(json!({ "turn": 1 })),
            append_entries: vec![StateEntryDraft {
                entry_id: e1.clone(),
                parent_id: None,
                kind: "conversation.user_msg".into(),
                data: json!({ "text": "msg1" }),
            }],
            head_entry_id: Some(Some(e1.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    assert!(matches!(
        store
            .begin_effect(BeginEffectParams {
                fence: fence1.clone(),
                idempotency_key: "eff-1".into(),
                resource: "/models/default".into(),
                action: "complete".into(),
                args: json!({ "prompt": "v1" }),
                side_effect: true,
                budget_estimate: UsageTotals {
                    invocations: 1,
                    ..Default::default()
                },
                ask_trap: false,
                trap_kind: None,
                trap_prompt: None,
            })
            .unwrap(),
        BeginEffectOutcome::Execute { .. }
    ));
    store
        .settle_effect(SettleEffectParams {
            fence: fence1.clone(),
            call_id: "call-1".into(),
            idempotency_key: "eff-1".into(),
            outcome: SettleEffectKind::Settled {
                result: json!({ "ok": "old" }),
            },
            actual_usage: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
        })
        .unwrap();

    store
        .commit(CommitParams {
            fence: fence1.clone(),
            expected_checkpoint_seq: 1,
            control_state: Some(json!({ "turn": 2 })),
            append_entries: vec![StateEntryDraft {
                entry_id: e2.clone(),
                parent_id: Some(e1.clone()),
                kind: "conversation.user_msg".into(),
                data: json!({ "text": "msg2" }),
            }],
            head_entry_id: Some(Some(e2.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();

    // Schedule an alarm and admit a stale unacked message that must be cleared on rewind.
    store
        .schedule_alarm(ScheduleAlarmParams {
            fence: fence1.clone(),
            key: "stale-alarm".into(),
            trigger: AlarmTrigger::Delay { delay_ms: 60_000 },
            payload: json!({}),
        })
        .unwrap();
    store
        .admit_message(AdmitMessageParams {
            actor_id: actor_id.into(),
            idempotency_key: "stale-msg".into(),
            priority: MessagePriority::Normal,
            sender: SenderIdentity {
                kind: SenderKind::Client,
                id: "ui".into(),
            },
            correlation_id: None,
            causation_ref: None,
            payload: json!({ "text": "discarded" }),
            now_ms: 1_110,
        })
        .unwrap();

    // Expected checkpoint mismatch is rejected.
    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 1,
                expected_checkpoint_seq: Some(99),
                idempotency_key: "rw-bad-cas".into(),
                now_ms: 1_200,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::CheckpointConflict
    );

    // Out-of-range target checkpoint is rejected.
    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 5,
                expected_checkpoint_seq: Some(2),
                idempotency_key: "rw-bad-target".into(),
                now_ms: 1_200,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::InvalidArgument
    );

    // Rewind on idle ACTIVE actor to cp_seq=1 evicts lease, bumps epoch, and sets PARKED.
    let out = store
        .rewind_actor(RewindActorParams {
            actor_id: actor_id.into(),
            to_cp_seq: 1,
            expected_checkpoint_seq: Some(2),
            idempotency_key: "rw-1".into(),
            now_ms: 1_200,
        })
        .unwrap();
    assert!(!out.deduplicated);
    assert!(out.evicted_active_lease);
    assert_eq!(out.reply.status, ActorStatus::Parked);
    assert_eq!(out.reply.cp_seq, 3);
    assert_eq!(out.reply.rewound_to_cp_seq, 1);
    assert_eq!(out.reply.head_entry_id.as_deref(), Some(e1.as_str()));

    // Idempotent retry returns the same reply without creating another checkpoint.
    let retry = store
        .rewind_actor(RewindActorParams {
            actor_id: actor_id.into(),
            to_cp_seq: 1,
            expected_checkpoint_seq: Some(2),
            idempotency_key: "rw-1".into(),
            now_ms: 1_205,
        })
        .unwrap();
    assert!(retry.deduplicated);
    assert_eq!(retry.reply.cp_seq, 3);

    // Reusing the same idempotency_key with different params fails with EffectConflict.
    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 0,
                expected_checkpoint_seq: Some(2),
                idempotency_key: "rw-1".into(),
                now_ms: 1_210,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::EffectConflict
    );

    // Old-epoch handle_crash after eviction is a clean no-op and keeps consecutive_failures == 0.
    let crash = store
        .handle_crash(HandleCrashParams {
            actor_id: actor_id.into(),
            expected_epoch: fence1.epoch,
            reason: "evicted_harness_disconnect".into(),
            now_ms: 1_220,
        })
        .unwrap();
    assert_eq!(crash.status, ActorStatus::Parked);
    assert_eq!(crash.consecutive_failures, 0);

    // Entries view reflects only e1.
    let listed = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: actor_id.into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert_eq!(listed.cp_seq, 3);
    assert_eq!(listed.entries.len(), 1);
    assert_eq!(listed.entries[0].entry_id, e1);

    // Next message wakes actor cleanly; stale unacked message & alarms are gone.
    let admit = store
        .admit_message(AdmitMessageParams {
            actor_id: actor_id.into(),
            idempotency_key: "fresh-msg".into(),
            priority: MessagePriority::Normal,
            sender: SenderIdentity {
                kind: SenderKind::Client,
                id: "ui".into(),
            },
            correlation_id: None,
            causation_ref: None,
            payload: json!({ "text": "revised" }),
            now_ms: 1_250,
        })
        .unwrap();
    assert!(admit.should_wake);

    let fence2 = activate_actor(&store, actor_id, 1_300);
    assert!(fence2.epoch > fence1.epoch);
    let boot = store.bootstrap(&fence2).unwrap();
    assert_eq!(boot.checkpoint.as_ref().unwrap().control_state, json!({ "turn": 1 }));
    assert_eq!(boot.entries.len(), 1);
    assert_eq!(boot.entries[0].entry_id, e1);
    assert_eq!(boot.actor.timeline_gen, Some(1));

    // Only "fresh-msg" is deliverable; "stale-msg" was rejected.
    let delivered = store.deliver_next_message(&fence2).unwrap().unwrap();
    assert_eq!(delivered.idempotency_key, "fresh-msg");
    assert!(store.deliver_next_message(&fence2).unwrap().is_none());

    // Alarms from discarded timeline were deleted.
    assert!(store.list_alarms(&fence2).unwrap().is_empty());

    // Reusing "eff-1" with DIFFERENT args in new timeline_gen executes freshly (no EffectConflict or stale cache).
    assert!(matches!(
        store
            .begin_effect(BeginEffectParams {
                fence: fence2.clone(),
                idempotency_key: "eff-1".into(),
                resource: "/models/default".into(),
                action: "complete".into(),
                args: json!({ "prompt": "v2" }),
                side_effect: false,
                budget_estimate: UsageTotals {
                    invocations: 1,
                    ..Default::default()
                },
                ask_trap: false,
                trap_kind: None,
                trap_prompt: None,
            })
            .unwrap(),
        BeginEffectOutcome::Execute { .. }
    ));

    // In-flight INTENT effect blocks rewind until settled/cancelled.
    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 0,
                expected_checkpoint_seq: Some(3),
                idempotency_key: "rw-blocked".into(),
                now_ms: 1_350,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::EffectConflict
    );

    // Settle effect, park actor, then rewind to cp_seq = 0.
    store
        .settle_effect(SettleEffectParams {
            fence: fence2.clone(),
            call_id: "call-2".into(),
            idempotency_key: "eff-1".into(),
            outcome: SettleEffectKind::Settled {
                result: json!({ "ok": "new" }),
            },
            actual_usage: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
        })
        .unwrap();
    let park = store
        .try_park(ParkParams {
            fence: fence2.clone(),
            expected_checkpoint_seq: 3,
            control_state: None,
            append_entries: vec![],
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: vec![delivered.seq],
            flush_read_bytes: 0,
            wake_at_ms: None,
            wait_traps: None,
            wait_actors: None,
            reason: Some("idle".into()),
        })
        .unwrap();
    assert!(matches!(park, ParkOutcome::Parked { .. }));

    let rw0 = store
        .rewind_actor(RewindActorParams {
            actor_id: actor_id.into(),
            to_cp_seq: 0,
            expected_checkpoint_seq: Some(4),
            idempotency_key: "rw-zero".into(),
            now_ms: 1_400,
        })
        .unwrap();
    assert!(!rw0.evicted_active_lease);
    assert_eq!(rw0.reply.cp_seq, 5);
    assert_eq!(rw0.reply.rewound_to_cp_seq, 0);
    assert_eq!(rw0.reply.head_entry_id, None);
    let listed0 = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: actor_id.into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert!(listed0.entries.is_empty());
    assert_eq!(listed0.head_entry_id, None);

    // Rewound actor can commit new entries cleanly from cp_seq = 5 with head = None.
    let fence3 = activate_actor(&store, actor_id, 1_500);
    let e3 = Ulid::new().to_string();
    let committed = store
        .commit(CommitParams {
            fence: fence3,
            expected_checkpoint_seq: 5,
            control_state: Some(json!({ "turn": 1 })),
            append_entries: vec![StateEntryDraft {
                entry_id: e3.clone(),
                parent_id: None,
                kind: "conversation.user_msg".into(),
                data: json!({ "text": "restarted" }),
            }],
            head_entry_id: Some(Some(e3.clone())),
            base_entry_id: None,
            acked_seqs: vec![],
            flush_read_bytes: 0,
            events: vec![],
            terminal: false,
            terminal_result: None,
        })
        .unwrap();
    assert_eq!(committed.cp_seq, 6);
    let listed3 = store
        .list_actor_entries(&ClientListActorEntriesRequest {
            actor_id: actor_id.into(),
            head_entry_id: None,
            after_seq: None,
            limit: None,
        })
        .unwrap();
    assert_eq!(listed3.entries.len(), 1);
    assert_eq!(listed3.entries[0].entry_id, e3);
}

#[test]
fn rewind_actor_rejects_unknown_effects_and_open_traps() {
    let (_dir, store) = open_temp_store();
    let actor_id = "rewind-guard";
    let fence = spawn_and_activate(&store, actor_id, BudgetSpec::default(), 2_000);

    // Raise an OPEN trap via ask_trap=true.
    assert!(matches!(
        store
            .begin_effect(BeginEffectParams {
                fence: fence.clone(),
                idempotency_key: "trap-eff".into(),
                resource: "/fs".into(),
                action: "write".into(),
                args: json!({ "path": "/workspace/a.txt" }),
                side_effect: true,
                budget_estimate: UsageTotals::default(),
                ask_trap: true,
                trap_kind: Some("permission_approval".into()),
                trap_prompt: Some(json!({ "grant_id": "g1" })),
            })
            .unwrap(),
        BeginEffectOutcome::TrapPending { .. }
    ));

    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 0,
                expected_checkpoint_seq: None,
                idempotency_key: "rw-trap".into(),
                now_ms: 2_100,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::EffectConflict
    );

    // Deny the trap, then park and mark an effect UNKNOWN by crashing/reclaiming an INTENT.
    let traps = store.list_traps(Some(actor_id), None).unwrap();
    store
        .resolve_trap(ResolveTrapParams {
            trap_id: traps[0].trap_id.clone(),
            decision: TrapDecision::Deny,
            payload: None,
            resolved_by: "client:ui".into(),
            now_ms: 2_150,
        })
        .unwrap();

    assert!(matches!(
        store
            .begin_effect(BeginEffectParams {
                fence: fence.clone(),
                idempotency_key: "unk-eff".into(),
                resource: "/fs".into(),
                action: "write".into(),
                args: json!({ "path": "/workspace/b.txt" }),
                side_effect: true,
                budget_estimate: UsageTotals::default(),
                ask_trap: false,
                trap_kind: None,
                trap_prompt: None,
            })
            .unwrap(),
        BeginEffectOutcome::Execute { .. }
    ));
    store
        .settle_effect(SettleEffectParams {
            fence: fence.clone(),
            call_id: "call-unk".into(),
            idempotency_key: "unk-eff".into(),
            outcome: SettleEffectKind::Unknown {
                reason: "timeout".into(),
            },
            actual_usage: UsageTotals::default(),
        })
        .unwrap();

    assert_eq!(
        store
            .rewind_actor(RewindActorParams {
                actor_id: actor_id.into(),
                to_cp_seq: 0,
                expected_checkpoint_seq: None,
                idempotency_key: "rw-unk".into(),
                now_ms: 2_200,
            })
            .unwrap_err()
            .code,
        KernelErrorCode::EffectUnknown
    );
}

#[test]
fn accept_hello_reports_read_byte_budget_across_ancestors() {
    let (_dir, store) = open_temp_store();
    let parent = spawn_and_activate(&store, "parent-no-budget", BudgetSpec::default(), 1_000);
    // Parent without max_read_bytes -> false.
    let child_id = "child-no-budget";
    store
        .create_actor(CreateActorParams {
            actor_id: child_id.into(),
            parent_actor_id: Some(parent.actor_id.clone()),
            root_correlation_id: "corr-child".into(),
            harness_spec: HarnessSpec::Template {
                name: "test-harness".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_050,
        })
        .unwrap();
    let child_tok = sha256_hex(b"tok-child-no");
    store
        .claim_lease(ClaimLeaseParams {
            actor_id: child_id.into(),
            lease_token_hash: child_tok.clone(),
            ttl_ms: 15_000,
            now_ms: 1_060,
        })
        .unwrap();
    let hello_no = store
        .accept_hello(AcceptHelloParams {
            actor_id: child_id.into(),
            lease_token_hash: child_tok,
            connection_id: "conn-c1".into(),
            ttl_ms: 15_000,
            now_ms: 1_070,
        })
        .unwrap();
    assert!(!hello_no.has_read_byte_budget);

    // Ancestor with max_read_bytes -> child inherits has_read_byte_budget = true.
    let budgeted_parent = spawn_and_activate(
        &store,
        "parent-budget",
        BudgetSpec {
            max_read_bytes: Some(4096),
            ..Default::default()
        },
        1_100,
    );
    let child_with_id = "child-inherited-budget";
    store
        .create_actor(CreateActorParams {
            actor_id: child_with_id.into(),
            parent_actor_id: Some(budgeted_parent.actor_id),
            root_correlation_id: "corr-child2".into(),
            harness_spec: HarnessSpec::Template {
                name: "test-harness".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1_110,
        })
        .unwrap();
    let child_tok2 = sha256_hex(b"tok-child-yes");
    store
        .claim_lease(ClaimLeaseParams {
            actor_id: child_with_id.into(),
            lease_token_hash: child_tok2.clone(),
            ttl_ms: 15_000,
            now_ms: 1_120,
        })
        .unwrap();
    let hello_yes = store
        .accept_hello(AcceptHelloParams {
            actor_id: child_with_id.into(),
            lease_token_hash: child_tok2,
            connection_id: "conn-c2".into(),
            ttl_ms: 15_000,
            now_ms: 1_130,
        })
        .unwrap();
    assert!(hello_yes.has_read_byte_budget);
}

#[test]
fn exit_actor_flushes_pending_read_bytes_and_idle_checks_work() {
    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "exit-flush-actor", BudgetSpec::default(), 2_000);

    // Idle checks must return false initially and empty inbox/steer must return empty.
    assert!(!store.has_reapable_actors(2_020).unwrap());
    assert!(!store.has_due_alarms(2_020).unwrap());
    assert!(store.deliver_next_message(&fence).unwrap().is_none());
    assert!(store.poll_steer(&fence, 10).unwrap().is_empty());

    // Schedule future alarm: not due yet, then due.
    store
        .schedule_alarm(ScheduleAlarmParams {
            fence: fence.clone(),
            key: "a1".into(),
            trigger: duya_protocol::AlarmTrigger::At {
                timestamp_ms: 3_000,
            },
            payload: json!({ "k": 1 }),
        })
        .unwrap();
    assert!(!store.has_due_alarms(2_999).unwrap());
    assert!(store.has_due_alarms(3_000).unwrap());
    assert_eq!(store.fire_due_alarms(3_000).unwrap(), Vec::<String>::new());
    assert!(!store.has_due_alarms(3_000).unwrap());

    // exit_actor flushes read bytes even with empty entries / None control_state.
    store
        .exit_actor(
            fence,
            duya_protocol::ActorExitRequest {
                expected_checkpoint_seq: 0,
                reason: duya_protocol::ActorExitReason::Completed,
            },
            2048,
        )
        .unwrap();
    let actor = store.get_actor("exit-flush-actor").unwrap().unwrap();
    assert_eq!(actor.usage.read_bytes, 2048);
    assert_eq!(actor.status, ActorStatus::Terminated);
    // actor_cleanup row was queued by terminalize, so has_reapable_actors must be true.
    assert!(store.has_reapable_actors(3_010).unwrap());
    assert_eq!(
        store.reap_actors(3_010).unwrap(),
        vec!["exit-flush-actor".to_string()]
    );
    store.complete_actor_cleanup("exit-flush-actor").unwrap();
    assert!(!store.has_reapable_actors(3_020).unwrap());
}

#[test]
fn settle_effect_pre_encoded_zstd_and_direct_record_match() {
    let (_dir, store) = open_temp_store();
    let fence = spawn_and_activate(&store, "settle-zstd-actor", BudgetSpec::default(), 4_000);

    let big_payload = json!({ "blob": "x".repeat(8192) });
    store
        .begin_effect(BeginEffectParams {
            fence: fence.clone(),
            idempotency_key: "k-big".into(),
            resource: "/fs".into(),
            action: "write".into(),
            args: json!({ "path": "/tmp/x" }),
            side_effect: true,
            budget_estimate: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
            ask_trap: false,
            trap_kind: None,
            trap_prompt: None,
        })
        .unwrap();

    let settled = store
        .settle_effect(SettleEffectParams {
            fence: fence.clone(),
            call_id: "c-big".into(),
            idempotency_key: "k-big".into(),
            outcome: SettleEffectKind::Settled {
                result: big_payload.clone(),
            },
            actual_usage: UsageTotals {
                invocations: 1,
                input_tokens: 10,
                ..Default::default()
            },
        })
        .unwrap();
    assert_eq!(settled.status, EffectStatus::Settled);
    assert_eq!(settled.result.as_ref(), Some(&big_payload));
    assert_eq!(settled.settled_at_ms, Some(fence.now_ms));
    assert_eq!(settled.reserved, UsageTotals::default());

    let from_db = store
        .list_effects("settle-zstd-actor", Some(EffectStatus::Settled))
        .unwrap();
    assert_eq!(from_db.len(), 1);
    assert_eq!(from_db[0].result, settled.result);
    assert_eq!(from_db[0].usage, settled.usage);
    assert_eq!(from_db[0].settled_at_ms, settled.settled_at_ms);
}
