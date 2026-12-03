//! Authoritative append-only journal event records.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{
    ActorId, CausationRef, CorrelationId, JournalSeq, JsonValue, LeaseEpoch, TimestampMs,
};

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct JournalEvent {
    pub actor_id: ActorId,
    #[ts(type = "number")]
    pub seq: JournalSeq,
    #[ts(type = "number")]
    pub epoch: LeaseEpoch,
    pub event_type: String,
    pub correlation_id: Option<CorrelationId>,
    pub causation_ref: Option<CausationRef>,
    pub payload: JsonValue,
    #[ts(type = "number")]
    pub created_at_ms: TimestampMs,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct UserJournalEventDraft {
    pub event_type: String,
    pub payload: JsonValue,
}
