//! Native owner stdio preflight: actual compiled daemon, trusted isolated
//! state, private pipe and host dispatcher. This is not product Serve.
//! It relays bounded correlated calls/receipts and watch frames; host health
//! remains the only activated operation.

use duya_protocol::{MAX_FRAME_BYTES, WireFrame};
use kernel_drivers::{DriverDispatcher, SandboxMode};
use kernel_environment::trusted_config::WindowsStateRoot;
use kernel_host::{KernelHost, KernelHostConfig};
use kernel_local_ipc::{
    windows::connect_to_child_until,
    windows_bootstrap::{AuthenticatedBridgeServer, TrustedBridge},
};
use kernel_storage_sqlite::{SqliteStorage, SqliteStorageConfig};
use std::{
    io,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::{Instant, timeout_at, sleep_until},
};
use tokio_util::sync::CancellationToken;
use crate::owner_relay::OwnerRelay;

const DEADLINE: Duration = Duration::from_secs(20);

/// The owner-facing native client entry. The pipe name and child handle stay
/// inside this helper; stdio callers receive a correlated reply only. No
/// actor/model credentials or executable/profile paths can be supplied.
pub async fn run_parent(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    run_parent_with_child(state, "windows-owner-stdio-preflight-child").await
}
#[cfg(feature = "windows-runtime-fixture")]
pub async fn run_actor_fixture_parent(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    run_parent_with_child(state, "windows-owner-actor-fixture-child").await
}
pub(crate) async fn run_parent_with_child(state:&Path, child_command:&str) -> Result<(), Box<dyn std::error::Error>> {
    if child_command.starts_with("windows-scoped-owner"){
        // Acquire creator lifetime before any blocking stdin read or native
        // child spawn. Chromium helper processes cannot keep this owner
        // generation alive merely by retaining inherited pipes.
        kernel_local_ipc::windows_bootstrap::exit_with_immediate_parent()?;
    }
    let mut input = BufReader::new(tokio::io::stdin());
    let call = read_call(&mut input).await?.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "owner preflight requires a call",
        )
    })?;

    // Current executable only; full installed publisher and retained package
    // path trust are separate activation gates. This command cannot use a
    // provider or actor, and no existing state is opened.
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg(child_command)
        .arg("--data-dir")
        .arg(state)
        .stdout(Stdio::null());
    let mut bridge = TrustedBridge::spawn(command)?;
    let finished = bridge.child_exit_watch()?;
    tokio::pin!(finished);
    let (suffix, child) = bridge.connection_parts();
    let mut pipe =
        BufReader::new(connect_to_child_until(suffix, child, Instant::now() + DEADLINE).await?);
    let mut out = tokio::io::stdout();

    // The relay owns correlation and finite admission, not authorization.
    // KernelHost remains health-only on this diagnostic endpoint. No
    // reconnect or retry when a request might already have been received.
    let mut relay = OwnerRelay::default();
    let first = encode(&call)?;
    relay.admit(&call, first.len())?;
    write_bounded(pipe.get_mut(), &first).await?;
    let mut input_bytes = Vec::new();
    let mut reply_bytes = Vec::new();
    let mut eof = false;
    loop {
        if eof && relay.is_idle() {
            break;
        }
        let deadline = relay.next_deadline().unwrap_or_else(|| Instant::now() + DEADLINE);
        tokio::select! {
            biased;
            done = &mut finished => {
                done?;
                return Err(io::Error::other("owner daemon exited without known receipts").into());
            }
            _ = sleep_until(deadline), if !relay.is_idle() => {
                return Err(io::Error::other("owner call receipt unknown: deadline").into());
            }
            raw = read_bounded_line_into(&mut pipe, &mut reply_bytes) => {
                let bytes = raw?.ok_or_else(|| io::Error::other("owner daemon closed without receipt"))?;
                let frame: WireFrame = serde_json::from_slice(&bytes)?;
                for admitted in relay.receive(frame, bytes.len())? {
                    write_bounded(&mut out, &encode(&admitted)?).await?;
                }
            }
            raw = read_bounded_line_into(&mut input, &mut input_bytes), if !eof => {
                match raw? {
                    Some(bytes) => {
                        let call: WireFrame = serde_json::from_slice(&bytes)?;
                        relay.admit(&call, bytes.len())?;
                        write_bounded(pipe.get_mut(), &bytes).await?;
                    }
                    None => {
                        // Scoped owner disconnected during a pending call:
                        // no caller remains to receive the result. Kill the
                        // exact retained child through TrustedBridge Drop;
                        // do not wait for preparation to arm a late launch.
                        if child_command.starts_with("windows-scoped-owner")&&!relay.is_idle(){return Err(io::Error::other("scoped owner lost pending receipt; exact child stopped").into());}
                        eof=true;
                    },
                }
            }
        }
    }
    drop(pipe);
    timeout_at(Instant::now() + DEADLINE, &mut finished).await??;
    if !child.wait()?.success() {
        return Err(io::Error::other("preflight daemon child failed").into());
    }
    Ok(())
}

