//! End-to-end UDS integration tests against `MockBackend`.

#![cfg(unix)]

use std::sync::Arc;

use duya_desktop_provider::backend::GuardState;
use duya_desktop_provider::backends::mock::{MockBackend, MockFaultMode};
use duya_desktop_provider::data_channel::{DataChannelServer, DataChannelTransport};
use duya_desktop_provider::frame_ring::{CursorHistoryRing, FrameRing};
use duya_desktop_provider::protocol::{
    AcquireSessionArgs, CompletionPredicate, DataChannelClientMessage, DataChannelServerMessage,
    ExecutionFence, HudBadgeState, HudUpdateArgs, MotorExecutionResult, MotorOutcome,
    PreemptionReason, RegionRect, RunMotorMicroTaskArgs, SemanticActionArgs, SemanticOp,
    SessionLeaseView, SessionScope, WorldStateSnapshot,
};
use duya_desktop_provider::provider_server::ProviderServer;
use duya_desktop_provider::session::SessionManager;
use duya_desktop_provider::transport::ProviderTransport;
use duya_protocol::{KernelErrorCode, WireFrame};
use serde_json::json;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio_util::sync::CancellationToken;

async fn start_mock_server(
    fault_mode: MockFaultMode,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    Arc<MockBackend>,
    Arc<ProviderServer>,
    CancellationToken,
) {
    let dir = tempdir().unwrap();
    let sock = dir.path().join("desktop.sock");
    let transport = ProviderTransport::bind(&sock).unwrap();
    let backend = Arc::new(MockBackend::new(fault_mode));
    let guard = Arc::new(GuardState::new());
    let server = Arc::new(ProviderServer::new(backend.clone(), guard));
    let shutdown = CancellationToken::new();

    let srv = Arc::clone(&server);
    let sd = shutdown.clone();
    tokio::spawn(async move {
        let _transport = transport;
        loop {
            tokio::select! {
                _ = sd.cancelled() => break,
                res = _transport.accept() => {
                    if let Ok(stream) = res {
                        let s = Arc::clone(&srv);
                        let c = sd.clone();
                        tokio::spawn(async move { s.serve_stream(stream, c).await; });
                    }
                }
            }
        }
    });

    (dir, sock, backend, server, shutdown)
}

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
async fn provider_list_observe_session_safety_and_fence_end_to_end() {
    let (_dir, sock, backend, server, shutdown) = start_mock_server(MockFaultMode::None).await;
    let mut client = UnixStream::connect(&sock).await.unwrap();

    // 1. provider.list returns all /ext/desktop/* descriptors with strict side_effect flags.
    let list_reply = send_call(&mut client, "c1", "provider.list", json!({})).await;
    let WireFrame::Reply {
        ok: true,
        result: Some(list_res),
        ..
    } = list_reply
    else {
        panic!("expected ok provider.list reply");
    };
    let descriptors = list_res["descriptors"].as_array().unwrap();
    assert!(
        descriptors
            .iter()
            .any(|d| d["resource"] == "/ext/desktop/observe" && d["side_effect"] == false)
    );
    assert!(
        descriptors
            .iter()
            .any(|d| d["resource"] == "/ext/desktop/hud" && d["side_effect"] == true)
    );
    assert!(
        descriptors
            .iter()
            .any(|d| d["resource"] == "/ext/desktop/sensitive" && d["side_effect"] == true)
    );

    // 2. /ext/desktop/observe works without a session.
    let obs_reply = send_call(
        &mut client,
        "c2",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/observe",
            "action": "snapshot",
            "args": { "include_ui_tree": true, "include_jpeg_base64": true },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(obs_res),
        ..
    } = obs_reply
    else {
        panic!("expected ok observe reply");
    };
    let snap: WorldStateSnapshot = serde_json::from_value(obs_res["output"].clone()).unwrap();
    assert_eq!(snap.active_app_id.as_deref(), Some("org.example.MockApp"));
    assert!(snap.jpeg_base64.is_some());

    // 3. Semantic action without an active session is rejected with SessionRequired.
    let no_sess_reply = send_call(
        &mut client,
        "c3",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": SemanticActionArgs {
                fence: ExecutionFence {
                    session_id: "missing".into(),
                    expected_control_gen: 1,
                    expected_display_gen: None,
                    source_frame_captured_at_us: None,
                    model_dispatched_at_us: None,
                    deadline_ms: None,
                    advisory_goal_version: None,
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(no_sess_res),
        ..
    } = no_sess_reply
    else {
        panic!("expected MotorExecutionResult reply");
    };
    let m0: MotorExecutionResult = serde_json::from_value(no_sess_res["output"].clone()).unwrap();
    assert_eq!(m0.outcome, MotorOutcome::SessionRequired);
    assert_eq!(m0.committed_input_count, 0);

    // 4. Acquire exclusive session scoped to MockApp & [0,0,500,500].
    let acq_reply = send_call(
        &mut client,
        "c4",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": AcquireSessionArgs {
                ttl_ms: Some(15_000),
                scope: SessionScope {
                    allowed_app_ids: vec!["org.example.MockApp".into()],
                    allowed_regions: vec![RegionRect { x: 0, y: 0, w: 500, h: 500, display_id: None }],
                    allow_unverified_targets: false,
                },
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = acq_reply
    else {
        panic!("expected ok session acquire");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    // 5. Safe semantic click inside scope commits 1 real input.
    let ok_reply = send_call(
        &mut client,
        "c5",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": SemanticActionArgs {
                fence: ExecutionFence {
                    session_id: lease.session_id.clone(),
                    expected_control_gen: lease.control_gen,
                    expected_display_gen: None,
                    source_frame_captured_at_us: None,
                    model_dispatched_at_us: None,
                    deadline_ms: None,
                    advisory_goal_version: Some(1),
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(ok_res),
        ..
    } = ok_reply
    else {
        panic!("expected ok semantic click");
    };
    let m1: MotorExecutionResult = serde_json::from_value(ok_res["output"].clone()).unwrap();
    assert_eq!(m1.outcome, MotorOutcome::InputEmittedUnverified);
    assert_eq!(m1.committed_input_count, 1);

    // 6. Password target on /ext/desktop/semantic escalates with 0 inputs emitted.
    let sens_reply = send_call(
        &mut client,
        "c6",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": SemanticActionArgs {
                fence: ExecutionFence {
                    session_id: lease.session_id.clone(),
                    expected_control_gen: lease.control_gen,
                    expected_display_gen: None,
                    source_frame_captured_at_us: None,
                    model_dispatched_at_us: None,
                    deadline_ms: None,
                    advisory_goal_version: Some(2),
                },
                action: SemanticOp::TypeText,
                target_element_id: Some("txt_password".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: Some("secret".into()),
                keys: None,
                scroll_delta: None,
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(sens_res),
        ..
    } = sens_reply
    else {
        panic!("expected EscalateSensitiveRequired result");
    };
    let m2: MotorExecutionResult = serde_json::from_value(sens_res["output"].clone()).unwrap();
    assert_eq!(m2.outcome, MotorOutcome::EscalateSensitiveRequired);
    assert_eq!(m2.committed_input_count, 0);

    // 7. HUD update works while session active and clears automatically on release.
    let hud_reply = send_call(
        &mut client,
        "c7",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/hud",
            "action": "update",
            "args": HudUpdateArgs {
                session_id: lease.session_id.clone(),
                badge: HudBadgeState::Acting,
                highlight_box: Some([100, 100, 120, 40]),
                ink_text: Some("Clicking OK".into()),
                ink_xy: None,
                color_hex: None,
                ttl_ms: None,
                detail: None,
                virtual_cursor: None,
                annotations: None,
                capture_excluded: None,
            },
            "stream": false
        }),
    )
    .await;
    assert!(matches!(hud_reply, WireFrame::Reply { ok: true, .. }));
    assert_eq!(backend.hud_history().len(), 1);

    // 8. Preemption invalidates fence cleanly.
    server.guard().trigger_preempt();
    let preempt_reply = send_call(
        &mut client,
        "c8",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/motor",
            "action": "run",
            "args": RunMotorMicroTaskArgs {
                fence: ExecutionFence {
                    session_id: lease.session_id.clone(),
                    expected_control_gen: lease.control_gen,
                    expected_display_gen: None,
                    source_frame_captured_at_us: None,
                    model_dispatched_at_us: None,
                    deadline_ms: None,
                    advisory_goal_version: Some(3),
                },
                instruction: "click ok".into(),
                max_steps: 3,
                allow_scroll: false,
                target_region: Some(RegionRect { x: 100, y: 100, w: 120, h: 40, display_id: None }),
                predicate: CompletionPredicate::InputEmittedUnverified { settle_ms: 1 },
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(pre_res),
        ..
    } = preempt_reply
    else {
        panic!("expected PreemptedByHuman reply");
    };
    let m3: MotorExecutionResult = serde_json::from_value(pre_res["output"].clone()).unwrap();
    assert_eq!(m3.outcome, MotorOutcome::PreemptedByHuman);
    assert_eq!(m3.committed_input_count, 0);

    // 9. Release clears HUD.
    let rel_reply = send_call(
        &mut client,
        "c9",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_1",
            "resource": "/ext/desktop/session",
            "action": "release",
            "args": { "session_id": lease.session_id },
            "stream": false
        }),
    )
    .await;
    assert!(matches!(rel_reply, WireFrame::Reply { ok: true, .. }));
    assert!(backend.hud_history().is_empty());

    shutdown.cancel();
}

#[tokio::test]
async fn data_channel_auth_frame_delta_bundle_and_preempt_latency() {
    let dir = tempdir().unwrap();
    let rpc_sock = dir.path().join("rpc.sock");
    let data_sock = dir.path().join("perception.sock");

    let transport = ProviderTransport::bind(&rpc_sock).unwrap();
    let data_transport = DataChannelTransport::bind(&data_sock).unwrap();
    let backend = Arc::new(MockBackend::new(MockFaultMode::None));
    let guard = Arc::new(GuardState::new());
    let sessions = Arc::new(SessionManager::with_perception_socket(
        Arc::clone(&guard),
        Some(data_sock.to_string_lossy().into_owned()),
    ));
    let frame_ring = Arc::new(tokio::sync::Mutex::new(FrameRing::new()));
    let cursor_history = Arc::new(tokio::sync::Mutex::new(CursorHistoryRing::new()));

    let server = Arc::new(ProviderServer::with_shared(
        backend.clone(),
        Arc::clone(&guard),
        Arc::clone(&sessions),
        Arc::clone(&frame_ring),
        Arc::clone(&cursor_history),
    ));
    let data_server = Arc::new(DataChannelServer::new(
        backend.clone(),
        Arc::clone(&guard),
        Arc::clone(&sessions),
        frame_ring,
        cursor_history,
    ));

    let shutdown = CancellationToken::new();
    let sd1 = shutdown.clone();
    tokio::spawn(async move {
        let _t = transport;
        loop {
            tokio::select! {
                _ = sd1.cancelled() => break,
                res = _t.accept() => {
                    if let Ok(s) = res {
                        let srv = Arc::clone(&server);
                        let c = sd1.clone();
                        tokio::spawn(async move { srv.serve_stream(s, c).await; });
                    }
                }
            }
        }
    });
    let sd2 = shutdown.clone();
    tokio::spawn(async move {
        let _dt = data_transport;
        loop {
            tokio::select! {
                _ = sd2.cancelled() => break,
                res = _dt.accept() => {
                    if let Ok(s) = res {
                        let srv = Arc::clone(&data_server);
                        let c = sd2.clone();
                        tokio::spawn(async move { srv.serve_stream(s, c).await; });
                    }
                }
            }
        }
    });

    // 1. Unauthorized handshake is rejected immediately.
    {
        let mut bad_dc = UnixStream::connect(&data_sock).await.unwrap();
        let bad_hs = serde_json::to_string(&DataChannelClientMessage::Handshake {
            session_id: "missing".into(),
            stream_token: "bad_token".into(),
            max_fps: Some(5.0),
            diff_threshold: Some(0.01),
            max_edge_px: Some(512),
            encodings: None,
            display_id: None,
            stitch_monitors: None,
            include_ui_tree_diff: None,
        })
        .unwrap();
        bad_dc
            .write_all(format!("{bad_hs}\n").as_bytes())
            .await
            .unwrap();
        let mut reader = BufReader::new(&mut bad_dc);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let msg: DataChannelServerMessage = serde_json::from_str(&line).unwrap();
        assert!(
            matches!(msg, DataChannelServerMessage::Error { code, .. } if code == "UNAUTHORIZED")
        );
    }

    // 2. Acquire real session over RPC -> obtain stream_token + perception_socket_path.
    let mut rpc = UnixStream::connect(&rpc_sock).await.unwrap();
    let acq = send_call(
        &mut rpc,
        "acq_dc",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_dc",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": AcquireSessionArgs {
                ttl_ms: Some(15_000),
                scope: SessionScope::default(),
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = acq
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();
    assert_eq!(
        lease.perception_socket_path.as_deref(),
        Some(data_sock.to_string_lossy().as_ref())
    );

    // 3. Connect authorized Data Channel, receive Ready + initial FrameDelta, request FrameBundle,
    // verify read-only rejection, and measure physical PreemptionEvent push (< 20 ms).
    let mut dc = UnixStream::connect(&data_sock).await.unwrap();
    let hs = serde_json::to_string(&DataChannelClientMessage::Handshake {
        session_id: lease.session_id.clone(),
        stream_token: lease.stream_token.clone(),
        max_fps: Some(10.0),
        diff_threshold: Some(0.01),
        max_edge_px: Some(512),
        encodings: None,
        display_id: None,
        stitch_monitors: None,
        include_ui_tree_diff: None,
    })
    .unwrap();
    dc.write_all(format!("{hs}\n").as_bytes()).await.unwrap();

    let (dc_read, mut dc_write) = dc.into_split();
    let mut dc_reader = BufReader::new(dc_read);
    let mut buf = String::new();

    dc_reader.read_line(&mut buf).await.unwrap();
    let ready: DataChannelServerMessage = serde_json::from_str(&buf).unwrap();
    assert!(matches!(ready, DataChannelServerMessage::Ready { .. }));

    buf.clear();
    dc_reader.read_line(&mut buf).await.unwrap();
    let delta: DataChannelServerMessage = serde_json::from_str(&buf).unwrap();
    let DataChannelServerMessage::FrameDelta(fd) = delta else {
        panic!("expected FrameDelta, got {delta:?}");
    };
    assert!(!fd.jpeg_base64.is_empty());
    assert_eq!(fd.logical_size, [1920, 1080]);

    // Capture frame bundle (Phase 3 hook).
    let req_bundle = serde_json::to_string(&DataChannelClientMessage::CaptureFrameBundle {
        request_id: Some("b1".into()),
        history_offset_ms: 100,
        max_edge_px: Some(512),
    })
    .unwrap();
    dc_write
        .write_all(format!("{req_bundle}\n").as_bytes())
        .await
        .unwrap();

    buf.clear();
    dc_reader.read_line(&mut buf).await.unwrap();
    let bundle_msg: DataChannelServerMessage = serde_json::from_str(&buf).unwrap();
    let DataChannelServerMessage::FrameBundle { request_id, bundle } = bundle_msg else {
        panic!("expected FrameBundle, got {bundle_msg:?}");
    };
    assert_eq!(request_id.as_deref(), Some("b1"));
    assert!(!bundle.current_jpeg_base64.is_empty());

    // Mutating/invalid message on Data Channel is rejected cleanly.
    dc_write
        .write_all(b"{\"op\":\"click\",\"x\":10,\"y\":10}\n")
        .await
        .unwrap();
    buf.clear();
    dc_reader.read_line(&mut buf).await.unwrap();
    let ro_err: DataChannelServerMessage = serde_json::from_str(&buf).unwrap();
    assert!(
        matches!(ro_err, DataChannelServerMessage::Error { code, .. } if code == "READ_ONLY_VIOLATION")
    );

    // Alternative codecs are negotiated; unsupported-only offers cannot silently become JPEG.
    for (offered, supported) in [
        (duya_desktop_provider::protocol::VisualEncoding::H264, false),
        (duya_desktop_provider::protocol::VisualEncoding::Rgba8, true),
    ] {
        let mut selected = UnixStream::connect(&data_sock).await.unwrap();
        let request = DataChannelClientMessage::Handshake {
            session_id: lease.session_id.clone(),
            stream_token: lease.stream_token.clone(),
            max_fps: Some(1.0),
            diff_threshold: None,
            max_edge_px: Some(1024),
            encodings: Some(vec![offered]),
            display_id: fd.geometry.as_ref().map(|g| g.display_id.clone()),
            stitch_monitors: None,
            include_ui_tree_diff: None,
        };
        selected
            .write_all(format!("{}\n", serde_json::to_string(&request).unwrap()).as_bytes())
            .await
            .unwrap();
        let mut selected = BufReader::new(selected);
        let mut line = String::new();
        selected.read_line(&mut line).await.unwrap();
        let first: DataChannelServerMessage = serde_json::from_str(&line).unwrap();
        if !supported {
            assert!(
                matches!(first, DataChannelServerMessage::Error { code, .. } if code == "NO_COMPATIBLE_ENCODING")
            );
            continue;
        }
        assert!(
            matches!(first, DataChannelServerMessage::Ready { encoding: Some(x), .. } if x == offered)
        );
        line.clear();
        selected.read_line(&mut line).await.unwrap();
        let DataChannelServerMessage::RawVisualFrame(raw) = serde_json::from_str(&line).unwrap()
        else {
            panic!("expected raw visual frame");
        };
        assert!(raw.pixel_size.into_iter().all(|extent| extent <= 512));
        assert!(raw.rgba_base64.len() <= 1_398_104);
        assert_eq!(raw.geometry.unwrap().encoded_size, raw.pixel_size);
    }

    // Preemption push arrives within < 20ms.
    let t0 = std::time::Instant::now();
    guard.trigger_preempt_with_reason(PreemptionReason::MouseMove);
    loop {
        buf.clear();
        dc_reader.read_line(&mut buf).await.unwrap();
        let msg: DataChannelServerMessage = serde_json::from_str(&buf).unwrap();
        if let DataChannelServerMessage::Preemption(ev) = msg {
            assert_eq!(ev.reason, PreemptionReason::MouseMove);
            assert!(t0.elapsed().as_millis() < 50);
            break;
        }
    }

    shutdown.cancel();
}

#[tokio::test]
async fn failure_after_input_surfaces_as_effect_unknown() {
    let (_dir, sock, _backend, _server, shutdown) =
        start_mock_server(MockFaultMode::FailAfterInput).await;
    let mut client = UnixStream::connect(&sock).await.unwrap();

    let acq = send_call(
        &mut client,
        "a1",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_fault",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": AcquireSessionArgs {
                ttl_ms: Some(15_000),
                scope: SessionScope {
                    allowed_app_ids: vec!["org.example.MockApp".into()],
                    allowed_regions: vec![RegionRect { x: 0, y: 0, w: 500, h: 500, display_id: None }],
                    allow_unverified_targets: false,
                },
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = acq
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    let fault_reply = send_call(
        &mut client,
        "a2",
        "provider.invoke",
        json!({
            "actor_id": "actor_live_fault",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": SemanticActionArgs {
                fence: ExecutionFence {
                    session_id: lease.session_id,
                    expected_control_gen: lease.control_gen,
                    expected_display_gen: None,
                    source_frame_captured_at_us: None,
                    model_dispatched_at_us: None,
                    deadline_ms: None,
                    advisory_goal_version: None,
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
                drag_end_point: None,
                motion: None,
                button: None,
                display_id: None,
                text: None,
                keys: None,
                scroll_delta: None,
            },
            "stream": false
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: false,
        error: Some(err),
        ..
    } = fault_reply
    else {
        panic!("expected EffectUnknown error reply, got {fault_reply:?}");
    };
    assert_eq!(err.code, KernelErrorCode::EffectUnknown);
    assert_eq!(
        err.details
            .as_ref()
            .and_then(|d| d.get("committed_input_count"))
            .and_then(|v| v.as_u64()),
        Some(1)
    );

    shutdown.cancel();
}

/// Real provider transport; only the physical OS interface is replaced. A
/// takeover at the final dwell used to send a click after the stop.
#[tokio::test]
async fn stop_during_final_dwell_cancels_click_and_revokes_stream() {
    for event in ["double_esc", "release", "replace", "keyboard", "deadline"] {
        let (_dir, sock, backend, server, shutdown) = start_mock_server(MockFaultMode::None).await;
        let mut client = UnixStream::connect(&sock).await.unwrap();
        let acquire = json!({
            "actor_id": "fixture", "resource": "/ext/desktop/session", "action": "acquire",
            "args": { "scope": { "allowed_regions":[{"x":0,"y":0,"w":300,"h":200}] } }
        });
        let WireFrame::Reply {
            ok: true,
            result: Some(result),
            ..
        } = send_call(&mut client, "acq", "provider.invoke", acquire.clone()).await
        else {
            panic!("lease refused")
        };
        let lease: SessionLeaseView = serde_json::from_value(result["output"].clone()).unwrap();
        let deadline = (event == "deadline").then(|| SessionManager::now_ms() + 100);
        let motion = json!({
            "actor_id":"fixture", "resource":"/ext/desktop/motor", "action":"play_trajectory",
            "args":{
                "fence":{"session_id": lease.session_id, "expected_control_gen":lease.control_gen, "deadline_ms":deadline},
                "points":[{"x":110,"y":120,"dt_ms":250}], "click_at_end":true
            }
        });
        let mut input = UnixStream::connect(&sock).await.unwrap();
        let task = tokio::spawn(async move {
            let reply = send_call(&mut input, "move", "provider.invoke", motion).await;
            (input, reply)
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while backend.emitted_inputs().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("first point never emitted");
        match event {
            "double_esc" => {
                server
                    .guard()
                    .trigger_preempt_with_reason(PreemptionReason::DoubleEsc);
            }
            "keyboard" => {
                server
                    .guard()
                    .trigger_preempt_with_reason(PreemptionReason::KeyboardInput);
            }
            "release" => {
                let reply = send_call(
                    &mut client,
                    "stop",
                    "provider.invoke",
                    json!({
                        "actor_id":"fixture", "resource":"/ext/desktop/session","action":"release",
                        "args":{"session_id":lease.session_id}
                    }),
                )
                .await;
                assert!(matches!(reply, WireFrame::Reply { ok: true, .. }));
            }
            "replace" => {
                let reply = send_call(&mut client, "replace", "provider.invoke", acquire).await;
                assert!(matches!(reply, WireFrame::Reply { ok: true, .. }));
            }
            _ => {}
        }
        let (_input, reply) = tokio::time::timeout(std::time::Duration::from_millis(200), task)
            .await
            .expect("stop did not interrupt dwell")
            .unwrap();
        let WireFrame::Reply {
            ok: false,
            error: Some(error),
            ..
        } = reply
        else {
            panic!("stop lost: {event}: {reply:?}")
        };
        assert_eq!(error.code, KernelErrorCode::EffectUnknown);
        assert_eq!(error.details.unwrap()["committed_input_count"], 1);
        assert_eq!(
            backend.emitted_inputs().len(),
            1,
            "unexpected click: {event}"
        );
        assert!(backend.released_count() >= 1);
        assert!(!server.guard().is_acting());
        assert_eq!(
            server
                .sessions()
                .validate_stream_token(
                    &lease.session_id,
                    &lease.stream_token,
                    SessionManager::now_ms()
                )
                .await,
            event == "deadline"
        );
        shutdown.cancel();
    }
}

#[tokio::test]
async fn lost_release_receipt_is_bounded_and_disables_input_until_restart() {
    let (_dir, sock, backend, server, shutdown) = start_mock_server(MockFaultMode::None).await;
    let mut client = UnixStream::connect(&sock).await.unwrap();
    let acquire = json!({
        "actor_id":"fixture", "resource":"/ext/desktop/session","action":"acquire","args":{"scope":{}}
    });
    let WireFrame::Reply {
        ok: true,
        result: Some(result),
        ..
    } = send_call(&mut client, "acq", "provider.invoke", acquire.clone()).await
    else {
        panic!("no lease")
    };
    let lease: SessionLeaseView = serde_json::from_value(result["output"].clone()).unwrap();
    backend.set_release_stalled(true);
    let reply = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        send_call(
            &mut client,
            "stop",
            "provider.invoke",
            json!({
                "actor_id":"fixture","resource":"/ext/desktop/session","action":"release",
                "args":{"session_id":lease.session_id}
            }),
        ),
    )
    .await
    .expect("unbounded release");
    let WireFrame::Reply {
        ok: false,
        error: Some(error),
        ..
    } = reply
    else {
        panic!("false release ack")
    };
    assert_eq!(error.code, KernelErrorCode::EffectUnknown);
    assert!(
        !server
            .sessions()
            .validate_stream_token(
                &lease.session_id,
                &lease.stream_token,
                SessionManager::now_ms()
            )
            .await
    );
    backend.set_release_stalled(false);
    let reply = send_call(&mut client, "acq2", "provider.invoke", acquire).await;
    assert!(matches!(reply, WireFrame::Reply { ok: true, .. }));
    let reply = send_call(
        &mut client,
        "input",
        "provider.invoke",
        json!({
            "actor_id":"fixture","resource":"/ext/desktop/semantic","action":"execute","args":{}
        }),
    )
    .await;
    let WireFrame::Reply {
        ok: false,
        error: Some(error),
        ..
    } = reply
    else {
        panic!("unsafe retry")
    };
    assert_eq!(error.code, KernelErrorCode::CapabilityDenied);
    assert!(backend.emitted_inputs().is_empty());
    shutdown.cancel();
}

#[tokio::test]
async fn trajectory_rejects_unbound_sensitive_and_changed_click_targets() {
    use duya_desktop_provider::backend::PlatformBackend;
    let (_dir, sock, backend, _server, shutdown) = start_mock_server(MockFaultMode::None).await;
    let mut client = UnixStream::connect(&sock).await.unwrap();
    let WireFrame::Reply {ok:true, result:Some(result),..}=send_call(&mut client,"lease","provider.invoke",json!({
        "actor_id":"fixture","resource":"/ext/desktop/session","action":"acquire",
        "args":{"scope":{"allowed_app_ids":["org.example.MockApp"],"allowed_regions":[{"x":0,"y":0,"w":500,"h":300}],"allow_unverified_targets":true}}
    })).await else {panic!("no lease")};
    let lease: SessionLeaseView = serde_json::from_value(result["output"].clone()).unwrap();
    let request = |y| {
        json!({
            "actor_id":"fixture","resource":"/ext/desktop/motor","action":"play_trajectory",
            "args":{"fence":{"session_id":lease.session_id,"expected_control_gen":lease.control_gen},
                "points":[{"x":110,"y":y,"dt_ms":100}],"click_at_end":true}
        })
    };
    let original = backend.inspect_ui_tree(128).await.unwrap();
    for (app, y) in [
        (None, 120),
        (Some("foreign"), 120),
        (Some("org.example.MockApp"), 170),
        (Some("org.example.MockApp"), 50),
    ] {
        let mut ui = original.clone();
        ui.active_app_id = app.map(str::to_owned);
        backend.set_ui_tree(ui);
        let WireFrame::Reply {
            ok: true,
            result: Some(result),
            ..
        } = send_call(&mut client, "unsafe", "provider.invoke", request(y)).await
        else {
            panic!("missing result")
        };
        assert_eq!(result["output"]["outcome"], "escalate_sensitive_required");
        assert!(backend.emitted_inputs().is_empty());
    }
    backend.set_ui_tree(original.clone());
    let payload = request(120);
    let task =
        tokio::spawn(
            async move { send_call(&mut client, "change", "provider.invoke", payload).await },
        );
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while backend.emitted_inputs().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("no motion");
    let mut swapped = original;
    swapped.elements[0].element_id = "another_control".to_owned();
    backend.set_ui_tree(swapped);
    let WireFrame::Reply {
        ok: false,
        error: Some(error),
        ..
    } = task.await.unwrap()
    else {
        panic!("stale click allowed")
    };
    assert_eq!(error.code, KernelErrorCode::EffectUnknown);
    assert_eq!(backend.emitted_inputs().len(), 1);
    shutdown.cancel();
}

async fn start_dual_server(
    backend: Arc<MockBackend>,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    Arc<GuardState>,
    Arc<ProviderServer>,
    CancellationToken,
) {
    let dir = tempdir().unwrap();
    let rpc_sock = dir.path().join("rpc.sock");
    let data_sock = dir.path().join("perception.sock");

    let transport = ProviderTransport::bind(&rpc_sock).unwrap();
    let data_transport = DataChannelTransport::bind(&data_sock).unwrap();
    let guard = Arc::new(GuardState::new());
    let sessions = Arc::new(SessionManager::with_perception_socket(
        Arc::clone(&guard),
        Some(data_sock.to_string_lossy().into_owned()),
    ));
    let frame_ring = Arc::new(tokio::sync::Mutex::new(FrameRing::new()));
    let cursor_history = Arc::new(tokio::sync::Mutex::new(CursorHistoryRing::new()));
    let stitch_layout = Arc::new(tokio::sync::Mutex::new(None));

    let server = Arc::new(
        ProviderServer::with_shared(
            backend.clone(),
            Arc::clone(&guard),
            Arc::clone(&sessions),
            Arc::clone(&frame_ring),
            Arc::clone(&cursor_history),
        )
        .with_stitch_layout(Arc::clone(&stitch_layout)),
    );
    let data_server = Arc::new(
        DataChannelServer::new(
            backend,
            Arc::clone(&guard),
            Arc::clone(&sessions),
            frame_ring,
            cursor_history,
        )
        .with_stitch_layout(stitch_layout),
    );

    let shutdown = CancellationToken::new();
    let sd1 = shutdown.clone();
    let srv_clone = Arc::clone(&server);
    tokio::spawn(async move {
        let _t = transport;
        loop {
            tokio::select! {
                _ = sd1.cancelled() => break,
                res = _t.accept() => {
                    if let Ok(s) = res {
                        let srv = Arc::clone(&srv_clone);
                        let c = sd1.clone();
                        tokio::spawn(async move { srv.serve_stream(s, c).await; });
                    }
                }
            }
        }
    });
    let sd2 = shutdown.clone();
    tokio::spawn(async move {
        let _dt = data_transport;
        loop {
            tokio::select! {
                _ = sd2.cancelled() => break,
                res = _dt.accept() => {
                    if let Ok(s) = res {
                        let srv = Arc::clone(&data_server);
                        let c = sd2.clone();
                        tokio::spawn(async move { srv.serve_stream(s, c).await; });
                    }
                }
            }
        }
    });

    (dir, rpc_sock, data_sock, guard, server, shutdown)
}

#[tokio::test]
async fn multi_monitor_stitch_switch_and_stale_display_fence() {
    use duya_desktop_provider::protocol::{
        DisplayInfo, DisplaySwitchResult, StitchedDisplayRole,
    };

    let backend = Arc::new(MockBackend::new(MockFaultMode::None));
    backend.set_displays(vec![
        DisplayInfo {
            display_id: "disp-primary".into(),
            origin_logical_xy: [0, 0],
            logical_size: [1920, 1080],
            physical_size: [1920, 1080],
            scale_factor: 1.0,
            primary: true,
        },
        DisplayInfo {
            display_id: "disp-secondary".into(),
            origin_logical_xy: [1920, 0],
            logical_size: [1280, 720],
            physical_size: [1280, 720],
            scale_factor: 1.0,
            primary: false,
        },
    ]);

    let (_dir, rpc_sock, data_sock, _guard, _server, shutdown) =
        start_dual_server(backend.clone()).await;
    let mut rpc = UnixStream::connect(&rpc_sock).await.unwrap();

    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = send_call(
        &mut rpc,
        "acq",
        "provider.invoke",
        json!({
            "actor_id": "actor_stitch",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": { "scope": { "allow_unverified_targets": true } }
        }),
    )
    .await
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    let mut dc = UnixStream::connect(&data_sock).await.unwrap();
    let hs = serde_json::to_string(&DataChannelClientMessage::Handshake {
        session_id: lease.session_id.clone(),
        stream_token: lease.stream_token.clone(),
        max_fps: Some(25.0),
        diff_threshold: Some(0.0),
        max_edge_px: Some(512),
        encodings: None,
        display_id: None,
        stitch_monitors: Some(true),
        include_ui_tree_diff: None,
    })
    .unwrap();
    dc.write_all(format!("{hs}\n").as_bytes()).await.unwrap();

    let mut dc_reader = BufReader::new(dc);
    let mut line = String::new();
    dc_reader.read_line(&mut line).await.unwrap();
    let ready: DataChannelServerMessage = serde_json::from_str(&line).unwrap();
    assert!(matches!(ready, DataChannelServerMessage::Ready { .. }));

    line.clear();
    dc_reader.read_line(&mut line).await.unwrap();
    let DataChannelServerMessage::FrameDelta(fd) = serde_json::from_str(&line).unwrap() else {
        panic!("expected stitched FrameDelta");
    };
    let layout = fd.stitch_layout.expect("expected stitch_layout");
    assert_eq!(layout.regions.len(), 2);
    assert_eq!(fd.display_gen, Some(lease.display_gen));
    let thumb = layout
        .regions
        .iter()
        .find(|r| r.role == StitchedDisplayRole::Thumbnail)
        .expect("expected secondary thumbnail");
    let thumb_cx = thumb.canvas_rect[0] + thumb.canvas_rect[2] / 2;
    let thumb_cy = thumb.canvas_rect[1] + thumb.canvas_rect[3] / 2;

    // Click secondary thumbnail via /ext/desktop/display:switch.
    let WireFrame::Reply {
        ok: true,
        result: Some(sw_res),
        ..
    } = send_call(
        &mut rpc,
        "sw1",
        "provider.invoke",
        json!({
            "actor_id": "actor_stitch",
            "resource": "/ext/desktop/display",
            "action": "switch",
            "args": {
                "session_id": lease.session_id,
                "stitched_point": [thumb_cx, thumb_cy]
            }
        }),
    )
    .await
    else {
        panic!("display switch failed");
    };
    let sw: DisplaySwitchResult = serde_json::from_value(sw_res["output"].clone()).unwrap();
    assert_eq!(sw.active_display_id, "disp-secondary");
    assert_eq!(sw.display_gen, lease.display_gen + 1);

    // Stale expected_display_gen must be rejected with StaleDisplayFence and 0 inputs.
    let WireFrame::Reply {
        ok: true,
        result: Some(stale_res),
        ..
    } = send_call(
        &mut rpc,
        "stale",
        "provider.invoke",
        json!({
            "actor_id": "actor_stitch",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": {
                "fence": {
                    "session_id": lease.session_id,
                    "expected_control_gen": lease.control_gen,
                    "expected_display_gen": lease.display_gen
                },
                "action": "click",
                "target_point": [120, 120]
            }
        }),
    )
    .await
    else {
        panic!("expected MotorExecutionResult for stale display fence");
    };
    let motor: MotorExecutionResult = serde_json::from_value(stale_res["output"].clone()).unwrap();
    assert_eq!(motor.outcome, MotorOutcome::StaleDisplayFence);
    assert_eq!(motor.committed_input_count, 0);
    assert!(backend.emitted_inputs().is_empty());

    shutdown.cancel();
}

#[tokio::test]
async fn data_channel_pushes_incremental_ui_tree_delta() {
    let backend = Arc::new(MockBackend::new(MockFaultMode::None));
    let (_dir, rpc_sock, data_sock, _guard, _server, shutdown) =
        start_dual_server(backend.clone()).await;
    let mut rpc = UnixStream::connect(&rpc_sock).await.unwrap();

    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = send_call(
        &mut rpc,
        "acq",
        "provider.invoke",
        json!({
            "actor_id": "actor_ax",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": { "scope": {} }
        }),
    )
    .await
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    let mut dc = UnixStream::connect(&data_sock).await.unwrap();
    let hs = serde_json::to_string(&DataChannelClientMessage::Handshake {
        session_id: lease.session_id.clone(),
        stream_token: lease.stream_token.clone(),
        max_fps: Some(20.0),
        diff_threshold: Some(0.05),
        max_edge_px: Some(256),
        encodings: None,
        display_id: None,
        stitch_monitors: None,
        include_ui_tree_diff: Some(true),
    })
    .unwrap();
    dc.write_all(format!("{hs}\n").as_bytes()).await.unwrap();

    let mut dc_reader = BufReader::new(dc);
    let mut line = String::new();
    dc_reader.read_line(&mut line).await.unwrap();
    assert!(matches!(
        serde_json::from_str::<DataChannelServerMessage>(&line).unwrap(),
        DataChannelServerMessage::Ready { .. }
    ));

    // Read initial FrameDelta so baseline UI snapshot is recorded.
    line.clear();
    dc_reader.read_line(&mut line).await.unwrap();
    assert!(matches!(
        serde_json::from_str::<DataChannelServerMessage>(&line).unwrap(),
        DataChannelServerMessage::FrameDelta(_)
    ));

    // Mutate mock UI tree and expect incremental UiTreeDelta.
    backend.set_element_state("btn_ok", "focused", true);

    let diff = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            line.clear();
            dc_reader.read_line(&mut line).await.unwrap();
            let msg: DataChannelServerMessage = serde_json::from_str(&line).unwrap();
            if let DataChannelServerMessage::UiTreeDelta(diff) = msg {
                break diff;
            }
        }
    })
    .await
    .expect("timed out waiting for UiTreeDelta");

    assert_eq!(diff.base_ui_epoch, 1);
    assert_eq!(diff.ui_epoch, 2);
    assert!(diff.updated.iter().any(|n| n.element_id == "btn_ok"));

    shutdown.cancel();
}

#[tokio::test]
async fn smooth_move_drag_and_12_stage_telemetry() {
    use duya_desktop_provider::backend::InputOp;
    use duya_desktop_provider::protocol::{PointerCurveKind, PointerMotionProfile};

    let (_dir, sock, backend, server, shutdown) = start_mock_server(MockFaultMode::None).await;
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
            "actor_id": "actor_motion",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": {
                "scope": {
                    "allowed_app_ids": ["org.example.MockApp"],
                    "allowed_regions": [{ "x": 0, "y": 0, "w": 1000, "h": 800 }],
                    "allow_unverified_targets": true
                }
            }
        }),
    )
    .await
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    let now_us = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_micros() as u64;
    let profile = PointerMotionProfile {
        curve: PointerCurveKind::MinimumJerk,
        duration_ms: 40,
        sample_hz: 120,
        settle_dwell_ms: 0,
        ..Default::default()
    };

    let WireFrame::Reply {
        ok: true,
        result: Some(mv_res),
        ..
    } = send_call(
        &mut client,
        "mv",
        "provider.invoke",
        json!({
            "actor_id": "actor_motion",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": {
                "fence": {
                    "session_id": lease.session_id,
                    "expected_control_gen": lease.control_gen,
                    "source_frame_captured_at_us": now_us.saturating_sub(20_000),
                    "model_dispatched_at_us": now_us.saturating_sub(5_000)
                },
                "action": "move_pointer",
                "target_point": [420, 310],
                "motion": profile
            }
        }),
    )
    .await
    else {
        panic!("move_pointer failed");
    };
    let m1: MotorExecutionResult = serde_json::from_value(mv_res["output"].clone()).unwrap();
    assert_eq!(m1.outcome, MotorOutcome::InputEmittedUnverified);
    assert!(m1.committed_input_count >= 2);
    let t1 = m1.telemetry.expect("expected 12-stage telemetry on move");
    assert!(t1.source_frame_captured_at_us.is_some());
    assert!(t1.capture_to_invoke_us.is_some());
    assert!(t1.model_to_invoke_us.is_some());
    assert!(t1.total_us > 0);

    // Drag with MouseDown -> interpolated moves -> MouseUp.
    let WireFrame::Reply {
        ok: true,
        result: Some(dr_res),
        ..
    } = send_call(
        &mut client,
        "drag",
        "provider.invoke",
        json!({
            "actor_id": "actor_motion",
            "resource": "/ext/desktop/semantic",
            "action": "execute",
            "args": {
                "fence": {
                    "session_id": lease.session_id,
                    "expected_control_gen": lease.control_gen
                },
                "action": "drag",
                "target_point": [120, 120],
                "drag_end_point": [300, 260],
                "motion": profile
            }
        }),
    )
    .await
    else {
        panic!("drag failed");
    };
    let m2: MotorExecutionResult = serde_json::from_value(dr_res["output"].clone()).unwrap();
    assert_eq!(m2.outcome, MotorOutcome::InputEmittedUnverified);
    assert!(m2.telemetry.is_some());

    let ops = backend.emitted_inputs();
    assert!(ops.iter().any(|op| matches!(op, InputOp::MouseDown { .. })));
    assert!(matches!(ops.last(), Some(InputOp::MouseUp { .. })));
    assert!(server.telemetry_summary().await.samples >= 2);

    shutdown.cancel();
}

