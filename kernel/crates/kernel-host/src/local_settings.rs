//! Local product configuration, exposed only to authenticated loopback clients.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use duya_protocol::{KernelError, KernelErrorCode};
use serde_json::{Value, json};
use std::os::unix::fs::OpenOptionsExt;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};


pub(crate) struct LocalSettings {
    token: String,
    root: PathBuf,
    writes: Mutex<()>,
}

fn invalid(message: &str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, message)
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

fn write(path: &Path, value: &Value) -> Result<(), KernelError> {
    let tmp = path.with_extension(format!("{}.tmp", ulid::Ulid::new()));
    let res = (|| -> std::io::Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(serde_json::to_string_pretty(value)?.as_bytes())?;
        f.sync_all()?;
        fs::rename(&tmp, path)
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
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(resolved)
        .ok()?;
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
        let _guard = self
            .writes
            .lock()
            .map_err(|_| invalid("Configuration is busy"))?;
        match op {
            "config.models.list" => self.models(),
            "config.models.save" => self.save_model(&payload),
            "config.plugins.list" => self.plugins(Self::ui_target(&payload)?),
            "config.plugins.preferences" => {
                let prefs = self.plugin_file()?;
                Ok(json!({"disabled": ids(&prefs, "disabled")?}))
            }
            "config.plugins.toggle" => self.toggle_plugin(&payload),
            "config.plugins.open" => self.open_plugin(&payload),
            _ => Err(invalid("Unknown configuration operation")),
        }
    }

    fn accounts(&self) -> Result<Vec<Value>, KernelError> {
        let raw = read(&self.root.join("accounts.json"), json!({}))?;
        Ok(raw.as_object().into_iter().flat_map(|o| o.values()).filter_map(|entry| {
            let meta = entry.get("meta")?;
            if entry.get("credential").is_none_or(Value::is_null) || meta["status"] == "needs_reauth" { return None; }
            let id = meta["accountId"].as_str()?;
            Some(json!({"accountId":id,"providerId":meta["providerId"].as_str()?,"label":meta["label"].as_str().unwrap_or(id)}))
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
                    "legacy":m["accountId"].as_str().is_none()
                }))
            })
            .collect();
        Ok(json!({"profiles":profiles,"accounts":self.accounts()?}))
    }

    fn save_model(&self, input: &Value) -> Result<Value, KernelError> {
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
        if !self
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
        let (mut wrapper, mut models) = self.profile_file()?;
        let pos = models.iter().position(|m| m["id"] == id);
        let mut profile = match pos {
            Some(i) if models[i]["accountId"].is_string() => models[i].clone(),
            Some(_) => return Err(invalid("Legacy profile is read-only; choose a new ID")),
            None => json!({}),
        };
        profile["id"] = json!(id);
        profile["providerId"] = json!(provider);
        profile["modelId"] = json!(model);
        profile["accountId"] = json!(account);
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
        write(&self.root.join("models.json"), &wrapper)?;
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
                    "enabled": !disabled.iter().any(|p| p == id) && (enabled.is_empty() || enabled.iter().any(|p| p == id)),
                });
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

#[cfg(test)]
mod plugin_icon_tests {
    use super::*;

    #[test]
    fn list_exposes_only_small_rooted_png_icons_for_the_requested_target() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins").join("fixture");
        fs::create_dir_all(&root).unwrap();
        let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY4sAAAAASUVORK5CYII=").unwrap();
        fs::write(root.join("mark.png"), &png).unwrap();
        fs::write(dir.path().join("outside.png"), &png).unwrap();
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
}
