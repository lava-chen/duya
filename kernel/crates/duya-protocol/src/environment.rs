//! Environment-first execution binding (RFC 0001).
//!
//! An actor binds to an `Environment` (where it runs), a `Workspace` (which
//! directories it works in), and a `SecurityProfile` (declarative OS policy).
//! These types are deliberately backend-neutral: no bind-mount, Seatbelt, or
//! AppContainer concepts leak into the protocol; each sandbox backend compiles
//! `SecurityPolicy` on its own.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::actor::MountMode;

/// Identifier of the implicit local machine environment.
pub const DEFAULT_LOCAL_ENVIRONMENT_ID: &str = "local:default";

fn default_local_id() -> String {
    DEFAULT_LOCAL_ENVIRONMENT_ID.to_string()
}

fn default_read_write() -> MountMode {
    MountMode::ReadWrite
}

/// Where an actor's `/fs` and `/process` resources physically live.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EnvironmentSpec {
    /// The machine running `duya-kerneld`.
    Local {
        #[serde(default = "default_local_id")]
        id: String,
    },
    /// Remote host reached through a kernel-spawned environment worker (reserved).
    Ssh {
        id: String,
        host: String,
        #[serde(default)]
        user: Option<String>,
        #[serde(default)]
        port: Option<u16>,
    },
    /// Container instance (`docker`, `podman`, ...) (reserved).
    Container {
        id: String,
        runtime: String,
        target: String,
    },
    /// On-demand container confined to a dedicated local project snapshot.
    ManagedContainer {
        id: String,
        runtime: String,
        image: String,
    },
}

impl EnvironmentSpec {
    pub fn local() -> Self {
        Self::Local {
            id: default_local_id(),
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Self::Local { id } | Self::Ssh { id, .. } | Self::Container { id, .. }
            | Self::ManagedContainer { id, .. } => id,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Local { .. } => "local",
            Self::Ssh { .. } => "ssh",
            Self::Container { .. } => "container",
            Self::ManagedContainer { .. } => "managed_container",
        }
    }

    /// Whether the kernel itself can access this environment's workspace.
    pub fn has_local_workspace(&self) -> bool {
        matches!(self, Self::Local { .. } | Self::ManagedContainer { .. })
    }

}

/// One working directory inside the environment, addressed by its real path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct WorkspaceRoot {
    pub path: String,
    #[serde(default = "default_read_write")]
    pub mode: MountMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct WorkspaceSpec {
    /// Absolute environment paths, mapped by identity (no virtual remapping).
    pub roots: Vec<WorkspaceRoot>,
    /// Default working directory; falls back to the first root.
    #[serde(default)]
    pub cwd: Option<String>,
    /// Legacy virtual alias (e.g. `"/workspace"`) for harnesses that still
    /// hard-code it. Bound to the first root; scheduled for removal.
    #[serde(default)]
    pub alias: Option<String>,
}

/// Base security profile; ordered from least to most restrictive.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize, JsonSchema, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum SecurityProfile {
    /// No OS sandbox; host user permissions. Approvals still apply.
    Host,
    /// Broad read with sensitive paths masked; writes limited to workspace.
    #[default]
    Workspace,
    /// Broad read with sensitive paths masked; writes limited to scratch.
    ReadOnly,
    /// Read/write limited to the workspace plus OS runtime; network denied.
    Strict,
}

impl SecurityProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Workspace => "workspace",
            Self::ReadOnly => "read_only",
            Self::Strict => "strict",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum NetworkAccess {
    Allow,
    Deny,
    /// No direct network access; outbound HTTP uses an isolated broker.
    Proxy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SandboxRequirement {
    /// An OS sandbox must enforce the policy; fail closed when unavailable.
    Required,
    /// Run with host user permissions.
    Disabled,
}

/// Which variables of the kernel's own environment reach child processes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum EnvPolicy {
    /// Everything except credential-like variables.
    Inherit,
    /// A curated toolchain/locale allowlist.
    Core,
    /// Only `PATH`, `HOME`, and scratch redirections.
    Clean,
}

/// How toolchain caches (`~/.cache`, `~/.npm`, `~/.cargo/registry`, ...) are handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum CacheMode {
    /// Existing host caches are writable.
    Shared,
    /// Cache variables are redirected to per-actor scratch.
    Isolated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ReadScope {
    /// Whole environment readable except `deny` paths/patterns.
    Host {
        #[serde(default)]
        deny: Vec<String>,
    },
    /// Only `roots` (plus the OS runtime needed to execute programs) readable.
    Roots {
        roots: Vec<String>,
        #[serde(default)]
        deny: Vec<String>,
    },
}

impl ReadScope {
    pub fn deny(&self) -> &[String] {
        match self {
            Self::Host { deny } | Self::Roots { deny, .. } => deny,
        }
    }
}

/// Declarative, backend-neutral OS policy compiled by each sandbox backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SecurityPolicy {
    pub read: ReadScope,
    pub write_roots: Vec<String>,
    pub network: NetworkAccess,
    pub sandbox: SandboxRequirement,
    pub env: EnvPolicy,
    pub caches: CacheMode,
}

/// Session-level, control-plane adjustments layered over the base profile.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PolicyOverrides {
    #[serde(default)]
    pub network: Option<NetworkAccess>,
    #[serde(default)]
    pub read_roots: Vec<String>,
    #[serde(default)]
    pub write_roots: Vec<String>,
    #[serde(default)]
    pub deny_read: Vec<String>,
    #[serde(default)]
    pub env: Option<EnvPolicy>,
    #[serde(default)]
    pub caches: Option<CacheMode>,
    /// Extra variables injected into every child process.
    #[serde(default)]
    pub env_vars: BTreeMap<String, String>,
    // Direct process networking stays isolated when a destination list is present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub network_hosts: Option<Vec<String>>,
}

/// Persisted actor binding (`actors.environment_json`). Runtime handles are
/// never persisted; the kernel re-opens the environment from this spec.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct EnvironmentBinding {
    pub environment: EnvironmentSpec,
    pub workspace: WorkspaceSpec,
    #[serde(default)]
    pub profile: SecurityProfile,
    #[serde(default)]
    pub overrides: PolicyOverrides,
}

/// Harness-visible projection of the binding returned by `bootstrap()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct VisibleWorkspace {
    pub environment_id: String,
    pub environment_kind: String,
    pub roots: Vec<WorkspaceRoot>,
    pub cwd: String,
    pub alias: Option<String>,
    pub profile: SecurityProfile,
    pub network: NetworkAccess,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binding_defaults_to_workspace_profile_and_local_id() {
        let raw = serde_json::json!({
            "environment": { "kind": "local" },
            "workspace": { "roots": [{ "path": "/home/me/repo" }] }
        });
        let b: EnvironmentBinding = serde_json::from_value(raw).unwrap();
        assert_eq!(b.profile, SecurityProfile::Workspace);
        assert_eq!(b.environment.id(), DEFAULT_LOCAL_ENVIRONMENT_ID);
        assert_eq!(b.workspace.roots[0].mode, MountMode::ReadWrite);
    }

    #[test]
    fn profiles_order_by_restrictiveness() {
        assert!(SecurityProfile::Host < SecurityProfile::Workspace);
        assert!(SecurityProfile::Workspace < SecurityProfile::ReadOnly);
        assert!(SecurityProfile::ReadOnly < SecurityProfile::Strict);
    }
}
