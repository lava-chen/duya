//! Open host-owned configuration from an already trusted state directory.
//! Validate the opened handle, never a path checked separately from the open.

use std::{fs::File, io, path::Path};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{WindowsInstallFile, WindowsInstallRoot, WindowsOwnedStateLease, WindowsStateLease, WindowsStateRoot};
#[cfg(windows)]
pub use windows::lpac::{PrivateConsoleProof, WindowsLpacChild, WindowsLpacStage};
#[cfg(windows)]
pub use windows::harness_store::{WindowsApprovedHarness, WindowsHarnessListEntry, WindowsHarnessPreview, WindowsHarnessStore};

/// Open an ordinary configuration file that only the host principal (and
/// its OS administrators) can modify. The caller must supply a trusted parent
/// directory. A missing file is returned as ErrorKind::NotFound.
pub fn open_host_config(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::{
            fs::OpenOptions,
            os::unix::fs::{MetadataExt, OpenOptionsExt},
        };
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
            .open(path)?;
        let stat = file.metadata()?;
        // SAFETY: geteuid has no preconditions or out pointers.
        let owner = unsafe { libc::geteuid() };
        if !stat.is_file() || stat.uid() != owner || stat.mode() & 0o022 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "expected a regular file owned by the Kernel user and not group/world writable",
            ));
        }
        Ok(file)
    }
    #[cfg(windows)]
    {
        windows::open(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "trusted host configuration is not supported on this platform",
        ))
    }
}

/// Create a new confidential settings file. The destination must not exist,
/// and its parent must be the application's trusted state directory.
pub fn create_private_host_file(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    #[cfg(windows)]
    {
        windows::create_private(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Publish a previously synced private file from the same trusted directory.
/// Callers must close the source handle before publishing.
pub fn replace_private_host_file(source: &Path, destination: &Path) -> io::Result<()> {
    if source == destination || source.parent() != destination.parent() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        std::fs::rename(source, destination)
    }
    #[cfg(windows)]
    {
        windows::replace_private(source, destination)
    }
    #[cfg(not(any(unix, windows)))]
    Err(io::ErrorKind::Unsupported.into())
}

/// Verify both confidentiality and integrity of a Windows settings file on the
/// opened handle. The state-directory parent must already be trusted.
#[cfg(windows)]
pub fn open_private_host_file(path: &Path) -> io::Result<File> {
    windows::open_private(path)
}

/// Open a bounded caller-validated asset without following a final symlink,
/// junction, or other reparse point. This is not a configuration trust check.
#[cfg(windows)]
pub fn open_regular_windows_asset(path: &Path) -> io::Result<File> {
    windows::open_regular(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        fs::{self, Permissions},
        os::unix::fs::{PermissionsExt, symlink},
    };

    #[test]
    fn ordinary_owner_file_can_open_and_missing_file_is_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config");
        assert_eq!(
            open_host_config(&path).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        fs::write(&path, "fixture").unwrap();
        fs::set_permissions(&path, Permissions::from_mode(0o644)).unwrap();
        assert!(open_host_config(&path).is_ok());
    }

    #[test]
    fn rejects_symlink_directory_and_excess_write_permission() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        let alias = dir.path().join("alias");
        fs::write(&config, "fixture").unwrap();
        fs::set_permissions(&config, Permissions::from_mode(0o644)).unwrap();
        symlink(&config, &alias).unwrap();
        assert!(open_host_config(&alias).is_err());
        assert!(open_host_config(dir.path()).is_err());
        for mode in [0o664, 0o646] {
            fs::set_permissions(&config, Permissions::from_mode(mode)).unwrap();
            assert_eq!(
                open_host_config(&config).unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
        }
    }
}
