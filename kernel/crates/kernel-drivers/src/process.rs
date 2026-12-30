//! Mount-aligned `/process` driver with OS-enforced `bwrap` sandbox (spec §8.6.2 & §8.8).

use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
use kernel_environment::process_output::{capture_pipe, drain_process_output};

use duya_protocol::{JsonValue, KernelError, KernelErrorCode, ResourceDescriptor, UsageTotals};
use kernel_environment::{ProcessIo, ProcessRequest, ProcessSandboxInfo};

use crate::sandbox::{SandboxMode, build_command};
use crate::{DispatchContext, DriverOutcome};

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessRunArgs {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub allow_network: bool,
}

impl ProcessRunArgs {
    pub fn effective_timeout_ms(&self, invoke_timeout_ms: Option<u64>) -> u64 {
        self.timeout_ms.or(invoke_timeout_ms).unwrap_or(60_000)
    }
}

#[cfg(test)]
mod timeout_tests {
    use super::ProcessRunArgs;

    #[test]
    fn effective_timeout_uses_process_then_invoke_then_default() {
        let mut args: ProcessRunArgs = serde_json::from_value(serde_json::json!({
            "program": "/bin/true",
            "cwd": "/workspace"
        }))
        .unwrap();
        assert_eq!(args.effective_timeout_ms(None), 60_000);
        assert_eq!(args.effective_timeout_ms(Some(4_000)), 4_000);
        args.timeout_ms = Some(8_000);
        assert_eq!(args.effective_timeout_ms(Some(4_000)), 8_000);
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessRunResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_omitted_bytes: u64,
    pub stderr_omitted_bytes: u64,
    pub output_truncated: bool,
    pub output_incomplete: bool,
    pub timed_out: bool,
    pub sandboxed: bool,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<ProcessSandboxInfo>,
}

pub struct ProcessDriver {
    sandbox_mode: SandboxMode,
}

impl Default for ProcessDriver {
    fn default() -> Self {
        Self::new(SandboxMode::BestEffort)
    }
}

impl ProcessDriver {
    pub fn new(sandbox_mode: SandboxMode) -> Self {
        Self { sandbox_mode }
    }

    pub fn sandbox_mode(&self) -> SandboxMode {
        self.sandbox_mode
    }

