//! Unified inbound channel messages and derived sender identity.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{
    ActorId, CausationRef, ChannelSeq, CorrelationId, JsonValue, LeaseEpoch, TimestampMs,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum MessagePriority {
    Control,
    Steer,
    Normal,
}

impl MessagePriority {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::Steer => "steer",
            Self::Normal => "normal",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "control" => Some(Self::Control),
            "steer" => Some(Self::Steer),
            "normal" => Some(Self::Normal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum SenderKind {
    Client,
    Actor,
    System,
}

impl SenderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Client => "client",
            Self::Actor => "actor",
            Self::System => "system",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "client" => Some(Self::Client),
            "actor" => Some(Self::Actor),
            "system" => Some(Self::System),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SenderIdentity {
    pub kind: SenderKind,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum MessageStage {
    Persisted,
    Delivered,
    Acked,
    Rejected,
}

impl MessageStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Persisted => "persisted",
            Self::Delivered => "delivered",
            Self::Acked => "acked",
            Self::Rejected => "rejected",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "persisted" => Some(Self::Persisted),
            "delivered" => Some(Self::Delivered),
            "acked" => Some(Self::Acked),
            "rejected" => Some(Self::Rejected),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct ChannelMessage {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub seq: ChannelSeq,
    pub idempotency_key: String,
    pub priority: MessagePriority,
    pub sender: SenderIdentity,
    pub correlation_id: Option<CorrelationId>,
    pub causation_ref: Option<CausationRef>,
    pub payload: JsonValue,
    pub stage: MessageStage,
    #[ts(type = "number | null")]
    pub delivered_epoch: Option<LeaseEpoch>,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
    #[ts(type = "number | null")]
    pub acked_at_ms: Option<TimestampMs>,
}
