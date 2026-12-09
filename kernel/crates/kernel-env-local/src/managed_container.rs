//! Disposable OCI execution for a host-provisioned, git-free workspace snapshot.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use duya_protocol::{
    EnvironmentSpec, KernelError, KernelErrorCode, NetworkAccess, SandboxRequirement,
};
use kernel_drivers::egress::EgressUpstream;
use kernel_environment::{
    BoxFuture, EffectivePolicy, Environment, EnvironmentCapabilities, EnvironmentProvider,
    ProcessIo, ProcessOutcome, ProcessRequest, ProcessSandboxInfo, is_path_denied,
    resolve_workspace_path,
};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

fn denied(message: impl Into<String>) -> KernelError {
    KernelError::new(KernelErrorCode::CapabilityDenied, message)
}

fn unavailable(message: impl Into<String>) -> KernelError {
    KernelError::new(KernelErrorCode::SandboxUnavailable, message)
}

pub fn validate_runtime_image(runtime: &str, image: &str) -> Result<(), KernelError> {
    if matches!(runtime, "docker" | "podman")
        && image.strip_prefix("sha256:").is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
    {
        return Ok(());
    }
    Err(denied(
        "Managed execution requires Podman/Docker and a full, locally installed sha256 image ID",
    ))
}

/// No agent-selected arbitrary host directory is ever a managed-container mount.
pub fn validate_workspace(root: &str) -> Result<PathBuf, KernelError> {
    let home = std::env::var_os("HOME").ok_or_else(|| denied("Managed workspace requires HOME"))?;
    let base = PathBuf::from(home).join(".duya/auto-workspaces");
    let root = PathBuf::from(root);
    let acceptable = root
        .file_name()
        .and_then(|v| v.to_str())
        .is_some_and(|name| {
            name.strip_prefix("auto-").is_some_and(|suffix| {
                !suffix.is_empty()
                    && suffix
                        .bytes()
                        .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'_' | b'-'))
            })
        });
    if !acceptable || root.parent() != Some(base.as_path()) {
        return Err(denied(
            "Managed execution requires a dedicated auto workspace outside the source repository",
        ));
    }
    let actual =
        std::fs::canonicalize(&root).map_err(|_| denied("Managed workspace does not exist"))?;
    if actual != root || !actual.is_dir() || std::fs::symlink_metadata(actual.join(".git")).is_ok()
    {
        return Err(denied(
            "Managed workspace must be a real directory without Git metadata",
        ));
    }
    // A host bind mounted inside the snapshot would otherwise become a new source of authority.
    let mount_info = std::fs::read_to_string("/proc/self/mountinfo")
        .map_err(|_| unavailable("Could not verify the managed workspace mount boundary"))?;
    for line in mount_info.lines() {
        let Some(mount) = line.split_ascii_whitespace().nth(4) else {
            continue;
        };
        let mount = mount
            .replace("\\040", " ")
            .replace("\\011", "\t")
            .replace("\\012", "\n")
            .replace("\\134", "\\");
        if Path::new(&mount).starts_with(&root) {
            return Err(denied(
                "Managed workspace cannot contain a nested host mount",
            ));
        }
    }
    Ok(actual)
}

/// A host review or retirement takes the exclusive counterpart of this lease.
pub fn lock_workspace(root: &str) -> Result<(PathBuf, std::fs::File), KernelError> {
    use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
    let path = validate_workspace(root)?;
    let lease =
        std::fs::File::open(&path).map_err(|_| denied("Managed workspace no longer exists"))?;
    // SAFETY: the live File owns this fd for the full duration of the call.
    if unsafe { libc::flock(lease.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } != 0 {
        return Err(denied("Managed workspace is being reviewed on the host"));
    }
    let current = std::fs::symlink_metadata(&path)
        .map_err(|_| denied("Managed workspace no longer exists"))?;
    let locked = lease
        .metadata()
        .map_err(|_| denied("Managed workspace lease is invalid"))?;
    if !current.is_dir() || current.ino() != locked.ino() || current.dev() != locked.dev() {
        return Err(denied(
            "Managed workspace changed while acquiring its lease",
        ));
    }
    Ok((path, lease))
}

fn runtime_executable(runtime: &str) -> Result<PathBuf, KernelError> {
    ["/usr/bin", "/usr/local/bin"]
        .iter()
        .map(|base| Path::new(base).join(runtime))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| {
            unavailable(format!(
                "Install a local {runtime} runtime before starting /new auto"
            ))
        })
}

