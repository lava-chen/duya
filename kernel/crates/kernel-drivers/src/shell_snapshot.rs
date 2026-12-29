//! Credential-safe helpers for constructing and restoring shell snapshots.
//!
//! Shell snapshots persisted to disk must never capture raw secret values.
//! Sensitive environment keys are stripped from `safe_env` and recorded in
//! `brokered_keys` so an out-of-band broker can re-inject them at execution time.

use std::collections::{BTreeMap, BTreeSet};

/// Prefix for broker-injected environment variable values during snapshot restore.
pub const SNAPSHOT_BROKERED_VALUE_ENV_PREFIX: &str = "DUYA_SNAPSHOT_BROKERED_VALUE_";

/// Prefix for broker markers indicating a sensitive key must remain unset.
pub const SNAPSHOT_BROKERED_UNSET_ENV_PREFIX: &str = "DUYA_SNAPSHOT_BROKERED_UNSET_";

const SENSITIVE_ENV_KEY_PATTERNS: &[&str] = &[
    "secret",
    "token",
    "password",
    "api_key",
    "apikey",
    "auth",
    "credential",
    "private_key",
    "cookie",
];

/// Partitioned environment prepared for safe shell snapshot serialization.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PreparedSnapshotCredentials {
    /// Environment entries safe to store in a snapshot (never contains raw secrets).
    pub safe_env: BTreeMap<String, String>,
    /// Names of stripped sensitive keys for out-of-band broker re-injection.
    pub brokered_keys: BTreeSet<String>,
}

/// Returns true if `key` matches any built-in case-insensitive sensitive pattern.
pub fn is_sensitive_env_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_ENV_KEY_PATTERNS
        .iter()
        .any(|pattern| lower.contains(pattern))
}

fn is_broker_control_prefix(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.starts_with(SNAPSHOT_BROKERED_VALUE_ENV_PREFIX)
        || upper.starts_with(SNAPSHOT_BROKERED_UNSET_ENV_PREFIX)
}

/// Separates sensitive environment variables from snapshot-safe entries.
pub fn prepare_snapshot_credentials<I, K, V>(vars: I) -> PreparedSnapshotCredentials
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    prepare_snapshot_credentials_with_extra(vars, &[])
}

/// Separates built-in and caller-specified sensitive environment variables from
/// snapshot-safe entries.
///
/// Keys matching `SNAPSHOT_BROKERED_VALUE_ENV_PREFIX` or
/// `SNAPSHOT_BROKERED_UNSET_ENV_PREFIX` are dropped from `safe_env` without
/// being re-added to `brokered_keys` to prevent broker marker spoofing.
pub fn prepare_snapshot_credentials_with_extra<I, K, V>(
    vars: I,
    extra_sensitive_keys: &[&str],
) -> PreparedSnapshotCredentials
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let mut safe_env = BTreeMap::new();
    let mut brokered_keys = BTreeSet::new();

    for (raw_key, raw_value) in vars {
        let key = raw_key.into();
        let value = raw_value.into();

        if is_broker_control_prefix(&key) {
            safe_env.remove(&key);
            continue;
        }

        let is_extra = extra_sensitive_keys
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&key));
        if is_sensitive_env_key(&key) || is_extra {
            safe_env.remove(&key);
            brokered_keys.insert(key);
        } else {
            safe_env.insert(key, value);
        }
    }

    PreparedSnapshotCredentials {
        safe_env,
        brokered_keys,
    }
}

/// Expands a POSIX path using only safe, non-evaluating forms.
///
/// Supported forms:
/// - `~` and `~/...` (requires non-empty `HOME` in `env`)
/// - `$VAR`
/// - `${VAR}`
/// - `${VAR:-default}` where `default` contains no expansion or shell metacharacters
///
/// Returns `None` for empty inputs, inputs containing `$(`, `` ` ``, `;`, `|`,
/// `&`, `\n`, `\r`, or `\0`, nested or unsupported parameter expansions, `~user`
/// lookups, or unset variables without a default. Expanded values are inserted
/// literally and never re-evaluated.
pub fn expand_safe_env_path(input: &str, env: &BTreeMap<String, String>) -> Option<String> {
    if input.is_empty() || contains_forbidden_syntax(input) {
        return None;
    }

    if input == "~" {
        return env.get("HOME").filter(|home| !home.is_empty()).cloned();
    }
    if let Some(rest) = input.strip_prefix("~/") {
        let home = env.get("HOME").filter(|home| !home.is_empty())?;
        let expanded_rest = expand_segment(rest, env)?;
        let prefix = home.trim_end_matches('/');
        return Some(format!("{prefix}/{expanded_rest}"));
    }
    if input.starts_with('~') {
        return None;
    }

    expand_segment(input, env)
}

