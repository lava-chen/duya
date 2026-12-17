//! Multiplexed NDJSON provider server implementing `duya-protocol`'s external provider ABI.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use duya_protocol::{
    JsonValue, KernelError, KernelErrorCode, MAX_FRAME_BYTES, UsageTotals, WireFrame,
};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::backend::{
    GuardState, InputOp, InputPermit, MouseButton, PlatformBackend, UiTreeSnapshot,
};
use crate::frame_ring::{CursorHistoryRing, FrameRing, diff_ratio, region_diff_ratio};
use crate::protocol::{
    AcquireSessionArgs, CompletionPredicate, HudClearArgs, HudUpdateArgs, MotorExecutionResult,
    MotorOutcome, ObserveSnapshotArgs, PlayTrajectoryArgs, ReleaseSessionArgs, RenewSessionArgs,
    RunMotorMicroTaskArgs, SemanticActionArgs, SemanticOp, WorldStateSnapshot,
    desktop_resource_descriptors,
};
use crate::safety::{SafetyDecision, evaluate_motor_task, evaluate_semantic_action};
use crate::session::{SessionError, SessionManager};

pub struct ProviderServer {
    backend: Arc<dyn PlatformBackend>,
    guard: Arc<GuardState>,
    input_lane: Mutex<()>,
    release_failed: AtomicBool,
    sessions: Arc<SessionManager>,
    frame_ring: Arc<Mutex<FrameRing>>,
    cursor_history: Arc<Mutex<CursorHistoryRing>>,
}

impl ProviderServer {
    pub fn new(backend: Arc<dyn PlatformBackend>, guard: Arc<GuardState>) -> Self {
        let sessions = Arc::new(SessionManager::new(Arc::clone(&guard)));
        Self::with_shared(
            backend,
            guard,
            sessions,
            Arc::new(Mutex::new(FrameRing::new())),
            Arc::new(Mutex::new(CursorHistoryRing::new())),
        )
    }

    pub fn with_shared(
        backend: Arc<dyn PlatformBackend>,
        guard: Arc<GuardState>,
        sessions: Arc<SessionManager>,
        frame_ring: Arc<Mutex<FrameRing>>,
        cursor_history: Arc<Mutex<CursorHistoryRing>>,
    ) -> Self {
        Self {
            input_lane: Mutex::new(()),
            release_failed: AtomicBool::new(false),
            backend,
            guard,
            sessions,
            frame_ring,
            cursor_history,
        }
    }

    pub fn sessions(&self) -> &Arc<SessionManager> {
        &self.sessions
    }

    pub fn guard(&self) -> &Arc<GuardState> {
        &self.guard
    }

    pub fn frame_ring(&self) -> &Arc<Mutex<FrameRing>> {
        &self.frame_ring
    }

    pub fn cursor_history(&self) -> &Arc<Mutex<CursorHistoryRing>> {
        &self.cursor_history
    }

