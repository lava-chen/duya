//! Declarative host-owned bindings from model profiles to inference services.
//! The dynamic Provider remains responsible for credentials and wire protocols.
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

#[cfg(unix)]
use std::{
    fs::OpenOptions,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
};

#[cfg(any(unix, windows))]
use std::io::{ErrorKind, Read};

use duya_protocol::{KernelError, KernelErrorCode};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, OwnedMutexGuard, OwnedSemaphorePermit};
use tokio_util::sync::CancellationToken;

use crate::model_service::{ModelService, ServiceConfig, ServiceMode, ServiceState};

const CONFIG_NAME: &str = "model-services.toml";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    providers: BTreeMap<String, Provider>,
}

#[derive(Deserialize)]
struct Provider {
    #[serde(default, rename = "type")]
    backend: Option<String>,
    profiles: Vec<String>,
    fallback: Option<String>,
    #[serde(flatten)]
    service: ServiceConfig,
}

struct ProviderState {
    mode: ServiceMode,
    backend: Option<String>,
    service: Arc<ModelService>,
    profiles: BTreeMap<String, Arc<Route>>,
}

pub(crate) struct Route {
    service: Arc<ModelService>,
    loading: AtomicBool,
    ready_generation: AtomicU64,
    load_lock: Arc<Mutex<()>>,
}

pub(crate) struct Admission {
    pub(crate) route: Arc<Route>,
    pub(crate) cold: Option<ColdLoad>,
    pub(crate) _permit: OwnedSemaphorePermit,
}

pub(crate) struct ColdLoad {
    route: Arc<Route>,
    generation: u64,
    _lock: OwnedMutexGuard<()>,
}

impl ColdLoad {
    pub(crate) fn ready(&self) {
        self.route
            .ready_generation
            .store(self.generation, Ordering::Release);
    }
}

impl Drop for ColdLoad {
    fn drop(&mut self) {
        self.route.loading.store(false, Ordering::Release);
    }
}

#[derive(Debug, Serialize)]
pub struct ProviderStatus<'a> {
    pub name: &'a str,
    pub mode: ServiceMode,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub backend: Option<&'a str>,
    pub state: ServiceState,
    pub profiles: BTreeMap<&'a str, &'static str>,
}

#[derive(Default)]
pub struct ModelServiceRoutes {
    providers: BTreeMap<String, ProviderState>,
    resources: HashMap<String, Arc<Route>>,
    closing: CancellationToken,
}

fn valid_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn valid_profile(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 240
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-:".contains(&b))
        })
}

/// A direct-profile-only snapshot selected by the trusted Windows state
/// owner. Do not derive Debug/Serialize: it may contain a model API key.
/// The only emitted wire form is the private native worker configure call.
#[cfg(windows)]
pub struct WindowsDirectModelSnapshot {
    resource: String,
    endpoint: String,
    id: String,
    protocol: String,
    model: String,
    provider_id: Option<String>,
    api_key: Option<String>,
}

#[cfg(windows)]
impl WindowsDirectModelSnapshot {
    pub fn resource(&self) -> &str { &self.resource }
    pub fn endpoint(&self) -> &str { &self.endpoint }
    pub fn model_name(&self) -> &str { &self.model }
    pub fn protocol_name(&self) -> &str { &self.protocol }