fn contains_forbidden_syntax(s: &str) -> bool {
    s.contains("$(")
        || s.bytes()
            .any(|b| matches!(b, b'`' | b';' | b'|' | b'&' | b'\n' | b'\r' | b'\0'))
}

fn is_posix_var_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_posix_var_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_valid_posix_var_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && is_posix_var_start(bytes[0])
        && bytes[1..].iter().copied().all(is_posix_var_continue)
}

fn expand_segment(input: &str, env: &BTreeMap<String, String>) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let Some(rel_dollar) = input[i..].find('$') else {
            out.push_str(&input[i..]);
            break;
        };
        let dollar_pos = i + rel_dollar;
        out.push_str(&input[i..dollar_pos]);

        let next = *bytes.get(dollar_pos + 1)?;
        if next == b'{' {
            let content_start = dollar_pos + 2;
            let rel_close = input[content_start..].find('}')?;
            let inner = &input[content_start..content_start + rel_close];

            // Reject nested expansions or stray braces inside `${...}`.
            if inner
                .bytes()
                .any(|b| matches!(b, b'$' | b'{' | b'}' | b'`'))
            {
                return None;
            }

            if let Some((name, default)) = inner.split_once(":-") {
                if !is_valid_posix_var_name(name) {
                    return None;
                }
                match env.get(name).filter(|v| !v.is_empty()) {
                    Some(val) => out.push_str(val),
                    None => out.push_str(default),
                }
            } else {
                if !is_valid_posix_var_name(inner) {
                    return None;
                }
                out.push_str(env.get(inner)?);
            }

            i = content_start + rel_close + 1;
        } else if is_posix_var_start(next) {
            let name_start = dollar_pos + 1;
            let mut end = name_start + 1;
            while end < bytes.len() && is_posix_var_continue(bytes[end]) {
                end += 1;
            }
            let name = &input[name_start..end];
            out.push_str(env.get(name)?);
            i = end;
        } else {
            return None;
        }
    }

    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|&(k, v)| (k.to_owned(), v.to_owned()))
            .collect()
    }

    #[test]
    fn partitions_sensitive_and_safe_env_keys() {
        let vars = vec![
            ("PATH", "/usr/bin:/bin"),
            ("HOME", "/home/alice"),
            ("OPENAI_API_KEY", "sk-secret-1"),
            ("github_apikey", "ghp-secret-2"),
            ("AWS_SECRET_ACCESS_KEY", "aws-secret-3"),
            ("SESSION_TOKEN", "tok-4"),
            ("DB_PASSWORD", "pw-5"),
            ("PROXY_AUTH_HEADER", "auth-6"),
            ("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/creds.json"),
            ("TLS_PRIVATE_KEY", "pem-8"),
            ("BROWSER_COOKIE", "sid-9"),
            ("CUSTOM_SENSITIVE", "custom-10"),
        ];

        let prepared = prepare_snapshot_credentials_with_extra(vars, &["custom_sensitive"]);

        assert_eq!(prepared.safe_env.len(), 2);
        assert_eq!(prepared.safe_env.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
        assert_eq!(prepared.safe_env.get("HOME").map(String::as_str), Some("/home/alice"));

        for key in [
            "OPENAI_API_KEY",
            "github_apikey",
            "AWS_SECRET_ACCESS_KEY",
            "SESSION_TOKEN",
            "DB_PASSWORD",
            "PROXY_AUTH_HEADER",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "TLS_PRIVATE_KEY",
            "BROWSER_COOKIE",
            "CUSTOM_SENSITIVE",
        ] {
            assert!(!prepared.safe_env.contains_key(key), "leaked {key}");
            assert!(prepared.brokered_keys.contains(key), "missing broker key {key}");
        }

        // Ensure no raw secret value appears anywhere in safe_env.
        for secret in [
            "sk-secret-1",
            "ghp-secret-2",
            "aws-secret-3",
            "tok-4",
            "pw-5",
            "auth-6",
            "/tmp/creds.json",
            "pem-8",
            "sid-9",
            "custom-10",
        ] {
            assert!(
                !prepared.safe_env.values().any(|v| v.contains(secret)),
                "raw secret leaked into safe_env"
            );
        }
    }

    #[test]
    fn strips_spoofed_broker_prefix_keys() {
        let vars = vec![
            (
                format!("{SNAPSHOT_BROKERED_VALUE_ENV_PREFIX}PATH"),
                "/evil/bin".to_owned(),
            ),
            (
                format!("{SNAPSHOT_BROKERED_UNSET_ENV_PREFIX}FOO"),
                "1".to_owned(),
            ),
            ("duya_snapshot_brokered_value_lower".to_owned(), "x".to_owned()),
            ("SAFE".to_owned(), "ok".to_owned()),
        ];

        let prepared = prepare_snapshot_credentials(vars);
        assert_eq!(prepared.safe_env, env_map(&[("SAFE", "ok")]));
        assert!(prepared.brokered_keys.is_empty());
    }

    #[test]
    fn default_prepare_keeps_non_sensitive_custom_keys() {
        let prepared = prepare_snapshot_credentials(vec![
            ("CUSTOM_FLAG", "true"),
            ("MY_TOKEN_NAME", "raw-token"),
        ]);
        assert_eq!(prepared.safe_env, env_map(&[("CUSTOM_FLAG", "true")]));
        assert!(prepared.brokered_keys.contains("MY_TOKEN_NAME"));
    }

    #[test]
    fn expands_supported_safe_posix_path_forms() {
        let env = env_map(&[
            ("HOME", "/home/alice"),
            ("XDG_CONFIG_HOME", "/home/alice/.config"),
            ("EMPTY_VAR", ""),
            ("APP", "duya"),
            ("LITERAL_CMD", "$(should_not_run)"),
        ]);

        assert_eq!(
            expand_safe_env_path("/usr/local/bin", &env).as_deref(),
            Some("/usr/local/bin")
        );
        assert_eq!(expand_safe_env_path("~", &env).as_deref(), Some("/home/alice"));
        assert_eq!(
            expand_safe_env_path("~/.local/bin", &env).as_deref(),
            Some("/home/alice/.local/bin")
        );
        assert_eq!(
            expand_safe_env_path("$XDG_CONFIG_HOME/${APP}/settings.toml", &env).as_deref(),
            Some("/home/alice/.config/duya/settings.toml")
        );
        assert_eq!(
            expand_safe_env_path("${MISSING:-/opt/fallback}/bin", &env).as_deref(),
            Some("/opt/fallback/bin")
        );
        assert_eq!(
            expand_safe_env_path("${EMPTY_VAR:-/opt/default}", &env).as_deref(),
            Some("/opt/default")
        );
        assert_eq!(
            expand_safe_env_path("${APP:-other}/data", &env).as_deref(),
            Some("duya/data")
        );
        // Env values are inserted literally without re-evaluation.
        assert_eq!(
            expand_safe_env_path("$LITERAL_CMD/out", &env).as_deref(),
            Some("$(should_not_run)/out")
        );
        // Root HOME should not introduce a double slash.
        let root_env = env_map(&[("HOME", "/")]);
        assert_eq!(expand_safe_env_path("~/bin", &root_env).as_deref(), Some("/bin"));
    }

    #[test]
    fn rejects_unsafe_or_unsupported_path_expressions() {
        let env = env_map(&[("HOME", "/home/alice"), ("FOO", "bar")]);

        for expr in [
            "",
            "~bob/.bashrc",
            "$(whoami)/bin",
            "${FOO:-$(id)}",
            "`id`/bin",
            "${FOO:-`id`}",
            "$FOO;rm -rf /",
            "$FOO|cat",
            "$FOO&bg",
            "$FOO\nwhoami",
            "$FOO\rwhoami",
            "$FOO\0bar",
            "${FOO:-$HOME}",
            "${FOO:-${HOME}}",
            "${FOO:+alt}",
            "${FOO:=val}",
            "${FOO:?err}",
            "${FOO#pre}",
            "${FOO/a/b}",
            "${!FOO}",
            "${UNCLOSED",
            "$UNSET/bin",
            "${UNSET}/bin",
            "$$",
            "$1/bin",
            "$",
            "${123}",
            "${BAD-NAME}",
        ] {
            assert_eq!(
                expand_safe_env_path(expr, &env),
                None,
                "expected None for {expr:?}"
            );
        }

        let no_home = BTreeMap::new();
        assert_eq!(expand_safe_env_path("~", &no_home), None);
        assert_eq!(expand_safe_env_path("~/bin", &no_home), None);

        let empty_home = env_map(&[("HOME", "")]);
        assert_eq!(expand_safe_env_path("~/bin", &empty_home), None);
    }
}
