//! Turn-level checkpoint/ack tracking and deterministic idempotency key helpers.

use std::collections::{BTreeMap, BTreeSet};

use duya_protocol::{ChannelMessage, ChannelSeq, CheckpointSeq, JsonValue};
use sha2::{Digest, Sha256};

/// Tracks the actor's expected checkpoint sequence and the exact set of
/// inbound channel sequence numbers consumed during the current turn.
///
/// Using a `BTreeSet` avoids accidentally acknowledging skipped or interleaved
/// messages (such as steer messages delivered out of sequence order) and emits
/// sorted sequence numbers on commit/park.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnTracker {
    checkpoint_seq: CheckpointSeq,
    acked_seqs: BTreeSet<ChannelSeq>,
}

impl TurnTracker {
    /// Creates a new tracker anchored at `initial_checkpoint_seq`.
    pub fn new(initial_checkpoint_seq: CheckpointSeq) -> Self {
        Self {
            checkpoint_seq: initial_checkpoint_seq,
            acked_seqs: BTreeSet::new(),
        }
    }

    /// Returns the currently tracked checkpoint sequence number.
    pub fn checkpoint_seq(&self) -> CheckpointSeq {
        self.checkpoint_seq
    }

    /// Returns the currently pending acknowledged sequence numbers in ascending order.
    pub fn acked_seqs(&self) -> Vec<ChannelSeq> {
        self.acked_seqs.iter().copied().collect()
    }

    /// Marks a specific inbound channel sequence number as consumed in this turn.
    pub fn ack(&mut self, seq: ChannelSeq) {
        self.acked_seqs.insert(seq);
    }

    /// Marks the given inbound channel message as consumed in this turn.
    pub fn ack_message(&mut self, msg: &ChannelMessage) {
        self.ack(msg.seq);
    }

    /// Drains and returns all pending acknowledged sequence numbers in ascending order.
    pub fn take_acked_seqs(&mut self) -> Vec<ChannelSeq> {
        let out = self.acked_seqs();
        self.acked_seqs.clear();
        out
    }

    /// Advances the tracked checkpoint sequence after a successful commit or park.
    pub fn advance_checkpoint(&mut self, new_cp_seq: CheckpointSeq) {
        self.checkpoint_seq = new_cp_seq;
    }

    /// Clears all pending acknowledged sequence numbers without changing `checkpoint_seq`.
    pub fn reset_acks(&mut self) {
        self.acked_seqs.clear();
    }
}

/// Computes a deterministic SHA-256 idempotency key from a resource, action,
/// JSON arguments, and an optional scope prefix.
///
/// Object keys inside `args` are recursively sorted before serialization so
/// structurally identical requests produce the exact same key regardless of
/// insertion order or downstream `serde_json` feature flags (e.g. `preserve_order`).
pub fn deterministic_idempotency_key(
    resource: &str,
    action: &str,
    args: &JsonValue,
    scope: Option<&str>,
) -> String {
    let mut canonical = BTreeMap::new();
    canonical.insert("resource", JsonValue::String(resource.to_owned()));
    canonical.insert("action", JsonValue::String(action.to_owned()));
    canonical.insert("args", canonicalize_json(args));

    // Serializing a BTreeMap of canonicalized values is deterministic across runs.
    let encoded =
        serde_json::to_vec(&canonical).expect("canonical JSON value serialization cannot fail");
    let digest = hex::encode(Sha256::digest(&encoded));

    match scope {
        Some(s) if !s.is_empty() => format!("{s}:{digest}"),
        _ => digest,
    }
}

fn canonicalize_json(value: &JsonValue) -> JsonValue {
    match value {
        JsonValue::Object(map) => {
            let mut entries: Vec<(&String, &JsonValue)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut sorted = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                sorted.insert(k.clone(), canonicalize_json(v));
            }
            JsonValue::Object(sorted)
        }
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use duya_protocol::{MessagePriority, MessageStage, SenderIdentity, SenderKind};
    use serde_json::json;

    fn sample_message(seq: ChannelSeq) -> ChannelMessage {
        ChannelMessage {
            actor_id: "actor_1".into(),
            seq,
            idempotency_key: format!("idem_{seq}"),
            priority: MessagePriority::Normal,
            sender: SenderIdentity {
                kind: SenderKind::Client,
                id: "cli_1".into(),
            },
            correlation_id: None,
            causation_ref: None,
            payload: json!({ "hello": "world" }),
            stage: MessageStage::Delivered,
            delivered_epoch: Some(1),
            created_at_ms: 1_000,
            acked_at_ms: None,
        }
    }

    #[test]
    fn turn_tracker_tracks_exact_sorted_unique_seqs() {
        let mut tracker = TurnTracker::new(3);
        assert_eq!(tracker.checkpoint_seq(), 3);
        assert!(tracker.acked_seqs().is_empty());

        tracker.ack(9);
        tracker.ack(2);
        tracker.ack(9);
        tracker.ack_message(&sample_message(5));

        assert_eq!(tracker.acked_seqs(), vec![2, 5, 9]);
        assert_eq!(tracker.take_acked_seqs(), vec![2, 5, 9]);
        assert!(tracker.acked_seqs().is_empty());

        tracker.ack(11);
        tracker.reset_acks();
        assert!(tracker.acked_seqs().is_empty());

        tracker.advance_checkpoint(4);
        assert_eq!(tracker.checkpoint_seq(), 4);
    }

    #[test]
    fn idempotency_key_is_order_independent_and_scoped() {
        let mut a = serde_json::Map::new();
        a.insert("z".into(), json!(1));
        a.insert("a".into(), json!({ "b": 2, "a": [3, { "y": 4, "x": 5 }] }));

        let mut b = serde_json::Map::new();
        b.insert("a".into(), json!({ "a": [3, { "x": 5, "y": 4 }], "b": 2 }));
        b.insert("z".into(), json!(1));

        let key_a = deterministic_idempotency_key(
            "fs",
            "write",
            &JsonValue::Object(a),
            None,
        );
        let key_b = deterministic_idempotency_key(
            "fs",
            "write",
            &JsonValue::Object(b),
            None,
        );
        assert_eq!(key_a, key_b);
        assert_eq!(key_a.len(), 64);

        let key_empty_scope = deterministic_idempotency_key(
            "fs",
            "write",
            &json!({ "z": 1, "a": { "a": [3, { "x": 5, "y": 4 }], "b": 2 } }),
            Some(""),
        );
        assert_eq!(key_empty_scope, key_a);

        let key_scoped = deterministic_idempotency_key(
            "fs",
            "write",
            &json!({ "z": 1, "a": { "a": [3, { "x": 5, "y": 4 }], "b": 2 } }),
            Some("turn-7"),
        );
        assert_eq!(key_scoped, format!("turn-7:{key_a}"));

        let key_other_action = deterministic_idempotency_key(
            "fs",
            "delete",
            &json!({ "z": 1, "a": { "a": [3, { "x": 5, "y": 4 }], "b": 2 } }),
            None,
        );
        assert_ne!(key_other_action, key_a);
    }
}
