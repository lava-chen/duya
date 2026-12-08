//! Opt-in text pagination for the existing /fs.read capability.
//! The same file/path version also binds an opt-in edit snapshot.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use cap_std::fs::{File, Metadata, OpenOptions};
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom};
use tokio_util::sync::CancellationToken;

use super::{
    DriverOutcome, KernelError, KernelErrorCode, LocalFsDriver, MountSpec, UsageTotals, map_io_err,
    ser_err, sha256_hex,
};

const DEFAULT_BYTES: u64 = 12 * 1024;
const MAX_BYTES: u64 = 24 * 1024;
const DEFAULT_LINES: u64 = 400;
const MAX_LINES: u64 = 2_000;
const SEEK_LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Args {
    start_line: Option<u64>,
    end_line: Option<u64>,
    offset: Option<u64>,
    max_bytes: Option<u64>,
    max_lines: Option<u64>,
    cursor: Option<String>,
    version: Option<String>,
}

#[derive(Serialize, Deserialize)]
// Untrusted and not an authorization token. The request always goes through
// ordinary grant/mount/deny checks. A fabricated in-file cursor cannot give
// access to new bytes, but may supply a false line label for its own request.
struct Cursor {
    version: String,
    offset: u64,
    // None means byte mode; in line mode this is the line containing offset.
    line: Option<u64>,
}

#[derive(Serialize)]
struct Page {
    kind: &'static str,
    data: String,
    mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_line: Option<u64>,
    offset: u64,
    bytes_read: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    eof: bool,
    version: String,
    total_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_lines: Option<u64>,
    partial_line: bool,
    scanned_bytes: u64,
    encoding: &'static str,
}

fn invalid(msg: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, msg)
}

pub(super) fn cancelled() -> KernelError {
    KernelError::new(KernelErrorCode::Cancelled, "text page read cancelled")
}

fn check_cancel(cancel: &CancellationToken) -> Result<(), KernelError> {
    if cancel.is_cancelled() {
        Err(cancelled())
    } else {
        Ok(())
    }
}

fn changed() -> KernelError {
    KernelError::new(
        KernelErrorCode::VersionConflict,
        "file changed since the requested text page; restart reading without the cursor or version",
    )
}

pub(super) fn version(mount: &MountSpec, rel: &str, meta: &Metadata) -> Result<String, KernelError> {
    #[cfg(unix)]
    let identity = {
        use cap_std::fs::MetadataExt as _;
        format!(
            "{}:{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec(),
            meta.mtime(),
            meta.mtime_nsec()
        )
    };
    #[cfg(not(unix))]
    let identity = format!(
        "{:?}:{:?}",
        meta.modified()
            .map_err(|e| map_io_err("fs.read modified", e))?,
        meta.created().ok()
    );
    let material = serde_json::to_vec(&(
        "text-page-v1",
        &mount.host_path,
        &mount.virtual_path,
        rel,
        &identity,
        meta.len(),
    ))
    .map_err(ser_err)?;
    Ok(format!("text-v1:{}", sha256_hex(&material)))
}

fn seek(file: &mut File, offset: u64) -> Result<(), KernelError> {
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| map_io_err("fs.read seek", e))?;
    Ok(())
}

// Only inspect fixed-size chunks; never buffer the skipped prefix.
fn locate_line(
    file: &mut File,
    wanted: u64,
    size: u64,
    scanned: &mut u64,
    cancel: &CancellationToken,
) -> Result<u64, KernelError> {
    let mut line = 1;
    let mut buf = [0; 8192];
    while line < wanted && *scanned < size.min(SEEK_LIMIT) {
        check_cancel(cancel)?;
        let max = (size.min(SEEK_LIMIT) - *scanned).min(buf.len() as u64) as usize;
        let n = file
            .read(&mut buf[..max])
            .map_err(|e| map_io_err("fs.read locate line", e))?;
        let start = *scanned;
        *scanned += n as u64;
        if n == 0 {
            break;
        }
        for (i, b) in buf[..n].iter().enumerate() {
            if *b == b'\n' {
                line += 1;
                if line == wanted {
                    let offset = start + i as u64 + 1;
                    if offset < size {
                        return Ok(offset);
                    }
                    break;
                }
            }
        }
    }
    // A trailing newline does not create another readable line.
    if *scanned < size && *scanned >= SEEK_LIMIT && line < wanted {
        Err(invalid(
            "line is beyond the 8 MiB seek limit; page forward with next_cursor",
        ))
    } else {
        Err(invalid("start_line is beyond end of file"))
    }
}

