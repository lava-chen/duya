//! Constrained `/net` outbound HTTP driver (spec §8.6.2).
//!
//! - Enforces scheme (`http`/`https`), DNS-resolved SSRF protection (blocks loopback,
//!   RFC1918 private ranges, link-local, multicast unless explicitly allowed by grant).
//! - Performs out-of-band `secret://<name>` header substitution validated against
//!   `SecretStore::resolve_for_target` (anti-exfiltration).
//! - Disables automatic cross-host redirects and caps response size.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_util::StreamExt;
use reqwest::Method;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;

use duya_protocol::{
    FileEncoding, JsonValue, KernelError, KernelErrorCode, ResourceDescriptor, UsageTotals,
};

use crate::egress::secret_guard::headers_support_secret_substitution;
use crate::egress::{EgressPolicy, audit_denied};
pub use crate::egress::is_blocked_ssrf_ip;
use crate::secrets::SecretStore;
use crate::{DispatchContext, DriverOutcome};

const DEFAULT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct NetHttpArgs {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    pub body: Option<String>,
    #[serde(default)]
    pub encoding: FileEncoding,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetHttpResult {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
    pub encoding: FileEncoding,
    pub bytes_read: u64,
}

pub struct NetDriver {
    secrets: Arc<SecretStore>,
}

impl NetDriver {
    pub fn new(secrets: Arc<SecretStore>) -> Self {
        Self { secrets }
    }

    pub fn descriptors() -> Vec<ResourceDescriptor> {
        vec![ResourceDescriptor {
            resource: "/net".into(),
            action: "http".into(),
            description: Some(
                "Perform a capability-constrained outbound HTTP request with SSRF guard and out-of-band secret injection".into(),
            ),
            args_schema: json!({ "type": "object" }),
            result_schema: None,
            side_effect: true,
            fast_path: false,
        }]
    }

    /// Extracts all `secret://<name>` references embedded in header values.
    pub fn extract_secret_refs(args: &JsonValue) -> Vec<String> {
        let mut refs = Vec::new();
        if let Some(headers) = args.get("headers").and_then(|v| v.as_object()) {
            for val in headers.values() {
                if let Some(s) = val.as_str() {
                    collect_secret_names(s, &mut refs);
                }
            }
        }
        refs.sort();
        refs.dedup();
        refs
    }

    pub async fn invoke(
        &self,
        action: &str,
        args: JsonValue,
        ctx: &DispatchContext,
    ) -> Result<DriverOutcome, KernelError> {
        if action != "http" {
            return Err(KernelError::new(
                KernelErrorCode::ResourceNotFound,
                format!("unknown /net action: {action}"),
            ));
        }
        let req: NetHttpArgs = serde_json::from_value(args).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid /net.http args: {e}"),
            )
        })?;

        let parsed_url = Url::parse(&req.url).map_err(|e| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid outbound HTTP URL: {e}"),
            )
        })?;
        let policy = EgressPolicy::structured(ctx.effective_policy.as_deref(), ctx.allow_private_ips);
        let addrs = policy.resolve(&parsed_url).await.inspect_err(|error| {
            if error.code == KernelErrorCode::CapabilityDenied {
                audit_denied(&ctx.actor_id, &ctx.call_id, parsed_url.host_str().unwrap_or_default(), &error.message);
            }
        })?;
        let host = parsed_url.host_str().expect("checked by EgressPolicy");

        let method = Method::from_bytes(req.method.to_ascii_uppercase().as_bytes()).map_err(|_| {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("invalid HTTP method: {}", req.method),
            )
        })?;

        // Always pin the resolved addresses; a second DNS lookup would bypass the policy.
        if policy.restricts_hosts() && req.headers.keys().any(|name| name.eq_ignore_ascii_case("host")) {
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied, "The environment network allowlist requires the URL host header"));
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .resolve_to_addrs(host, &addrs)
            .build()
            .map_err(|e| KernelError::new(KernelErrorCode::DriverError, e.to_string()))?;
        let mut builder = client.request(method, parsed_url.clone());

        // Fail closed before resolving or sending secrets if any header transforms
        // the wire representation or binds the request to a pre-computed digest.
        let has_header_secret_refs = req.headers.values().any(|raw_v| {
            let mut names = Vec::new();
            collect_secret_names(raw_v, &mut names);
            !names.is_empty()
        });
        let has_body_secret_refs = req.body.as_deref().is_some_and(|raw_body| {
            let mut names = Vec::new();
            collect_secret_names(raw_body, &mut names);
            !names.is_empty()
        });
        if has_header_secret_refs || has_body_secret_refs {
            let mut header_map = HeaderMap::with_capacity(req.headers.len());
            for (k, v) in &req.headers {
                let name = HeaderName::from_bytes(k.as_bytes()).map_err(|e| {
                    KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        format!("invalid HTTP header name: {e}"),
                    )
                })?;
                let value = HeaderValue::from_str(v).map_err(|e| {
                    KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        format!("invalid HTTP header value for {name}: {e}"),
                    )
                })?;
                header_map.append(name, value);
            }
            headers_support_secret_substitution(&header_map)
                .map_err(|e| KernelError::new(KernelErrorCode::InvalidArgument, e.to_string()))?;
        }

        // Resolve out-of-band `secret://<name>` references in headers with anti-exfiltration domain binding.
        for (k, raw_v) in &req.headers {
            let resolved_v = self.substitute_secrets(raw_v, &req.url)?;
            builder = builder.header(k, resolved_v);
        }

        if let Some(body) = req.body {
            let bytes = match req.encoding {
                FileEncoding::Utf8 => body.into_bytes(),
                FileEncoding::Base64 => BASE64.decode(&body).map_err(|e| {
                    KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        format!("invalid base64 body: {e}"),
                    )
                })?,
            };
            builder = builder.body(bytes);
        }

        let timeout_ms = req.timeout_ms.or(ctx.timeout_ms).unwrap_or(30_000);
        let sleep = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(sleep);

        let resp = tokio::select! {
            r = builder.send() => r.map_err(|e| {
                KernelError::new(KernelErrorCode::DriverError, format!("HTTP send failed: {e}"))
                    .retryable(e.is_timeout() || e.is_connect())
            })?,
            _ = ctx.cancel.cancelled() => {
                return Err(KernelError::new(KernelErrorCode::Cancelled, "HTTP request cancelled"));
            }
            _ = &mut sleep => {
                return Err(KernelError::new(KernelErrorCode::DriverTimeout, "HTTP request timed out").retryable(true));
            }
        };

        let status = resp.status().as_u16();
        let mut resp_headers = BTreeMap::new();
        for (k, v) in resp.headers() {
            if let Ok(s) = v.to_str() {
                resp_headers.insert(k.as_str().to_string(), s.to_string());
            }
        }

        let max_bytes = ctx
            .max_response_bytes
            .unwrap_or(DEFAULT_MAX_RESPONSE_BYTES as u64) as usize;
        let mut collected = Vec::new();
        let mut body_stream = resp.bytes_stream();

        while let Some(item) = tokio::select! {
            next = body_stream.next() => next,
            _ = ctx.cancel.cancelled() => {
                return Err(KernelError::new(KernelErrorCode::Cancelled, "HTTP stream cancelled"));
            }
            _ = &mut sleep => {
                return Err(KernelError::new(KernelErrorCode::DriverTimeout, "HTTP stream timed out").retryable(true));
            }
        } {
            let chunk = item.map_err(|e| {
                KernelError::new(
                    KernelErrorCode::DriverError,
                    format!("HTTP read error: {e}"),
                )
            })?;
            if collected.len() + chunk.len() > max_bytes {
                return Err(KernelError::new(
                    KernelErrorCode::QuotaExceeded,
                    format!("HTTP response exceeded max_bytes ({max_bytes})"),
                ));
            }
            if ctx.stream
                && let Some(tx) = &ctx.delta_tx
            {
                let _ = tx.send(json!({ "chunk": String::from_utf8_lossy(&chunk) }));
            }
            collected.extend_from_slice(&chunk);
        }

        let bytes_read = collected.len() as u64;
        let (body_str, out_enc) = match String::from_utf8(collected) {
            Ok(s) => (s, FileEncoding::Utf8),
            Err(e) => (BASE64.encode(e.into_bytes()), FileEncoding::Base64),
        };

        let result = NetHttpResult {
            status,
            headers: resp_headers,
            body: body_str,
            encoding: out_enc,
            bytes_read,
        };
        Ok(DriverOutcome {
            output: serde_json::to_value(result).map_err(|e| {
                KernelError::new(
                    KernelErrorCode::InternalError,
                    format!("serialize net result: {e}"),
                )
            })?,
            usage: UsageTotals {
                invocations: 1,
                ..Default::default()
            },
            read_bytes: 0,
        })
    }

    fn substitute_secrets(&self, input: &str, target_url: &str) -> Result<String, KernelError> {
        let mut out = input.to_string();
        let mut names = Vec::new();
        collect_secret_names(input, &mut names);
        for name in names {
            let plain = self.secrets.resolve_for_target(&name, target_url)?;
            out = out.replace(&format!("{{{{secret://{name}}}}}"), &plain);
            out = out.replace(&format!("secret://{name}"), &plain);
        }
        Ok(out)
    }
}

