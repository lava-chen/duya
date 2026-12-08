//! Optional cancellable names-only pages for workspace search. Legacy readdir
//! keeps its existing metadata and numeric pagination.
use std::collections::BinaryHeap;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::{LocalFsDriver, map_io_err, text_page};
use crate::DriverOutcome;
use duya_protocol::{
    FsEntryKind, FsReaddirArgs, KernelError, KernelErrorCode, MountSpec, UsageTotals,
};

const MAX_ENTRIES_SCANNED: usize = 100_000;
const MAX_PAGE: usize = 512;
pub(super) static DIR_PAGE_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub(super) fn cancelled() -> KernelError {
    KernelError::new(KernelErrorCode::Cancelled, "directory scan cancelled")
}

fn changed() -> KernelError {
    KernelError::new(
        KernelErrorCode::VersionConflict,
        "directory changed during scan; restart search",
    )
}

fn invalid(message: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, message)
}

pub(super) fn read(
    mount: &MountSpec,
    rel: &str,
    req: FsReaddirArgs,
    expected: Option<String>,
    cancel: &CancellationToken,
) -> Result<DriverOutcome, KernelError> {
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    if req.cursor.is_some() != expected.is_some() {
        return Err(invalid(
            "directory scan cursor and scan_version must be supplied together",
        ));
    }
    let after = req
        .cursor
        .map(|cursor| {
            let encoded = cursor
                .strip_prefix("dir-v1:")
                .filter(|value| value.len() <= 1368)
                .ok_or_else(|| invalid("invalid directory scan cursor"))?;
            let bytes = URL_SAFE_NO_PAD
                .decode(encoded)
                .map_err(|_| invalid("invalid directory scan cursor"))?;
            let value =
                String::from_utf8(bytes).map_err(|_| invalid("invalid directory scan cursor"))?;
            if value.is_empty() || value.contains(['/', '\0']) {
                return Err(invalid("invalid directory scan cursor"));
            }
            Ok(value)
        })
        .transpose()?;
    let root = LocalFsDriver::open_root(mount)?;
    let target = if rel.is_empty() { "." } else { rel };
    let dir = root.open_dir(target).map_err(|e| {
        if expected.is_some() && e.kind() == std::io::ErrorKind::NotFound {
            changed()
        } else {
            map_io_err("fs.readdir open", e)
        }
    })?;
    let stamp = |metadata| text_page::version(mount, rel, &metadata).map(|v| format!("dir:{v}"));
    let before = stamp(
        dir.dir_metadata()
            .map_err(|e| map_io_err("fs.readdir metadata", e))?,
    )?;
    if expected
        .as_ref()
        .is_some_and(|expected| expected != &before)
    {
        return Err(changed());
    }

    let limit = (req.limit.unwrap_or(256) as usize).clamp(1, MAX_PAGE);
    // Keep only the smallest limit + 1 names after the cursor. This avoids
    // sorting/allocating the entire directory or stat'ing every file for size.
    let mut heap = BinaryHeap::<(String, u8)>::new();
    let mut scan_limited = false;
    let mut skipped_names = 0_u32;
    for (index, entry) in dir
        .entries()
        .map_err(|e| map_io_err("fs.readdir", e))?
        .enumerate()
    {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        if index >= MAX_ENTRIES_SCANNED {
            scan_limited = true;
            break;
        }
        let entry = entry.map_err(|e| map_io_err("fs.readdir entry", e))?;
        let Ok(name) = entry.file_name().into_string() else {
            skipped_names += 1;
            continue;
        };
        if after.as_ref().is_some_and(|after| &name <= after) {
            continue;
        }
        if heap.len() > limit && heap.peek().is_some_and(|(last, _)| &name >= last) {
            continue;
        }
        let kind = match entry.file_type() {
            Ok(t) if t.is_dir() => 0,
            Ok(t) if t.is_file() => 1,
            Ok(_) => 2,
            Err(_) => 3, // The Harness reports incomplete discovery.
        };
        heap.push((name, kind));
        if heap.len() > limit + 1 {
            heap.pop();
        }
    }
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    let after_stamp = stamp(root.metadata(target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            changed()
        } else {
            map_io_err("fs.readdir metadata", e)
        }
    })?)?;
    if after_stamp != before {
        return Err(changed());
    }
    let mut ordered = heap.into_sorted_vec();
    let more = ordered.len() > limit;
    ordered.truncate(limit);
    let next_cursor = if more && !scan_limited {
        ordered
            .last()
            .map(|(name, _)| format!("dir-v1:{}", URL_SAFE_NO_PAD.encode(name.as_bytes())))
    } else {
        None
    };
    let entries = ordered
        .into_iter()
        .map(|(name, kind)| {
            let kind = match kind {
                0 => json!(FsEntryKind::Dir),
                1 => json!(FsEntryKind::File),
                2 => json!(FsEntryKind::Other),
                _ => json!("unknown"),
            };
            json!({ "name": name, "kind": kind, "size": null })
        })
        .collect::<Vec<_>>();
    Ok(DriverOutcome {
        output: json!({ "entries": entries, "next_cursor": next_cursor, "scan_version": before,
            "scan_limited": scan_limited, "skipped_names": skipped_names }),
        usage: UsageTotals::default(),
        read_bytes: 0,
    })
}
