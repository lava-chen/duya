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
// windows_model_bridge.rs remains an unlinked activation prototype. The
// current ProviderRegistry deliberately exposes no trusted-model mount on
// Windows. Packaging verifies the native bridge binary, but cannot activate
// the old host adapter until the authenticated ingress and registry gates
// are implemented (docs/windows-provider-activation.md).

pub use host::{KernelHost, KernelHostConfig};
#[cfg(unix)]
pub use server::{run_uds_server, run_uds_server_with_ready};
pub use server::{run_ws_server, run_ws_server_authenticated};
