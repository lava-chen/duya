//! OS-enforced process sandboxing derived directly from an actor's `MountSpec` table (spec §8.8).
//!
//! On Linux, wraps commands in `bwrap` (bubblewrap) with isolated mount, PID, IPC,
//! UTS, and network namespaces, binding each `MountSpec` as `--ro-bind` or `--bind`
//! at its exact `virtual_path` so unmounted host directories do not exist inside the sandbox.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use tokio::process::Command;

use kernel_core::{normalize_virtual_path, resolve_mount};
use duya_protocol::{KernelError, KernelErrorCode, MountMode, MountSpec};

const DEFAULT_SAFE_PATH: &str = "/usr/local/bin:/usr/bin:/bin";

/// Name-service and runtime files that libc, test runners (e.g. Vitest binding
/// `localhost`), `git`, and `id` consult even when the network is isolated.
/// Without `hosts`/`nsswitch.conf`, `localhost` lookups fail inside the sandbox.
const LEGACY_ETC_FILES: &[&str] = &[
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SandboxMode {
    /// Require an OS sandbox (`bwrap` on Linux); fail closed if unavailable.
    Enforce,
    /// Use OS sandbox when available, falling back to `env_clear()` + `cwd` confinement.
    #[default]
    BestEffort,
    /// Explicit opt-out (trusted tests only).
    Disabled,
}

impl SandboxMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Enforce => "enforce",
            Self::BestEffort => "best_effort",
            Self::Disabled => "disabled",
        }
    }
}

pub fn find_bwrap_binary() -> Option<PathBuf> {
    for candidate in ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] {
        let p = Path::new(candidate);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub fn build_command(
    program: &str,
    args: &[String],
    mounts: &[MountSpec],
    virtual_cwd: &str,
    user_env: &BTreeMap<String, String>,
    env_allowlist: Option<&[String]>,
    allow_network: bool,
    mode: SandboxMode,
) -> Result<(Command, bool), KernelError> {
    let norm_cwd = normalize_virtual_path(virtual_cwd)?;
    // Verify virtual_cwd sits inside at least one mount.
    let (cwd_mount, cwd_rel) = resolve_mount(mounts, &norm_cwd, false)?;

    let use_bwrap = match mode {
        SandboxMode::Disabled => None,
        SandboxMode::BestEffort => {
            if cfg!(target_os = "linux") {
                find_bwrap_binary()
            } else {
                None
            }
        }
        SandboxMode::Enforce => {
            if cfg!(target_os = "linux") {
                let bin = find_bwrap_binary().ok_or_else(|| {
                    KernelError::new(
                        KernelErrorCode::DriverError,
                        "sandbox mode is 'enforce' but 'bwrap' binary was not found",
                    )
                })?;
                Some(bin)
            } else {
                return Err(KernelError::new(
                    KernelErrorCode::DriverError,
                    "OS sandbox enforcement is currently implemented for Linux (bwrap)",
                ));
            }
        }
    };

    if let Some(bwrap_path) = use_bwrap {
        let mut cmd = Command::new(bwrap_path);
        cmd.arg("--die-with-parent")
            // Detach from the controlling terminal so sandboxed code cannot inject
            // keystrokes into the parent TTY via TIOCSTI.
            .arg("--new-session")
            .arg("--unshare-pid")
            .arg("--unshare-ipc")
            .arg("--unshare-uts")
            .arg("--clearenv");
        if env_allowlist.is_none_or(|allowed| allowed.iter().any(|name| name == "PATH")) {
            cmd.arg("--setenv").arg("PATH").arg(DEFAULT_SAFE_PATH);
        }
        if env_allowlist.is_none_or(|allowed| allowed.iter().any(|name| name == "HOME")) {
            cmd.arg("--setenv").arg("HOME").arg("/tmp");
        }

        if !allow_network {
            cmd.arg("--unshare-net");
        }

        // Minimal read-only OS runtime bindings so standard executables can run.
        for sys_dir in ["/usr", "/bin", "/sbin", "/lib", "/lib64"] {
            if Path::new(sys_dir).exists() {
                cmd.arg("--ro-bind").arg(sys_dir).arg(sys_dir);
            }
        }
        for sys_file in LEGACY_ETC_FILES {
            if Path::new(sys_file).exists() {
                cmd.arg("--ro-bind").arg(sys_file).arg(sys_file);
            }
        }
        if allow_network && Path::new("/etc/resolv.conf").exists() {
            cmd.arg("--ro-bind")
                .arg("/etc/resolv.conf")
                .arg("/etc/resolv.conf");
        }

        cmd.arg("--proc")
            .arg("/proc")
            .arg("--dev")
            .arg("/dev")
            .arg("--tmpfs")
            .arg("/tmp");

        // Bind every actor MountSpec strictly at its virtual_path with matching ro/rw mode!
        // Sort by path depth so parent mounts precede nested sub-mounts.
        let mut sorted_mounts = mounts.to_vec();
        sorted_mounts.sort_by_key(|m| m.virtual_path.len());
        for m in &sorted_mounts {
            let vpath = normalize_virtual_path(&m.virtual_path)?;
            let bind_flag = match m.mode {
                MountMode::ReadOnly => "--ro-bind",
                MountMode::ReadWrite => "--bind",
            };
            cmd.arg(bind_flag).arg(&m.host_path).arg(&vpath);
        }

        for (k, v) in user_env {
            if !k.starts_with("DUYA_") && env_allowlist.is_none_or(|allowed| allowed.contains(k)) {
                cmd.arg("--setenv").arg(k).arg(v);
            }
        }

        cmd.arg("--chdir")
            .arg(&norm_cwd)
            .arg("--")
            .arg(program)
            .args(args)
            .env_clear();

        Ok((cmd, true))
    } else {
        // Fallback hygiene mode (`env_clear()` + resolved host cwd).
        let host_cwd = if cwd_rel.is_empty() {
            PathBuf::from(&cwd_mount.host_path)
        } else {
            PathBuf::from(&cwd_mount.host_path).join(cwd_rel)
        };
        let mut cmd = Command::new(program);
        cmd.args(args).current_dir(&host_cwd).env_clear();
        if env_allowlist.is_none_or(|allowed| allowed.iter().any(|name| name == "PATH")) {
            cmd.env("PATH", DEFAULT_SAFE_PATH);
        }
        for (k, v) in user_env {
            if !k.starts_with("DUYA_") && env_allowlist.is_none_or(|allowed| allowed.contains(k)) {
                cmd.env(k, v);
            }
        }
        Ok((cmd, false))
    }
}
