//! RFC 8785 (JSON Canonicalization Scheme, JCS) hashing for cross-language
//! request idempotency (`request_hash`).

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Returns lowercase hex SHA-256 of arbitrary bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Computes `hex_lower(SHA256(JCS_RFC8785({ resource, action, args })))`.
pub fn compute_request_hash(resource: &str, action: &str, args: &Value) -> String {
    let mut envelope = Map::new();
    envelope.insert("resource".to_string(), Value::String(resource.to_string()));
    envelope.insert("action".to_string(), Value::String(action.to_string()));
    envelope.insert("args".to_string(), args.clone());
    let canonical = canonicalize_json(&Value::Object(envelope));
    sha256_hex(canonical.as_bytes())
}

/// Serializes a `serde_json::Value` according to RFC 8785 JCS rules:
/// - Object keys sorted lexicographically by UTF-16 code units.
/// - No insignificant whitespace.
/// - Standard shortest decimal representation for finite numbers, `-0` -> `0`.
pub fn canonicalize_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(num) => {
            if let Some(i) = num.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = num.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = num.as_f64() {
                if f == 0.0 {
                    out.push('0');
                } else {
                    // Use serde_json's ryu formatting; normalize integer-valued floats
                    // like `1.0` to `1` per ES6/RFC 8785 number serialization.
                    if f.fract() == 0.0 && f.abs() < 1e21 {
                        out.push_str(&format!("{:.0}", f));
                    } else {
                        out.push_str(&serde_json::to_string(&f).expect("finite f64"));
                    }
                }
            }
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).expect("string json"));
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            // RFC 8785 §3.2.3 sorts object properties by UTF-16 code unit sequence.
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (idx, (k, v)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).expect("key json"));
                out.push(':');
                write_canonical(v, out);
            }
            out.push('}');
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn key_order_does_not_affect_request_hash() {
        let a = json!({ "b": 2, "a": { "z": true, "y": [1, 2] } });
        let b = json!({ "a": { "y": [1, 2], "z": true }, "b": 2 });
        assert_eq!(
            compute_request_hash("/fs", "write", &a),
            compute_request_hash("/fs", "write", &b)
        );
    }

    #[test]
    fn resource_or_action_change_changes_request_hash() {
        let args = json!({ "path": "/workspace/a.txt" });
        let h_read = compute_request_hash("/fs", "read", &args);
        let h_write = compute_request_hash("/fs", "write", &args);
        let h_other = compute_request_hash("/ext/fs", "read", &args);
        assert_ne!(h_read, h_write);
        assert_ne!(h_read, h_other);
    }

    #[test]
    fn integer_float_and_negative_zero_canonicalize() {
        assert_eq!(canonicalize_json(&json!(-0.0)), "0");
        assert_eq!(canonicalize_json(&json!(1.0)), "1");
        assert_eq!(canonicalize_json(&json!(1)), "1");
    }
}