    pub async fn serve_stream<S>(self: Arc<Self>, stream: S, shutdown: CancellationToken)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (read_half, mut write_half) = tokio::io::split(stream);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<WireFrame>();

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                match serde_json::to_string(&frame) {
                    Ok(mut line) => {
                        line.push('\n');
                        if line.len() > MAX_FRAME_BYTES {
                            warn!(
                                bytes = line.len(),
                                "refusing to send frame > MAX_FRAME_BYTES"
                            );
                            continue;
                        }
                        if write_half.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = write_half.flush().await;
                    }
                    Err(e) => warn!(error = %e, "failed to serialize provider reply frame"),
                }
            }
        });

        let inflight: Arc<Mutex<HashMap<String, CancellationToken>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let seen_actors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let mut reader = BufReader::new(read_half);
        let mut buf = Vec::new();

        loop {
            buf.clear();
            let n = tokio::select! {
                _ = shutdown.cancelled() => break,
                res = reader.read_until(b'\n', &mut buf) => match res {
                    Ok(n) => n,
                    Err(e) => {
                        debug!(error = %e, "provider connection read error");
                        break;
                    }
                }
            };
            if n == 0 {
                break;
            }
            if buf.len() > MAX_FRAME_BYTES {
                let _ = out_tx.send(WireFrame::Reply {
                    id: "frame_error".into(),
                    ok: false,
                    result: None,
                    error: Some(KernelError::new(
                        KernelErrorCode::FrameTooLarge,
                        "provider request frame exceeded 4 MiB limit",
                    )),
                });
                break;
            }

            let line = match std::str::from_utf8(&buf) {
                Ok(s) => s.trim(),
                Err(_) => {
                    let _ = out_tx.send(WireFrame::Reply {
                        id: "frame_error".into(),
                        ok: false,
                        result: None,
                        error: Some(KernelError::new(
                            KernelErrorCode::InvalidFrame,
                            "non-UTF-8 provider frame",
                        )),
                    });
                    continue;
                }
            };
            if line.is_empty() {
                continue;
            }

            let frame: WireFrame = match serde_json::from_str(line) {
                Ok(f) => f,
                Err(e) => {
                    let _ = out_tx.send(WireFrame::Reply {
                        id: "frame_error".into(),
                        ok: false,
                        result: None,
                        error: Some(KernelError::new(
                            KernelErrorCode::InvalidFrame,
                            format!("invalid provider JSON frame: {e}"),
                        )),
                    });
                    continue;
                }
            };

            let WireFrame::Call {
                id, op, payload, ..
            } = frame
            else {
                continue;
            };

            match op.as_str() {
                "provider.list" => {
                    let _ = out_tx.send(WireFrame::Reply {
                        id,
                        ok: true,
                        result: Some(json!({ "descriptors": desktop_resource_descriptors() })),
                        error: None,
                    });
                }
                "provider.cancel" => {
                    if let Some(target_id) =
                        payload.get("target_call_id").and_then(JsonValue::as_str)
                    {
                        let map = inflight.lock().await;
                        if let Some(tok) = map.get(target_id) {
                            tok.cancel();
                        }
                    }
                }
                "provider.invoke" => {
                    let actor_id = payload
                        .get("actor_id")
                        .and_then(JsonValue::as_str)
                        .unwrap_or("unknown")
                        .to_string();
                    {
                        let mut actors = seen_actors.lock().await;
                        if !actors.iter().any(|a| a == &actor_id) {
                            actors.push(actor_id.clone());
                        }
                    }

                    let call_tok = shutdown.child_token();
                    inflight.lock().await.insert(id.clone(), call_tok.clone());

                    let srv = Arc::clone(&self);
                    let tx = out_tx.clone();
                    let inflight_ref = Arc::clone(&inflight);
                    tokio::spawn(async move {
                        let reply = srv.dispatch_invoke(&id, payload, call_tok).await;
                        inflight_ref.lock().await.remove(&id);
                        let _ = tx.send(reply);
                    });
                }
                other => {
                    let _ = out_tx.send(WireFrame::Reply {
                        id,
                        ok: false,
                        result: None,
                        error: Some(KernelError::new(
                            KernelErrorCode::InvalidArgument,
                            format!("unsupported provider op '{other}'"),
                        )),
                    });
                }
            }
        }

        // Connection closed or daemon shutting down: abort in-flight calls on this stream.
        // Aborted emitters run their own release path; an unrelated observer EOF
        // must not release another command's inputs. Note: `duya-kerneld` opens a fresh
        // UnixStream per `provider.invoke`, so normal stream EOF must NOT drop the actor's
        // session lease—only explicit `release`, TTL expiry, preemption, or daemon shutdown does.
        {
            let map = inflight.lock().await;
            for tok in map.values() {
                tok.cancel();
            }
        }
        if shutdown.is_cancelled() {
            let _ = self.release_inputs().await;
            let actors = seen_actors.lock().await.clone();
            for actor_id in actors {
                if self.sessions.release_owned_by(&actor_id).await {
                    let _ = self.backend.clear_overlay().await;
                }
            }
        }
        drop(out_tx);
        let _ = writer_task.await;
    }

    async fn dispatch_invoke(
        &self,
        call_id: &str,
        payload: JsonValue,
        cancel: CancellationToken,
    ) -> WireFrame {
        let actor_id = payload
            .get("actor_id")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string();
        let resource = payload
            .get("resource")
            .and_then(JsonValue::as_str)
            .unwrap_or("");
        let action = payload
            .get("action")
            .and_then(JsonValue::as_str)
            .unwrap_or("");
        let args = payload.get("args").cloned().unwrap_or_else(|| json!({}));

        if actor_id.is_empty() {
            return err_reply(
                call_id,
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "provider.invoke missing actor_id",
                ),
            );
        }

        if requires_physical_preemption(resource, action)
            && !self.backend.capabilities().can_monitor_physical_input
        {
            return err_reply(
                call_id,
                KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    "desktop input is disabled because no physical preemption monitor is active",
                ),
            );
        }

        // Reject overlap rather than buffering a second action behind the first.
        // Cancellation, release and observation never wait for this lane.
        let _input_lane = if requires_physical_preemption(resource, action) {
            if self.release_failed.load(Ordering::SeqCst) {
                return err_reply(
                    call_id,
                    KernelError::new(
                        KernelErrorCode::CapabilityDenied,
                        "prior input release unconfirmed; restart desktop provider",
                    ),
                );
            }
            let Ok(lane) = self.input_lane.try_lock() else {
                return err_reply(
                    call_id,
                    KernelError::new(
                        KernelErrorCode::Cancelled,
                        "desktop input already in progress",
                    ),
                );
            };
            Some(lane)
        } else {
            None
        };
        let res = match (resource, action) {
            ("/ext/desktop/observe", "capabilities") => self.handle_capabilities().await,
            ("/ext/desktop/observe", "snapshot") => self.handle_observe(args).await,
            ("/ext/desktop/session", "acquire") => {
                self.handle_session_acquire(&actor_id, args).await
            }
            ("/ext/desktop/session", "renew") => self.handle_session_renew(&actor_id, args).await,
            ("/ext/desktop/session", "release") => {
                self.handle_session_release(&actor_id, args).await
            }
            ("/ext/desktop/hud", "update") => self.handle_hud_update(&actor_id, args).await,
            ("/ext/desktop/hud", "clear") => self.handle_hud_clear(&actor_id, args).await,
            ("/ext/desktop/semantic", "execute") => {
                self.handle_semantic(&actor_id, args, false, cancel).await
            }
            ("/ext/desktop/sensitive", "execute") => {
                self.handle_semantic(&actor_id, args, true, cancel).await
            }
            ("/ext/desktop/motor", "run") => self.handle_motor(&actor_id, args, cancel).await,
            ("/ext/desktop/motor", "play_trajectory") => {
                self.handle_play_trajectory(&actor_id, args, cancel).await
            }
            _ => Err(KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("unknown desktop resource '{resource}:{action}'"),
            )),
        };

        match res {
            Ok(output) => WireFrame::Reply {
                id: call_id.to_string(),
                ok: true,
                result: Some(json!({
                    "output": output,
                    "usage": default_usage(),
                })),
                error: None,
            },
            Err(err) => err_reply(call_id, err),
        }
    }

    async fn handle_capabilities(&self) -> Result<JsonValue, KernelError> {
        let caps = self.backend.capabilities();
        let displays = self
            .backend
            .list_displays()
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        Ok(json!({
            "backend": self.backend.name(),
            "capabilities": caps,
            "displays": displays,
        }))
    }

    async fn handle_observe(&self, args_val: JsonValue) -> Result<JsonValue, KernelError> {
        let args: ObserveSnapshotArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid observe args: {e}"),
            )
        })?;

        let frame = self
            .backend
            .capture_frame(args.display_id.as_deref())
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        let displays = self
            .backend
            .list_displays()
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        let caps = self.backend.capabilities();

        let (frame_seq, captured_at_us, frame_diff_hash, jpeg_base64) = {
            let mut ring = self.frame_ring.lock().await;
            let slot = ring.push(frame);
            let encoded = if args.include_jpeg_base64 {
                // Phase 1 lightweight preview payload: compact 64x36 luma thumbnail base64.
                // Raw full-res RGBA buffers remain strictly inside provider RAM.
                let _max_edge = args.max_edge_px;
                Some(base64::engine::general_purpose::STANDARD.encode(slot.thumb_luma))
            } else {
                None
            };
            (
                slot.frame_seq,
                slot.frame.captured_at_us,
                slot.frame_hash,
                encoded,
            )
        };

        let ui = if args.include_ui_tree {
            self.backend
                .inspect_ui_tree(128)
                .await
                .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?
        } else {
            UiTreeSnapshot::default()
        };

        let snap = WorldStateSnapshot {
            frame_seq,
            captured_at_us,
            ui_epoch: ui.ui_epoch,
            displays,
            capabilities: caps,
            active_app_id: ui.active_app_id,
            active_window_title: ui.active_window_title,
            cursor_logical_xy: ui.cursor_logical_xy,
            frame_diff_hash,
            elements: ui.elements,
            jpeg_base64,
        };
        serde_json::to_value(snap)
            .map_err(|e| KernelError::new(KernelErrorCode::InternalError, e.to_string()))
    }

    async fn handle_session_acquire(
        &self,
        actor_id: &str,
        args_val: JsonValue,
    ) -> Result<JsonValue, KernelError> {
        let args: AcquireSessionArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid session acquire args: {e}"),
            )
        })?;
        let lease = self
            .sessions
            .acquire(actor_id, args, SessionManager::now_ms())
            .await
            .map_err(session_err_to_kernel)?;
        serde_json::to_value(lease)
            .map_err(|e| KernelError::new(KernelErrorCode::InternalError, e.to_string()))
    }

    async fn handle_session_renew(
        &self,
        actor_id: &str,
        args_val: JsonValue,
    ) -> Result<JsonValue, KernelError> {
        let args: RenewSessionArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid session renew args: {e}"),
            )
        })?;
        let lease = self
            .sessions
            .renew(actor_id, args, SessionManager::now_ms())
            .await
            .map_err(session_err_to_kernel)?;
        serde_json::to_value(lease)
            .map_err(|e| KernelError::new(KernelErrorCode::InternalError, e.to_string()))
    }

    fn input_permit(
        &self,
        session: &crate::session::ActiveControlSession,
        fence: &crate::protocol::ExecutionFence,
        cancel: CancellationToken,
    ) -> Result<InputPermit, KernelError> {
        let permit = InputPermit {
            guard: self.guard.clone(),
            expected_gen: session.base_abort_gen,
            expires_at_ms: session
                .expires_at_ms
                .min(fence.deadline_ms.unwrap_or(u64::MAX)),
            cancel,
        };
        if !self.backend.capabilities().can_monitor_physical_input || permit.check().is_err() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "input no longer authorized",
            ));
        }
        Ok(permit)
    }

    async fn emit_guarded(&self, op: InputOp, permit: &InputPermit) -> Result<(), EmitAbort> {
        tokio::select! {
            biased;
            _ = permit.cancel.cancelled() => Err(EmitAbort::Cancelled),
            _ = permit.stopped() => Err(EmitAbort::Preempted),
            result = self.backend.emit_input(op, permit.clone()) => result.map_err(EmitAbort::Backend),
        }
    }

    async fn release_inputs(&self) -> Result<(), KernelError> {
        match tokio::time::timeout(
            Duration::from_millis(250),
            self.backend.release_all_inputs(),
        )
        .await
        {
            Ok(Ok(())) => Ok(()),
            _ => {
                self.release_failed.store(true, Ordering::SeqCst);
                warn!("desktop release could not be confirmed; revoking input");
                self.guard
                    .trigger_preempt_with_reason(crate::protocol::PreemptionReason::SessionRevoked);
                Err(KernelError::new(
                    KernelErrorCode::EffectUnknown,
                    "desktop input release could not be confirmed",
                ))
            }
        }
    }

    async fn handle_session_release(
        &self,
        actor_id: &str,
        args_val: JsonValue,
    ) -> Result<JsonValue, KernelError> {
        let args: ReleaseSessionArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid session release args: {e}"),
            )
        })?;
        let had_hud = self
            .sessions
            .release(actor_id, &args)
            .await
            .map_err(session_err_to_kernel)?;
        self.release_inputs().await?;
        if had_hud {
            let _ = self.backend.clear_overlay().await;
        }
        Ok(json!({ "released": true, "hud_cleared": had_hud }))
    }

    async fn handle_hud_update(
        &self,
        actor_id: &str,
        args_val: JsonValue,
    ) -> Result<JsonValue, KernelError> {
        let args: HudUpdateArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid hud update args: {e}"),
            )
        })?;
        self.sessions
            .validate_and_mark_hud(actor_id, &args.session_id, SessionManager::now_ms(), true)
            .await
            .map_err(session_err_to_kernel)?;
        self.backend
            .update_overlay(args)
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        Ok(json!({ "ok": true }))
    }

    async fn handle_hud_clear(
        &self,
        actor_id: &str,
        args_val: JsonValue,
    ) -> Result<JsonValue, KernelError> {
        let args: HudClearArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid hud clear args: {e}"),
            )
        })?;
        if let Some(session_id) = args.session_id.as_deref() {
            self.sessions
                .validate_and_mark_hud(actor_id, session_id, SessionManager::now_ms(), false)
                .await
                .map_err(session_err_to_kernel)?;
        }
        self.backend
            .clear_overlay()
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        Ok(json!({ "cleared": true }))
    }

    async fn handle_semantic(
        &self,
        actor_id: &str,
        args_val: JsonValue,
        allow_sensitive: bool,
        cancel: CancellationToken,
    ) -> Result<JsonValue, KernelError> {
        let args: SemanticActionArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid semantic args: {e}"),
            )
        })?;

        let started = Instant::now();
        let committed_inputs = Arc::new(AtomicU32::new(0));
        let end_frame_seq = self.frame_ring.lock().await.current_seq();

        let session = match self
            .sessions
            .validate_fence(actor_id, &args.fence, SessionManager::now_ms())
            .await
        {
            Ok(s) => s,
            Err(err) => {
                return motor_result_json(MotorExecutionResult {
                    outcome: err.to_motor_outcome(),
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq,
                    reason: Some(format!("{err:?}")),
                });
            }
        };

        self.guard.arm_takeover(session.base_abort_gen);
        let ui = self
            .backend
            .inspect_ui_tree(128)
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;

        match evaluate_semantic_action(&session.scope, &ui, &args) {
            SafetyDecision::Allow => {}
            SafetyDecision::DenyScope { reason } => {
                return motor_result_json(MotorExecutionResult {
                    outcome: MotorOutcome::ScopeViolation,
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: ui.cursor_logical_xy,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq,
                    reason: Some(reason),
                });
            }
            SafetyDecision::EscalateSensitive { reason } => {
                if !allow_sensitive {
                    return motor_result_json(MotorExecutionResult {
                        outcome: MotorOutcome::EscalateSensitiveRequired,
                        steps_executed: 0,
                        committed_input_count: 0,
                        final_cursor_xy: ui.cursor_logical_xy,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                        end_frame_seq,
                        reason: Some(reason),
                    });
                }
            }
        }

        let op = build_input_op(&ui, &args)?;
        if cancel.is_cancelled() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "cancelled before OS input emission",
            ));
        }

        // Increment before dispatching real OS input so crashes/cancels after emission
        // surface strictly as EffectStatus::Unknown instead of silently replaying.
        let permit = self.input_permit(&session, &args.fence, cancel)?;
        self.guard.set_acting(true);
        committed_inputs.fetch_add(1, Ordering::SeqCst);

        let emit_res = self.emit_guarded(op, &permit).await;
        self.guard.set_acting(false);

        let count = committed_inputs.load(Ordering::SeqCst);
        if let Err(abort) = emit_res {
            let _ = self.release_inputs().await;
            let reason = match abort {
                EmitAbort::Cancelled => "cancelled after OS input emission".to_string(),
                EmitAbort::Preempted => "human preempted after OS input emission".to_string(),
                EmitAbort::Backend(e) => format!("backend failure after OS input emission: {e}"),
            };
            return Err(
                KernelError::new(KernelErrorCode::EffectUnknown, reason).with_details(json!({
                    "outcome": "ambiguous_mutation_error",
                    "committed_input_count": count,
                })),
            );
        }

        let post_ui = self.backend.inspect_ui_tree(32).await.unwrap_or(ui);
        motor_result_json(MotorExecutionResult {
            outcome: MotorOutcome::InputEmittedUnverified,
            steps_executed: 1,
            committed_input_count: count,
            final_cursor_xy: post_ui.cursor_logical_xy,
            elapsed_ms: started.elapsed().as_millis() as u64,
            end_frame_seq,
            reason: Some("input emitted; verify effect via /ext/desktop/observe".into()),
        })
    }

    async fn handle_motor(
        &self,
        actor_id: &str,
        args_val: JsonValue,
        cancel: CancellationToken,
    ) -> Result<JsonValue, KernelError> {
        let args: RunMotorMicroTaskArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid motor args: {e}"),
            )
        })?;

        let started = Instant::now();
        let committed_inputs = Arc::new(AtomicU32::new(0));
        let start_frame_seq = self.frame_ring.lock().await.current_seq();

        let session = match self
            .sessions
            .validate_fence(actor_id, &args.fence, SessionManager::now_ms())
            .await
        {
            Ok(s) => s,
            Err(err) => {
                return motor_result_json(MotorExecutionResult {
                    outcome: err.to_motor_outcome(),
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq: start_frame_seq,
                    reason: Some(format!("{err:?}")),
                });
            }
        };

        self.guard.arm_takeover(session.base_abort_gen);
        let ui = self
            .backend
            .inspect_ui_tree(128)
            .await
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;

        match evaluate_motor_task(&session.scope, &ui, &args) {
            SafetyDecision::Allow => {}
            SafetyDecision::DenyScope { reason } => {
                return motor_result_json(MotorExecutionResult {
                    outcome: MotorOutcome::ScopeViolation,
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: ui.cursor_logical_xy,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq: start_frame_seq,
                    reason: Some(reason),
                });
            }
            SafetyDecision::EscalateSensitive { reason } => {
                return motor_result_json(MotorExecutionResult {
                    outcome: MotorOutcome::EscalateSensitiveRequired,
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: ui.cursor_logical_xy,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq: start_frame_seq,
                    reason: Some(reason),
                });
            }
        }

        if args.max_steps == 0 {
            return motor_result_json(MotorExecutionResult {
                outcome: MotorOutcome::StepBudgetExhausted,
                steps_executed: 0,
                committed_input_count: 0,
                final_cursor_xy: ui.cursor_logical_xy,
                elapsed_ms: started.elapsed().as_millis() as u64,
                end_frame_seq: start_frame_seq,
                reason: Some("max_steps == 0".into()),
            });
        }

        let target_xy = if let Some(r) = &args.target_region {
            [
                r.x.saturating_add((r.w / 2) as i32),
                r.y.saturating_add((r.h / 2) as i32),
            ]
        } else {
            [320, 240]
        };

        if cancel.is_cancelled() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "motor task cancelled before OS input emission",
            ));
        }

        let permit = self.input_permit(&session, &args.fence, cancel)?;
        self.guard.set_acting(true);
        committed_inputs.fetch_add(1, Ordering::SeqCst);

        let op = InputOp::Click {
            x: target_xy[0],
            y: target_xy[1],
            button: MouseButton::Left,
            count: 1,
        };
        let emit_res = self.emit_guarded(op, &permit).await;
        self.guard.set_acting(false);

        let count = committed_inputs.load(Ordering::SeqCst);
        if let Err(abort) = emit_res {
            let _ = self.release_inputs().await;
            let reason = match abort {
                EmitAbort::Cancelled => "motor task cancelled after OS input".to_string(),
                EmitAbort::Preempted => "motor task preempted after OS input".to_string(),
                EmitAbort::Backend(e) => format!("motor backend error after OS input: {e}"),
            };
            return Err(
                KernelError::new(KernelErrorCode::EffectUnknown, reason).with_details(json!({
                    "outcome": "ambiguous_mutation_error",
                    "committed_input_count": count,
                })),
            );
        }

        let outcome = self
            .evaluate_predicate(&args.predicate, start_frame_seq)
            .await;
        let end_frame_seq = self.frame_ring.lock().await.current_seq();
        let post_ui = self.backend.inspect_ui_tree(32).await.unwrap_or(ui);

        motor_result_json(MotorExecutionResult {
            outcome,
            steps_executed: 1,
            committed_input_count: count,
            final_cursor_xy: post_ui.cursor_logical_xy,
            elapsed_ms: started.elapsed().as_millis() as u64,
            end_frame_seq,
            reason: None,
        })
    }

    /// Phase 3 hook: validates fence + scope and replays a bounded cursor trajectory.
    async fn handle_play_trajectory(
        &self,
        actor_id: &str,
        args_val: JsonValue,
        cancel: CancellationToken,
    ) -> Result<JsonValue, KernelError> {
        let args: PlayTrajectoryArgs = serde_json::from_value(args_val).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid play_trajectory args: {e}"),
            )
        })?;
        let started = Instant::now();
        let end_frame_seq = self.frame_ring.lock().await.current_seq();

        let session = match self
            .sessions
            .validate_fence(actor_id, &args.fence, SessionManager::now_ms())
            .await
        {
            Ok(s) => s,
            Err(err) => {
                return motor_result_json(MotorExecutionResult {
                    outcome: err.to_motor_outcome(),
                    steps_executed: 0,
                    committed_input_count: 0,
                    final_cursor_xy: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    end_frame_seq,
                    reason: Some(format!("{err:?}")),
                });
            }
        };

        self.guard.arm_takeover(session.base_abort_gen);
        if !session.scope.allowed_regions.is_empty()
            && let Some(outside) = args.points.iter().find(|pt| {
                !session
                    .scope
                    .allowed_regions
                    .iter()
                    .any(|r| r.contains_point(pt.x, pt.y))
            })
        {
            return motor_result_json(MotorExecutionResult {
                outcome: MotorOutcome::ScopeViolation,
                steps_executed: 0,
                committed_input_count: 0,
                final_cursor_xy: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
                end_frame_seq,
                reason: Some(format!(
                    "trajectory point [{}, {}] outside allowed_regions",
                    outside.x, outside.y
                )),
            });
        }

        if cancel.is_cancelled() {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                "trajectory cancelled before input",
            ));
        }

        let permit = self.input_permit(&session, &args.fence, cancel)?;
        // A motion grant alone never authorizes a click. Bind a unique control
        // before moving, then require that same control under the pointer after
        // the final dwell. Pure vision backends without this proof stay motion-only.
        let click_target = if args.click_at_end {
            let Some(point) = args.points.last() else {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "click requires a final point",
                ));
            };
            let ui = tokio::select! {
                biased;
                _ = permit.stopped() => return Err(KernelError::new(KernelErrorCode::Cancelled, "trajectory stopped")),
                r = self.backend.inspect_ui_tree(128) => r.map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?,
            };
            let Some(binding) =
                bind_trajectory_click(&session.scope, &args.fence, &ui, point.x, point.y)
            else {
                return motor_result_json(MotorExecutionResult {
                    outcome: MotorOutcome::EscalateSensitiveRequired,
                    steps_executed: 0, committed_input_count: 0, final_cursor_xy: None,
                    elapsed_ms: started.elapsed().as_millis() as u64, end_frame_seq,
                    reason: Some("trajectory click requires an unambiguous, non-sensitive control in a verified application".into()),
                });
            };
            Some(binding)
        } else {
            None
        };
        let mut committed = 0u32;
        self.guard.set_acting(true);
        // Use exactly the same fenced path for the final click as for moves.
        // A stop during the last dwell must never fall through to that click.
        let moves = args.points.iter().map(|p| {
            (
                InputOp::MoveMouse {
                    x: p.x,
                    y: p.y,
                    display_id: None,
                },
                p.dt_ms,
            )
        });
        let click = args.points.last().filter(|_| args.click_at_end).map(|p| {
            (
                InputOp::Click {
                    x: p.x,
                    y: p.y,
                    button: MouseButton::Left,
                    count: 1,
                },
                0,
            )
        });
        let result = async {
            for (op, delay_ms) in moves.chain(click) {
                if permit.check().is_err() { return Err(EmitAbort::Preempted); }
                if let InputOp::Click { x, y, .. } = &op {
                    let ui = tokio::select! {
                        biased;
                        _ = permit.stopped() => return Err(EmitAbort::Preempted),
                        r = self.backend.inspect_ui_tree(128) => r.map_err(EmitAbort::Backend)?,
                    };
                    let binding = bind_trajectory_click(&session.scope, &args.fence, &ui, *x, *y);
                    if binding.is_none() || binding != click_target {
                        return Err(EmitAbort::Backend(anyhow::anyhow!("trajectory click target changed or became unsafe")));
                    }
                }
                committed += 1;
                self.emit_guarded(op, &permit).await?;
                if delay_ms > 0 {
                    tokio::select! {
                        biased;
                        _ = permit.stopped() => return Err(EmitAbort::Preempted),
                        _ = tokio::time::sleep(Duration::from_millis(u64::from(delay_ms.min(250)))) => {},
                    }
                }
            }
            Ok(())
        }.await;
        self.guard.set_acting(false);
        if let Err(abort) = result {
            let _ = self.release_inputs().await;
            let code = if committed == 0 {
                KernelErrorCode::Cancelled
            } else {
                KernelErrorCode::EffectUnknown
            };
            let reason = match abort {
                EmitAbort::Backend(e) => format!("trajectory emission failed: {e}"),
                _ => "trajectory cancelled, expired or preempted".to_owned(),
            };
            return Err(KernelError::new(code, reason)
                .with_details(json!({ "committed_input_count": committed })));
        }

        motor_result_json(MotorExecutionResult {
            outcome: MotorOutcome::InputEmittedUnverified,
            steps_executed: args.points.len().min(u16::MAX as usize) as u16,
            committed_input_count: committed,
            final_cursor_xy: args.points.last().map(|p| [p.x as f32, p.y as f32]),
            elapsed_ms: started.elapsed().as_millis() as u64,
            end_frame_seq,
            reason: None,
        })
    }

    async fn evaluate_predicate(
        &self,
        predicate: &CompletionPredicate,
        baseline_seq: u64,
    ) -> MotorOutcome {
        match predicate {
            CompletionPredicate::InputEmittedUnverified { settle_ms } => {
                if *settle_ms > 0 {
                    tokio::time::sleep(Duration::from_millis((*settle_ms).min(1_000) as u64)).await;
                }
                MotorOutcome::InputEmittedUnverified
            }
            CompletionPredicate::WindowFocusChanged { expected_app_id } => {
                if let Ok(ui) = self.backend.inspect_ui_tree(16).await {
                    let matched = match expected_app_id {
                        Some(expected) => ui.active_app_id.as_deref() == Some(expected.as_str()),
                        None => ui.active_app_id.is_some(),
                    };
                    if matched {
                        return MotorOutcome::PredicateMatched;
                    }
                }
                MotorOutcome::StepBudgetExhausted
            }
            CompletionPredicate::UiStateEquals {
                element_id,
                state,
                value,
            } => {
                if let Ok(ui) = self.backend.inspect_ui_tree(128).await
                    && let Some(node) = ui.elements.iter().find(|n| n.element_id == *element_id)
                {
                    let has_state = node.states.iter().any(|s| s == state);
                    if has_state == *value {
                        return MotorOutcome::PredicateMatched;
                    }
                }
                MotorOutcome::StepBudgetExhausted
            }
            CompletionPredicate::PixelRegionChanged {
                x,
                y,
                w,
                h,
                min_diff_ratio,
            } => {
                if let Ok(frame) = self.backend.capture_frame(None).await {
                    let mut ring = self.frame_ring.lock().await;
                    let baseline_thumb = ring.get_by_seq(baseline_seq).map(|s| s.thumb_luma);
                    let current = ring.push(frame);
                    let ratio = if let Some(prev) = baseline_thumb {
                        region_diff_ratio(
                            &prev,
                            &current.thumb_luma,
                            current.frame.width,
                            current.frame.height,
                            [*x, *y, *w, *h],
                            12,
                        )
                    } else {
                        diff_ratio(&current.thumb_luma, &current.thumb_luma, 12)
                    };
                    if ratio >= *min_diff_ratio {
                        return MotorOutcome::PredicateMatched;
                    }
                }
                MotorOutcome::StepBudgetExhausted
            }
            CompletionPredicate::EngineStatusComplete { .. } => MotorOutcome::EngineImpossible,
        }
    }
}

