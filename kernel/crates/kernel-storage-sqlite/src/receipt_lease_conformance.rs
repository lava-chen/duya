//! Isolated same-database conformance, not a production migration or broker API.
use super::*;
use duya_protocol::{ActorStatus, HarnessSpec};
use rusqlite::{OptionalExtension, params};
use serde_json::json;
use std::path::Path;
use std::sync::{Arc, Barrier};

const ACTOR: &str = "act_conformance";
const RECEIPT: &str = "fixture-receipt";
const BINDING: &str = "fixture:exact-version/artifact+entry-digests/zero-authority";

fn open(path: &Path) -> SqliteStorage {
    SqliteStorage::open(SqliteStorageConfig::new(path)).unwrap()
}

fn seed(store: &SqliteStorage) {
    store
        .create_actor(CreateActorParams {
            actor_id: ACTOR.into(),
            parent_actor_id: None,
            root_correlation_id: "corr_conformance".into(),
            harness_spec: HarnessSpec::Template {
                name: "fixture-conformance".into(),
            },
            mounts: vec![],
            environment: None,
            grants: vec![],
            budget: Default::default(),
            supervision: Default::default(),
            metadata: json!({}),
            max_consecutive_failures: 3,
            now_ms: 1000,
        })
        .unwrap();
    store
        .exec_write(|conn| {
            run_isolated(conn, |conn| {
                conn.execute_batch(
                    "CREATE TABLE private_receipt_fixture (
                receipt_id TEXT PRIMARY KEY,
                actor_id TEXT NOT NULL,
                binding TEXT NOT NULL,
                issued INTEGER NOT NULL,
                expires INTEGER NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                leased_epoch INTEGER
             );",
                )
                .map_err(db_err)?;
                conn.execute(
            "INSERT INTO private_receipt_fixture(receipt_id,actor_id,binding,issued,expires)
             VALUES (?1,?2,?3,1000,2000)",
            params![RECEIPT, ACTOR, BINDING],
        ).map_err(db_err)?;
                Ok(())
            })
        })
        .unwrap();
}

fn denied() -> KernelError {
    KernelError::new(KernelErrorCode::Unauthorized, "receipt is not active")
}

fn claim(
    store: &SqliteStorage,
    binding: &'static str,
    now: i64,
) -> Result<ClaimLeaseOutcome, KernelError> {
    store.exec_write(move |conn| {
        run_isolated(conn, |conn| {
            // This check, the real lease write/journal, and tagging the lease
            // epoch are all inside one writer operation/transaction.
            let allowed: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM private_receipt_fixture
             WHERE receipt_id=?1 AND actor_id=?2 AND binding=?3 AND revoked=0
              AND issued<=?4 AND expires>?4)",
                    params![RECEIPT, ACTOR, binding, now],
                    |row| row.get(0),
                )
                .map_err(db_err)?;
            if !allowed {
                return Err(denied());
            }
            let outcome = tx::claim_lease(
                conn,
                ClaimLeaseParams {
                    actor_id: ACTOR.into(),
                    lease_token_hash: "generated-fixture-token-hash".into(),
                    now_ms: now,
                    ttl_ms: 5000,
                },
            )?;
            let updated = conn
                .execute(
                    "UPDATE private_receipt_fixture SET leased_epoch=?1
             WHERE receipt_id=?2 AND actor_id=?3 AND binding=?4 AND revoked=0",
                    params![outcome.epoch as i64, RECEIPT, ACTOR, binding],
                )
                .map_err(db_err)?;
            if updated != 1 {
                // Also rolls back the real claim and its journal using run_isolated.
                return Err(denied());
            }
            Ok(outcome)
        })
    })
}

#[derive(Debug, PartialEq, Eq)]
struct StopTarget {
    actor_id: String,
    epoch: u64,
}

fn revoke(store: &SqliteStorage) -> Result<Option<StopTarget>, KernelError> {
    store.exec_write(|conn| {
        run_isolated(conn, |conn| {
            let count = conn
                .execute(
                    "UPDATE private_receipt_fixture SET revoked=1
             WHERE receipt_id=?1 AND actor_id=?2 AND binding=?3",
                    params![RECEIPT, ACTOR, BINDING],
                )
                .map_err(db_err)?;
            if count != 1 {
                return Err(denied());
            }
            let target = conn
                .query_row(
                    "SELECT a.actor_id, a.lease_epoch
             FROM private_receipt_fixture r JOIN actors a ON a.actor_id=r.actor_id
             WHERE r.receipt_id=?1 AND r.leased_epoch=a.lease_epoch
             AND a.status IN ('STARTING','ACTIVE')",
                    [RECEIPT],
                    |row| {
                        Ok(StopTarget {
                            actor_id: row.get(0)?,
                            epoch: row.get(1)?,
                        })
                    },
                )
                .optional()
                .map_err(db_err)?;
            // This is an observed target, not a signal, termination or proof of
            // stop. The caller would have to hand an epoch-fenced stop to Host.
            Ok(target)
        })
    })
}

