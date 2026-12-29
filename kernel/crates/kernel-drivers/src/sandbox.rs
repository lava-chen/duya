//! OS-enforced process sandboxing derived directly from an actor's `MountSpec` table (spec §8.8).
//!
//! On Linux, wraps commands in `bwrap` (bubblewrap) with isolated mount, PID, IPC,
//! UTS, and network namespaces, binding each `MountSpec` as `--ro-bind` or `--bind`
//! at its exact `virtual_path` so unmounted host directories do not exist inside the sandbox.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use tokio::process::Command;

use kernel_core::{normalize_virtual_path, resolve_mount};
use kernel_environment::process_env::explicit_env_name;
use duya_protocol::{KernelError, KernelErrorCode, MountMode, MountSpec};

const DEFAULT_SAFE_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
const SEATBELT_BINARY: &str = "/usr/bin/sandbox-exec";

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

/// Returns the active OS sandbox backend identifier for `mode` on this host.
pub fn active_backend_name(mode: SandboxMode) -> &'static str {
    if mode == SandboxMode::Disabled {
        return "none";
    }
    if cfg!(target_os = "linux") {
        if find_bwrap_binary().is_some() {
            "bwrap"
        } else {
            "none"
        }
    } else if cfg!(target_os = "macos") {
        if Path::new(SEATBELT_BINARY).is_file() {
            "seatbelt"
        } else {
            "none"
        }
    } else {
        "none"
    }
}

/// Normalizes and escapes a host path for use inside an SBPL double-quoted string literal.
fn escape_sbpl_string(raw: &str) -> Result<String, KernelError> {
    if raw.is_empty() {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "seatbelt mount path must not be empty",
        ));
    }
    if raw.chars().any(char::is_control) {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "seatbelt mount path must not contain control characters",
        ));
    }
    let trimmed = if raw == "/" {
        raw
    } else {
        let t = raw.trim_end_matches('/');
        if t.is_empty() { "/" } else { t }
    };
    let mut escaped = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            _ => escaped.push(ch),
        }
    }
    Ok(escaped)
}

/// Generates a macOS Seatbelt (SBPL) sandbox profile derived from `mounts` and `allow_network`.
///
/// Compiled on all platforms so profile generation and escaping rules can be unit-tested
/// outside macOS.
pub fn build_seatbelt_profile(
    mounts: &[MountSpec],
    allow_network: bool,
) -> Result<String, KernelError> {
    let mut profile = String::from(
        "(version 1)\n\
         (deny default)\n\
         (allow process-exec process-fork)\n\
         (allow sysctl-read)\n\
         (allow mach-lookup)\n\
         (allow file-read*\n\
           (subpath \"/usr\")\n\
           (subpath \"/bin\")\n\
           (subpath \"/sbin\")\n\
           (subpath \"/System\")\n\
           (subpath \"/Library\")\n\
           (subpath \"/private/etc\")\n\
           (subpath \"/etc\")\n\
           (subpath \"/dev\")\n\
           (subpath \"/var\")\n\
           (subpath \"/private/var/folders\"))\n\
         (allow file-read* file-write*\n\
           (subpath \"/tmp\")\n\
           (subpath \"/private/tmp\"))\n",
    );

    let mut sorted_mounts = mounts.to_vec();
    sorted_mounts.sort_by_key(|m| m.host_path.len());
    for m in &sorted_mounts {
        let escaped = escape_sbpl_string(&m.host_path)?;
        match m.mode {
            MountMode::ReadOnly => {
                profile.push_str(&format!("(allow file-read* (subpath \"{escaped}\"))\n"));
            }
            MountMode::ReadWrite => {
                profile.push_str(&format!(
                    "(allow file-read* file-write* (subpath \"{escaped}\"))\n"
                ));
            }
        }
    }

    if allow_network {
        profile.push_str("(allow network*)\n");
    } else {
        profile.push_str("(deny network*)\n");
    }

    Ok(profile)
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
    let resolve_host_cwd = || {
        if cwd_rel.is_empty() {
            PathBuf::from(&cwd_mount.host_path)
        } else {
            PathBuf::from(&cwd_mount.host_path).join(cwd_rel)
        }
    };

    #[cfg(target_os = "macos")]
    {
        let use_seatbelt = match mode {
            SandboxMode::Disabled => false,
            SandboxMode::BestEffort => Path::new(SEATBELT_BINARY).is_file(),
            SandboxMode::Enforce => {
                if !Path::new(SEATBELT_BINARY).is_file() {
                    return Err(KernelError::new(
                        KernelErrorCode::DriverError,
                        "sandbox mode is 'enforce' but '/usr/bin/sandbox-exec' was not found",
                    ));
                }
                true
            }
        };
        if use_seatbelt {
            let profile = build_seatbelt_profile(mounts, allow_network)?;
            let mut cmd = Command::new(SEATBELT_BINARY);
            cmd.arg("-p")
                .arg(profile)
                .arg("--")
                .arg(program)
                .args(args)
                .current_dir(resolve_host_cwd())
                .env_clear();
            if env_allowlist.is_none_or(|allowed| allowed.iter().any(|name| name == "PATH")) {
                cmd.env("PATH", DEFAULT_SAFE_PATH);
            }
            for (k, v) in user_env {
                if explicit_env_name(k, env_allowlist) {
                    cmd.env(k, v);
                }
            }
            return Ok((cmd, true));
        }
    }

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
                    "OS sandbox enforcement is currently implemented for Linux (bwrap) and macOS (seatbelt)",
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
            if explicit_env_name(k, env_allowlist) {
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
        let host_cwd = resolve_host_cwd();
        let mut cmd = Command::new(program);
        cmd.args(args).current_dir(&host_cwd).env_clear();
        if env_allowlist.is_none_or(|allowed| allowed.iter().any(|name| name == "PATH")) {
            cmd.env("PATH", DEFAULT_SAFE_PATH);
        }
        for (k, v) in user_env {
            if explicit_env_name(k, env_allowlist) {
                cmd.env(k, v);
            }
        }
        Ok((cmd, false))
    }
}