fn encode(frame: &WireFrame) -> io::Result<Vec<u8>> {
    let mut raw = serde_json::to_vec(frame).map_err(io::Error::other)?;
    raw.push(b'\n');
    if raw.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "owner frame exceeds limit"));
    }
    Ok(raw)
}

async fn write_bounded(writer:&mut (impl tokio::io::AsyncWrite + Unpin), raw:&[u8])->io::Result<()> {
    timeout_at(Instant::now()+DEADLINE, async {
        writer.write_all(raw).await?;
        writer.flush().await
    }).await.map_err(io::Error::other)?
}

/// Cancellation-safe incremental framing for select!: partial bytes remain
/// in the caller's bounded buffer if another stream wins the select.
async fn read_bounded_line_into<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    raw: &mut Vec<u8>,
) -> io::Result<Option<Vec<u8>>> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if raw.is_empty() { Ok(None) } else {
                Err(io::Error::new(io::ErrorKind::UnexpectedEof,"truncated owner frame"))
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let n = end.map_or(available.len(), |index| index+1);
        if raw.len().saturating_add(n) > MAX_FRAME_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData,"owner frame exceeds limit"));
        }
        raw.extend_from_slice(&available[..n]);
        reader.consume(n);
        if end.is_some() {
            return Ok(Some(std::mem::take(raw)));
        }
    }
}

async fn read_call<R: AsyncBufRead + Unpin>(reader: &mut R) -> io::Result<Option<WireFrame>> {
    let Some(raw) = read_bounded_line_into(reader, &mut Vec::new()).await? else {
        return Ok(None);
    };
    let call: WireFrame = serde_json::from_slice(&raw).map_err(io::Error::other)?;
    if !matches!(&call, WireFrame::Call { .. }) {
        return Err(io::Error::new(io::ErrorKind::InvalidData,"owner preflight requires a call frame"));
    }
    Ok(Some(call))
}

/// Unauthenticated standalone invocation cannot create any state. A real
/// launcher's inherited process handle and verified connected pipe are needed.
pub async fn run_child(state: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let proof = AuthenticatedBridgeServer::from_inherited_stdin()?
        .accept_owned(Instant::now() + DEADLINE)
        .await?;
    let root = WindowsStateRoot::create_new(state)?;
    let lease = root.acquire_instance_lease()?;
    let db = lease.checked_sqlite_path()?;
    let storage = Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&db))?);
    let host = KernelHost::new(
        KernelHostConfig::new(root.path().join("unused.sock"), "full"),
        storage,
        Arc::new(DriverDispatcher::with_sandbox_mode(SandboxMode::Enforce)),
    );
    kernel_host::server::run_verified_windows_owner_stream(host, proof, CancellationToken::new())
        .await;
    drop(lease);
    drop(root);
    Ok(())
}

