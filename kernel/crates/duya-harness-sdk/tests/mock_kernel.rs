#![cfg(unix)]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use duya_harness_sdk::{
    HarnessConnection, TurnTracker,
    duya_protocol::{
        CommitRequest, InvokeEffectStatus, InvokeRequest, KernelError, KernelErrorCode,
        MessagePriority, MessageStage, OnTrapMode, OutOfBandSignal, PushEvent, SenderIdentity,
        SenderKind, WireFrame,
    },
};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::mpsc;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempSocket {
    dir: PathBuf,
    path: PathBuf,
}

impl TempSocket {
    fn new(label: &str) -> Self {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "duya-harness-sdk-test-{}-{}-{label}",
            std::process::id(),
            id
        ));
        std::fs::create_dir_all(&dir).expect("create temp socket dir");
        let path = dir.join("kernel.sock");
        Self { dir, path }
    }
}

impl Drop for TempSocket {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn send_frame(tx: &mpsc::UnboundedSender<WireFrame>, frame: WireFrame) {
    let _ = tx.send(frame);
}

#[tokio::test]
async fn hello_feature_negotiation_and_heartbeat() {
    let sock = TempSocket::new("hello-hb");
    let listener = UnixListener::bind(&sock.path).expect("bind mock socket");
    let heartbeats = Arc::new(AtomicUsize::new(0));
    let hb_counter = Arc::clone(&heartbeats);

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (r, mut w) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WireFrame>();
        let writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let mut s = serde_json::to_string(&f).expect("encode");
                s.push('\n');
                if w.write_all(s.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let mut reader = BufReader::new(r);
        let mut line = String::new();
        while reader.read_line(&mut line).await.expect("read") > 0 {
            let frame: WireFrame = serde_json::from_str(&line).expect("decode");
            line.clear();
            if let WireFrame::Call {
                id, op, payload, ..
            } = frame
            {
                match op.as_str() {
                    "hello" => {
                        assert_eq!(
                            payload.get("supported_features"),
                            Some(&json!(["streaming_deltas", "alarms"]))
                        );
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "epoch": 7,
                                    "connection_id": "conn_mock_1",
                                    "lease_ttl_ms": 15_000,
                                    "heartbeat_interval_ms": 30,
                                    "server_version": "0.1.0-mock",
                                    "protocol_version": "1",
                                    "negotiated_features": ["streaming_deltas"]
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "heartbeat" => {
                        hb_counter.fetch_add(1, Ordering::Relaxed);
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({ "lease_expires_at_ms": 99_999 })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    other => panic!("unexpected op: {other}"),
                }
            }
        }
        drop(tx);
        let _ = writer.await;
    });

    let conn = HarnessConnection::connect_with_features(
        &sock.path,
        "actor_1",
        "tok_1",
        vec!["streaming_deltas".into(), "alarms".into()],
    )
    .await
    .expect("connect");

    assert_eq!(conn.actor_id(), "actor_1");
    assert_eq!(conn.epoch(), 7);
    assert_eq!(conn.connection_id(), "conn_mock_1");
    assert_eq!(conn.server_version(), "0.1.0-mock");
    assert_eq!(conn.protocol_version(), "1");
    assert_eq!(conn.negotiated_features(), &["streaming_deltas".to_string()]);

    tokio::time::timeout(Duration::from_secs(2), async {
        while heartbeats.load(Ordering::Relaxed) < 2 {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("received multiple heartbeats");

    conn.close().await;
    let _ = server.await;
}

#[tokio::test]
async fn bootstrap_receive_turn_tracker_and_commit() {
    let sock = TempSocket::new("turn-commit");
    let listener = UnixListener::bind(&sock.path).expect("bind mock socket");
    let committed_seqs = Arc::new(tokio::sync::Mutex::new(Vec::<u64>::new()));
    let committed_seqs_srv = Arc::clone(&committed_seqs);

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (r, mut w) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WireFrame>();
        let writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let mut s = serde_json::to_string(&f).expect("encode");
                s.push('\n');
                if w.write_all(s.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let mut reader = BufReader::new(r);
        let mut line = String::new();
        let mut recv_count = 0_u64;
        while reader.read_line(&mut line).await.expect("read") > 0 {
            let frame: WireFrame = serde_json::from_str(&line).expect("decode");
            line.clear();
            if let WireFrame::Call {
                id, op, payload, ..
            } = frame
            {
                match op.as_str() {
                    "hello" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "epoch": 2,
                                    "connection_id": "conn_2",
                                    "lease_ttl_ms": 15_000,
                                    "heartbeat_interval_ms": 5_000,
                                    "server_version": "0.1.0-mock"
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "bootstrap" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "checkpoint": null,
                                    "entries": [],
                                    "unacked_count": 2,
                                    "unresolved_effects": [],
                                    "pending_traps": [],
                                    "mounts": [],
                                    "grants": [],
                                    "budget": {
                                        "max_steps": null,
                                        "max_wall_time_ms": null,
                                        "max_input_tokens": null,
                                        "max_output_tokens": null,
                                        "max_cost_micros_usd": null,
                                        "max_invocations": null,
                                        "max_read_bytes": null,
                                        "max_spawn_depth": null
                                    },
                                    "usage": {
                                        "input_tokens": 0,
                                        "output_tokens": 0,
                                        "cost_micros_usd": 0,
                                        "invocations": 0,
                                        "read_bytes": 0
                                    }
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "receive" => {
                        recv_count += 1;
                        let seq = if recv_count == 1 { 10 } else { 4 };
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "message": {
                                        "actor_id": "actor_2",
                                        "seq": seq,
                                        "idempotency_key": format!("k_{seq}"),
                                        "priority": MessagePriority::Normal,
                                        "sender": SenderIdentity {
                                            kind: SenderKind::Client,
                                            id: "client".into(),
                                        },
                                        "correlation_id": null,
                                        "causation_ref": null,
                                        "payload": { "n": seq },
                                        "stage": MessageStage::Delivered,
                                        "delivered_epoch": 2,
                                        "created_at_ms": 100,
                                        "acked_at_ms": null
                                    },
                                    "woke_by": "message"
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "commit" => {
                        let req: CommitRequest = serde_json::from_value(payload).expect("commit");
                        *committed_seqs_srv.lock().await = req.acked_seqs;
                        assert_eq!(req.expected_checkpoint_seq, 0);
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({ "journal_seq": 55, "cp_seq": 1 })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    other => panic!("unexpected op: {other}"),
                }
            }
        }
        drop(tx);
        let _ = writer.await;
    });

    let conn = HarnessConnection::connect(&sock.path, "actor_2", "tok_2")
        .await
        .expect("connect");
    let boot = conn.bootstrap().await.expect("bootstrap");
    assert_eq!(boot.unacked_count, 2);

    let mut tracker = TurnTracker::new(boot.checkpoint.map(|c| c.cp_seq).unwrap_or(0));
    let m1 = conn.receive(100).await.expect("recv 1").expect("msg 1");
    let m2 = conn.receive(100).await.expect("recv 2").expect("msg 2");
    tracker.ack_message(&m1);
    tracker.ack_message(&m2);

    let reply = conn
        .commit(CommitRequest {
            expected_checkpoint_seq: tracker.checkpoint_seq(),
            control_state: None,
            append_entries: Vec::new(),
            head_entry_id: None,
            base_entry_id: None,
            acked_seqs: tracker.take_acked_seqs(),
            events: Vec::new(),
            terminal: false,
            terminal_result: None,
        })
        .await
        .expect("commit");
    assert_eq!(reply.cp_seq, 1);
    assert_eq!(*committed_seqs.lock().await, vec![4, 10]);

    tracker.advance_checkpoint(reply.cp_seq);
    assert_eq!(tracker.checkpoint_seq(), 1);
    assert!(tracker.acked_seqs().is_empty());

    conn.close().await;
    let _ = server.await;
}

#[tokio::test]
async fn invoke_streaming_delivers_delta_push_frames() {
    let sock = TempSocket::new("stream");
    let listener = UnixListener::bind(&sock.path).expect("bind mock socket");

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (r, mut w) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WireFrame>();
        let writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let mut s = serde_json::to_string(&f).expect("encode");
                s.push('\n');
                if w.write_all(s.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let mut reader = BufReader::new(r);
        let mut line = String::new();
        while reader.read_line(&mut line).await.expect("read") > 0 {
            let frame: WireFrame = serde_json::from_str(&line).expect("decode");
            line.clear();
            if let WireFrame::Call {
                id, op, payload, ..
            } = frame
            {
                match op.as_str() {
                    "hello" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "epoch": 3,
                                    "connection_id": "conn_3",
                                    "lease_ttl_ms": 15_000,
                                    "heartbeat_interval_ms": 5_000,
                                    "server_version": "0.1.0-mock"
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "invoke" => {
                        assert_eq!(payload.get("stream"), Some(&json!(true)));
                        send_frame(
                            &tx,
                            WireFrame::Push {
                                event: PushEvent::Delta {
                                    actor_id: "actor_3".into(),
                                    call_id: id.clone(),
                                    chunk_index: 0,
                                    data: json!({ "text": "hel" }),
                                },
                            },
                        )
                        .await;
                        send_frame(
                            &tx,
                            WireFrame::Push {
                                event: PushEvent::Delta {
                                    actor_id: "actor_3".into(),
                                    call_id: id.clone(),
                                    chunk_index: 1,
                                    data: json!({ "text": "lo" }),
                                },
                            },
                        )
                        .await;
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "effect_status": InvokeEffectStatus::FastRead,
                                    "output": { "full": "hello" },
                                    "usage": null,
                                    "trap_id": null
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    other => panic!("unexpected op: {other}"),
                }
            }
        }
        drop(tx);
        let _ = writer.await;
    });

    let conn = HarnessConnection::connect(&sock.path, "actor_3", "tok_3")
        .await
        .expect("connect");

    let chunks = Arc::new(std::sync::Mutex::new(Vec::new()));
    let chunks_cb = Arc::clone(&chunks);
    let reply = conn
        .invoke_streaming(
            InvokeRequest {
                resource: "llm".into(),
                action: "complete".into(),
                args: json!({ "prompt": "hi" }),
                idempotency_key: Some("idem_stream".into()),
                side_effect: Some(false),
                budget_estimate: None,
                stream: false,
                on_trap: OnTrapMode::Wait,
                timeout_ms: Some(1_000),
            },
            move |data, idx| {
                chunks_cb.lock().expect("lock").push((idx, data));
            },
        )
        .await
        .expect("invoke_streaming");

    assert_eq!(reply.effect_status, InvokeEffectStatus::FastRead);
    assert_eq!(reply.output, Some(json!({ "full": "hello" })));
    assert_eq!(
        *chunks.lock().expect("lock"),
        vec![(0, json!({ "text": "hel" })), (1, json!({ "text": "lo" }))]
    );

    conn.close().await;
    let _ = server.await;
}

#[tokio::test]
async fn cancel_signal_cancels_token_without_closing_connection() {
    let sock = TempSocket::new("cancel-signal");
    let listener = UnixListener::bind(&sock.path).expect("bind mock socket");

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (r, mut w) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WireFrame>();
        let writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let mut s = serde_json::to_string(&f).expect("encode");
                s.push('\n');
                if w.write_all(s.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let mut reader = BufReader::new(r);
        let mut line = String::new();
        while reader.read_line(&mut line).await.expect("read") > 0 {
            let frame: WireFrame = serde_json::from_str(&line).expect("decode");
            line.clear();
            if let WireFrame::Call { id, op, .. } = frame {
                match op.as_str() {
                    "hello" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "epoch": 4,
                                    "connection_id": "conn_4",
                                    "lease_ttl_ms": 15_000,
                                    "heartbeat_interval_ms": 5_000,
                                    "server_version": "0.1.0-mock"
                                })),
                                error: None,
                            },
                        )
                        .await;
                        send_frame(
                            &tx,
                            WireFrame::Push {
                                event: PushEvent::Signal {
                                    signal: OutOfBandSignal::Cancel,
                                    cancel_gen: Some(1),
                                    reason: Some("user_abort".into()),
                                },
                            },
                        )
                        .await;
                    }
                    "alarm.list" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({ "alarms": [] })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    other => panic!("unexpected op: {other}"),
                }
            }
        }
        drop(tx);
        let _ = writer.await;
    });

    let conn = HarnessConnection::connect(&sock.path, "actor_4", "tok_4")
        .await
        .expect("connect");

    let token = conn.cancel_token();
    tokio::time::timeout(Duration::from_secs(2), token.cancelled())
        .await
        .expect("cancel token fired");

    // Socket must still be usable after CANCEL.
    let alarms = conn.list_alarms().await.expect("connection stays alive");
    assert!(alarms.is_empty());
    assert!(!conn.is_lease_lost());

    conn.reset_cancel_token();
    assert!(!conn.cancel_token().is_cancelled());

    conn.close().await;
    let _ = server.await;
}

