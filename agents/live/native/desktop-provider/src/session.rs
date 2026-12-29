//! Provider-owned exclusive control session, ephemeral perception token, and local execution fence.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rand::RngCore;
use tokio::sync::Mutex;

use crate::backend::GuardState;
use crate::protocol::{
    AcquireSessionArgs, ExecutionFence, MotorOutcome, PreemptionReason, ReleaseSessionArgs,
    RenewSessionArgs, SessionLeaseView, SessionScope,
};

pub const DEFAULT_SESSION_TTL_MS: u64 = 30_000;
pub const MAX_SESSION_TTL_MS: u64 = 120_000;

#[derive(Debug, Clone)]
pub struct ActiveControlSession {
    pub session_id: String,
    pub owner_actor_id: String,
    pub control_gen: u64,
    pub base_abort_gen: u64,
    pub expires_at_ms: u64,
    pub scope: SessionScope,
    pub hud_active: bool,
    pub stream_token: String,
}

impl ActiveControlSession {
    pub fn to_lease_view(
        &self,
        perception_socket_path: Option<String>,
        display_gen: u64,
    ) -> SessionLeaseView {
        SessionLeaseView {
            session_id: self.session_id.clone(),
            owner_actor_id: self.owner_actor_id.clone(),
            control_gen: self.control_gen,
            expires_at_ms: self.expires_at_ms,
            scope: self.scope.clone(),
            stream_token: self.stream_token.clone(),
            perception_socket_path,
            display_gen,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionError {
    Conflict { owner_actor_id: String },
    Required(String),
    StaleFence(String),
    StaleDisplayFence(String),
    Preempted(String),
}

impl SessionError {
    pub fn to_motor_outcome(&self) -> MotorOutcome {
        match self {
            Self::Conflict { .. } | Self::Required(_) => MotorOutcome::SessionRequired,
            Self::StaleFence(_) => MotorOutcome::StaleSessionFence,
            Self::StaleDisplayFence(_) => MotorOutcome::StaleDisplayFence,
            Self::Preempted(_) => MotorOutcome::PreemptedByHuman,
        }
    }
}

#[derive(Debug)]
pub struct SessionManager {
    active: Mutex<Option<ActiveControlSession>>,
    active_display_id: Mutex<Option<String>>,
    next_control_gen: std::sync::atomic::AtomicU64,
    guard: Arc<GuardState>,
    perception_socket_path: Option<String>,
}

impl SessionManager {
    pub fn new(guard: Arc<GuardState>) -> Self {
        Self::with_perception_socket(guard, None)
    }

    pub fn with_perception_socket(
        guard: Arc<GuardState>,
        perception_socket_path: Option<String>,
    ) -> Self {
        Self {
            active: Mutex::new(None),
            active_display_id: Mutex::new(None),
            next_control_gen: std::sync::atomic::AtomicU64::new(1),
            guard,
            perception_socket_path,
        }
    }

    pub async fn active_display_id(&self) -> Option<String> {
        self.active_display_id.lock().await.clone()
    }

    /// Switches the active display and atomically advances `display_gen` so any
    /// in-flight coordinates captured from the previous display are rejected.
    pub async fn switch_active_display(&self, display_id: String) -> u64 {
        let mut active = self.active_display_id.lock().await;
        if active.as_deref() == Some(display_id.as_str()) {
            return self.guard.current_display_gen();
        }
        *active = Some(display_id);
        self.guard.bump_display_gen()
    }

    pub fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    fn mint_stream_token() -> String {
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    pub async fn acquire(
        &self,
        actor_id: &str,
        args: AcquireSessionArgs,
        now_ms: u64,
    ) -> Result<SessionLeaseView, SessionError> {
        let mut guard = self.active.lock().await;
        if let Some(existing) = guard.as_ref()
            && existing.expires_at_ms > now_ms
            && existing.owner_actor_id != actor_id
        {
            return Err(SessionError::Conflict {
                owner_actor_id: existing.owner_actor_id.clone(),
            });
        }

        if guard.is_some() {
            // Reacquisition also invalidates already queued commands.
            self.guard
                .trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
        }
        let ttl = args
            .ttl_ms
            .unwrap_or(DEFAULT_SESSION_TTL_MS)
            .clamp(1_000, MAX_SESSION_TTL_MS);
        let control_gen = self
            .next_control_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let session = ActiveControlSession {
            session_id: format!("sess_{}", ulid::Ulid::new()),
            owner_actor_id: actor_id.to_string(),
            control_gen,
            base_abort_gen: self.guard.current_gen(),
            expires_at_ms: now_ms.saturating_add(ttl),
            scope: args.scope,
            hud_active: false,
            stream_token: Self::mint_stream_token(),
        };
        let view = session.to_lease_view(
            self.perception_socket_path.clone(),
            self.guard.current_display_gen(),
        );
        *guard = Some(session);
        Ok(view)
    }

    pub async fn renew(
        &self,
        actor_id: &str,
        args: RenewSessionArgs,
        now_ms: u64,
    ) -> Result<SessionLeaseView, SessionError> {
        let mut guard = self.active.lock().await;
        let session = guard
            .as_mut()
            .ok_or_else(|| SessionError::Required("no active desktop control session".into()))?;
        if session.expires_at_ms <= now_ms {
            *guard = None;
            return Err(SessionError::Required(
                "desktop control session expired".into(),
            ));
        }
        if session.owner_actor_id != actor_id || session.session_id != args.session_id {
            return Err(SessionError::StaleFence(
                "session_id does not match active owner".into(),
            ));
        }
        if self.guard.current_gen() != session.base_abort_gen {
            *guard = None;
            return Err(SessionError::Preempted(
                "physical input preemption invalidated the session".into(),
            ));
        }
        let ttl = args
            .ttl_ms
            .unwrap_or(DEFAULT_SESSION_TTL_MS)
            .clamp(1_000, MAX_SESSION_TTL_MS);
        session.expires_at_ms = now_ms.saturating_add(ttl);
        Ok(session.to_lease_view(
            self.perception_socket_path.clone(),
            self.guard.current_display_gen(),
        ))
    }

    pub async fn release(
        &self,
        actor_id: &str,
        args: &ReleaseSessionArgs,
    ) -> Result<bool, SessionError> {
        let mut guard = self.active.lock().await;
        let Some(existing) = guard.as_ref() else {
            return Ok(false);
        };
        if existing.owner_actor_id != actor_id || existing.session_id != args.session_id {
            return Err(SessionError::StaleFence(
                "cannot release session owned by another actor or generation".into(),
            ));
        }
        let had_hud = existing.hud_active;
        *guard = None;
        self.guard
            .trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
        Ok(had_hud)
    }

    pub async fn release_owned_by(&self, actor_id: &str) -> bool {
        let mut guard = self.active.lock().await;
        if let Some(existing) = guard.as_ref()
            && existing.owner_actor_id == actor_id
        {
            let had_hud = existing.hud_active;
            *guard = None;
            self.guard
                .trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
            return had_hud;
        }
        false
    }

    pub async fn release_all(&self) -> bool {
        let mut guard = self.active.lock().await;
        let had_hud = guard.as_ref().is_some_and(|s| s.hud_active);
        let had_session = guard.is_some();
        *guard = None;
        if had_session {
            self.guard
                .trigger_preempt_with_reason(PreemptionReason::SessionRevoked);
        }
        had_hud
    }

    pub async fn validate_stream_token(
        &self,
        session_id: &str,
        stream_token: &str,
        now_ms: u64,
    ) -> bool {
        let guard = self.active.lock().await;
        let Some(session) = guard.as_ref() else {
            return false;
        };
        session.expires_at_ms > now_ms
            && self.guard.current_gen() == session.base_abort_gen
            && session.session_id == session_id
            && constant_time_eq(session.stream_token.as_bytes(), stream_token.as_bytes())
    }

    pub async fn validate_fence(
        &self,
        actor_id: &str,
        fence: &ExecutionFence,
        now_ms: u64,
    ) -> Result<ActiveControlSession, SessionError> {
        let mut guard = self.active.lock().await;
        let session = guard
            .as_ref()
            .cloned()
            .ok_or_else(|| SessionError::Required("no active desktop control session".into()))?;

        if session.expires_at_ms <= now_ms {
            *guard = None;
            return Err(SessionError::Required(
                "desktop control session expired".into(),
            ));
        }
        if session.owner_actor_id != actor_id {
            return Err(SessionError::Required(format!(
                "desktop control session is held by '{}'",
                session.owner_actor_id
            )));
        }
        if session.session_id != fence.session_id
            || session.control_gen != fence.expected_control_gen
        {
            return Err(SessionError::StaleFence(
                "session_id or expected_control_gen mismatch".into(),
            ));
        }
        if self.guard.current_gen() != session.base_abort_gen {
            return Err(SessionError::Preempted(
                "human input preempted active control session".into(),
            ));
        }
        if let Some(expected_display_gen) = fence.expected_display_gen
            && expected_display_gen != self.guard.current_display_gen()
        {
            return Err(SessionError::StaleDisplayFence(format!(
                "expected display_gen {expected_display_gen}, current is {}",
                self.guard.current_display_gen()
            )));
        }
        if let Some(deadline) = fence.deadline_ms
            && now_ms > deadline
        {
            return Err(SessionError::StaleFence(
                "execution fence deadline_ms exceeded".into(),
            ));
        }
        Ok(session)
    }

    pub async fn validate_and_mark_hud(
        &self,
        actor_id: &str,
        session_id: &str,
        now_ms: u64,
        hud_active: bool,
    ) -> Result<(), SessionError> {
        let mut guard = self.active.lock().await;
        let session = guard
            .as_mut()
            .ok_or_else(|| SessionError::Required("HUD requires an active session".into()))?;
        if session.expires_at_ms <= now_ms {
            *guard = None;
            return Err(SessionError::Required(
                "desktop control session expired".into(),
            ));
        }
        if session.owner_actor_id != actor_id || session.session_id != session_id {
            return Err(SessionError::StaleFence(
                "HUD session_id does not match active owner".into(),
            ));
        }
        session.hud_active = hud_active;
        Ok(())
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exclusive_session_blocks_other_actor_and_detects_preempt() {
        let guard = Arc::new(GuardState::new());
        let mgr = SessionManager::new(Arc::clone(&guard));

        let lease = mgr
            .acquire(
                "actor-a",
                AcquireSessionArgs {
                    ttl_ms: Some(10_000),
                    scope: SessionScope::default(),
                },
                1_000,
            )
            .await
            .unwrap();
        assert_eq!(lease.stream_token.len(), 64);
        assert!(
            mgr.validate_stream_token(&lease.session_id, &lease.stream_token, 2_000)
                .await
        );
        assert!(
            !mgr.validate_stream_token(&lease.session_id, "wrong", 2_000)
                .await
        );

        let conflict = mgr
            .acquire(
                "actor-b",
                AcquireSessionArgs {
                    ttl_ms: Some(10_000),
                    scope: SessionScope::default(),
                },
                2_000,
            )
            .await
            .unwrap_err();
        assert!(matches!(conflict, SessionError::Conflict { .. }));

        let fence = ExecutionFence {
            session_id: lease.session_id.clone(),
            expected_control_gen: lease.control_gen,
            expected_display_gen: Some(lease.display_gen),
            source_frame_captured_at_us: None,
            model_dispatched_at_us: None,
            deadline_ms: Some(5_000),
            advisory_goal_version: Some(1),
        };
        assert!(mgr.validate_fence("actor-a", &fence, 3_000).await.is_ok());

        let switched_gen = mgr.switch_active_display("secondary".into()).await;
        assert_eq!(switched_gen, lease.display_gen + 1);
        assert!(matches!(
            mgr.validate_fence("actor-a", &fence, 3_000)
                .await
                .unwrap_err(),
            SessionError::StaleDisplayFence(_)
        ));
        let fence = ExecutionFence {
            expected_display_gen: Some(switched_gen),
            ..fence
        };
        assert!(mgr.validate_fence("actor-a", &fence, 3_000).await.is_ok());

        let late = mgr
            .validate_fence("actor-a", &fence, 5_001)
            .await
            .unwrap_err();
        assert!(matches!(late, SessionError::StaleFence(_)));

        let bad_gen = ExecutionFence {
            expected_control_gen: lease.control_gen + 99,
            ..fence.clone()
        };
        assert!(matches!(
            mgr.validate_fence("actor-a", &bad_gen, 3_000)
                .await
                .unwrap_err(),
            SessionError::StaleFence(_)
        ));

        guard.trigger_preempt();
        assert!(
            !mgr.validate_stream_token(&lease.session_id, &lease.stream_token, 3_000)
                .await
        );
        assert!(matches!(
            mgr.validate_fence("actor-a", &fence, 3_000)
                .await
                .unwrap_err(),
            SessionError::Preempted(_)
        ));
    }
}