#[cfg(test)]
mod tests {
    use super::{SandboxMode, active_backend_name, build_seatbelt_profile, find_bwrap_binary};
    use duya_protocol::{MountMode, MountSpec};

    fn mount(host_path: &str, virtual_path: &str, mode: MountMode) -> MountSpec {
        MountSpec {
            host_path: host_path.to_string(),
            virtual_path: virtual_path.to_string(),
            mode,
        }
    }

    #[test]
    fn seatbelt_profile_emits_mount_modes_and_network_policy() {
        let mounts = vec![
            mount("/work/ro/", "/ro", MountMode::ReadOnly),
            mount("/work/rw", "/rw", MountMode::ReadWrite),
        ];

        let denied = build_seatbelt_profile(&mounts, false).unwrap();
        assert!(denied.contains("(version 1)"));
        assert!(denied.contains("(deny default)"));
        assert!(denied.contains("(allow process-exec process-fork)"));
        assert!(denied.contains("(allow sysctl-read)"));
        assert!(denied.contains("(allow mach-lookup)"));
        assert!(denied.contains("(subpath \"/tmp\")"));
        assert!(denied.contains("(subpath \"/private/tmp\")"));
        assert!(denied.contains("(allow file-read* (subpath \"/work/ro\"))"));
        assert!(denied.contains("(allow file-read* file-write* (subpath \"/work/rw\"))"));
        assert!(denied.contains("(deny network*)"));
        assert!(!denied.contains("(allow network*)"));

        let allowed = build_seatbelt_profile(&mounts, true).unwrap();
        assert!(allowed.contains("(allow network*)"));
        assert!(!allowed.contains("(deny network*)"));
    }

    #[test]
    fn seatbelt_profile_escapes_special_chars_and_rejects_control_chars() {
        let mounts = vec![mount(
            "/work/a\"b\\c",
            "/workspace",
            MountMode::ReadOnly,
        )];
        let profile = build_seatbelt_profile(&mounts, false).unwrap();
        assert!(profile.contains("(allow file-read* (subpath \"/work/a\\\"b\\\\c\"))"));

        for bad in ["/work/bad\npath", "/work/bad\rpath", "/work/bad\0path", ""] {
            let err = build_seatbelt_profile(&[mount(bad, "/workspace", MountMode::ReadOnly)], false);
            assert!(err.is_err(), "expected error for path {bad:?}");
        }
    }

    #[test]
    fn active_backend_name_matches_mode_and_host() {
        assert_eq!(active_backend_name(SandboxMode::Disabled), "none");
        let expected = if cfg!(target_os = "linux") {
            if find_bwrap_binary().is_some() {
                "bwrap"
            } else {
                "none"
            }
        } else if cfg!(target_os = "macos") {
            if std::path::Path::new("/usr/bin/sandbox-exec").is_file() {
                "seatbelt"
            } else {
                "none"
            }
        } else {
            "none"
        };
        assert_eq!(active_backend_name(SandboxMode::BestEffort), expected);
        assert_eq!(active_backend_name(SandboxMode::Enforce), expected);
    }
}
