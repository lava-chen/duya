#![cfg(windows)]

//! Native process-owned Windows transport for the Provider bridge.

use std::io;
mod exchange;
mod model_bridge_wire;
mod windows;
mod windows_bootstrap;
pub mod windows_model_provider_bridge;

const PREFIX: &str = r"\\.\pipe\duya-kernel-";

/// Constructs the local-only address from a launcher-provided random suffix.
/// A remote URI, filesystem path, or caller-selected pipe name isn't accepted.
pub fn windows_pipe_name(suffix: &str) -> io::Result<String> {
    if suffix.len() != 32 || !suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a 128-bit hexadecimal pipe suffix",
        ));
    }
    Ok(format!("{PREFIX}{}", suffix.to_ascii_lowercase()))
}
