## 9. Storage contract and SQLite backend

### 9.1 Group commit, durability, compression, blob GC, and archival

```text
<data_root>/
  kernel.db           # single authoritative SQLite WAL database
  kernel.db-wal
  kernel.db-shm
  blobs/<sha256>      # immutable content-addressed payloads > 64 KiB (zstd)
  archive/            # cold .jsonl.zst archives + sha256 checksums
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
- **Compression & 64 KiB blob spillover**: payloads `> 4 KiB` are `zstd`
  compressed. Compressed payloads `<= 64 KiB` stay inline in SQLite; `> 64 KiB`
  are written atomically (`blobs/.tmp-<uuid>` -> `fsync` -> `rename` -> dir
  `fsync`) and registered in `blob_refs` inside the committing transaction.
- **Mark-and-Sweep Blob GC (no refcounts)**: background `gc_blobs` unlinks
  `blobs/<sha256>` only when `NOT EXISTS(SELECT 1 FROM blob_refs WHERE sha256 = ?)`
  **and** file `mtime < now - 24h` (`.tmp-*` older than `1h` are unlinked).
- **Hot/cold archival**: rows in `journal_events` and `state_entries` outside
  the hot window (default 30 days / last `N` checkpoints) and strictly older
  than every live/forked actor's `base_entry_id` export to checksummed
  `archive/*.jsonl.zst`, delete atomically with their `blob_refs`, and reclaim
  pages via `PRAGMA incremental_vacuum(N)`.

### 9.2 Schema DDL (schema version 1)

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
    actor_id                  TEXT NOT NULL REFERENCES actors(actor_id),
    cp_seq                    INTEGER NOT NULL,
    parent_cp_seq             INTEGER,
    head_entry_id             TEXT,
    base_entry_id             TEXT,
    encoding                  TEXT NOT NULL DEFAULT 'raw' CHECK (encoding IN ('raw', 'zstd')),
    control_state_bytes       BLOB,
    control_state_blob_sha256 TEXT,
    created_at_ms             INTEGER NOT NULL,
    PRIMARY KEY (actor_id, cp_seq),
    CHECK (NOT (control_state_bytes IS NOT NULL AND control_state_blob_sha256 IS NOT NULL))
);

CREATE TABLE state_entries (
    actor_id                  TEXT NOT NULL REFERENCES actors(actor_id),
    entry_id                  TEXT NOT NULL,
    entry_seq                 INTEGER NOT NULL,
    parent_id                 TEXT,
    kind                      TEXT NOT NULL,
    encoding                  TEXT NOT NULL DEFAULT 'raw' CHECK (encoding IN ('raw', 'zstd')),
    data_bytes                BLOB,
    data_blob_sha256          TEXT,
    created_at_ms             INTEGER NOT NULL,
    PRIMARY KEY (actor_id, entry_id),
    UNIQUE (actor_id, entry_seq),
    CHECK (NOT (data_bytes IS NOT NULL AND data_blob_sha256 IS NOT NULL))
);
CREATE INDEX idx_state_entries_parent ON state_entries(actor_id, parent_id);

CREATE TABLE blob_refs (
    sha256                    TEXT NOT NULL,
    owner_table               TEXT NOT NULL CHECK (owner_table IN ('checkpoints', 'state_entries', 'effect_intents')),
    owner_key                 TEXT NOT NULL,
    created_at_ms             INTEGER NOT NULL,
    PRIMARY KEY (sha256, owner_table, owner_key)
);
CREATE INDEX idx_blob_refs_sha256 ON blob_refs(sha256);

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
    status              TEXT NOT NULL CHECK (status IN ('INTENT','SETTLED','FAILED','CANCELLED','UNKNOWN','INTERRUPTED_RETRYABLE')),
    retryable           INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
    reserved_json       TEXT NOT NULL DEFAULT '{}',
    result_json         TEXT,
    error_json          TEXT,
    usage_json          TEXT,
    reconciled_by       TEXT,
    created_at_ms       INTEGER NOT NULL,
    settled_at_ms       INTEGER,
    reconciled_at_ms    INTEGER,
    PRIMARY KEY (actor_id, idempotency_key)
);
CREATE INDEX idx_effects_unresolved ON effect_intents(actor_id, status) WHERE status IN ('INTENT', 'UNKNOWN');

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
    kind                TEXT NOT NULL,
    resource            TEXT NOT NULL,
    action              TEXT NOT NULL,
    prompt_json         TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('OPEN','APPROVED','DENIED','EXPIRED','CANCELLED')),
    decision_json       TEXT,
    resolved_by         TEXT,
    created_at_ms       INTEGER NOT NULL,
    resolved_at_ms      INTEGER
);
CREATE INDEX idx_traps_actor_open ON traps(actor_id, status) WHERE status = 'OPEN';
```

### 9.3 Atomic transaction contracts

All mutating ops run inside per-op `SAVEPOINT`s within the writer thread's Group
Commit and synchronously update/invalidate `ActiveActorHandle` post-`COMMIT`:

- **A (`claim_lease` / `accept_hello` / `handle_crash`)**: `claim_lease` moves
  dangling `INTENT` rows (`side_effect=1 -> UNKNOWN` keeping reserve;
  `side_effect=0 -> INTERRUPTED_RETRYABLE` releasing reserve), bumps
  `lease_epoch`, sets `STARTING`. `accept_hello` verifies token+TTL, sets
  `ACTIVE`, binds `lease_connection_id`, nulls `lease_token_hash`.
  `handle_crash` increments `consecutive_failures`, moving to `FAILED` (+
  cascade + parent notify) at limit or `PARKED` with exponential `wake_at_ms`.
- **B (`admit_message` / `resolve_trap`)**: `admit_message` enforces
  `(actor_id, idempotency_key)` uniqueness and rejects terminal actors.
  `resolve_trap` updates `traps`, appends `TRAP_RESOLVED`, and unconditionally
  calls `admit_message` for `priority = control, idempotency_key = "trap_resolved:<trap_id>"`.
- **C (`begin_effect` / `settle_effect` / `reconcile_effect`)**: enforces
  4-tuple lease, grants/constraints, `request_hash` idempotency, budget reserve
  / release, and `UNKNOWN` reconciliation (`EFFECT_RECONCILED`).
- **D (`commit` / `try_park`)**: enforces 4-tuple lease + `latest_cp_seq ==
  expected_checkpoint_seq`, validates & inserts `append_entries` (plus
  `blob_refs`), appends immutable `checkpoints` row (inheriting omitted fields),
  acks `seq IN acked_seqs`, clears `consecutive_failures` on first commit.
  `try_park` refuses to park if `pause_requested == 0` and any channel row is in
  `('persisted', 'delivered')` (returning them with `delivered_epoch = epoch`);
  otherwise sets `PARKED`, clears lease fields, and records `wake_at_ms`.
- **E (`journal.watch` handover)**: registers live broadcast receiver (plus
  `CHILD_SPAWNED` lineage hook when `include_children = true` before child
  `seq = 1`) **before** querying SQLite read pool; deduplicates live events by
  `event.seq <= last_sent_seq[actor_id]`; re-backfills on broadcast `Lagged`.
- **F (`signal_actor`)**: `CANCEL` bumps `cancel_gen` and propagates to
  `PropagateCancel` children (`ACTIVE` unchanged); `PAUSE`/`RESUME` toggle
  `pause_requested`; `KILL` sets `kill_requested = 1` and cascades via recursive
  CTE to all `CascadeKill` descendants.
- **G (`rewind_actor` / `fork_actor`)**: `rewind_actor` (on `CREATED`/`PARKED`)
  appends a new `checkpoints` row copying `target_cp_seq` (`CHECKPOINT_REWOUND`);
  `fork_actor` creates a child actor with `fork_source` and seeds
  `checkpoints(cp_seq = 1)` without copying `state_entries` ($O(1)$).