fn bind_trajectory_click(
    scope: &crate::protocol::SessionScope,
    fence: &crate::protocol::ExecutionFence,
    ui: &UiTreeSnapshot,
    x: i32,
    y: i32,
) -> Option<(String, Option<String>, crate::protocol::CompactUiNode)> {
    let app = ui
        .active_app_id
        .as_ref()
        .filter(|id| !id.trim().is_empty())?;
    let mut candidates = ui.elements.iter().filter(|n| {
        let [left, top, width, height] = n.logical_bbox;
        width > 0
            && height > 0
            && x >= left
            && y >= top
            && left.checked_add(width).is_some_and(|r| x < r)
            && top.checked_add(height).is_some_and(|b| y < b)
    });
    let node = candidates.next()?;
    if candidates.next().is_some()
        || node.element_id.trim().is_empty()
        || ui
            .elements
            .iter()
            .filter(|n| n.element_id == node.element_id)
            .count()
            != 1
    {
        return None;
    }
    let action = SemanticActionArgs {
        fence: fence.clone(),
        action: SemanticOp::Click,
        target_element_id: Some(node.element_id.clone()),
        target_point: None,
        text: None,
        keys: None,
        scroll_delta: None,
    };
    (evaluate_semantic_action(scope, ui, &action) == SafetyDecision::Allow)
        .then(|| (app.clone(), ui.active_window_title.clone(), node.clone()))
}

