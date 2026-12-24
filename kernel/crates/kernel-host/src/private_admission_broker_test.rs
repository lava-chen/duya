//! Proof only: packaged kerneld does not adopt or expose this descriptor.
use crate::KernelHost;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::io::{self, ErrorKind};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_FRAME: u64 = 512;
const APPROVE: &str = r#"{"version":1,"epoch":"fixture-epoch","approval_id":"fixture-receipt"}"#;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    version: u8,
    epoch: String,
    approval_id: String,
}

const MAX_LIFETIME_MS: i64 = 15 * 60 * 1000;

#[derive(Clone, Serialize)]
pub(super) struct InProcessApproval {
    pub(super) receipt_id: String,
    pub(super) actor_id: String,
    pub(super) plugin_id: String,
    pub(super) plugin_version: String,
    pub(super) artifact_digest: [u8; 32],
    pub(super) reviewed_entry: PathBuf,
    pub(super) entry_digest: [u8; 32],
    pub(super) root_owned_node: PathBuf,
    // This broker intentionally represents only the no-authority launch type.
    pub(super) authority: ZeroAuthority,
}

#[derive(Clone, Serialize)]
pub(super) struct ZeroAuthority;

#[derive(Clone)]
pub(super) struct ReceiptGate {
    pub(super) ledger: PathBuf,
    pub(super) approval: InProcessApproval,
}

impl ReceiptGate {
    fn open_existing(&self) -> io::Result<Connection> {
        Connection::open_with_flags(&self.ledger, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(io::Error::other)
    }

    pub(super) fn issue(&self, now: i64, lifetime_ms: i64) -> io::Result<()> {
        if !(1..=MAX_LIFETIME_MS).contains(&lifetime_ms)
            || self.approval.actor_id.is_empty()
            || self.approval.plugin_version.is_empty()
            || self.approval.plugin_id.is_empty()
            || self.approval.receipt_id.is_empty()
        {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "invalid receipt issuance",
            ));
        }
        let expires = now
            .checked_add(lifetime_ms)
            .ok_or_else(|| io::Error::other("expiry overflow"))?;
        let connection = Connection::open(&self.ledger).map_err(io::Error::other)?;
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS receipts (
                id TEXT PRIMARY KEY, binding BLOB NOT NULL, issued INTEGER NOT NULL,
                expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
            )",
            )
            .map_err(io::Error::other)?;
        // Plain INSERT means an existing receipt, even revoked, cannot be reissued.
        connection
            .execute(
                "INSERT INTO receipts(id,binding,issued,expires) VALUES(?1,?2,?3,?4)",
                params![self.approval.receipt_id, self.binding()?, now, expires],
            )
            .map_err(io::Error::other)?;
        Ok(())
    }

    pub(super) fn binding(&self) -> io::Result<Vec<u8>> {
        serde_json::to_vec(&self.approval).map_err(io::Error::other)
    }

    pub(super) fn authorize_at(&self, now: i64) -> io::Result<()> {
        let conn = self.open_existing()?;
        let row = conn
            .query_row(
                "SELECT binding, issued, expires, revoked FROM receipts WHERE id = ?1",
                params![self.approval.receipt_id],
                |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, bool>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(io::Error::other)?;
        if matches!(row, Some((binding, issued, expires, false))
            if issued <= now && now < expires && binding == self.binding()?)
        {
            Ok(())
        } else {
            Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "receipt unavailable or invalid",
            ))
        }
    }

    pub(super) fn revoke(&self) -> io::Result<()> {
        let count = self
            .open_existing()?
            .execute(
                "UPDATE receipts SET revoked = 1 WHERE id = ?1 AND binding = ?2",
                params![self.approval.receipt_id, self.binding()?],
            )
            .map_err(io::Error::other)?;
        if count != 1 {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "receipt unavailable or invalid",
            ));
        }
        Ok(())
    }
}

// The trusted embedding creates a single pair, retains exactly one approved
// receipt, and hands the already-connected endpoint to the broker by ownership.
// There is no listen/reconnect method, no CLI argument/env slot, and no public
// operation accepting a path, program, Actor ID, or credential.
struct OneShotBroker {
    endpoint: OwnedFd,
    expected_epoch: &'static str,
    expected_id: &'static str,
}

impl OneShotBroker {
    async fn approve(self) -> io::Result<()> {
        let endpoint = StdUnixStream::from(self.endpoint);
        endpoint.set_nonblocking(true)?;
        let mut endpoint = tokio::net::UnixStream::from_std(endpoint)?;
        let mut bytes = Vec::new();
        tokio::time::timeout(
            Duration::from_secs(2),
            (&mut endpoint).take(MAX_FRAME + 1).read_to_end(&mut bytes),
        )
        .await
        .map_err(|_| io::Error::new(ErrorKind::TimedOut, "broker frame incomplete"))??;
        fn invalid() -> io::Error {
            io::Error::new(ErrorKind::InvalidData, "broker approval rejected")
        }
        if bytes.len() < 4 {
            return Err(invalid());
        }
        let length = u32::from_be_bytes(bytes[..4].try_into().map_err(|_| invalid())?) as usize;
        if length == 0 || bytes.len() as u64 > MAX_FRAME || length != bytes.len() - 4 {
            return Err(invalid()); // Includes a repeated frame, any trailing byte, and truncation.
        }
        let frame: Approval = serde_json::from_slice(&bytes[4..]).map_err(|_| invalid())?;
        if frame.version != 1
            || frame.epoch != self.expected_epoch
            || frame.approval_id != self.expected_id
        {
            return Err(invalid());
        }
        Ok(())
    }

