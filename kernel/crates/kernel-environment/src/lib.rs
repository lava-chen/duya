//! Environment-first execution traits and dynamic security policy compiler (RFC 0001).
//!
//! The platform-neutral core defines the async `Environment` and
//! `EnvironmentProvider` contracts (suitable for both local and remote RPC
//! workers) and compiles declarative `EnvironmentBinding` + runtime `Grant`
//! expansions into per-invocation `EffectivePolicy` snapshots.

pub mod policy;
pub mod process_env;
pub mod process_output;
pub mod traits;
pub mod trusted_config;

pub use policy::{
    CompileOptions, EffectivePolicy, PolicyExpansion, attenuate_child_binding,
    compile_effective_policy, compile_fs_mounts, default_sensitive_deny_paths, is_path_denied,
    resolve_workspace_path, validate_binding, visible_workspace,
};
pub use traits::{
    BackendSupport, BoxFuture, Environment, EnvironmentCapabilities, EnvironmentProvider,
    EnvironmentRegistry, ProcessIo, ProcessOutcome, ProcessOutputObserver, ProcessRequest,
    ProcessSandboxInfo, SandboxBackend,
};
