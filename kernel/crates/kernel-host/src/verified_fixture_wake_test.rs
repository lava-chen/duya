use super::*;
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

#[tokio::test]
#[ignore = "requires reviewed local Node interpreter and usable Linux bubblewrap"]
async fn isolated_fixture_clean_parks_recovers_and_denies_changed_or_missing_bytes() {
    const BODY: &[u8] = br#"
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
if (crypto.createHash('sha256').update(fs.readFileSync('/proc/self/exe')).digest('hex') !== approvedRuntime)
  process.exit(16);
for (const fd of fs.readdirSync('/proc/self/fd')) {
  if (Number(fd) <= 2) continue;
  try {
    if (fs.readlinkSync('/proc/self/fd/' + fd).includes('duya-approved-harness')) process.exit(17);
  } catch (err) {
    if (err.code !== 'ENOENT') process.exit(18);
  }
}
const net = require('node:net');
const readline = require('node:readline');
if (process.cwd() !== '/tmp' || process.env.DUYA_KERNEL_SOCKET !== '/kernel.sock'
    || fs.existsSync('/home') || Object.values(os.networkInterfaces()).flat().some(x => !x.internal))
  process.exit(10);
const sock = net.createConnection('/kernel.sock');
const lines = readline.createInterface({input:sock})[Symbol.asyncIterator]();
const deadline = setTimeout(() => process.exit(11), 2500);
let epoch = null;
async function call(op,payload) {
  sock.write(JSON.stringify({frame:'call',id:op,op,epoch,payload})+'\n');
  while (true) {
    const line = await lines.next();
    if (line.done) throw Error('closed');
    const reply = JSON.parse(line.value);
    if (reply.id !== op || reply.frame !== 'reply') continue;
    if (!reply.ok) throw Error('bad reply');
    return reply.result;
  }
}
(async()=>{
  const hello = await call('hello',{protocol_version:'1',actor_id:process.env.DUYA_ACTOR_ID,
    lease_token:process.env.DUYA_LEASE_TOKEN});
  epoch = hello.epoch;
  const starting = await call('bootstrap',{});
  if (starting.grants.length !== 0) process.exit(12);
  const cp = starting.checkpoint;
  if (cp && cp.control_state?.fixture_count !== cp.cp_seq) process.exit(15);
  const parked = await call('park',{expected_checkpoint_seq:cp?.cp_seq ?? 0,
    control_state:{fixture_count:(cp?.control_state?.fixture_count ?? 0)+1},
    reason:'verified isolated fixture'});
  if (!parked.parked) process.exit(13);
  clearTimeout(deadline);
  sock.end();
})().catch(()=>process.exit(14));
"#;
    let node = PathBuf::from(std::env::var_os("DUYA_TEST_NODE").expect("trusted Node"))
        .canonicalize()
        .unwrap();
    assert!(node.is_absolute());
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("kernel.db");
    let bundle = dir.path().join("fixture.cjs");
    let mut approved_body = format!(
        "const approvedRuntime = '{}';\n",
        sha256_hex(&fs::read(&node).unwrap())
    )
    .into_bytes();
    approved_body.extend_from_slice(BODY);
    fs::write(&bundle, &approved_body).unwrap();
    let digest: [u8; 32] = Sha256::digest(&approved_body).into();
    let make_host = || {
        KernelHost::new(
            KernelHostConfig::new(dir.path().join("kernel.sock"), "full"),
            Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db)).unwrap()),
            Arc::new(DriverDispatcher::default()),
        )
    };
    async fn serve(host: Arc<KernelHost>) -> (CancellationToken, tokio::task::JoinHandle<()>) {
        let shutdown = CancellationToken::new();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let stop = shutdown.clone();
        let task = tokio::spawn(async move {
            crate::run_uds_server_with_ready(host, stop, Some(tx))
                .await
                .unwrap();
        });
        rx.await.unwrap();
        (shutdown, task)
    }
    let id = "act_isolated_fixture";
    let host = make_host();
    use super::private_admission_broker_test::{
        InProcessApproval, ReceiptGate, ZeroAuthority, from_fixture_process,
    };
    let gate = ReceiptGate {
        ledger: dir.path().join("receipts.db"),
        approval: InProcessApproval {
            receipt_id: "fixture-receipt".into(),
            actor_id: id.into(),
            plugin_id: "isolated-fixture".into(),
            plugin_version: "1.0.0".into(),
            artifact_digest: digest,
            reviewed_entry: bundle.clone(),
            entry_digest: digest,
            root_owned_node: node.clone(),
            authority: ZeroAuthority,
        },
    };
    gate.issue(KernelHost::now_ms(), 60_000).unwrap();
    let name = from_fixture_process(&host, &node, gate.clone())
        .await
        .unwrap();
    let (shutdown, server) = serve(host.clone()).await;
    let create = |actor: &str| {
        host.storage
            .create_actor(CreateActorParams {
                actor_id: actor.into(),
                root_correlation_id: "corr_isolated_fixture".into(),
                parent_actor_id: None,
                harness_spec: HarnessSpec::Template { name: name.clone() },
                mounts: vec![],
                environment: None,
                grants: vec![],
                budget: Default::default(),
                supervision: Default::default(),
                metadata: json!({}),
                max_consecutive_failures: 1,
                now_ms: KernelHost::now_ms(),
            })
            .unwrap()
    };
    let wrong_actor = create("act_not_approved_for_fixture");
    host.try_wake_actor(&wrong_actor.actor_id).await;
    assert_eq!(
        host.storage
            .get_actor(&wrong_actor.actor_id)
            .unwrap()
            .unwrap()
            .lease_epoch,
        wrong_actor.lease_epoch
    );
    async fn wait_clean_park(host: &KernelHost, id: &str, cp_seq: u64) {
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            loop {
                let actor = host.storage.get_actor(id).unwrap().unwrap();
                assert_ne!(
                    actor.status,
                    ActorStatus::Failed,
                    "{:?}",
                    host.storage.read_journal(id, 0, false).unwrap()
                );
                if actor.status == ActorStatus::Parked && actor.latest_cp_seq == cp_seq {
                    assert_eq!(actor.consecutive_failures, 0);
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
    }
    host.try_wake_actor(id).await;
    wait_clean_park(&host, id, 1).await;
    shutdown.cancel();
    server.await.unwrap();
    drop(host);

    let host = make_host();
    let before_readmit = host.storage.get_actor(id).unwrap().unwrap();
    host.try_wake_actor(id).await;
    assert_eq!(
        host.storage.get_actor(id).unwrap().unwrap().lease_epoch,
        before_readmit.lease_epoch
    );
    assert_eq!(
        from_fixture_process(&host, &node, gate.clone())
            .await
            .unwrap(),
        name
    );
    let replacement = std::path::Path::new("/usr/bin/true");
    assert!(
        host.admit_verified_local_bundle(id, &bundle, digest, replacement)
            .await
            .is_err()
    );
    let (shutdown, server) = serve(host.clone()).await;
    host.try_wake_actor(id).await;
    wait_clean_park(&host, id, 2).await;
    let before = host.storage.get_actor(id).unwrap().unwrap();
    for changed in [true, false] {
        if changed {
            fs::write(&bundle, b"different bytes").unwrap();
        } else {
            fs::remove_file(&bundle).unwrap();
        }
        host.try_wake_actor(id).await;
        let blocked = host.storage.get_actor(id).unwrap().unwrap();
        assert_eq!(
            (blocked.lease_epoch, blocked.last_journal_seq),
            (before.lease_epoch, before.last_journal_seq)
        );
        assert!(!host.actor_processes.contains_key(id));
    }
    fs::write(&bundle, &approved_body).unwrap();
    gate.revoke().unwrap();
    host.try_wake_actor(id).await;
    assert_eq!(
        host.storage.get_actor(id).unwrap().unwrap().lease_epoch,
        before.lease_epoch
    );
    assert!(
        from_fixture_process(&host, &node, gate.clone())
            .await
            .is_err()
    );
    shutdown.cancel();
    server.await.unwrap();
    drop(host);
    let host = make_host();
    assert!(
        from_fixture_process(&host, &node, gate.clone())
            .await
            .is_err()
    );
    host.try_wake_actor(id).await;
    assert_eq!(
        host.storage.get_actor(id).unwrap().unwrap().lease_epoch,
        before.lease_epoch
    );
    assert!(gate.issue(KernelHost::now_ms(), 60_000).is_err());
}
