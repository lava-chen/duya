//! SQLite schema version 1 DDL (spec §9.2 — 8 authoritative tables).

use rusqlite::Connection;

use duya_protocol::{KernelError, KernelErrorCode};

pub const SCHEMA_VERSION: i32 = 7;

pub const SCHEMA_V1_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS actors (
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
CREATE INDEX IF NOT EXISTS idx_actors_sched
    ON actors(status, wake_at_ms, lease_expires_at_ms)
    WHERE status IN ('CREATED','PARKED','STARTING','ACTIVE');
CREATE INDEX IF NOT EXISTS idx_actors_parent
    ON actors(parent_actor_id)
    WHERE parent_actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_actors_fork_source
    ON actors(fork_source_actor_id)
    WHERE fork_source_actor_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS checkpoints (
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

CREATE TABLE IF NOT EXISTS state_entries (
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
CREATE INDEX IF NOT EXISTS idx_state_entries_actor_parent
    ON state_entries(actor_id, parent_id);

CREATE TABLE IF NOT EXISTS channel_messages (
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
CREATE INDEX IF NOT EXISTS idx_channel_unacked
    ON channel_messages(actor_id, priority, seq)
    WHERE stage IN ('persisted', 'delivered');

CREATE TABLE IF NOT EXISTS journal_events (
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
CREATE INDEX IF NOT EXISTS idx_journal_correlation
    ON journal_events(correlation_id, created_at_ms)
    WHERE correlation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS effect_intents (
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
CREATE INDEX IF NOT EXISTS idx_effects_unresolved
    ON effect_intents(actor_id, status)
    WHERE status IN ('INTENT', 'AWAITING_TRAP', 'UNKNOWN');

CREATE TABLE IF NOT EXISTS capability_grants (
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
CREATE INDEX IF NOT EXISTS idx_grants_actor_active
    ON capability_grants(actor_id)
    WHERE revoked_at_ms IS NULL;

CREATE TABLE IF NOT EXISTS traps (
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
CREATE INDEX IF NOT EXISTS idx_traps_actor_open
    ON traps(actor_id, status)
    WHERE status IN ('OPEN', 'APPROVED');
"#;

pub const SCHEMA_V2_MIGRATION: &str = r#"
ALTER TABLE actors ADD COLUMN wait_traps_json TEXT;

CREATE TABLE IF NOT EXISTS actor_alarms (
    actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
    alarm_key         TEXT NOT NULL,
    trigger_json      TEXT NOT NULL,
    payload_json      TEXT NOT NULL DEFAULT 'null',
    next_fire_at_ms   INTEGER NOT NULL,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (actor_id, alarm_key)
);
CREATE INDEX IF NOT EXISTS idx_actor_alarms_due
    ON actor_alarms(next_fire_at_ms);
"#;

pub const SCHEMA_V3_MIGRATION: &str = r#"
ALTER TABLE actors ADD COLUMN environment_json TEXT;
"#;

const SCHEMA_V4_MIGRATION: &str = r#"
ALTER TABLE actors ADD COLUMN wait_actors_json TEXT;
CREATE TABLE child_spawns (
    parent_actor_id TEXT NOT NULL REFERENCES actors(actor_id),
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    child_actor_id TEXT NOT NULL REFERENCES actors(actor_id),
    journal_seq INTEGER NOT NULL,
    PRIMARY KEY (parent_actor_id, idempotency_key)
);
CREATE TABLE actor_cleanup (
    actor_id TEXT PRIMARY KEY REFERENCES actors(actor_id)
);
"#;

const SCHEMA_V5_MIGRATION: &str = r#"
CREATE TABLE process_jobs (
    job_id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL REFERENCES actors(actor_id)
);
CREATE INDEX idx_process_jobs_actor ON process_jobs(actor_id);
"#;

const SCHEMA_V6_MIGRATION: &str = r#"
ALTER TABLE process_jobs ADD COLUMN detached INTEGER NOT NULL DEFAULT 1 CHECK (detached IN (0, 1));
ALTER TABLE process_jobs ADD COLUMN finished_at_ms INTEGER;
ALTER TABLE process_jobs ADD COLUMN outcome_json TEXT;
CREATE INDEX idx_process_jobs_finished ON process_jobs(finished_at_ms, job_id) WHERE finished_at_ms IS NOT NULL;
"#;

const SCHEMA_V7_MIGRATION: &str = r#"
ALTER TABLE actors ADD COLUMN timeline_gen INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS actor_rewinds (
    actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
    idempotency_key   TEXT NOT NULL,
    request_hash      TEXT NOT NULL,
    new_cp_seq        INTEGER NOT NULL,
    rewound_to_cp_seq INTEGER NOT NULL,
    head_entry_id     TEXT,
    base_entry_id     TEXT,
    journal_seq       INTEGER NOT NULL,
    created_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (actor_id, idempotency_key)
);

CREATE TABLE effect_intents_v7 (
    actor_id            TEXT NOT NULL REFERENCES actors(actor_id),
    timeline_gen        INTEGER NOT NULL DEFAULT 0,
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
    PRIMARY KEY (actor_id, timeline_gen, idempotency_key)
);

INSERT INTO effect_intents_v7 (
    actor_id, timeline_gen, idempotency_key, intent_epoch, attempt_count, resource, action,
    side_effect, request_hash, status, retryable, reserved_json,
    result_encoding, result_bytes, error_json, usage_json, reconciled_by,
    created_at_ms, settled_at_ms, reconciled_at_ms
)
SELECT
    actor_id, 0, idempotency_key, intent_epoch, attempt_count, resource, action,
    side_effect, request_hash, status, retryable, reserved_json,
    result_encoding, result_bytes, error_json, usage_json, reconciled_by,
    created_at_ms, settled_at_ms, reconciled_at_ms
FROM effect_intents;

DROP TABLE effect_intents;
ALTER TABLE effect_intents_v7 RENAME TO effect_intents;
CREATE INDEX idx_effects_unresolved
    ON effect_intents(actor_id, timeline_gen, status)
    WHERE status IN ('INTENT', 'AWAITING_TRAP', 'UNKNOWN');
"#;

pub fn migrate(conn: &Connection) -> Result<(), KernelError> {
    let current: i32 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(db_err)?;

    if current > SCHEMA_VERSION {
        return Err(KernelError::new(
            KernelErrorCode::InternalError,
            format!(
                "database schema version {current} is newer than supported version {SCHEMA_VERSION}"
            ),
        ));
    }

    if current < SCHEMA_VERSION {
        conn.execute_batch("BEGIN IMMEDIATE;").map_err(db_err)?;
        let res = (|| -> rusqlite::Result<()> {
            if current < 1 {
                conn.execute_batch(SCHEMA_V1_DDL)?;
            }
            if current < 2 {
                conn.execute_batch(SCHEMA_V2_MIGRATION)?;
            }
            if current < 3 {
                conn.execute_batch(SCHEMA_V3_MIGRATION)?;
            }
            if current < 4 {
                conn.execute_batch(SCHEMA_V4_MIGRATION)?;
            }
            if current < 5 {
                conn.execute_batch(SCHEMA_V5_MIGRATION)?;
            }
            if current < 6 {
                conn.execute_batch(SCHEMA_V6_MIGRATION)?;
            }
            if current < 7 {
                conn.execute_batch(SCHEMA_V7_MIGRATION)?;
            }
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            conn.execute_batch("COMMIT;")
        })();
        if let Err(err) = res {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(db_err(err));
        }
    }

    Ok(())
}

pub(crate) fn db_err(err: rusqlite::Error) -> KernelError {
    KernelError::new(
        KernelErrorCode::InternalError,
        format!("sqlite error: {err}"),
    )
}