    pub fn configure_call(&self, id: &str) -> Result<duya_protocol::WireFrame, String> {
        if !valid_name(id) { return Err("invalid native profile configure call id".into()); }
        let mut profile = serde_json::json!({
            "id": self.id, "protocol": self.protocol, "upstreamModel": self.model,
            "baseUrl": self.endpoint,
        });
        if let Some(provider) = &self.provider_id { profile["providerId"] = serde_json::json!(provider); }
        if let Some(key) = &self.api_key { profile["apiKey"] = serde_json::json!(key); }
        Ok(duya_protocol::WireFrame::Call {
            id: id.into(), epoch: None, op: "provider.bridge.configure".into(),
            payload: serde_json::json!({
                "protocol_version": 2, "resource": self.resource,
                "required_model_endpoint": self.endpoint, "profile": profile,
            }),
        })
    }
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DirectProfile {
    id: String,
    protocol: String,
    upstream_model: String,
    base_url: String,
    provider_id: Option<String>,
    api_key: Option<String>,
    #[serde(rename = "inputMicrosUsdPerMTok")]
    input_micros_usd_per_m_tok: Option<f64>,
    #[serde(rename = "outputMicrosUsdPerMTok")]
    output_micros_usd_per_m_tok: Option<f64>,
    context_window: Option<u64>,
    #[serde(rename = "selectionOnly")]
    _selection_only: Option<bool>,
}

#[cfg(windows)]
fn bounded_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

impl ModelServiceRoutes {
    #[cfg(unix)]
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
            .open(data_dir.join(CONFIG_NAME))
        {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(format!("cannot open {CONFIG_NAME}: {error}")),
        };
        let stat = file.metadata().map_err(|e| format!("{CONFIG_NAME}: {e}"))?;
        if !stat.is_file() || stat.uid() != unsafe { libc::geteuid() } || stat.mode() & 0o022 != 0 {
            return Err(format!(
                "{CONFIG_NAME} must be a regular file owned by the Kernel user and not group/world writable"
            ));
        }
        Self::read_verified(file, true)
    }

    #[cfg(not(unix))]
    pub fn load(_data_dir: &Path) -> Result<Self, String> {
        // No verified root capability is available here. In particular,
        // a missing configuration must not silently bypass this trust gate.
        Err(format!(
            "{CONFIG_NAME} requires a verified platform state root"
        ))
    }

    /// Native Windows route admission requires a verified root plus active
    /// exclusive instance lease, not an ordinary directory argument. Managed
    /// process launches remain unavailable until package/execution policy and
    /// child ownership are implemented. External routes are parsed only; no
    /// provider is registered or network request sent by this method.
    #[cfg(windows)]
    pub fn load_verified_windows(
        lease: &kernel_environment::trusted_config::WindowsStateLease<'_>,
    ) -> Result<Self, String> {
        let file = match lease.open_model_services_config() {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(format!("cannot open verified {CONFIG_NAME}: {error}")),
        };
        Self::read_verified(file, false)
    }

