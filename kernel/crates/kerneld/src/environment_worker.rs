use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use duya_protocol::{CapabilityGrant, EnvironmentBinding, JsonValue, KernelError, KernelErrorCode};
use kernel_drivers::{DispatchContext, LocalFsDriver, ProcessDriver, SandboxMode};
use kernel_env_local::LocalEnvironmentProvider;
use kernel_environment::{CompileOptions, EnvironmentProvider, compile_effective_policy};
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

const MAX_REQUEST_BYTES: u64 = 4 * 1024 * 1024;
const WORKER_VERSION: u32 = 1;

#[derive(Deserialize)]
struct Request {
    version: u32,
    actor_id: String,
    call_id: String,
    binding: EnvironmentBinding,
    grant: Option<CapabilityGrant>,
    resource: String,
    action: String,
    args: JsonValue,
    timeout_ms: Option<u64>,
    #[serde(default)]
    stream: bool,
    #[serde(default)]
    cancel_on_disconnect: bool,
    #[serde(default)]
    workspace_preview: bool,
}

async fn invoke(
    request: Request,
    deltas: mpsc::UnboundedSender<JsonValue>,
    cancel: CancellationToken,
) -> Result<JsonValue, KernelError> {
    if request.version != WORKER_VERSION {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "unsupported environment worker protocol",
        ));
    }

    let mut policy = compile_effective_policy(
        &request.binding,
        request.grant.as_ref(),
        &CompileOptions::from_host_env(false),
    )?;
    if request.workspace_preview {
        if request.resource != "/fs" || !matches!(request.action.as_str(), "read" | "readdir") {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "workspace previews are read-only",
            ));
        }
        policy.policy.read = duya_protocol::ReadScope::Roots {
            roots: vec![policy.workspace_roots[0].path.clone()],
            deny: policy.policy.read.deny().to_vec(),
        };
        policy.policy.write_roots.clear();
        policy.alias = None;
    }
    let provider = LocalEnvironmentProvider::default();
    let environment = provider
        .open(&duya_protocol::EnvironmentSpec::local())
        .await?;
    let ctx = DispatchContext {
        actor_epoch: None,
        actor_id: format!("worker-{}-{}", std::process::id(), request.actor_id),
        call_id: request.call_id,
        mounts: Vec::new(),
        stream: request.stream,
        side_effect: false,
        timeout_ms: request.timeout_ms,
        cancel,
        delta_tx: request.stream.then_some(deltas),
        allow_private_ips: false,
        max_response_bytes: None,
        process_env_allowlist: request.grant.as_ref().and_then(|grant| grant.constraints.allowed_env_vars.clone()),
        environment: Some(environment.clone()),
        effective_policy: Some(std::sync::Arc::new(policy)),
    };
    let result = match request.resource.as_str() {
        "/fs" => {
            LocalFsDriver::default()
                .invoke(&request.action, request.args, &ctx)
                .await
        }
        "/process" => {
            ProcessDriver::new(SandboxMode::Enforce)
                .invoke(&request.action, request.args, &ctx)
                .await
        }
        _ => Err(KernelError::new(
            KernelErrorCode::ResourceNotFound,
            "unsupported environment worker resource",
        )),
    };
    environment.cleanup_actor(&ctx.actor_id).await;
    let result = result?;
    Ok(json!({ "output": result.output, "usage": result.usage, "read_bytes": result.read_bytes }))
}

/// A trusted parent gives the worker an already-authorized request. The worker has
/// no listener or actor control plane, and compiles the policy using target credentials.
pub(crate) async fn serve() -> std::io::Result<()> {
    let mut input = Vec::new();
    let mut stdin = BufReader::new(tokio::io::stdin());
    (&mut stdin)
        .take(MAX_REQUEST_BYTES + 1)
        .read_until(b'\n', &mut input)
        .await?;
    let request = if input.len() as u64 > MAX_REQUEST_BYTES {
        Err(KernelError::new(
            KernelErrorCode::FrameTooLarge,
            "environment worker request exceeds 4 MiB",
        ))
    } else {
        serde_json::from_slice(&input).map_err(|_| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                "invalid environment worker request",
            )
        })
    };
    let (send, mut receive) = mpsc::unbounded_channel();
    let cancel = CancellationToken::new();
    let mut monitor = request
        .as_ref()
        .is_ok_and(|request: &Request| request.cancel_on_disconnect);
    let mut stdout = tokio::io::stdout();
    let invocation = async {
        match request {
            Ok(request) => invoke(request, send, cancel.clone()).await,
            Err(error) => Err(error),
        }
    };
    tokio::pin!(invocation);
    let result = loop {
        tokio::select! {
            value = &mut invocation => break value,
            _ = stdin.read_u8(), if monitor => {
                monitor = false;
                cancel.cancel();
            }
            Some(data) = receive.recv() => emit(&mut stdout, json!({"version": WORKER_VERSION, "delta": data})).await?,
        }
    };
    while let Ok(data) = receive.try_recv() {
        emit(
            &mut stdout,
            json!({"version": WORKER_VERSION, "delta": data}),
        )
        .await?;
    }
    let output = match result {
        Ok(result) => json!({ "version": WORKER_VERSION, "ok": true, "result": result }),
        Err(error) => json!({ "version": WORKER_VERSION, "ok": false, "error": error }),
    };
    emit(&mut stdout, output).await
}

async fn emit(stdout: &mut tokio::io::Stdout, value: JsonValue) -> std::io::Result<()> {
    let mut data = serde_json::to_vec(&value)?;
    data.push(b'\n');
    stdout.write_all(&data).await?;
    stdout.flush().await
}
