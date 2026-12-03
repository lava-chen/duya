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
