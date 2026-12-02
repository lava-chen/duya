//! In-memory ephemeral `/secrets` registry (spec §8.6.2).
//!
//! Secrets are injected solely via control-plane `secrets.set` / `secrets.delete`,
//! never persisted to SQLite, zeroized on delete/drop, and never readable by harnesses.

use std::collections::HashMap;
use std::sync::RwLock;

use serde_json::json;

use kernel_protocol::{KernelError, KernelErrorCode, ResourceDescriptor, SecretRefInfo};

struct EphemeralSecret {
    value: Vec<u8>,
    allowed_targets: Vec<String>,
}

impl Drop for EphemeralSecret {
    fn drop(&mut self) {
        self.value.fill(0);
    }
}

#[derive(Default)]
pub struct SecretStore {
    inner: RwLock<HashMap<String, EphemeralSecret>>,
}

impl SecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn descriptors() -> Vec<ResourceDescriptor> {
        vec![ResourceDescriptor {
            resource: "/secrets".into(),
            action: "list_refs".into(),
            description: Some("List configured opaque secret reference names and allowed targets".into()),
            args_schema: json!({ "type": "object" }),
            result_schema: None,
            side_effect: false,
            fast_path: true,
        }]
    }

    /// Control-plane only: stores or replaces an ephemeral secret in RAM.
    pub fn set(&self, name: String, value: String, allowed_targets: Vec<String>) {
        if let Ok(mut map) = self.inner.write() {
            map.insert(
                name,
                EphemeralSecret {
                    value: value.into_bytes(),
                    allowed_targets,
                },
            );
        }
    }

    /// Control-plane only: zeroizes and removes a secret from RAM.
    pub fn delete(&self, name: &str) -> bool {
        self.inner
            .write()
            .ok()
            .and_then(|mut map| map.remove(name))
            .is_some()
    }

    /// Fast-path readable metadata list (zero plaintext).
    pub fn list_refs(&self) -> Vec<SecretRefInfo> {
        let Ok(map) = self.inner.read() else {
            return Vec::new();
        };
        let mut out: Vec<SecretRefInfo> = map
            .iter()
            .map(|(name, sec)| SecretRefInfo {
                name: name.clone(),
                configured: true,
                allowed_targets: sec.allowed_targets.clone(),
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// Out-of-band driver resolution verifying target domain binding (anti-exfiltration).
    pub fn resolve_for_target(&self, name: &str, target: &str) -> Result<String, KernelError> {
        let map = self.inner.read().map_err(|_| {
            KernelError::new(KernelErrorCode::InternalError, "secret store lock poisoned")
        })?;
        let sec = map.get(name).ok_or_else(|| {
            KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("secret ref not configured: {name}"),
            )
        })?;
        let allowed = sec.allowed_targets.iter().any(|pat| {
            pat == target
                || pat
                    .strip_suffix('*')
                    .is_some_and(|prefix| target.starts_with(prefix))
        });
        if !allowed {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                format!("secret '{name}' is not allowed for target '{target}'"),
            ));
        }
        String::from_utf8(sec.value.clone()).map_err(|_| {
            KernelError::new(KernelErrorCode::InternalError, "invalid utf8 secret value")
        })
    }
}
