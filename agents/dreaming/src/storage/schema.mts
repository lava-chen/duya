export const SCHEMA = `
CREATE TABLE IF NOT EXISTS versions (
  version_id INTEGER PRIMARY KEY,
  parent_version INTEGER REFERENCES versions(version_id),
  kind TEXT NOT NULL CHECK (kind IN ('initial', 'dream', 'user_rule', 'rollback'))
) STRICT;
CREATE TABLE IF NOT EXISTS project (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  project_id TEXT NOT NULL,
  head_version INTEGER NOT NULL REFERENCES versions(version_id),
  revocation_epoch INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS entries (
  version_id INTEGER NOT NULL REFERENCES versions(version_id),
  entry_id TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (version_id, entry_id)
) STRICT;
CREATE TABLE IF NOT EXISTS source_records (ref TEXT PRIMARY KEY, content_digest TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS source_revocations (
  ref TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS entry_revocations (
  entry_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS extracts (
  cache_key TEXT PRIMARY KEY,
  window_digest TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  body TEXT NOT NULL,
  UNIQUE (window_digest, extractor_version)
) STRICT;
CREATE TABLE IF NOT EXISTS extract_inputs (
  cache_key TEXT NOT NULL REFERENCES extracts(cache_key) ON DELETE CASCADE,
  ref TEXT NOT NULL REFERENCES source_records(ref),
  PRIMARY KEY (cache_key, ref)
) STRICT;
CREATE INDEX IF NOT EXISTS extract_inputs_by_source ON extract_inputs(ref);
CREATE TABLE IF NOT EXISTS candidates (
  candidate_id TEXT PRIMARY KEY,
  candidate_digest TEXT NOT NULL,
  base_version INTEGER NOT NULL REFERENCES versions(version_id),
  revocation_epoch INTEGER NOT NULL,
  changes TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS reflection_controllers (
  job_key TEXT PRIMARY KEY,
  owner_pid INTEGER NOT NULL,
  nonce TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS reflection_staged (
  job_key TEXT PRIMARY KEY,
  binding_digest TEXT NOT NULL,
  candidate_id TEXT NOT NULL REFERENCES candidates(candidate_id)
) STRICT;
CREATE TABLE IF NOT EXISTS dream_runs (
  run_key TEXT PRIMARY KEY,
  kernel_socket TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  actor_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('PREPARING','SPAWNED','DISPATCHED','COMPLETED','FAILED','NEEDS_INVESTIGATION')),
  candidate_id TEXT REFERENCES candidates(candidate_id),
  failure TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS auto_dream_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER CHECK (enabled IN (0, 1)),
  first_check_ms INTEGER NOT NULL,
  checked_ms INTEGER NOT NULL,
  reason TEXT NOT NULL,
  next_check_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS auto_dream_runs (
  run_key TEXT PRIMARY KEY REFERENCES dream_runs(run_key),
  base_version INTEGER NOT NULL REFERENCES versions(version_id),
  revocation_epoch INTEGER NOT NULL,
  policy_digest TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  lease_until_ms INTEGER NOT NULL,
  candidate_ttl_ms INTEGER NOT NULL,
  finished_ms INTEGER,
  outcome TEXT CHECK (outcome IN ('candidate', 'empty', 'rejected', 'failed', 'cancelled')),
  cutoffs TEXT NOT NULL,
  window_digests TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS auto_dream_runs_finished ON auto_dream_runs(finished_ms);
CREATE TABLE IF NOT EXISTS diff_cache (
  cache_key TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES candidates(candidate_id)
) STRICT;
CREATE TABLE IF NOT EXISTS publish_commits (
  candidate_id TEXT PRIMARY KEY REFERENCES candidates(candidate_id),
  version_id INTEGER NOT NULL REFERENCES versions(version_id),
  published INTEGER NOT NULL CHECK (published IN (0, 1))
) STRICT;
CREATE TABLE IF NOT EXISTS version_deltas (
  version_id INTEGER PRIMARY KEY REFERENCES versions(version_id)
) STRICT;
CREATE TABLE IF NOT EXISTS version_removed (
  version_id INTEGER NOT NULL REFERENCES versions(version_id),
  entry_id TEXT NOT NULL,
  PRIMARY KEY(version_id,entry_id)
) STRICT;
`;