#[test]
fn receipt_revoke_commit_first_denies_real_lease_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("kernel.db");
    let store = open(&db);
    seed(&store);
    let before = store.get_actor(ACTOR).unwrap().unwrap();
    assert_eq!(revoke(&store).unwrap(), None);
    drop(store);

    let reopened = open(&db);
    assert!(
        matches!(claim(&reopened, BINDING, 1200), Err(e) if e.code == KernelErrorCode::Unauthorized)
    );
    let after = reopened.get_actor(ACTOR).unwrap().unwrap();
    assert_eq!(after.status, ActorStatus::Created);
    assert_eq!(before.lease_epoch, after.lease_epoch);
    assert_eq!(before.last_journal_seq, after.last_journal_seq);
}

#[test]
fn receipt_lease_commit_first_revoke_returns_exact_live_epoch_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("kernel.db");
    let store = open(&db);
    seed(&store);
    for (binding, now) in [(BINDING, 999), (BINDING, 2000), ("wrong-binding", 1200)] {
        assert!(
            matches!(claim(&store, binding, now), Err(e) if e.code == KernelErrorCode::Unauthorized)
        );
    }
    let leased = claim(&store, BINDING, 1200).unwrap();
    drop(store);

    let reopened = open(&db);
    assert_eq!(
        revoke(&reopened).unwrap(),
        Some(StopTarget {
            actor_id: ACTOR.into(),
            epoch: leased.epoch
        })
    );
    let current = reopened.get_actor(ACTOR).unwrap().unwrap();
    assert_eq!(current.status, ActorStatus::Starting); // Identified, not stopped.
    assert_eq!(current.lease_epoch, leased.epoch);
    assert!(
        matches!(claim(&reopened, BINDING, 1300), Err(e) if e.code == KernelErrorCode::Unauthorized)
    );
}

#[test]
fn receipt_concurrent_actual_writer_orders_revoke_and_lease_without_gap() {
    for _ in 0..8 {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("kernel.db");
        let store = Arc::new(open(&db));
        seed(&store);
        let before = store.get_actor(ACTOR).unwrap().unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let (leased, revoked) = std::thread::scope(|scope| {
            let lease = scope.spawn(|| {
                barrier.wait();
                claim(&store, BINDING, 1200)
            });
            let revoke_worker = scope.spawn(|| {
                barrier.wait();
                revoke(&store).unwrap()
            });
            barrier.wait();
            (lease.join().unwrap(), revoke_worker.join().unwrap())
        });
        let after = store.get_actor(ACTOR).unwrap().unwrap();
        match leased {
            Ok(lease) => {
                assert_eq!(
                    revoked,
                    Some(StopTarget {
                        actor_id: ACTOR.into(),
                        epoch: lease.epoch
                    })
                );
                assert_eq!(after.lease_epoch, lease.epoch);
                assert_eq!(after.status, ActorStatus::Starting);
            }
            Err(error) => {
                assert_eq!(error.code, KernelErrorCode::Unauthorized);
                assert_eq!(revoked, None);
                assert_eq!(after.lease_epoch, before.lease_epoch);
                assert_eq!(after.last_journal_seq, before.last_journal_seq);
            }
        }
    }
}

#[test]
fn receipt_lease_bookkeeping_error_rolls_back_real_epoch_and_journal() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir.path().join("kernel.db"));
    seed(&store);
    let before = store.get_actor(ACTOR).unwrap().unwrap();
    store
        .exec_write(|conn| {
            run_isolated(conn, |conn| {
                conn.execute_batch(
                    "CREATE TRIGGER fixture_lease_update_failure BEFORE UPDATE OF leased_epoch
             ON private_receipt_fixture BEGIN SELECT RAISE(ABORT,'fixture fault'); END;",
                )
                .map_err(db_err)?;
                Ok(())
            })
        })
        .unwrap();
    assert!(claim(&store, BINDING, 1200).is_err());
    let after = store.get_actor(ACTOR).unwrap().unwrap();
    assert_eq!(after.status, ActorStatus::Created);
    assert_eq!(after.lease_epoch, before.lease_epoch);
    assert_eq!(after.last_journal_seq, before.last_journal_seq);
    assert_eq!(revoke(&store).unwrap(), None);
}