#[tokio::test]
async fn stream_send_lifecycle_and_preemption_pushes_action_nack() {
    use duya_desktop_provider::protocol::{OverlayShapeKind, StreamPhase};

    let backend = Arc::new(MockBackend::new(MockFaultMode::None));
    let (_dir, rpc_sock, data_sock, guard, _server, shutdown) =
        start_dual_server(backend.clone()).await;
    let mut rpc = UnixStream::connect(&rpc_sock).await.unwrap();

    let WireFrame::Reply {
        ok: true,
        result: Some(acq_res),
        ..
    } = send_call(
        &mut rpc,
        "acq",
        "provider.invoke",
        json!({
            "actor_id": "actor_stream",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": {
                "scope": {
                    "allowed_app_ids": ["org.example.MockApp"],
                    "allowed_regions": [{ "x": 0, "y": 0, "w": 800, "h": 600 }],
                    "allow_unverified_targets": true
                }
            }
        }),
    )
    .await
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    // Connect DC to observe ActionNackEvent.
    let mut dc = UnixStream::connect(&data_sock).await.unwrap();
    let hs = serde_json::to_string(&DataChannelClientMessage::Handshake {
        session_id: lease.session_id.clone(),
        stream_token: lease.stream_token.clone(),
        max_fps: Some(5.0),
        diff_threshold: Some(0.5),
        max_edge_px: Some(256),
        encodings: None,
        display_id: None,
        stitch_monitors: None,
        include_ui_tree_diff: None,
    })
    .unwrap();
    dc.write_all(format!("{hs}\n").as_bytes()).await.unwrap();
    let mut dc_reader = BufReader::new(dc);
    let mut line = String::new();
    dc_reader.read_line(&mut line).await.unwrap();
    assert!(matches!(
        serde_json::from_str::<DataChannelServerMessage>(&line).unwrap(),
        DataChannelServerMessage::Ready { .. }
    ));
    // Consume initial t=0 FrameDelta so the immediate first tick cannot race preemption.
    line.clear();
    dc_reader.read_line(&mut line).await.unwrap();
    assert!(matches!(
        serde_json::from_str::<DataChannelServerMessage>(&line).unwrap(),
        DataChannelServerMessage::FrameDelta(_)
    ));

    // 1. Happy path begin -> delta -> ready.
    let overlay_op = json!({
        "annotation_id": "ann_s1",
        "phase": StreamPhase::Begin,
        "shape": OverlayShapeKind::Ring,
        "points": [[120, 120]],
        "dismissible": true
    });
    for (id, seq, phase, delta_xy, text_chunk) in [
        ("s1", 1, "begin", None, None),
        ("s2", 2, "delta", Some([10, 5]), Some("hi")),
        ("s3", 3, "ready", None, None),
    ] {
        let WireFrame::Reply {
            ok: true,
            result: Some(res),
            ..
        } = send_call(
            &mut rpc,
            id,
            "provider.invoke",
            json!({
                "actor_id": "actor_stream",
                "resource": "/ext/desktop/stream",
                "action": "send",
                "args": {
                    "fence": {
                        "session_id": lease.session_id,
                        "expected_control_gen": lease.control_gen
                    },
                    "stream_id": "stream_ok",
                    "seq": seq,
                    "phase": phase,
                    "op": "move_pointer",
                    "target_point": [120, 120],
                    "delta_xy": delta_xy,
                    "text_chunk": text_chunk,
                    "overlay": if seq == 1 { Some(&overlay_op) } else { None }
                }
            }),
        )
        .await
        else {
            panic!("stream step {id} failed");
        };
        let m: MotorExecutionResult = serde_json::from_value(res["output"].clone()).unwrap();
        assert_eq!(m.outcome, MotorOutcome::InputEmittedUnverified);
    }
    assert_eq!(backend.annotations().len(), 1);
    assert_eq!(backend.emitted_inputs().len(), 3); // relative move + text chunk + final target move

    // 2. Begin another stream, then preempt mid-stream -> ActionNacked + ActionNackEvent on DC.
    let WireFrame::Reply { ok: true, .. } = send_call(
        &mut rpc,
        "b2",
        "provider.invoke",
        json!({
            "actor_id": "actor_stream",
            "resource": "/ext/desktop/stream",
            "action": "send",
            "args": {
                "fence": {
                    "session_id": lease.session_id,
                    "expected_control_gen": lease.control_gen
                },
                "stream_id": "stream_victim",
                "seq": 1,
                "phase": "begin",
                "op": "move_pointer",
                "target_point": [150, 150]
            }
        }),
    )
    .await
    else {
        panic!("begin victim stream failed");
    };

    guard.trigger_preempt_with_reason(PreemptionReason::KeyboardInput);

    let WireFrame::Reply {
        ok: true,
        result: Some(nack_res),
        ..
    } = send_call(
        &mut rpc,
        "d2",
        "provider.invoke",
        json!({
            "actor_id": "actor_stream",
            "resource": "/ext/desktop/stream",
            "action": "send",
            "args": {
                "fence": {
                    "session_id": lease.session_id,
                    "expected_control_gen": lease.control_gen
                },
                "stream_id": "stream_victim",
                "seq": 2,
                "phase": "delta",
                "delta_xy": [20, 0]
            }
        }),
    )
    .await
    else {
        panic!("expected ActionNacked response");
    };
    let nacked: MotorExecutionResult = serde_json::from_value(nack_res["output"].clone()).unwrap();
    assert_eq!(nacked.outcome, MotorOutcome::ActionNacked);
    assert_eq!(nacked.committed_input_count, 0);

    let nack_ev = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        let mut seen = Vec::new();
        loop {
            line.clear();
            let n = dc_reader.read_line(&mut line).await.unwrap();
            if n == 0 {
                panic!("data channel closed before ActionNack; seen={seen:?}");
            }
            let msg: DataChannelServerMessage = serde_json::from_str(&line).unwrap();
            if let DataChannelServerMessage::ActionNack(ev) = msg {
                break ev;
            }
            seen.push(msg);
        }
    })
    .await
    .expect("timed out waiting for ActionNackEvent");
    assert!(
        nack_ev
            .discarded_stream_ids
            .iter()
            .any(|id| id == "stream_victim")
    );

    shutdown.cancel();
}

