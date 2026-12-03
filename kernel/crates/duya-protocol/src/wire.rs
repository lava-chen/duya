//! Multiplexed NDJSON wire frames, out-of-band push signals, and canonical errors.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{ActorId, CallId, JsonValue, LeaseEpoch, SubscriptionId};
use crate::journal::JournalEvent;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "frame", rename_all = "snake_case")]
pub enum WireFrame {
    Call {
        id: CallId,
        #[ts(type = "number | null")]
        epoch: Option<LeaseEpoch>,
        op: String,
        payload: JsonValue,
    },
    Reply {
        id: CallId,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<JsonValue>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<KernelError>,
    },
    Push {
        #[serde(flatten)]
        event: PushEvent,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PushEvent {
    Signal {
        signal: OutOfBandSignal,
        #[ts(type = "number | null")]
        cancel_gen: Option<u64>,
        reason: Option<String>,
    },
    Delta {
        actor_id: ActorId,
        call_id: CallId,
        #[ts(type = "number")]
        chunk_index: u64,
        data: JsonValue,
    },
    Ephemeral {
        actor_id: ActorId,
        topic: String,
        #[serde(default)]
        correlation_id: Option<String>,
        #[serde(default)]
        coalesce: bool,
        payload: JsonValue,
    },
    JournalEvent {
        subscription_id: SubscriptionId,
        event: JournalEvent,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OutOfBandSignal {
    Cancel,
    Pause,
    SteerReady,
    LeaseExpiring,
    Kill,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ClientControlSignal {
    Cancel,
    Pause,
    Resume,
    Kill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum KernelErrorCode {
    StaleEpoch,
    LeaseExpired,
    Unauthorized,
    CapabilityDenied,
    QuotaExceeded,
    CheckpointConflict,
    EntryConflict,
    VersionConflict,
    CrossMountRename,
    EffectConflict,
    EffectUnknown,
    TrapDenied,
    ActorNotFound,
    ActorTerminated,
    ResourceNotFound,
    ProviderConflict,
    Cancelled,
    DriverTimeout,
    DriverError,
    SandboxUnavailable,
    InvalidFrame,
    FrameTooLarge,
    InvalidArgument,
    InternalError,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct KernelError {
    pub code: KernelErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<JsonValue>,
}

impl KernelError {
    pub fn new(code: KernelErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
            details: None,
        }
    }

    pub fn retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }

    pub fn with_details(mut self, details: JsonValue) -> Self {
        self.details = Some(details);
        self
    }
}

impl fmt::Display for KernelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for KernelError {}
