#![cfg(windows)]

use std::{path::PathBuf, process::Command, time::Duration};

use duya_protocol::{JsonValue, WireFrame};
use kernel_local_ipc::{windows::request_frame_from_child, windows_bootstrap::TrustedBridge};
use tokio::time::Instant;

fn fixture_path(name: &str) -> PathBuf {
    let path = PathBuf::from(std::env::var_os(name).expect(name));
    assert!(path.is_absolute() && path.is_file(), "invalid {name}");
    path
}

#[tokio::test]
#[ignore = "requires simultaneously serving a local fixture model and built Node provider worker"]
async fn round_trips_real_worker_over_authenticated_windows_bridge() {
    let node = fixture_path("DUYA_TEST_NODE_BIN");
    let worker = fixture_path("DUYA_TEST_MODEL_WORKER_JS");
    let config = std::env::var_os("DUYA_PROVIDER_CONFIG_JSON").expect("fixture model profile");
    let required_endpoint =
        std::env::var("DUYA_TEST_WINDOWS_MODEL_ENDPOINT").expect("fixture model endpoint");
    let profile =
        std::env::var("DUYA_TEST_WINDOWS_MODEL_PROFILE").unwrap_or_else(|_| "local".into());
    let mut command = Command::new(env!("CARGO_BIN_EXE_duya-model-provider-bridge"));
    command
        .arg(node)
        .arg(worker)
        .env("DUYA_PROVIDER_CONFIG_JSON", config);
    let mut bridge = TrustedBridge::spawn(command).unwrap();
    let (suffix, child) = bridge.connection_parts();

    let health = WireFrame::Call {
        id: "health".into(),
        epoch: None,
        op: "provider.bridge.health".into(),
        payload: JsonValue::Null,
    };
    let reply = request_frame_from_child(
        suffix,
        child,
        &health,
        Instant::now() + Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(
        matches!(reply, WireFrame::Reply { ok: true, result: Some(value), .. }
        if value.get("protocol_version").and_then(|v| v.as_u64()) == Some(1))
    );

    let invoke = WireFrame::Call {
        id: "complete".into(),
        epoch: None,
        op: "provider.invoke".into(),
        payload: serde_json::json!({
            "actor_id": "native-fixture",
            "resource": format!("/models/{profile}"),
            "action": "complete",
            "required_model_endpoint": required_endpoint,
            "stream": false,
            "args": { "prompt": "native pipe fixture" },
        }),
    };
    let reply = request_frame_from_child(
        suffix,
        child,
        &invoke,
        Instant::now() + Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(
        matches!(reply, WireFrame::Reply { id, ok: true, result: Some(value), .. }
        if id == "complete" && value.get("output").is_some() && value.get("usage").is_some())
    );
}