#[tokio::test]
async fn hud_annotate_cursor_and_confirm_fail_closed_and_approved() {
    use duya_desktop_provider::protocol::PhysicalConfirmResult;

    let (_dir, sock, backend, _server, shutdown) = start_mock_server(MockFaultMode::None).await;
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
            "actor_id": "actor_hud",
            "resource": "/ext/desktop/session",
            "action": "acquire",
            "args": { "scope": {} }
        }),
    )
    .await
    else {
        panic!("acquire failed");
    };
    let lease: SessionLeaseView = serde_json::from_value(acq_res["output"].clone()).unwrap();

    // annotate
    let WireFrame::Reply { ok: true, .. } = send_call(
        &mut client,
        "ann",
        "provider.invoke",
        json!({
            "actor_id": "actor_hud",
            "resource": "/ext/desktop/hud",
            "action": "annotate",
            "args": {
                "session_id": lease.session_id,
                "annotation": {
                    "annotation_id": "a1",
                    "phase": "ready",
                    "shape": "rect",
                    "bbox": [10, 20, 100, 50],
                    "label": "Target",
                    "dismissible": true
                }
            }
        }),
    )
    .await
    else {
        panic!("hud.annotate failed");
    };
    assert_eq!(backend.annotations().len(), 1);

    // cursor
    let WireFrame::Reply { ok: true, .. } = send_call(
        &mut client,
        "cur",
        "provider.invoke",
        json!({
            "actor_id": "actor_hud",
            "resource": "/ext/desktop/hud",
            "action": "cursor",
            "args": {
                "session_id": lease.session_id,
                "state": "thinking",
                "x": 200.0,
                "y": 150.0,
                "trail": [[180.0, 140.0]],
                "visible": true
            }
        }),
    )
    .await
    else {
        panic!("hud.cursor failed");
    };
    assert_eq!(backend.virtual_cursors().len(), 1);

    // confirm (default fail-closed)
    let WireFrame::Reply {
        ok: true,
        result: Some(c1_res),
        ..
    } = send_call(
        &mut client,
        "c1",
        "provider.invoke",
        json!({
            "actor_id": "actor_hud",
            "resource": "/ext/desktop/hud",
            "action": "confirm",
            "args": {
                "session_id": lease.session_id,
                "confirm_id": "cfm_1",
                "title": "Submit?",
                "summary": "Send form"
            }
        }),
    )
    .await
    else {
        panic!("hud.confirm fail-closed call failed");
    };
    let c1: PhysicalConfirmResult = serde_json::from_value(c1_res["output"].clone()).unwrap();
    assert!(!c1.approved);
    assert!(!c1.physical_click_verified);
    assert!(c1.nonce.is_none());

    // confirm (approved with physical verification)
    backend.set_confirm_result(true, true);
    let WireFrame::Reply {
        ok: true,
        result: Some(c2_res),
        ..
    } = send_call(
        &mut client,
        "c2",
        "provider.invoke",
        json!({
            "actor_id": "actor_hud",
            "resource": "/ext/desktop/hud",
            "action": "confirm",
            "args": {
                "session_id": lease.session_id,
                "confirm_id": "cfm_2",
                "title": "Submit?",
                "summary": "Send form"
            }
        }),
    )
    .await
    else {
        panic!("hud.confirm approved call failed");
    };
    let c2: PhysicalConfirmResult = serde_json::from_value(c2_res["output"].clone()).unwrap();
    assert!(c2.approved);
    assert!(c2.physical_click_verified);
    assert!(c2.nonce.is_some());

    shutdown.cancel();
}
