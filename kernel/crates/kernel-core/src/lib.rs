//! Pure domain logic, RFC 8785 JCS request hashing, capability matching,
//! virtual mount resolution, crash backoff, and storage traits.
//!
//! This crate performs zero I/O and depends on no async runtime or database.

pub mod alarm;
pub mod backoff;
pub mod capability;
pub mod jcs;
pub mod mounts;
pub mod storage;

pub use alarm::{PARK_WAKE_ALARM_KEY, compute_initial_fire_ms, compute_next_fire_ms, next_cron_fire_ms};
pub use backoff::compute_crash_backoff_ms;
pub use capability::{
    CapabilityDecision, DEFAULT_MAX_SPAWN_DEPTH, attenuate_spawn_depth, evaluate_capability,
    validate_child_budget, validate_child_grants, validate_child_mounts,
    validate_slot_grants_ceiling,
};
pub use jcs::{canonicalize_json, compute_request_hash, sha256_hex};
pub use mounts::{normalize_virtual_path, resolve_mount};
pub use storage::*;