fn check_scalar_start(file: &mut File, offset: u64, scanned: &mut u64) -> Result<(), KernelError> {
    let back = offset.min(3);
    seek(file, offset - back)?;
    let mut bytes = Vec::new();
    file.take(back + 4)
        .read_to_end(&mut bytes)
        .map_err(|e| map_io_err("fs.read UTF-8 boundary", e))?;
    *scanned += bytes.len() as u64;
    for (index, &byte) in bytes[..(back as usize).min(bytes.len())].iter().enumerate() {
        let width = match byte {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => continue,
        };
        let end = index + width;
        if end > back as usize
            && end <= bytes.len()
            && std::str::from_utf8(&bytes[index..end]).is_ok()
        {
            return Err(invalid(
                "byte offset splits a UTF-8 character; use a character boundary or next_cursor",
            ));
        }
    }
    Ok(())
}

pub(super) fn read(
    mount: &MountSpec,
    rel: &str,
    args: Args,
    cancel: &CancellationToken,
) -> Result<DriverOutcome, KernelError> {
    check_cancel(cancel)?;
    if rel.is_empty() {
        return Err(invalid("cannot fs.read a directory root"));
    }
    let line_options = args.start_line.is_some() || args.end_line.is_some();
    if line_options && args.offset.is_some()
        || args.cursor.is_some() && (line_options || args.offset.is_some())
    {
        return Err(invalid(
            "choose a line range, byte offset, or cursor, not a combination",
        ));
    }
    let requested_line = args.start_line.unwrap_or(1);
    if requested_line == 0 || args.end_line.is_some_and(|end| end < requested_line) {
        return Err(invalid(
            "text_page uses positive 1-based lines and inclusive end_line >= start_line",
        ));
    }
    if args.max_bytes.is_some_and(|n| n < 4) || args.max_lines == Some(0) {
        return Err(invalid(
            "text_page requires max_bytes >= 4 and max_lines >= 1",
        ));
    }
    let bytes_limit = args.max_bytes.unwrap_or(DEFAULT_BYTES).min(MAX_BYTES);
    let lines_limit = args.max_lines.unwrap_or(DEFAULT_LINES).min(MAX_LINES);
    let cursor = args
        .cursor
        .map(|value| {
            if value.len() > 512 {
                return Err(invalid("invalid text page cursor"));
            }
            let decoded = URL_SAFE_NO_PAD
                .decode(value)
                .map_err(|_| invalid("invalid text page cursor"))?;
            serde_json::from_slice::<Cursor>(&decoded)
                .map_err(|_| invalid("invalid text page cursor"))
        })
        .transpose()?;

    let dir = LocalFsDriver::open_root(mount)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK); // Do not stall on a workspace FIFO before checking type.
    }
    let mut file = dir
        .open_with(rel, &options)
        .map_err(|e| map_io_err("fs.read open", e))?;
    let meta = file
        .metadata()
        .map_err(|e| map_io_err("fs.read metadata", e))?;
    if !meta.is_file() {
        return Err(invalid("fs.read target is not a regular file"));
    }
    let size = meta.len();
    let file_version = version(mount, rel, &meta)?;
    if args
        .version
        .as_ref()
        .is_some_and(|expected| expected != &file_version)
        || cursor.as_ref().is_some_and(|c| c.version != file_version)
    {
        return Err(changed());
    }

    let mut scanned = 0;
    let (offset, line) = if let Some(cursor) = cursor {
        if cursor.line.is_some_and(|l| l == 0 || l - 1 > cursor.offset) {
            return Err(invalid("invalid text page cursor position"));
        }
        (cursor.offset, cursor.line)
    } else if let Some(offset) = args.offset {
        (offset, None)
    } else {
        let offset = if requested_line == 1 {
            0
        } else {
            locate_line(&mut file, requested_line, size, &mut scanned, cancel)?
        };
        (offset, Some(requested_line))
    };
    if offset > size {
        return Err(invalid("byte offset is beyond end of file"));
    }
    seek(&mut file, offset)?;
    let mut raw = Vec::new();
    file.by_ref()
        .take(bytes_limit.min(size - offset))
        .read_to_end(&mut raw)
        .map_err(|e| map_io_err("fs.read text page", e))?;
    scanned += raw.len() as u64;
    if raw.first().is_some_and(|b| (b & 0xc0) == 0x80) && offset != 0 {
        check_scalar_start(&mut file, offset, &mut scanned)?;
    }

    let line_cap = if let (Some(start), Some(end)) = (line, args.end_line) {
        lines_limit.min(end - start + 1)
    } else {
        lines_limit
    };
    let mut newline_count = 0;
    if let Some(index) = raw.iter().position(|&b| {
        if b == b'\n' {
            newline_count += 1;
        }
        newline_count == line_cap
    }) {
        raw.truncate(index + 1);
    }

    let mut binary = raw.contains(&0);
    if !binary {
        if let Err(err) = std::str::from_utf8(&raw) {
            if err.error_len().is_none() && offset + (raw.len() as u64) < size {
                raw.truncate(err.valid_up_to());
            } else {
                binary = true;
            }
        }
    }
    // Escaping JSON can otherwise expand an ASCII control-heavy page by 6x.
    // Allow a single six-byte escape even for a tiny raw-byte request so a
    // nonempty page always advances. The cursor advances only over emitted bytes.
    if !binary {
        let decoded = std::str::from_utf8(&raw).map_err(|_| {
            KernelError::new(KernelErrorCode::InternalError, "invalid decoded text page")
        })?;
        let mut serialized = 0;
        for (index, c) in decoded.char_indices() {
            serialized += match c {
                '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
                '\u{00}'..='\u{1f}' => 6,
                _ => c.len_utf8() as u64,
            };
            if serialized > bytes_limit.max(6) {
                raw.truncate(index);
                break;
            }
        }
    }
    let next_offset = offset + raw.len() as u64;
    let eof = next_offset == size;
    let newlines = raw.iter().filter(|&&b| b == b'\n').count() as u64;
    let ends_inside_line = !raw.is_empty() && raw.last() != Some(&b'\n');
    let end = line.and_then(|l| {
        if raw.is_empty() {
            None
        } else {
            Some(l + newlines + u64::from(ends_inside_line) - 1)
        }
    });

    check_cancel(cancel)?;
    let after = file
        .metadata()
        .map_err(|e| map_io_err("fs.read metadata", e))?;
    let path_after = dir.metadata(rel).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            changed()
        } else {
            map_io_err("fs.read metadata", e)
        }
    })?;
    if version(mount, rel, &after)? != file_version
        || version(mount, rel, &path_after)? != file_version
    {
        return Err(changed());
    }

    let next_cursor = if !eof && !binary {
        let next = Cursor {
            version: file_version.clone(),
            offset: next_offset,
            line: line.map(|l| l + newlines),
        };
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&next).map_err(ser_err)?))
    } else {
        None
    };
    let bytes_read = if binary { 0 } else { raw.len() as u64 };
    let page = Page {
        kind: "text_page",
        data: if binary {
            String::new()
        } else {
            String::from_utf8(raw).map_err(|_| {
                KernelError::new(KernelErrorCode::InternalError, "invalid decoded text page")
            })?
        },
        mode: if line.is_some() { "line" } else { "byte" },
        start_line: end.and(line).filter(|_| !binary),
        end_line: end.filter(|_| !binary),
        offset,
        bytes_read,
        next_cursor,
        eof,
        version: file_version,
        total_size: size,
        total_lines: if eof && !binary {
            end.or_else(|| line.filter(|_| size == 0).map(|_| 0))
        } else {
            None
        },
        partial_line: !eof && !binary && ends_inside_line,
        scanned_bytes: scanned,
        encoding: if binary { "binary" } else { "utf8" },
    };
    Ok(DriverOutcome {
        output: serde_json::to_value(page).map_err(ser_err)?,
        usage: UsageTotals::default(),
        read_bytes: scanned,
    })
}
