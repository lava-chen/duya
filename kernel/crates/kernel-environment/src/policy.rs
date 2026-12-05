//! Dynamic security policy compiler (RFC 0001 §3–§5, §7, §9).
//!
//! Compiles an actor's persisted `EnvironmentBinding` plus any active runtime
//! grant expansion into an `EffectivePolicy` snapshot on every invocation.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use duya_protocol::{
    CacheMode, CapabilityGrant, ChildMountSpec, EnvPolicy, EnvironmentBinding, GrantPolicy,
    KernelError, KernelErrorCode, MountMode, MountSpec, NetworkAccess, ReadScope,
    SandboxRequirement, SecurityPolicy, SecurityProfile, VisibleWorkspace, WorkspaceRoot,
};
use kernel_core::{canonicalize_json, normalize_virtual_path, sha256_hex};

/// Home-relative paths masked by default when using sensitive path exclusions.
const HOME_SENSITIVE_PATHS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".config/gcloud",
    ".kube",
    ".docker",
    ".netrc",
    ".git-credentials",
    ".config/gh",
    ".password-store",
    ".local/share/keyrings",
    ".mozilla",
    ".config/google-chrome",
    ".config/chromium",
    ".duya",
    ".cache/duya",
];

/// Absolute host paths masked by default because they expose privileged
/// local-socket daemons (docker, podman) that remain connectable even under
/// read-only bind mounts.
const SYSTEM_SENSITIVE_PATHS: &[&str] = &[
    "/run/docker.sock",
    "/var/run/docker.sock",
    "/run/podman",
];

/// Runtime context supplied by the host when compiling an `EffectivePolicy`.
#[derive(Debug, Clone, Default)]
pub struct CompileOptions {
    pub home_dir: Option<String>,
    pub uid: Option<u32>,
    /// Whether a runtime grant is permitted to lower `sandbox` to `Disabled`.
    pub allow_sandbox_bypass: bool,
}

impl CompileOptions {
    pub fn from_host_env(allow_sandbox_bypass: bool) -> Self {
        let home_dir = std::env::var("HOME").ok().filter(|s| s.starts_with('/'));
        let uid = current_uid();
        Self {
            home_dir,
            uid,
            allow_sandbox_bypass,
        }
    }
}

#[cfg(unix)]
fn current_uid() -> Option<u32> {
    // Parse `/proc/self/status` on Linux to avoid pulling `libc` into this crate.
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

/// Optional per-grant expansion stored under `grant.constraints.extra["environment"]`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyExpansion {
    #[serde(default)]
    pub read_roots: Vec<String>,
    #[serde(default)]
    pub write_roots: Vec<String>,
    #[serde(default)]
    pub network: Option<NetworkAccess>,
    #[serde(default)]
    pub sandbox: Option<SandboxRequirement>,
}

/// Per-invocation compiled security policy passed to an `Environment` backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectivePolicy {
    #[serde(default)]
    pub process_env_allowlist: Option<Vec<String>>,
    pub network_hosts: Option<Vec<String>>,
    pub profile: SecurityProfile,
    pub policy: SecurityPolicy,
    pub workspace_roots: Vec<WorkspaceRoot>,
    pub default_cwd: String,
    pub alias: Option<String>,
    pub env_vars: BTreeMap<String, String>,
    /// Short deterministic digest (`sha256` prefix of canonicalized policy) for audit logs.
    pub rev: String,
}

/// Returns the default sensitive paths to mask for the given `home_dir` and `uid`.
pub fn default_sensitive_deny_paths(home_dir: Option<&str>, uid: Option<u32>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(home) = home_dir {
        let trimmed = home.trim_end_matches('/');
        if !trimmed.is_empty() {
            for rel in HOME_SENSITIVE_PATHS {
                out.push(format!("{trimmed}/{rel}"));
            }
        }
    }
    for sys in SYSTEM_SENSITIVE_PATHS {
        out.push((*sys).to_string());
    }
    if let Some(uid) = uid {
        out.push(format!("/run/user/{uid}"));
    }
    out
}

fn expand_tilde(raw: &str, home_dir: Option<&str>) -> String {
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = home_dir
    {
        return format!("{}/{}", home.trim_end_matches('/'), rest);
    }
    if raw == "~"
        && let Some(home) = home_dir
    {
        return home.to_string();
    }
    raw.to_string()
}

