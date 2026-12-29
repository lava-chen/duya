//! Wire shape for the diagnostic probe. It cannot invoke kernel operations.

use std::io;

use duya_protocol::{KernelError, KernelErrorCode, WireFrame};
use serde_json::json;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

pub(crate) const OP: &str = "duya.diagnostic.owner_pipe";
pub(crate) const ID: &str = "owner-pipe-probe-1";
pub(crate) const MAX_BYTES: usize = 1024;

pub(crate) fn probe_call() -> WireFrame {
    WireFrame::Call {
        id: ID.into(),
        epoch: None,
        op: OP.into(),
        payload: json!({}),
    }
}

pub(crate) fn probe_result(version: &str) -> serde_json::Value {
    json!({
        "probe_version": 1,
        "executable_version": version,
        "transport": "owner-bound-named-pipe",
        "product_serve_ready": false,
    })
}

pub(crate) fn answer(call: WireFrame, version: &str) -> io::Result<WireFrame> {
    let WireFrame::Call {
        id,
        epoch,
        op,
        payload,
    } = call
    else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected a diagnostic call",
        ));
    };
    if id != ID || epoch.is_some() || op != OP || payload != json!({}) {
        return Ok(WireFrame::Reply {
            id,
            ok: false,
            result: None,
            error: Some(KernelError::new(
                KernelErrorCode::Unauthorized,
                "this endpoint only accepts the authenticated IPC diagnostic probe",
            )),
        });
    }
    Ok(WireFrame::Reply {
        id,
        ok: true,
        result: Some(probe_result(version)),
        error: None,
    })
}

pub(crate) async fn read_probe(reader: &mut (impl AsyncBufRead + Unpin)) -> io::Result<WireFrame> {
    let mut bytes = Vec::new();
    (&mut *reader)
        .take((MAX_BYTES + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .await?;
    if bytes.len() > MAX_BYTES || bytes.pop() != Some(b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete or oversized diagnostic frame",
        ));
    }
    serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::BufReader;

    #[test]
    fn probe_explicitly_never_claims_product_readiness_or_dispatches_kernel_ops() {
        let response = answer(probe_call(), "0.1.0").unwrap();
        assert!(matches!(
            response,
            WireFrame::Reply { id, ok: true, result: Some(result), error: None }
                if id == ID && result["product_serve_ready"] == false
        ));
        let new_actor = WireFrame::Call {
            id: ID.into(),
            epoch: None,
            op: "actors.spawn".into(),
            payload: json!({}),
        };
        assert!(matches!(
            answer(new_actor, "0.1.0").unwrap(),
            WireFrame::Reply { ok: false, result: None, error: Some(error), .. }
                if error.code == KernelErrorCode::Unauthorized
        ));
    }

    #[tokio::test]
    async fn probe_rejects_oversize_and_unterminated_frames() {
        for bytes in [vec![b'x'; MAX_BYTES + 1], b"{}".to_vec()] {
            let err = read_probe(&mut BufReader::new(bytes.as_slice()))
                .await
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        }
    }
}