    pub fn descriptors() -> Vec<ResourceDescriptor> {
        vec![ResourceDescriptor {
            resource: "/process".into(),
            action: "run".into(),
            description: Some(
                "Execute a command inside a MountSpec-confined OS sandbox (bwrap on Linux)".into(),
            ),
            args_schema: json!({ "type": "object" }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        }]
    }

    pub async fn invoke(
        &self,
        action: &str,
        args: JsonValue,
        ctx: &DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        if action != "run" {
            return Err(KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("unknown /process action: {action}"),
            ));
        }
        let req: ProcessRunArgs = serde_json::from_value(args).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid /process.run args: {e}"),
            )
        })?;
        let effective_timeout = req.effective_timeout_ms(ctx.timeout_ms);

        // Environment-first execution path (RFC 0001): route through the actor's
        // resolved Environment with the per-invocation EffectivePolicy.
        if let (Some(env), Some(policy)) = (&ctx.environment, &ctx.effective_policy) {
            let outcome = env
                .run_process(
                    ProcessRequest {
                        program: req.program,
                        args: req.args,
                        cwd: req.cwd,
                        env: req.env,
                        stdin: req.stdin,
                        timeout_ms: Some(effective_timeout),
                        stream: ctx.stream,
                    },
                    policy,
                    ProcessIo {
                        actor_id: ctx.actor_id.clone(),
                        call_id: ctx.call_id.clone(),
                        cancel: ctx.cancel.clone(),
                        delta_tx: ctx.delta_tx.clone(),
                        observe_output: None,
                    },
                )
                .await?;
            let res = ProcessRunResult {
                exit_code: outcome.exit_code,
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                stdout_omitted_bytes: outcome.stdout_omitted_bytes,
                stderr_omitted_bytes: outcome.stderr_omitted_bytes,
                output_truncated: outcome.stdout_omitted_bytes > 0 || outcome.stderr_omitted_bytes > 0,
                output_incomplete: outcome.output_incomplete,
                timed_out: outcome.timed_out,
                sandboxed: outcome.sandbox.sandboxed,
                duration_ms: outcome.duration_ms,
                sandbox: Some(outcome.sandbox),
            };
            return Ok(DriverOutcome {
                output: serde_json::to_value(res).map_err(|e| {
                    KernelError::new(
                        KernelErrorCode::InternalError,
                        format!("serialize process result: {e}"),
                    )
                })?,
                usage: UsageTotals {
                    invocations: 1,
                    ..Default::default()
                },
                read_bytes: 0,
            });
        }

        let start = Instant::now();
        let (mut cmd, sandboxed) = build_command(
            &req.program,
            &req.args,
            &ctx.mounts,
            &req.cwd,
            &req.env,
            ctx.process_env_allowlist.as_deref(),
            req.allow_network,
            self.sandbox_mode,
        )?;
        cmd.stdin(if req.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            KernelError::new(
                KernelErrorCode::DriverError,
                format!("failed to spawn {}: {e}", req.program),
            )
        })?;

        if let Some(input) = req.stdin
            && let Some(mut stdin) = child.stdin.take()
        {
            let _ = stdin.write_all(input.as_bytes()).await;
            drop(stdin);
        }

        let stdout_pipe = child
            .stdout
            .take()
            .map(pipe_unify::ChildStdoutOrStderr::Out);
        let stderr_pipe = child
            .stderr
            .take()
            .map(pipe_unify::ChildStdoutOrStderr::Err);
        let delta_tx_out = if ctx.stream {
            ctx.delta_tx.clone()
        } else {
            None
        };
        let delta_tx_err = if ctx.stream {
            ctx.delta_tx.clone()
        } else {
            None
        };

        let capture_stop = CancellationToken::new();
        let out_task = tokio::spawn(capture_pipe(stdout_pipe, "stdout", delta_tx_out, None, capture_stop.clone()));
        let err_task = tokio::spawn(capture_pipe(stderr_pipe, "stderr", delta_tx_err, None, capture_stop.clone()));

        let sleep = tokio::time::sleep(Duration::from_millis(effective_timeout));
        tokio::pin!(sleep);

        let (exit_code, timed_out) = tokio::select! {
            status = child.wait() => {
                let s = status.map_err(|e| KernelError::new(KernelErrorCode::DriverError, format!("wait failed: {e}")))?;
                (s.code(), false)
            }
            _ = ctx.cancel.cancelled() => {
                let _ = child.kill().await;
                capture_stop.cancel();
                let _ = tokio::join!(out_task, err_task);
                return Err(KernelError::new(KernelErrorCode::Cancelled, "process cancelled"));
            }
            _ = &mut sleep => {
                let _ = child.kill().await;
                (None, true)
            }
        };

        let (stdout, stderr) = drain_process_output(out_task, err_task, capture_stop).await;
        let duration_ms = start.elapsed().as_millis() as u64;

        let res = ProcessRunResult {
            exit_code,
            stdout: stdout.text,
            stderr: stderr.text,
            stdout_omitted_bytes: stdout.omitted_bytes,
            stderr_omitted_bytes: stderr.omitted_bytes,
            output_truncated: stdout.omitted_bytes > 0 || stderr.omitted_bytes > 0,
            output_incomplete: stdout.incomplete || stderr.incomplete,
            timed_out,
            sandboxed,
            duration_ms,
            sandbox: None,
        };
        Ok(DriverOutcome {
            output: serde_json::to_value(res).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InternalError,
                    format!("serialize process result: {e}"),
                )
            })?,
            usage: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
            read_bytes: 0,
        })
    }
}

