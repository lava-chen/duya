//! The first background job form uses the existing local sandbox process driver.
//! The intent ledger owns launch deduplication; a separate durable marker owns completion.
use super::*;

use std::collections::VecDeque;
#[cfg(unix)]
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Mutex as SyncMutex;

use duya_protocol::SandboxRequirement;
use kernel_core::ProcessJobState;
use kernel_drivers::process::{ProcessRunArgs, ProcessRunResult};
use kernel_environment::{EffectivePolicy, Environment, ProcessIo, ProcessRequest};

const MAX_BACKGROUND_TIMEOUT_MS: u64 = 3_600_000;
const DEFAULT_BACKGROUND_TIMEOUT_MS: u64 = 60_000;
const MAX_MAILBOX_OUTPUT_BYTES: usize = 8 * 1024;
const MAX_LOG_BYTES: usize = 64 * 1024;
const MAX_LOG_CHUNKS: usize = 256;
const CHUNKS_PER_PAGE: usize = 16;
const MAX_FINISHED_LOGS: usize = 32;
const LOG_TTL: Duration = Duration::from_secs(24 * 60 * 60);
#[cfg(unix)]
const MAX_LOG_FILE_BYTES: u64 = 512 * 1024;

type JobLog = Arc<SyncMutex<LogState>>;

#[derive(Default)]
pub(super) struct FinishedJobLogs(SyncMutex<VecDeque<(String, Instant, JobLog)>>);

impl FinishedJobLogs {
    fn insert(&self, job_id: String, log: JobLog) {
        let mut logs = self.0.lock().expect("job log cache lock");
        logs.retain(|(_, finished, _)| finished.elapsed() < LOG_TTL);
        logs.push_back((job_id, Instant::now(), log));
        if logs.len() > MAX_FINISHED_LOGS {
            logs.pop_front();
        }
    }

    fn prune(&self) {
        self.0.lock().expect("job log cache lock")
            .retain(|(_, finished, _)| finished.elapsed() < LOG_TTL);
    }

