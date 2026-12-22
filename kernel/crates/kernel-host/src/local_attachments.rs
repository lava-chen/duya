//! Immutable, actor-scoped attachment snapshots for the authenticated local product.
#[cfg(unix)]
use base64::{Engine as _, engine::general_purpose::STANDARD};
use duya_protocol::KernelError;
#[cfg(not(unix))]
use {serde_json::Value, std::path::Path};
#[cfg(unix)]
use serde_json::{Value, json};
#[cfg(unix)]
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::{fs, os::unix::fs::DirBuilderExt, path::Path};

#[cfg(unix)]
const BINARY_LIMIT: usize = 1_048_576;
#[cfg(unix)]
const TEXT_LIMIT: usize = 65_536;
#[cfg(unix)]
const ACTOR_QUOTA: u64 = 64 * 1_048_576;
#[cfg(unix)]
const MAX_ENCODED: usize = BINARY_LIMIT.div_ceil(3) * 4;

pub(crate) fn is_actor_id(actor: &str) -> bool {
    actor
        .strip_prefix("act_")
        .is_some_and(|suffix| suffix.parse::<ulid::Ulid>().is_ok())
}

#[cfg(unix)]
fn actor_dir(root: &Path, actor: &str) -> Result<std::path::PathBuf, KernelError> {
    if !is_actor_id(actor) {
        return Err(super::invalid("Invalid attachment session"));
    }
    Ok(root.join("attachments-v1").join(actor))
}

#[cfg(unix)]
fn prepare_dir(directory: &Path) -> Result<(), KernelError> {
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700).recursive(true);
    builder
        .create(directory)
        .map_err(|_| super::invalid("Could not prepare attachment storage"))?;
    for dir in [
        directory,
        directory.parent().expect("attachment directory parent"),
    ] {
        let metadata =
            fs::symlink_metadata(dir).map_err(|_| super::invalid("Invalid attachment storage"))?;
        if !metadata.is_dir() {
            return Err(super::invalid("Invalid attachment storage"));
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn put(root: &Path, input: &Value) -> Result<Value, KernelError> {
    let directory = actor_dir(root, super::field(input, "actorId")?)?;
    let mime = super::field(input, "mimeType")?;
    let encoded = input["base64"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_ENCODED)
        .ok_or_else(|| super::invalid("Attachment exceeds the supported size"))?;
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| super::invalid("Malformed attachment content"))?;
    let valid = match mime {
        "image/png" => bytes.len() <= BINARY_LIMIT && bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.len() <= BINARY_LIMIT && bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "application/pdf" => bytes.len() <= BINARY_LIMIT && bytes.starts_with(b"%PDF-"),
        "text/plain" => {
            bytes.len() <= TEXT_LIMIT && !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok()
        }
        _ => false,
    };
    if !valid || bytes.is_empty() {
        return Err(super::invalid(
            "Only PNG, JPEG, or PDF up to 1 MiB or UTF-8 text up to 64 KiB are supported",
        ));
    }
    let id = format!("{:x}", Sha256::digest(&bytes));
    let file = directory.join(format!("{id}.json"));
    prepare_dir(&directory)?;
    if file.exists() {
        let stored = get(root, &json!({"actorId":input["actorId"],"id":id}))?;
        if stored["mimeType"] != mime || stored["base64"] != encoded {
            return Err(super::invalid(
                "Attachment conflicts with an existing snapshot",
            ));
        }
    } else {
        let existing: u64 = fs::read_dir(&directory)
            .map_err(|_| super::invalid("Could not inspect attachment storage"))?
            .filter_map(Result::ok)
            .filter_map(|e| e.metadata().ok())
            .map(|m| m.len())
            .fold(0_u64, u64::saturating_add);
        if existing.saturating_add(encoded.len() as u64 + 256) > ACTOR_QUOTA {
            return Err(super::invalid(
                "This session has reached its attachment storage limit",
            ));
        }
        super::write(
            &file,
            &json!({"id":id,"mimeType":mime,"bytes":bytes.len(),"base64":encoded}),
        )?;
    }
    Ok(json!({"id":id,"mimeType":mime,"bytes":bytes.len()}))
}

#[cfg(unix)]
pub(super) fn get(root: &Path, input: &Value) -> Result<Value, KernelError> {
    let directory = actor_dir(root, super::field(input, "actorId")?)?;
    let id = super::field(input, "id")?;
    if id.len() != 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(super::invalid("Invalid attachment reference"));
    }
    let file = directory.join(format!("{id}.json"));
    for parent in [
        &directory,
        directory.parent().expect("attachment directory parent"),
    ] {
        if !fs::symlink_metadata(parent).is_ok_and(|m| m.is_dir()) {
            return Err(super::invalid(
                "Attachment is not available in this session",
            ));
        }
    }
    let meta = fs::symlink_metadata(&file)
        .map_err(|_| super::invalid("Attachment is not available in this session"))?;
    if !meta.is_file() || meta.len() > (MAX_ENCODED + 256) as u64 {
        return Err(super::invalid("Invalid attachment file"));
    }
    super::read(&file, Value::Null)
}

#[cfg(not(unix))]
pub(super) fn put(_root: &Path, _input: &Value) -> Result<Value, KernelError> {
    Err(super::invalid("Private attachments require a verified state root"))
}

#[cfg(not(unix))]
pub(super) fn get(_root: &Path, _input: &Value) -> Result<Value, KernelError> {
    Err(super::invalid("Private attachments require a verified state root"))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    const ACTOR: &str = "act_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    #[test]
    fn pdf_requires_header_and_stays_actor_scoped() {
        let root = tempfile::tempdir().unwrap();
        let input = json!({
            "actorId": ACTOR, "mimeType": "application/pdf", "base64": STANDARD.encode("%PDF-1.7\nfixture")
        });
        let saved = put(root.path(), &input).unwrap();
        assert_eq!(
            get(root.path(), &json!({"actorId":ACTOR,"id":saved["id"]})).unwrap()["mimeType"],
            "application/pdf"
        );
        assert!(
            get(
                root.path(),
                &json!({"actorId":"act_01ARZ3NDEKTSV4RRFFQ69G5FAW","id":saved["id"]})
            )
            .is_err()
        );
        assert!(
            put(root.path(), &json!({"actorId": ACTOR, "mimeType": "application/pdf", "base64": STANDARD.encode("<html>")})).is_err()
        );
    }
    #[test]
    fn immutable_and_actor_scoped() {
        let root = tempfile::tempdir().unwrap();
        let input =
            json!({"actorId": ACTOR, "mimeType":"text/plain", "base64":STANDARD.encode("hello")});
        let first = put(root.path(), &input).unwrap();
        assert_eq!(put(root.path(), &input).unwrap(), first);
        assert_eq!(
            get(root.path(), &json!({"actorId":ACTOR,"id":first["id"]})).unwrap()["base64"],
            input["base64"]
        );
        assert!(
            get(
                root.path(),
                &json!({"actorId":"act_01ARZ3NDEKTSV4RRFFQ69G5FAW","id":first["id"]})
            )
            .is_err()
        );
        assert!(
            put(
                root.path(),
                &json!({"actorId":ACTOR,"mimeType":"image/png","base64":input["base64"]})
            )
            .is_err()
        );
        assert!(get(root.path(), &json!({"actorId":ACTOR,"id":"../accounts"})).is_err());
    }
}
