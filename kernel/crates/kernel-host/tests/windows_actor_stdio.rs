#![cfg(windows)]

//! Actual SDK subprocess against host-owned pipes and the real SQLite actor
//! ledger. No provider or OS capabilities; Echo only, not product activation.
use std::{path::PathBuf, sync::Arc, time::Duration};

use duya_protocol::{
    ActorStatus, BudgetSpec, HarnessSpec, MessagePriority, SenderIdentity, SenderKind,
    SupervisionPolicy,
};
use kernel_core::{AdmitMessageParams, ClaimLeaseParams, CreateActorParams, KernelStorage, sha256_hex};
use kernel_drivers::DriverDispatcher;
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn actual_sdk_actor_owned_stdio_echo_and_scope() {
    let node = std::env::var_os("DUYA_TEST_NODE_BIN").expect("native Node fixture path");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../sdk/typescript/packages/harness-sdk/test/owned-stdio-fixture.mjs");
    assert!(script.is_file());
    let fixture = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let root = WindowsStateRoot::acquire_or_create(&fixture.path().join("state")).unwrap();
    let lease = root.acquire_instance_lease().unwrap();
    let storage = Arc::new(
        SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap(),
    );
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage.clone(),
        Arc::new(DriverDispatcher::default()),
    );
    for (actor, wrong_actor, stale_epoch) in [
        ("echo-positive", false, false),
        ("echo-negative", true, false),
        ("echo-stale", false, true),
    ] {
        let now = KernelHost::now_ms();
        storage.create_actor(CreateActorParams {
            actor_id: actor.into(),
            parent_actor_id: None,
            root_correlation_id: format!("corr-{actor}"),
            harness_spec: HarnessSpec::Template { name: "fixture-echo".into() },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: BudgetSpec::default(),
            supervision: SupervisionPolicy::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: now,
        }).unwrap();
        let token = format!("fixture-only-{}", ulid::Ulid::new());
        let claim = storage.claim_lease(ClaimLeaseParams {
            actor_id: actor.into(),
            lease_token_hash: sha256_hex(token.as_bytes()),
            ttl_ms: 20_000,
            now_ms: now,
        }).unwrap();
        if !wrong_actor && !stale_epoch {
            storage.admit_message(AdmitMessageParams {
                actor_id: actor.into(),
                idempotency_key: "fixture-message".into(),
                priority: MessagePriority::Normal,
                sender: SenderIdentity { kind: SenderKind::Client, id: "test-owner".into() },
                correlation_id: None,
                causation_ref: None,
                payload: json!({"question": "fixture request"}),
                now_ms: now,
            }).unwrap();
        }
        let mut command = tokio::process::Command::new(&node);
        command.arg(&script).env_remove("DUYA_TEST_RECOVERY");
        if wrong_actor {
            command.env("DUYA_TEST_WRONG_ACTOR", "1");
        } else {
            command.env_remove("DUYA_TEST_WRONG_ACTOR");
        }
        if stale_epoch {
            command.env("DUYA_TEST_STALE_EPOCH", "1");
        } else {
            command.env_remove("DUYA_TEST_STALE_EPOCH");
        }
        let cancellation = CancellationToken::new();
        let status = tokio::time::timeout(Duration::from_secs(20),
            kernel_host::server::run_windows_owned_harness_preflight(
                host.clone(), command, actor.into(), token, claim.epoch, cancellation.clone(),
            ),
        ).await;
        cancellation.cancel();
        assert!(status.unwrap().unwrap().success());
        let actor_record = storage.get_actor(actor).unwrap().unwrap();
        if wrong_actor {
            assert_eq!(actor_record.status, ActorStatus::Parked);
            assert_eq!(actor_record.latest_cp_seq, 0);
        } else if stale_epoch {
            assert_ne!(actor_record.status, ActorStatus::Active);
            assert_eq!(actor_record.latest_cp_seq, 0);
        } else {
            assert_eq!(actor_record.status, ActorStatus::Terminated);
            assert_eq!(actor_record.latest_cp_seq, 1);
            let journal = storage.read_journal(actor, 0, false).unwrap();
            assert!(journal.iter().any(|e| e.payload.to_string().contains("echo: fixture request")));
        }
    }
    drop(host);
    drop(storage);
    drop(lease);
    drop(root);
}

