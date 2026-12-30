#![cfg(windows)]

// Actual native bridge + bundled Node worker against a controlled HTTP
// endpoint. Fixture credentials only; no model API/live service claim.

use std::{io, path::PathBuf, process::Command, time::Duration};
use duya_protocol::{JsonValue, WireFrame};
use kernel_local_ipc::{
    windows::{LocalRequestError, request_frame_from_child, request_model_stream_from_child},
    windows_bootstrap::TrustedBridge,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::{Instant, timeout},
};

fn fixture_path(name: &str) -> PathBuf {
    let path = PathBuf::from(std::env::var_os(name).expect(name));
    assert!(path.is_absolute() && path.is_file(), "invalid {name}");
    path
}

async fn controlled_provider(cancel: bool) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(stream);
        let mut first = String::new();
        stream.read_line(&mut first).await.unwrap();
        assert!(first.starts_with("POST /v1/chat/completions "));
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            if line == "\r\n" { break; }
            assert!(!line.is_empty() && headers.len() + line.len() < 32 * 1024);
            headers.push_str(&line);
        }
        let lower = headers.to_ascii_lowercase();
        assert!(lower.contains("authorization: bearer fixture-token\r\n"));
        let length: usize = lower.lines().find_map(|line| line.strip_prefix("content-length:"))
            .unwrap().trim().parse().unwrap();
        assert!(length < 64 * 1024);
        let mut body = vec![0; length];
        stream.read_exact(&mut body).await.unwrap();
        let body: JsonValue = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["model"], "fixture-model");
        assert_eq!(body["stream"], true);
        let first = format!("data: {}\n\n", serde_json::json!({
            "choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]
        }));
        let rest = format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n", serde_json::json!({
            "choices":[{"index":0,"delta":{"content":"second"},"finish_reason":null}]
        }), serde_json::json!({
            "choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}
        }));
        if cancel {
            stream.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
            stream.get_mut().write_all(first.as_bytes()).await.unwrap();
            stream.get_mut().flush().await.unwrap();
            // Native owner revocation drops the pipe, kills the worker and
            // closes its HTTP connection rather than reusing the stream.
            let mut byte = [0u8; 1];
            match timeout(Duration::from_secs(15), stream.read(&mut byte)).await.unwrap() {
                Ok(0) => {}
                Err(error) if matches!(error.kind(), io::ErrorKind::ConnectionReset | io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionAborted) => {}
                other => panic!("expected revoked model connection, got {other:?}"),
            }
        } else {
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{first}{rest}", first.len()+rest.len());
            stream.get_mut().write_all(response.as_bytes()).await.unwrap();
            stream.get_mut().flush().await.unwrap();
        }
    });
    (endpoint, task)
}

fn bridge() -> TrustedBridge {
    let mut command = Command::new(env!("CARGO_BIN_EXE_duya-model-provider-bridge"));
    command.arg(fixture_path("DUYA_TEST_NODE_BIN"))
        .arg(fixture_path("DUYA_TEST_MODEL_WORKER_JS"))
        .env("DUYA_PROVIDER_CONFIG_JSON", "must-not-be-read");
    TrustedBridge::spawn(command).unwrap()
}

async fn configure(bridge: &mut TrustedBridge, endpoint: &str) {
    let configure = WireFrame::Call {
        id: "configure".into(), epoch: None, op: "provider.bridge.configure".into(),
        payload: serde_json::json!({
            "protocol_version":2, "resource":"/models/exact", "required_model_endpoint":endpoint,
            "profile":{"id":"exact","protocol":"openai","upstreamModel":"fixture-model","baseUrl":endpoint,"apiKey":"fixture-token"}
        }),
    };
    let (suffix, child) = bridge.connection_parts();
    let reply = request_frame_from_child(suffix, child, &configure,
        Instant::now() + Duration::from_secs(15)).await.unwrap();
    assert!(matches!(reply, WireFrame::Reply { ok: true, result: Some(value), .. }
        if value["protocol_version"] == 2 && value["resource"] == "/models/exact"));
}

fn invoke(endpoint: &str) -> WireFrame {
    WireFrame::Call { id: "stream".into(), epoch: Some(7), op: "provider.invoke".into(),
        payload: serde_json::json!({
            "actor_id":"native-fixture","resource":"/models/exact","action":"complete",
            "required_model_endpoint":endpoint,"stream":true,"args":{"prompt":"fixture"},
        }) }
}

#[tokio::test]
#[ignore = "requires the built standalone provider-worker bundle and native Node; no external endpoint"]
async fn round_trips_actual_bundle_over_authenticated_windows_stream() {
    let (endpoint, serving) = controlled_provider(false).await;
    let mut bridge = bridge();
    configure(&mut bridge, &endpoint).await;
    let finished = bridge.child_exit_watch().unwrap();
    let (suffix, child) = bridge.connection_parts();
    let mut received = Vec::new();
    let reply = request_model_stream_from_child(suffix, child, &invoke(&endpoint),
        Instant::now() + Duration::from_secs(20), |sequence, delta| {
            received.push((sequence, delta["text"].as_str().unwrap().to_string()));
            Ok(())
        }).await.unwrap();
    assert_eq!(received, [(0, "first".to_string()), (1, "second".to_string())]);
    assert!(matches!(reply, WireFrame::Reply { id, ok: true, result: Some(value), .. }
        if id == "stream" && value["usage"]["input_tokens"] == 3 && value["usage"]["output_tokens"] == 2));
    timeout(Duration::from_secs(15), finished).await.unwrap().unwrap();
    assert!(child.wait().unwrap().success());
    serving.await.unwrap();
}

#[tokio::test]
#[ignore = "requires the built standalone provider-worker bundle and native Node; no external endpoint"]
async fn revoked_native_stream_closes_actual_worker_without_receipt_or_replay() {
    let (endpoint, serving) = controlled_provider(true).await;
    let mut bridge = bridge();
    configure(&mut bridge, &endpoint).await;
    let finished = bridge.child_exit_watch().unwrap();
    let (suffix, child) = bridge.connection_parts();
    let mut count = 0;
    let result = request_model_stream_from_child(suffix, child, &invoke(&endpoint),
        Instant::now() + Duration::from_secs(20), |_sequence, _delta| {
            count += 1;
            Err(io::Error::other("consumer revoked"))
        }).await;
    assert!(matches!(result, Err(LocalRequestError::ReceiptUnknown(_))));
    assert_eq!(count, 1);
    timeout(Duration::from_secs(15), finished).await.unwrap().unwrap();
    let _ = child.wait().unwrap();
    serving.await.unwrap();
}
