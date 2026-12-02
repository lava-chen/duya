//! Virtual path normalization and Mount Table resolution.

use kernel_protocol::{KernelError, KernelErrorCode, MountMode, MountSpec};

/// Normalizes a virtual path to a canonical absolute POSIX path (e.g. `"/workspace/src"`).
/// Rejects relative paths, null bytes, backslashes, or any `..` traversal component.
pub fn normalize_virtual_path(raw: &str) -> Result<String, KernelError> {
    if raw.is_empty() || !raw.starts_with('/') {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("virtual path must be absolute: {raw:?}"),
        ));
    }
    if raw.contains('\0') || raw.contains('\\') {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "virtual path contains invalid characters",
        ));
    }

    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "parent directory traversal '..' is forbidden in virtual paths",
            ));
        }
        parts.push(seg);
    }

    if parts.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", parts.join("/")))
    }
}

/// Resolves a normalized virtual path against an actor's Mount Table using longest-prefix match.
/// Returns the matching `MountSpec` and the relative subpath inside that mount.
pub fn resolve_mount<'a>(
    mounts: &'a [MountSpec],
    raw_virtual_path: &str,
    require_write: bool,
) -> Result<(&'a MountSpec, String), KernelError> {
    let norm = normalize_virtual_path(raw_virtual_path)?;

    let mut best: Option<(&'a MountSpec, usize, String)> = None;
    for mount in mounts {
        let mount_norm = normalize_virtual_path(&mount.virtual_path)?;
        let rel = if mount_norm == "/" {
            norm.trim_start_matches('/').to_string()
        } else if norm == mount_norm {
            String::new()
        } else if let Some(rest) = norm.strip_prefix(&mount_norm) {
            if let Some(stripped) = rest.strip_prefix('/') {
                stripped.to_string()
            } else {
                continue;
            }
        } else {
            continue;
        };

        let specificity = mount_norm.len();
        if best
            .as_ref()
            .is_none_or(|(_, best_len, _)| specificity > *best_len)
        {
            best = Some((mount, specificity, rel));
        }
    }

    let (mount, _, rel) = best.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::CapabilityDenied,
            format!("virtual path is not inside any mount: {norm}"),
        )
    })?;

    if require_write && mount.mode != MountMode::ReadWrite {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            format!("mount {} is read-only", mount.virtual_path),
        ));
    }

    Ok((mount, rel))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mounts() -> Vec<MountSpec> {
        vec![
            MountSpec {
                virtual_path: "/workspace".into(),
                host_path: "/tmp/repo".into(),
                mode: MountMode::ReadWrite,
            },
            MountSpec {
                virtual_path: "/workspace/secrets".into(),
                host_path: "/tmp/repo/secrets".into(),
                mode: MountMode::ReadOnly,
            },
        ]
    }

    #[test]
    fn longest_mount_prefix_wins_and_enforces_mode() {
        let mounts = sample_mounts();
        let (m, rel) = resolve_mount(&mounts, "/workspace/src/lib.rs", true).unwrap();
        assert_eq!(m.virtual_path, "/workspace");
        assert_eq!(rel, "src/lib.rs");

        // More specific read-only sub-mount denies writes
        let err = resolve_mount(&mounts, "/workspace/secrets/key.pem", true).unwrap_err();
        assert_eq!(err.code, KernelErrorCode::CapabilityDenied);
    }

    #[test]
    fn rejects_traversal_and_prefix_confusion() {
        let mounts = sample_mounts();
        assert_eq!(
            resolve_mount(&mounts, "/workspace/../etc/passwd", false)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );
        // "/workspace2" must not match "/workspace"
        assert_eq!(
            resolve_mount(&mounts, "/workspace2/foo", false)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );
    }
}
