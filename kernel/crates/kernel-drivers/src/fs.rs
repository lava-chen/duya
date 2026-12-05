//! Capability-scoped `/fs` VFS driver backed by `cap-std` (spec §8.6.1).
//!
//! - Anchors every mount root to an open `cap_std::fs::Dir` FD (`openat` + `O_NOFOLLOW`),
//!   rejecting symlinks that escape the mount root with `CAPABILITY_DENIED`.
//! - Pure reads (`stat`, `read`, `readdir`) run on the fast path.
//! - Mutations (`write`, `mkdir`, `remove`, `rename`) serialize per canonical path
//!   via a 64-stripe async mutex table for linearizable intra-kernel ETag CAS.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::UNIX_EPOCH;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::json;
use tokio::sync::Mutex as AsyncMutex;
use ulid::Ulid;

use kernel_core::{resolve_mount, sha256_hex};
use kernel_environment::{compile_fs_mounts, is_path_denied};
use duya_protocol::{
    FileEncoding, FsDirEntry, FsEntryKind, FsMkdirArgs, FsMkdirResult, FsReadArgs, FsReadResult,
    FsReaddirArgs, FsReaddirResult, FsRemoveArgs, FsRemoveResult, FsRenameArgs, FsRenameResult,
    FsStatArgs, FsStatResult, FsWriteArgs, FsWriteResult, JsonValue, KernelError, KernelErrorCode,
    MountSpec, ResourceDescriptor, UsageTotals, WritePrecondition,
};

use crate::{DispatchContext, DriverOutcome};

/// Hard per-read byte ceiling under the 4 MiB NDJSON frame limit.
pub const MAX_READ_BYTES: u64 = 1024 * 1024;
/// Automatic ETag computation cap on `stat` and partial `read`.
pub const AUTO_ETAG_MAX_BYTES: u64 = 16 * 1024 * 1024;
const LOCK_STRIPES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct EtagCacheKey {
    host_root: String,
    rel_path: String,
    size: u64,
    mtime_ns: u128,
}

pub struct LocalFsDriver {
    stripes: Vec<Arc<AsyncMutex<()>>>,
    etag_cache: StdMutex<HashMap<EtagCacheKey, String>>,
}

impl Default for LocalFsDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalFsDriver {
    pub fn new() -> Self {
        let stripes = (0..LOCK_STRIPES)
            .map(|_| Arc::new(AsyncMutex::new(())))
            .collect();
        Self {
            stripes,
            etag_cache: StdMutex::new(HashMap::new()),
        }
    }

    pub fn descriptors() -> Vec<ResourceDescriptor> {
        vec![
            desc("stat", "Inspect file or directory metadata and optional ETag", false, true),
            desc("read", "Read up to 1 MiB slice of a mounted file", false, true),
            desc("readdir", "List directory entries with cursor pagination", false, true),
            desc("write", "Atomically write file with optional ETag CAS precondition", true, false),
            desc("mkdir", "Create directory inside a writable mount", true, false),
            desc("remove", "Remove file or directory with optional ETag precondition", true, false),
            desc("rename", "Atomically rename within the same writable mount", true, false),
        ]
    }

    fn stripe_for(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        key.hash(&mut h);
        let idx = (h.finish() as usize) % self.stripes.len();
        Arc::clone(&self.stripes[idx])
    }

    fn canonicalize_with_existing_ancestor(path: &std::path::Path) -> Option<std::path::PathBuf> {
        if let Ok(canon) = std::fs::canonicalize(path) {
            return Some(canon);
        }
        let mut remainder: Vec<std::ffi::OsString> = Vec::new();
        let mut cursor = path.to_path_buf();
        while !cursor.exists() {
            let name = cursor.file_name()?.to_os_string();
            remainder.push(name);
            cursor = cursor.parent()?.to_path_buf();
        }
        let mut canon = std::fs::canonicalize(&cursor).ok()?;
        for part in remainder.into_iter().rev() {
            canon.push(part);
        }
        Some(canon)
    }

