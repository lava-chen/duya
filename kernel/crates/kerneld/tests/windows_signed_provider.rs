#![cfg(windows)]

//! Disposable CI signed package -> retained exact payload -> actual native
//! worker -> controlled SSE. No live provider, no product Serve, no publish.
#[path = "../src/windows_installed_package.rs"]
mod windows_installed_package;

use std::{path::PathBuf, time::Duration};
use duya_protocol::{WireFrame, JsonValue};
use kernel_drivers::model_service_routes::ModelServiceRoutes;
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_local_ipc::{
    windows::{request_frame_from_child, request_model_stream_from_child},
    windows_provider_package::PackageLayout,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, AsyncBufReadExt, BufReader},
    net::TcpListener,
    time::{Instant, timeout},
};

#[tokio::test]
#[ignore = "requires disposable CI fixture-signed manifest, real native bridge, Node and bundled worker"]
async fn signed_package_launches_real_bridge_and_exact_direct_profile() {
    use windows_installed_package::InstalledProviderRoot;
    let install = PathBuf::from(std::env::var_os("DUYA_TEST_SIGNED_PROVIDER_PACKAGE").expect("signed package fixture"));
    let runtime = install.join("resources/bin");
    let executable = runtime.join("duya-kerneld.exe");
    let worker = runtime.join("provider-worker.cjs");
    let commit = option_env!("DUYA_BUILD_SOURCE_COMMIT").expect("exact build source");
    let pin_text = std::env::var("DUYA_TEST_PUBLISHER_PIN").expect("CI test certificate pin");
    let mut pin = [0_u8; 32];
    for (i, byte) in pin.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&pin_text[i * 2..i * 2 + 2], 16).unwrap();
    }
    let root = InstalledProviderRoot::acquire(&executable).unwrap();
    assert!(root.verify_signed(Some(commit), &[]).is_err());
    assert!(root.verify_signed(Some(commit), &[[0_u8;32]]).is_err());
    let proof = root.verify_signed(Some(commit), &[pin]).unwrap();
    assert_eq!(proof.layout, PackageLayout::Desktop);
    assert_eq!(proof.publisher, pin);
    assert!(std::fs::OpenOptions::new().write(true).open(&worker).is_err(), "worker replacement must remain excluded");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let serving = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(socket);
        let mut first = String::new();
        stream.read_line(&mut first).await.unwrap();
        assert!(first.starts_with("POST /v1/chat/completions "));
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            if line == "\r\n" { break; }
            assert!(!line.is_empty() && headers.len() + line.len() < 32*1024);
            headers.push_str(&line);
        }
        let headers = headers.to_ascii_lowercase();
        assert!(headers.contains("authorization: bearer fixture-token\r\n"));
        let length: usize = headers.lines().find_map(|line| line.strip_prefix("content-length:"))
            .unwrap().trim().parse().unwrap();
        assert!(length < 64*1024);
        let mut body = vec![0;length];
        stream.read_exact(&mut body).await.unwrap();
        let body:JsonValue = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["model"], "fixture-model");
        assert_eq!(body["stream"], true);
        let frames = format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            serde_json::json!({"choices":[{"index":0,"delta":{"content":"verified"},"finish_reason":null}]}),
            serde_json::json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}));
        stream.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{frames}",frames.len()).as_bytes()).await.unwrap();
        stream.get_mut().flush().await.unwrap();
    });

    // Exact profile is selected from a separate checked private state root.
    let state_path = install.parent().unwrap().join(format!("fixture-state-{}", ulid::Ulid::new()));
    let state = WindowsStateRoot::create_new(&state_path).unwrap();
    drop(state);
    std::fs::write(state_path.join("model-services.toml"), format!(r#"
[providers.fixture]
type = "openai-compatible"
profiles = ["exact"]
mode = "external"
endpoint = "{endpoint}"
health_path = "/v1/models"
on_exit = "stop"
startup_timeout_ms = 15000
load_timeout_ms = 60000
max_concurrency = 1
"#)).unwrap();
    std::fs::write(state_path.join("models.json"), serde_json::to_vec(&serde_json::json!({
        "profiles":[{"id":"exact","protocol":"openai","upstreamModel":"fixture-model","baseUrl":endpoint,"apiKey":"fixture-token"}]
    })).unwrap()).unwrap();
    let state = WindowsStateRoot::acquire(&state_path).unwrap();
    let lease = state.acquire_instance_lease().unwrap();
    let routes = ModelServiceRoutes::load_verified_windows(&lease).unwrap();
    let snapshot = routes.verified_windows_direct_snapshot(&lease, "/models/exact").unwrap();

    let mut generation = proof.launch().unwrap();
    let bridge = generation.bridge();
    let configure = snapshot.configure_call("configure").unwrap();
    let (suffix, child) = bridge.connection_parts();
    let reply = request_frame_from_child(suffix, child, &configure, Instant::now()+Duration::from_secs(15)).await.unwrap();
    assert!(matches!(reply, WireFrame::Reply { ok:true, .. }));
    let finish = bridge.child_exit_watch().unwrap();
    let (suffix, child) = bridge.connection_parts();
    let call=WireFrame::Call { id:"signed-call".into(), epoch:Some(7), op:"provider.invoke".into(),
        payload:serde_json::json!({"actor_id":"ci-fixture-not-product","resource":snapshot.resource(),"action":"complete",
            "required_model_endpoint":snapshot.endpoint(),"stream":true,"args":{"prompt":"fixture"}}) };
    let mut chunks=Vec::new();
    let reply=request_model_stream_from_child(suffix, child, &call, Instant::now()+Duration::from_secs(20),
        |sequence,delta| {chunks.push((sequence,delta["text"].as_str().unwrap().to_string()));Ok(())}).await.unwrap();
    assert_eq!(chunks, vec![(0,"verified".into())]);
    assert!(matches!(reply, WireFrame::Reply { ok:true, result:Some(result), .. } if result["usage"]["input_tokens"]==3));
    timeout(Duration::from_secs(15),finish).await.unwrap().unwrap();
    assert!(child.wait().unwrap().success());
    serving.await.unwrap();
    assert!(std::fs::OpenOptions::new().write(true).open(&worker).is_err());
    drop(generation);
    // A post-launch modification must invalidate the pinned signed byte tuple.
    std::fs::write(&worker, b"changed worker").unwrap();
    assert!(root.verify_signed(Some(commit), &[pin]).is_err());
    drop(lease);
    drop(state);
    let _=std::fs::remove_dir_all(state_path);
}
