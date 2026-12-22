//! Local product configuration, exposed only to authenticated loopback clients.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use duya_protocol::{KernelError, KernelErrorCode};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use kernel_environment::trusted_config::{create_private_host_file, replace_private_host_file};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[path = "local_environment_presets.rs"]
mod environment_presets;
#[path = "local_attachments.rs"]
pub(crate) mod attachments;


pub(crate) struct LocalSettings {
    token: String,
    root: PathBuf,
    writes: Mutex<()>,
}

fn invalid(message: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, message)
}

fn custom_model_url(base: &str) -> Result<url::Url, KernelError> {
    let url = url::Url::parse(base).map_err(|_| invalid("Enter a valid model endpoint"))?;
    let loopback = match url.host() {
        Some(url::Host::Domain("localhost")) => true,
        Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if base.len() > 2048
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid("Use an HTTPS endpoint or loopback HTTP without credentials, a query or a fragment"));
    }
    Ok(url)
}

const MODEL_API_KEY_PROBES: &[(&str, &str)] = &[
    ("anthropic", "https://api.anthropic.com/v1/models"),
    ("deepseek", "https://api.deepseek.com/v1/models"),
    ("google", "https://generativelanguage.googleapis.com/v1beta/openai/models"),
    ("groq", "https://api.groq.com/openai/v1/models"),
    ("mistral", "https://api.mistral.ai/v1/models"),
    ("moonshotai", "https://api.moonshot.ai/v1/models"),
    ("moonshotai-cn", "https://api.moonshot.cn/v1/models"),
    ("openai", "https://api.openai.com/v1/models"),
    ("openrouter", "https://openrouter.ai/api/v1/key"),
    ("xai", "https://api.x.ai/v1/models"),
];

fn model_api_key(input: &Value) -> Result<&str, KernelError> {
    input["apiKey"]
        .as_str()
        .map(str::trim)
        .filter(|key| !key.is_empty() && key.len() <= 4096 && key.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(|| invalid("Enter a valid API key"))
}

fn named_key_provider(provider: &str) -> Option<&'static str> {
    MODEL_API_KEY_PROBES.iter().find_map(|(id, url)| (*id == provider).then_some(*url))
}

pub(crate) async fn test_model_api_key(input: Value) -> Result<Value, KernelError> {
    let provider = field(&input, "providerId")?;
    let key = model_api_key(&input)?;
    let url = if provider == "openai-compatible" {
        let mut url = custom_model_url(input["baseUrl"].as_str().map(str::trim).unwrap_or(""))?;
        url.path_segments_mut().map_err(|_| invalid("Invalid custom API endpoint"))?
            .pop_if_empty().push("models");
        url
    } else {
        let endpoint = named_key_provider(provider)
            .ok_or_else(|| invalid("API key verification is not available for this provider"))?;
        url::Url::parse(endpoint).map_err(|_| invalid("Invalid provider endpoint"))?
    };
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|_| invalid("Could not initialize the connection test"))?;
    let request = client.get(url).header("accept", "application/json");
    let request = if provider == "anthropic" {
        let mut header = reqwest::header::HeaderValue::from_str(key).map_err(|_| invalid("Enter a valid API key"))?;
        header.set_sensitive(true);
        request.header("x-api-key", header).header("anthropic-version", "2023-06-01")
    } else {
        request.bearer_auth(key)
    };
    let mut response = request.send().await.map_err(|error| if error.is_timeout() {
        invalid("The provider timed out")
    } else {
        invalid("Could not connect to the provider")
    })?;
    match response.status().as_u16() {
        200..=299 => {
            let mut json_body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| invalid("Could not read the provider response"))? {
                if json_body.len().saturating_add(chunk.len()) > 1_048_576 {
                    return Err(invalid("The provider response is too large"));
                }
                json_body.extend_from_slice(&chunk);
            }
            let body: Value = serde_json::from_slice(&json_body)
                .map_err(|_| invalid("The provider did not return a valid API response"))?;
            let valid = body.get("error").is_none()
                && if provider == "openrouter" { body["data"].is_object() } else { body["data"].is_array() };
            if !valid { return Err(invalid("The provider did not return a valid API response")); }
            Ok(json!({"ok": true}))
        }
        401 | 403 => Err(invalid("The provider rejected the API key or its permissions")),
        429 => Err(invalid("The provider is rate limiting connection tests")),
        _ => Err(invalid("The provider did not return a successful API response")),
    }
}

