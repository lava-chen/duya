//! Real X11 / Xvfb execution integration tests (`#[ignore]` by default).
//!
//! Run with:
//! `xvfb-run -a cargo test --manifest-path agents/live/native/desktop-provider/Cargo.toml --test x11_execution -- --ignored`

#![cfg(target_os = "linux")]

use std::sync::Arc;

use duya_desktop_provider::backend::{GuardState, PlatformBackend};
use duya_desktop_provider::backends::linux::x11_backend::X11Backend;
use duya_desktop_provider::protocol::{MotorExecutionResult, MotorOutcome, SessionLeaseView};
use duya_desktop_provider::provider_server::ProviderServer;
use duya_desktop_provider::transport::ProviderTransport;
use duya_protocol::WireFrame;
use serde_json::json;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio_util::sync::CancellationToken;

async fn send_call(
    stream: &mut UnixStream,
    id: &str,
    op: &str,
    payload: serde_json::Value,
) -> WireFrame {
    let frame = WireFrame::Call {
        id: id.into(),
        epoch: None,
        op: op.into(),
        payload,
    };
    let mut line = serde_json::to_string(&frame).unwrap();
    line.push('\n');
    stream.write_all(line.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut reply_line = String::new();
    reader.read_line(&mut reply_line).await.unwrap();
    serde_json::from_str(&reply_line).unwrap()
}

#[tokio::test]
#[ignore]
async fn xvfb_capture_move_pointer_and_release() {
    X11Backend::probe().expect("X11 probe failed (run under xvfb-run -a)");
    let backend = Arc::new(X11Backend::connect().expect("X11Backend::connect failed"));
    let guard = Arc::new(GuardState::new());
    backend
        .spawn_preempt_guard(Arc::clone(&guard))
        .expect("spawn_preempt_guard failed");

    let displays = backend.list_displays().await.expect("list_displays failed");
    assert!(!displays.is_empty(), "expected at least one X11 display");
    assert!(displays[0].logical_size[0] > 0);
    assert!(displays[0].logical_size[1] > 0);

    let frame1 = backend
        .capture_frame(None)
        .await
        .expect("initial capture_frame failed");
    assert!(frame1.width > 0 && frame1.height > 0);
    assert_eq!(
        frame1.rgba.len(),
        (frame1.width as usize) * (frame1.height as usize) * 4
    );

    if backend.capabilities().can_monitor_physical_input {
        let dir = tempdir().unwrap();
        let sock = dir.path().join("x11.sock");
        let transport = ProviderTransport::bind(&sock).unwrap();
        let server = Arc::new(ProviderServer::new(backend.clone(), Arc::clone(&guard)));
        let shutdown = CancellationToken::new();
        let sd = shutdown.clone();
        let srv = Arc::clone(&server);
        tokio::spawn(async move {
            let _t = transport;
            loop {
                tokio::select! {
                    _ = sd.cancelled() => break,
                    res = _t.accept() => {
                        if let Ok(s) = res {
                            let s_ref = Arc::clone(&srv);
                            let c = sd.clone();
                            tokio::spawn(async move { s_ref.serve_stream(s, c).await; });
                        }
                    }
                }
            }
        });

        let mut client = UnixStream::connect(&sock).await.unwrap();
        let WireFrame::Reply {
            ok: true,
            result: Some(acq_res),
            ..
        } = send_call(
            &mut client,
            "acq",
            "provider.invoke",
            json!({
                "actor_id": "x11_test",
                "resource": "/ext/desktop/session",
                "action": "acquire",
                "args": { "scope": { "allow_unverified_targets": true } }
            }),
        )
        .await
        else {
            panic!("session acquire failed");
        };
        let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

        let WireFrame::Reply {
            ok: true,
            result: Some(mv_res),
            ..
        } = send_call(
            &mut client,
            "mv",
            "provider.invoke",
            json!({
                "actor_id": "x11_test",
                "resource": "/ext/desktop/sensitive",
                "action": "execute",
                "args": {
                    "fence": {
                        "session_id": lease.session_id,
                        "expected_control_gen": lease.control_gen
                    },
                    "action": "move_pointer",
                    "target_point": [222, 177],
                    "motion": {
                        "curve": "instant",
                        "duration_ms": 0,
                        "settle_dwell_ms": 0
                    }
                }
            }),
        )
        .await
        else {
            panic!("move_pointer over X11 failed");
        };
        let mv: MotorExecutionResult = serde_json::from_value(mv_res["output"].clone()).unwrap();
        assert_eq!(
            mv.outcome,
            MotorOutcome::InputEmittedUnverified,
            "unexpected move_pointer outcome: {mv:?}"
        );

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        let frame2 = backend
            .capture_frame(None)
            .await
            .expect("second capture_frame failed");
        assert!(frame2.width > 0 && frame2.height > 0);
        if let Some([cx, cy]) = backend.frame_cursor_pixel(&frame2) {
            assert!(
                (cx - 222.0).abs() <= 2.0,
                "expected cursor x ~222, got {cx}"
            );
            assert!(
                (cy - 177.0).abs() <= 2.0,
                "expected cursor y ~177, got {cy}"
            );
        }

        shutdown.cancel();
    }

    backend
        .release_all_inputs()
        .await
        .expect("release_all_inputs failed");
}
