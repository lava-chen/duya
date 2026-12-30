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
    let request: Request = serde_json::from_value(payload).map_err(|_| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            "Invalid workspace file request",
        )
    })?;
    read_request(host, list, request, None).await
}

const ARTIFACT_MAX_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ArtifactRequest {
    actor_id: String,
    entry_id: String,
    offset: u64,
}

pub(crate) async fn read_artifact(
    host: &KernelHost,
    payload: JsonValue,
) -> Result<JsonValue, KernelError> {
    let invalid = || KernelError::new(KernelErrorCode::InvalidArgument, "Invalid artifact request");
    let request: ArtifactRequest = serde_json::from_value(payload).map_err(|_| invalid())?;
    if request.entry_id.is_empty()
        || request.entry_id.len() > 128
        || request.offset > ARTIFACT_MAX_BYTES
    {
        return Err(invalid());
    }
    let entries = host
        .storage
        .list_actor_entries(&duya_protocol::ClientListActorEntriesRequest {
            actor_id: request.actor_id.clone(),
            head_entry_id: None,
            after_seq: None,
            limit: Some(2000),
        })?
        .entries;
    let entry = entries
        .iter()
        .find(|entry| {
            entry.actor_id == request.actor_id
                && entry.entry_id == request.entry_id
                && entry.kind == "artifacts.item"
        })
        .ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ResourceNotFound,
                "Artifact is not registered in this session",
            )
        })?;
    let path = entry
        .data
        .get("path")
        .and_then(|value| value.as_str())
        .ok_or_else(invalid)?;
    if entry.data.get("kind").and_then(|value| value.as_str()) != Some("artifacts.item")
        || entry
            .data
            .get("artifactKind")
            .and_then(|value| value.as_str())
            != Some("file")
        || entry
            .data
            .get("artifactId")
            .and_then(|value| value.as_str())
            != Some(&format!("file:{path}"))
        || path.len() > 1024
        || path.chars().any(|char| char == ':' || char.is_control())
        || path.split('/').any(|part| matches!(part, ".git" | ".duya"))
    {
        return Err(invalid());
    }
    read_request(
        host,
        false,
        Request {
            actor_id: request.actor_id,
            path: path.into(),
            cursor: None,
        },
        Some(request.offset),
    )
    .await
}

async fn read_request(
    host: &KernelHost,
    list: bool,
    request: Request,
    artifact_offset: Option<u64>,
) -> Result<JsonValue, KernelError> {
    let invalid = |message| KernelError::new(KernelErrorCode::InvalidArgument, message);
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
            if matches!(
                binding.environment,
                duya_protocol::EnvironmentSpec::ManagedContainer { .. }
            ) {
                kernel_env_local::managed_container::validate_workspace(
                    &binding.workspace.roots[0].path,
                )?;
            }
            let mut policy = compile_effective_policy(binding, None, &host.compile_opts)?;
            let root = policy.workspace_roots[0].path.clone();
            policy.policy.read = ReadScope::Roots {
                roots: vec![root.clone()],
                deny: policy.policy.read.deny().to_vec(),
            };
            policy.policy.write_roots.clear();
            policy.alias = None;
            (root, Some(std::sync::Arc::new(policy)))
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
    if artifact_offset.is_some() {
        let alias = actor
            .environment
            .as_ref()
            .and_then(|binding| binding.workspace.alias.as_deref())
            .or_else(|| {
                if actor.environment.is_none() {
                    actor
                        .mounts
                        .iter()
                        .find(|mount| mount.virtual_path == "/workspace")
                        .or_else(|| actor.mounts.first())
                        .map(|mount| mount.virtual_path.as_str())
                } else {
                    None
                }
            })
            .unwrap_or(&root);
        let virtual_path = format!("{}/{}", alias.trim_end_matches('/'), request.path);
        let check = kernel_core::capability::ConstraintCheckContext {
            virtual_path: Some(&virtual_path),
            ..Default::default()
        };
        let grants = host.storage.list_grants(&request.actor_id)?;
        for action in ["stat", "read"] {
            if !matches!(
                kernel_core::evaluate_capability(
                    &grants,
                    "/fs",
                    action,
                    &check,
                    KernelHost::now_ms()
                ),
                kernel_core::CapabilityDecision::Allow { .. }
            ) {
                return Err(KernelError::new(
                    KernelErrorCode::Unauthorized,
                    "Artifact is not readable in this session",
                ));
            }
        }
    }
    let context = DispatchContext {
        actor_epoch: None,
        actor_id: request.actor_id,
        call_id: String::new(),
        mounts: vec![MountSpec {
            virtual_path: root.clone(),
            host_path: root,
            mode: MountMode::ReadOnly,
        }],
        stream: false,
        side_effect: false,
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
    } else if let Some(offset) = artifact_offset {
        (
            "read",
            json!({ "path": path, "encoding": "base64", "offset": offset, "max_bytes": 262144 }),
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
    if let Some(offset) = artifact_offset {
        if file.total_size > ARTIFACT_MAX_BYTES
            || offset > file.total_size
            || file.encoding != duya_protocol::FileEncoding::Base64
            || file.etag.is_none()
        {
            return Err(invalid(
                "Artifact is too large or cannot be read consistently",
            ));
        }
        return Ok(json!(file));
    }
    if !file.eof || file.encoding != duya_protocol::FileEncoding::Utf8 || file.data.contains('\0') {
        return Err(invalid(
            "Workspace preview requires a UTF-8 text file of at most 1 MiB",
        ));
    }
    Ok(json!({ "content": file.data }))
}
