//! Positive environment forwarding policy shared by local and legacy Exec.

/// Names safe to inherit automatically. Explicit grant names never import ambient values.
pub fn baseline_env_name(key: &str) -> bool {
    matches!(
        key,
        "PATH"
            | "HOME"
            | "USER"
            | "LOGNAME"
            | "SHELL"
            | "LANG"
            | "LANGUAGE"
            | "LC_ALL"
            | "LC_CTYPE"
            | "LC_NUMERIC"
            | "LC_TIME"
            | "LC_COLLATE"
            | "LC_MONETARY"
            | "LC_MESSAGES"
            | "LC_PAPER"
            | "LC_NAME"
            | "LC_ADDRESS"
            | "LC_TELEPHONE"
            | "LC_MEASUREMENT"
            | "LC_IDENTIFICATION"
            | "TERM"
            | "COLORTERM"
            | "TZ"
    )
}

/// Explicit custom inputs require a named grant. The secondary credential guard
/// also applies there; a matching grant cannot copy an ambient secret.
pub fn explicit_env_name(key: &str, granted: Option<&[String]>) -> bool {
    let upper = key.to_ascii_uppercase();
    let credential = upper.starts_with("DUYA_")
        || upper.starts_with("AWS_")
        || matches!(
            upper.as_str(),
            "SSH_AUTH_SOCK" | "SSH_AGENT_PID" | "GPG_AGENT_INFO" | "GOOGLE_APPLICATION_CREDENTIALS"
        )
        || [
            "_KEY",
            "_TOKEN",
            "_SECRET",
            "_PASSWORD",
            "_PASSWD",
            "_CREDENTIAL",
            "_CREDENTIALS",
        ]
        .iter()
        .any(|suffix| upper.ends_with(suffix));
    if credential {
        return false;
    }
    match granted {
        Some(names) => names.iter().any(|name| name == key),
        None => baseline_env_name(key),
    }
}
