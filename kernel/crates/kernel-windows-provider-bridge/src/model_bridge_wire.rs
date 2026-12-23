//! Bounded framing and protocol allowlist for the private model worker stream.

use std::io;

use duya_protocol::{MAX_FRAME_BYTES, WireFrame};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

pub(crate) async fn read_frame(reader: &mut (impl AsyncBufRead + Unpin)) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .await?;
    if bytes.pop() != Some(b'\n') || bytes.is_empty() {
        return Err(protocol_error(
            "missing, incomplete or oversized model bridge frame",
        ));
    }
    Ok(bytes)
}

pub(crate) fn forwarded_call_id(raw: &[u8]) -> io::Result<duya_protocol::CallId> {
    let frame: WireFrame =
        serde_json::from_slice(raw).map_err(|_| protocol_error("invalid model bridge request"))?;
    match frame {
        WireFrame::Call {
            id,
            epoch: None,
            op,
            payload,
        } if !id.is_empty()
            && (op == "provider.bridge.health"
                || (op == "provider.invoke"
                    && payload.get("stream").and_then(|value| value.as_bool()) == Some(false))) =>
        {
            Ok(id)
        }
        _ => Err(protocol_error("unsupported model bridge request")),
    }
}

pub(crate) fn protocol_error(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn routes_only_health_and_nonstreaming_provider_calls() {
        let health = br#"{"frame":"call","id":"health","epoch":null,"op":"provider.bridge.health","payload":{}}"#;
        let call = br#"{"frame":"call","id":"user","epoch":null,"op":"provider.invoke","payload":{"stream":false}}"#;
        let stream = br#"{"frame":"call","id":"user","epoch":null,"op":"provider.invoke","payload":{"stream":true}}"#;
        let unrelated =
            br#"{"frame":"call","id":"user","epoch":null,"op":"kernel.health","payload":{}}"#;
        assert_eq!(forwarded_call_id(health).unwrap(), "health");
        assert_eq!(forwarded_call_id(call).unwrap(), "user");
        assert!(forwarded_call_id(stream).is_err());
        assert!(forwarded_call_id(unrelated).is_err());
    }
}
