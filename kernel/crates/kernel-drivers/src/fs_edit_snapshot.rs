//! Opt-in bounded read of exactly the version returned by text paging.
use std::io::Read;

use cap_std::fs::{Dir, Metadata, OpenOptions};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::{
    DriverOutcome, LocalFsDriver, MAX_READ_BYTES, map_io_err, ser_err, sha256_hex, text_page,
};
use duya_protocol::{KernelError, KernelErrorCode, MountSpec, UsageTotals};

fn invalid(msg: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, msg)
}
fn changed() -> KernelError {
    KernelError::new(
        KernelErrorCode::VersionConflict,
        "file changed since Read; read it again before editing",
    )
}

pub(super) fn validate_path(
    dir: &Dir,
    mount: &MountSpec,
    rel: &str,
    expected: &str,
) -> Result<Metadata, KernelError> {
    if rel.is_empty() || !expected.starts_with("text-v1:") || expected.len() != 72 {
        return Err(invalid("Edit requires the file version returned by Read"));
    }
    let meta = dir.symlink_metadata(rel).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            changed()
        } else {
            map_io_err("fs.edit metadata", e)
        }
    })?;
    if !meta.is_file() {
        return Err(invalid(
            "Edit requires a regular file, not a directory or symbolic link",
        ));
    }
    if text_page::version(mount, rel, &meta)? != expected {
        return Err(changed());
    }
    Ok(meta)
}

pub(super) fn read(
    mount: &MountSpec,
    rel: &str,
    expected: &str,
    cancel: &CancellationToken,
) -> Result<DriverOutcome, KernelError> {
    if cancel.is_cancelled() {
        return Err(text_page::cancelled());
    }
    let dir = LocalFsDriver::open_root(mount)?;
    let before = validate_path(&dir, mount, rel, expected)?;
    let size = before.len();
    if size > MAX_READ_BYTES {
        return Err(invalid("Edit supports UTF-8 files up to 1 MiB"));
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = dir
        .open_with(rel, &options)
        .map_err(|e| map_io_err("fs.edit open", e))?;
    let actual = |f: &cap_std::fs::File| -> Result<(), KernelError> {
        let meta = f
            .metadata()
            .map_err(|e| map_io_err("fs.edit metadata", e))?;
        if !meta.is_file() || text_page::version(mount, rel, &meta)? != expected {
            return Err(changed());
        }
        Ok(())
    };
    actual(&file)?;

    let mut data = Vec::with_capacity(size as usize);
    let mut chunk = [0_u8; 8192];
    let mut remaining = size + 1;
    while remaining > 0 {
        if cancel.is_cancelled() {
            return Err(text_page::cancelled());
        }
        let cap = (remaining as usize).min(chunk.len());
        let read = file
            .read(&mut chunk[..cap])
            .map_err(|e| map_io_err("fs.edit read", e))?;
        if read == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..read]);
        remaining -= read as u64;
    }
    if data.len() as u64 != size {
        return Err(changed());
    }
    actual(&file)?;
    validate_path(&dir, mount, rel, expected)?;
    if data.contains(&0) {
        return Err(invalid("Cannot edit binary content as text"));
    }
    let text =
        String::from_utf8(data).map_err(|_| invalid("Cannot edit non-UTF-8 content as text"))?;
    if serde_json::to_vec(&text).map_err(ser_err)?.len() > 2 * 1024 * 1024 {
        return Err(invalid("File content exceeds the Edit transport budget"));
    }
    if cancel.is_cancelled() {
        return Err(text_page::cancelled());
    }
    Ok(DriverOutcome {
        output: json!({"data":text,"edit_version":expected,"etag":format!("sha256:{}", sha256_hex(text.as_bytes())),
            "encoding":"utf8","bytes_read":size,"total_size":size,"eof":true}),
        read_bytes: size,
        usage: UsageTotals::default(),
    })
}