fn collect_secret_names(s: &str, out: &mut Vec<String>) {
    let mut rest = s;
    while let Some(idx) = rest.find("secret://") {
        let after = &rest[idx + "secret://".len()..];
        let end = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .unwrap_or(after.len());
        if end > 0 {
            out.push(after[..end].to_string());
        }
        rest = &after[end..];
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    use super::*;

    #[tokio::test]
    async fn ssrf_blocks_loopback_by_default_and_secret_binding_prevents_exfiltration() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let body = format!("echo:{req_str}");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let secrets = Arc::new(SecretStore::new());
        secrets.set(
            "api_key".into(),
            "sk-live-secret".into(),
            vec![format!("http://127.0.0.1:{}/allowed*", addr.port())],
        );
        let driver = NetDriver::new(secrets);

        // 1. Default SSRF denies loopback!
        let ctx_default = DispatchContext {
            actor_epoch: None,
            actor_id: "a1".into(),
            call_id: "c1".into(),
            mounts: vec![],
            stream: false,
            side_effect: false,
            timeout_ms: Some(5000),
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: false,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        };
        let ssrf_err = driver
            .invoke(
                "http",
                json!({ "method": "GET", "url": format!("http://127.0.0.1:{}/allowed", addr.port()) }),
                &ctx_default,
            )
            .await
            .unwrap_err();
        assert_eq!(ssrf_err.code, KernelErrorCode::CapabilityDenied);

        // 2. When allow_private_ips=true, secret injects ONLY on matching allowed_targets!
        let mut ctx_allowed = ctx_default.clone();
        ctx_allowed.allow_private_ips = true;
        let ok = driver
            .invoke(
                "http",
                json!({
                    "method": "GET",
                    "url": format!("http://127.0.0.1:{}/allowed/v1", addr.port()),
                    "headers": { "Authorization": "Bearer {{secret://api_key}}" }
                }),
                &ctx_allowed,
            )
            .await
            .unwrap();
        assert_eq!(ok.output["status"], 200);
        assert!(
            ok.output["body"]
                .as_str()
                .unwrap()
                .contains("Bearer sk-live-secret")
        );

        // The environment narrows the grant before outbound traffic or secret resolution.
        let mut bound = ctx_allowed.clone();
        let mut binding = duya_protocol::EnvironmentBinding {
            environment: duya_protocol::EnvironmentSpec::local(),
            workspace: duya_protocol::WorkspaceSpec {
                roots: vec![duya_protocol::WorkspaceRoot {
                    path: "/tmp".to_string(),
                    mode: duya_protocol::MountMode::ReadWrite,
                }],
                cwd: None,
                alias: None,
            },
            profile: duya_protocol::SecurityProfile::Strict,
            overrides: duya_protocol::PolicyOverrides::default(),
        };
        for (network, hosts) in [
            (None, None),
            (Some(duya_protocol::NetworkAccess::Allow), Some(vec!["example.com".to_string()])),
        ] {
            binding.overrides.network = network;
            binding.overrides.network_hosts = hosts;
            bound.effective_policy = Some(Arc::new(kernel_environment::compile_effective_policy(
                &binding,
                None,
                &kernel_environment::CompileOptions::default(),
            ).unwrap()));
            let denied = driver.invoke(
                "http",
                json!({"method": "GET", "url": format!("http://127.0.0.1:{}/allowed/v1", addr.port())}),
                &bound,
            ).await.unwrap_err();
            assert_eq!(denied.code, KernelErrorCode::CapabilityDenied);
        }

        // Even a malformed or legacy compiled Proxy policy with no hosts must fail closed.
        let mut missing_hosts = (*bound.effective_policy.unwrap()).clone();
        missing_hosts.policy.network = duya_protocol::NetworkAccess::Proxy;
        missing_hosts.network_hosts = None;
        assert_eq!(
            EgressPolicy::structured(Some(&missing_hosts), true)
                .authorize(&Url::parse("https://example.com").unwrap())
                .unwrap_err().code,
            KernelErrorCode::CapabilityDenied,
        );

        // 3. Attempting to send `secret://api_key` to a non-matching path/host is DENIED (anti-exfiltration)!
        let exfil = driver
            .invoke(
                "http",
                json!({
                    "method": "GET",
                    "url": format!("http://127.0.0.1:{}/evil", addr.port()),
                    "headers": { "Authorization": "Bearer {{secret://api_key}}" }
                }),
                &ctx_allowed,
            )
            .await
            .unwrap_err();
        assert_eq!(exfil.code, KernelErrorCode::CapabilityDenied);
    }

    #[tokio::test]
    async fn secret_substitution_rejects_integrity_and_encoding_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let body = format!("echo:{req_str}");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let secrets = Arc::new(SecretStore::new());
        secrets.set(
            "api_key".into(),
            "sk-live-secret".into(),
            vec![format!("http://127.0.0.1:{}/allowed*", addr.port())],
        );
        let driver = NetDriver::new(secrets);
        let ctx = DispatchContext {
            actor_epoch: None,
            actor_id: "a1".into(),
            call_id: "c1".into(),
            mounts: vec![],
            stream: false,
            side_effect: false,
            timeout_ms: Some(5000),
            cancel: CancellationToken::new(),
            delta_tx: None,
            allow_private_ips: true,
            max_response_bytes: None,
            process_env_allowlist: None,
            environment: None,
            effective_policy: None,
        };
        let url = format!("http://127.0.0.1:{}/allowed/v1", addr.port());

        for (header_name, header_val) in [
            ("Content-MD5", "Q2hlY2sgSW50ZWdyaXR5IQ=="),
            ("Content-Encoding", "gzip"),
        ] {
            let err = driver
                .invoke(
                    "http",
                    json!({
                        "method": "POST",
                        "url": url,
                        "headers": {
                            "Authorization": "Bearer {{secret://api_key}}",
                            header_name: header_val
                        },
                        "body": "payload"
                    }),
                    &ctx,
                )
                .await
                .unwrap_err();
            assert_eq!(err.code, KernelErrorCode::InvalidArgument, "expected InvalidArgument for {header_name}: {header_val}");
        }

        // Normal Authorization substitution without integrity/encoding headers succeeds.
        let ok = driver
            .invoke(
                "http",
                json!({
                    "method": "GET",
                    "url": url,
                    "headers": { "Authorization": "Bearer {{secret://api_key}}" }
                }),
                &ctx,
            )
            .await
            .unwrap();
        assert_eq!(ok.output["status"], 200);
        assert!(
            ok.output["body"]
                .as_str()
                .unwrap()
                .contains("Bearer sk-live-secret")
        );
    }
}
