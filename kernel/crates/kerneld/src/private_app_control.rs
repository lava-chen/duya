//! Explicit Linux Desktop-only inherited channel. Never available via WebSocket/UDS.
use kernel_host::KernelHost;
use kernel_storage_sqlite::SqliteStorage;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashSet;
use std::io::{self, ErrorKind};
use std::os::fd::FromRawFd;
use std::path::{Component, Path};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

const MAX_FRAME: u64 = 8192;

pub fn inherited() -> io::Result<UnixStream> {
    const FD: i32 = 3;
    // SAFETY: opt-in embedding gives exclusive FD 3; validate and set
    // close-on-exec before starting child-capable services.
    if unsafe { libc::fcntl(FD, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let socket = unsafe { std::os::unix::net::UnixStream::from_raw_fd(FD) };
    socket.set_nonblocking(true)?;
    let socket = UnixStream::from_std(socket)?;
    let peer = socket.peer_cred()?;
    if peer.uid() != unsafe { libc::geteuid() } || peer.pid() != Some(unsafe { libc::getppid() }) {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "private App channel is not owned by daemon parent",
        ));
    }
    Ok(socket)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Operation {
    #[serde(rename_all = "camelCase")]
    Admit {
        v: u8,
        id: String,
        epoch: String,
        plugin_id: String,
        version: String,
        generation: String,
        artifact_integrity: String,
        html_sha256: String,
        entry_sha256: String,
        entry: String,
    },
    #[serde(rename_all = "camelCase")]
    Authorize {
        v: u8,
        id: String,
        epoch: String,
        actor_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Send {
        v: u8,
        id: String,
        epoch: String,
        actor_id: String,
        command: String,
        data: serde_json::Value,
    },
    #[serde(rename_all = "camelCase")]
    Poll {
        v: u8,
        id: String,
        epoch: String,
        actor_id: String,
        after: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Revoke {
        v: u8,
        id: String,
        epoch: String,
        actor_id: String,
    },
}

fn hex_sha(value: &str) -> io::Result<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(io::Error::new(ErrorKind::InvalidData, "invalid digest"));
    }
    let mut digest = [0; 32];
    for (i, b) in digest.iter_mut().enumerate() {
        *b = u8::from_str_radix(&value[i * 2..i * 2 + 2], 16).map_err(io::Error::other)?;
    }
    Ok(digest)
}

fn eligible_entry(root: &Path, plugin: &str, entry: &str) -> io::Result<std::path::PathBuf> {
    use std::os::unix::fs::MetadataExt;
    if plugin.is_empty()
        || plugin.len() > 128
        || entry.len() > 256
        || entry.is_empty()
        || Path::new(entry)
            .extension()
            .and_then(std::ffi::OsStr::to_str)
            != Some("mjs")
        || !Path::new(entry)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        || !entry
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "invalid managed App entry",
        ));
    }
    let managed = root.join("plugins").join(format!(
        "local-harness-{}",
        kernel_core::sha256_hex(plugin.as_bytes())
    ));
    let base = managed.canonicalize()?;
    if base != managed {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "managed App root is a link",
        ));
    }
    let path = base.join(entry);
    if path.canonicalize()? != path || !path.starts_with(&base) {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "managed App entry is a link",
        ));
    }
    for parent in path.ancestors().skip(1).take_while(|p| p.starts_with(root)) {
        let meta = parent.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "managed App directory is not private",
            ));
        }
    }
    Ok(path)
}