    /// Select exactly one direct legacy API-key profile from the verified
    /// model inventory. No default/first profile inference, account-backed
    /// credential lookup or environment fallback. The configured route must
    /// match the explicit profile endpoint; remote model traffic must use
    /// HTTPS, not plaintext HTTP.
    #[cfg(windows)]
    pub fn verified_windows_direct_snapshot(
        &self,
        lease: &kernel_environment::trusted_config::WindowsStateLease<'_>,
        resource: &str,
    ) -> Result<WindowsDirectModelSnapshot, String> {
        let profile_id = resource.strip_prefix("/models/").filter(|id| valid_profile(id))
            .ok_or_else(|| "invalid exact native model resource".to_string())?;
        let route = self.route(resource)
            .ok_or_else(|| "native model resource is not configured".to_string())?;
        let endpoint = route.endpoint();
        const LIMIT: u64 = 1024 * 1024;
        let file = lease.open_model_profiles_config().map_err(|_| "cannot open verified model profiles".to_string())?;
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes).map_err(|_| "cannot read verified model profiles".to_string())?;
        if bytes.len() as u64 > LIMIT { return Err("verified model profiles exceed size limit".into()); }
        let inventory: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| "invalid verified model inventory".to_string())?;
        let profiles = if let Some(array) = inventory.as_array() { array }
            else {
                inventory.as_object().filter(|obj| obj.len() == 1)
                    .and_then(|obj| obj.get("profiles")).and_then(|v| v.as_array())
                    .ok_or_else(|| "invalid verified model inventory".to_string())?
            };
        let mut matches = profiles.iter().filter(|v| v.get("id").and_then(|v| v.as_str()) == Some(profile_id));
        let selected = matches.next().ok_or_else(|| "exact native model profile missing".to_string())?;
        if matches.next().is_some() { return Err("exact native model profile is ambiguous".into()); }
        let direct: DirectProfile = serde_json::from_value(selected.clone())
            .map_err(|_| "native snapshot requires an explicit direct model profile, not account/runtime fallback".to_string())?;
        let rate_ok = |rate: Option<f64>| rate.is_none_or(|v| v.is_finite() && v >= 0.0);
        if direct.id != profile_id || !matches!(direct.protocol.as_str(), "openai" | "anthropic")
            || !bounded_text(&direct.upstream_model, 240) || direct.base_url != endpoint
            || !bounded_text(endpoint, 2048) || endpoint.chars().any(char::is_whitespace)
            || direct.api_key.as_deref().is_some_and(|key| !bounded_text(key, 8192))
            || direct.provider_id.as_deref().is_some_and(|id| !valid_name(id))
            || !rate_ok(direct.input_micros_usd_per_m_tok) || !rate_ok(direct.output_micros_usd_per_m_tok)
            || direct.context_window == Some(0) {
            return Err("native model profile does not match the configured route".into());
        }
        let url = url::Url::parse(endpoint).map_err(|_| "invalid native model endpoint".to_string())?;
        let loopback = match url.host() {
            Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
            Some(url::Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
            None => false,
        };
        if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
            return Err("native model endpoint requires HTTPS or loopback HTTP".into());
        }
        Ok(WindowsDirectModelSnapshot {
            resource: resource.into(), endpoint: endpoint.into(), id: direct.id,
            protocol: direct.protocol, model: direct.upstream_model,
            provider_id: direct.provider_id, api_key: direct.api_key,
        })
    }

    #[cfg(any(unix, windows))]
    fn read_verified(file: std::fs::File, allow_managed: bool) -> Result<Self, String> {
        const LIMIT: u64 = 128 * 1024;
        let mut text = String::new();
        file.take(LIMIT + 1)
            .read_to_string(&mut text)
            .map_err(|e| format!("cannot read {CONFIG_NAME}: {e}"))?;
        if text.len() as u64 > LIMIT {
            return Err(format!("{CONFIG_NAME} exceeds size limit"));
        }
        Self::parse_with_policy(&text, allow_managed)
    }

    #[cfg(test)]
    fn parse(text: &str) -> Result<Self, String> {
        Self::parse_with_policy(text, true)
    }

    fn parse_with_policy(text: &str, allow_managed: bool) -> Result<Self, String> {
        let cfg: Config = toml::from_str(text).map_err(|e| {
            let span = e.span().map(|s| s.start).unwrap_or(0);
            format!("invalid {CONFIG_NAME} near byte {span}")
        })?;
        let mut result = Self::default();
        let mut endpoints = std::collections::HashSet::new();
        for (name, config) in cfg.providers {
            if !valid_name(&name) || config.backend.as_deref().is_some_and(|b| !valid_name(b)) {
                return Err("invalid model service provider name or type".into());
            }
            if config.fallback.is_some() {
                return Err(format!(
                    "{name}: automatic fallback is not enabled for managed routes"
                ));
            }
            if config.profiles.is_empty()
                || config
                    .profiles
                    .iter()
                    .any(|profile| !valid_profile(profile))
            {
                return Err(format!("{name}: invalid or missing profile IDs"));
            }
            let mode = config.service.mode;
            if !allow_managed && (mode != ServiceMode::External || !config.service.command.is_empty()) {
                return Err(format!("{name}: managed model commands are not admitted on Windows"));
            }
            let service = Arc::new(
                ModelService::new(config.service).map_err(|err| format!("{name}: {err}"))?,
            );
            let endpoint = url::Url::parse(service.endpoint())
                .map_err(|_| format!("{name}: invalid endpoint"))?;
            // One owner and one queue per local service, even across aliases for the same profile/backend.
            let origin = if matches!(
                endpoint.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]")
            ) {
                format!(
                    "{}://loopback:{}",
                    endpoint.scheme(),
                    endpoint.port_or_known_default().unwrap_or(0)
                )
            } else {
                endpoint.origin().ascii_serialization()
            };
            if !endpoints.insert(origin) {
                return Err(format!(
                    "{name}: duplicate service origin; group its profiles in one provider"
                ));
            }
            let mut profiles = BTreeMap::new();
            for profile in config.profiles {
                let route = Arc::new(Route {
                    service: Arc::clone(&service),
                    loading: AtomicBool::new(false),
                    ready_generation: AtomicU64::new(0),
                    load_lock: Mutex::new(()).into(),
                });
                if result
                    .resources
                    .insert(format!("/models/{profile}"), Arc::clone(&route))
                    .is_some()
                {
                    return Err(format!(
                        "model profile {profile} is bound to more than one service"
                    ));
                }
                profiles.insert(profile, route);
            }
            result.providers.insert(
                name,
                ProviderState {
                    mode,
                    backend: config.backend,
                    service,
                    profiles,
                },
            );
        }
        Ok(result)
    }

    pub(crate) fn route(&self, resource: &str) -> Option<&Arc<Route>> {
        self.resources.get(resource)
    }

    pub(crate) async fn admit(
        &self,
        route: Arc<Route>,
        cancel: &CancellationToken,
    ) -> Result<Admission, KernelError> {
        let prepare = async {
            let map_err =
                |msg: String| KernelError::new(KernelErrorCode::DriverError, msg).retryable(true);
            let permit = route.service.acquire().await.map_err(map_err)?;
            route.service.ensure_ready().await.map_err(map_err)?;
            // Zero means no successful first request for this profile.
            let generation = route.service.generation().saturating_add(1);
            let cold = if route.ready_generation.load(Ordering::Acquire) != generation {
                let lock = Arc::clone(&route.load_lock).lock_owned().await;
                if route.ready_generation.load(Ordering::Acquire) != generation {
                    route.loading.store(true, Ordering::Release);
                    Some(ColdLoad {
                        route: Arc::clone(&route),
                        generation,
                        _lock: lock,
                    })
                } else {
                    None
                }
            } else {
                None
            };
            Ok(Admission {
                route,
                cold,
                _permit: permit,
            })
        };
        tokio::select! {
            biased;
            _ = self.closing.cancelled() => Err(KernelError::new(KernelErrorCode::Cancelled, "model service manager is shutting down")),
            _ = cancel.cancelled() => Err(KernelError::new(KernelErrorCode::Cancelled, "waiting for local model service cancelled")),
            res = prepare => res,
        }
    }

    /// Confirm a route without disclosing service endpoints or launch commands.
    pub fn matches_serial_local_route(&self, profile: &str, endpoint: &str) -> bool {
        self.providers.values().any(|provider| {
            provider.mode != ServiceMode::External
                && provider.service.max_concurrency() == 1
                && provider.profiles.contains_key(profile)
                && provider.service.endpoint().trim_end_matches('/') == endpoint.trim_end_matches('/')
        })
    }

    pub fn status(&self) -> Vec<ProviderStatus<'_>> {
        self.providers
            .iter()
            .map(|(name, p)| {
                let state = p.service.state();
                let generation = p.service.generation().saturating_add(1);
                let profiles = p
                    .profiles
                    .iter()
                    .map(|(id, route)| {
                        let status = match state {
                            ServiceState::Standby => "standby",
                            ServiceState::StartingService => "starting_service",
                            ServiceState::Disconnected => "disconnected",
                            ServiceState::Connected if route.loading.load(Ordering::Acquire) => {
                                "loading_model"
                            }
                            ServiceState::Connected
                                if route.ready_generation.load(Ordering::Acquire) == generation =>
                            {
                                "ready"
                            }
                            ServiceState::Connected => "waiting_first_request",
                        };
                        (id.as_str(), status)
                    })
                    .collect();
                ProviderStatus {
                    name,
                    mode: p.mode,
                    backend: p.backend.as_deref(),
                    state,
                    profiles,
                }
            })
            .collect()
    }

    pub async fn shutdown(&self) {
        self.closing.cancel();
        futures_util::future::join_all(
            self.providers
                .values()
                .map(|provider| provider.service.shutdown()),
        )
        .await;
    }
}

