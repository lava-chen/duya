#![cfg(windows)]
//! Test the real default-build approved store → scoped scheduler → LPAC SDK
//! seam. Only Node's provenance is a CI fixture in this native unit test;
//! the separate signed installed fixture proves actual pinned Node bytes.
use std::{path::{Path,PathBuf},sync::Arc,time::Duration};
use duya_protocol::{ActorStatus,BudgetSpec,HarnessSpec,MessagePriority,SenderIdentity,SenderKind,SupervisionPolicy};
use kernel_core::{AdmitMessageParams,CreateActorParams,KernelStorage};
use kernel_drivers::DriverDispatcher;
use kernel_environment::trusted_config::{PrivateConsoleProof,WindowsHarnessStore,WindowsInstallRoot,WindowsLpacStage,WindowsStateRoot};
use kernel_host::{KernelHost,KernelHostConfig};
use kernel_storage_sqlite::{SqliteStorage,SqliteStorageConfig};
use sha2::{Digest,Sha256};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn approved_artifact_runs_only_exact_actor_and_native_revocation_blocks_reentry(){
    let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
    let source_dir=fixture.path().join("source");
    let source=WindowsStateRoot::create_new(&source_dir).unwrap();
    let node_dir=fixture.path().join("node");
    let node_root=WindowsStateRoot::create_new(&node_dir).unwrap();
    std::fs::copy(PathBuf::from(std::env::var_os("DUYA_TEST_NODE_BIN").unwrap()),node_root.path().join("node.exe")).unwrap();
    std::fs::copy(PathBuf::from(std::env::var_os("DUYA_TEST_OWNER_LPAC_BUNDLE").unwrap()),source.path().join("echo.mjs")).unwrap();
    std::fs::write(source.path().join("duya-plugin.json"),serde_json::to_vec(&serde_json::json!({
        "schemaVersion":1,"id":"example.echo","version":"1.0.0","name":"Echo","agent":{
            "name":"Echo","harnessName":"example-echo","version":"1.0.0","trustTier":"in-process-trusted",
            "entrypoint":{"program":"node","args":["./echo.mjs"]},"protocol":{"id":"example.echo/v1"}}
    })).unwrap()).unwrap();
    let state=WindowsStateRoot::create_new(&fixture.path().join("state")).unwrap();
    let lease=state.acquire_instance_lease().unwrap();
    let artifacts=WindowsHarnessStore::open(&lease).unwrap();
    let reviewed=WindowsHarnessStore::inspect(&source_dir).unwrap();
    artifacts.install(&source_dir,&reviewed).unwrap();
    let approved=Arc::new(artifacts.open_approved(&reviewed.id).unwrap());
    let node_digest=Sha256::digest(std::fs::read(node_root.path().join("node.exe")).unwrap()).into();
    let node=WindowsInstallRoot::acquire(&node_dir).unwrap();
    let stage=Arc::new(WindowsLpacStage::prepare(fixture.path(),&node.acquire_file(Path::new("node.exe")).unwrap(),node_digest,
        &approved.entry().unwrap(),reviewed.entry_sha256).unwrap());
    let broker=Arc::new(PrivateConsoleProof::create_dedicated().unwrap());
    let storage=Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path().unwrap())).unwrap());
    let host=KernelHost::new(KernelHostConfig::new(state.path().join("unused.sock"),"full"),storage.clone(),Arc::new(DriverDispatcher::default()));
    for (actor,metadata) in [("invalid-actor",serde_json::json!({})),("approved-actor",serde_json::json!({"windows_harness_id":reviewed.id,"windows_harness_integrity":reviewed.integrity})),("revoked-actor",serde_json::json!({"windows_harness_id":reviewed.id,"windows_harness_integrity":reviewed.integrity}))]{
        storage.create_actor(CreateActorParams{actor_id:actor.into(),parent_actor_id:None,root_correlation_id:format!("scope-{actor}"),
            harness_spec:HarnessSpec::Template{name:reviewed.harness_name.clone()},mounts:vec![],environment:None,grants:vec![],
            budget:BudgetSpec::default(),supervision:SupervisionPolicy::default(),metadata,max_consecutive_failures:1,now_ms:KernelHost::now_ms()}).unwrap();
    }
    assert!(host.admit_windows_scoped_actor("invalid-actor",None,approved.clone(),stage.clone(),broker.clone()).await.is_err());
    host.admit_windows_scoped_actor("approved-actor",None,approved.clone(),stage.clone(),broker.clone()).await.unwrap();
    storage.admit_message(AdmitMessageParams{actor_id:"approved-actor".into(),idempotency_key:"fixture-start".into(),priority:MessagePriority::Normal,
        sender:SenderIdentity{kind:SenderKind::Client,id:"fixture-owner".into()},correlation_id:None,causation_ref:None,
        payload:serde_json::json!({"question":"fixture request"}),now_ms:KernelHost::now_ms()}).unwrap();
    let stop=CancellationToken::new();host.spawn_scheduler_loop(stop.clone());
    tokio::time::timeout(Duration::from_secs(30),async{
        loop{let actor=storage.get_actor("approved-actor").unwrap().unwrap();
            if actor.status==ActorStatus::Terminated{assert_eq!(actor.latest_cp_seq,1);break;}
            assert_ne!(actor.status,ActorStatus::Failed);tokio::time::sleep(Duration::from_millis(50)).await;}
    }).await.unwrap();
    assert_eq!(storage.read_journal("approved-actor",0,false).unwrap().iter().filter(|e|e.event_type=="fixture.echo").count(),1);
    host.admit_windows_scoped_actor("revoked-actor",None,approved.clone(),stage.clone(),broker.clone()).await.unwrap();
    let actors=host.revoke_windows_scoped_harness(&reviewed.id).await;
    assert!(actors.iter().any(|actor|actor=="revoked-actor"));
    artifacts.disable(&reviewed.id).unwrap();
    assert!(host.await_windows_scoped_exit(&actors,Duration::from_secs(5)).await);
    assert!(approved.verify_enabled().is_err());
    assert!(host.admit_windows_scoped_actor("revoked-actor",None,approved,stage,broker).await.is_err());
    assert_eq!(storage.get_actor("revoked-actor").unwrap().unwrap().lease_epoch,0);
    stop.cancel();
}