fn read(path: &Path, fallback: Value) -> Result<Value, KernelError> {
    match fs::metadata(path) {
        Ok(meta) if meta.len() <= 4_194_304 => {}
        Ok(_) => return Err(invalid("Configuration file is too large")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(fallback),
        Err(_) => return Err(invalid("Configuration could not be read")),
    }
    let body = fs::read_to_string(path).map_err(|_| invalid("Configuration could not be read"))?;
    serde_json::from_str(&body).map_err(|_| invalid("Configuration is invalid and was not changed"))
}

fn read_private(path: &Path, fallback: Value) -> Result<Value, KernelError> {
    #[cfg(windows)]
    {
        use std::io::Read;
        const MAX_BYTES: u64 = 4_194_304;
        let file = match kernel_environment::trusted_config::open_private_host_file(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(fallback),
            Err(_) => return Err(invalid("Configuration could not be read securely")),
        };
        let mut body = Vec::new();
        file.take(MAX_BYTES + 1)
            .read_to_end(&mut body)
            .map_err(|_| invalid("Configuration could not be read"))?;
        if body.len() as u64 > MAX_BYTES {
            return Err(invalid("Configuration file is too large"));
        }
        serde_json::from_slice(&body).map_err(|_| invalid("Configuration is invalid and was not changed"))
    }
    #[cfg(not(windows))]
    read(path, fallback)
}

fn write(path: &Path, value: &Value) -> Result<(), KernelError> {
    let tmp = path.with_extension(format!("{}.tmp", ulid::Ulid::new()));
    let mut file = create_private_host_file(&tmp)
        .map_err(|_| invalid("Configuration could not be saved securely"))?;
    let res = (|| -> std::io::Result<()> {
        file.write_all(serde_json::to_string_pretty(value)?.as_bytes())?;
        file.sync_all()?;
        drop(file);
        replace_private_host_file(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(tmp);
    }
    res.map_err(|_| invalid("Configuration could not be saved"))
}

fn field<'a>(payload: &'a Value, key: &str) -> Result<&'a str, KernelError> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.len() <= 256)
        .map(str::trim)
        .ok_or_else(|| invalid("Required configuration field is invalid"))
}

fn ids(prefs: &Value, key: &str) -> Result<Vec<String>, KernelError> {
    match prefs.get(key) {
        None => Ok(Vec::new()),
        Some(value) => value
            .as_array()
            .ok_or_else(|| invalid("Invalid plug-in preferences"))?
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("Invalid plug-in ID"))
            })
            .collect(),
    }
}

const MAX_PLUGIN_ICON_BYTES: u64 = 32 * 1024;
const MAX_PLUGIN_LIST_ICON_BYTES: usize = 256 * 1024;

const MAX_UI_ENTRY_BYTES: u64 = 512 * 1024;
const MAX_UI_ASSETS_BYTES: u64 = 4 * 1024 * 1024;

fn plugin_manifest(path: &Path) -> Result<Value, KernelError> {
    let manifest = read(&path.join("duya-plugin.json"), Value::Null)?;
    if manifest.is_null() {
        read(&path.join("manifest.json"), Value::Null)
    } else {
        Ok(manifest)
    }
}

fn plugin_asset_path(root: &Path, name: &str) -> Result<PathBuf, KernelError> {
    if name.len() > 512
        || name.contains(['\\', ':', '%', '?', '#'])
        || name.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(invalid("Invalid plug-in asset path"));
    }
    let resolved = root
        .join(name)
        .canonicalize()
        .map_err(|_| invalid("Plug-in asset missing"))?;
    if !resolved.starts_with(root) {
        return Err(invalid("Plug-in asset is outside its plug-in directory"));
    }
    Ok(resolved)
}

fn plugin_ui_file(root: &Path, name: &str, remaining: &mut u64) -> Result<String, KernelError> {
    let resolved = plugin_asset_path(root, name)?;
    let length = fs::metadata(&resolved)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() <= *remaining)
        .map(|meta| meta.len())
        .ok_or_else(|| invalid("Invalid plug-in asset"))?;
    let mut content = String::new();
    use std::io::Read;
    fs::File::open(resolved)
        .and_then(|file| file.take(length + 1).read_to_string(&mut content))
        .map_err(|_| invalid("Plug-in asset could not be read"))?;
    if content.len() as u64 > length {
        return Err(invalid("Plug-in asset changed while reading"));
    }
    *remaining -= content.len() as u64;
    Ok(content)
}