fn normalize_abs_path(raw: &str, home_dir: Option<&str>) -> Result<String, KernelError> {
    let expanded = expand_tilde(raw, home_dir);
    normalize_virtual_path(&expanded)
}

/// Validates an `EnvironmentBinding` before persisting or executing.
pub fn validate_binding(binding: &EnvironmentBinding) -> Result<(), KernelError> {
    if binding.environment.id().trim().is_empty() {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "environment.id must not be empty",
        ));
    }
    if binding.workspace.roots.is_empty() {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "workspace.roots must contain at least one directory",
        ));
    }
    if binding.overrides.network == Some(NetworkAccess::Proxy)
        && (!binding.environment.has_local_workspace()
            || binding.overrides.network_hosts.as_ref().is_none_or(Vec::is_empty))
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "Proxy networking requires a local workspace and a non-empty domain allowlist",
        ));
    }
    if matches!(binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { .. })
        && (binding.workspace.roots.len() != 1
            || binding.workspace.alias.as_deref() != Some("/workspace")
            || binding.profile == SecurityProfile::Host
            || binding.overrides.network == Some(NetworkAccess::Allow)
            || !binding.overrides.read_roots.is_empty()
            || !binding.overrides.write_roots.is_empty()
            || !binding.overrides.env_vars.is_empty())
    {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "Managed execution requires a single isolated workspace and restricted networking",
        ));
    }
    if binding.profile == SecurityProfile::Host
        && (binding.overrides.network.is_some_and(|mode| mode != NetworkAccess::Allow)
            || binding.overrides.network_hosts.is_some())
    {
        return Err(KernelError::new(KernelErrorCode::InvalidArgument, "Restricted networking requires an OS sandbox"));
    }
    if let Some(hosts) = &binding.overrides.network_hosts {
        for host in hosts {
            let valid = host.len() <= 253 && host.contains('.')
                && host.rsplit('.').next().is_some_and(|tail| tail.bytes().any(|c| c.is_ascii_alphabetic()))
                && host.split('.').all(|label| {
                    !label.is_empty() && label.len() <= 63
                        && !label.starts_with('-') && !label.ends_with('-')
                        && label.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                });
            if !valid {
                return Err(KernelError::new(KernelErrorCode::InvalidArgument, "network_hosts requires exact DNS names"));
            }
        }
    }
    for root in &binding.workspace.roots {
        normalize_virtual_path(&root.path)?;
    }
    if let Some(cwd) = &binding.workspace.cwd {
        normalize_virtual_path(cwd)?;
    }
    if let Some(alias) = &binding.workspace.alias {
        let norm = normalize_virtual_path(alias)?;
        if norm == "/" {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "workspace.alias must not be '/'",
            ));
        }
    }
    Ok(())
}

/// Resolves a path coming from a harness against the workspace alias (e.g. `"/workspace/foo"`
/// -> `"/home/me/repo/foo"`) and normalizes it.
pub fn resolve_workspace_path(
    raw: &str,
    workspace_roots: &[WorkspaceRoot],
    alias: Option<&str>,
) -> Result<String, KernelError> {
    let norm = normalize_virtual_path(raw)?;
    if let Some(alias_raw) = alias
        && let Some(primary) = workspace_roots.first()
    {
        let alias_norm = normalize_virtual_path(alias_raw)?;
        let primary_norm = normalize_virtual_path(&primary.path)?;
        if norm == alias_norm {
            return Ok(primary_norm);
        }
        if let Some(rest) = norm.strip_prefix(&alias_norm)
            && let Some(sub) = rest.strip_prefix('/')
        {
            if primary_norm == "/" {
                return Ok(format!("/{sub}"));
            }
            return Ok(format!("{primary_norm}/{sub}"));
        }
    }
    Ok(norm)
}

/// Produces the harness-visible `VisibleWorkspace` projection returned by `bootstrap()`.
pub fn visible_workspace(
    binding: &EnvironmentBinding,
    opts: &CompileOptions,
) -> Result<VisibleWorkspace, KernelError> {
    let effective = compile_effective_policy(binding, None, opts)?;
    Ok(VisibleWorkspace {
        environment_id: binding.environment.id().to_string(),
        environment_kind: binding.environment.kind().to_string(),
        roots: effective.workspace_roots,
        cwd: effective.default_cwd,
        alias: effective.alias,
        profile: effective.profile,
        network: effective.policy.network,
    })
}

