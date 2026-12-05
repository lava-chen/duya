//! Read-only workspace browsing for clients on the authenticated local endpoint.

use duya_protocol::{
    FsReadResult, JsonValue, KernelError, KernelErrorCode, MountMode, MountSpec, ReadScope,
};
use kernel_drivers::DispatchContext;
use kernel_environment::compile_effective_policy;
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::KernelHost;

#[derive(Deserialize)]
struct Request {
    actor_id: String,
    path: String,
    cursor: Option<String>,
}

pub(crate) async fn read(
    host: &KernelHost,
    list: bool,
    payload: JsonValue,
) -> Result<JsonValue, KernelError> {
    let invalid = |message| KernelError::new(KernelErrorCode::InvalidArgument, message);
    let request: Request =
        serde_json::from_value(payload).map_err(|_| invalid("Invalid workspace file request"))?;
    if request.path.len() > 4096
        || request.path.contains(['\\', '\0'])
        || (!request.path.is_empty()
            && request
                .path
                .split('/')
                .any(|part| matches!(part, "" | "." | "..")))
        || (!list && request.path.is_empty())
        || request
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.len() > 4096)
    {
        return Err(invalid("Expected a relative workspace path"));
    }

    let actor = host.storage.get_actor(&request.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            "Workspace actor does not exist",
        )
    })?;
    // Rebuild the scope on each request from the current actor, never from a browser path.
    let remote = actor
        .environment
        .as_ref()
        .filter(|binding| !binding.environment.has_local_workspace());
    let (root, effective_policy) = if let Some(binding) = &actor.environment {
        if remote.is_some() {
            let root = binding
                .workspace
                .roots
                .first()
                .ok_or_else(|| invalid("Actor has no workspace root"))?;
            (kernel_core::normalize_virtual_path(&root.path)?, None)
        } else {
            #[cfg(target_os = "linux")]
            if matches!(binding.environment, duya_protocol::EnvironmentSpec::ManagedContainer { .. }) {
                kernel_env_local::managed_container::validate_workspace(&binding.workspace.roots[0].path)?;
            }
            let mut policy = compile_effective_policy(binding, None, &host.compile_opts)?;
            let root = policy.workspace_roots[0].path.clone();
            policy.policy.read = ReadScope::Roots {
                roots: vec![root.clone()],
                deny: policy.policy.read.deny().to_vec(),
            };
            policy.policy.write_roots.clear();
            policy.alias = None;
            (root, Some(policy))
        }
    } else {
        let mount = actor
            .mounts
            .iter()
            .find(|mount| mount.virtual_path == "/workspace")
            .or_else(|| actor.mounts.first())
            .ok_or_else(|| invalid("Actor has no mounted workspace"))?;
        (mount.host_path.clone(), None)
    };
    let path = if request.path.is_empty() {
        root.clone()
    } else {
        format!("{}/{}", root.trim_end_matches('/'), request.path)
    };
    let context = DispatchContext {
        actor_id: request.actor_id,
        call_id: String::new(),
        mounts: vec![MountSpec {
            virtual_path: root.clone(),
            host_path: root,
            mode: MountMode::ReadOnly,
        }],
        stream: false,
        timeout_ms: None,
        cancel: CancellationToken::new(),
        delta_tx: None,
        allow_private_ips: false,
        max_response_bytes: None,
        process_env_allowlist: None,
        environment: None,
        effective_policy,
    };
    let (action, args) = if list {
        (
            "readdir",
            json!({ "path": path, "cursor": request.cursor, "limit": 256 }),
        )
    } else {
        ("read", json!({ "path": path, "encoding": "utf8" }))
    };
    let result = if let Some(binding) = remote {
        crate::remote_environment::invoke(binding, None, "/fs", action, args, &context, true)
            .await?
    } else {
        host.drivers.fs.invoke(action, args, &context).await?
    };
    if list {
        return Ok(result.output);
    }
    let file: FsReadResult = serde_json::from_value(result.output).map_err(|_| {
        KernelError::new(
            KernelErrorCode::InternalError,
            "Invalid workspace file response",
        )
    })?;
    if !file.eof || file.encoding != duya_protocol::FileEncoding::Utf8 || file.data.contains('\0') {
        return Err(invalid(
            "Workspace preview requires a UTF-8 text file of at most 1 MiB",
        ));
    }
    Ok(json!({ "content": file.data }))
}
