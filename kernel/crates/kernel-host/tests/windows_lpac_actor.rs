#![cfg(all(windows,feature="windows-runtime-fixture"))]
// Separate native test process, owns its own private hidden console.
use std::{path::{Path,PathBuf},sync::Arc,time::Duration};
use duya_protocol::{ActorStatus,BudgetSpec,HarnessSpec,MessagePriority,SenderIdentity,SenderKind,SupervisionPolicy};
use kernel_core::{AdmitMessageParams,CreateActorParams,KernelStorage};
use kernel_drivers::DriverDispatcher;
use kernel_environment::trusted_config::{PrivateConsoleProof,WindowsInstallRoot,WindowsLpacStage,WindowsStateRoot};
use kernel_host::{KernelHost,KernelHostConfig};
use kernel_storage_sqlite::{SqliteStorage,SqliteStorageConfig};
use sha2::{Digest,Sha256};
use tokio::net::{TcpListener,TcpStream};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn actual_lpac_scheduler_sdk_actor_and_direct_os_denials() {
    let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let source_dir=fixture.path().join("source");
    let source=WindowsStateRoot::create_new(&source_dir).unwrap();
    let node=PathBuf::from(std::env::var_os("DUYA_TEST_NODE_BIN").unwrap());
    let bundle=PathBuf::from(std::env::var_os("DUYA_TEST_LPAC_BUNDLE").unwrap());
    std::fs::copy(node,source.path().join("node.exe")).unwrap();
    std::fs::copy(bundle,source.path().join("harness.mjs")).unwrap();
    let node_digest=Sha256::digest(std::fs::read(source.path().join("node.exe")).unwrap()).into();
    let bundle_digest=Sha256::digest(std::fs::read(source.path().join("harness.mjs")).unwrap()).into();
    let source=WindowsInstallRoot::acquire(&source_dir).unwrap();
    let stage=Arc::new(WindowsLpacStage::prepare(
        fixture.path(),&source.acquire_file(Path::new("node.exe")).unwrap(),node_digest,
        &source.acquire_file(Path::new("harness.mjs")).unwrap(),bundle_digest,
    ).unwrap());
    let state_path=fixture.path().join("state");
    let state=WindowsStateRoot::create_new(&state_path).unwrap();
    let private=state.path().join("private.txt");
    std::fs::write(&private,b"fixture-only").unwrap();
    let lease=state.acquire_instance_lease().unwrap();
    let storage=Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap());
    let host=KernelHost::new(KernelHostConfig::new(state.path().join("unused.sock"),"full"),
        storage.clone(),Arc::new(DriverDispatcher::default()));
    let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address=listener.local_addr().unwrap();
    // Positive connection before actor launch and after actor exits.
    let control=TcpStream::connect(address).await.unwrap();
    let (accepted,_)=listener.accept().await.unwrap();drop(control);drop(accepted);
    let actor="lpac-owned-fixture";
    storage.create_actor(CreateActorParams{
        actor_id:actor.into(),parent_actor_id:None,root_correlation_id:"fixture-lpac-real".into(),
        harness_spec:HarnessSpec::Template{name:"windows-owned-fixture".into()},mounts:vec![],
        environment:None,grants:vec![],budget:BudgetSpec::default(),supervision:SupervisionPolicy::default(),
        metadata:serde_json::json!({}),max_consecutive_failures:1,now_ms:KernelHost::now_ms(),
    }).unwrap();
    let broker=Arc::new(PrivateConsoleProof::create_dedicated().unwrap());
    host.admit_windows_lpac_diagnostic_actor(actor,None,stage.clone(),broker).await.unwrap();
    storage.admit_message(AdmitMessageParams{
        actor_id:actor.into(),idempotency_key:"fixture-start".into(),priority:MessagePriority::Normal,
        sender:SenderIdentity{kind:SenderKind::Client,id:"fixture-owner".into()},correlation_id:None,causation_ref:None,
        payload:serde_json::json!({"question":"LPAC actual SDK","private_file":state_path.join("private.txt"),"port":address.port()}),
        now_ms:KernelHost::now_ms(),
    }).unwrap();
    let stop=CancellationToken::new();
    host.spawn_scheduler_loop(stop.clone());
    tokio::time::timeout(Duration::from_secs(30),async{
        loop{
            let record=storage.get_actor(actor).unwrap().unwrap();
            if record.status==ActorStatus::Terminated {
                assert_eq!(record.latest_cp_seq,1);
                break;
            }
            assert_ne!(record.status,ActorStatus::Failed,"LPAC scheduler actor failed");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    assert!(tokio::time::timeout(Duration::from_millis(200),listener.accept()).await.is_err(),"restricted connection reached listener");
    let control=TcpStream::connect(address).await.unwrap();
    let (accepted,_)=listener.accept().await.unwrap();drop(control);drop(accepted);
    assert_eq!(std::fs::read(private).unwrap(),b"fixture-only");
    assert!(!stage.path().join("bad-new.txt").exists());
    let journal=storage.read_journal(actor,0,false).unwrap();
    assert_eq!(journal.iter().filter(|e|e.event_type=="fixture.lpac").count(),1);
    stop.cancel();
}