/// Compiles a fresh `EffectivePolicy` for a single resource invocation.
pub fn compile_effective_policy(
    binding: &EnvironmentBinding,
    matched_grant: Option<&CapabilityGrant>,
    opts: &CompileOptions,
) -> Result<EffectivePolicy, KernelError> {
    validate_binding(binding)?;

    let home = opts.home_dir.as_deref();
    let mut workspace_roots = Vec::with_capacity(binding.workspace.roots.len());
    for root in &binding.workspace.roots {
        workspace_roots.push(WorkspaceRoot {
            path: normalize_abs_path(&root.path, home)?,
            mode: root.mode,
        });
    }

    let alias = binding
        .workspace
        .alias
        .as_deref()
        .map(normalize_virtual_path)
        .transpose()?;

    let default_cwd = match &binding.workspace.cwd {
        Some(cwd) => resolve_workspace_path(cwd, &workspace_roots, alias.as_deref())?,
        None => workspace_roots[0].path.clone(),
    };

    // Base policy from SecurityProfile.
    let mut deny_set: BTreeSet<String> = BTreeSet::new();
    let mut write_set: BTreeSet<String> = BTreeSet::new();
    let mut read_roots_set: BTreeSet<String> = BTreeSet::new();

    let (mut is_host_read, mut network, mut sandbox, mut env_policy, mut caches) =
        match binding.profile {
            SecurityProfile::Host => (
                true,
                NetworkAccess::Allow,
                SandboxRequirement::Disabled,
                EnvPolicy::Inherit,
                CacheMode::Shared,
            ),
            SecurityProfile::Workspace => {
                for p in default_sensitive_deny_paths(home, opts.uid) {
                    deny_set.insert(p);
                }
                for r in &workspace_roots {
                    if r.mode == MountMode::ReadWrite {
                        write_set.insert(r.path.clone());
                    }
                }
                (
                    true,
                    NetworkAccess::Allow,
                    SandboxRequirement::Required,
                    EnvPolicy::Core,
                    CacheMode::Shared,
                )
            }
            SecurityProfile::ReadOnly => {
                for p in default_sensitive_deny_paths(home, opts.uid) {
                    deny_set.insert(p);
                }
                read_roots_set.extend(workspace_roots.iter().map(|root| root.path.clone()));
                (
                    false,
                    NetworkAccess::Deny,
                    SandboxRequirement::Required,
                    EnvPolicy::Clean,
                    CacheMode::Isolated,
                )
            }
            SecurityProfile::Strict => {
                for r in &workspace_roots {
                    read_roots_set.insert(r.path.clone());
                    if r.mode == MountMode::ReadWrite {
                        write_set.insert(r.path.clone());
                    }
                }
                (
                    false,
                    NetworkAccess::Deny,
                    SandboxRequirement::Required,
                    EnvPolicy::Clean,
                    CacheMode::Isolated,
                )
            }
        };

    // Apply session-level PolicyOverrides.
    if let Some(net) = binding.overrides.network {
        network = net;
    }
    if let Some(ep) = binding.overrides.env {
        env_policy = ep;
    }
    if let Some(cm) = binding.overrides.caches {
        caches = cm;
    }
    for p in &binding.overrides.read_roots {
        read_roots_set.insert(normalize_abs_path(p, home)?);
    }
    for p in &binding.overrides.write_roots {
        let norm = normalize_abs_path(p, home)?;
        write_set.insert(norm.clone());
        if !is_host_read {
            read_roots_set.insert(norm);
        }
    }
    for p in &binding.overrides.deny_read {
        let expanded = expand_tilde(p, home);
        if expanded.contains('*') {
            deny_set.insert(expanded);
        } else {
            deny_set.insert(normalize_virtual_path(&expanded)?);
        }
    }

    let managed = matches!(binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { .. });
    if managed {
        if matched_grant.is_some_and(|grant| grant.constraints.extra.get("environment").is_some()) {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "Managed container grants cannot override the execution policy",
            ));
        }
        is_host_read = false;
        network = binding.overrides.network.unwrap_or(NetworkAccess::Deny);
        env_policy = EnvPolicy::Clean;
        caches = CacheMode::Isolated;
        read_roots_set.extend(workspace_roots.iter().map(|root| root.path.clone()));
        deny_set.extend(["**/.git".into(), "**/.git/**".into()]);
    }

    // Apply runtime grant expansion if present on the matched grant.
    if let Some(grant) = matched_grant
        && grant.policy != GrantPolicy::Deny
        && let Some(raw_exp) = grant.constraints.extra.get("environment")
    {
        let exp: PolicyExpansion = serde_json::from_value(raw_exp.clone()).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid grant environment expansion: {e}"),
            )
        })?;
        for p in &exp.read_roots {
            read_roots_set.insert(normalize_abs_path(p, home)?);
        }
        for p in &exp.write_roots {
            let norm = normalize_abs_path(p, home)?;
            write_set.insert(norm.clone());
            if !is_host_read {
                read_roots_set.insert(norm);
            }
        }
        if let Some(net) = exp.network {
            network = net;
        }
        if let Some(req_sandbox) = exp.sandbox {
            if req_sandbox == SandboxRequirement::Disabled
                && sandbox == SandboxRequirement::Required
                && !opts.allow_sandbox_bypass
            {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "grant requested sandbox bypass, but kerneld was started without --allow-sandbox-bypass",
                ));
            }
            sandbox = req_sandbox;
            if sandbox == SandboxRequirement::Disabled {
                is_host_read = true;
            }
        }
    }

    if binding.overrides.network == Some(NetworkAccess::Proxy)
        && (network == NetworkAccess::Allow || sandbox == SandboxRequirement::Disabled)
    {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "A grant cannot bypass the environment egress broker",
        ));
    }
    if network == NetworkAccess::Proxy {
        if !binding.environment.has_local_workspace()
            || binding.overrides.network_hosts.as_ref().is_none_or(Vec::is_empty)
        {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "Proxy networking requires a local workspace and a non-empty domain allowlist",
            ));
        }
        // Filesystem sockets are outside a network namespace. Avoid exposing the
        // rest of the host filesystem to commands running with brokered egress.
        is_host_read = false;
        deny_set.extend(default_sensitive_deny_paths(home, opts.uid));
        read_roots_set.extend(workspace_roots.iter().map(|root| root.path.clone()));
        read_roots_set.extend(write_set.iter().cloned());
        env_policy = EnvPolicy::Clean;
        caches = CacheMode::Isolated;
    }

    // Ensure explicit write roots are never shadowed by default deny rules unless
    // the user explicitly listed them in overrides.deny_read.
    let explicit_denies: BTreeSet<String> = binding
        .overrides
        .deny_read
        .iter()
        .map(|p| expand_tilde(p, home))
        .collect();
    if managed
        && let Some(home) = home
    {
        let default_private_root = format!("{}/.duya", home.trim_end_matches('/'));
        if !explicit_denies.contains(&default_private_root) {
            // Only the dedicated workspace is mounted; do not mask it with
            // the parent directory's default host-wide exclusion.
            deny_set.remove(&default_private_root);
        }
    }
    if network != NetworkAccess::Proxy {
        deny_set.retain(|d| explicit_denies.contains(d) || !write_set.contains(d));
    }

    let deny: Vec<String> = deny_set.into_iter().collect();
    let read = if is_host_read {
        ReadScope::Host { deny }
    } else {
        ReadScope::Roots {
            roots: read_roots_set.into_iter().collect(),
            deny,
        }
    };

    let network_hosts = binding.overrides.network_hosts.as_ref().map(|hosts| {
        hosts.iter().map(|host| host.to_ascii_lowercase())
            .collect::<BTreeSet<_>>().into_iter().collect::<Vec<_>>()
    });
    if sandbox == SandboxRequirement::Disabled
        && (network != NetworkAccess::Allow || network_hosts.is_some())
    {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "Restricted networking requires an OS sandbox",
        ));
    }

    let policy = SecurityPolicy {
        read,
        write_roots: write_set.into_iter().collect(),
        network,
        sandbox,
        env: env_policy,
        caches,
    };

    let env_vars = binding.overrides.env_vars.clone();
    let process_env_allowlist = matched_grant.and_then(|grant| grant.constraints.allowed_env_vars.clone());
    let rev_input = serde_json::json!({
        "profile": binding.profile,
        "policy": &policy,
        "workspace_roots": &workspace_roots,
        "env_vars": &env_vars,
        "network_hosts": &network_hosts,
        "process_env_allowlist": &process_env_allowlist,
    });
    let canonical = canonicalize_json(&rev_input);
    let rev = sha256_hex(canonical.as_bytes())[..16].to_string();

    Ok(EffectivePolicy {
        process_env_allowlist,
        network_hosts,
        profile: binding.profile,
        policy,
        workspace_roots,
        default_cwd,
        alias,
        env_vars,
        rev,
    })
}

