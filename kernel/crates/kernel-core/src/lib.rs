//! Pure domain logic, RFC 8785 JCS request hashing, capability matching,
//! virtual mount resolution, crash backoff, and storage traits.
//!
//! This crate performs zero I/O and depends on no async runtime or database.

pub mod backoff;
pub mod capability;
pub mod jcs;
pub mod mounts;
pub mod storage;

pub use backoff::compute_crash_backoff_ms;
pub use capability::{
    CapabilityDecision, evaluate_capability, validate_child_budget, validate_child_grants,
    validate_child_mounts,
};
pub use jcs::{canonicalize_json, compute_request_hash, sha256_hex};
pub use mounts::{normalize_virtual_path, resolve_mount};
pub use storage::*;