    fn get(&self, job_id: &str) -> Option<JobLog> {
        self.0
            .lock()
            .expect("job log cache lock")
            .iter()
            .find_map(|(id, finished, log)| (id == job_id && finished.elapsed() < LOG_TTL).then(|| Arc::clone(log)))
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct LogChunk {
    seq: u64,
    stream: String,
    text: String,
}

#[derive(Default)]
struct LogState {
    chunks: VecDeque<LogChunk>,
    stdout_pending: Vec<u8>,
    stderr_pending: Vec<u8>,
    bytes: usize,
    last_seq: u64,
    closed: bool,
}

impl LogState {
    fn observe(&mut self, stream: &'static str, chunk: &[u8]) {
        if self.closed {
            return;
        }
        let pending = if stream == "stdout" {
            &mut self.stdout_pending
        } else {
            &mut self.stderr_pending
        };
        let mut bytes = std::mem::take(pending);
        bytes.extend_from_slice(chunk);
        // Keep an unfinished UTF-8 scalar until the next observation, separately per pipe.
        let mut remaining = bytes.as_slice();
        let mut output = String::new();
        loop {
            match std::str::from_utf8(remaining) {
                Ok(text) => {
                    output.push_str(text);
                    break;
                }
                Err(error) => {
                    let valid_end = error.valid_up_to();
                    // This prefix was just validated by from_utf8.
                    output.push_str(
                        std::str::from_utf8(&remaining[..valid_end]).expect("valid UTF-8 prefix"),
                    );
                    if let Some(skip) = error.error_len() {
                        output.push('�');
                        remaining = &remaining[valid_end + skip..];
                    } else {
                        pending.extend_from_slice(&remaining[valid_end..]);
                        break;
                    }
                }
            }
        }
        self.append(stream, output);
    }

    fn append(&mut self, stream: &'static str, text: String) {
        if text.is_empty() {
            return;
        }
        self.last_seq += 1;
        self.bytes += text.len();
        self.chunks.push_back(LogChunk {
            seq: self.last_seq,
            stream: stream.into(),
            text,
        });
        while self.bytes > MAX_LOG_BYTES || self.chunks.len() > MAX_LOG_CHUNKS {
            if let Some(old) = self.chunks.pop_front() {
                self.bytes -= old.text.len();
            }
        }
    }

    fn close(&mut self) {
        for (stream, incomplete) in [
            ("stdout", std::mem::take(&mut self.stdout_pending)),
            ("stderr", std::mem::take(&mut self.stderr_pending)),
        ] {
            self.append(stream, String::from_utf8_lossy(&incomplete).into_owned());
        }
        self.closed = true;
    }

    fn page(&self, after_seq: u64) -> (Vec<LogChunk>, u64, bool) {
        let oldest = self
            .chunks
            .front()
            .map_or(self.last_seq.saturating_add(1), |c| c.seq);
        let gap = after_seq.saturating_add(1) < oldest;
        let chunks = self
            .chunks
            .iter()
            .filter(|c| c.seq > after_seq)
            .take(CHUNKS_PER_PAGE)
            .cloned()
            .collect::<Vec<_>>();
        let next = chunks
            .last()
            .map_or(self.last_seq.max(after_seq), |chunk| chunk.seq);
        (chunks, next, gap)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredLog {
    chunks: VecDeque<LogChunk>,
    last_seq: u64,
}

impl StoredLog {
    #[cfg(unix)]
    fn read(dir: &Path, job_id: &str) -> Option<LogState> {
        let file = std::fs::File::open(dir.join(format!("{job_id}.json"))).ok()?;
        if expired_log(&file.metadata().ok()?) { return None; }
        let mut bytes = Vec::new();
        file.take(MAX_LOG_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > MAX_LOG_FILE_BYTES {
            return None;
        }
        let Self { chunks, last_seq } = serde_json::from_slice(&bytes).ok()?;
        Some(LogState {
            chunks,
            last_seq,
            closed: true,
            ..Default::default()
        })
    }

    #[cfg(not(unix))]
    fn read(_dir: &Path, _job_id: &str) -> Option<LogState> {
        // An unsupported on-disk store may contain untrusted files. Never reopen them.
        None
    }

    #[cfg(unix)]
    fn persist(&self, dir: &Path, job_id: &str) -> std::io::Result<()> {
        match std::fs::DirBuilder::new().mode(0o700).create(dir) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        let temp = dir.join(format!("{job_id}.tmp"));
        let dest = dir.join(format!("{job_id}.json"));
        let result: std::io::Result<()> = (|| {
            let mut file = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&temp)?;
            let bytes = serde_json::to_vec(self)?;
            if bytes.len() as u64 > MAX_LOG_FILE_BYTES {
                return Err(std::io::Error::other("job log exceeds disk budget"));
            }
            file.write_all(&bytes)?;
            file.sync_all()?;
            std::fs::rename(&temp, &dest)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result?;
        prune_log_directory(dir)
    }

    #[cfg(not(unix))]
    fn persist(&self, _dir: &Path, _job_id: &str) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "private process log directory persistence is unsupported on this platform",
        ))
    }
}

#[cfg(unix)]
fn expired_log(metadata: &std::fs::Metadata) -> bool {
    metadata.modified().ok().and_then(|time| time.elapsed().ok()).is_some_and(|age| age >= LOG_TTL)
}

#[cfg(not(unix))]
fn prune_log_directory(_dir: &Path) -> std::io::Result<()> {
    // Do not mutate a directory for an unsupported on-disk log store.
    Ok(())
}

#[cfg(unix)]
fn prune_log_directory(dir: &Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let remove = |path: &Path| match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    };
    let mut kept = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let Some((id, ext)) = name.to_str().and_then(|name| name.strip_prefix("job_")).and_then(|name| name.rsplit_once('.')) else { continue };
        if id.len() != 26 || id.parse::<Ulid>().is_err() || !matches!(ext, "json" | "tmp") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        if !metadata.is_file() { continue; }
        if expired_log(&metadata) {
            remove(&entry.path())?;
        } else if ext == "json" {
            kept.push((metadata.modified().ok(), entry.path()));
        }
    }
    kept.sort_unstable();
    let excess = kept.len().saturating_sub(MAX_FINISHED_LOGS);
    for (_, path) in kept.into_iter().take(excess) {
        remove(&path)?;
    }
    std::fs::File::open(dir)?.sync_all()
}

impl KernelHost {
    pub(super) async fn prune_process_logs(&self) {
        self.finished_process_logs.prune();
        if let Some(dir) = self.config.process_job_log_dir.clone() {
            match tokio::task::spawn_blocking(move || prune_log_directory(&dir)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => warn!(%error, "could not prune process output"),
                Err(error) => warn!(%error, "process output cleanup did not complete"),
            }
        }
    }
}

pub(super) struct BackgroundProcess {
    actor_id: ActorId,
    grant_id: GrantId,
    cancel: CancellationToken,
    log: JobLog,
}

pub(super) struct BackgroundLaunch<'a> {
    pub fence: LeaseFence,
    pub req: &'a InvokeRequest,
    pub call_id: &'a str,
    pub idempotency_key: &'a str,
    pub expected_grant_id: &'a str,
    pub approved: bool,
    pub timeout_ms: u64,
    pub detached: bool,
}

