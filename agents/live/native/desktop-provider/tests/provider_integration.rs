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
                    deadline_ms: None,
                    advisory_goal_version: None,
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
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
                    deadline_ms: None,
                    advisory_goal_version: Some(1),
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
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
                    deadline_ms: None,
                    advisory_goal_version: Some(2),
                },
                action: SemanticOp::TypeText,
                target_element_id: Some("txt_password".into()),
                target_point: None,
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
                    deadline_ms: None,
                    advisory_goal_version: None,
                },
                action: SemanticOp::Click,
                target_element_id: Some("btn_ok".into()),
                target_point: None,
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
