//! Linux `bubblewrap` (`bwrap`) sandbox backend and host-mode command builder (RFC 0001 §5).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use duya_protocol::{
    CacheMode, EnvPolicy, KernelError, KernelErrorCode, NetworkAccess, ReadScope,
    SandboxRequirement, SecurityProfile,
};
use kernel_environment::{
    BackendSupport, EffectivePolicy, ProcessRequest, SandboxBackend, is_path_denied,
};

use crate::scratch::ActorScratch;

const DEFAULT_SAFE_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
const MAX_GLOB_WALK_DEPTH: usize = 6;
const MAX_GLOB_MASK_ENTRIES: usize = 512;
const GLOB_CACHE_TTL: Duration = Duration::from_secs(2);
const GLOB_CACHE_MAX_ENTRIES: usize = 64;

type GlobCacheKey = (PathBuf, Vec<String>);
type GlobCacheEntry = (Instant, Option<SystemTime>, Vec<PathBuf>);
static GLOB_DENY_CACHE: OnceLock<Mutex<HashMap<GlobCacheKey, GlobCacheEntry>>> = OnceLock::new();

/// Directories skipped during bounded workspace glob scans (e.g. `**/.env`).
const GLOB_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "dist",
    "build",
    ".next",
];

/// Host toolchain cache paths made writable when `caches == CacheMode::Shared`.
/// Narrowed to explicit tool subdirectories instead of all of `~/.cache` so
/// desktop/browser caches and fallback `~/.cache/duya` scratch dirs stay isolated.
const CARGO_LOCK_FILES: &[&str] = &[".package-cache", ".package-cache-mutate", ".global-cache"];

const SHARED_CACHE_RELATIVE_PATHS: &[&str] = &[
    ".cache/pip",
    ".cache/uv",
    ".cache/go-build",
    ".cache/yarn",
    ".cache/pnpm",
    ".cache/node",
    ".cache/ms-playwright",
    ".cache/huggingface",
    ".cache/pre-commit",
    ".npm",
    ".cargo/registry",
    ".cargo/git",
    ".cargo/.package-cache",
    ".cargo/.package-cache-mutate",
    ".cargo/.global-cache",
    ".rustup/tmp",
    ".bun/install/cache",
    ".local/share/pnpm",
    "go/pkg/mod",
    ".gradle/caches",
    ".m2/repository",
];

/// Minimal `/etc` files bound read-only under `ReadScope::Roots` (e.g. `Strict` profile).
const STRICT_ETC_FILES: &[&str] = &[
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/alternatives",
    "/etc/ssl",
    "/etc/pki",
    "/etc/ca-certificates",
    "/etc/crypto-policies",
    "/etc/hosts",
    "/etc/host.conf",
    "/etc/gai.conf",
    "/etc/nsswitch.conf",
    "/etc/passwd",
    "/etc/group",
    "/etc/localtime",
    "/etc/mime.types",
];