/// Some(true) starts detached; Some(false) only asks for detachable foreground.
pub(super) fn process_mode(args: &JsonValue) -> Result<Option<bool>, KernelError> {
    let flag = |name: &'static str| match args.get(name) {
        None => Ok(false),
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        _ => Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("/process.run {name} must be boolean"),
        )),
    };
    let background = flag("background")?;
    let detachable = flag("detachable")?;
    Ok((background || detachable).then_some(background))
}

pub(super) fn background_timeout(
    args: &JsonValue,
    invoke_timeout: Option<u64>,
) -> Result<Option<u64>, KernelError> {
    if process_mode(args)?.is_none() {
        return Ok(None);
    }
    let req: ProcessRunArgs = serde_json::from_value(args.clone()).map_err(|error| {
        KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("invalid /process.run args: {error}"),
        )
    })?;
    if req.stdin.is_some() {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "background /process.run does not accept stdin",
        ));
    }
    let timeout = match (req.timeout_ms, invoke_timeout) {
        (Some(a), Some(b)) => a.min(b),
        (Some(a), None) | (None, Some(a)) => a,
        (None, None) => DEFAULT_BACKGROUND_TIMEOUT_MS,
    }
    .min(MAX_BACKGROUND_TIMEOUT_MS);
    if timeout == 0 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "background /process.run requires a positive timeout",
        ));
    }
    Ok(Some(timeout))
}

fn bounded_result(mut output: JsonValue) -> JsonValue {
    let mut truncated = false;
    for key in ["stdout", "stderr"] {
        if let Some(text) = output[key].as_str()
            && text.len() > MAX_MAILBOX_OUTPUT_BYTES
        {
            let mut start = text.len() - MAX_MAILBOX_OUTPUT_BYTES;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            output[key] = json!(&text[start..]);
            truncated = true;
        }
    }
    if truncated {
        output["output_truncated"] = json!(true);
    }
    output
}

fn remaining_ms(deadline: Option<TimestampMs>) -> u64 {
    deadline.map_or(u64::MAX, |until| {
        u64::try_from(until.saturating_sub(KernelHost::now_ms())).unwrap_or(0)
    })
}

fn job_not_found() -> KernelError {
    KernelError::new(KernelErrorCode::ResourceNotFound, "process job not found")
}

fn job_status(state: &ProcessJobState) -> &str {
    state
        .outcome
        .as_ref()
        .and_then(|o| o["status"].as_str())
        .unwrap_or("running")
}

struct ProcessExecution {
    environment: Arc<dyn Environment>,
    request: ProcessRequest,
    policy: Arc<EffectivePolicy>,
    actor_id: ActorId,
    call_id: String,
    cancel: CancellationToken,
    log: JobLog,
    deadline: Option<TimestampMs>,
}