#[tokio::test]
async fn stale_epoch_cancels_lease_lost_and_stops_heartbeat() {
    let sock = TempSocket::new("stale-epoch");
    let listener = UnixListener::bind(&sock.path).expect("bind mock socket");
    let hb_count = Arc::new(AtomicUsize::new(0));
    let saw_stale = Arc::new(AtomicBool::new(false));
    let hb_count_srv = Arc::clone(&hb_count);
    let saw_stale_srv = Arc::clone(&saw_stale);

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (r, mut w) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<WireFrame>();
        let writer = tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                let mut s = serde_json::to_string(&f).expect("encode");
                s.push('\n');
                if w.write_all(s.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let mut reader = BufReader::new(r);
        let mut line = String::new();
        while reader.read_line(&mut line).await.expect("read") > 0 {
            let frame: WireFrame = serde_json::from_str(&line).expect("decode");
            line.clear();
            if let WireFrame::Call { id, op, .. } = frame {
                match op.as_str() {
                    "hello" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: true,
                                result: Some(json!({
                                    "epoch": 5,
                                    "connection_id": "conn_5",
                                    "lease_ttl_ms": 15_000,
                                    "heartbeat_interval_ms": 25,
                                    "server_version": "0.1.0-mock"
                                })),
                                error: None,
                            },
                        )
                        .await;
                    }
                    "heartbeat" => {
                        let count = hb_count_srv.fetch_add(1, Ordering::Relaxed) + 1;
                        if count == 1 {
                            saw_stale_srv.store(true, Ordering::Relaxed);
                            send_frame(
                                &tx,
                                WireFrame::Reply {
                                    id,
                                    ok: false,
                                    result: None,
                                    error: Some(KernelError::new(
                                        KernelErrorCode::StaleEpoch,
                                        "lease superseded by newer epoch",
                                    )),
                                },
                            )
                            .await;
                        } else {
                            send_frame(
                                &tx,
                                WireFrame::Reply {
                                    id,
                                    ok: true,
                                    result: Some(json!({ "lease_expires_at_ms": 12345 })),
                                    error: None,
                                },
                            )
                            .await;
                        }
                    }
                    "alarm.list" => {
                        send_frame(
                            &tx,
                            WireFrame::Reply {
                                id,
                                ok: false,
                                result: None,
                                error: Some(KernelError::new(
                                    KernelErrorCode::StaleEpoch,
                                    "lease lost",
                                )),
                            },
                        )
                        .await;
                    }
                    other => panic!("unexpected op: {other}"),
                }
            }
        }
        drop(tx);
        let _ = writer.await;
    });

    let conn = HarnessConnection::connect(&sock.path, "actor_5", "tok_5")
        .await
        .expect("connect");

    let lease_lost = conn.lease_lost_token();
    tokio::time::timeout(Duration::from_secs(2), lease_lost.cancelled())
        .await
        .expect("lease_lost_token cancelled");

    assert!(conn.is_lease_lost());
    assert!(saw_stale.load(Ordering::Relaxed));

    let count_after_loss = hb_count.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        hb_count.load(Ordering::Relaxed),
        count_after_loss,
        "heartbeat must stop after STALE_EPOCH"
    );

    let err = conn
        .list_alarms()
        .await
        .expect_err("expected stale epoch error");
    assert!(err.is_lease_lost());
    assert!(!err.is_retryable());

    conn.close().await;
    let _ = server.await;
}
