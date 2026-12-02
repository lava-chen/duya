//! Inline `zstd` compression for payloads exceeding 4 KiB (spec §9.1).

use kernel_protocol::{DEFAULT_COMPRESSION_THRESHOLD_BYTES, JsonValue, KernelError, KernelErrorCode};

const ZSTD_LEVEL: i32 = 3;

pub fn encode_json_blob(value: &JsonValue) -> Result<(&'static str, Vec<u8>), KernelError> {
    let raw = serde_json::to_vec(value).map_err(|e| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("failed to serialize json payload: {e}"),
        )
    })?;
    if raw.len() > DEFAULT_COMPRESSION_THRESHOLD_BYTES {
        let compressed = zstd::bulk::compress(&raw, ZSTD_LEVEL).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InternalError,
                format!("zstd compression failed: {e}"),
            )
        })?;
        Ok(("zstd", compressed))
    } else {
        Ok(("raw", raw))
    }
}

pub fn decode_json_blob(encoding: &str, bytes: &[u8]) -> Result<JsonValue, KernelError> {
    let raw = match encoding {
        "raw" => bytes.to_vec(),
        "zstd" => zstd::stream::decode_all(bytes).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InternalError,
                format!("zstd decompression failed: {e}"),
            )
        })?,
        other => {
            return Err(KernelError::new(
                KernelErrorCode::InternalError,
                format!("unsupported payload encoding: {other}"),
            ));
        }
    };
    serde_json::from_slice(&raw).map_err(|e| {
        KernelError::new(
            KernelErrorCode::InternalError,
            format!("failed to deserialize json payload: {e}"),
        )
    })
}
