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
        command.arg(&script);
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
            assert_eq!(actor_record.status, ActorStatus::Starting);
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