/// The engine receives the minimal host settings needed to reach its local
/// storage; no client variables can select a different daemon or socket.
fn engine_command(executable: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin");
    for key in ["HOME", "XDG_RUNTIME_DIR"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    if executable.file_name().is_some_and(|name| name == "docker") {
        use std::os::unix::fs::FileTypeExt;
        let rootless = std::env::var_os("XDG_RUNTIME_DIR")
            .map(|value| PathBuf::from(value).join("docker.sock"))
            .filter(|path| {
                std::fs::symlink_metadata(path)
                    .is_ok_and(|metadata| metadata.file_type().is_socket())
            });
        let endpoint = rootless.unwrap_or_else(|| PathBuf::from("/var/run/docker.sock"));
        command
            .arg("--host")
            .arg(format!("unix://{}", endpoint.display()));
    }
    command
}

fn effective_ids() -> Result<(String, String), KernelError> {
    let text = std::fs::read_to_string("/proc/self/status")
        .map_err(|_| unavailable("Could not identify the container user"))?;
    let get = |key: &str| {
        text.lines()
            .find_map(|row| row.strip_prefix(key))
            .and_then(|ids| ids.split_ascii_whitespace().nth(1))
            .and_then(|id| id.parse::<u32>().ok())
            .map(|id| id.to_string())
            .ok_or_else(|| unavailable("Could not identify the container user"))
    };
    Ok((get("Uid:")?, get("Gid:")?))
}

fn start_container_egress(
    policy: &EffectivePolicy,
    io: &ProcessIo,
    upstream: Option<&EgressUpstream>,
) -> Result<super::JobEgress, KernelError> {
    let start = || super::start_job_egress(policy, &io.actor_id, &io.call_id, upstream);
    if !Path::new("/sys/fs/selinux/enforce").exists() {
        return start();
    }

    // A private :Z bind labels the socket pathname; SELinux independently
    // checks connectto against the peer socket's creation label. Assign just
    // this listener the container socket type without relabeling the daemon,
    // altering host policy, or running any container with labels disabled.
    let handle = tokio::runtime::Handle::current();
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("duya-selinux-listener".into())
            .spawn_scoped(scope, || {
                let _enter = handle.enter();
                std::fs::write(
                    "/proc/thread-self/attr/sockcreate",
                    "system_u:system_r:container_t:s0",
                )
                .map_err(|err| {
                    unavailable(format!(
                        "Could not label the container egress listener: {err}"
                    ))
                })?;
                start()
            })
            .map_err(|err| {
                unavailable(format!(
                    "Could not start the container egress listener: {err}"
                ))
            })?
            .join()
            .map_err(|_| unavailable("Container egress listener setup panicked"))?
    })
}

// An independent, host-only waiter owns a pipe read end. Daemon process death
// closes the write end even after SIGKILL. Retry only the unguessable job name
// to cover interruption while the OCI runtime is creating it.
const LEASE_WATCHER: &str = r#"
    if IFS= read -r acknowledgement && [ "$acknowledgement" = settled ]; then
        exit 0
    fi
    name=$1
    directory=$2
    inode=$3
    shift 3
    attempts=0
    while [ "$attempts" -lt 8 ]; do
        /usr/bin/timeout --kill-after=1 2 "$@" rm --force "$name" >/dev/null 2>&1 && break
        attempts=$((attempts + 1))
        /usr/bin/sleep 0.2
    done
    if [ -n "$directory" ] && [ "$(/usr/bin/stat -c %d:%i -- "$directory" 2>/dev/null)" = "$inode" ]; then
        /usr/bin/rm -rf -- "$directory"
    fi
"#;

