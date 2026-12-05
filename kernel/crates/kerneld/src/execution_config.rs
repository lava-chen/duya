//! Owner-controlled daemon execution settings. Never read from a workspace.
use kernel_drivers::egress::EgressUpstream;
use serde::Deserialize;
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

const MAX_CONFIG_BYTES: u64 = 64 * 1024;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Egress {
    #[serde(rename = "upstreamProxy")]
    upstream_proxy: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Auto {
    image: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ExecutionConfig {
    egress: Egress,
    auto: Auto,
}

impl ExecutionConfig {
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(data_dir.join("execution.json"))
        {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Self::default()),
            Err(err) => return Err(format!("Cannot open execution.json: {err}")),
        };
        let meta = file.metadata().map_err(|err| err.to_string())?;
        if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 {
            return Err("execution.json must be a regular file owned by the current user and not writable by others".into());
        }
        if meta.len() > MAX_CONFIG_BYTES {
            return Err("execution.json exceeds 64 KiB".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|err| format!("Cannot read execution.json: {err}"))?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err("execution.json exceeds 64 KiB".into());
        }
        serde_json::from_slice(&bytes).map_err(|err| {
            format!(
                "Invalid execution.json at line {}, column {}",
                err.line(),
                err.column()
            )
        })
    }

    pub fn egress_upstream(
        &self,
        env: Result<String, std::env::VarError>,
    ) -> Result<Option<EgressUpstream>, String> {
        let (value, field) = match env {
            Ok(value) => (Some(value), "DUYA_EGRESS_UPSTREAM_PROXY"),
            Err(std::env::VarError::NotPresent) => (
                self.egress.upstream_proxy.clone(),
                "execution.json egress.upstreamProxy",
            ),
            Err(std::env::VarError::NotUnicode(_)) => {
                return Err("Invalid DUYA_EGRESS_UPSTREAM_PROXY encoding".into());
            }
        };
        value
            .as_deref()
            .map(EgressUpstream::parse)
            .transpose()
            .map_err(|err| format!("Invalid {field}: {}", err.message))
    }

    pub fn validate_auto_image(
        &self,
        env: Result<String, std::env::VarError>,
    ) -> Result<(), String> {
        let (image, field) = match env {
            Ok(image) => (Some(image), "DUYA_AUTO_IMAGE"),
            Err(std::env::VarError::NotPresent) => {
                (self.auto.image.clone(), "execution.json auto.image")
            }
            Err(std::env::VarError::NotUnicode(_)) => {
                return Err("Invalid DUYA_AUTO_IMAGE encoding".into());
            }
        };
        if image.as_deref().is_some_and(|image| {
            !image.strip_prefix("sha256:").is_some_and(|digest| {
                digest.len() == 64
                    && digest
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        }) {
            return Err(format!(
                "Invalid {field}: use a trusted local image's full lowercase sha256 ID"
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execution_values_allow_explicit_overrides() {
        let configured = serde_json::from_str::<ExecutionConfig>(
            r#"{"egress":{"upstreamProxy":"http://127.0.0.1:7890"},"auto":{"image":"invalid"}}"#,
        )
        .unwrap();
        assert!(
            configured
                .egress_upstream(Err(std::env::VarError::NotPresent))
                .unwrap()
                .is_some()
        );
        assert!(
            configured
                .egress_upstream(Ok("invalid".into()))
                .unwrap_err()
                .contains("DUYA_EGRESS_UPSTREAM_PROXY")
        );
        assert!(
            configured
                .validate_auto_image(Err(std::env::VarError::NotPresent))
                .unwrap_err()
                .contains("auto.image")
        );
        configured
            .validate_auto_image(Ok(format!("sha256:{}", "a".repeat(64))))
            .unwrap();
    }
}