enum EmitAbort {
    Cancelled,
    Preempted,
    Backend(anyhow::Error),
}

fn build_input_op(ui: &UiTreeSnapshot, args: &SemanticActionArgs) -> Result<InputOp, KernelError> {
    let target_xy = if let Some(id) = args.target_element_id.as_deref() {
        ui.elements.iter().find(|n| n.element_id == id).map(|n| {
            [
                n.logical_bbox[0].saturating_add(n.logical_bbox[2] / 2),
                n.logical_bbox[1].saturating_add(n.logical_bbox[3] / 2),
            ]
        })
    } else {
        args.target_point
    };

    match args.action {
        SemanticOp::Click => {
            let [x, y] = target_xy.ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "click requires target_element_id or target_point",
                )
            })?;
            Ok(InputOp::Click {
                x,
                y,
                button: MouseButton::Left,
                count: 1,
            })
        }
        SemanticOp::DoubleClick => {
            let [x, y] = target_xy.ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "double_click requires target_element_id or target_point",
                )
            })?;
            Ok(InputOp::Click {
                x,
                y,
                button: MouseButton::Left,
                count: 2,
            })
        }
        SemanticOp::RightClick => {
            let [x, y] = target_xy.ok_or_else(|| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "right_click requires target_element_id or target_point",
                )
            })?;
            Ok(InputOp::Click {
                x,
                y,
                button: MouseButton::Right,
                count: 1,
            })
        }
        SemanticOp::TypeText => {
            let text = args.text.clone().ok_or_else(|| {
                KernelError::new(KernelErrorCode::InvalidArgument, "type_text requires text")
            })?;
            Ok(InputOp::TypeText { text })
        }
        SemanticOp::PressKeys => {
            let keys = args.keys.clone().ok_or_else(|| {
                KernelError::new(KernelErrorCode::InvalidArgument, "press_keys requires keys")
            })?;
            Ok(InputOp::KeyCombo { keys })
        }
        SemanticOp::Scroll => {
            let [dx, dy] = args.scroll_delta.unwrap_or([0, -120]);
            Ok(InputOp::Scroll { dx, dy })
        }
        SemanticOp::Focus => {
            let app_id = ui.active_app_id.clone().unwrap_or_else(|| "unknown".into());
            Ok(InputOp::FocusApp { app_id })
        }
    }
}

