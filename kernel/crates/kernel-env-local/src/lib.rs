//! Local machine `Environment` and `EnvironmentProvider` (RFC 0001).

pub mod bwrap;
#[cfg(target_os = "linux")]
pub mod managed_container;
pub mod scratch;
#[cfg(target_os = "linux")]
pub mod proxy_bridge;

use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, ReadBuf};
use tokio::sync::mpsc;

use duya_protocol::{EnvironmentSpec, JsonValue, KernelError, KernelErrorCode, NetworkAccess};
use kernel_environment::{
    BoxFuture, EffectivePolicy, Environment, EnvironmentCapabilities, EnvironmentProvider,
    ProcessIo, ProcessOutcome, ProcessRequest, ProcessSandboxInfo, SandboxBackend,
    resolve_workspace_path,
};

pub use bwrap::{BwrapBackend, find_bwrap_binary};
pub use scratch::{ActorScratch, ScratchManager};

const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

#[cfg(target_os = "linux")]
fn egress_entropy_error(error: std::io::Error) -> KernelError {
    KernelError::new(KernelErrorCode::DriverError, format!("Could not initialize egress authentication: {error}"))
}

#[cfg(target_os = "linux")]
pub struct JobEgress {
    _proxy: kernel_drivers::egress::EgressProxy,
    _directory: tempfile::TempDir,
    socket: std::path::PathBuf,
    token: String,
}

#[cfg(target_os = "linux")]
impl JobEgress {
    pub fn socket(&self) -> &std::path::Path { &self.socket }
    pub fn token(&self) -> &str { &self.token }
}

#[cfg(target_os = "linux")]
pub fn start_job_egress(
    policy: &EffectivePolicy,
    actor_id: &str,
    call_id: &str,
    upstream: Option<&kernel_drivers::egress::EgressUpstream>,
) -> Result<JobEgress, KernelError> {
    let hosts = policy.network_hosts.as_deref().filter(|hosts| !hosts.is_empty()).ok_or_else(|| {
        KernelError::new(KernelErrorCode::CapabilityDenied, "Egress proxy has no authorized destinations")
    })?;
    let directory = tempfile::Builder::new().prefix("duya-egress-")
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in("/tmp")
        .map_err(|err| KernelError::new(KernelErrorCode::DriverError, format!("Could not create egress endpoint: {err}")))?;
    let socket = directory.path().join("proxy.sock");
    let mut bytes = [0u8; 32];
    std::io::Read::read_exact(
        &mut std::fs::File::open("/dev/urandom").map_err(egress_entropy_error)?, &mut bytes,
    ).map_err(egress_entropy_error)?;
    let token = kernel_core::sha256_hex(&bytes);
    let proxy = kernel_drivers::egress::EgressProxy::start_with_upstream(
        &socket, hosts, actor_id, call_id, token.as_bytes().try_into().expect("sha256 hex length"), upstream,
    )?;
    Ok(JobEgress { _proxy: proxy, _directory: directory, socket, token })
}

pub struct LocalEnvironment {
    id: String,
    backend: BwrapBackend,
    scratch: ScratchManager,
    home_dir: Option<String>,
    egress_upstream: Option<kernel_drivers::egress::EgressUpstream>,
}

impl LocalEnvironment {
    pub fn new(id: String, backend: BwrapBackend, scratch: ScratchManager) -> Self {
        let home_dir = std::env::var("HOME").ok().filter(|s| s.starts_with('/'));
        Self {
            id,
            backend,
            scratch,
            home_dir,
            egress_upstream: None,
        }
    }

    pub fn with_home_dir(mut self, home_dir: Option<String>) -> Self {
        self.home_dir = home_dir;
        self
    }
}