    fn is_git_hooks_path(path: &std::path::Path, roots: &[duya_protocol::WorkspaceRoot]) -> bool {
        roots.iter().any(|r| {
            let hooks = std::path::Path::new(&r.path).join(".git/hooks");
            if path == hooks || path.starts_with(&hooks) {
                return true;
            }
            if let (Ok(p_canon), Ok(h_canon)) = (
                Self::canonicalize_with_existing_ancestor(path).ok_or(()),
                std::fs::canonicalize(&hooks),
            ) {
                return p_canon == h_canon || p_canon.starts_with(&h_canon);
            }
            false
        })
    }

    fn resolve_for_ctx(
        ctx: &DispatchContext,
        path: &str,
        require_write: bool,
    ) -> Result<(MountSpec, String), KernelError> {
        if let Some(policy) = &ctx.effective_policy {
            let compiled = compile_fs_mounts(policy);
            let (mount, rel) = resolve_mount(&compiled, path, require_write)?;
            let mount = mount.clone();
            let host_full = if rel.is_empty() {
                mount.host_path.clone()
            } else if mount.host_path == "/" {
                format!("/{rel}")
            } else {
                format!("{}/{rel}", mount.host_path.trim_end_matches('/'))
            };
            let deny = policy.policy.read.deny();
            if is_path_denied(&host_full, deny) {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("path is denied by security policy: {path}"),
                ));
            }
            if let Some(canon) = Self::canonicalize_with_existing_ancestor(std::path::Path::new(&host_full))
                && let Some(canon_str) = canon.to_str()
                && is_path_denied(canon_str, deny)
            {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("path target is denied by security policy: {path}"),
                ));
            }
            if require_write
                && policy.profile == duya_protocol::SecurityProfile::Workspace
                && policy.policy.sandbox == duya_protocol::SandboxRequirement::Required
                && Self::is_git_hooks_path(std::path::Path::new(&host_full), &policy.workspace_roots)
            {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("writing inside .git/hooks is denied in workspace profile: {path}"),
                ));
            }
            return Ok((mount, rel));
        }
        let (mount, rel) = resolve_mount(&ctx.mounts, path, require_write)?;
        Ok((mount.clone(), rel))
    }

    pub async fn invoke(
        &self,
        action: &str,
        args: JsonValue,
        ctx: &DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        match action {
            "stat" => {
                let req: FsStatArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, false)?;
                let res = self.do_stat(&mount, &rel, req.compute_etag)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals::default(),
                    read_bytes: 0,
                })
            }
            "read" => {
                let req: FsReadArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, false)?;
                let res = self.do_read(&mount, &rel, &req)?;
                let read_bytes = res.bytes_read;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals::default(),
                    read_bytes,
                })
            }
            "readdir" => {
                let req: FsReaddirArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, false)?;
                let res = self.do_readdir(&mount, &rel, &req)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals::default(),
                    read_bytes: 0,
                })
            }
            "write" => {
                let req: FsWriteArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, true)?;
                let stripe = self.stripe_for(&format!("{}:{}", mount.host_path, rel));
                let _guard = stripe.lock().await;
                let res = self.do_write(&mount, &rel, &req)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                    read_bytes: 0,
                })
            }
            "mkdir" => {
                let req: FsMkdirArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, true)?;
                let res = self.do_mkdir(&mount, &rel, req.recursive)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                    read_bytes: 0,
                })
            }
            "remove" => {
                let req: FsRemoveArgs = parse_args(args)?;
                let (mount, rel) = Self::resolve_for_ctx(ctx, &req.path, true)?;
                let stripe = self.stripe_for(&format!("{}:{}", mount.host_path, rel));
                let _guard = stripe.lock().await;
                let res = self.do_remove(&mount, &rel, &req)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                    read_bytes: 0,
                })
            }
            "rename" => {
                let req: FsRenameArgs = parse_args(args)?;
                let (from_m, from_rel) = Self::resolve_for_ctx(ctx, &req.from, true)?;
                let (to_m, to_rel) = Self::resolve_for_ctx(ctx, &req.to, true)?;
                if from_m.virtual_path != to_m.virtual_path || from_m.host_path != to_m.host_path {
                    return Err(KernelError::new(
                        KernelErrorCode::CrossMountRename,
                        "fs.rename across different mounts is forbidden",
                    ));
                }
                // Lock in deterministic key order to prevent deadlocks.
                let k1 = format!("{}:{}", from_m.host_path, from_rel);
                let k2 = format!("{}:{}", to_m.host_path, to_rel);
                let (s1, s2) = if k1 <= k2 {
                    (self.stripe_for(&k1), self.stripe_for(&k2))
                } else {
                    (self.stripe_for(&k2), self.stripe_for(&k1))
                };
                let _g1 = s1.lock().await;
                let _g2 = if Arc::ptr_eq(&s1, &s2) {
                    None
                } else {
                    Some(s2.lock().await)
                };
                let res = self.do_rename(&from_m, &from_rel, &to_rel, req.overwrite)?;
                Ok(DriverOutcome {
                    output: serde_json::to_value(res).map_err(ser_err)?,
                    usage: UsageTotals {
                        invocations: 1,
                        ..Default::default()
                    },
                    read_bytes: 0,
                })
            }
            other => Err(KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("unknown /fs action: {other}"),
            )),
        }
    }

    fn open_root(mount: &MountSpec) -> Result<Dir, KernelError> {
        Dir::open_ambient_dir(&mount.host_path, cap_std::ambient_authority())
            .map_err(|e| map_io_err("open mount root", e))
    }

    fn invalidate_etag_cache(&self, host_root: &str, rel: &str) {
        if let Ok(mut cache) = self.etag_cache.lock() {
            cache.retain(|k, _| !(k.host_root == host_root && k.rel_path == rel));
        }
    }

    fn compute_file_etag(
        &self,
        dir: &Dir,
        mount: &MountSpec,
        rel: &str,
        size: u64,
        mtime_ns: u128,
        bypass_cache: bool,
    ) -> Result<String, KernelError> {
        let key = EtagCacheKey {
            host_root: mount.host_path.clone(),
            rel_path: rel.to_string(),
            size,
            mtime_ns,
        };
        if !bypass_cache
            && let Ok(cache) = self.etag_cache.lock()
            && let Some(hit) = cache.get(&key)
        {
            return Ok(hit.clone());
        }
        let mut f = dir.open(rel).map_err(|e| map_io_err("open for etag", e))?;
        let mut buf = Vec::with_capacity(size.min(64 * 1024) as usize);
        f.read_to_end(&mut buf)
            .map_err(|e| map_io_err("read for etag", e))?;
        let etag = format!("sha256:{}", sha256_hex(&buf));
        if let Ok(mut cache) = self.etag_cache.lock() {
            if cache.len() > 4096 {
                cache.clear();
            }
            cache.insert(key, etag.clone());
        }
        Ok(etag)
    }

    fn do_stat(
        &self,
        mount: &MountSpec,
        rel: &str,
        force_etag: bool,
    ) -> Result<FsStatResult, KernelError> {
        self.do_stat_inner(mount, rel, force_etag, false)
    }

    fn do_stat_inner(
        &self,
        mount: &MountSpec,
        rel: &str,
        force_etag: bool,
        bypass_cache: bool,
    ) -> Result<FsStatResult, KernelError> {
        let dir = Self::open_root(mount)?;
        let target = if rel.is_empty() { "." } else { rel };
        let meta = match dir.metadata(target) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(FsStatResult {
                    exists: false,
                    kind: None,
                    size: None,
                    mtime_ms: None,
                    etag: None,
                });
            }
            Err(e) => return Err(map_io_err("fs.stat", e)),
        };

        let kind = if meta.is_file() {
            FsEntryKind::File
        } else if meta.is_dir() {
            FsEntryKind::Dir
        } else {
            FsEntryKind::Other
        };
        let size = meta.len();
        let mtime_dur = meta
            .modified()
            .ok()
            .and_then(|t| t.into_std().duration_since(UNIX_EPOCH).ok());
        let mtime_ms = mtime_dur.map(|d| d.as_millis() as i64).unwrap_or(0);
        let mtime_ns = mtime_dur.map(|d| d.as_nanos()).unwrap_or(0);

        let etag = if kind == FsEntryKind::File && (force_etag || size <= AUTO_ETAG_MAX_BYTES) {
            Some(self.compute_file_etag(&dir, mount, target, size, mtime_ns, bypass_cache)?)
        } else {
            None
        };

        Ok(FsStatResult {
            exists: true,
            kind: Some(kind),
            size: Some(size),
            mtime_ms: Some(mtime_ms),
            etag,
        })
    }

    fn do_read(
        &self,
        mount: &MountSpec,
        rel: &str,
        req: &FsReadArgs,
    ) -> Result<FsReadResult, KernelError> {
        if rel.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "cannot fs.read a directory root",
            ));
        }
        let dir = Self::open_root(mount)?;
        let mut file = dir.open(rel).map_err(|e| map_io_err("fs.read open", e))?;
        let meta = file
            .metadata()
            .map_err(|e| map_io_err("fs.read metadata", e))?;
        if !meta.is_file() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "fs.read target is not a regular file",
            ));
        }
        let total_size = meta.len();
        let offset = req.offset.unwrap_or(0);
        let max_bytes = req.max_bytes.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES);

        if offset > 0 {
            file.seek(SeekFrom::Start(offset))
                .map_err(|e| map_io_err("fs.read seek", e))?;
        }
        let mut buf = Vec::new();
        file.take(max_bytes)
            .read_to_end(&mut buf)
            .map_err(|e| map_io_err("fs.read", e))?;
        let bytes_read = buf.len() as u64;
        let eof = offset.saturating_add(bytes_read) >= total_size;

        // Whole-file read computes full-file ETag for free; partial read returns full-file ETag only if <= 16 MiB.
        let etag = if offset == 0 && eof {
            Some(format!("sha256:{}", sha256_hex(&buf)))
        } else if total_size <= AUTO_ETAG_MAX_BYTES {
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.into_std().duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Some(self.compute_file_etag(&dir, mount, rel, total_size, mtime_ns, false)?)
        } else {
            None
        };

        let (data, encoding) = match req.encoding {
            FileEncoding::Utf8 => match String::from_utf8(buf) {
                Ok(s) => (s, FileEncoding::Utf8),
                Err(e) => (BASE64.encode(e.into_bytes()), FileEncoding::Base64),
            },
            FileEncoding::Base64 => (BASE64.encode(&buf), FileEncoding::Base64),
        };

        Ok(FsReadResult {
            data,
            encoding,
            bytes_read,
            total_size,
            eof,
            etag,
        })
    }

    fn do_readdir(
        &self,
        mount: &MountSpec,
        rel: &str,
        req: &FsReaddirArgs,
    ) -> Result<FsReaddirResult, KernelError> {
        let dir = Self::open_root(mount)?;
        let target = if rel.is_empty() { "." } else { rel };
        let mut all = Vec::new();
        for item in dir
            .read_dir(target)
            .map_err(|e| map_io_err("fs.readdir", e))?
        {
            let entry = item.map_err(|e| map_io_err("fs.readdir entry", e))?;
            let name = entry.file_name().to_string_lossy().to_string();
            let ft = entry.file_type().ok();
            let kind = match ft {
                Some(t) if t.is_file() => FsEntryKind::File,
                Some(t) if t.is_dir() => FsEntryKind::Dir,
                _ => FsEntryKind::Other,
            };
            let size = if kind == FsEntryKind::File {
                entry.metadata().ok().map(|m| m.len())
            } else {
                None
            };
            all.push(FsDirEntry { name, kind, size });
        }
        all.sort_by(|a, b| a.name.cmp(&b.name));

        let start = req
            .cursor
            .as_deref()
            .and_then(|c| c.parse::<usize>().ok())
            .unwrap_or(0);
        let limit = req.limit.unwrap_or(256).clamp(1, 2048) as usize;
        let end = (start + limit).min(all.len());
        let page = if start < all.len() {
            all[start..end].to_vec()
        } else {
            Vec::new()
        };
        let next_cursor = if end < all.len() {
            Some(end.to_string())
        } else {
            None
        };

        Ok(FsReaddirResult {
            entries: page,
            next_cursor,
        })
    }

    fn do_write(
        &self,
        mount: &MountSpec,
        rel: &str,
        req: &FsWriteArgs,
    ) -> Result<FsWriteResult, KernelError> {
        if rel.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "cannot fs.write to mount root directory",
            ));
        }
        let dir = Self::open_root(mount)?;
        if req.create_parents
            && let Some(parent) = Path::new(rel).parent()
            && !parent.as_os_str().is_empty()
        {
            dir.create_dir_all(parent)
                .map_err(|e| map_io_err("fs.write create_parents", e))?;
        }

        let raw_bytes = match req.encoding {
            FileEncoding::Utf8 => req.data.as_bytes().to_vec(),
            FileEncoding::Base64 => BASE64.decode(&req.data).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid base64 payload: {e}"),
                )
            })?,
        };
        let new_etag = format!("sha256:{}", sha256_hex(&raw_bytes));

        match &req.precondition {
            WritePrecondition::MustNotExist => {
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true);
                match dir.open_with(rel, &opts) {
                    Ok(mut f) => {
                        f.write_all(&raw_bytes)
                            .map_err(|e| map_io_err("fs.write", e))?;
                        f.sync_all().map_err(|e| map_io_err("fs.write sync", e))?;
                        return Ok(FsWriteResult {
                            etag: new_etag,
                            bytes_written: raw_bytes.len() as u64,
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        let actual = self
                            .do_stat_inner(mount, rel, true, true)
                            .ok()
                            .and_then(|s| s.etag);
                        return Err(KernelError::new(
                            KernelErrorCode::VersionConflict,
                            "target already exists under MustNotExist precondition",
                        )
                        .with_details(json!({ "actual_etag": actual })));
                    }
                    Err(e) => return Err(map_io_err("fs.write create_new", e)),
                }
            }
            WritePrecondition::IfMatch { etag } => {
                // Always verify live disk bytes on mutating CAS (never trust stat cache).
                let stat = self.do_stat_inner(mount, rel, true, true)?;
                if !stat.exists || stat.etag.as_deref() != Some(etag.as_str()) {
                    return Err(KernelError::new(
                        KernelErrorCode::VersionConflict,
                        format!("etag mismatch for {rel}"),
                    )
                    .with_details(json!({ "actual_etag": stat.etag })));
                }
            }
            WritePrecondition::Any => {}
        }

        // Write sibling temp file -> fsync -> atomic rename.
        let rel_path = Path::new(rel);
        let tmp_name = format!(".duya-tmp-{}", Ulid::new());
        let tmp_rel = match rel_path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.join(tmp_name),
            _ => Path::new(&tmp_name).to_path_buf(),
        };

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        let mut tmp_file = dir
            .open_with(&tmp_rel, &opts)
            .map_err(|e| map_io_err("fs.write tmp open", e))?;
        let write_res = tmp_file
            .write_all(&raw_bytes)
            .and_then(|_| tmp_file.sync_all());
        drop(tmp_file);

        if let Err(e) = write_res {
            let _ = dir.remove_file(&tmp_rel);
            return Err(map_io_err("fs.write tmp flush", e));
        }

        if let Err(e) = dir.rename(&tmp_rel, &dir, rel_path) {
            let _ = dir.remove_file(&tmp_rel);
            return Err(map_io_err("fs.write rename", e));
        }
        self.invalidate_etag_cache(&mount.host_path, rel);

        Ok(FsWriteResult {
            etag: new_etag,
            bytes_written: raw_bytes.len() as u64,
        })
    }

    fn do_mkdir(
        &self,
        mount: &MountSpec,
        rel: &str,
        recursive: bool,
    ) -> Result<FsMkdirResult, KernelError> {
        if rel.is_empty() {
            return Ok(FsMkdirResult { created: false });
        }
        let dir = Self::open_root(mount)?;
        if recursive {
            let existed = dir.metadata(rel).is_ok();
            dir.create_dir_all(rel)
                .map_err(|e| map_io_err("fs.mkdir", e))?;
            Ok(FsMkdirResult { created: !existed })
        } else {
            match dir.create_dir(rel) {
                Ok(()) => Ok(FsMkdirResult { created: true }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    Ok(FsMkdirResult { created: false })
                }
                Err(e) => Err(map_io_err("fs.mkdir", e)),
            }
        }
    }

    fn do_remove(
        &self,
        mount: &MountSpec,
        rel: &str,
        req: &FsRemoveArgs,
    ) -> Result<FsRemoveResult, KernelError> {
        if rel.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "cannot remove mount root directory",
            ));
        }
        let dir = Self::open_root(mount)?;
        let stat = self.do_stat(mount, rel, matches!(req.precondition, WritePrecondition::IfMatch { .. }))?;
        if !stat.exists {
            if matches!(req.precondition, WritePrecondition::IfMatch { .. }) {
                return Err(KernelError::new(
                    KernelErrorCode::VersionConflict,
                    "target does not exist for IfMatch remove",
                )
                .with_details(json!({ "actual_etag": null })));
            }
            return Ok(FsRemoveResult { removed: false });
        }

        if let WritePrecondition::IfMatch { etag } = &req.precondition
            && stat.etag.as_deref() != Some(etag.as_str())
        {
            return Err(KernelError::new(
                KernelErrorCode::VersionConflict,
                "etag mismatch on fs.remove",
            )
            .with_details(json!({ "actual_etag": stat.etag })));
        }

        if stat.kind == Some(FsEntryKind::Dir) {
            if req.recursive {
                dir.remove_dir_all(rel)
                    .map_err(|e| map_io_err("fs.remove dir_all", e))?;
            } else {
                dir.remove_dir(rel)
                    .map_err(|e| map_io_err("fs.remove dir", e))?;
            }
        } else {
            dir.remove_file(rel)
                .map_err(|e| map_io_err("fs.remove file", e))?;
        }
        Ok(FsRemoveResult { removed: true })
    }

    fn do_rename(
        &self,
        mount: &MountSpec,
        from_rel: &str,
        to_rel: &str,
        overwrite: bool,
    ) -> Result<FsRenameResult, KernelError> {
        if from_rel.is_empty() || to_rel.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "cannot rename mount root",
            ));
        }
        let dir = Self::open_root(mount)?;
        if !overwrite && dir.metadata(to_rel).is_ok() {
            return Err(KernelError::new(
                KernelErrorCode::VersionConflict,
                "rename destination already exists and overwrite=false",
            ));
        }
        dir.rename(from_rel, &dir, to_rel)
            .map_err(|e| map_io_err("fs.rename", e))?;
        Ok(FsRenameResult { ok: true })
    }
}

