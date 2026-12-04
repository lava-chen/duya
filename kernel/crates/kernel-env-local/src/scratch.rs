//! Per-actor ephemeral scratch and cache directory management (RFC 0001 §5.1).

use std::path::{Path, PathBuf};

use duya_protocol::{KernelError, KernelErrorCode};

#[derive(Debug, Clone)]
pub struct ActorScratch {
    pub root: PathBuf,
    pub tmp: PathBuf,
    pub cache: PathBuf,
}

#[derive(Debug, Clone)]
pub struct ScratchManager {
    base_dir: PathBuf,
}

impl ScratchManager {
    pub fn new(base_dir: PathBuf) -> Self {
        Self { base_dir }
    }

    pub fn from_host_env() -> Self {
        let base = std::env::var("XDG_RUNTIME_DIR")
            .ok()
            .filter(|s| s.starts_with('/'))
            .map(|d| PathBuf::from(d).join("duya").join("env"))
            .or_else(|| {
                std::env::var("HOME")
                    .ok()
                    .filter(|s| s.starts_with('/'))
                    .map(|h| PathBuf::from(h).join(".cache").join("duya").join("env"))
            })
            .unwrap_or_else(|| std::env::temp_dir().join("duya-env"));
        Self::new(base)
    }

    pub fn ensure(&self, actor_id: &str) -> Result<ActorScratch, KernelError> {
        let safe_id: String = actor_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let safe_id = if safe_id.is_empty() {
            "actor".to_string()
        } else {
            safe_id
        };

        let root = self.base_dir.join(safe_id);
        let tmp = root.join("tmp");
        let cache = root.join("cache");
        for dir in [&root, &tmp, &cache] {
            std::fs::create_dir_all(dir).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::DriverError,
                    format!("failed to create actor scratch dir {}: {e}", dir.display()),
                )
            })?;
            set_private_mode(dir);
        }
        Ok(ActorScratch { root, tmp, cache })
    }

    pub fn cleanup(&self, actor_id: &str) -> std::io::Result<()> {
        let safe_id: String = actor_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        if safe_id.is_empty() {
            return Ok(());
        }
        match std::fs::remove_dir_all(self.base_dir.join(safe_id)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}

#[cfg(unix)]
fn set_private_mode(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_private_mode(_path: &Path) {}
