//! Canonical wire protocol and domain records for `duya-kernel`.
//!
//! This crate contains zero runtime logic and zero I/O. All TypeScript and
//! Python SDK protocol types are generated from the types defined here.

pub mod actor;
pub mod channel;
pub mod effect;
pub mod environment;
pub mod ids;
pub mod journal;
pub mod resource;
pub mod syscalls;
pub mod wire;

pub use actor::*;
pub use channel::*;
pub use effect::*;
pub use environment::*;
pub use ids::*;
pub use journal::*;
pub use resource::*;
pub use syscalls::*;
pub use wire::*;

/// Current wire protocol version negotiated during `hello()`.
pub const PROTOCOL_VERSION: &str = "1";

/// Protocol major versions accepted by this kernel.
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["1"];

/// Protocol-level feature flags advertised for capability negotiation during `hello()`.
pub const KERNEL_PROTOCOL_FEATURES: &[&str] = &[
    "capability-negotiation-v1",
    "sandbox-status-v1",
    "warm-pool-v1",
    "actor-rewind-v1",
    "harness-sandbox-v1",
];

/// Returns whether a client or harness protocol version is compatible with the
/// kernel's supported major versions (`"1"` or `"1.<digits>"`).
pub fn is_supported_protocol_version(version: &str) -> bool {
    if SUPPORTED_PROTOCOL_VERSIONS.contains(&version) {
        return true;
    }
    SUPPORTED_PROTOCOL_VERSIONS.iter().any(|major| {
        version
            .strip_prefix(major)
            .and_then(|rest| rest.strip_prefix('.'))
            .is_some_and(|minor| !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// Hard per-frame byte cap for UTF-8 NDJSON transport (4 MiB).
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Default lease TTL in milliseconds (15 seconds).
pub const DEFAULT_LEASE_TTL_MS: i64 = 15_000;

/// Default heartbeat cadence in milliseconds (5 seconds).
pub const DEFAULT_HEARTBEAT_INTERVAL_MS: i64 = 5_000;

/// Default consecutive failure limit before transitioning to `FAILED`.
pub const DEFAULT_MAX_CONSECUTIVE_FAILURES: u32 = 5;

/// Default inline compression threshold in bytes (4 KiB).
pub const DEFAULT_COMPRESSION_THRESHOLD_BYTES: usize = 4 * 1024;

#[cfg(test)]
mod tests {
    use super::is_supported_protocol_version;

    #[test]
    fn protocol_version_matching_rules() {
        assert!(is_supported_protocol_version("1"));
        assert!(is_supported_protocol_version("1.0"));
        assert!(is_supported_protocol_version("1.1"));
        assert!(is_supported_protocol_version("1.42"));

        assert!(!is_supported_protocol_version(""));
        assert!(!is_supported_protocol_version("0"));
        assert!(!is_supported_protocol_version("01"));
        assert!(!is_supported_protocol_version("1."));
        assert!(!is_supported_protocol_version("1.a"));
        assert!(!is_supported_protocol_version("1.0.0"));
        assert!(!is_supported_protocol_version("1.-1"));
        assert!(!is_supported_protocol_version("1 "));
        assert!(!is_supported_protocol_version(" 1"));
        assert!(!is_supported_protocol_version("2"));
        assert!(!is_supported_protocol_version("2.0"));
    }
}
