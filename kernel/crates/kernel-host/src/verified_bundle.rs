use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

const MAX_BYTES: u64 = 64 * 1024;

pub(crate) fn load(path: &Path, approved_hash: [u8; 32]) -> io::Result<Vec<u8>> {
    // Only exercised with the fixture's owned temporary parent directory.
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid file"));
    }
    let mut image = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut image)?;
    let observed: [u8; 32] = Sha256::digest(&image).into();
    if image.len() as u64 > MAX_BYTES || observed != approved_hash {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid bytes"));
    }
    Ok(image)
}

use std::fs::File;
use std::io::{Seek, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

#[derive(Clone)]
pub(crate) struct ApprovedBundle {
    pub(crate) path: PathBuf,
    pub(crate) digest: [u8; 32],
    pub(crate) interpreter: RuntimeAnchor,
    pub(crate) actor_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct RuntimeAnchor {
    pub(crate) path: PathBuf,
    dev: u64,
    inode: u64,
    ctime: i64,
    ctime_nsec: i64,
    len: u64,
    sha256: [u8; 32],
}

pub(crate) fn trusted_interpreter(path: &Path) -> io::Result<RuntimeAnchor> {
    capture_interpreter(path, &mut io::sink())
}

fn capture_interpreter(path: &Path, mut copy: impl Write) -> io::Result<RuntimeAnchor> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "interpreter must be absolute",
        ));
    }
    let canonical = path.canonicalize()?;
    for (index, component) in canonical.ancestors().enumerate() {
        let meta = component.symlink_metadata()?;
        if meta.uid() != 0
            || meta.mode() & 0o022 != 0
            || (index == 0 && (!meta.is_file() || meta.mode() & 0o111 == 0))
            || (index > 0 && !meta.is_dir())
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "untrusted interpreter path",
            ));
        }
    }
    const MAX_RUNTIME_BYTES: u64 = 256 * 1024 * 1024;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&canonical)?;
    let meta = file.metadata()?;
    if meta.uid() != 0
        || meta.mode() & 0o022 != 0
        || !meta.is_file()
        || meta.mode() & 0o111 == 0
        || meta.len() > MAX_RUNTIME_BYTES
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "untrusted interpreter",
        ));
    }
    let mut hash = Sha256::new();
    let mut reader = Read::by_ref(&mut file).take(MAX_RUNTIME_BYTES + 1);
    let mut bytes = 0;
    let mut buffer = [0; 16 * 1024];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        let chunk = &buffer[..count];
        hash.update(chunk);
        copy.write_all(chunk)?;
        bytes += count as u64;
    }
    let observed = file.metadata()?;
    if bytes != meta.len()
        || observed.ctime() != meta.ctime()
        || observed.ctime_nsec() != meta.ctime_nsec()
        || observed.len() != meta.len()
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "interpreter changed while reading",
        ));
    }
    Ok(RuntimeAnchor {
        path: canonical,
        dev: meta.dev(),
        inode: meta.ino(),
        ctime: meta.ctime(),
        ctime_nsec: meta.ctime_nsec(),
        len: meta.len(),
        sha256: hash.finalize().into(),
    })
}

impl ApprovedBundle {
    pub(crate) fn sealed_snapshot(&self) -> io::Result<File> {
        let bytes = load(&self.path, self.digest)?;
        let mut file = new_snapshot()?;
        file.write_all(&bytes)?;
        finish_snapshot(file)
    }

    pub(crate) fn sealed_runtime(&self) -> io::Result<File> {
        let mut file = new_snapshot()?;
        if capture_interpreter(&self.interpreter.path, &mut file)? != self.interpreter {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "interpreter changed",
            ));
        }
        finish_snapshot(file)
    }
}

fn new_snapshot() -> io::Result<File> {
    // SAFETY: fixed NUL-terminated name, flags are Linux memfd_create flags.
    let fd = unsafe {
        libc::memfd_create(
            c"duya-approved-harness".as_ptr(),
            libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful memfd_create returned one newly owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn finish_snapshot(mut file: File) -> io::Result<File> {
    file.rewind()?;
    let seals = libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
    // SAFETY: integer command and argument for a live descriptor owned above.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, seals) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_snapshot_rejects_link_and_oversize() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bundle");
        let link = dir.path().join("link");
        std::fs::write(&file, b"approved").unwrap();
        std::os::unix::fs::symlink(&file, &link).unwrap();
        let digest = Sha256::digest(b"approved").into();
        assert_eq!(
            load(&link, digest).unwrap_err().raw_os_error(),
            Some(libc::ELOOP)
        );
        File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert_eq!(
            load(&file, digest).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert!(trusted_interpreter(&file).is_err());
    }

    #[test]
    #[ignore = "requires explicitly selected root-owned local Node interpreter"]
    fn exact_verified_bytes_stay_sealed_after_path_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bundle");
        std::fs::write(&file, b"approved").unwrap();
        let interpreter =
            trusted_interpreter(&PathBuf::from(std::env::var_os("DUYA_TEST_NODE").unwrap()))
                .unwrap();
        let approval = ApprovedBundle {
            actor_id: "fixture".into(),
            path: file.clone(),
            digest: Sha256::digest(b"approved").into(),
            interpreter,
        };
        let mut snapshot = approval.sealed_snapshot().unwrap();
        std::fs::write(&file, b"changed").unwrap();
        assert_eq!(
            snapshot.write(b"x").unwrap_err().raw_os_error(),
            Some(libc::EPERM)
        );
        snapshot.rewind().unwrap();
        let mut contents = Vec::new();
        snapshot.read_to_end(&mut contents).unwrap();
        assert_eq!(contents, b"approved");
        assert_eq!(
            approval.sealed_snapshot().unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