fn watch_lease(
    engine: &Path,
    name: &str,
    broker: Option<&super::JobEgress>,
    workspace_lease: &std::fs::File,
) -> Result<tokio::process::Child, KernelError> {
    use std::os::unix::fs::MetadataExt;
    let mut directory = Path::new("");
    let mut inode = String::new();
    if let Some(broker) = broker {
        directory = broker
            .socket()
            .parent()
            .ok_or_else(|| unavailable("Missing broker lease directory"))?;
        let metadata = std::fs::symlink_metadata(directory)
            .map_err(|err| unavailable(format!("Could not secure broker cleanup: {err}")))?;
        inode = format!("{}:{}", metadata.dev(), metadata.ino());
    }
    // This untrusted workload never inherits the fd. The host witness holds
    // the same open file description through daemon death and OCI cleanup.
    let lease_fd = workspace_lease
        .try_clone()
        .map_err(|err| unavailable(err.to_string()))?;
    let trusted_engine = engine_command(engine);
    let mut witness = Command::new("/bin/sh");
    witness
        .arg("-c")
        .arg(LEASE_WATCHER)
        .arg("duya-oci-lease")
        .arg(name)
        .arg(directory)
        .arg(inode)
        .arg(engine)
        .args(trusted_engine.as_std().get_args())
        .env_clear()
        .envs(
            trusted_engine
                .as_std()
                .get_envs()
                .filter_map(|(key, value)| value.map(|value| (key, value))),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::from(lease_fd))
        .stderr(Stdio::null())
        .process_group(0);
    witness
        .spawn()
        .map_err(|err| unavailable(format!("Could not arm container cleanup lease: {err}")))
}

struct ContainerGuard {
    engine: PathBuf,
    name: String,
    watcher: Option<tokio::process::Child>,
}

impl ContainerGuard {
    async fn remove(&mut self) {
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            engine_command(&self.engine)
                .args(["rm", "--force", &self.name])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await;
        if matches!(result, Ok(Ok(output)) if output.status.success()
            || String::from_utf8_lossy(&output.stderr).contains("No such container"))
            && let Some(mut watcher) = self.watcher.take()
        {
            if let Some(mut lease) = watcher.stdin.take() {
                let _ = lease.write_all(b"settled\n").await;
            }
            let _ = tokio::time::timeout(Duration::from_secs(1), watcher.wait()).await;
        }
    }
}

pub struct ManagedContainerProvider {
    upstream: Option<EgressUpstream>,
}

impl ManagedContainerProvider {
    pub fn new(upstream: Option<EgressUpstream>) -> Self {
        Self { upstream }
    }
}

impl EnvironmentProvider for ManagedContainerProvider {
    fn kind(&self) -> &'static str {
        "managed_container"
    }

    fn capabilities(&self) -> EnvironmentCapabilities {
        EnvironmentCapabilities {
            fs: true,
            process: true,
            remote: false,
            sandbox_backends: vec!["podman".into(), "docker".into()],
        }
    }

    fn open<'a>(
        &'a self,
        spec: &'a EnvironmentSpec,
    ) -> BoxFuture<'a, Result<Arc<dyn Environment>, KernelError>> {
        Box::pin(async move {
            let EnvironmentSpec::ManagedContainer { id, runtime, image } = spec else {
                return Err(denied("Expected managed container environment"));
            };
            validate_runtime_image(runtime, image)?;
            Ok(Arc::new(ManagedContainer {
                id: id.clone(),
                runtime: runtime.clone(),
                engine: runtime_executable(runtime)?,
                image: image.clone(),
                upstream: self.upstream.clone(),
            }) as Arc<dyn Environment>)
        })
    }
}

struct ManagedContainer {
    id: String,
    runtime: String,
    engine: PathBuf,
    image: String,
    upstream: Option<EgressUpstream>,
}

impl Environment for ManagedContainer {
    fn id(&self) -> &str {
        &self.id
    }
    fn kind(&self) -> &'static str {
        "managed_container"
    }

    fn run_process<'a>(
        &'a self,
        req: ProcessRequest,
        policy: &'a EffectivePolicy,
        io: ProcessIo,
    ) -> BoxFuture<'a, Result<ProcessOutcome, KernelError>> {
        Box::pin(self.run(req, policy, io))
    }
}