fn desc(action: &str, description: &str, side_effect: bool, fast_path: bool) -> ResourceDescriptor {
    ResourceDescriptor {
        resource: "/fs".into(),
        action: action.into(),
        description: Some(description.into()),
        args_schema: json!({ "type": "object" }),
        result_schema: None,
        side_effect,
        fast_path,
    }
}

fn parse_args<T: serde::de::DeserializeOwned>(v: JsonValue) -> Result<T, KernelError> {
    serde_json::from_value(v).map_err(|e| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("invalid /fs arguments: {e}"),
        )
    })
}

fn ser_err(e: serde_json::Error) -> KernelError {
    KernelError::new(
        KernelErrorCode::InternalError,
        format!("failed to serialize /fs result: {e}"),
    )
}

fn map_io_err(ctx: &str, e: std::io::Error) -> KernelError {
    // cap-std reports symlink/path escapes via PermissionDenied or InvalidInput with "escape" wording.
    let msg = e.to_string();
    if e.kind() == std::io::ErrorKind::PermissionDenied
        || msg.contains("escape")
        || msg.contains("outside")
        || e.raw_os_error() == Some(libc_exdev_or_eloop_hint(&e))
    {
        return KernelError::new(
            KernelErrorCode::CapabilityDenied,
            format!("{ctx}: path access denied ({msg})"),
        );
    }
    KernelError::new(KernelErrorCode::DriverError, format!("{ctx}: {msg}"))
}

