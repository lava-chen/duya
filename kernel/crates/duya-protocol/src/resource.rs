//! Resource Gateway descriptors, dynamic provider endpoints, and `/fs` P0 contracts.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{JsonValue, TimestampMs};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderEndpoint {
    /// Persistent out-of-process provider (mandatory for shared/background tools & models).
    UnixSocket { path: String },
    /// Reverse-mounted on caller's control connection; strictly for ephemeral client-bound UI resources.
    CurrentConnection,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResourceDescriptor {
    pub resource: String,
    pub action: String,
    pub description: Option<String>,
    pub args_schema: JsonValue,
    pub result_schema: Option<JsonValue>,
    pub side_effect: bool,
    pub fast_path: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum FileEncoding {
    #[default]
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum WritePrecondition {
    #[default]
    Any,
    /// OS-atomic `O_CREAT | O_EXCL`; fails with `VERSION_CONFLICT` if target exists.
    MustNotExist,
    /// Conditional CAS update; fails with `VERSION_CONFLICT { actual_etag }` on mismatch.
    IfMatch { etag: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum FsEntryKind {
    File,
    Dir,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsStatArgs {
    pub path: String,
    #[serde(default)]
    pub compute_etag: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsStatResult {
    pub exists: bool,
    pub kind: Option<FsEntryKind>,
    #[ts(type = "number | null")]
    pub size: Option<u64>,
    #[ts(type = "number | null")]
    pub mtime_ms: Option<TimestampMs>,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsReadArgs {
    pub path: String,
    #[ts(type = "number | null")]
    pub offset: Option<u64>,
    #[ts(type = "number | null")]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub encoding: FileEncoding,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsReadResult {
    pub data: String,
    pub encoding: FileEncoding,
    #[ts(type = "number")]
    pub bytes_read: u64,
    #[ts(type = "number")]
    pub total_size: u64,
    pub eof: bool,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsReaddirArgs {
    pub path: String,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsDirEntry {
    pub name: String,
    pub kind: FsEntryKind,
    #[ts(type = "number | null")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsReaddirResult {
    pub entries: Vec<FsDirEntry>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsWriteArgs {
    pub path: String,
    pub data: String,
    #[serde(default)]
    pub encoding: FileEncoding,
    #[serde(default)]
    pub precondition: WritePrecondition,
    #[serde(default)]
    pub create_parents: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsWriteResult {
    pub etag: String,
    #[ts(type = "number")]
    pub bytes_written: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsMkdirArgs {
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsMkdirResult {
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsRemoveArgs {
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
    #[serde(default)]
    pub precondition: WritePrecondition,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsRemoveResult {
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsRenameArgs {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct FsRenameResult {
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
pub struct SecretRefInfo {
    pub name: String,
    pub configured: bool,
    pub allowed_targets: Vec<String>,
}