#[tokio::test]
async fn actual_sdk_actor_crash_and_resume_without_replay() {
    let node = std::env::var_os("DUYA_TEST_NODE_BIN").expect("native Node fixture path");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../sdk/typescript/packages/harness-sdk/test/owned-stdio-fixture.mjs");
    let fixture = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let root = WindowsStateRoot::acquire_or_create(&fixture.path().join("state")).unwrap();
    let lease = root.acquire_instance_lease().unwrap();
    let storage = Arc::new(
        SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap(),
    );
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage.clone(),
        Arc::new(DriverDispatcher::default()),
    );
    let actor = "echo-recover";
    let now = KernelHost::now_ms();
    storage.create_actor(CreateActorParams {
        actor_id: actor.into(),
        parent_actor_id: None,
        root_correlation_id: "fixture-recovery".into(),
        harness_spec: HarnessSpec::Template { name: "fixture-echo".into() },
        mounts: vec![],
        environment: None,
        grants: vec![],
        budget: BudgetSpec::default(),
        supervision: SupervisionPolicy::default(),
        metadata: json!({}),
        max_consecutive_failures: 3,
        now_ms: now,
    }).unwrap();
    storage.admit_message(AdmitMessageParams {
        actor_id: actor.into(),
        idempotency_key: "fixture-message".into(),
        priority: MessagePriority::Normal,
        sender: SenderIdentity { kind: SenderKind::Client, id: "test-owner".into() },
        correlation_id: None,
        causation_ref: None,
        payload: json!({"question":"fixture request"}),
        now_ms: now,
    }).unwrap();
    let token = format!("fixture-only-{}", ulid::Ulid::new());
    let claim = storage.claim_lease(ClaimLeaseParams {
        actor_id: actor.into(), lease_token_hash: sha256_hex(token.as_bytes()),
        ttl_ms: 20_000, now_ms: now,
    }).unwrap();
    let cancel = CancellationToken::new();
    let mut command = tokio::process::Command::new(&node);
    command.arg(&script)
        .env("DUYA_TEST_RECOVERY", "kill_after_commit")
        .env_remove("DUYA_TEST_STALE_EPOCH")
        .env_remove("DUYA_TEST_WRONG_ACTOR");
    let first = tokio::spawn(kernel_host::server::run_windows_owned_harness_preflight(
        host.clone(), command, actor.into(), token, claim.epoch, cancel.clone(),
    ));
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if storage.get_actor(actor).unwrap().unwrap().latest_cp_seq == 1 {
                break;
            }
            assert!(!first.is_finished(), "fixture exited before first checkpoint");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }).await.unwrap();
    cancel.cancel();
    let killed = tokio::time::timeout(Duration::from_secs(10), first).await.unwrap().unwrap().unwrap();
    assert!(!killed.success());
    let parked = storage.get_actor(actor).unwrap().unwrap();
    assert_eq!(parked.status, ActorStatus::Parked);
    assert_eq!(parked.latest_cp_seq, 1);
    assert_eq!(parked.consecutive_failures, 1);

    // New host instance, same durable DB; this is recovery of actor state,
    // not installed Desktop shutdown/restart or external side effects.
    drop(host);
    drop(storage);
    let storage = Arc::new(
        SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap(),
    );
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage.clone(),
        Arc::new(DriverDispatcher::default()),
    );
    let next_token = format!("fixture-only-{}", ulid::Ulid::new());
    if let Some(wake) = parked.wake_at_ms {
        let wait = (wake - KernelHost::now_ms()).max(0) as u64;
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
    let now = KernelHost::now_ms();
    let recovered = storage.claim_lease(ClaimLeaseParams {
        actor_id: actor.into(), lease_token_hash: sha256_hex(next_token.as_bytes()),
        ttl_ms: 20_000, now_ms: now,
    }).unwrap();
    assert!(recovered.epoch > claim.epoch);
    let mut command = tokio::process::Command::new(&node);
    command.arg(&script)
        .env("DUYA_TEST_RECOVERY", "resume")
        .env_remove("DUYA_TEST_STALE_EPOCH")
        .env_remove("DUYA_TEST_WRONG_ACTOR");
    let status = tokio::time::timeout(Duration::from_secs(20),
        kernel_host::server::run_windows_owned_harness_preflight(
            host, command, actor.into(), next_token, recovered.epoch, CancellationToken::new(),
        ),
    ).await.unwrap().unwrap();
    assert!(status.success());
    let actor_record = storage.get_actor(actor).unwrap().unwrap();
    assert_eq!(actor_record.status, ActorStatus::Terminated);
    assert_eq!(actor_record.latest_cp_seq, 2);
    let journal = storage.read_journal(actor, 0, false).unwrap();
    assert_eq!(journal.iter().filter(|e| e.event_type == "fixture.echo").count(), 1);
    assert_eq!(journal.iter().filter(|e| e.event_type == "fixture.recovered").count(), 1);
}

