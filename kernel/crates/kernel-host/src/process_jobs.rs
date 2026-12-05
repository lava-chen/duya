//! The first background job form uses the existing local sandbox process driver.
//! The intent ledger owns launch deduplication; a separate durable marker owns completion.
use super::*;

use duya_protocol::SandboxRequirement;
use kernel_drivers::process::ProcessRunArgs;

const MAX_BACKGROUND_TIMEOUT_MS: u64 = 3_600_000;
const DEFAULT_BACKGROUND_TIMEOUT_MS: u64 = 60_000;
const MAX_MAILBOX_OUTPUT_BYTES: usize = 8 * 1024;

pub(super) struct BackgroundProcess {
    actor_id: ActorId,
    grant_id: GrantId,
    cancel: CancellationToken,
}

pub(super) struct BackgroundLaunch<'a> {
    pub fence: LeaseFence,
    pub req: &'a InvokeRequest,
    pub call_id: &'a str,
    pub idempotency_key: &'a str,
    pub expected_grant_id: &'a str,
    pub approved: bool,
    pub timeout_ms: u64,
}

pub(super) fn background_timeout(
    args: &JsonValue,
    invoke_timeout: Option<u64>,
) -> Result<Option<u64>, KernelError> {
    match args.get("background") {
        None | Some(serde_json::Value::Bool(false)) => return Ok(None),
        Some(serde_json::Value::Bool(true)) => {}
        _ => {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "/process.run background must be boolean",
            ));
        }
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
            let mut end = MAX_MAILBOX_OUTPUT_BYTES;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            output[key] = json!(&text[..end]);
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

impl KernelHost {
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
        let _guard = self.grant_updates.lock().await;
        let handle = self.verify_fast_path_handle(
            actor_id,
            launch.fence.epoch,
            &launch.fence.connection_id,
        )?;
        let now = Self::now_ms();
        let grants = handle.grants.read().await;
        let ctx_check = ConstraintCheckContext {
            virtual_path: launch.req.args.get("cwd").and_then(JsonValue::as_str),
            program: launch.req.args.get("program").and_then(JsonValue::as_str),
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
        let policy = compile_effective_policy(binding, Some(grant), &self.compile_opts)?;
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
        let mut args = launch.req.args.clone();
        args["timeout_ms"] = json!(timeout_ms);
        let ctx = DispatchContext {
            actor_id: actor_id.clone(),
            call_id: launch.call_id.to_owned(),
            mounts: handle.mounts.read().await.clone(),
            stream: false,
            timeout_ms: Some(timeout_ms),
            cancel: cancel.clone(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: grant.constraints.max_bytes,
            environment: Some(environment),
            effective_policy: Some(policy),
        };
        let usage = UsageTotals {
            invocations: 1,
            ..Default::default()
        };
        let output = json!({ "job_id": job_id, "status": "running" });
        self.background_processes.insert(
            job_id.clone(),
            BackgroundProcess {
                actor_id: actor_id.clone(),
                grant_id: grant.grant_id.clone(),
                cancel,
            },
        );
        if let Err(error) = self.storage.start_process_job(
            job_id.clone(),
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
            let outcome = host.run_background_process(ctx, args, deadline).await;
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

    async fn run_background_process(
        &self,
        ctx: DispatchContext,
        mut args: JsonValue,
        deadline: Option<TimestampMs>,
    ) -> JsonValue {
        if ctx.cancel.is_cancelled() {
            return json!({ "status": "cancelled" });
        }
        let timeout_ms = ctx
            .timeout_ms
            .unwrap_or(DEFAULT_BACKGROUND_TIMEOUT_MS)
            .min(remaining_ms(deadline));
        if timeout_ms == 0 {
            return json!({ "status": "cancelled", "error": "grant or owner wall-time budget expired before process start" });
        }
        args["timeout_ms"] = json!(timeout_ms);
        match self.drivers.dispatch("/process", "run", args, ctx).await {
            Ok(outcome) => {
                let status = if outcome.output["timed_out"] == json!(true) {
                    "timed_out"
                } else if outcome.output["exit_code"] == json!(0) {
                    "succeeded"
                } else {
                    "failed"
                };
                json!({ "status": status, "result": bounded_result(outcome.output) })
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
    fn terminal_output_is_bounded_on_utf8_boundaries() {
        let stdout = format!("a{}", "界".repeat(MAX_MAILBOX_OUTPUT_BYTES));
        let bound = bounded_result(json!({ "stdout": stdout, "stderr": "short", "exit_code": 0 }));
        let len = bound["stdout"].as_str().unwrap().len();
        assert!(len <= MAX_MAILBOX_OUTPUT_BYTES && len + 2 >= MAX_MAILBOX_OUTPUT_BYTES);
        assert_eq!(bound["stderr"], "short");
        assert_eq!(bound["output_truncated"], true);
    }
}