pub async fn serve(
    socket: UnixStream,
    root: std::path::PathBuf,
    host: Arc<KernelHost>,
    storage: Arc<SqliteStorage>,
) {
    let (read, mut write) = socket.into_split();
    let mut input = BufReader::new(read);
    let epoch = ulid::Ulid::new().to_string();
    let mut owned = HashSet::new();
    let mut seen = HashSet::new();
    'broker: {
        if write
            .write_all(format!("{}\n", json!({"v":1,"epoch":epoch})).as_bytes())
            .await
            .is_err()
        {
            break 'broker;
        }
        loop {
            let mut frame = Vec::new();
            let Ok(n) = (&mut input)
                .take(MAX_FRAME + 1)
                .read_until(b'\n', &mut frame)
                .await
            else {
                break;
            };
            if n == 0 || n as u64 > MAX_FRAME || frame.last() != Some(&b'\n') {
                break;
            }
            let Ok(op) = serde_json::from_slice::<Operation>(&frame) else {
                break;
            };
            let (v, id, request_epoch) = match &op {
                Operation::Admit { v, id, epoch, .. }
                | Operation::Authorize { v, id, epoch, .. }
                | Operation::Send { v, id, epoch, .. }
                | Operation::Poll { v, id, epoch, .. }
                | Operation::Revoke { v, id, epoch, .. } => (*v, id, epoch),
            };
            if v != 1
                || *request_epoch != epoch
                || id.is_empty()
                || id.len() > 80
                || seen.len() >= 4096
                || !seen.insert(id.clone())
            {
                break;
            }
            let id = id.clone();
            let mut page = None;
            let result: Option<String> = match op {
                Operation::Admit {
                    plugin_id,
                    version,
                    generation,
                    artifact_integrity,
                    html_sha256,
                    entry_sha256,
                    entry,
                    ..
                } => {
                    if owned.len() >= 8
                        || version.is_empty()
                        || version.len() > 64
                        || generation.is_empty()
                        || generation.len() > 128
                    {
                        None
                    } else if let (Ok(digest), Ok(_), Ok(_), Ok(path)) = (
                        hex_sha(&entry_sha256),
                        hex_sha(&html_sha256),
                        artifact_integrity
                            .strip_prefix("sha256-")
                            .ok_or_else(|| io::Error::other("integrity"))
                            .and_then(hex_sha),
                        eligible_entry(&root, &plugin_id, &entry),
                    ) {
                        let actor = format!("act_{}", ulid::Ulid::new());
                        let binding=json!({"pluginId":plugin_id,"version":version,"artifactIntegrity":artifact_integrity,
                            "htmlSha256":html_sha256,"entrySha256":entry_sha256,"entry":entry,"authority":"none"}).to_string();
                        match host
                            .admit_verified_local_bundle(
                                &actor,
                                &path,
                                digest,
                                Path::new("/usr/bin/node"),
                            )
                            .await
                        {
                            Ok(template)
                                if storage
                                    .issue_private_app(
                                        actor.clone(),
                                        template.clone(),
                                        generation,
                                        binding,
                                        KernelHost::now_ms(),
                                    )
                                    .is_ok() =>
                            {
                                owned.insert(actor.clone());
                                host.try_wake_actor(&actor).await;
                                Some(actor)
                            }
                            _ => None,
                        }
                    } else {
                        None
                    }
                }
                Operation::Authorize { actor_id, .. } => (owned.contains(&actor_id)
                    && storage
                        .authorize_private_app(&actor_id, KernelHost::now_ms())
                        .is_ok())
                .then_some(actor_id),
                Operation::Send {
                    actor_id,
                    command,
                    data,
                    ..
                } if owned.contains(&actor_id)
                    && !command.is_empty()
                    && command.len() <= 80
                    && command
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) =>
                {
                    if let Ok(out) = storage.send_private_app(
                        actor_id.clone(),
                        format!("private-app:{id}"),
                        json!({"protocol":"duya.app/v1","command":command,"data":data}),
                        KernelHost::now_ms(),
                    ) {
                        host.notify_private_app_message(&actor_id, out.should_wake)
                            .await;
                        Some(actor_id)
                    } else {
                        None
                    }
                }
                Operation::Poll {
                    actor_id, after, ..
                } if owned.contains(&actor_id) => {
                    page = storage
                        .poll_private_app(
                            actor_id.clone(),
                            after.unwrap_or(0),
                            KernelHost::now_ms(),
                        )
                        .ok();
                    page.as_ref().map(|_| actor_id)
                }
                Operation::Send { .. } | Operation::Poll { .. } => None,
                Operation::Revoke { actor_id, .. } if owned.contains(&actor_id) => {
                    if let Ok(target) =
                        storage.revoke_private_app(actor_id.clone(), KernelHost::now_ms())
                    {
                        owned.remove(&actor_id);
                        if let Some(e) = target {
                            host.request_private_app_stop(&actor_id, e);
                        }
                        Some(actor_id)
                    } else {
                        None
                    }
                }
                Operation::Revoke { .. } => None,
            };
            let reply = match (result, page) {
                (Some(actor), Some((next, events))) => {
                    json!({"v":1,"id":id,"ok":true,"actorId":actor,"next":next,"events":events})
                }
                (Some(actor), None) => json!({"v":1,"id":id,"ok":true,"actorId":actor}),
                _ => json!({"v":1,"id":id,"ok":false}),
            };
            if write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
    }
    for actor in owned {
        if let Ok(Some(epoch)) = storage.revoke_private_app(actor.clone(), KernelHost::now_ms()) {
            host.request_private_app_stop(&actor, epoch);
        }
    }
}