fn session_err_to_kernel(err: SessionError) -> KernelError {
    match err {
        SessionError::Conflict { owner_actor_id } => KernelError::new(
            KernelErrorCode::EffectConflict,
            format!("desktop control session already held by '{owner_actor_id}'"),
        ),
        SessionError::Required(msg) => KernelError::new(KernelErrorCode::Unauthorized, msg),
        SessionError::StaleFence(msg) => KernelError::new(KernelErrorCode::StaleEpoch, msg),
        SessionError::Preempted(msg) => KernelError::new(KernelErrorCode::Cancelled, msg),
    }
}

fn motor_result_json(res: MotorExecutionResult) -> Result<JsonValue, KernelError> {
    serde_json::to_value(res)
        .map_err(|e| KernelError::new(KernelErrorCode::InternalError, e.to_string()))
}

fn default_usage() -> UsageTotals {
    UsageTotals {
        invocations: 1,
        ..Default::default()
    }
}

fn requires_physical_preemption(resource: &str, action: &str) -> bool {
    matches!(
        (resource, action),
        (
            "/ext/desktop/semantic" | "/ext/desktop/sensitive",
            "execute"
        ) | ("/ext/desktop/motor", "run" | "play_trajectory")
    )
}

fn err_reply(call_id: &str, err: KernelError) -> WireFrame {
    WireFrame::Reply {
        id: call_id.to_string(),
        ok: false,
        result: None,
        error: Some(err),
    }
}