pub fn find_bwrap_binary() -> Option<PathBuf> {
    for candidate in ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] {
        let p = Path::new(candidate);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct BwrapBackend {
    binary: Option<PathBuf>,
    support: BackendSupport,
}

impl Default for BwrapBackend {
    fn default() -> Self {
        Self::detect()
    }
}

impl BwrapBackend {
    pub fn detect() -> Self {
        let binary = if cfg!(target_os = "linux") {
            find_bwrap_binary()
        } else {
            None
        };
        Self::with_binary(binary)
    }

    /// Explicit constructor used by tests to simulate missing or custom `bwrap`.
    pub fn with_binary(binary: Option<PathBuf>) -> Self {
        let reason = match &binary {
            None => Some("bwrap binary was not found; install bubblewrap or select the 'host' security profile".to_string()),
            Some(path) => match std::process::Command::new(path)
                .args(["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/", "--", "/bin/true"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
            {
                Ok(status) if status.success() => None,
                Ok(status) => Some(format!("bwrap sandbox probe failed with {status}")),
                Err(error) => Some(format!("bwrap sandbox probe failed: {error}")),
            },
        };
        let available = reason.is_none();
        Self {
            binary,
            support: BackendSupport {
                available,
                deny_read: available,
                write_restrict: available,
                net_isolate: available,
                reason,
            },
        }
    }

    pub fn binary(&self) -> Option<&Path> {
        self.binary.as_deref()
    }
}

impl SandboxBackend for BwrapBackend {
    fn name(&self) -> &'static str {
        "bwrap"
    }

    fn probe(&self) -> BackendSupport {
        self.support.clone()
    }
}

/// Builds the `std::process::Command` for a local execution under `policy`.
/// Callers in async contexts should invoke this via `spawn_blocking` and convert
/// into `tokio::process::Command::from(cmd)`.
/// Returns `(command, backend_name, sandboxed)`.
pub fn build_local_command(
    backend: &BwrapBackend,
    req: &ProcessRequest,
    policy: &EffectivePolicy,
    scratch: &ActorScratch,
    resolved_cwd: &str,
    home_dir: Option<&str>,
    proxy_socket: Option<(&Path, &str)>,
) -> Result<(Command, &'static str, bool), KernelError> {
    let env_map = build_env_map(req, policy, scratch);

    if policy.policy.network == NetworkAccess::Proxy
        && (proxy_socket.is_none() || policy.policy.sandbox == SandboxRequirement::Disabled)
    {
        return Err(KernelError::new(
            KernelErrorCode::SandboxUnavailable,
            "Proxy networking requires a working Linux sandbox and an isolated broker socket",
        ));
    }
    if policy.policy.sandbox == SandboxRequirement::Disabled {
        let mut cmd = Command::new(&req.program);
        cmd.args(&req.args)
            .current_dir(resolved_cwd)
            .env_clear()
            .envs(env_map);
        return Ok((cmd, "host", false));
    }

    // Fail closed when sandbox is required and bwrap is unavailable.
    let bwrap_bin = backend.binary().filter(|_| backend.probe().available).ok_or_else(|| {
        let support = backend.probe();
        KernelError::new(
            KernelErrorCode::SandboxUnavailable,
            support.reason.unwrap_or_else(|| {
                "OS sandbox is required by the active security profile but unavailable".into()
            }),
        )
    })?;

    let mut cmd = Command::new(bwrap_bin);
    cmd.arg("--die-with-parent")
        // Detach from controlling TTY to prevent TIOCSTI injection into parent terminal.
        .arg("--new-session")
        .arg("--unshare-pid")
        .arg("--unshare-ipc")
        .arg("--unshare-uts")
        .arg("--clearenv");

    if policy.policy.network != NetworkAccess::Allow || policy.network_hosts.is_some() {
        cmd.arg("--unshare-net");
    }

    let scratch_root_str = scratch.root.to_string_lossy().to_string();
    let scratch_tmp_str = scratch.tmp.to_string_lossy().to_string();

    match &policy.policy.read {
        ReadScope::Host { deny } => {
            cmd.arg("--ro-bind").arg("/").arg("/");
            cmd.arg("--dev").arg("/dev");
            cmd.arg("--proc").arg("/proc");
            cmd.arg("--bind").arg(&scratch_tmp_str).arg("/tmp");

            let mut writable: BTreeSet<String> = policy.policy.write_roots.iter().cloned().collect();
            writable.insert(scratch_root_str.clone());
            if policy.policy.caches == CacheMode::Shared
                && let Some(home) = home_dir
            {
                let trimmed = home.trim_end_matches('/');
                let cargo_home = Path::new(home).join(".cargo");
                if cargo_home.is_dir() {
                    // A missing lock file cannot be bind-mounted into the read-only home.
                    for name in CARGO_LOCK_FILES {
                        let _ = std::fs::OpenOptions::new()
                            .write(true)
                            .create_new(true)
                            .open(cargo_home.join(name));
                    }
                }
                for rel in SHARED_CACHE_RELATIVE_PATHS {
                    let candidate = format!("{trimmed}/{rel}");
                    if Path::new(&candidate).exists() {
                        writable.insert(candidate);
                    }
                }
            }

            let mut sorted_writes: Vec<String> = writable.into_iter().collect();
            sorted_writes.sort_by_key(|p| p.len());
            for w in &sorted_writes {
                if Path::new(w).exists() {
                    cmd.arg("--bind").arg(w).arg(w);
                }
            }

            let mounted_alias = bind_workspace_alias(&mut cmd, policy, true);
            protect_git_hooks_ro(&mut cmd, policy, mounted_alias);
            apply_deny_masks(&mut cmd, deny, policy, true, mounted_alias);
        }
        ReadScope::Roots { roots, deny } => {
            for sys_dir in ["/usr", "/bin", "/sbin", "/lib", "/lib64"] {
                if Path::new(sys_dir).exists() {
                    cmd.arg("--ro-bind").arg(sys_dir).arg(sys_dir);
                }
            }
            for etc_file in STRICT_ETC_FILES {
                if Path::new(etc_file).exists() {
                    cmd.arg("--ro-bind").arg(etc_file).arg(etc_file);
                }
            }
            if policy.policy.network == NetworkAccess::Allow && Path::new("/etc/resolv.conf").exists()
            {
                cmd.arg("--ro-bind")
                    .arg("/etc/resolv.conf")
                    .arg("/etc/resolv.conf");
            }

            cmd.arg("--dev").arg("/dev");
            cmd.arg("--proc").arg("/proc");
            cmd.arg("--bind").arg(&scratch_tmp_str).arg("/tmp");
            cmd.arg("--bind").arg(&scratch_root_str).arg(&scratch_root_str);

            let mut sorted_reads: Vec<String> = roots.clone();
            sorted_reads.sort_by_key(|p| p.len());
            for r in &sorted_reads {
                if Path::new(r).exists() {
                    cmd.arg("--ro-bind").arg(r).arg(r);
                }
            }

            let mut sorted_writes: Vec<String> = policy.policy.write_roots.clone();
            sorted_writes.sort_by_key(|p| p.len());
            for w in &sorted_writes {
                if Path::new(w).exists() {
                    cmd.arg("--bind").arg(w).arg(w);
                }
            }

            let mounted_alias = bind_workspace_alias(&mut cmd, policy, false);
            protect_git_hooks_ro(&mut cmd, policy, mounted_alias);
            apply_deny_masks(&mut cmd, deny, policy, false, mounted_alias);
        }
    }

    for (k, v) in env_map {
        cmd.arg("--setenv").arg(k).arg(v);
    }

    if let Some((socket, token)) = proxy_socket {
        let executable = std::env::current_exe().map_err(|error| KernelError::new(
            KernelErrorCode::SandboxUnavailable,
            format!("Could not locate the egress bridge executable: {error}"),
        ))?;
        cmd.args(["--tmpfs", "/run/duya-egress", "--ro-bind"])
            .arg(socket)
            .arg("/run/duya-egress/proxy.sock")
            .arg("--ro-bind")
            .arg(executable)
            .arg("/run/duya-egress/bridge")
            .args(["--setenv", "DUYA_INTERNAL_EGRESS_TOKEN", token]);
        cmd.args(["--remount-ro", "/run/duya-egress", "--remount-ro", "/"]);
    }
    cmd.arg("--chdir").arg(resolved_cwd).arg("--");
    if proxy_socket.is_some() {
        cmd.args(["/run/duya-egress/bridge", "egress-bridge", "--"]);
    }
    cmd.arg(&req.program).args(&req.args).env_clear();

    Ok((cmd, "bwrap", true))
}

fn bind_workspace_alias<'a>(
    cmd: &mut Command,
    policy: &'a EffectivePolicy,
    is_host_read: bool,
) -> Option<(&'a str, &'a str)> {
    let alias = policy.alias.as_deref()?;
    let primary = policy.workspace_roots.first()?;
    if alias == primary.path || !Path::new(&primary.path).exists() {
        return None;
    }
    // Under `--ro-bind / /`, bwrap cannot mkdir a new mountpoint on read-only `/`.
    // `resolve_workspace_path` already translates `cwd` from the alias to `primary.path`.
    if is_host_read && !Path::new(alias).exists() {
        return None;
    }
    let writable = policy.policy.write_roots.contains(&primary.path);
    let flag = if writable { "--bind" } else { "--ro-bind" };
    cmd.arg(flag).arg(&primary.path).arg(alias);
    Some((primary.path.as_str(), alias))
}

fn protect_git_hooks_ro(
    cmd: &mut Command,
    policy: &EffectivePolicy,
    mounted_alias: Option<(&str, &str)>,
) {
    if policy.profile != SecurityProfile::Workspace
        || policy.policy.sandbox != SandboxRequirement::Required
    {
        return;
    }
    for root in &policy.workspace_roots {
        let hooks = Path::new(&root.path).join(".git/hooks");
        if hooks.exists() {
            cmd.arg("--ro-bind").arg(&hooks).arg(&hooks);
        }
    }
    if let Some((primary, alias)) = mounted_alias {
        let hooks = Path::new(primary).join(".git/hooks");
        if hooks.exists() {
            let alias_hooks = Path::new(alias).join(".git/hooks");
            cmd.arg("--ro-bind").arg(&hooks).arg(&alias_hooks);
        }
    }
}

fn apply_deny_masks(
    cmd: &mut Command,
    deny: &[String],
    policy: &EffectivePolicy,
    is_host_read: bool,
    mounted_alias: Option<(&str, &str)>,
) {
    let mut targets: BTreeSet<PathBuf> = BTreeSet::new();
    let mut glob_patterns: Vec<&str> = Vec::new();

    for entry in deny {
        if entry.contains('*') {
            glob_patterns.push(entry.as_str());
            continue;
        }
        let path = Path::new(entry);
        let Ok(lmeta) = std::fs::symlink_metadata(path) else {
            continue;
        };
        if is_host_read || lmeta.file_type().is_symlink() {
            // The host tree is mounted at /; resolve symlinks in parent
            // directories too (e.g. /var/run -> /run) and mount each target once.
            if let Ok(canon) = std::fs::canonicalize(path) {
                targets.insert(canon);
            }
        } else {
            targets.insert(path.to_path_buf());
        }
    }

    if !glob_patterns.is_empty() {
        let mut glob_strings: Vec<String> = glob_patterns.iter().map(|s| (*s).to_string()).collect();
        glob_strings.sort();
        let mut found = 0usize;
        for root in &policy.workspace_roots {
            if found >= MAX_GLOB_MASK_ENTRIES {
                break;
            }
            for path in cached_walk_glob_denies(Path::new(&root.path), &glob_strings) {
                if found >= MAX_GLOB_MASK_ENTRIES {
                    break;
                }
                if targets.insert(path) {
                    found += 1;
                }
            }
        }
    }

    let canonical_primary = mounted_alias
        .filter(|_| is_host_read)
        .and_then(|(primary, _)| std::fs::canonicalize(primary).ok());
    let mut sorted: Vec<PathBuf> = targets.into_iter().collect();
    sorted.sort_by_key(|p| p.as_os_str().len());

    for target in sorted {
        // Under ReadScope::Roots, only mask targets that actually live inside a mounted root.
        if !is_host_read && !path_inside_any_root(&target, policy) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&target) else {
            continue;
        };
        emit_deny_bind(cmd, &target, meta.is_dir());

        // Mirror any mask inside the primary workspace root onto the alias mountpoint
        // so `/workspace/.env` cannot bypass a mask placed on `<root>/.env`.
        if let Some((primary, alias)) = mounted_alias
            && let Ok(rel) = target.strip_prefix(primary).or_else(|err| {
                canonical_primary
                    .as_ref()
                    .map_or(Err(err), |root| target.strip_prefix(root))
            })
        {
            emit_deny_bind(cmd, &Path::new(alias).join(rel), meta.is_dir());
        }
    }
}