impl Environment for LocalEnvironment {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> &'static str {
        "local"
    }

    fn run_process<'a>(
        &'a self,
        req: ProcessRequest,
        policy: &'a EffectivePolicy,
        io: ProcessIo,
    ) -> BoxFuture<'a, Result<ProcessOutcome, KernelError>> {
        Box::pin(async move {
            let resolved_cwd =
                resolve_workspace_path(&req.cwd, &policy.workspace_roots, policy.alias.as_deref())?;
            let actor_scratch = self.scratch.ensure(&io.actor_id)?;

            #[cfg(target_os = "linux")]
            let broker = if policy.policy.network == NetworkAccess::Proxy {
                Some(start_job_egress(policy, &io.actor_id, &io.call_id, self.egress_upstream.as_ref())?)
            } else {
                None
            };
            #[cfg(target_os = "linux")]
            let proxy_socket = broker.as_ref().map(|job| (job.socket(), job.token()));
            #[cfg(not(target_os = "linux"))]
            let proxy_socket = None;
            let start = Instant::now();
            let (mut cmd, backend_name, sandboxed) = bwrap::build_local_command(
                &self.backend,
                &req,
                policy,
                &actor_scratch,
                &resolved_cwd,
                self.home_dir.as_deref(),
                proxy_socket,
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

            let stdout_pipe = child.stdout.take().map(ChildPipe::Out);
            let stderr_pipe = child.stderr.take().map(ChildPipe::Err);
            let delta_tx_out = if req.stream {
                io.delta_tx.clone()
            } else {
                None
            };
            let delta_tx_err = if req.stream {
                io.delta_tx.clone()
            } else {
                None
            };

            let observes_job = io.observe_output.is_some();
            let observe_stdout = io.observe_output.clone();
            let observe_stderr = io.observe_output;
            let out_task = tokio::spawn(async move {
                read_pipe(stdout_pipe, "stdout", delta_tx_out, observe_stdout).await
            });
            let err_task = tokio::spawn(async move {
                read_pipe(stderr_pipe, "stderr", delta_tx_err, observe_stderr).await
            });

            let effective_timeout = req.timeout_ms.unwrap_or(60_000);
            let sleep = tokio::time::sleep(Duration::from_millis(effective_timeout));
            tokio::pin!(sleep);

            let (exit_code, timed_out) = tokio::select! {
                status = child.wait() => {
                    let s = status.map_err(|e| KernelError::new(KernelErrorCode::DriverError, format!("wait failed: {e}")))?;
                    (s.code(), false)
                }
                _ = io.cancel.cancelled() => {
                    let _ = child.kill().await;
                    if observes_job {
                        out_task.abort();
                        err_task.abort();
                        let _ = out_task.await;
                        let _ = err_task.await;
                    }
                    return Err(KernelError::new(KernelErrorCode::Cancelled, "process cancelled"));
                }
                _ = &mut sleep => {
                    let _ = child.kill().await;
                    (None, true)
                }
            };

            let stdout = out_task.await.unwrap_or_default();
            let stderr = err_task.await.unwrap_or_default();
            let duration_ms = start.elapsed().as_millis() as u64;

            Ok(ProcessOutcome {
                exit_code,
                stdout,
                stderr,
                timed_out,
                duration_ms,
                sandbox: ProcessSandboxInfo {
                    backend: backend_name.to_string(),
                    profile: policy.profile,
                    rev: policy.rev.clone(),
                    sandboxed,
                },
            })
        })
    }

    fn cleanup_actor<'a>(&'a self, actor_id: &'a str) -> BoxFuture<'a, ()> {
        let scratch = self.scratch.clone();
        let aid = actor_id.to_string();
        Box::pin(async move {
            let _ = scratch.cleanup(&aid);
        })
    }
}

/// Removes local per-actor scratch even if the environment was never reopened after a daemon restart.
pub fn cleanup_local_scratch(actor_id: &str) -> std::io::Result<()> {
    ScratchManager::from_host_env().cleanup(actor_id)
}

pub struct LocalEnvironmentProvider {
    backend: BwrapBackend,
    scratch: ScratchManager,
    egress_upstream: Option<kernel_drivers::egress::EgressUpstream>,
}

impl Default for LocalEnvironmentProvider {
    fn default() -> Self {
        Self::new(BwrapBackend::detect(), ScratchManager::from_host_env())
    }
}