fn libc_exdev_or_eloop_hint(e: &std::io::Error) -> i32 {
    // On Linux ELOOP = 40; cap-std uses PermissionDenied for sandbox escapes.
    if e.raw_os_error() == Some(40) { 40 } else { -1 }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use tempfile::tempdir;
    use tokio_util::sync::CancellationToken;

    use duya_protocol::MountMode;

    use super::*;

    fn test_ctx(mounts: Vec<MountSpec>) -> DispatchContext {
        DispatchContext {
            actor_id: "a1".into(),
            call_id: "c1".into(),
            mounts,
            stream: false,
            timeout_ms: None,
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        }
    }

    #[tokio::test]
    async fn fs_etag_cas_cross_mount_and_symlink_escape() {
        let dir1 = tempdir().unwrap();
        let dir2 = tempdir().unwrap();
        let outside = tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "top-secret").unwrap();
        symlink(
            outside.path().join("secret.txt"),
            dir1.path().join("escape_link"),
        )
        .unwrap();

        let mounts = vec![
            MountSpec {
                virtual_path: "/workspace".into(),
                host_path: dir1.path().to_string_lossy().into_owned(),
                mode: MountMode::ReadWrite,
            },
            MountSpec {
                virtual_path: "/other".into(),
                host_path: dir2.path().to_string_lossy().into_owned(),
                mode: MountMode::ReadWrite,
            },
        ];
        let driver = LocalFsDriver::new();
        let ctx = test_ctx(mounts);

        // Symlink pointing outside mount must fail with CAPABILITY_DENIED!
        let esc_err = driver
            .invoke("read", json!({ "path": "/workspace/escape_link" }), &ctx)
            .await
            .unwrap_err();
        assert_eq!(esc_err.code, KernelErrorCode::CapabilityDenied);

        // MustNotExist creates file; second MustNotExist fails with VERSION_CONFLICT.
        let w1 = driver
            .invoke(
                "write",
                json!({
                    "path": "/workspace/a.txt",
                    "data": "v1",
                    "precondition": { "mode": "must_not_exist" }
                }),
                &ctx,
            )
            .await
            .unwrap();
        let etag1 = w1.output["etag"].as_str().unwrap().to_string();

        let conflict = driver
            .invoke(
                "write",
                json!({
                    "path": "/workspace/a.txt",
                    "data": "v2",
                    "precondition": { "mode": "must_not_exist" }
                }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(conflict.code, KernelErrorCode::VersionConflict);
        assert_eq!(conflict.details.unwrap()["actual_etag"], etag1);

        // IfMatch with correct ETag succeeds; stale ETag fails.
        let w2 = driver
            .invoke(
                "write",
                json!({
                    "path": "/workspace/a.txt",
                    "data": "v2",
                    "precondition": { "mode": "if_match", "etag": etag1 }
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_ne!(w2.output["etag"], etag1);

        let stale = driver
            .invoke(
                "write",
                json!({
                    "path": "/workspace/a.txt",
                    "data": "v3",
                    "precondition": { "mode": "if_match", "etag": etag1 }
                }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(stale.code, KernelErrorCode::VersionConflict);

        // Cross-mount rename fails with CROSS_MOUNT_RENAME.
        let xdev = driver
            .invoke(
                "rename",
                json!({ "from": "/workspace/a.txt", "to": "/other/a.txt" }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(xdev.code, KernelErrorCode::CrossMountRename);
    }

    #[tokio::test]
    async fn fs_enforces_effective_policy_broad_read_write_roots_and_deny_rules() {
        use duya_protocol::{
            EnvironmentBinding, EnvironmentSpec, PolicyOverrides, SecurityProfile, WorkspaceRoot,
            WorkspaceSpec,
        };
        use kernel_environment::{CompileOptions, compile_effective_policy};

        let base = tempdir().unwrap();
        let fake_home = base.path().join("home");
        let ws = base.path().join("ws");
        let outside = base.path().join("outside");
        std::fs::create_dir_all(fake_home.join(".ssh")).unwrap();
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        std::fs::write(fake_home.join(".ssh/id_ed25519"), "SECRET_KEY").unwrap();
        std::fs::write(ws.join(".env"), "TOKEN=secret").unwrap();
        std::fs::write(outside.join("doc.txt"), "readable").unwrap();

        let binding = EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: ws.to_string_lossy().into_owned(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: Some("/workspace".into()),
            },
            profile: SecurityProfile::Workspace,
            overrides: PolicyOverrides {
                deny_read: vec!["**/.env".into()],
                ..Default::default()
            },
        };
        let opts = CompileOptions {
            home_dir: Some(fake_home.to_string_lossy().into_owned()),
            uid: None,
            allow_sandbox_bypass: false,
        };
        let policy = compile_effective_policy(&binding, None, &opts).unwrap();

        let mut ctx = test_ctx(vec![]);
        ctx.effective_policy = Some(policy);
        let driver = LocalFsDriver::new();

        // 1. Broad read outside workspace succeeds.
        let r = driver
            .invoke(
                "read",
                json!({ "path": outside.join("doc.txt").to_string_lossy() }),
                &ctx,
            )
            .await
            .unwrap();
        assert_eq!(r.output["data"], "readable");

        // 2. Write inside workspace (via alias or real path) succeeds.
        driver
            .invoke(
                "write",
                json!({ "path": "/workspace/new.txt", "data": "ok" }),
                &ctx,
            )
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(ws.join("new.txt")).unwrap(), "ok");

        // 3. Write outside workspace is denied.
        let w_out = driver
            .invoke(
                "write",
                json!({ "path": outside.join("hack.txt").to_string_lossy(), "data": "no" }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(w_out.code, KernelErrorCode::CapabilityDenied);

        // 4. Denied sensitive paths (~/.ssh and **/.env) are rejected by /fs too.
        let ssh_err = driver
            .invoke(
                "read",
                json!({ "path": fake_home.join(".ssh/id_ed25519").to_string_lossy() }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(ssh_err.code, KernelErrorCode::CapabilityDenied);

        let env_err = driver
            .invoke(
                "read",
                json!({ "path": ws.join(".env").to_string_lossy() }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(env_err.code, KernelErrorCode::CapabilityDenied);

        // 5. Creating a non-existent denied file (even through a symlinked parent) is rejected.
        symlink(ws.as_path(), outside.join("ws_link")).unwrap();
        let new_env_err = driver
            .invoke(
                "write",
                json!({
                    "path": outside.join("ws_link/.env.local").to_string_lossy(),
                    "data": "SECRET=1"
                }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(new_env_err.code, KernelErrorCode::CapabilityDenied);
        assert!(!ws.join(".env.local").exists());

        // 6. Writing inside <root>/.git/hooks is denied in Workspace profile.
        std::fs::create_dir_all(ws.join(".git/hooks")).unwrap();
        let hook_err = driver
            .invoke(
                "write",
                json!({
                    "path": "/workspace/.git/hooks/pre-commit",
                    "data": "#!/bin/sh\necho pwned\n"
                }),
                &ctx,
            )
            .await
            .unwrap_err();
        assert_eq!(hook_err.code, KernelErrorCode::CapabilityDenied);
        assert!(!ws.join(".git/hooks/pre-commit").exists());
    }
}
