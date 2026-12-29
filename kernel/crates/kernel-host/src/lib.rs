//! Tokio runtime host: scheduler, process supervisor, active actor registry,
//! multiplexed UDS NDJSON server, and gap-free lineage watch broadcaster.

#[cfg(target_os = "linux")]
mod verified_bundle;
mod harness_sandbox;
pub mod host;
mod inference_reverse;
mod local_settings;
mod remote_environment;
mod workspace_files;
mod workspace_review;
pub mod server;
pub mod state;
#[cfg(windows)]
pub mod windows_model_bridge;

pub use host::{KernelHost, KernelHostConfig};
#[cfg(unix)]
pub use server::{run_uds_server, run_uds_server_with_ready};
pub use server::{run_ws_server, run_ws_server_authenticated};
