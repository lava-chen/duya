//! Tokio runtime host: scheduler, process supervisor, active actor registry,
//! multiplexed UDS NDJSON server, and gap-free lineage watch broadcaster.

pub mod host;
pub mod server;
pub mod state;

pub use host::{KernelHost, KernelHostConfig};
pub use server::{run_uds_server, run_ws_server};