fn plugin_icon(root: &Path, name: &str) -> Option<String> {
    use std::io::Read;
    if !Path::new(name).extension()?.to_str()?.eq_ignore_ascii_case("png")
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
    {
        return None;
    }
    let resolved = plugin_asset_path(&root.canonicalize().ok()?, name).ok()?;
    #[cfg(unix)]
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(resolved)
        .ok()?;
    #[cfg(windows)]
    let file = kernel_environment::trusted_config::open_regular_windows_asset(&resolved).ok()?;
    #[cfg(not(any(unix, windows)))]
    let file: fs::File = return None;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() < 24 || meta.len() > MAX_PLUGIN_ICON_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_PLUGIN_ICON_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_PLUGIN_ICON_BYTES
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || ![16..20, 20..24].into_iter().all(|range| {
            bytes.get(range).and_then(|slice| slice.try_into().ok())
                .map(u32::from_be_bytes).is_some_and(|size| (1..=256).contains(&size))
        })
    {
        return None;
    }
    Some(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}

impl LocalSettings {
    pub(crate) fn new(token: String, root: PathBuf) -> Self {
        Self {
            token,
            root,
            writes: Mutex::new(()),
        }
    }
    #[cfg(unix)]
    pub(crate) fn write_endpoint(
        &self,
        socket: &Path,
        addr: std::net::SocketAddr,
    ) -> Result<PathBuf, KernelError> {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(socket)
            .map_err(|_| invalid("Could not identify the Kernel socket"))?;
        let file = self.root.join("kernel-endpoint.json");
        write(
            &file,
            &json!({
                "version": 1,
                "wsUrl": format!("ws://{addr}/"),
                "token": self.token,
                "socketDevice": meta.dev().to_string(),
                "socketInode": meta.ino().to_string(),
            }),
        )?;
        Ok(file)
    }

    #[cfg(not(unix))]
    pub(crate) fn write_endpoint(
        &self,
        _socket: &Path,
        _addr: std::net::SocketAddr,
    ) -> Result<PathBuf, KernelError> {
        // Do not publish a legacy UDS identity descriptor with an unbound token
        // on a platform that has no UDS device/inode identity.
        Err(invalid("Legacy Unix endpoint publication is unsupported on this platform"))
    }

    pub(crate) fn accepts(&self, offered: Option<&str>) -> bool {
        let Some(header) = offered else { return false };
        let mut listed = false;
        let mut auth = false;
        for item in header.split(',').map(str::trim) {
            if item == "duya.v1" {
                listed = true;
            }
            if let Some(candidate) = item.strip_prefix("duya.auth.")
                && candidate.len() == self.token.len()
            {
                auth |= candidate
                    .bytes()
                    .zip(self.token.bytes())
                    .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                    == 0;
            }
        }
        listed && auth
    }

    pub(crate) fn dispatch(&self, op: &str, payload: Value) -> Result<Value, KernelError> {
        if !cfg!(unix) {
            return Err(invalid("Private local settings require a verified state root on this platform"));
        }
        let _guard = self
            .writes
            .lock()
            .map_err(|_| invalid("Configuration is busy"))?;
        match op {
            "config.environments.list" => environment_presets::list(&self.root),
            "config.environments.save" => environment_presets::save(&self.root, payload),
            "config.attachments.put" => attachments::put(&self.root, &payload),
            "config.attachments.get" => attachments::get(&self.root, &payload),
            "config.models.list" => self.models(),
            "config.models.save" => self.save_model(&payload),
            "config.models.save_with_api_key" => self.save_model_with_api_key(&payload),
            "config.plugins.list" => self.plugins(Self::ui_target(&payload)?),
            "config.mcp.list" => self.mcp_preferences(),
            "config.skills.list" => self.plugin_skills(),
            "config.plugins.preferences" => {
                let prefs = self.plugin_file()?;
                Ok(json!({"disabled": ids(&prefs, "disabled")?}))
            }
            "config.plugins.toggle" => self.toggle_plugin(&payload),
            "config.plugins.settings.get" => self.plugin_settings(&payload, false),
            "config.plugins.settings.save" => self.plugin_settings(&payload, true),
            "config.plugins.open" => self.open_plugin(&payload),
            _ => Err(invalid("Unknown configuration operation")),
        }
    }

    fn accounts(&self) -> Result<Vec<Value>, KernelError> {
        let raw = read_private(&self.root.join("accounts.json"), json!({}))?;
        Ok(raw.as_object().into_iter().flat_map(|o| o.values()).filter_map(|entry| {
            let meta = entry.get("meta")?;
            if entry.get("credential").is_none_or(Value::is_null) || meta["status"] == "needs_reauth" { return None; }
            let id = meta["accountId"].as_str()?;
            Some(json!({"accountId":id,"providerId":meta["providerId"].as_str()?,"label":meta["label"].as_str().unwrap_or(id), "baseUrl":meta["endpointBaseUrl"].as_str()}))
        }).collect())
    }

    fn profile_file(&self) -> Result<(Value, Vec<Value>), KernelError> {
        let value = read(&self.root.join("models.json"), json!({"profiles": []}))?;
        if let Some(entries) = value.as_array() {
            return Ok((json!({}), entries.clone()));
        }
        let entries = value
            .get("profiles")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("Invalid model preferences"))?
            .clone();
        Ok((value, entries))
    }

    fn models(&self) -> Result<Value, KernelError> {
        let (_, entries) = self.profile_file()?;
        let profiles: Vec<_> = entries
            .iter()
            .filter_map(|m| {
                Some(json!({
                    "id":m["id"].as_str()?,
                    "providerId":m["providerId"].as_str().or_else(|| m["protocol"].as_str())?,
                    "modelId":m["modelId"].as_str().or_else(|| m["upstreamModel"].as_str())?,
                    "accountId":m["accountId"].as_str(), "baseUrl":m["baseUrlOverride"].as_str(),
                    "legacy":m["accountId"].as_str().is_none(), "selectionOnly":m["selectionOnly"].as_bool().unwrap_or(false)
                }))
            })
            .collect();
        Ok(json!({
            "profiles": profiles,
            "accounts": self.accounts()?,
            "apiKeyProviders": MODEL_API_KEY_PROBES.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            "accountOnlySupported": true,
        }))
    }

    fn model_preferences(&self, input: &Value, creating_custom: bool) -> Result<Value, KernelError> {
        let id = field(input, "id")?;
        let model = field(input, "modelId")?;
        let account = field(input, "accountId")?;
        let provider = field(input, "providerId")?;
        if id.len() > 80
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return Err(invalid("Invalid model profile ID"));
        }
        if !creating_custom && !self
            .accounts()?
            .iter()
            .any(|p| p["accountId"] == account && p["providerId"] == provider)
        {
            return Err(invalid("Provider account is unavailable"));
        }
        let base = input["baseUrl"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(base) = base {
            let u = url::Url::parse(base).map_err(|_| invalid("Enter a valid HTTP(S) endpoint"))?;
            if base.len() > 2048
                || !matches!(u.scheme(), "http" | "https")
                || !u.username().is_empty()
                || u.password().is_some()
            {
                return Err(invalid("Endpoint must be HTTP(S) without credentials"));
            }
        }
        if provider == "openai-compatible" {
            let base = base.ok_or_else(|| invalid("A custom model requires a base URL"))?;
            let custom = custom_model_url(base)?;
            if !creating_custom {
                let accounts = read_private(&self.root.join("accounts.json"), json!({}))?;
                let origin = accounts[account]["meta"]["endpointOrigin"].as_str();
                if origin != Some(custom.origin().ascii_serialization().as_str()) {
                    return Err(invalid("Use a new custom configuration to change the endpoint origin"));
                }
            }
        }
        let (mut wrapper, mut models) = self.profile_file()?;
        let pos = models.iter().position(|m| m["id"] == id);
        let mut profile = match pos {
            Some(_) if creating_custom => return Err(invalid("A model profile with this ID already exists")),
            Some(i) if models[i]["accountId"].is_string() => models[i].clone(),
            Some(_) => return Err(invalid("Legacy profile is read-only; choose a new ID")),
            None => json!({}),
        };
        profile["id"] = json!(id);
        profile["providerId"] = json!(provider);
        profile["modelId"] = json!(model);
        profile["accountId"] = json!(account);
        if input["selectionOnly"].as_bool() == Some(true) && pos.is_none() {
            profile["selectionOnly"] = json!(true);
        }
        if let Some(base) = base {
            profile["baseUrlOverride"] = json!(base);
        } else if let Some(m) = profile.as_object_mut() {
            m.remove("baseUrlOverride");
        }
        if let Some(i) = pos {
            models[i] = profile;
        } else {
            models.push(profile);
        }
        wrapper["profiles"] = json!(models);
        Ok(wrapper)
    }

    fn save_model(&self, input: &Value) -> Result<Value, KernelError> {
        let preferences = self.model_preferences(input, false)?;
        write(&self.root.join("models.json"), &preferences)?;
        self.models()
    }

    fn save_model_with_api_key(&self, input: &Value) -> Result<Value, KernelError> {
        let key = model_api_key(input)?;
        let provider = match input.get("providerId") {
            Some(_) => field(input, "providerId")?,
            None => "openai-compatible",
        };
        let endpoint = if provider == "openai-compatible" {
            Some(custom_model_url(input["baseUrl"].as_str().map(str::trim).unwrap_or(""))?)
        } else if named_key_provider(provider).is_some() && input["baseUrl"].as_str().is_none_or(|url| url.trim().is_empty()) {
            None
        } else {
            return Err(invalid("Use the default endpoint for a named API key provider"));
        };
        let account_id = if endpoint.is_some() { format!("custom-{}", ulid::Ulid::new()) } else { provider.to_owned() };
        let (profile_id, preferences) = if input.get("id").is_none() && input.get("modelId").is_none() {
            (None, None)
        } else {
            let id = field(input, "id")?;
            let profiles = self.model_preferences(&json!({
                "id": id, "modelId": field(input, "modelId")?, "accountId": account_id,
                "providerId": provider, "baseUrl": endpoint.as_ref().map(url::Url::as_str),
            }), true)?;
            (Some(id), Some(profiles))
        };
        let account_path = self.root.join("accounts.json");
        let mut accounts = read_private(&account_path, json!({}))?;
        let map = accounts.as_object_mut().ok_or_else(|| invalid("Invalid provider accounts"))?;
        if map.contains_key(&account_id) {
            return Err(invalid("A provider account already exists; reopen settings and select it"));
        }
        if map.len() >= 250 {
            return Err(invalid("The provider account limit has been reached"));
        }
        let mut meta = json!({
            "accountId": account_id, "providerId": provider,
            "label": if let Some(ref endpoint) = endpoint { profile_id.unwrap_or(endpoint.host_str().unwrap_or(provider)).to_owned() } else { format!("{provider} API Key") },
            "authType": "api_key", "status": "ready",
        });
        if let Some(endpoint) = endpoint {
            meta["endpointOrigin"] = json!(endpoint.origin().ascii_serialization());
            meta["endpointBaseUrl"] = json!(endpoint.as_str());
        }
        map.insert(account_id.clone(), json!({
            "meta": meta,
            "credential": { "type": "api_key", "key": key },
        }));
        write(&account_path, &accounts)?;
        if let Some(preferences) = preferences
            && let Err(error) = write(&self.root.join("models.json"), &preferences) {
            // Remove only the newly created account. Do not replace unrelated account edits.
            if let Ok(mut latest) = read_private(&account_path, json!({}))
                && let Some(map) = latest.as_object_mut()
            {
                map.remove(&account_id);
                let _ = write(&account_path, &latest);
            }
            return Err(error);
        }
        self.models()
    }

    fn plugin_file(&self) -> Result<Value, KernelError> {
        let value = read(&self.root.join("plugins.json"), json!({}))?;
        if !value.is_object() {
            return Err(invalid("Invalid plug-in preferences"));
        }
        Ok(value)
    }

    fn ui_target(input: &Value) -> Result<&str, KernelError> {
        match input.get("target") {
            None => Ok("desktop"),
            Some(Value::String(target)) if matches!(target.as_str(), "desktop" | "web") => {
                Ok(target.as_str())
            }
            _ => Err(invalid("Invalid plug-in UI target")),
        }
    }

    fn sandbox_entry<'a>(manifest: &'a Value, target: &str) -> Option<&'a str> {
        let ui = manifest.get("contributes")?.get("ui")?;
        if ui
            .get("trustTier")
            .and_then(Value::as_str)
            .unwrap_or("sandbox-iframe")
            != "sandbox-iframe"
        {
            return None;
        }
        if let Some(targets) = ui.get("targets") {
            if !targets.as_array()?.iter().any(|t| t == target) {
                return None;
            }
        }
        ui.get("entry")?
            .as_str()
            .filter(|entry| entry.ends_with(".html"))
    }

    fn open_plugin(&self, input: &Value) -> Result<Value, KernelError> {
        let id = field(input, "id")?;
        let target = Self::ui_target(input)?;
        let bundled = input["bundled"].as_bool().unwrap_or(false);
        if !bundled && !self
            .plugins(target)?
            .as_array()
            .expect("list")
            .iter()
            .any(|p| p["id"] == id && p["enabled"] == true && p["view"] == true)
        {
            return Err(invalid("Plug-in view is not enabled"));
        }
        let plugins = self.root.join("plugins");
        let dirs = fs::read_dir(&plugins).map_err(|_| invalid("Plug-in directory unavailable"))?;
        for path in dirs
            .filter_map(Result::ok)
            .filter(|d| d.file_type().is_ok_and(|t| t.is_dir()))
            .map(|d| d.path())
        {
            let Ok(manifest) = plugin_manifest(&path) else {
                continue;
            };
            if manifest["id"] != id {
                continue;
            }
            let entry = Self::sandbox_entry(&manifest, target)
                .ok_or_else(|| invalid("Unsupported plug-in view"))?;
            let root = path
                .canonicalize()
                .map_err(|_| invalid("Invalid plug-in directory"))?;
            let mut entry_bytes = MAX_UI_ENTRY_BYTES;
            let html = plugin_ui_file(&root, entry, &mut entry_bytes)?;
            let ui = &manifest["contributes"]["ui"];
            let mut assets = serde_json::Map::new();
            let mut remaining = MAX_UI_ASSETS_BYTES;
            if let Some(declared) = ui.get("assets") {
                let declared = declared
                    .as_array()
                    .filter(|list| list.len() <= 64)
                    .ok_or_else(|| invalid("Invalid plug-in assets"))?;
                for asset in declared {
                    let name = asset
                        .as_str()
                        .ok_or_else(|| invalid("Invalid plug-in asset"))?;
                    if !matches!(
                        Path::new(name).extension().and_then(|ext| ext.to_str()),
                        Some("js" | "mjs" | "css")
                    ) {
                        return Err(invalid("Plug-in assets must be JavaScript or CSS"));
                    }
                    if !assets.contains_key(name) {
                        assets.insert(
                            name.to_owned(),
                            json!(plugin_ui_file(&root, name, &mut remaining)?),
                        );
                    }
                }
            }
            let scopes: Vec<&str> = ui["scopes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|scope| matches!(*scope, "session:own" | "agent:run" | "workspace:read"))
                .collect();
            return Ok(json!({
                "id": id, "title": manifest["name"].as_str().unwrap_or(id),
                "html": html, "entry": entry, "assets": assets, "scopes": scopes,
            }));
        }
        Err(invalid("Plug-in view was not found"))
    }

    // Only project safe identifiers and enabled state. Transports, commands and credentials stay private.
    fn mcp_preferences(&self) -> Result<Value, KernelError> {
        let config = read_private(&self.root.join("mcp.json"), json!([]))?;
        let servers = config
            .as_array()
            .or_else(|| config.get("servers").and_then(Value::as_array))
            .ok_or_else(|| invalid("Invalid MCP preferences"))?;
        let mut entries = std::collections::BTreeMap::new();
        for server in servers {
            if let Some(id) = server["id"].as_str().filter(|s| !s.is_empty() && s.len() <= 256) {
                let enabled = server["enabled"].as_bool().unwrap_or(true);
                entries.insert(id, json!({ "id": id, "enabled": enabled }));
            }
        }
        Ok(json!(entries.into_values().collect::<Vec<_>>()))
    }

    fn plugin_skills(&self) -> Result<Value, KernelError> {
        let prefs = self.plugin_file()?;
        let enabled = ids(&prefs, "enabled")?;
        let disabled = ids(&prefs, "disabled")?;
        let mut items = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut examined = 0;
        let Ok(dirs) = fs::read_dir(self.root.join("plugins")) else {
            return Ok(json!(items));
        };
        for dir in dirs.take(256).filter_map(Result::ok) {
            if !dir.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let Ok(root) = dir.path().canonicalize() else { continue };
            let Ok(manifest) = plugin_manifest(&root) else { continue };
            let Some(id) = manifest["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 256) else {
                continue;
            };
            if disabled.iter().any(|key| key == id) || (!enabled.is_empty() && !enabled.iter().any(|key| key == id)) {
                continue;
            }
            if !seen.insert(id.to_owned()) {
                continue;
            }
            let Some(declaration) = manifest["assets"]["skillsDir"].as_str() else { continue };
            let Ok(skill_root) = plugin_asset_path(&root, declaration) else { continue };
            let Ok(skills) = fs::read_dir(&skill_root) else { continue };
            for dir in skills.take(100).filter_map(Result::ok) {
                if items.len() == 100 {
                    return Ok(json!(items));
                }
                if !dir.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                if examined == 256 {
                    return Ok(json!(items));
                }
                examined += 1;
                let name = dir.file_name();
                let Some(name) = name.to_str() else { continue };
                let path = format!("{name}/SKILL.md");
                let mut budget = 64 * 1024;
                let Ok(asset) = plugin_ui_file(&skill_root, &path, &mut budget) else { continue };
                if asset.trim().is_empty() {
                    continue;
                }
                // Only expose display metadata, not the instructions or filesystem location.
                let mut lines = asset.lines();
                let mut title = name;
                let mut description = "";
                if lines.next() == Some("---") {
                    let header: Vec<_> = lines.by_ref().take(40).collect();
                    if let Some(end) = header.iter().position(|line| *line == "---") {
                        for line in &header[..end] {
                            if let Some((key, value)) = line.split_once(':') {
                                let value = value.trim().trim_matches(['"', '\'']);
                                match key.trim() {
                                    "name" if !value.is_empty() => title = value,
                                    "description" => description = value,
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                items.push(json!({
                    "id": format!("{id}/{name}"),
                    "name": title.chars().take(160).collect::<String>(),
                    "description": description.chars().take(280).collect::<String>(),
                    "plugin": manifest["name"].as_str().unwrap_or(id),
                }));
            }
        }
        Ok(json!(items))
    }

    fn plugins(&self, target: &str) -> Result<Value, KernelError> {
        let prefs = self.plugin_file()?;
        let enabled = ids(&prefs, "enabled")?;
        let disabled = ids(&prefs, "disabled")?;
        let mut items: Vec<Value> = Vec::new();
        let mut icon_budget = MAX_PLUGIN_LIST_ICON_BYTES;
        let plugins = self.root.join("plugins");
        if let Ok(dirs) = fs::read_dir(&plugins) {
            for path in dirs
                .filter_map(Result::ok)
                .filter(|d| d.file_type().is_ok_and(|t| t.is_dir()))
                .map(|d| d.path())
            {
                let Ok(m) = plugin_manifest(&path) else {
                    continue;
                };
                let Some(id) = m["id"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                else {
                    continue;
                };
                if items.iter().any(|v| v["id"] == id) {
                    continue;
                }
                let has_view = Self::sandbox_entry(&m, target).is_some();
                let mut item = json!({
                    "id": id,
                    "name": m["name"].as_str().unwrap_or(id),
                    "description": m["description"].as_str().map(|s| s.chars().take(200).collect::<String>()),
                    "view": has_view,
                    "harness": m["agent"]["harnessName"].as_str().filter(|s| !s.trim().is_empty() && s.len() <= 256),
                    "enabled": !disabled.iter().any(|p| p == id) && (enabled.is_empty() || enabled.iter().any(|p| p == id)),
                });
                // Emit optional version/protocol only when valid so existing payloads stay backward-compatible.
                if let Some(version) = m["version"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= 64)
                {
                    item["version"] = json!(version);
                }
                if let Some(protocol) = m["agent"]["protocol"]["id"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= 256)
                {
                    item["protocol"] = json!(protocol);
                }
                if has_view && icon_budget > 0
                    && let Some(src) = m["contributes"]["ui"]["icon"].as_str()
                        .and_then(|name| plugin_icon(&path, name))
                    && src.len() <= icon_budget
                {
                    icon_budget -= src.len();
                    item["iconData"] = json!(src);
                }
                items.push(item);
            }
        }
        Ok(json!(items))
    }

    // Settings are opaque to the Kernel. The trusted plug-in service validates
    // its own schema and decides which effects any saved preference can enable.
    fn plugin_settings(&self, input: &Value, save: bool) -> Result<Value, KernelError> {
        let id = field(input, "id")?;
        if id.len() > 128 || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b":._-".contains(&b)) {
            return Err(invalid("Invalid plug-in ID"));
        }
        let mut prefs = self.plugin_file()?;
        let stored = prefs.get("settings");
        if stored.is_some_and(|value| !value.is_object()) {
            return Err(invalid("Invalid plug-in settings"));
        }
        let current = stored.and_then(|map| map.get(id)).cloned()
            .unwrap_or_else(|| json!({"revision": 0, "value": {}}));
        let revision = current["revision"].as_u64()
            .filter(|rev| *rev < 9_007_199_254_740_991)
            .ok_or_else(|| invalid("Invalid plug-in settings revision"))?;
        if !current["value"].is_object() {
            return Err(invalid("Invalid plug-in settings value"));
        }
        if !save { return Ok(current); }
        if input["revision"].as_u64() != Some(revision) {
            return Err(invalid("Plug-in settings changed in another client. Reload before saving."));
        }
        let value = input.get("value").filter(|value| value.is_object())
            .ok_or_else(|| invalid("Plug-in settings must be an object"))?;
        if serde_json::to_vec(value).map_or(true, |bytes| bytes.len() > 16 * 1024) {
            return Err(invalid("Plug-in settings are too large"));
        }
        let next = json!({"revision": revision + 1, "value": value});
        if stored.is_none() { prefs["settings"] = json!({}); }
        prefs["settings"][id] = next.clone();
        if serde_json::to_vec(&prefs).map_or(true, |bytes| bytes.len() > 512 * 1024) {
            return Err(invalid("Plug-in preferences are too large"));
        }
        write(&self.root.join("plugins.json"), &prefs)?;
        Ok(next)
    }

    fn toggle_plugin(&self, input: &Value) -> Result<Value, KernelError> {
        let id = field(input, "id")?;
        if id.len() > 256 {
            return Err(invalid("Invalid plug-in ID"));
        }
        let target = Self::ui_target(input)?;
        let on = input["enabled"]
            .as_bool()
            .ok_or_else(|| invalid("Invalid plug-in preference"))?;
        let bundled = input["bundled"].as_bool().unwrap_or(false);
        if !bundled && !self
            .plugins(target)?
            .as_array()
            .expect("list")
            .iter()
            .any(|p| p["id"] == id)
        {
            return Err(invalid("Unknown plug-in"));
        }
        let mut prefs = self.plugin_file()?;
        let mut disabled = ids(&prefs, "disabled")?;
        let mut enabled = ids(&prefs, "enabled")?;
        disabled.retain(|p| p != id);
        if !on {
            disabled.push(id.into());
        }
        if on && !bundled && !enabled.is_empty() && !enabled.iter().any(|p| p == id) {
            enabled.push(id.into());
            prefs["enabled"] = json!(enabled);
        }
        prefs["disabled"] = json!(disabled);
        write(&self.root.join("plugins.json"), &prefs)?;
        self.plugins(target)
    }
}

#[cfg(all(test, unix))]
mod plugin_icon_tests {
    #[test]
    fn plugin_settings_use_revision_checks_and_preserve_other_namespaces() {
        let root = tempfile::tempdir().unwrap();
        let settings = LocalSettings::new(String::new(), root.path().to_path_buf());
        settings.dispatch("config.plugins.toggle", json!({"id":"fixture:other","enabled":false,"bundled":true})).unwrap();
        let key = json!({"id":"fixture:a"});
        assert_eq!(settings.dispatch("config.plugins.settings.get", key.clone()).unwrap()["revision"], 0);
        assert!(settings.dispatch("config.plugins.settings.save", json!({"id":"fixture:a","revision":0,"value":{"choice":"one"}})).is_ok());
        assert!(settings.dispatch("config.plugins.settings.save", json!({"id":"fixture:a","revision":0,"value":{"choice":"stale"}})).is_err());
        assert!(settings.dispatch("config.plugins.settings.save", json!({"id":"../outside","revision":0,"value":{}})).is_err());
        let reload = LocalSettings::new(String::new(), root.path().to_path_buf());
        assert_eq!(reload.dispatch("config.plugins.settings.get", key).unwrap(), json!({"revision":1,"value":{"choice":"one"}}));
        assert_eq!(reload.dispatch("config.plugins.settings.get", json!({"id":"fixture:other"})).unwrap()["value"], json!({}));
        assert_eq!(reload.dispatch("config.plugins.preferences", json!({})).unwrap()["disabled"], json!(["fixture:other"]));
    }

    use super::*;

    #[test]
    fn named_model_uses_the_tui_account_id_and_does_not_expose_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let settings = LocalSettings::new("token".into(), dir.path().to_path_buf());
        let input = json!({"id": "default", "providerId": "openai", "modelId": "gpt-5", "apiKey": "fixture-key"});
        let result = settings.dispatch("config.models.save_with_api_key", input.clone()).unwrap();
        assert_eq!(result["profiles"][0]["accountId"], "openai");
        assert_eq!(result["accounts"][0]["providerId"], "openai");
        assert!(!result.to_string().contains("fixture-key"));
        let file = read(&dir.path().join("accounts.json"), Value::Null).unwrap();
        assert_eq!(file["openai"]["credential"]["key"], "fixture-key");
        assert!(settings.dispatch("config.models.save_with_api_key", json!({
            "id": "other", "providerId": "openai", "modelId": "gpt-5", "apiKey": "rejected",
        })).is_err());
        assert!(settings.dispatch("config.models.save_with_api_key", json!({
            "id": "other", "providerId": "openai", "modelId": "gpt-5", "baseUrl": "https://example.invalid", "apiKey": "rejected",
        })).is_err());
    }

    #[tokio::test]
    async fn connection_test_sends_only_a_model_listing_request() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            let request = String::from_utf8(request).unwrap().to_lowercase();
            assert!(request.starts_with("get /v1/models http/1.1"));
            assert!(request.contains("authorization: bearer fixture-key\r\n"));
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}").await.unwrap();
        });
        let result = test_model_api_key(json!({
            "providerId": "openai-compatible", "baseUrl": format!("http://{address}/v1/"), "apiKey": "fixture-key",
        })).await.unwrap();
        assert_eq!(result["ok"], true);
        server.await.unwrap();
        assert!(test_model_api_key(json!({
            "providerId": "openai-codex", "apiKey": "fixture-key",
        })).await.is_err());
    }

    #[test]
    fn provider_connection_without_model_does_not_create_a_profile() {
        let dir = tempfile::tempdir().unwrap();
        let settings = LocalSettings::new(String::new(), dir.path().to_path_buf());
        let result = settings.dispatch("config.models.save_with_api_key", json!({
            "providerId": "openai-compatible",
            "baseUrl": "https://models.example.invalid/edge/v1",
            "apiKey": "fixture-only-key",
        })).unwrap();
        assert_eq!(result["accountOnlySupported"], true);
        assert_eq!(result["accounts"][0]["baseUrl"], "https://models.example.invalid/edge/v1");
        assert_eq!(result["profiles"], json!([]));
        assert!(!dir.path().join("models.json").exists());
        assert!(!result.to_string().contains("fixture-only-key"));
    }

    #[test]
    fn custom_model_registers_a_separate_account_and_never_returns_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let settings = LocalSettings::new(String::new(), dir.path().to_path_buf());
        let input = json!({
            "id": "personal-gateway", "modelId": "demo",
            "baseUrl": "https://models.example.invalid/v1", "apiKey": "fixture-only-key",
        });
        let result = settings.dispatch("config.models.save_with_api_key", input.clone()).unwrap();
        assert_eq!(result["profiles"][0]["providerId"], "openai-compatible");
        assert_eq!(result["profiles"][0]["baseUrl"], "https://models.example.invalid/v1");
        assert!(!result.to_string().contains("fixture-only-key"));
        assert!(settings.dispatch("config.models.save_with_api_key", input).is_err());
        let account_id = result["profiles"][0]["accountId"].as_str().unwrap();
        assert!(settings.dispatch("config.models.save", json!({
            "id": "personal-gateway", "modelId": "demo", "accountId": account_id,
            "providerId": "openai-compatible", "baseUrl": "https://another.example.invalid/v1",
        })).is_err());
        assert!(!settings.dispatch("config.models.list", json!({})).unwrap().to_string().contains("fixture-only-key"));
    }

    #[test]
    fn mcp_inventory_does_not_expose_connection_settings() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join("mcp.json"), &json!({ "servers": [
            {"id": "remote", "url": "https://example.invalid", "headers": {"Authorization": "secret"}},
            {"id": "local", "enabled": false, "command": "command"}
        ] })).unwrap();
        let settings = LocalSettings::new(String::new(), dir.path().to_path_buf());
        assert_eq!(settings.dispatch("config.mcp.list", json!({})).unwrap(), json!([
            {"id": "local", "enabled": false}, {"id": "remote", "enabled": true}
        ]));
    }

    #[test]
    fn list_exposes_only_small_rooted_png_icons_for_the_requested_target() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins").join("fixture");
        fs::create_dir_all(&root).unwrap();
        let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY4sAAAAASUVORK5CYII=").unwrap();
        fs::write(root.join("mark.png"), &png).unwrap();
        fs::write(dir.path().join("outside.png"), &png).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path().join("outside.png"), root.join("escape.png")).unwrap();
        fs::write(root.join("oversized.png"), vec![0u8; MAX_PLUGIN_ICON_BYTES as usize + 1]).unwrap();
        fs::write(root.join("fake.png"), b"not png").unwrap();

        let settings = LocalSettings::new(String::new(), dir.path().to_path_buf());
        for (icon, valid) in [
            ("mark.png", true), ("escape.png", false), ("../../outside.png", false),
            ("oversized.png", false), ("fake.png", false),
        ] {
            fs::write(root.join("duya-plugin.json"), json!({
                "id":"fixture","contributes":{"ui":{"entry":"index.html","icon":icon,"targets":["desktop"]}}
            }).to_string()).unwrap();
            let desktop = settings.plugins("desktop").unwrap();
            assert_eq!(desktop[0]["iconData"].as_str().is_some(), valid, "{icon}");
            if valid {
                assert!(desktop[0]["iconData"].as_str().unwrap().starts_with("data:image/png;base64,"));
            }
            assert!(settings.plugins("web").unwrap()[0]["iconData"].is_null());
        }
    }

    #[test]
    fn headless_harness_plugin_reports_metadata_and_respects_disabled_list() {
        let dir = tempfile::tempdir().unwrap();
        let plugin_dir = dir.path().join("plugins").join("codex-harness");
        fs::create_dir_all(&plugin_dir).unwrap();
        fs::write(
            plugin_dir.join("duya-plugin.json"),
            json!({
                "id": "fixture:codex-harness",
                "name": "Codex Harness",
                "version": "1.2.3",
                "agent": {
                    "harnessName": "codex",
                    "protocol": { "id": "duya.agent.codex.v1" }
                }
            })
            .to_string(),
        )
        .unwrap();

        let settings = LocalSettings::new(String::new(), dir.path().to_path_buf());
        let list = settings.dispatch("config.plugins.list", json!({})).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["id"], "fixture:codex-harness");
        assert_eq!(list[0]["harness"], "codex");
        assert_eq!(list[0]["protocol"], "duya.agent.codex.v1");
        assert_eq!(list[0]["version"], "1.2.3");
        assert_eq!(list[0]["view"], false);
        assert_eq!(list[0]["enabled"], true);

        fs::write(
            dir.path().join("plugins.json"),
            json!({ "disabled": ["fixture:codex-harness"] }).to_string(),
        )
        .unwrap();
        let list = settings.dispatch("config.plugins.list", json!({})).unwrap();
        assert_eq!(list[0]["enabled"], false);
    }
}


#[cfg(all(test, not(unix)))]
mod platform_gate_tests {
    use super::*;

    #[test]
    fn rejects_local_configuration_before_touching_an_unverified_root() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("never-create");
        let settings = LocalSettings::new(String::new(), root.clone());
        for op in [
            "config.models.list",
            "config.models.save_with_api_key",
            "config.mcp.list",
            "config.attachments.put",
            "config.attachments.get",
            "config.plugins.list",
        ] {
            let error = settings.dispatch(op, json!({})).unwrap_err();
            assert!(error.message.contains("verified state root"));
        }
        for operation in [attachments::put, attachments::get] {
            let error = operation(&root, &json!({})).unwrap_err();
            assert!(error.message.contains("verified state root"));
        }
        assert!(!root.exists());
    }
}
