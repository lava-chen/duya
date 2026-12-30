//! Bounded, correlated private model bridge V2. It is not actor admission.

use std::io;
use duya_protocol::{JsonValue, KernelErrorCode, MAX_FRAME_BYTES, WireFrame};
use serde::Deserialize;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

pub(crate) const PROTOCOL_VERSION: u32 = 2;
const MAX_TOTAL: usize = 16 * 1024 * 1024;
const MAX_DELTAS: u64 = 4096;
const JS_MAX_INTEGER: u64 = 9_007_199_254_740_991;

/// Bounded cancellation-safe read. The caller retains the partial buffer
/// across select branches, so cancelling a read cannot lose consumed bytes.
pub(crate) async fn read_frame_into(
    reader: &mut (impl AsyncBufRead + Unpin),
    bytes: &mut Vec<u8>,
    limit: usize,
) -> io::Result<Vec<u8>> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Err(protocol_error("missing or incomplete model bridge frame"));
        }
        let newline = available.iter().position(|b| *b == b'\n');
        let n = newline.map_or(available.len(), |i| i + 1);
        if n > limit.saturating_sub(bytes.len()) {
            return Err(protocol_error("oversized model bridge frame"));
        }
        bytes.extend_from_slice(&available[..n]);
        reader.consume(n);
        if newline.is_some() {
            let mut frame = std::mem::take(bytes);
            frame.pop();
            if frame.is_empty() { return Err(protocol_error("empty model bridge frame")); }
            return Ok(frame);
        }
    }
}

pub(crate) async fn read_frame(reader: &mut (impl AsyncBufRead + Unpin)) -> io::Result<Vec<u8>> {
    read_frame_into(reader, &mut Vec::new(), MAX_FRAME_BYTES).await
}

fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn profile_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 240 && id.split('/').all(|part|
        !part.is_empty() && part != "." && part != ".." && part.bytes().all(|b|
            b.is_ascii_alphanumeric() || b"_.:-".contains(&b)))
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct BridgeRoute {
    pub resource: String,
    pub endpoint: String,
}

#[derive(Clone)]
pub(crate) struct Invocation {
    pub id: String,
    pub actor: String,
    pub epoch: u64,
    pub stream: bool,
    pub route: BridgeRoute,
}

pub(crate) enum BridgeRequest {
    Configure { id: String, route: BridgeRoute },
    Health { id: String },
    Invoke(Invocation),
}

fn text<'a>(payload: &'a JsonValue, name: &str) -> io::Result<&'a str> {
    payload.get(name).and_then(|v| v.as_str())
        .ok_or_else(|| protocol_error("missing private model route field"))
}

pub(crate) fn parse_request(raw: &[u8]) -> io::Result<BridgeRequest> {
    let frame: WireFrame = serde_json::from_slice(raw)
        .map_err(|_| protocol_error("invalid model bridge request"))?;
    let WireFrame::Call { id, epoch, op, payload } = frame else {
        return Err(protocol_error("expected private model call"));
    };
    if !safe_id(&id) { return Err(protocol_error("invalid private model call id")); }
    match (op.as_str(), epoch) {
        ("provider.bridge.configure", None) => {
            let profile = payload.get("profile").and_then(|v| v.as_object())
                .ok_or_else(|| protocol_error("missing exact private model snapshot"))?;
            let selected_id = text(payload.get("profile").unwrap(), "id")?;
            let resource = text(&payload, "resource")?;
            let endpoint = text(&payload, "required_model_endpoint")?;
            if payload.get("protocol_version").and_then(|v| v.as_u64()) != Some(PROTOCOL_VERSION.into())
                || payload.as_object().is_none_or(|o| o.len() != 4)
                || !profile_id(selected_id) || resource != format!("/models/{selected_id}")
                || endpoint.is_empty() || endpoint.len() > 2048
                || profile.get("baseUrl").and_then(|v| v.as_str()) != Some(endpoint)
                || profile.keys().any(|key| !matches!(key.as_str(),
                    "id" | "protocol" | "upstreamModel" | "baseUrl" | "apiKey" | "providerId")) {
                return Err(protocol_error("invalid exact private model snapshot"));
            }
            Ok(BridgeRequest::Configure { id, route: BridgeRoute {
                resource: resource.into(), endpoint: endpoint.into(),
            } })
        }
        ("provider.bridge.health", None) => Ok(BridgeRequest::Health { id }),
        ("provider.invoke", Some(epoch)) if epoch > 0 && epoch <= JS_MAX_INTEGER => {
            let actor = text(&payload, "actor_id")?;
            let resource = text(&payload, "resource")?;
            let endpoint = text(&payload, "required_model_endpoint")?;
            let stream = payload.get("stream").and_then(|v| v.as_bool())
                .ok_or_else(|| protocol_error("missing private streaming mode"))?;
            if !safe_id(actor) || !resource.strip_prefix("/models/").is_some_and(profile_id)
                || endpoint.is_empty() || endpoint.len() > 2048
                || payload.get("action").and_then(|v| v.as_str()) != Some("complete") {
                return Err(protocol_error("invalid private model invocation"));
            }
            Ok(BridgeRequest::Invoke(Invocation {
                id, actor: actor.into(), epoch, stream,
                route: BridgeRoute { resource: resource.into(), endpoint: endpoint.into() },
            }))
        }
        _ => Err(protocol_error("unsupported private model bridge request")),
    }
}