impl KernelHost {
    pub fn read_own_process_job(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        job_id: &str,
        after_seq: u64,
    ) -> Result<JsonValue, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        self.read_process_job(actor_id, job_id, after_seq)
    }

    pub fn cancel_own_process_job(
        &self,
        actor_id: &str,
        epoch: LeaseEpoch,
        conn_id: &str,
        job_id: &str,
    ) -> Result<JsonValue, KernelError> {
        self.verify_fast_path_handle(actor_id, epoch, conn_id)?;
        self.cancel_process_job(actor_id, job_id)
    }

    pub fn read_process_job(
        &self,
        actor_id: &str,
        job_id: &str,
        after_seq: u64,
    ) -> Result<JsonValue, KernelError> {
        let state = self
            .storage
            .process_job(actor_id, job_id)?
            .ok_or_else(job_not_found)?;
        let log = self
            .background_processes
            .get(job_id)
            .map(|entry| Arc::clone(&entry.log))
            .or_else(|| self.finished_process_logs.get(job_id));
        let stored_last_seq = state
            .outcome
            .as_ref()
            .and_then(|o| o["last_seq"].as_u64())
            .unwrap_or(0);
        let disk_log = if log.is_none() {
            self.config
                .process_job_log_dir
                .as_deref()
                .and_then(|dir| StoredLog::read(dir, job_id))
        } else {
            None
        };
        let read_page = |log: &LogState| {
            let earliest = log
                .chunks
                .front()
                .map_or(log.last_seq.saturating_add(1), |c| c.seq);
            let (chunks, next, gap) = log.page(after_seq);
            (chunks, next, gap, earliest)
        };
        let (chunks, next_seq, gap, earliest_seq) = if let Some(log) = log {
            read_page(&log.lock().expect("job output lock"))
        } else if let Some(log) = disk_log {
            read_page(&log)
        } else {
            (
                Vec::new(),
                stored_last_seq.max(after_seq),
                stored_last_seq > after_seq || job_status(&state) == "unknown",
                stored_last_seq.saturating_add(1),
            )
        };
        let mut response = json!({
            "status": job_status(&state),
            "detached": state.detached,
            "next_seq": next_seq,
            "log_gap": gap,
            "earliest_seq": earliest_seq,
            "chunks": chunks,
        });
        if let Some(outcome) = state.outcome {
            if let Some(output) = outcome.get("result") {
                response["output"] = output.clone();
            }
            if let Some(error) = outcome.get("error") {
                response["error"] = error.clone();
            }
            if outcome["truncated"] == json!(true) || outcome["result"]["output_incomplete"] == json!(true) {
                response["truncated"] = json!(true);
            }
        }
        if gap {
            response["truncated"] = json!(true);
        }
        Ok(response)
    }

    pub fn cancel_process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<JsonValue, KernelError> {
        let state = self
            .storage
            .process_job(actor_id, job_id)?
            .ok_or_else(job_not_found)?;
        if state.outcome.is_none()
            && let Some(job) = self.background_processes.get(job_id)
        {
            job.cancel.cancel();
        }
        Ok(json!({ "status": job_status(&state), "detached": state.detached }))
    }

    pub fn detach_process_job(
        &self,
        actor_id: &str,
        job_id: &str,
    ) -> Result<JsonValue, KernelError> {
        let state = self
            .storage
            .detach_process_job(actor_id, job_id)?
            .ok_or_else(job_not_found)?;
        Ok(json!({ "status": job_status(&state), "detached": state.detached }))
    }

    pub async fn stop_background_processes(&self) {
        self.background_shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            while !self.background_processes.is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
    }

    pub(super) fn has_background_processes(&self, actor_id: &str) -> bool {
        self.background_processes
            .iter()
            .any(|job| job.actor_id == actor_id)
    }

    pub(super) fn cancel_background_processes(&self, actor_id: &str, grant_id: Option<&str>) {
        for job in self.background_processes.iter() {
            if job.actor_id == actor_id && grant_id.is_none_or(|id| job.grant_id == id) {
                job.cancel.cancel();
            }
        }
    }

    pub(super) async fn start_background_process(
        self: &Arc<Self>,
        launch: BackgroundLaunch<'_>,
    ) -> Result<InvokeReply, KernelError> {
        let actor_id = &launch.fence.actor_id;
        let _guard = self.grant_updates.read().await;
        let handle = self.verify_fast_path_handle(
            actor_id,
            launch.fence.epoch,
            &launch.fence.connection_id,
        )?;
        let now = Self::now_ms();
        let grants = handle.grants.read().await;
        let process_args: ProcessRunArgs = serde_json::from_value(launch.req.args.clone())
            .map_err(|error| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid /process.run args: {error}"),
                )
            })?;
        let ctx_check = ConstraintCheckContext {
            virtual_path: Some(&process_args.cwd),
            program: Some(&process_args.program),
            process_args: Some(process_args.args.as_slice()),
            process_env: Some(&process_args.env),
            timeout_ms: Some(launch.timeout_ms),
            ..Default::default()
        };
        let permitted_grant_id =
            match evaluate_capability(&grants, "/process", "run", &ctx_check, now) {
                CapabilityDecision::Allow { grant_id } => Some(grant_id),
                CapabilityDecision::Ask { grant_id } if launch.approved => Some(grant_id),
                _ => None,
            };
        let grant = grants
            .iter()
            .find(|grant| {
                grant.grant_id == launch.expected_grant_id
                    && Some(&grant.grant_id) == permitted_grant_id.as_ref()
            })
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "background process grant changed before launch",
                )
            })?;
        let binding = handle.environment.read().await;
        let binding = binding
            .as_ref()
            .filter(|b| b.environment.kind() == "local")
            .ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "background processes require a local execution environment",
                )
            })?;
        let policy = self.resolve_effective_policy(&handle, binding, Some(grant))?;
        if policy.policy.sandbox != SandboxRequirement::Required {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "background processes require the local sandbox",
            ));
        }
        let environment = self.environments.resolve(&binding.environment).await?;
        let owner = self.storage.get_actor(actor_id)?.ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ActorNotFound,
                "background process owner not found",
            )
        })?;
        let wall_deadline = owner.budget.max_wall_time_ms.map(|limit| {
            owner
                .created_at_ms
                .saturating_add(i64::try_from(limit).unwrap_or(i64::MAX))
        });
        let deadline = [grant.expires_at_ms, wall_deadline]
            .into_iter()
            .flatten()
            .min();
        let timeout_ms = launch.timeout_ms.min(remaining_ms(deadline));
        if timeout_ms == 0 {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "background process grant or owner wall-time budget expired before launch",
            ));
        }

        let job_id = format!("job_{}", Ulid::new());
        let cancel = self.background_shutdown.child_token();
        if cancel.is_cancelled() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "Kernel is shutting down",
            ));
        }
        let req: ProcessRunArgs =
            serde_json::from_value(launch.req.args.clone()).map_err(|error| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid /process.run args: {error}"),
                )
            })?;
        let log = Arc::new(SyncMutex::new(LogState::default()));
        let execution = ProcessExecution {
            environment,
            policy,
            request: ProcessRequest {
                program: req.program,
                args: req.args,
                cwd: req.cwd,
                env: req.env,
                stdin: None,
                timeout_ms: Some(timeout_ms),
                stream: false,
            },
            actor_id: actor_id.clone(),
            call_id: launch.call_id.to_owned(),
            cancel: cancel.clone(),
            log: Arc::clone(&log),
            deadline,
        };
        let usage = UsageTotals {
            invocations: 1,
            ..Default::default()
        };
        let output = json!({ "job_id": job_id, "status": "running", "detached": launch.detached });
        self.background_processes.insert(
            job_id.clone(),
            BackgroundProcess {
                actor_id: actor_id.clone(),
                grant_id: grant.grant_id.clone(),
                cancel,
                log: Arc::clone(&log),
            },
        );
        if let Err(error) = self.storage.start_process_job(
            job_id.clone(),
            launch.detached,
            SettleEffectParams {
                fence: Self::make_fence(actor_id, launch.fence.epoch, &launch.fence.connection_id),
                call_id: launch.call_id.to_owned(),
                idempotency_key: launch.idempotency_key.to_owned(),
                outcome: SettleEffectKind::Settled {
                    result: output.clone(),
                },
                actual_usage: usage.clone(),
            },
        ) {
            self.background_processes.remove(&job_id);
            return Err(error);
        }
        self.publish_new_journal_events(actor_id);

        let host = Arc::clone(self);
        tokio::spawn(async move {
            let mut outcome = Self::run_background_process(execution).await;
            let snapshot = {
                let mut log = log.lock().expect("job output lock");
                log.close();
                StoredLog {
                    chunks: log.chunks.clone(),
                    last_seq: log.last_seq,
                }
            };
            outcome["last_seq"] = json!(snapshot.last_seq);
            if let Some(dir) = host.config.process_job_log_dir.clone() {
                let log_id = job_id.clone();
                match tokio::task::spawn_blocking(move || snapshot.persist(&dir, &log_id)).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => warn!(%job_id, %error, "could not persist job logs"),
                    Err(error) => warn!(%job_id, %error, "job log writer did not complete"),
                }
            }
            host.finished_process_logs.insert(job_id.clone(), log);
            // Keep the marker if persistence fails. A restart can emit "unknown" without replaying it.
            let persisted = host
                .storage
                .finish_process_job(&job_id, outcome, Self::now_ms());
            host.background_processes.remove(&job_id);
            match persisted {
                Ok(Some((owner, admitted))) => {
                    host.publish_new_journal_events(&owner);
                    host.post_admit_notify(&owner, admitted.should_wake, admitted.is_steer)
                        .await;
                }
                Ok(None) => {}
                Err(error) => {
                    warn!(%job_id, %error, "could not persist background process completion")
                }
            }
        });
        Ok(InvokeReply {
            effect_status: InvokeEffectStatus::Settled,
            output: Some(output),
            usage: Some(usage),
            trap_id: None,
        })
    }

    async fn run_background_process(mut execution: ProcessExecution) -> JsonValue {
        if execution.cancel.is_cancelled() {
            return json!({ "status": "cancelled" });
        }
        let timeout_ms = execution
            .request
            .timeout_ms
            .unwrap_or(DEFAULT_BACKGROUND_TIMEOUT_MS)
            .min(remaining_ms(execution.deadline));
        if timeout_ms == 0 {
            return json!({ "status": "cancelled", "error": "grant or owner wall-time budget expired before process start" });
        }
        execution.request.timeout_ms = Some(timeout_ms);
        let observe_output = Arc::new(move |stream: &'static str, chunk: &[u8]| {
            execution
                .log
                .lock()
                .expect("job output lock")
                .observe(stream, chunk);
        });
        let io = ProcessIo {
            actor_id: execution.actor_id,
            call_id: execution.call_id,
            cancel: execution.cancel,
            delta_tx: None,
            observe_output: Some(observe_output),
        };
        match execution
            .environment
            .run_process(execution.request, &execution.policy, io)
            .await
        {
            Ok(outcome) => {
                let status = if outcome.timed_out {
                    "timed_out"
                } else if outcome.exit_code == Some(0) {
                    "succeeded"
                } else {
                    "failed"
                };
                let result = ProcessRunResult {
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
                json!({ "status": status, "result": bounded_result(json!(result)) })
            }
            Err(error) if error.code == KernelErrorCode::Cancelled => {
                json!({ "status": "cancelled" })
            }
            Err(error) => json!({
                "status": "failed",
                "error": error.message.chars().take(1024).collect::<String>(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_timeout_only_applies_when_requested_and_cannot_widen_call_limit() {
        let mut args = json!({ "program": "/bin/true", "cwd": "/workspace", "timeout_ms": 400 });
        assert_eq!(background_timeout(&args, Some(200)).unwrap(), None);
        args["background"] = json!(true);
        assert_eq!(background_timeout(&args, Some(200)).unwrap(), Some(200));
        assert_eq!(background_timeout(&args, Some(900)).unwrap(), Some(400));
        args["timeout_ms"] = json!(u64::MAX);
        assert_eq!(
            background_timeout(&args, None).unwrap(),
            Some(MAX_BACKGROUND_TIMEOUT_MS)
        );
        assert_eq!(
            background_timeout(&args, Some(0)).unwrap_err().code,
            KernelErrorCode::InvalidArgument
        );
        args["stdin"] = json!("text");
        assert_eq!(
            background_timeout(&args, None).unwrap_err().code,
            KernelErrorCode::InvalidArgument
        );
    }

    #[test]
    fn process_mode_preserves_foreground_and_rejects_non_boolean_hints() {
        assert_eq!(process_mode(&json!({})).unwrap(), None);
        assert_eq!(
            process_mode(&json!({"detachable": true})).unwrap(),
            Some(false)
        );
        assert_eq!(
            process_mode(&json!({"detachable": true, "background": true})).unwrap(),
            Some(true)
        );
        assert_eq!(
            process_mode(&json!({"detachable": 1})).unwrap_err().code,
            KernelErrorCode::InvalidArgument
        );
    }

    #[test]
    fn retained_output_resumes_by_cursor_and_reports_dropped_chunks() {
        let mut log = LogState::default();
        log.observe("stdout", &[0xE7, 0x95]);
        log.observe("stderr", b"error");
        log.observe("stdout", &[0x8C, b'\n']);
        let (page, cursor, gap) = log.page(0);
        assert_eq!((page.len(), cursor, gap), (2, 2, false));
        assert_eq!(page[0].stream, "stderr");
        assert_eq!(page[1].text, "界\n");

        for _ in 0..MAX_LOG_CHUNKS + 5 {
            log.observe("stdout", &[b'a'; 1024]);
        }
        let (page, cursor, gap) = log.page(0);
        assert_eq!(page.len(), CHUNKS_PER_PAGE);
        assert!(gap);
        assert!(log.bytes <= MAX_LOG_BYTES);
        let (second, _, gap) = log.page(cursor);
        assert!(!gap);
        assert_eq!(second[0].seq, cursor + 1);
    }

    #[cfg(unix)]
    #[test]
    fn completed_log_reopens_by_cursor() {
        let temp_dir = std::env::temp_dir().join(format!("duya-log-test-{}", Ulid::new()));
        let id = format!("job_{}", Ulid::new());
        let mut log = LogState::default();
        log.append("stdout", "first".into());
        log.append("stderr", "second".into());
        StoredLog {
            chunks: log.chunks,
            last_seq: log.last_seq,
        }
        .persist(&temp_dir, &id)
        .unwrap();
        let reopened = StoredLog::read(&temp_dir, &id).unwrap();
        let (page, cursor, gap) = reopened.page(1);
        assert_eq!((page.len(), cursor, gap), (1, 2, false));
        assert_eq!(page[0].text, "second");
        std::fs::remove_dir_all(temp_dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn expired_retained_output_and_orphan_temp_are_deleted() {
        let dir = std::env::temp_dir().join(format!("duya-log-expired-{}", Ulid::new()));
        std::fs::create_dir(&dir).unwrap();
        let id = format!("job_{}", Ulid::new());
        let json = dir.join(format!("{id}.json"));
        let partial = dir.join(format!("{id}.tmp"));
        let unrelated = dir.join("keep");
        for path in [&json, &partial, &unrelated] {
            let file = std::fs::File::create(path).unwrap();
            file.set_times(std::fs::FileTimes::new().set_modified(
                SystemTime::now() - LOG_TTL - Duration::from_secs(60),
            )).unwrap();
        }
        assert!(StoredLog::read(&dir, &id).is_none());
        prune_log_directory(&dir).unwrap();
        assert!(!json.exists() && !partial.exists() && unrelated.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn terminal_output_is_bounded_on_utf8_boundaries() {
        let stdout = format!("a{}", "界".repeat(MAX_MAILBOX_OUTPUT_BYTES));
        let bound = bounded_result(json!({ "stdout": stdout, "stderr": "short", "exit_code": 0 }));
        let len = bound["stdout"].as_str().unwrap().len();
        assert!(len <= MAX_MAILBOX_OUTPUT_BYTES && len + 2 >= MAX_MAILBOX_OUTPUT_BYTES);
        assert_eq!(bound["stderr"], "short");
        assert_eq!(bound["output_truncated"], true);
    }
}