mod pipe_unify {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, ReadBuf};

    pub enum ChildStdoutOrStderr {
        Out(tokio::process::ChildStdout),
        Err(tokio::process::ChildStderr),
    }

    impl AsyncRead for ChildStdoutOrStderr {
        fn poll_read(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            match self.get_mut() {
                Self::Out(s) => Pin::new(s).poll_read(cx, buf),
                Self::Err(s) => Pin::new(s).poll_read(cx, buf),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;
    use tokio_util::sync::CancellationToken;

    use duya_protocol::{MountMode, MountSpec};

    use super::*;

    #[tokio::test]
    async fn bwrap_sandbox_enforces_ro_mount_and_hides_unmounted_host_files() {
        if !cfg!(target_os = "linux") || crate::sandbox::find_bwrap_binary().is_none() {
            return;
        }
        let rw_dir = tempdir().unwrap();
        let ro_dir = tempdir().unwrap();
        let secret_dir = tempdir().unwrap();
        std::fs::write(ro_dir.path().join("doc.txt"), "readonly-content").unwrap();
        std::fs::write(secret_dir.path().join("host_secret.txt"), "never-visible").unwrap();

        let mounts = vec![
            MountSpec {
                virtual_path: "/workspace".into(),
                host_path: rw_dir.path().to_string_lossy().into_owned(),
                mode: MountMode::ReadWrite,
            },
            MountSpec {
                virtual_path: "/docs".into(),
                host_path: ro_dir.path().to_string_lossy().into_owned(),
                mode: MountMode::ReadOnly,
            },
        ];
        let driver = ProcessDriver::new(SandboxMode::Enforce);
        let ctx = DispatchContext {
            actor_epoch: None,
            actor_id: "a1".into(),
            call_id: "c1".into(),
            mounts,
            stream: false,
            side_effect: false,
            timeout_ms: Some(5000),
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        };

        // 1. Writing inside /workspace (ReadWrite) succeeds & cwd is virtual `/workspace`!
        let ok = driver
            .invoke(
                "run",
                json!({
                    "program": "/bin/sh",
                    "args": ["-c", "pwd && echo ok > /workspace/created.txt && cat /docs/doc.txt"],
                    "cwd": "/workspace"
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_eq!(ok.output["sandboxed"], true);
        assert_eq!(ok.output["exit_code"], 0);
        assert!(ok.output["stdout"].as_str().unwrap().contains("/workspace"));
        assert!(
            ok.output["stdout"]
                .as_str()
                .unwrap()
                .contains("readonly-content")
        );
        assert_eq!(
            std::fs::read_to_string(rw_dir.path().join("created.txt"))
                .unwrap()
                .trim(),
            "ok"
        );

        // 2. Writing into /docs (ReadOnly) fails at OS kernel level!
        let ro_fail = driver
            .invoke(
                "run",
                json!({
                    "program": "/bin/sh",
                    "args": ["-c", "echo hack > /docs/hacked.txt"],
                    "cwd": "/workspace"
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_ne!(ro_fail.output["exit_code"], 0);
        assert!(!ro_dir.path().join("hacked.txt").exists());

        // 3. Reading unmounted host directory fails (literally does not exist in mount namespace)!
        let host_path = secret_dir.path().join("host_secret.txt");
        let hide_fail = driver
            .invoke(
                "run",
                json!({
                    "program": "/bin/cat",
                    "args": [host_path.to_string_lossy().to_string()],
                    "cwd": "/workspace"
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_ne!(hide_fail.output["exit_code"], 0);
        assert!(
            !hide_fail.output["stdout"]
                .as_str()
                .unwrap()
                .contains("never-visible")
        );
    }

    #[tokio::test]
    async fn bwrap_sandbox_resolves_localhost_and_current_user() {
        if !cfg!(target_os = "linux") || crate::sandbox::find_bwrap_binary().is_none() {
            return;
        }
        let rw_dir = tempdir().unwrap();
        let mounts = vec![MountSpec {
            virtual_path: "/workspace".into(),
            host_path: rw_dir.path().to_string_lossy().into_owned(),
            mode: MountMode::ReadWrite,
        }];
        let driver = ProcessDriver::new(SandboxMode::Enforce);
        let ctx = DispatchContext {
            actor_epoch: None,
            actor_id: "a1".into(),
            call_id: "c1".into(),
            mounts,
            stream: false,
            side_effect: false,
            timeout_ms: Some(5000),
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        };
        let out = driver
            .invoke(
                "run",
                json!({
                    "program": "/bin/sh",
                    "args": ["-c", "getent hosts localhost && id -un"],
                    "cwd": "/workspace"
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_eq!(
            out.output["exit_code"], 0,
            "stderr: {}",
            out.output["stderr"]
        );
    }
}
