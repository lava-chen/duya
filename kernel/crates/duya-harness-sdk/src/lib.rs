//! Async Rust Harness SDK for connecting to `duya-kerneld` over Unix domain sockets.
//!
//! This crate depends only on [`duya_protocol`] and standard async primitives — it has
//! zero dependency on kernel runtime internals (`kernel-core`, `kernel-host`, drivers, or SQLite).

mod client;
mod safety;

pub use client::{HarnessConnection, HarnessSdkError};
pub use duya_protocol;
pub use safety::{TurnTracker, deterministic_idempotency_key};
