//! A lease for the privileged daemon state directory.
//!
//! The launcher is responsible for choosing a trusted state directory. This
//! lease is not a substitute for securing that directory or authenticating IPC.

use std::{
    fs::{self, File, OpenOptions},
    io,
    path::Path,
};

pub(crate) fn acquire(root: &Path) -> io::Result<File> {
    fs::create_dir_all(root)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    lock(&mut options, &root.join(".kernel.lock"))
}

#[cfg(unix)]
fn lock(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};

    let file = options
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon lock is not an ordinary file",
        ));
    }
    // SAFETY: the descriptor is owned by this File while flock reads it.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(file)
}

#[cfg(windows)]
fn lock(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    // WinBase.h: FILE_FLAG_OPEN_REPARSE_POINT; WinNT.h: FILE_ATTRIBUTE_REPARSE_POINT.
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const REPARSE_POINT: u32 = 0x400;

    // Opening an ordinary file with no sharing is atomic across processes and
    // logon sessions. The OS releases it on process exit; never unlink it.
    let file = options
        .share_mode(0)
        .custom_flags(OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.file_attributes() & REPARSE_POINT != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon lock is not an ordinary file",
        ));
    }
    Ok(file)
}

#[cfg(not(any(unix, windows)))]
fn lock(_: &mut OpenOptions, _: &Path) -> io::Result<File> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "no daemon lock on this OS",
    ))
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;

    #[test]
    fn duplicate_start_is_rejected_and_releasing_lease_permits_restart() {
        let root = std::env::temp_dir().join(format!(
            "duya-kernel-lock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let first = acquire(&root).unwrap();
        assert!(acquire(&root).is_err());
        drop(first);
        let next = acquire(&root).unwrap();
        drop(next);
        fs::remove_dir_all(root).unwrap();
    }
}
