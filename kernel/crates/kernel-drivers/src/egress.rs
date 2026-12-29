//! Shared outbound policy. Resolve and validate all answers before a caller connects.
use std::net::{IpAddr, SocketAddr};

use duya_protocol::{KernelError, KernelErrorCode, NetworkAccess};
use kernel_environment::EffectivePolicy;
use url::{Host, Url};

/// An operator-configured forward proxy. HTTP is confined to host loopback;
/// remote upstreams must use authenticated TLS. No ambient proxy is consulted.
#[derive(Clone)]
pub struct EgressUpstream {
    url: Url,
}

impl std::fmt::Debug for EgressUpstream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EgressUpstream(configured)")
    }
}

impl EgressUpstream {
    pub fn parse(value: &str) -> Result<Self, KernelError> {
        let invalid = || {
            KernelError::new(
                KernelErrorCode::InvalidArgument,
                "Egress upstream requires an HTTP loopback or HTTPS endpoint without credentials, path, query or fragment",
            )
        };
        let url = Url::parse(value).map_err(|_| invalid())?;
        let loopback = match url.host() {
            Some(Host::Ipv4(addr)) => addr.is_loopback(),
            Some(Host::Ipv6(addr)) => addr.is_loopback(),
            _ => false,
        };
        if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
            || url.host().is_none()
            || url.port_or_known_default().is_none_or(|port| port == 0)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        Ok(Self { url })
    }
}

pub struct EgressPolicy<'a> {
    enabled: bool,
    hosts: Option<&'a [String]>,
    allow_private_ips: bool,
}

impl<'a> EgressPolicy<'a> {
    pub fn structured(policy: Option<&'a EffectivePolicy>, allow_private_ips: bool) -> Self {
        let network = policy
            .map(|p| p.policy.network)
            .unwrap_or(NetworkAccess::Allow);
        let hosts = policy.and_then(|p| p.network_hosts.as_deref());
        Self {
            enabled: match network {
                NetworkAccess::Allow => true,
                NetworkAccess::Deny => false,
                NetworkAccess::Proxy => hosts.is_some_and(|hosts| !hosts.is_empty()),
            },
            hosts,
            allow_private_ips: allow_private_ips && hosts.is_none(),
        }
    }

    pub fn proxy(hosts: &'a [String]) -> Self {
        Self {
            enabled: true,
            hosts: Some(hosts),
            allow_private_ips: false,
        }
    }

    pub fn restricts_hosts(&self) -> bool {
        self.hosts.is_some()
    }

    pub fn authorize(&self, url: &Url) -> Result<(), KernelError> {
        if !self.enabled {
            return Err(denied("The environment disallows networking"));
        }
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(denied(
                "Only HTTP(S) destinations without embedded credentials are allowed",
            ));
        }
        let host = url
            .host()
            .ok_or_else(|| denied("Missing destination host"))?;
        if let Some(hosts) = self.hosts {
            let Host::Domain(name) = host else {
                return Err(denied("IP-literal destinations are not allowed"));
            };
            if !hosts
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(name.trim_end_matches('.')))
            {
                return Err(denied(
                    "The destination is outside the environment network allowlist",
                ));
            }
        }
        Ok(())
    }

    pub async fn resolve(&self, url: &Url) -> Result<Vec<SocketAddr>, KernelError> {
        self.authorize(url)?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| denied("Missing destination port"))?;
        let host = url
            .host()
            .ok_or_else(|| denied("Missing destination host"))?;
        let addrs: Vec<_> = match host {
            Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
            Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
            Host::Domain(name) => {
                let lookup = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    tokio::net::lookup_host((name, port)),
                );
                lookup
                    .await
                    .map_err(|_| {
                        KernelError::new(KernelErrorCode::DriverTimeout, "DNS resolution timed out")
                            .retryable(true)
                    })?
                    .map_err(|_| {
                        KernelError::new(KernelErrorCode::DriverError, "DNS resolution failed")
                            .retryable(true)
                    })?
                    .collect()
            }
        };
        if addrs.is_empty() {
            return Err(KernelError::new(
                KernelErrorCode::DriverError,
                "DNS returned no addresses",
            ));
        }
        if !self.allow_private_ips && addrs.iter().any(|addr| is_blocked_ssrf_ip(addr.ip())) {
            return Err(denied(
                "SSRF blocked: destination resolved to a non-public address",
            ));
        }
        Ok(addrs)
    }
}

pub(crate) fn audit_denied(actor_id: &str, call_id: &str, host: &str, reason: &str) {
    tracing::warn!(target: "duya::egress", actor_id, call_id, host, reason, "egress_denied");
}

fn denied(message: &'static str) -> KernelError {
    KernelError::new(KernelErrorCode::CapabilityDenied, message)
}

pub fn is_blocked_ssrf_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 192 && b == 0 && matches!(c, 0 | 2))
                || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
                || (a == 203 && b == 0 && c == 113)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_blocked_ssrf_ip(v4.into());
            }
            let [a, b, ..] = v6.segments();
            // Accept only globally routed unicast space, excluding special-use ranges.
            (a & 0xe000) != 0x2000
                || a == 0x2002
                || (a == 0x2001 && (b < 0x0200 || b == 0x0db8))
                || a == 0x3fff
        }
    }
}

#[cfg(unix)]
mod proxy;
#[cfg(unix)]
pub use proxy::EgressProxy;

pub mod secret_guard;
pub use secret_guard::{
    DEFAULT_MAX_SECRET_SUBSTITUTION_BYTES, SecretSubstitutionGuardError,
    headers_support_secret_substitution, substitute_secrets_bounded,
    substitute_secrets_for_headers,
};
