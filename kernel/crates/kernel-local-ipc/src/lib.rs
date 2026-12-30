//! Platform-local transport primitives. Nothing here starts a Kernel or grants an actor access.

use std::io;

// Test-only until the private streaming adapter is wired and verified.
#[cfg(test)]
mod correlated_stream;

#[cfg(any(windows, test))]
mod daemon_probe_wire;

#[cfg(any(windows, test))]
mod exchange;

#[cfg(any(windows, test))]
mod model_bridge_wire;

#[cfg(windows)]
pub mod windows;
#[cfg(windows)]
pub mod windows_bootstrap;
#[cfg(windows)]
pub mod windows_daemon_probe;
#[cfg(windows)]
pub mod windows_model_provider_bridge;
#[cfg(windows)]
pub mod windows_publisher;

#[cfg(any(windows, test))]
pub mod windows_provider_package;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_a_random_suffix_in_the_local_namespace() {
        let suffix = "F123456789ABCDEF0123456789ABCDEF";
        assert_eq!(
            windows_pipe_name(suffix).unwrap(),
            r"\\.\pipe\duya-kernel-f123456789abcdef0123456789abcdef"
        );
        for invalid in [
            "",
            "0000000000000000000000000000000",
            "0000000000000000000000000000000z",
            "00000000000000000000000000000000\0",
            r"\\machine\pipe\duya",
            r"\\.\pipe\duya",
            "127.0.0.1:123",
        ] {
            assert_eq!(
                windows_pipe_name(invalid).unwrap_err().kind(),
                io::ErrorKind::InvalidInput,
                "{invalid:?}"
            );
        }
    }
}
