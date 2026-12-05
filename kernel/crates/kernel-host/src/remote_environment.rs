use std::process::Stdio;

use duya_protocol::{
    CapabilityGrant, EnvironmentBinding, EnvironmentSpec, JsonValue, KernelError, KernelErrorCode,
};
use kernel_drivers::{DispatchContext, DriverOutcome};
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

const MAX_FRAME_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CALL_MS: u64 = 60_000;

#[derive(Deserialize)]
struct Reply {
    version: u32,
    ok: Option<bool>,
    delta: Option<JsonValue>,
    result: Option<Outcome>,
    error: Option<KernelError>,
}

#[derive(Deserialize)]
struct Outcome {
    output: JsonValue,
    usage: duya_protocol::UsageTotals,
    read_bytes: u64,
}

fn invalid(message: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, message)
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

pub(crate) fn validate(spec: &EnvironmentSpec) -> Result<(), KernelError> {
    match spec {
        EnvironmentSpec::Local { .. } | EnvironmentSpec::ManagedContainer { .. } => Ok(()),
        EnvironmentSpec::Ssh {
            host, user, port, ..
        } if safe_name(host) && user.as_deref().is_none_or(safe_name) && *port != Some(0) => Ok(()),
        EnvironmentSpec::Container {
            runtime, target, ..
        } if matches!(runtime.as_str(), "podman" | "docker")
            && (12..=64).contains(&target.len())
            && target.bytes().all(|c| c.is_ascii_hexdigit()) =>
        {
            Ok(())
        }
        _ => Err(invalid(
            "invalid SSH host or user, or invalid container runtime or instance ID",
        )),
    }
}

fn command(spec: &EnvironmentSpec) -> Result<Command, KernelError> {
    validate(spec)?;
    match spec {
        EnvironmentSpec::Ssh {
            host, user, port, ..
        } => {
            let mut cmd = Command::new("ssh");
            cmd.args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ConnectTimeout=10",
            ]);
            if let Some(port) = port {
                cmd.arg("-p").arg(port.to_string());
            }
            if let Some(user) = user {
                cmd.arg("-l").arg(user);
            }
            cmd.args(["--", host, "duya-kerneld", "environment-worker"]);
            Ok(cmd)
        }
        EnvironmentSpec::Container {
            runtime, target, ..
        } => {
            let mut cmd = Command::new(runtime);
            cmd.args([
                "exec",
                "-i",
                "--",
                target,
                "duya-kerneld",
                "environment-worker",
            ]);
            Ok(cmd)
        }
        EnvironmentSpec::Local { .. } | EnvironmentSpec::ManagedContainer { .. } => {
            Err(invalid("local environment does not use a worker transport"))
        }
    }
}

pub(crate) async fn invoke(
    binding: &EnvironmentBinding,
    grant: Option<&CapabilityGrant>,
    resource: &str,
    action: &str,
    mut args: JsonValue,
    ctx: &DispatchContext,
    workspace_preview: bool,
) -> Result<DriverOutcome, KernelError> {
    let driver_error = |message| KernelError::new(KernelErrorCode::DriverError, message);
    let timeout = ctx.timeout_ms.unwrap_or(MAX_CALL_MS).min(MAX_CALL_MS);
    if resource == "/process"
        && let Some(args) = args.as_object_mut()
    {
        let timeout = args
            .get("timeout_ms")
            .and_then(JsonValue::as_u64)
            .unwrap_or(timeout)
            .min(timeout);
        args.insert("timeout_ms".to_string(), json!(timeout));
    }
    let mut request = serde_json::to_vec(&json!({
        "version": 1,
        "actor_id": ctx.actor_id,
        "call_id": ctx.call_id,
        "binding": binding,
        "grant": grant,
        "resource": resource,
        "action": action,
        "args": args,
        "timeout_ms": timeout,
        "stream": ctx.stream,
        "cancel_on_disconnect": true,
        "workspace_preview": workspace_preview,
    }))
    .map_err(|_| invalid("invalid environment worker arguments"))?;
    if request.len() as u64 > MAX_FRAME_BYTES {
        return Err(KernelError::new(
            KernelErrorCode::FrameTooLarge,
            "environment worker request exceeds 4 MiB",
        ));
    }

    request.push(b'\n');
    let mut child = command(&binding.environment)?
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| driver_error("could not start the environment worker transport"))?;
    let mut stdin = child.stdin.take().expect("piped worker stdin");
    let stdout = child.stdout.take().expect("piped worker stdout");
    let exchange = async {
        let write = stdin.write_all(&request);
        let read = async {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = Vec::new();
                (&mut reader)
                    .take(MAX_FRAME_BYTES + 1)
                    .read_until(b'\n', &mut line)
                    .await?;
                if line.is_empty() || line.len() as u64 > MAX_FRAME_BYTES {
                    return Err(std::io::Error::other("missing or oversized worker frame"));
                }
                let frame: Reply = serde_json::from_slice(&line)?;
                if frame.version != 1 {
                    return Err(std::io::Error::other(
                        "unsupported environment worker response version",
                    ));
                }
                if let Some(delta) = frame.delta {
                    if let Some(sender) = &ctx.delta_tx {
                        let _ = sender.send(delta);
                    }
                } else {
                    return Ok(frame);
                }
            }
        };
        let (_, reply) = tokio::try_join!(write, read)?;
        stdin.shutdown().await?;
        drop(stdin);
        if !child.wait().await?.success() {
            return Err(std::io::Error::other("worker failed to exit successfully"));
        }
        Ok(reply)
    };
    let reply = tokio::select! {
        _ = ctx.cancel.cancelled() => {
            return Err(KernelError::new(KernelErrorCode::Cancelled, "environment worker request cancelled"));
        }
        value = tokio::time::timeout(std::time::Duration::from_millis(timeout + 15_000), exchange) => {
            value.map_err(|_| KernelError::new(KernelErrorCode::DriverTimeout, "environment worker timed out"))?
                .map_err(|_| KernelError::new(KernelErrorCode::EffectUnknown, "environment worker disconnected before confirming the result"))?
        }
    };
    match (reply.ok, reply.result, reply.error) {
        (Some(true), Some(outcome), None) => Ok(DriverOutcome {
            output: outcome.output,
            usage: outcome.usage,
            read_bytes: outcome.read_bytes,
        }),
        (Some(false), None, Some(error)) => Err(error),
        _ => Err(KernelError::new(
            KernelErrorCode::EffectUnknown,
            "invalid environment worker response",
        )),
    }
}