#[cfg(feature = "windows-runtime-fixture")]
#[tokio::test]
async fn actual_scheduler_launches_only_admitted_owned_windows_actor() {
    let node = std::env::var_os("DUYA_TEST_NODE_BIN").expect("native Node fixture path");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../sdk/typescript/packages/harness-sdk/test/owned-stdio-fixture.mjs");
    let fixture = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let root = WindowsStateRoot::acquire_or_create(&fixture.path().join("state")).unwrap();
    let lease = root.acquire_instance_lease().unwrap();
    let storage = Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap());
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"),"full"),
        storage.clone(), Arc::new(DriverDispatcher::default()),
    );
    let unauthorized = "unadmitted-arbitrary-command";
    let approved = "admitted-scheduler-echo";
    for (actor, spec) in [
        (unauthorized, HarnessSpec::Command {
            program: node.to_string_lossy().to_string(),
            args:vec!["-e".into(),"process.exit(99)".into()],cwd:None,env:Default::default(),
        }),
        (approved,HarnessSpec::Template{name:"windows-owned-fixture".into()}),
    ] {
        let now=KernelHost::now_ms();
        storage.create_actor(CreateActorParams {
            actor_id:actor.into(),parent_actor_id:None,root_correlation_id:format!("fixture-{actor}"),
            harness_spec:spec,mounts:vec![],environment:None,grants:vec![],budget:BudgetSpec::default(),
            supervision:SupervisionPolicy::default(),metadata:json!({}),max_consecutive_failures:3,now_ms:now,
        }).unwrap();
        storage.admit_message(AdmitMessageParams {
            actor_id:actor.into(),idempotency_key:"fixture-start".into(),priority:MessagePriority::Normal,
            sender:SenderIdentity{kind:SenderKind::Client,id:"fixture-owner".into()},correlation_id:None,causation_ref:None,
            payload:json!({"question":"fixture request"}),now_ms:now,
        }).unwrap();
    }
    let launches=Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count=launches.clone();
    let launch_node=node.clone();
    let factory=Arc::new(move || {
        count.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
        let mut command=tokio::process::Command::new(&launch_node);
        command.arg(&script).env_remove("DUYA_TEST_WRONG_ACTOR").env_remove("DUYA_TEST_STALE_EPOCH").env_remove("DUYA_TEST_RECOVERY");
        command
    });
    assert!(host.admit_windows_diagnostic_actor(unauthorized,None,factory.clone()).await.is_err());
    host.admit_windows_diagnostic_actor(approved,None,factory).await.unwrap();
    let stop=CancellationToken::new();
    host.spawn_scheduler_loop(stop.clone());
    tokio::time::timeout(Duration::from_secs(20),async {
        loop {
            let actual=storage.get_actor(approved).unwrap().unwrap();
            if actual.status==ActorStatus::Terminated {
                assert_eq!(actual.latest_cp_seq,1);
                break;
            }
            assert_ne!(actual.status,ActorStatus::Failed);
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    stop.cancel();
    let denied=storage.get_actor(unauthorized).unwrap().unwrap();
    assert_eq!(denied.status,ActorStatus::Created);
    assert_eq!(denied.lease_epoch,0);
    assert_eq!(launches.load(std::sync::atomic::Ordering::Relaxed),1);
    let journal=storage.read_journal(approved,0,false).unwrap();
    assert_eq!(journal.iter().filter(|e|e.event_type=="fixture.echo").count(),1);
}