#[cfg(test)]
mod preemption_gate_tests {
    use super::requires_physical_preemption;

    #[test]
    fn covers_all_input_routes_without_blocking_observation_or_release() {
        for (resource, action) in [
            ("/ext/desktop/semantic", "execute"),
            ("/ext/desktop/sensitive", "execute"),
            ("/ext/desktop/motor", "run"),
            ("/ext/desktop/motor", "play_trajectory"),
        ] {
            assert!(requires_physical_preemption(resource, action));
        }
        assert!(!requires_physical_preemption(
            "/ext/desktop/observe",
            "snapshot"
        ));
        assert!(!requires_physical_preemption(
            "/ext/desktop/session",
            "release"
        ));
    }

    #[tokio::test]
    async fn preemption_between_validation_and_post_does_not_emit_even_without_a_live_waiter() {
        use super::*;
        use crate::backends::mock::MockBackend;
        use crate::protocol::{ExecutionFence, SessionScope};
        let backend = Arc::new(MockBackend::default());
        let guard = Arc::new(GuardState::new());
        let server = ProviderServer::new(backend.clone(), guard.clone());
        let now = SessionManager::now_ms();
        let lease = server
            .sessions
            .acquire(
                "fixture",
                AcquireSessionArgs {
                    scope: SessionScope::default(),
                    ttl_ms: None,
                },
                now,
            )
            .await
            .unwrap();
        let fence = ExecutionFence {
            session_id: lease.session_id,
            expected_control_gen: lease.control_gen,
            deadline_ms: None,
            advisory_goal_version: None,
        };
        let session = server
            .sessions
            .validate_fence("fixture", &fence, now)
            .await
            .unwrap();
        let permit = server
            .input_permit(&session, &fence, CancellationToken::new())
            .unwrap();
        guard.trigger_preempt();
        assert!(
            server
                .input_permit(&session, &fence, CancellationToken::new())
                .is_err()
        );
        let result = server
            .emit_guarded(
                InputOp::TypeText {
                    text: "fixture".into(),
                },
                &permit,
            )
            .await;
        assert!(matches!(result, Err(EmitAbort::Preempted)));
        assert!(backend.emitted_inputs().is_empty());
    }
}