/// Compiles the identity-mapped `MountSpec` table that `/fs` enforces so `/fs`
/// and `/process` share the exact same compiled ACL.
pub fn compile_fs_mounts(effective: &EffectivePolicy) -> Vec<MountSpec> {
    let mut mounts: Vec<MountSpec> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    match &effective.policy.read {
        ReadScope::Host { .. } => {
            let root_mode = if effective.policy.sandbox == SandboxRequirement::Disabled {
                MountMode::ReadWrite
            } else {
                MountMode::ReadOnly
            };
            mounts.push(MountSpec {
                virtual_path: "/".into(),
                host_path: "/".into(),
                mode: root_mode,
            });
            seen.insert("/".into());
        }
        ReadScope::Roots { roots, .. } => {
            for r in roots {
                if seen.insert(r.clone()) {
                    mounts.push(MountSpec {
                        virtual_path: r.clone(),
                        host_path: r.clone(),
                        mode: MountMode::ReadOnly,
                    });
                }
            }
        }
    }

    for w in &effective.policy.write_roots {
        if let Some(existing) = mounts.iter_mut().find(|m| m.virtual_path == *w) {
            existing.mode = MountMode::ReadWrite;
        } else {
            mounts.push(MountSpec {
                virtual_path: w.clone(),
                host_path: w.clone(),
                mode: MountMode::ReadWrite,
            });
            seen.insert(w.clone());
        }
    }

    // Legacy alias (e.g. "/workspace") mapped to the primary root.
    if let Some(alias) = &effective.alias
        && let Some(primary) = effective.workspace_roots.first()
        && !seen.contains(alias)
    {
        let alias_mode = if effective.policy.sandbox == SandboxRequirement::Disabled
            || effective.policy.write_roots.contains(&primary.path)
        {
            MountMode::ReadWrite
        } else {
            MountMode::ReadOnly
        };
        mounts.push(MountSpec {
            virtual_path: alias.clone(),
            host_path: primary.path.clone(),
            mode: alias_mode,
        });
    }

    mounts
}