impl LocalEnvironmentProvider {
    pub fn new(backend: BwrapBackend, scratch: ScratchManager) -> Self {
        Self { backend, scratch, egress_upstream: None }
    }

    pub fn with_egress_upstream(mut self, upstream: Option<kernel_drivers::egress::EgressUpstream>) -> Self {
        self.egress_upstream = upstream;
        self
    }
}

impl EnvironmentProvider for LocalEnvironmentProvider {
    fn kind(&self) -> &'static str {
        "local"
    }

    fn capabilities(&self) -> EnvironmentCapabilities {
        let mut backends = vec!["host".to_string()];
        if self.backend.probe().available {
            backends.push(self.backend.name().to_string());
        }
        EnvironmentCapabilities {
            fs: true,
            process: true,
            remote: false,
            sandbox_backends: backends,
        }
    }

    fn open<'a>(
        &'a self,
        spec: &'a EnvironmentSpec,
    ) -> BoxFuture<'a, Result<Arc<dyn Environment>, KernelError>> {
        let backend = self.backend.clone();
        let scratch = self.scratch.clone();
        let egress_upstream = self.egress_upstream.clone();
        Box::pin(async move {
            match spec {
                EnvironmentSpec::Local { id } => {
                    let mut local = LocalEnvironment::new(id.clone(), backend, scratch);
                    local.egress_upstream = egress_upstream;
                    Ok(Arc::new(local) as Arc<dyn Environment>)
                }
                other => Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!(
                        "LocalEnvironmentProvider cannot open environment kind '{}'",
                        other.kind()
                    ),
                )),
            }
        })
    }
}

async fn read_pipe(
    pipe: Option<ChildPipe>,
    stream_name: &'static str,
    delta_tx: Option<mpsc::UnboundedSender<JsonValue>>,
    observe_output: Option<kernel_environment::ProcessOutputObserver>,
) -> String {
    let Some(mut p) = pipe else {
        return String::new();
    };
    let mut collected = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match p.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let chunk = &buf[..n];
                if let Some(observe) = &observe_output {
                    observe(stream_name, chunk);
                }
                if let Some(tx) = &delta_tx {
                    let text = String::from_utf8_lossy(chunk).to_string();
                    let _ = tx.send(json!({ "stream": stream_name, "chunk": text }));
                }
                if collected.len() < MAX_OUTPUT_BYTES {
                    let take = n.min(MAX_OUTPUT_BYTES - collected.len());
                    collected.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&collected).to_string()
}

enum ChildPipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

impl AsyncRead for ChildPipe {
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

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;

    use tempfile::tempdir;
    use tokio_util::sync::CancellationToken;

    use duya_protocol::{
        EnvironmentBinding, MountMode, PolicyOverrides, SecurityProfile, WorkspaceRoot,
        WorkspaceSpec,
    };
    use kernel_environment::{CompileOptions, compile_effective_policy};

    use super::*;

    fn req_sh(cwd: &str, script: &str) -> ProcessRequest {
        ProcessRequest {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: cwd.into(),
            env: BTreeMap::new(),
            stdin: None,
            timeout_ms: Some(5000),
            stream: false,
        }
    }

