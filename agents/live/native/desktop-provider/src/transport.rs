//! Thin transport wrapper matching what `duya-kerneld` currently supports.
//!
//! `duya-kerneld` persistent provider proxy (`kernel/crates/kernel-drivers/src/provider.rs`)
//! currently connects exclusively via `tokio::net::UnixStream` (`ProviderEndpoint::UnixSocket`).
//! Non-Unix targets compile cleanly and return an explicit capability error documenting
//! the Kernel transport gap without silently modifying `kernel/`.

#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};

#[cfg(unix)]
pub struct ProviderTransport {
    listener: UnixListener,
    socket_path: PathBuf,
}

#[cfg(unix)]
impl ProviderTransport {
    pub fn bind(socket_path: impl AsRef<Path>) -> anyhow::Result<Self> {
        let path = socket_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        let listener = UnixListener::bind(&path)?;
        Ok(Self {
            listener,
            socket_path: path,
        })
    }

    pub async fn accept(&self) -> anyhow::Result<UnixStream> {
        let (stream, _) = self.listener.accept().await?;
        Ok(stream)
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }
}

#[cfg(unix)]
impl Drop for ProviderTransport {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

#[cfg(not(unix))]
pub struct ProviderTransport;

#[cfg(not(unix))]
impl ProviderTransport {
    pub fn bind(_socket_path: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        anyhow::bail!(
            "UNSUPPORTED_TRANSPORT: persistent desktop providers require a Unix socket; \
             no authorized Kernel and perception transport is available on this platform"
        )
    }
}