impl Route {
    pub(crate) fn endpoint(&self) -> &str {
        self.service.endpoint()
    }

    pub(crate) fn load_timeout_ms(&self) -> u64 {
        self.service.load_timeout_ms()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = r#"
    [providers.shared]
    type = "openai-compatible"
    profiles = ["strata", "local:qwen"]
    mode = "external"
    endpoint = "http://127.0.0.1:18876/v1"
    health_path = "/v1/models"
    on_exit = "stop"
    startup_timeout_ms = 15000
    load_timeout_ms = 60000
    max_concurrency = 1
    "#;

    #[test]
    fn exact_bindings_share_a_service_and_status_omits_launch_details() {
        let manager = ModelServiceRoutes::parse(CONFIG).unwrap();
        let a = manager.route("/models/strata").unwrap();
        let b = manager.route("/models/local:qwen").unwrap();
        assert!(Arc::ptr_eq(&a.service, &b.service));
        assert!(manager.route("/models/strata/other").is_none());
        assert!(manager.route("/models/default").is_none());
        let state = serde_json::to_value(manager.status()).unwrap();
        assert_eq!(state[0]["profiles"]["strata"], "standby");
        assert!(!state.to_string().contains("18876"));
        assert!(!state.to_string().contains("command"));
    }

    #[test]
    fn duplicate_or_unsafe_bindings_are_rejected() {
        let duplicate = CONFIG.replace("local:qwen", "strata");
        assert!(ModelServiceRoutes::parse(&duplicate).is_err());
        let bad_id = CONFIG.replace("local:qwen", "../default");
        assert!(ModelServiceRoutes::parse(&bad_id).is_err());
        assert!(ModelServiceRoutes::parse(&format!("{CONFIG}\nfallback = \"openai\"")).is_err());
        let duplicate_alias = CONFIG
            .replace("shared", "extra")
            .replace("local:qwen", "other")
            .replace("strata", "duplicate")
            .replace("127.0.0.1", "localhost");
        assert!(ModelServiceRoutes::parse(&format!("{CONFIG}{duplicate_alias}")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn verified_windows_route_load_rejects_untrusted_files_and_managed_commands() {
        use kernel_environment::trusted_config::WindowsStateRoot;
        let parent = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let path = parent.path().join("state");
        {
            let root = WindowsStateRoot::create_new(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            assert!(ModelServiceRoutes::load_verified_windows(&lease).unwrap().status().is_empty());
        }
        let config = path.join(CONFIG_NAME);
        std::fs::write(&config, CONFIG).unwrap();
        {
            let root = WindowsStateRoot::acquire(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            let parsed = ModelServiceRoutes::load_verified_windows(&lease).unwrap();
            let route = parsed.route("/models/strata").unwrap();
            assert_eq!(route.endpoint(), "http://127.0.0.1:18876/v1");
            assert!(parsed.route("/models/strata/other").is_none());
        }
        std::fs::write(&config, CONFIG.replace(r#"mode = "external""#, r#"mode = "managed""#)).unwrap();
        {
            let root = WindowsStateRoot::acquire(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            assert!(ModelServiceRoutes::load_verified_windows(&lease).err().unwrap().contains("managed model commands"));
        }
        std::fs::write(&config, CONFIG).unwrap();
        let acl = std::process::Command::new("icacls.exe").arg(&config)
            .args(["/grant", "*S-1-1-0:(W)"]).output().unwrap();
        assert!(acl.status.success(), "{acl:?}");
        {
            let root = WindowsStateRoot::acquire(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            assert!(ModelServiceRoutes::load_verified_windows(&lease).err().unwrap().contains("unauthorized access rights"));
        }
        // Plain path loader remains fail-closed; only a verified lease can read it.
        assert!(ModelServiceRoutes::load(&path).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn native_snapshot_selects_exact_direct_profile_and_rejects_mismatch_fallback_and_duplicates() {
        use kernel_environment::trusted_config::WindowsStateRoot;
        use serde_json::json;
        let parent = tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let path = parent.path().join("state");
        drop(WindowsStateRoot::create_new(&path).unwrap());
        std::fs::write(path.join(CONFIG_NAME), CONFIG).unwrap();
        let profiles = path.join("models.json");
        let profile = json!({"id":"strata","protocol":"openai","upstreamModel":"fixture",
            "baseUrl":"http://127.0.0.1:18876/v1","apiKey":"fixture-token"});
        let write = |items: serde_json::Value| std::fs::write(&profiles, serde_json::to_vec(&json!({"profiles":items})).unwrap()).unwrap();
        let fallback = json!({"id":"default","protocol":"openai","upstreamModel":"other","baseUrl":"http://127.0.0.1:18876/v1"});
        write(json!([profile.clone(), fallback.clone()]));
        {
            let root = WindowsStateRoot::acquire(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            let routes = ModelServiceRoutes::load_verified_windows(&lease).unwrap();
            let snapshot = routes.verified_windows_direct_snapshot(&lease, "/models/strata").unwrap();
            assert_eq!(snapshot.resource(), "/models/strata");
            assert_eq!(snapshot.endpoint(), "http://127.0.0.1:18876/v1");
            let frame = snapshot.configure_call("private-configure").unwrap();
            assert!(matches!(frame, duya_protocol::WireFrame::Call { op, payload, .. }
                if op == "provider.bridge.configure" && payload["resource"] == "/models/strata"
                && payload["profile"]["apiKey"] == "fixture-token" && payload["profile"]["upstreamModel"] == "fixture"));
            assert!(routes.verified_windows_direct_snapshot(&lease, "/models/local:qwen").is_err());
            assert!(routes.verified_windows_direct_snapshot(&lease, "/models/default").is_err());
        }

        let mut mismatched = profile.clone();
        mismatched["baseUrl"] = json!("http://127.0.0.1:19999/v1");
        let account = json!({"id":"strata","providerId":"openai","modelId":"fixture","accountId":"do-not-read"});
        for items in [json!([profile.clone(), profile.clone()]), json!([mismatched]), json!([account]), json!([fallback])] {
            write(items);
            let root = WindowsStateRoot::acquire(&path).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            let routes = ModelServiceRoutes::load_verified_windows(&lease).unwrap();
            assert!(routes.verified_windows_direct_snapshot(&lease, "/models/strata").is_err());
        }
        write(json!([profile]));
        let acl = std::process::Command::new("icacls.exe").arg(&profiles)
            .args(["/grant", "*S-1-1-0:(R)"]).output().unwrap();
        assert!(acl.status.success(), "{acl:?}");
        let root = WindowsStateRoot::acquire(&path).unwrap();
        let lease = root.acquire_instance_lease().unwrap();
        let routes = ModelServiceRoutes::load_verified_windows(&lease).unwrap();
        assert!(routes.verified_windows_direct_snapshot(&lease, "/models/strata").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn configuration_requires_a_safe_owner_written_file() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        assert!(
            ModelServiceRoutes::load(dir.path())
                .unwrap()
                .status()
                .is_empty()
        );
        let file = dir.path().join(CONFIG_NAME);
        std::fs::write(&file, CONFIG).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            ModelServiceRoutes::load(dir.path()).unwrap().status().len(),
            1
        );
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(ModelServiceRoutes::load(dir.path()).is_err());
        let backing = dir.path().join("backing");
        std::fs::rename(&file, &backing).unwrap();
        symlink(&backing, &file).unwrap();
        assert!(ModelServiceRoutes::load(dir.path()).is_err());
    }
}


#[cfg(all(test, not(unix)))]
mod unavailable_root_tests {
    use super::*;

    #[test]
    fn model_service_config_rejects_before_opening_or_creating_any_path() {
        let root = tempfile::tempdir().unwrap();
        let mut config_root = root.path().to_path_buf();
        for state in ["present", "absent"] {
            if state == "present" {
                std::fs::write(config_root.join(CONFIG_NAME), "untrusted data").unwrap();
            } else {
                config_root = config_root.join("unverified-root");
            }
            let error = ModelServiceRoutes::load(&config_root).err().unwrap();
            assert_eq!(error, format!("{CONFIG_NAME} requires a verified platform state root"));
        }
        assert!(!config_root.exists());
    }
}