/// Returns `true` if `real_path` matches any entry in `deny` (either as an exact
/// path, a directory prefix, or a simple glob pattern such as `**/.env` or `*.pem`).
pub fn is_path_denied(real_path: &str, deny: &[String]) -> bool {
    let norm = real_path.trim_end_matches('/');
    let norm = if norm.is_empty() { "/" } else { norm };
    let file_name = norm.rsplit('/').next().unwrap_or("");

    for pattern in deny {
        if pattern.contains('*') {
            if glob_matches(pattern, norm, file_name) {
                return true;
            }
            continue;
        }
        let pat = pattern.trim_end_matches('/');
        if norm == pat
            || norm
                .strip_prefix(pat)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return true;
        }
    }
    false
}

fn glob_matches(pattern: &str, full_path: &str, file_name: &str) -> bool {
    if let Some(suffix) = pattern.strip_prefix("**/") {
        // Match against file_name or any trailing path segments.
        if !suffix.contains('/') {
            return wildcard_match(suffix, file_name);
        }
        return full_path
            .strip_prefix('/')
            .unwrap_or(full_path)
            .ends_with(suffix);
    }
    wildcard_match(pattern, full_path)
}

fn wildcard_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let (mut star_pi, mut star_ti) = (None, 0);

    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Attenuates a parent's workspace mounts and optional isolation profile.