    async fn apply(self, host: &KernelHost, gate: ReceiptGate) -> io::Result<String> {
        if self.expected_id != gate.approval.receipt_id {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "receipt ID mismatch",
            ));
        }
        self.approve().await?;
        gate.authorize_at(KernelHost::now_ms())?;
        let receipt = gate.approval.clone();
        // Register the check before admitting a bundle, so concurrent wakes
        // cannot see an admitted bundle missing its receipt gate.
        match host.test_receipt_gates.entry(receipt.actor_id.clone()) {
            dashmap::mapref::entry::Entry::Vacant(entry) => {
                entry.insert(gate);
            }
            dashmap::mapref::entry::Entry::Occupied(entry) => {
                if entry.get().ledger != gate.ledger || entry.get().binding()? != gate.binding()? {
                    return Err(io::Error::new(
                        ErrorKind::PermissionDenied,
                        "receipt retarget rejected",
                    ));
                }
            }
        }
        host.admit_verified_local_bundle(
            &receipt.actor_id,
            &receipt.reviewed_entry,
            receipt.entry_digest,
            &receipt.root_owned_node,
        )
        .await
    }
}

fn channel() -> (StdUnixStream, OneShotBroker) {
    let (writer, reader) = StdUnixStream::pair().unwrap();
    (
        writer,
        OneShotBroker {
            endpoint: reader.into(),
            expected_epoch: "fixture-epoch",
            expected_id: "fixture-receipt",
        },
    )
}

fn frame(body: &str) -> Vec<u8> {
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(body.as_bytes());
    out
}

// Real separate process transport proof; the subprocess is a fixed writer
// fixture, not a product launcher. It receives no real user data or secrets.
pub(super) async fn from_fixture_process(
    host: &KernelHost,
    node: &Path,
    gate: ReceiptGate,
) -> io::Result<String> {
    let (writer, reader) = channel();
    let mut command = tokio::process::Command::new(node);
    command
        .arg("-e")
        .arg("const fs = require('node:fs'); const payload = Buffer.from(process.argv[2]); const header = Buffer.alloc(4); header.writeUInt32BE(payload.length); const fd = Number(process.argv[1]); fs.writeFileSync(fd, Buffer.concat([header, payload])); fs.closeSync(fd);")
        .arg(writer.as_raw_fd().to_string())
        .arg(APPROVE)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // SAFETY: only the fixed trusted child receives the fixture's dedicated
    // endpoint; fcntl is async-signal-safe and captures ownership until spawn.
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(writer.as_raw_fd(), libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    drop(command);
    if !tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .map_err(io::Error::other)??
        .success()
    {
        return Err(io::Error::other("approval fixture failed"));
    }
    reader.apply(host, gate).await
}

#[tokio::test]
async fn rejects_incomplete_duplicate_wrong_scope_and_unstructured_approval() {
    let mut twice = frame(APPROVE);
    twice.extend(frame(APPROVE));
    let too_long = frame(&"x".repeat(MAX_FRAME as usize));
    let corrupt = frame("not json");
    let truncated = frame(APPROVE)[..10].to_vec();
    let wrong_epoch = frame(&APPROVE.replace("fixture-epoch", "wrong"));
    let wrong_id = frame(&APPROVE.replace("fixture-receipt", "wrong"));
    let wrong_version = frame(&APPROVE.replace("\"version\":1", "\"version\":2"));
    let extra_path = frame(&APPROVE.replace('}', ",\"entry\":\"/not/a/capability\"}"));
    for input in [
        twice,
        too_long,
        corrupt,
        truncated,
        wrong_epoch,
        wrong_id,
        wrong_version,
        extra_path,
    ] {
        let (writer, reader) = channel();
        writer.set_nonblocking(true).unwrap();
        let mut writer = tokio::net::UnixStream::from_std(writer).unwrap();
        writer.write_all(&input).await.unwrap();
        writer.shutdown().await.unwrap();
        assert_eq!(
            reader.approve().await.unwrap_err().kind(),
            ErrorKind::InvalidData
        );
    }
}

#[test]
fn receipt_exact_binding_expiry_rollback_and_tombstone() {
    let dir = tempfile::tempdir().unwrap();
    let gate = ReceiptGate {
        ledger: dir.path().join("receipts.db"),
        approval: InProcessApproval {
            receipt_id: "receipt".into(),
            actor_id: "act_fixture".into(),
            plugin_id: "fixture".into(),
            plugin_version: "1.0.0".into(),
            artifact_digest: [1; 32],
            reviewed_entry: dir.path().join("entry.mjs"),
            entry_digest: [2; 32],
            root_owned_node: PathBuf::from("/usr/bin/node"),
            authority: ZeroAuthority,
        },
    };
    assert!(gate.issue(1000, MAX_LIFETIME_MS + 1).is_err());
    assert!(gate.authorize_at(1000).is_err()); // No implicit issuance by reading.
    gate.issue(1000, 30).unwrap();
    assert!(gate.authorize_at(999).is_err());
    assert!(gate.authorize_at(1000).is_ok());
    assert!(gate.authorize_at(1029).is_ok());
    assert!(gate.authorize_at(1030).is_err());
    let mut altered = gate.clone();
    altered.approval.actor_id.push_str("-replacement");
    assert!(altered.authorize_at(1010).is_err());
    let mut altered = gate.clone();
    altered.approval.plugin_version = "2.0.0".into();
    assert!(altered.authorize_at(1010).is_err());
    let mut altered = gate.clone();
    altered.approval.artifact_digest[0] ^= 1;
    assert!(altered.authorize_at(1010).is_err());
    let mut altered = gate.clone();
    altered.approval.entry_digest[0] ^= 1;
    assert!(altered.authorize_at(1010).is_err());
    assert!(altered.revoke().is_err());
    gate.revoke().unwrap();
    assert!(gate.clone().authorize_at(1010).is_err());
    assert!(gate.issue(1010, 30).is_err());
}