fn emit_deny_bind(cmd: &mut Command, target: &Path, is_dir: bool) {
    if is_dir {
        cmd.arg("--tmpfs")
            .arg(target)
            .arg("--remount-ro")
            .arg(target);
    } else {
        cmd.arg("--ro-bind").arg("/dev/null").arg(target);
    }
}

fn path_inside_any_root(target: &Path, policy: &EffectivePolicy) -> bool {
    let Some(t_str) = target.to_str() else {
        return false;
    };
    let check_roots = match &policy.policy.read {
        ReadScope::Host { .. } => return true,
        ReadScope::Roots { roots, .. } => roots,
    };
    check_roots.iter().chain(policy.policy.write_roots.iter()).any(|r| {
        t_str == r
            || t_str
                .strip_prefix(r.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

fn cached_walk_glob_denies(root: &Path, sorted_globs: &[String]) -> Vec<PathBuf> {
    let cache = GLOB_DENY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let root_mtime = std::fs::metadata(root).and_then(|m| m.modified()).ok();
    let key = (root.to_path_buf(), sorted_globs.to_vec());
    {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((inserted_at, cached_mtime, paths)) = guard.get(&key)
            && inserted_at.elapsed() < GLOB_CACHE_TTL
            && *cached_mtime == root_mtime
        {
            return paths.clone();
        }
    }

    let mut found = 0usize;
    let mut found_set = BTreeSet::new();
    walk_glob_denies(root, sorted_globs, 0, &mut found, &mut found_set);
    let results: Vec<PathBuf> = found_set.into_iter().collect();

    let now = Instant::now();
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, (inserted_at, _, _)| now.duration_since(*inserted_at) < GLOB_CACHE_TTL);
    if guard.len() >= GLOB_CACHE_MAX_ENTRIES
        && !guard.contains_key(&key)
        && let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, (inserted_at, _, _))| *inserted_at)
            .map(|(k, _)| k.clone())
    {
        guard.remove(&oldest_key);
    }
    guard.insert(key, (now, root_mtime, results.clone()));
    results
}

fn walk_glob_denies(
    dir: &Path,
    globs: &[String],
    depth: usize,
    found: &mut usize,
    out: &mut BTreeSet<PathBuf>,
) {
    if depth > MAX_GLOB_WALK_DEPTH || *found >= MAX_GLOB_MASK_ENTRIES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *found >= MAX_GLOB_MASK_ENTRIES {
            break;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if ft.is_dir() {
            if GLOB_SKIP_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            if let Some(p_str) = path.to_str()
                && is_path_denied(p_str, globs)
            {
                out.insert(path);
                *found += 1;
                continue;
            }
            walk_glob_denies(&path, globs, depth + 1, found, out);
        } else if let Some(p_str) = path.to_str()
            && is_path_denied(p_str, globs)
        {
            out.insert(path);
            *found += 1;
        }
    }
}

fn build_env_map(
    req: &ProcessRequest,
    policy: &EffectivePolicy,
    scratch: &ActorScratch,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    use kernel_environment::process_env::{baseline_env_name, explicit_env_name};

    match policy.policy.env {
        EnvPolicy::Inherit | EnvPolicy::Core => {
            // Inherit is retained for existing bindings but cannot import arbitrary
            // host values. Secrets must travel through a structured capability instead.
            env.extend(std::env::vars().filter(|(key, _)| baseline_env_name(key)));
            env.entry("PATH".into())
                .or_insert_with(|| DEFAULT_SAFE_PATH.to_string());
        }
        EnvPolicy::Clean => {
            env.insert("PATH".into(), DEFAULT_SAFE_PATH.to_string());
            env.insert(
                "HOME".into(),
                scratch.root.to_string_lossy().to_string(),
            );
        }
    }

    // Redirect temporary files to per-actor scratch when sandboxed.
    if policy.policy.sandbox == SandboxRequirement::Required {
        let tmp_str = "/tmp".to_string();
        env.insert("TMPDIR".into(), tmp_str.clone());
        env.insert("TMP".into(), tmp_str.clone());
        env.insert("TEMP".into(), tmp_str);

        if policy.policy.caches == CacheMode::Isolated {
            let cache_str = scratch.cache.to_string_lossy().to_string();
            env.insert("XDG_CACHE_HOME".into(), cache_str.clone());
            env.insert("npm_config_cache".into(), format!("{cache_str}/npm"));
            env.insert("PIP_CACHE_DIR".into(), format!("{cache_str}/pip"));
            env.insert("UV_CACHE_DIR".into(), format!("{cache_str}/uv"));
            env.insert("YARN_CACHE_FOLDER".into(), format!("{cache_str}/yarn"));
            env.insert("GOCACHE".into(), format!("{cache_str}/go-build"));
        }
    }

    for (k, v) in policy.env_vars.iter().chain(&req.env) {
        if explicit_env_name(k, policy.process_env_allowlist.as_deref()) {
            env.insert(k.clone(), v.clone());
        }
    }
    if let Some(allowed) = &policy.process_env_allowlist {
        env.retain(|key, _| allowed.contains(key));
    }

    env
}
