#![cfg(all(windows, feature = "windows-runtime-fixture"))]

//! Disposable CI signed package -> retained exact payload -> actual native
//! worker -> controlled SSE. No live provider, no product Serve, no publish.
#[path = "../src/windows_installed_package.rs"]
mod windows_installed_package;

use std::{path::PathBuf, sync::Arc, time::Duration};
use duya_protocol::{ActorStatus, BudgetSpec, GrantConstraints, GrantPolicy, GrantSpec, HarnessSpec, JsonValue, MessagePriority, SenderIdentity, SenderKind, SupervisionPolicy};
use kernel_core::{AdmitMessageParams, CreateActorParams, KernelStorage};
use kernel_drivers::DriverDispatcher;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use tokio_util::sync::CancellationToken;
use kernel_drivers::model_service_routes::ModelServiceRoutes;
use kernel_environment::trusted_config::{PrivateConsoleProof,WindowsInstallRoot,WindowsStateRoot};
use kernel_local_ipc::windows_provider_package::PackageLayout;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, AsyncBufReadExt, BufReader},
    net::TcpListener,
    time::timeout,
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
    let root = Arc::new(InstalledProviderRoot::acquire(&executable).unwrap());
    assert!(root.verify_signed(Some(commit), &[]).is_err());
    assert!(root.verify_signed(Some(commit), &[[0_u8;32]]).is_err());
    let proof = root.verify_signed(Some(commit), &[pin]).unwrap();
    assert_eq!(proof.layout, PackageLayout::Desktop);
    assert_eq!(proof.publisher, pin);
    assert!(std::fs::OpenOptions::new().write(true).open(&worker).is_err(), "worker replacement must remain excluded");
    drop(proof);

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
    let snapshot = Arc::new(routes.verified_windows_direct_snapshot(&lease, "/models/exact").unwrap());
    let storage = Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap());
    let drivers = Arc::new(DriverDispatcher::default());
    windows_installed_package::install_verified_model(
        &drivers.providers, root.clone(), commit, vec![pin], snapshot,
    ).await.unwrap();
    assert_eq!(drivers.providers.count().await, 1);
    assert!(drivers.providers.find_descriptor("/models/other", "complete").await.is_none());
    assert!(drivers.providers.register("/models/".into(),
        duya_protocol::ProviderEndpoint::CurrentConnection, vec![],None,None).await.is_err());
    let host = KernelHost::new(
        KernelHostConfig::new(state.path().join("unused.sock"),"full"),
        storage.clone(), drivers,
    );
    let approved_bundle_path = PathBuf::from(std::env::var_os("DUYA_TEST_LPAC_MODEL_BUNDLE").expect("CI-approved bundled SDK fixture"));
    let digest_text = std::env::var("DUYA_TEST_LPAC_MODEL_DIGEST").expect("independent fixture digest");
    let mut bundle_digest = [0_u8; 32];
    for (i, byte) in bundle_digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digest_text[i*2..i*2+2],16).unwrap();
    }
    let stage_parent = install.parent().unwrap().join(format!("fixture-lpac-{}",ulid::Ulid::new()));
    let stage_root = WindowsStateRoot::create_new(&stage_parent).unwrap();
    drop(stage_root);
    std::fs::copy(approved_bundle_path, stage_parent.join("approved.mjs")).unwrap();
    let fixture_source = WindowsInstallRoot::acquire(&stage_parent).unwrap();
    let bundle = fixture_source.acquire_file(std::path::Path::new("approved.mjs")).unwrap();
    let broker = Arc::new(PrivateConsoleProof::create_dedicated().unwrap());
    // Same private narrow transport and actual SDK, but only the second actor
    // has an exact capability grant. No user-controlled epoch or model path.
    let scheduler_stop=CancellationToken::new();
    host.spawn_scheduler_loop(scheduler_stop.clone());
    for (actor, denied) in [("model-denied",true),("model-allowed",false)] {
        let grants = if denied { vec![] } else { vec![GrantSpec {
            resource_pattern:"/models/exact".into(), actions:vec!["complete".into()],
            policy:GrantPolicy::Allow, constraints:GrantConstraints::default(), expires_at_ms:None,
        }] };
        let now = KernelHost::now_ms();
        storage.create_actor(CreateActorParams {
            actor_id:actor.into(), parent_actor_id:None, root_correlation_id:format!("fixture-{actor}"),
            harness_spec:HarnessSpec::Template{name:"windows-owned-fixture".into()}, mounts:vec![],
            environment:None, grants, budget:BudgetSpec::default(), supervision:SupervisionPolicy::default(),
            metadata:serde_json::json!({}), max_consecutive_failures:3, now_ms:now,
        }).unwrap();
        let proof = root.verify_signed(Some(commit), &[pin]).unwrap();
        let stage = Arc::new(proof.prepare_lpac_fixture_stage(&stage_parent,&bundle,bundle_digest).unwrap());
        drop(proof);
        host.admit_windows_lpac_diagnostic_actor(actor,Some("/models/exact".into()),stage,broker.clone()).await.unwrap();
        storage.admit_message(AdmitMessageParams {
            actor_id:actor.into(),idempotency_key:"fixture-start".into(),priority:MessagePriority::Normal,
            sender:SenderIdentity{kind:SenderKind::Client,id:"fixture-owner".into()},correlation_id:None,causation_ref:None,
            payload:serde_json::json!({"question":"fixture request","denied":denied}),now_ms:KernelHost::now_ms(),
        }).unwrap();
        timeout(Duration::from_secs(60),async {
            loop {
                let status=storage.get_actor(actor).unwrap().unwrap().status;
                if status==ActorStatus::Terminated {break;}
                assert_ne!(status,ActorStatus::Failed,"scheduler fixture failed");
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }).await.unwrap();
        let actor_record=storage.get_actor(actor).unwrap().unwrap();
        assert_eq!(actor_record.status,ActorStatus::Terminated);
        assert_eq!(actor_record.latest_cp_seq,1);
        let journal=storage.read_journal(actor,0,false).unwrap();
        assert!(journal.iter().any(|event|event.event_type==if denied {"fixture.model_denied"} else {"fixture.model"}));
        if !denied { assert_eq!(actor_record.usage.input_tokens,3); }
    }
    serving.await.unwrap();
    scheduler_stop.cancel();
    drop(host);
    drop(storage);
    drop(bundle);
    drop(fixture_source);
    let _=std::fs::remove_dir_all(&stage_parent);
    // A post-launch modification must invalidate the pinned signed byte tuple.
    timeout(Duration::from_secs(5),async {
        loop {
            if let Ok(file)=std::fs::OpenOptions::new().write(true).open(&worker) {
                drop(file);
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }).await.unwrap();
    std::fs::write(&worker, b"changed worker").unwrap();
    assert!(root.verify_signed(Some(commit), &[pin]).is_err());
    drop(lease);
    drop(state);
    let _=std::fs::remove_dir_all(state_path);
}