/// Profile variants are not totally ordered: `Strict` can write the workspace,
/// and `Workspace` can read beyond it. Only allow transitions known to narrow
/// all physical dimensions.
pub fn attenuate_child_binding(
    parent: &EnvironmentBinding,
    child_mounts: &[ChildMountSpec],
    requested_profile: Option<SecurityProfile>,
) -> Result<EnvironmentBinding, KernelError> {
    let mut child = parent.clone();
    if let Some(profile) = requested_profile
        && profile != parent.profile
    {
        if (parent.profile, profile) != (SecurityProfile::Workspace, SecurityProfile::ReadOnly) {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "requested child security profile does not narrow the parent profile",
            ));
        }
        // Do not carry over capabilities that would defeat the inspect profile.
        // Keep explicit denials even when replacing the other overrides.
        child.profile = profile;
        child.overrides = duya_protocol::PolicyOverrides {
            network: Some(NetworkAccess::Deny),
            deny_read: parent.overrides.deny_read.clone(),
            env: Some(EnvPolicy::Clean),
            caches: Some(CacheMode::Isolated),
            ..Default::default()
        };
    }
    if child_mounts.is_empty() {
        return Ok(child);
    }
    let mut new_roots = Vec::with_capacity(child_mounts.len());
    for cm in child_mounts {
        let resolved = resolve_workspace_path(
            &cm.from_parent_path,
            &parent.workspace.roots,
            parent.workspace.alias.as_deref(),
        )?;
        let parent_root = parent
            .workspace
            .roots
            .iter()
            .find(|r| {
                resolved == r.path
                    || resolved
                        .strip_prefix(&r.path)
                        .is_some_and(|rest| rest.starts_with('/'))
            })
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("child mount {} escapes parent workspace roots", cm.from_parent_path),
                )
            })?;
        if cm.mode == MountMode::ReadWrite && parent_root.mode != MountMode::ReadWrite {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                format!("cannot widen read-only root {}", parent_root.path),
            ));
        }
        new_roots.push(WorkspaceRoot {
            path: resolved,
            mode: cm.mode,
        });
    }

    child.workspace.roots = new_roots;
    child.workspace.cwd = child.workspace.roots.first().map(|r| r.path.clone());
    Ok(child)
}

#[cfg(test)]
mod tests {
    use duya_protocol::{
        EnvironmentSpec, GrantConstraints, PolicyOverrides, WorkspaceSpec,
    };

    use super::*;