/// Test-only trusted embedding uses a fixed Echo actor, no mounts or grants.
#[cfg(feature = "windows-runtime-fixture")]
pub async fn run_actor_fixture_child(state:&Path) -> Result<(),Box<dyn std::error::Error>> {
    use duya_protocol::{BudgetSpec,HarnessSpec,SupervisionPolicy};
    use kernel_core::{CreateActorParams,KernelStorage};
    let proof=AuthenticatedBridgeServer::from_inherited_stdin()?.accept_owned(Instant::now()+DEADLINE).await?;
    let root=WindowsStateRoot::create_new(state)?;
    let lease=root.acquire_instance_lease()?;
    let storage=Arc::new(SqliteStorage::open(SqliteStorageConfig::new(&lease.checked_sqlite_path()?))?);
    let actor="windows-owner-fixture-echo";
    storage.create_actor(CreateActorParams {
        actor_id:actor.into(),parent_actor_id:None,root_correlation_id:"fixture-owner-echo".into(),
        harness_spec:HarnessSpec::Template{name:"windows-owned-fixture".into()},mounts:vec![],
        environment:None,grants:vec![],budget:BudgetSpec::default(),supervision:SupervisionPolicy::default(),
        metadata:serde_json::json!({}),max_consecutive_failures:3,now_ms:KernelHost::now_ms(),
    })?;
    let host=KernelHost::new(KernelHostConfig::new(root.path().join("unused.sock"),"full"),
        storage.clone(),Arc::new(DriverDispatcher::with_sandbox_mode(SandboxMode::Enforce)));
    // The feature is compiled only in CI and gets its trusted fixture runtime
    // from the test harness, not the public wire. Product has no such command.
    use kernel_environment::trusted_config::{PrivateConsoleProof,WindowsInstallRoot,WindowsLpacStage};
    use sha2::{Digest,Sha256};
    let bundle=std::env::var_os("DUYA_TEST_OWNER_LPAC_BUNDLE").ok_or_else(||io::Error::other("missing approved owner LPAC fixture"))?;
    let digest_text=std::env::var("DUYA_TEST_OWNER_LPAC_DIGEST")?;
    if digest_text.len()!=64||!digest_text.is_ascii(){return Err(io::Error::other("invalid fixture digest").into());}
    let mut bundle_digest=[0_u8;32];
    for (i,byte) in bundle_digest.iter_mut().enumerate(){*byte=u8::from_str_radix(&digest_text[i*2..i*2+2],16)?;}
    let fixture_parent=std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")
        .ok_or_else(||io::Error::other("missing fixture LOCALAPPDATA"))?)
        .join(format!("duya-owner-lpac-fixture-{}",ulid::Ulid::new()));
    let fixture_root=WindowsStateRoot::create_new(&fixture_parent)?;
    drop(fixture_root);
    std::fs::copy(bundle,fixture_parent.join("approved.mjs"))?;
    let signed_pin=std::env::var("DUYA_TEST_OWNER_SIGNED_PIN").ok();
    // The installed diagnostic must stage Node from the publisher-verified
    // exact packaged artifact, not from the developer PATH. Uninstalled CI
    // source regression still uses a separate explicit CI Node fixture.
    if signed_pin.is_none(){
        let node=std::env::var_os("DUYA_TEST_NODE_BIN").ok_or_else(||io::Error::other("missing fixture Node"))?;
        std::fs::copy(node,fixture_parent.join("node.exe"))?;
    }
    let fixture_source=WindowsInstallRoot::acquire(&fixture_parent)?;
    let bundle=fixture_source.acquire_file(Path::new("approved.mjs"))?;
    let stage=Arc::new(if let Some(text)=signed_pin {
        if text.len()!=64||!text.is_ascii(){return Err(io::Error::other("invalid fixture publisher pin").into());}
        let mut pin=[0_u8;32];
        for(i,byte) in pin.iter_mut().enumerate(){*byte=u8::from_str_radix(&text[i*2..i*2+2],16)?;}
        let installed=crate::windows_installed_package::InstalledProviderRoot::acquire_current()?;
        let verified=installed.verify_signed(option_env!("DUYA_BUILD_SOURCE_COMMIT"),&[pin])?;
        verified.prepare_lpac_stage(&fixture_parent,&bundle,bundle_digest)?
    } else {
        let node_digest=Sha256::digest(std::fs::read(fixture_parent.join("node.exe"))?).into();
        WindowsLpacStage::prepare(&fixture_parent,&fixture_source.acquire_file(Path::new("node.exe"))?,node_digest,&bundle,bundle_digest)?
    });
    drop(bundle);
    // This process is the authenticated native broker, not Desktop Main
    // or the user terminal. It exclusively owns a fresh invisible console.
    let broker=Arc::new(PrivateConsoleProof::create_dedicated()?);
    host.admit_windows_lpac_diagnostic_actor(actor,None,stage,broker).await?;
    let shutdown=CancellationToken::new();
    host.spawn_scheduler_loop(shutdown.clone());
    kernel_host::server::run_verified_windows_fixture_owner_stream(host,proof,shutdown.clone()).await;
    shutdown.cancel();
    drop(fixture_source);
    let _=std::fs::remove_dir_all(&fixture_parent);
    drop(storage);
    drop(lease);
    drop(root);
    Ok(())
}