impl ManagedContainer {
    async fn run(
        &self,
        req: ProcessRequest,
        policy: &EffectivePolicy,
        io: ProcessIo,
    ) -> Result<ProcessOutcome, KernelError> {
        if policy.policy.sandbox != SandboxRequirement::Required
            || !matches!(
                policy.policy.network,
                NetworkAccess::Deny | NetworkAccess::Proxy
            )
            || policy.workspace_roots.len() != 1
        {
            return Err(denied(
                "Managed container cannot widen the execution policy",
            ));
        }
        let (root, workspace_lease) = lock_workspace(&policy.workspace_roots[0].path)?;
        let root_str = root
            .to_str()
            .filter(|value| !value.contains([':', ',', '\n', '\r']))
            .ok_or_else(|| denied("Unsupported managed workspace path"))?;
        let host_cwd =
            resolve_workspace_path(&req.cwd, &policy.workspace_roots, policy.alias.as_deref())?;
        let relative_cwd = Path::new(&host_cwd)
            .strip_prefix(&root)
            .map_err(|_| denied("Command cwd escapes the managed workspace"))?;
        if is_path_denied(&host_cwd, policy.policy.read.deny()) {
            return Err(denied("Command cwd is denied by the workspace policy"));
        }
        ensure_snapshot_policy(&root, policy.policy.read.deny())?;
        let (uid, gid) = effective_ids()?;
        if uid == "0" {
            return Err(denied("Managed execution must not run under root"));
        }
        let wait_ms = req.timeout_ms.unwrap_or(60_000).clamp(1, 600_000);
        let time_limit = wait_ms.div_ceil(1000).max(1);
        let podman = self.runtime == "podman";
        if !podman {
            let output = tokio::time::timeout(
                Duration::from_secs(5),
                engine_command(&self.engine)
                    .args([
                        "image",
                        "inspect",
                        "--format",
                        "{{json .Config.Volumes}}",
                        &self.image,
                    ])
                    .stdin(Stdio::null())
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .map_err(|_| unavailable("Docker image validation timed out"))?
            .map_err(|err| unavailable(format!("Could not validate Docker image: {err}")))?;
            let volumes = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok();
            if !output.status.success()
                || volumes.is_none_or(|value| {
                    !value.is_null() && value.as_object().is_none_or(|object| !object.is_empty())
                })
            {
                return Err(denied(
                    "Docker requires a locally installed image without implicit writable volumes",
                ));
            }
        }
        let broker = if policy.policy.network == NetworkAccess::Proxy {
            Some(start_container_egress(policy, &io, self.upstream.as_ref())?)
        } else {
            None
        };
        let unique_dir = tempfile::Builder::new()
            .prefix("duya-oci-")
            .tempdir()
            .map_err(|err| unavailable(format!("Could not allocate a container name: {err}")))?;
        let name = unique_dir
            .path()
            .file_name()
            .and_then(|p| p.to_str())
            .ok_or_else(|| unavailable("Invalid container launch name"))?
            .to_owned();
        drop(unique_dir);
        let watcher = watch_lease(&self.engine, &name, broker.as_ref(), &workspace_lease)?;
        let mut guard = ContainerGuard {
            engine: self.engine.clone(),
            name,
            watcher: Some(watcher),
        };
        let mut command = engine_command(&self.engine);
        command.args([
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--pids-limit=256",
            "--hostname=duya-auto",
            "--tmpfs=/tmp:rw,nosuid,nodev,size=256m,mode=1777",
            "--entrypoint=/usr/bin/env",
            "--user",
            &format!("{uid}:{gid}"),
            "--name",
            &guard.name,
            "--label",
            &format!("io.duya.actor={}", io.actor_id),
            "--workdir",
            &Path::new("/workspace").join(relative_cwd).to_string_lossy(),
        ]);
        if podman {
            command.args([
                "--userns=keep-id",
                "--http-proxy=false",
                "--image-volume=ignore",
                "--timeout",
                &time_limit.saturating_add(2).to_string(),
            ]);
        }
        let mode = if policy.policy.write_roots.iter().any(|p| p == root_str) {
            "rw"
        } else {
            "ro"
        };
        // Only the dedicated clone and disposable broker materials are labelled;
        // the source repo and installed kernel executable are never relabelled.
        command.args(["--volume", &format!("{root_str}:/workspace:{mode},z")]);
        let mut bridge_path = None;
        if let Some(broker) = &broker {
            let directory = broker
                .socket()
                .parent()
                .ok_or_else(|| unavailable("Missing broker directory"))?;
            let path = directory.join("bridge");
            let kernel = std::env::current_exe().map_err(|err| unavailable(err.to_string()))?;
            std::fs::copy(kernel, &path)
                .map_err(|err| unavailable(format!("Could not copy container bridge: {err}")))?;
            command.args([
                "--volume",
                &format!("{}:/run/duya-egress:ro,Z", directory.display()),
            ]);
            bridge_path = Some(broker.token());
        }
        if req.stdin.is_some() {
            command.arg("--interactive");
        }
        command.arg(&self.image).args([
            "-i",
            "PATH=/usr/local/bin:/usr/bin:/bin",
            "HOME=/tmp",
            "TMPDIR=/tmp",
        ]);
        command
            .arg("/usr/bin/timeout")
            .arg("--kill-after=2s")
            .arg(format!("{time_limit}s"));
        if let Some(token) = bridge_path {
            // env(1) installs the bridge-only credential as an environment
            // variable. timeout(1) bounds lifetime even after the daemon dies.
            command
                .arg("/usr/bin/env")
                .arg(format!("DUYA_INTERNAL_EGRESS_TOKEN={token}"))
                .args(["/run/duya-egress/bridge", "egress-bridge", "--"]);
        }
        command
            .arg(&req.program)
            .args(&req.args)
            .stdin(if req.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let start = Instant::now();
        let mut child = command
            .spawn()
            .map_err(|err| unavailable(format!("Managed container could not start: {err}")))?;
        let stdin = req
            .stdin
            .zip(child.stdin.take())
            .map(|(input, mut stream)| {
                tokio::spawn(async move {
                    let _ = stream.write_all(input.as_bytes()).await;
                })
            });
        let capture_stop = tokio_util::sync::CancellationToken::new();
        let stdout = tokio::spawn(super::capture_pipe(
            child.stdout.take().map(super::ChildPipe::Out),
            "stdout",
            io.delta_tx.clone().filter(|_| req.stream),
            io.observe_output.clone(),
            capture_stop.clone(),
        ));
        let stderr = tokio::spawn(super::capture_pipe(
            child.stderr.take().map(super::ChildPipe::Err),
            "stderr",
            io.delta_tx.clone().filter(|_| req.stream),
            io.observe_output,
            capture_stop.clone(),
        ));
        let wait = tokio::select! {
            status = child.wait() => status.map(|s| (s.code(), false)),
            _ = io.cancel.cancelled() => {
                let _ = child.kill().await;
                guard.remove().await;
                if let Some(stdin) = stdin { stdin.abort(); }
                capture_stop.cancel();
                let _ = tokio::join!(stdout, stderr);
                return Err(KernelError::new(KernelErrorCode::Cancelled, "Managed container cancelled"));
            }
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {
                let _ = child.kill().await;
                Ok((None, true))
            }
        };
        guard.remove().await;
        if let Some(stdin) = stdin {
            stdin.abort();
        }
        let (exit_code, timed_out) =
            wait.map_err(|err| unavailable(format!("Container wait failed: {err}")))?;
        let (stdout, stderr) = super::drain_process_output(stdout, stderr, capture_stop).await;
        Ok(ProcessOutcome {
            exit_code,
            timed_out,
            stdout: stdout.text,
            stderr: stderr.text,
            stdout_omitted_bytes: stdout.omitted_bytes,
            stderr_omitted_bytes: stderr.omitted_bytes,
            output_incomplete: stdout.incomplete || stderr.incomplete,
            duration_ms: start.elapsed().as_millis() as u64,
            sandbox: ProcessSandboxInfo {
                backend: self.runtime.clone(),
                profile: policy.profile,
                rev: policy.rev.clone(),
                sandboxed: true,
            },
        })
    }
}

/// Reject any unrepresentable file-level exclusion rather than silently
/// exposing it via the directory mount. Ignore symlinks; OCI cannot follow
/// them into the host namespace.
fn ensure_snapshot_policy(root: &Path, denies: &[String]) -> Result<(), KernelError> {
    const ENTRY_LIMIT: usize = 100_000;
    let mut remaining = ENTRY_LIMIT;
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        let entries =
            std::fs::read_dir(&dir).map_err(|_| denied("Unable to inspect managed workspace"))?;
        for entry in entries {
            let entry = entry.map_err(|_| denied("Unable to inspect managed workspace"))?;
            remaining = remaining
                .checked_sub(1)
                .ok_or_else(|| denied("Managed workspace exceeds the safe scan limit"))?;
            let path = entry.path();
            if path
                .to_str()
                .is_none_or(|path| is_path_denied(path, denies))
            {
                return Err(denied(
                    "Managed workspace contains a path denied by the sandbox policy",
                ));
            }
            let kind = entry
                .file_type()
                .map_err(|_| denied("Unable to verify a workspace path"))?;
            if kind.is_dir() {
                dirs.push(path);
            } else if !(kind.is_symlink() || kind.is_file()) {
                return Err(denied(
                    "Managed workspace contains a host socket or non-regular file",
                ));
            }
        }
    }
    Ok(())
}
