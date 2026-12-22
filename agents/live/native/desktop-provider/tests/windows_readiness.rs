//! Windows transport probes only. No production mount, screen or input access.
#![cfg(windows)]

use std::{process::Command, sync::Arc, time::Duration};

use duya_desktop_provider::{
    backend::GuardState,
    backends::mock::{MockBackend, MockFaultMode},
    data_channel::DataChannelServer,
    frame_ring::{CursorHistoryRing, FrameRing},
    protocol::{DataChannelClientMessage, DataChannelServerMessage},
    session::SessionManager,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{ClientOptions, ServerOptions},
    sync::Mutex,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[test]
fn daemon_rejects_unsupported_transport_without_touching_paths() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("rpc.sock");
    std::fs::write(&socket, b"sentinel").unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_duya-live-desktopd"))
        .arg("--socket")
        .arg(&socket)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("UNSUPPORTED_TRANSPORT"));
    assert_eq!(std::fs::read(&socket).unwrap(), b"sentinel");
    assert!(!dir.path().join("desktop-perception.sock").exists());
}

#[tokio::test]
async fn local_pipe_rejects_unknown_session_before_perception() {
    // Keep this probe synthetic: no real credentials or desktop backend.
    timeout(Duration::from_secs(5), async {
        let name = format!(r"\\.\pipe\duya-live-test-{}", ulid::Ulid::new());
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create(&name)
            .unwrap();
        let mut client = ClientOptions::new().open(&name).unwrap();
        pipe.connect().await.unwrap();
        let guard = Arc::new(GuardState::new());
        let server = Arc::new(DataChannelServer::new(
            Arc::new(MockBackend::new(MockFaultMode::None)),
            guard.clone(),
            Arc::new(SessionManager::new(guard)),
            Arc::new(Mutex::new(FrameRing::new())),
            Arc::new(Mutex::new(CursorHistoryRing::new())),
        ));
        let serving = tokio::spawn(server.serve_stream(pipe, CancellationToken::new()));
        let mut bytes = serde_json::to_vec(&DataChannelClientMessage::Handshake {
            session_id: "missing".into(),
            stream_token: "synthetic".into(),
            max_fps: None,
            diff_threshold: None,
            max_edge_px: None,
            encodings: None,
            display_id: None,
            stitch_monitors: None,
            include_ui_tree_diff: None,
        })
        .unwrap();
        bytes.push(b'\n');
        client.write_all(&bytes).await.unwrap();
        let mut line = String::new();
        BufReader::new(client).read_line(&mut line).await.unwrap();
        assert!(matches!(
            serde_json::from_str::<DataChannelServerMessage>(&line).unwrap(),
            DataChannelServerMessage::Error { code, .. } if code == "UNAUTHORIZED"
        ));
        serving.await.unwrap();
    })
    .await
    .expect("named pipe handshake timed out");
}