    fn io(actor_id: &str) -> ProcessIo {
        ProcessIo {
            actor_id: actor_id.into(),
            call_id: "test-call".into(),
            cancel: CancellationToken::new(),
            delta_tx: None,
            observe_output: None,
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn workspace_profile_broad_reads_masks_secrets_and_confines_writes() {
        if find_bwrap_binary().is_none() {
            return;
        }
        // Place fixtures under /var/tmp so they are not shadowed by per-actor /tmp isolation.
        let base = if Path::new("/var/tmp").is_dir() {
            tempfile::tempdir_in("/var/tmp").unwrap()
        } else {
            tempdir().unwrap()
        };
        let fake_home = base.path().join("home");
        let ws = base.path().join("ws");
        let outside = base.path().join("outside");
        let scratch_base = base.path().join("scratch");
        std::fs::create_dir_all(fake_home.join(".ssh")).unwrap();
        std::fs::create_dir_all(fake_home.join(".cargo")).unwrap();
        std::fs::create_dir_all(ws.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&scratch_base).unwrap();

        std::fs::write(fake_home.join(".ssh/id_ed25519"), "TOP_SECRET_KEY").unwrap();
        std::fs::write(ws.join(".env"), "API_TOKEN=secret123").unwrap();
        std::fs::write(outside.join("readme.txt"), "host-readable").unwrap();

        let ws_str = ws.to_string_lossy().to_string();
        let home_str = fake_home.to_string_lossy().to_string();
        let outside_file = outside.join("readme.txt").to_string_lossy().to_string();
        let outside_write = outside.join("hacked.txt").to_string_lossy().to_string();
        let ssh_key = fake_home
            .join(".ssh/id_ed25519")
            .to_string_lossy()
            .to_string();
        let dot_env = ws.join(".env").to_string_lossy().to_string();
        // Model the runner's /var/run -> /run layout without relying on Docker.
        let socket = outside.join("service.sock");
        let _socket_listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let run_alias = base.path().join("run-alias");
        std::os::unix::fs::symlink("outside", &run_alias).unwrap();
        let aliased_socket = run_alias.join("service.sock");
        let cargo_lock = fake_home.join(".cargo/.package-cache");
        assert!(!cargo_lock.exists());
        let cargo_lock = cargo_lock.to_string_lossy().into_owned();

        let binding = EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: ws_str.clone(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: Some("/workspace".into()),
            },
            profile: SecurityProfile::Workspace,
            overrides: PolicyOverrides {
                deny_read: vec![
                    "**/.env".into(),
                    socket.to_string_lossy().into_owned(),
                    aliased_socket.to_string_lossy().into_owned(),
                ],
                ..Default::default()
            },
        };
        let opts = CompileOptions {
            home_dir: Some(home_str.clone()),
            uid: None,
            allow_sandbox_bypass: false,
        };
        let policy = compile_effective_policy(&binding, None, &opts).unwrap();
        let env = LocalEnvironment::new(
            "local:default".into(),
            BwrapBackend::detect(),
            ScratchManager::new(scratch_base.clone()),
        )
        .with_home_dir(Some(home_str));

        // 1. Broad read outside workspace + write inside workspace + alias /workspace works.
        let ok = env
            .run_process(
                req_sh(
                    "/workspace",
                    &format!(
                        "pwd && cat '{outside_file}' && echo ok > out.txt && test -w '{cargo_lock}' && test ! -S '{}' && test ! -S '{}'",
                        socket.display(),
                        aliased_socket.display()
                    ),
                ),
                &policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_eq!(ok.exit_code, Some(0), "stderr: {}", ok.stderr);
        assert!(ok.sandbox.sandboxed);
        assert_eq!(ok.sandbox.backend, "bwrap");
        assert!(ok.stdout.contains("host-readable"));
        assert_eq!(
            std::fs::read_to_string(ws.join("out.txt")).unwrap().trim(),
            "ok"
        );

        // 2. Writing outside workspace fails at OS level.
        let ro = env
            .run_process(
                req_sh(&ws_str, &format!("echo hack > '{outside_write}'")),
                &policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(ro.exit_code, Some(0));
        assert!(!outside.join("hacked.txt").exists());

        // 3. Sensitive ~/.ssh directory is masked (empty ro tmpfs).
        let ssh = env
            .run_process(
                req_sh(&ws_str, &format!("cat '{ssh_key}'")),
                &policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(ssh.exit_code, Some(0));
        assert!(!ssh.stdout.contains("TOP_SECRET_KEY"));

        // 4. In-workspace **/.env file is masked with /dev/null.
        let dotenv = env
            .run_process(
                req_sh(&ws_str, &format!("cat '{dot_env}'")),
                &policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert!(!dotenv.stdout.contains("secret123"));

        // 4b. <root>/.git/hooks is read-only under Workspace profile.
        let git_hook_write = env
            .run_process(
                req_sh(
                    &ws_str,
                    &format!("echo pwn > '{}/.git/hooks/pre-commit'", ws_str),
                ),
                &policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(git_hook_write.exit_code, Some(0));
        assert!(!ws.join(".git/hooks/pre-commit").exists());

        // 5. ReadOnly profile blocks workspace writes while allowing /tmp scratch writes.
        let mut ro_binding = binding.clone();
        ro_binding.profile = SecurityProfile::ReadOnly;
        let ro_policy = compile_effective_policy(&ro_binding, None, &opts).unwrap();
        let ro_ws = env
            .run_process(
                req_sh(&ws_str, "echo nope > blocked.txt"),
                &ro_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(ro_ws.exit_code, Some(0));
        assert!(!ws.join("blocked.txt").exists());
        let ro_tmp = env
            .run_process(
                req_sh(&ws_str, "echo scratch > /tmp/ok.txt && cat /tmp/ok.txt"),
                &ro_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_eq!(ro_tmp.exit_code, Some(0), "stderr: {}", ro_tmp.stderr);
        assert!(ro_tmp.stdout.contains("scratch"));

        let ro_read = env
            .run_process(
                req_sh(&ws_str, &format!("cat '{outside_file}'")),
                &ro_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(ro_read.exit_code, Some(0));
        assert!(!ro_read.stdout.contains("host-readable"));

        // Compare namespaces instead of depending on an external network service.
        let host_net = std::fs::read_link("/proc/self/ns/net").unwrap();
        let ro_net = env
            .run_process(
                req_sh(&ws_str, "readlink /proc/self/ns/net"),
                &ro_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_eq!(ro_net.exit_code, Some(0), "stderr: {}", ro_net.stderr);
        assert_ne!(ro_net.stdout.trim(), host_net.to_str().unwrap());

        // Sandboxed processes do not gain credential variables via either input layer.
        ro_binding
            .overrides
            .env_vars
            .insert("OPENAI_API_KEY".into(), "fixture-secret".into());
        let ro_policy = compile_effective_policy(&ro_binding, None, &opts).unwrap();
        let mut req = req_sh(
            &ws_str,
            r#"test -z "${OPENAI_API_KEY+x}" && test -z "${GITHUB_TOKEN+x}" && test -z "${PLAIN_FLAG+x}" && test "$LANG" = C"#,
        );
        req.env.insert("GITHUB_TOKEN".into(), "fixture-secret".into());
        req.env.insert("PLAIN_FLAG".into(), "ok".into());
        req.env.insert("LANG".into(), "C".into());
        let env_check = env.run_process(req, &ro_policy, io("a1")).await.unwrap();
        assert_eq!(env_check.exit_code, Some(0), "stderr: {}", env_check.stderr);

        // 6. Strict profile hides unmounted host directories AND mirrors deny masks onto /workspace alias.
        let mut strict_binding = binding;
        strict_binding.profile = SecurityProfile::Strict;
        let strict_policy = compile_effective_policy(&strict_binding, None, &opts).unwrap();
        let strict_read = env
            .run_process(
                req_sh(&ws_str, &format!("cat '{outside_file}'")),
                &strict_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert_ne!(strict_read.exit_code, Some(0));
        assert!(!strict_read.stdout.contains("host-readable"));

        let alias_dotenv = env
            .run_process(
                req_sh("/workspace", "cat /workspace/.env"),
                &strict_policy,
                io("a1"),
            )
            .await
            .unwrap();
        assert!(!alias_dotenv.stdout.contains("secret123"));

        env.cleanup_actor("a1").await;
        assert!(!scratch_base.join("a1").exists());
    }

    #[test]
    fn core_env_forwards_known_names_only() {
        use kernel_environment::process_env::{baseline_env_name, explicit_env_name};
        assert!(baseline_env_name("PATH"));
        assert!(baseline_env_name("LC_MESSAGES"));
        for name in ["INNOCENT_LOOKING", "LC_CUSTOM", "NODE_OPTIONS", "HTTPS_PROXY", "OPENAI_API_KEY", "SSH_AUTH_SOCK"] {
            assert!(!baseline_env_name(name));
            assert!(!explicit_env_name(name, None));
        }
        assert!(!explicit_env_name("OPENAI_API_KEY", Some(&["OPENAI_API_KEY".into()])));
        assert!(explicit_env_name("BUILD_MODE", Some(&["BUILD_MODE".into()])));
    }

    #[tokio::test]
    async fn process_allowlist_filters_environment_policy_and_inherited_values() {
        let workspace = tempdir().unwrap();
        let scratch = tempdir().unwrap();
        let path = workspace.path().to_string_lossy().to_string();
        let binding = EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: path.clone(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: None,
            },
            profile: SecurityProfile::Host,
            overrides: PolicyOverrides::default(),
        };
        let mut policy =
            compile_effective_policy(&binding, None, &CompileOptions::default()).unwrap();
        policy
            .env_vars
            .insert("BLOCKED".into(), "from-policy".into());
        policy.process_env_allowlist = Some(vec!["ALLOWED".into()]);
        let mut request = req_sh(
            &path,
            "printf '%s:%s:%s' \"${ALLOWED-unset}\" \"${BLOCKED-unset}\" \"${HOME-unset}\"",
        );
        request.env.insert("ALLOWED".into(), "yes".into());
        let environment = LocalEnvironment::new(
            "test".into(),
            BwrapBackend::with_binary(None),
            ScratchManager::new(scratch.path().to_path_buf()),
        );
        let result = environment
            .run_process(request, &policy, io("env-test"))
            .await
            .unwrap();
        assert_eq!(result.stdout, "yes:unset:unset");
    }

    #[tokio::test]
    async fn unusable_bwrap_is_reported_as_sandbox_unavailable() {
        let workspace = tempdir().unwrap();
        let scratch = tempdir().unwrap();
        let workspace_path = workspace.path().to_string_lossy().to_string();
        let binding = EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: workspace_path.clone(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: None,
            },
            profile: SecurityProfile::Workspace,
            overrides: PolicyOverrides::default(),
        };
        let policy = compile_effective_policy(&binding, None, &CompileOptions::default()).unwrap();
        let env = LocalEnvironment::new(
            "local:default".into(),
            BwrapBackend::with_binary(Some("/bin/false".into())),
            ScratchManager::new(scratch.path().to_path_buf()),
        );
        let err = env
            .run_process(
                req_sh(&workspace_path, "echo should-not-run"),
                &policy,
                io("probe"),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, KernelErrorCode::SandboxUnavailable);
    }

    #[tokio::test]
    async fn missing_bwrap_fails_closed_for_sandboxed_profile_and_allows_host_profile() {
        let ws = tempdir().unwrap();
        let scratch_base = tempdir().unwrap();
        let ws_str = ws.path().to_string_lossy().to_string();

        let make_binding = |profile| EnvironmentBinding {
            environment: EnvironmentSpec::local(),
            workspace: WorkspaceSpec {
                roots: vec![WorkspaceRoot {
                    path: ws_str.clone(),
                    mode: MountMode::ReadWrite,
                }],
                cwd: None,
                alias: None,
            },
            profile,
            overrides: PolicyOverrides::default(),
        };

        let env = LocalEnvironment::new(
            "local:default".into(),
            BwrapBackend::with_binary(None),
            ScratchManager::new(scratch_base.path().to_path_buf()),
        );

        let ws_policy = compile_effective_policy(
            &make_binding(SecurityProfile::Workspace),
            None,
            &CompileOptions::default(),
        )
        .unwrap();
        let err = env
            .run_process(req_sh(&ws_str, "echo hi"), &ws_policy, io("a2"))
            .await
            .unwrap_err();
        assert_eq!(err.code, KernelErrorCode::SandboxUnavailable);

        let host_policy = compile_effective_policy(
            &make_binding(SecurityProfile::Host),
            None,
            &CompileOptions::default(),
        )
        .unwrap();
        let res = env
            .run_process(req_sh(&ws_str, "echo hi"), &host_policy, io("a2"))
            .await
            .unwrap();
        assert_eq!(res.exit_code, Some(0));
        assert!(!res.sandbox.sandboxed);
        assert_eq!(res.sandbox.backend, "host");
    }
}
