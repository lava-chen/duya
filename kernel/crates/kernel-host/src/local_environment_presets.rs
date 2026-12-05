//! Named local session presets, separate from persisted Actor bindings.
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};

use duya_protocol::{KernelError, WorkspaceRoot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{invalid, read, write};

const MAX_PRESETS: usize = 100;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresetInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    name: String,
    roots: Vec<WorkspaceRoot>,
    cwd: String,
    #[serde(default)]
    env_vars: BTreeMap<String, String>,
}

fn path(root: &Path) -> PathBuf {
    root.join("local-environments.json")
}

fn load(root: &Path) -> Result<Vec<PresetInput>, KernelError> {
    serde_json::from_value(read(&path(root), json!([]))?)
        .map_err(|_| invalid("Invalid local environment presets"))
}

pub(super) fn list(root: &Path) -> Result<Value, KernelError> {
    Ok(json!(load(root)?))
}

fn validate(preset: &mut PresetInput) -> Result<(), KernelError> {
    preset.name = preset.name.trim().to_owned();
    if preset.name.is_empty()
        || preset.name.chars().count() > 80
        || preset.name.chars().any(char::is_control)
    {
        return Err(invalid("Enter an environment name of up to 80 characters"));
    }
    if !(1..=16).contains(&preset.roots.len()) {
        return Err(invalid("Choose between 1 and 16 folders"));
    }
    let mut seen = HashSet::new();
    for root in &preset.roots {
        if root.path.len() > 4096
            || root.path.contains(['\0', '\n', '\r'])
            || !Path::new(&root.path).is_absolute()
            || !seen.insert(root.path.as_str())
        {
            return Err(invalid("Choose distinct absolute folder paths"));
        }
    }
    if !seen.contains(preset.cwd.as_str()) {
        return Err(invalid(
            "Choose a starting folder from the selected folders",
        ));
    }
    if preset.env_vars.len() > 64
        || preset
            .env_vars
            .iter()
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>()
            > 16_384
    {
        return Err(invalid(
            "Environment variables exceed the preset size limit",
        ));
    }
    for (key, value) in &preset.env_vars {
        let bytes = key.as_bytes();
        let upper = key.to_ascii_uppercase();
        if key.len() > 128
            || !bytes
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
            || !bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
            || value.contains('\0')
            || ["DUYA_", "LD_", "DYLD_", "SSH_AUTH_SOCK"]
                .iter()
                .any(|&prefix| upper.starts_with(prefix))
            || [
                "TOKEN",
                "SECRET",
                "PASSWORD",
                "API_KEY",
                "PRIVATE_KEY",
                "ACCESS_KEY",
            ]
            .iter()
            .any(|&word| upper.contains(word))
        {
            return Err(invalid(
                "Use ordinary environment variables only; reserved names or credential-like keys are not allowed",
            ));
        }
    }
    Ok(())
}

pub(super) fn save(root: &Path, payload: Value) -> Result<Value, KernelError> {
    let mut input: PresetInput =
        serde_json::from_value(payload).map_err(|_| invalid("Invalid local environment preset"))?;
    validate(&mut input)?;
    let mut presets = load(root)?;
    match input.id.as_deref() {
        Some(id) => {
            let entry = presets
                .iter_mut()
                .find(|entry| entry.id.as_deref() == Some(id))
                .ok_or_else(|| invalid("Local environment preset was not found"))?;
            *entry = input.clone();
        }
        None => {
            if presets.len() >= MAX_PRESETS {
                return Err(invalid(
                    "The local environment preset limit has been reached",
                ));
            }
            input.id = Some(ulid::Ulid::new().to_string());
            presets.push(input.clone());
        }
    }
    write(&path(root), &json!(presets))?;
    Ok(json!(input))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_a_saved_preset_without_changing_its_identity() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save(dir.path(), json!({
            "name": "Work", "cwd": "/work",
            "roots": [{"path": "/work", "mode": "read_write"}, {"path": "/notes", "mode": "read_only"}],
            "envVars": {"NODE_ENV": "development"}
        })).unwrap();
        let mut edited = saved.clone();
        edited["name"] = json!("Work edited");
        edited["cwd"] = json!("/notes");
        assert_eq!(save(dir.path(), edited.clone()).unwrap(), edited);
        assert_eq!(list(dir.path()).unwrap(), json!([edited]));
    }

    #[test]
    fn rejects_credentials_and_start_folders_outside_the_preset() {
        let dir = tempfile::tempdir().unwrap();
        let mut input = json!({
            "name": "Work", "cwd": "/outside",
            "roots": [{"path": "/work", "mode": "read_write"}], "envVars": {}
        });
        assert!(save(dir.path(), input.clone()).is_err());
        input["cwd"] = json!("/work");
        input["envVars"] = json!({"OPENAI_API_KEY": "fixture"});
        assert!(save(dir.path(), input).is_err());
        assert_eq!(list(dir.path()).unwrap(), json!([]));
    }
}