pub(crate) fn check_cancel(raw: &[u8], expected: &Invocation) -> io::Result<()> {
    let frame: WireFrame = serde_json::from_slice(raw)
        .map_err(|_| protocol_error("invalid private cancellation frame"))?;
    match frame {
        WireFrame::Call { id, epoch: Some(epoch), op, payload }
            if safe_id(&id) && id != expected.id && epoch == expected.epoch
            && op == "provider.cancel"
            && payload.get("target_call_id").and_then(|v| v.as_str()) == Some(expected.id.as_str())
            && payload.get("actor_id").and_then(|v| v.as_str()) == Some(expected.actor.as_str()) => Ok(()),
        _ => Err(protocol_error("wrong private cancellation correlation")),
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Envelope {
    Delta { protocol_version: u32, call_id: String, actor_id: String,
        actor_epoch: u64, sequence: u64, data: JsonValue },
    Final { protocol_version: u32, call_id: String, actor_id: String,
        actor_epoch: u64, sequence: u64, receipt: WireFrame },
}

pub(crate) enum StreamItem {
    Delta { sequence: u64, data: JsonValue },
    Suppressed,
    Final(WireFrame),
}

/// A one-invocation stream checker. Caller must close/kills its worker on any
/// validation error. Neither the worker nor its receipt defines expected IDs.
pub(crate) struct StreamChecker {
    expected: Invocation,
    next: u64,
    bytes: usize,
    terminal: bool,
    cancelled: bool,
}

impl StreamChecker {
    pub(crate) fn new(expected: Invocation) -> Self {
        Self { expected, next: 0, bytes: 0, terminal: false, cancelled: false }
    }
    pub(crate) fn frame_budget(&self) -> usize {
        if self.terminal { 0 } else { MAX_FRAME_BYTES.min(MAX_TOTAL.saturating_sub(self.bytes)) }
    }
    pub(crate) fn cancel(&mut self) -> io::Result<()> {
        if self.cancelled || self.terminal { return Err(protocol_error("duplicate private cancellation")); }
        self.cancelled = true;
        Ok(())
    }
    fn check(&self, version: u32, id: &str, actor: &str, epoch: u64, sequence: u64) -> io::Result<()> {
        if self.terminal || version != PROTOCOL_VERSION || id != self.expected.id
            || actor != self.expected.actor || epoch != self.expected.epoch || sequence != self.next {
            return Err(protocol_error("wrong private model stream correlation or sequence"));
        }
        Ok(())
    }
    pub(crate) fn receive(&mut self, raw: &[u8]) -> io::Result<StreamItem> {
        let parsed = self.receive_inner(raw);
        if parsed.is_err() { self.terminal = true; }
        parsed
    }
    fn receive_inner(&mut self, raw: &[u8]) -> io::Result<StreamItem> {
        if raw.len() + 1 > self.frame_budget() { return Err(protocol_error("private stream byte limit")); }
        self.bytes += raw.len() + 1;
        let frame: Envelope = serde_json::from_slice(raw)
            .map_err(|_| protocol_error("invalid private stream response"))?;
        match frame {
            Envelope::Delta { protocol_version, call_id, actor_id, actor_epoch, sequence, data } => {
                self.check(protocol_version, &call_id, &actor_id, actor_epoch, sequence)?;
                if !self.expected.stream || self.next >= MAX_DELTAS {
                    return Err(protocol_error("unexpected private model delta"));
                }
                self.next += 1;
                Ok(if self.cancelled { StreamItem::Suppressed }
                    else { StreamItem::Delta { sequence, data } })
            }
            Envelope::Final { protocol_version, call_id, actor_id, actor_epoch, sequence, receipt } => {
                self.check(protocol_version, &call_id, &actor_id, actor_epoch, sequence)?;
                match &receipt {
                    WireFrame::Reply { id, ok: true, result: Some(result), error: None }
                        if id == &self.expected.id && !self.cancelled
                        && result.get("output").is_some() && result.get("usage").is_some() => {}
                    WireFrame::Reply { id, ok: false, result: None, error: Some(error) }
                        if id == &self.expected.id
                        && (!self.cancelled || error.code == KernelErrorCode::Cancelled) => {}
                    _ => return Err(protocol_error("invalid private model terminal receipt")),
                }
                self.terminal = true;
                Ok(StreamItem::Final(receipt))
            }
        }
    }
}

pub(crate) fn protocol_error(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn invocation() -> Invocation {
        let raw = serde_json::to_vec(&json!({ "frame":"call","id":"user","epoch":7,"op":"provider.invoke",
            "payload":{"actor_id":"actor","resource":"/models/local","required_model_endpoint":"http://127.0.0.1/v1","action":"complete","stream":true} })).unwrap();
        match parse_request(&raw).unwrap() { BridgeRequest::Invoke(call) => call, _ => panic!("not invocation") }
    }
    fn delta(seq: u64, epoch: u64) -> Vec<u8> {
        serde_json::to_vec(&json!({"protocol_version":2,"call_id":"user","actor_id":"actor","actor_epoch":epoch,
            "sequence":seq,"kind":"delta","data":{"type":"text_delta","text":"hello"}})).unwrap()
    }
    fn terminal(seq: u64, cancelled: bool) -> Vec<u8> {
        let receipt = if cancelled {
            json!({"frame":"reply","id":"user","ok":false,"error":{"code":"CANCELLED","message":"cancel","retryable":false}})
        } else { json!({"frame":"reply","id":"user","ok":true,"result":{"output":{},"usage":{}}}) };
        serde_json::to_vec(&json!({"protocol_version":2,"call_id":"user","actor_id":"actor","actor_epoch":7,
            "sequence":seq,"kind":"final","receipt":receipt})).unwrap()
    }
    #[tokio::test]
    async fn accepts_complete_bounded_worker_frames() {
        let mut input = &b"hello\nworld\n"[..];
        assert_eq!(read_frame(&mut input).await.unwrap(), b"hello");
        assert_eq!(read_frame(&mut input).await.unwrap(), b"world");
        assert!(read_frame(&mut input).await.is_err());
        let mut truncated = &b"unfinished"[..];
        assert!(read_frame(&mut truncated).await.is_err());
        let mut oversized = vec![b'x'; MAX_FRAME_BYTES + 1];
        oversized.push(b'\n');
        assert!(read_frame(&mut oversized.as_slice()).await.is_err());
    }
    #[test]
    fn checks_bootstrap_route_health_and_cancel_in_both_directions() {
        let cfg = json!({"frame":"call","id":"cfg","epoch":null,"op":"provider.bridge.configure",
            "payload":{"protocol_version":2,"resource":"/models/local","required_model_endpoint":"http://127.0.0.1/v1",
                "profile":{"id":"local","baseUrl":"http://127.0.0.1/v1","protocol":"openai","upstreamModel":"m"}}});
        let raw = serde_json::to_vec(&cfg).unwrap();
        let call = invocation();
        assert!(matches!(parse_request(&raw).unwrap(), BridgeRequest::Configure { id, route }
            if id == "cfg" && route == call.route));
        let health = br#"{"frame":"call","id":"health","epoch":null,"op":"provider.bridge.health","payload":null}"#;
        assert!(matches!(parse_request(health).unwrap(), BridgeRequest::Health { id } if id == "health"));
        let cancel = serde_json::to_vec(&json!({"frame":"call","id":"stop","epoch":7,
            "op":"provider.cancel","payload":{"actor_id":"actor","target_call_id":"user"}})).unwrap();
        check_cancel(&cancel, &call).unwrap();
        assert!(check_cancel(&cancel, &Invocation { epoch: 8, ..call }).is_err());
    }
    #[test]
    fn checks_actor_epoch_sequence_and_one_terminal() {
        let mut check = StreamChecker::new(invocation());
        assert!(matches!(check.receive(&delta(0,7)).unwrap(), StreamItem::Delta { sequence:0, data } if data.get("text").and_then(|v| v.as_str()) == Some("hello")));
        assert!(matches!(check.receive(&terminal(1,false)).unwrap(), StreamItem::Final(WireFrame::Reply { id, ok: true, .. }) if id == "user"));
        assert!(check.receive(&terminal(1,false)).is_err());
        for frame in [delta(1,7), delta(0,8)] {
            assert!(StreamChecker::new(invocation()).receive(&frame).is_err());
        }
    }
    #[test]
    fn cancellation_fences_late_delta_and_requires_cancelled_receipt() {
        let mut check = StreamChecker::new(invocation());
        check.cancel().unwrap();
        assert!(matches!(check.receive(&delta(0,7)).unwrap(), StreamItem::Suppressed));
        assert!(check.receive(&terminal(1,false)).is_err());
        assert!(check.receive(&terminal(1,true)).is_err());
        let mut valid = StreamChecker::new(invocation());
        valid.cancel().unwrap();
        assert!(matches!(valid.receive(&delta(0,7)).unwrap(), StreamItem::Suppressed));
        assert!(matches!(valid.receive(&terminal(1,true)).unwrap(), StreamItem::Final(_)));
    }
}