    fn sample_binding(profile: SecurityProfile) -> EnvironmentBinding {
        EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: "/home/dev/repo".into(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: Some("/workspace".into()),
            },
            profile,
            overrides: PolicyOverrides::default(),
        }
    }

    fn opts() -> CompileOptions {
        CompileOptions {
            home_dir: Some("/home/dev".into()),
            uid: Some(1000),
            allow_sandbox_bypass: false,
        }
    }

    #[test]
    fn workspace_profile_broad_reads_with_sensitive_denies_and_ws_writes() {
        let eff = compile_effective_policy(&sample_binding(SecurityProfile::Workspace), None, &opts())
            .unwrap();
        assert_eq!(eff.default_cwd, "/home/dev/repo");
        assert_eq!(eff.policy.sandbox, SandboxRequirement::Required);
        assert_eq!(eff.policy.network, NetworkAccess::Allow);
        assert_eq!(eff.policy.write_roots, vec!["/home/dev/repo"]);
        match &eff.policy.read {
            ReadScope::Host { deny } => {
                assert!(deny.contains(&"/home/dev/.ssh".to_string()));
                assert!(deny.contains(&"/run/user/1000".to_string()));
                assert!(deny.contains(&"/run/docker.sock".to_string()));
            }
            _ => panic!("expected Host read scope"),
        }
    }

    #[test]
    fn read_only_network_denied_by_default_but_explicit_override_is_preserved() {
        let mut binding = sample_binding(SecurityProfile::ReadOnly);
        let policy = compile_effective_policy(&binding, None, &opts()).unwrap();
        assert_eq!(policy.policy.network, NetworkAccess::Deny);
        assert!(policy.policy.write_roots.is_empty());
        assert_eq!(policy.policy.sandbox, SandboxRequirement::Required);
        assert!(matches!(
            &policy.policy.read,
            ReadScope::Roots { roots, .. } if roots == &["/home/dev/repo"]
        ));
        assert_eq!(policy.policy.env, EnvPolicy::Clean);

        binding.overrides.network = Some(NetworkAccess::Allow);
        let policy = compile_effective_policy(&binding, None, &opts()).unwrap();
        assert_eq!(policy.policy.network, NetworkAccess::Allow);
        assert!(policy.policy.write_roots.is_empty());
        assert_eq!(policy.policy.sandbox, SandboxRequirement::Required);
    }

    #[test]
    fn child_can_narrow_workspace_to_inspect_without_inherited_overrides() {
        let mut parent = sample_binding(SecurityProfile::Workspace);
        parent.overrides.network = Some(NetworkAccess::Allow);
        parent.overrides.write_roots = vec!["/tmp/extra-write".into()];
        parent.overrides.read_roots = vec!["/tmp/extra-read".into()];
        parent.overrides.env_vars.insert("EXTRA".into(), "1".into());
        parent.overrides.deny_read = vec!["**/.env".into()];
        let child = attenuate_child_binding(&parent, &[], Some(SecurityProfile::ReadOnly))
            .expect("workspace can narrow to read-only");
        assert_eq!(child.environment, parent.environment);
        assert_eq!(child.workspace, parent.workspace);
        assert!(child.overrides.read_roots.is_empty());
        assert!(child.overrides.env_vars.is_empty());
        let effective = compile_effective_policy(&child, None, &opts()).unwrap();
        assert_eq!(effective.policy.network, NetworkAccess::Deny);
        assert!(effective.policy.write_roots.is_empty());
        assert!(is_path_denied("/home/dev/repo/.env", effective.policy.read.deny()));
        assert!(matches!(&effective.policy.read, ReadScope::Roots { roots, .. }
            if roots == &["/home/dev/repo"]));
        assert_eq!(
            attenuate_child_binding(&child, &[], Some(SecurityProfile::Workspace))
                .unwrap_err().code,
            KernelErrorCode::CapabilityDenied
        );
        assert!(
            attenuate_child_binding(&child, &[], Some(SecurityProfile::Strict)).is_err(),
            "strict can write a workspace and is not a subset of inspect"
        );
        assert_eq!(attenuate_child_binding(&parent, &[], None).unwrap(), parent);
    }

    #[test]
    fn restricted_parents_cannot_delegate_an_unsandboxed_host_profile() {
        for profile in [SecurityProfile::Workspace, SecurityProfile::ReadOnly, SecurityProfile::Strict] {
            let parent = sample_binding(profile);
            let error = attenuate_child_binding(&parent, &[], Some(SecurityProfile::Host)).unwrap_err();
            assert_eq!(error.code, KernelErrorCode::CapabilityDenied);
        }
    }

    #[test]
    fn strict_profile_limits_reads_and_denies_network() {
        let eff =
            compile_effective_policy(&sample_binding(SecurityProfile::Strict), None, &opts())
                .unwrap();
        assert_eq!(eff.policy.network, NetworkAccess::Deny);
        assert_eq!(eff.policy.caches, CacheMode::Isolated);
        match &eff.policy.read {
            ReadScope::Roots { roots, .. } => assert_eq!(roots, &vec!["/home/dev/repo"]),
            _ => panic!("expected Roots read scope"),
        }
    }

    #[test]
    fn proxy_requires_allowlist_and_cannot_become_direct_networking() {
        let mut binding = sample_binding(SecurityProfile::Workspace);
        binding.overrides.network = Some(NetworkAccess::Proxy);
        assert!(compile_effective_policy(&binding, None, &opts()).is_err());

        binding.overrides.network_hosts = Some(vec!["registry.npmjs.org".into()]);
        let effective = compile_effective_policy(&binding, None, &opts()).unwrap();
        assert_eq!(effective.policy.network, NetworkAccess::Proxy);
        assert_eq!(effective.policy.env, EnvPolicy::Clean);
        assert_eq!(effective.policy.caches, CacheMode::Isolated);
        assert!(matches!(effective.policy.read, ReadScope::Roots { .. }));

        let grant = CapabilityGrant {
            grant_id: "g".into(), actor_id: "a".into(), resource_pattern: "/process".into(),
            actions: vec!["run".into()], policy: GrantPolicy::Allow,
            constraints: GrantConstraints {
                extra: serde_json::json!({ "environment": { "network": "allow" } }),
                ..Default::default()
            },
            expires_at_ms: None, revoked_at_ms: None, created_at_ms: 0,
        };
        assert_eq!(
            compile_effective_policy(&binding, Some(&grant), &opts()).unwrap_err().code,
            KernelErrorCode::CapabilityDenied
        );
    }

    #[test]
    fn runtime_grant_expansion_adds_roots_and_blocks_unauthorized_bypass() {
        let binding = sample_binding(SecurityProfile::Strict);
        let grant = CapabilityGrant {
            grant_id: "g1".into(),
            actor_id: "a1".into(),
            resource_pattern: "/process".into(),
            actions: vec!["run".into()],
            policy: GrantPolicy::Allow,
            constraints: GrantConstraints {
                extra: serde_json::json!({
                    "environment": {
                        "read_roots": ["/data/papers"],
                        "write_roots": ["/tmp/out"],
                        "network": "allow"
                    }
                }),
                ..Default::default()
            },
            expires_at_ms: None,
            revoked_at_ms: None,
            created_at_ms: 0,
        };
        let eff = compile_effective_policy(&binding, Some(&grant), &opts()).unwrap();
        assert_eq!(eff.policy.network, NetworkAccess::Allow);
        assert!(eff.policy.write_roots.contains(&"/tmp/out".to_string()));
        match &eff.policy.read {
            ReadScope::Roots { roots, .. } => {
                assert!(roots.contains(&"/data/papers".to_string()));
                assert!(roots.contains(&"/tmp/out".to_string()));
            }
            _ => panic!("expected Roots"),
        }

        // Sandbox bypass grant must fail closed when allow_sandbox_bypass == false.
        let mut bypass_grant = grant.clone();
        bypass_grant.constraints.extra = serde_json::json!({
            "environment": { "sandbox": "disabled" }
        });
        let err = compile_effective_policy(&binding, Some(&bypass_grant), &opts()).unwrap_err();
        assert_eq!(err.code, KernelErrorCode::CapabilityDenied);

        let mut allow_opts = opts();
        allow_opts.allow_sandbox_bypass = true;
        let err = compile_effective_policy(&binding, Some(&bypass_grant), &allow_opts).unwrap_err();
        assert_eq!(err.code, KernelErrorCode::InvalidArgument);

        bypass_grant.constraints.extra = serde_json::json!({
            "environment": { "sandbox": "disabled", "network": "allow" }
        });
        let bypassed =
            compile_effective_policy(&binding, Some(&bypass_grant), &allow_opts).unwrap();
        assert_eq!(bypassed.policy.sandbox, SandboxRequirement::Disabled);
    }

    #[test]
    fn path_deny_matcher_handles_prefixes_and_globs() {
        let denies = vec![
            "/home/dev/.ssh".to_string(),
            "**/.env".to_string(),
            "**/.env.*".to_string(),
        ];
        assert!(is_path_denied("/home/dev/.ssh", &denies));
        assert!(is_path_denied("/home/dev/.ssh/id_ed25519", &denies));
        assert!(!is_path_denied("/home/dev/.ssh_backup/file", &denies));
        assert!(is_path_denied("/home/dev/repo/.env", &denies));
        assert!(is_path_denied("/home/dev/repo/apps/web/.env.local", &denies));
        assert!(!is_path_denied("/home/dev/repo/src/env.ts", &denies));
    }

    #[test]
    fn workspace_alias_resolves_to_primary_root() {
        let roots = vec![WorkspaceRoot {
            path: "/home/dev/repo".into(),
            mode: MountMode::ReadWrite,
        }];
        assert_eq!(
            resolve_workspace_path("/workspace", &roots, Some("/workspace")).unwrap(),
            "/home/dev/repo"
        );
        assert_eq!(
            resolve_workspace_path("/workspace/src/main.rs", &roots, Some("/workspace")).unwrap(),
            "/home/dev/repo/src/main.rs"
        );
        assert_eq!(
            resolve_workspace_path("/home/dev/repo/README.md", &roots, Some("/workspace")).unwrap(),
            "/home/dev/repo/README.md"
        );
    }
}
