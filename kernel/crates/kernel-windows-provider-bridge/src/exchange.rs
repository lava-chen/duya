//! One-shot framed exchange with a caller-supplied absolute deadline.

use std::{fmt, io};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    time::{Instant, timeout_at},
};

use duya_protocol::{MAX_FRAME_BYTES, WireFrame};

#[derive(Debug)]
pub enum LocalRequestError {
    /// A local validation, identity or connect error occurred before any write.
    NotSent(io::Error),
    /// A write was attempted but no complete response was received.
    /// The caller must not retry automatically after a possible side effect.
    ReceiptUnknown(io::Error),
}

impl fmt::Display for LocalRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSent(err) => write!(f, "local request not sent: {err}"),
            Self::ReceiptUnknown(err) => write!(f, "local request receipt unknown: {err}"),
        }
    }
}

impl std::error::Error for LocalRequestError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotSent(err) | Self::ReceiptUnknown(err) => Some(err),
        }
    }
}

pub(crate) fn deadline_elapsed() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "local request deadline elapsed")
}

pub(crate) fn validate_request(bytes: &[u8]) -> io::Result<()> {
    if bytes.is_empty() || bytes.len() > MAX_FRAME_BYTES || bytes.contains(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid local request frame",
        ));
    }
    Ok(())
}

pub(crate) async fn one_reply<S>(
    mut stream: S,
    request: &[u8],
    deadline: Instant,
) -> Result<Vec<u8>, LocalRequestError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    validate_request(request).map_err(LocalRequestError::NotSent)?;
    if Instant::now() >= deadline {
        return Err(LocalRequestError::NotSent(deadline_elapsed()));
    }
    let reply = timeout_at(deadline, async {
        stream.write_all(request).await?;
        stream.write_all(b"\n").await?;
        stream.flush().await?;
        let mut frame = Vec::new();
        let mut reader = BufReader::new(stream).take((MAX_FRAME_BYTES + 1) as u64);
        reader.read_until(b'\n', &mut frame).await?;
        if frame.pop() != Some(b'\n') || frame.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "missing or incomplete local reply",
            ));
        }
        Ok(frame)
    })
    .await
    .map_err(|_| LocalRequestError::ReceiptUnknown(deadline_elapsed()))?;
    reply.map_err(LocalRequestError::ReceiptUnknown)
}

/// Validate the protocol envelope and correlate the receipt. An explicit
/// remote rejection is returned as a reply; a mismatched or malformed frame
/// never constitutes a receipt for this operation.
pub(crate) fn correlated_reply(
    call: &duya_protocol::CallId,
    bytes: &[u8],
) -> Result<WireFrame, LocalRequestError> {
    let unknown = || {
        LocalRequestError::ReceiptUnknown(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing valid correlated local receipt",
        ))
    };
    let frame: WireFrame = serde_json::from_slice(bytes).map_err(|_| unknown())?;
    match &frame {
        WireFrame::Reply {
            id,
            ok,
            result,
            error,
        } if id == call
            && (*ok && error.is_none() || !*ok && result.is_none() && error.is_some()) =>
        {
            Ok(frame)
        }
        _ => Err(unknown()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::duplex;

    #[test]
    fn only_matching_reply_is_a_receipt() {
        let id = "my-call".into();
        let accepted = br#"{"frame":"reply","id":"my-call","ok":true,"result":{"value":1}}"#;
        let denied = br#"{"frame":"reply","id":"my-call","ok":false,"error":{"code":"UNAUTHORIZED","message":"denied","retryable":false}}"#;
        assert!(matches!(
            correlated_reply(&id, accepted),
            Ok(WireFrame::Reply { ok: true, .. })
        ));
        assert!(matches!(
            correlated_reply(&id, denied),
            Ok(WireFrame::Reply { ok: false, .. })
        ));
        for malformed in [
            br#"{"frame":"reply","id":"other-call","ok":true}"#.as_slice(),
            br#"{"frame":"reply","id":"my-call","ok":false}"#,
            br#"{"frame":"reply","id":"my-call","ok":true,"error":{"code":"UNAUTHORIZED","message":"denied","retryable":false}}"#,
            br#"{"frame":"call","id":"my-call","epoch":null,"op":"kernel.health","payload":{}}"#,
            b"not JSON",
        ] {
            assert!(matches!(correlated_reply(&id, malformed), Err(LocalRequestError::ReceiptUnknown(_))));
        }
    }

    #[tokio::test]
    async fn returns_one_complete_reply() {
        let (client, server) = duplex(128);
        let task = tokio::spawn(async move {
            let mut reader = BufReader::new(server);
            let mut request = Vec::new();
            reader.read_until(b'\n', &mut request).await.unwrap();
            assert_eq!(request, b"call\n");
            reader.get_mut().write_all(b"reply\n").await.unwrap();
        });
        let result = one_reply(client, b"call", Instant::now() + Duration::from_secs(2)).await;
        assert_eq!(result.unwrap(), b"reply");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn expired_deadline_or_bad_frame_does_not_write() {
        for (request, until, expected) in [
            (b"call".as_slice(), Instant::now(), io::ErrorKind::TimedOut),
            (
                b"call\nmore".as_slice(),
                Instant::now() + Duration::from_secs(2),
                io::ErrorKind::InvalidInput,
            ),
        ] {
            let (client, mut server) = duplex(128);
            match one_reply(client, request, until).await {
                Err(LocalRequestError::NotSent(error)) => assert_eq!(error.kind(), expected),
                other => panic!("unexpected result: {other:?}"),
            }
            assert_eq!(server.read(&mut [0u8]).await.unwrap(), 0);
        }
    }

    #[tokio::test]
    async fn timeout_after_write_reports_unknown_and_closes_stream() {
        let (client, server) = duplex(128);
        let task = tokio::spawn(async move {
            let mut reader = BufReader::new(server);
            let mut data = Vec::new();
            reader.read_to_end(&mut data).await.unwrap();
            assert_eq!(data, b"call\n"); // one request, no replay on this stream
        });
        let result = one_reply(client, b"call", Instant::now() + Duration::from_millis(100)).await;
        assert!(
            matches!(result, Err(LocalRequestError::ReceiptUnknown(e)) if e.kind() == io::ErrorKind::TimedOut)
        );
        task.await.unwrap();
    }

    #[tokio::test]
    async fn disconnect_and_oversize_never_count_as_receipts() {
        for bytes in [b"partial".to_vec(), vec![b'x'; MAX_FRAME_BYTES + 1]] {
            let (client, server) = duplex(8192);
            let task = tokio::spawn(async move {
                let mut reader = BufReader::new(server);
                let mut request = Vec::new();
                reader.read_until(b'\n', &mut request).await.unwrap();
                assert_eq!(request, b"call\n");
                reader.get_mut().write_all(&bytes).await.unwrap();
            });
            let result = one_reply(client, b"call", Instant::now() + Duration::from_secs(2)).await;
            assert!(
                matches!(result, Err(LocalRequestError::ReceiptUnknown(e)) if e.kind() == io::ErrorKind::InvalidData)
            );
            task.await.unwrap();
        }
    }
}
