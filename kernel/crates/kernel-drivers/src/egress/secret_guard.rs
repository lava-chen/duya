//! Integrity and size guards for outbound secret placeholder substitution.
//!
//! Secret substitution modifies request bodies in flight. Any header that
//! transforms the wire representation (`content-encoding` other than `identity`)
//! or binds the body to a pre-computed length, checksum, digest, or trailer must
//! be rejected before placeholder replacement runs.

use std::fmt;

use reqwest::header::{self, HeaderMap};

/// Default upper bound for bounded secret substitution (64 MiB).
pub const DEFAULT_MAX_SECRET_SUBSTITUTION_BYTES: usize = 64 * 1024 * 1024;

/// Errors returned when headers or body violate secret substitution invariants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretSubstitutionGuardError {
    /// A non-identity `content-encoding` header was present.
    UnsupportedContentEncoding(String),
    /// A framing, trailer, or integrity header conflicts with body substitution.
    IntegrityHeaderPresent(String),
    /// A header inspected by the guard was not valid UTF-8.
    InvalidHeaderValue(String),
    /// The original body already exceeded `max_bytes`.
    BodyTooLarge { size: usize, max_bytes: usize },
    /// Substituting placeholders would push the body past `max_bytes`.
    ExpandedBodyTooLarge { max_bytes: usize },
    /// An empty placeholder slice was supplied.
    EmptyPlaceholder,
}

impl fmt::Display for SecretSubstitutionGuardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedContentEncoding(encoding) => {
                write!(
                    f,
                    "secret substitution rejected non-identity content-encoding: {encoding}"
                )
            }
            Self::IntegrityHeaderPresent(name) => {
                write!(
                    f,
                    "secret substitution rejected integrity-sensitive header: {name}"
                )
            }
            Self::InvalidHeaderValue(name) => {
                write!(f, "secret substitution rejected invalid header value: {name}")
            }
            Self::BodyTooLarge { size, max_bytes } => {
                write!(
                    f,
                    "secret substitution input body size {size} exceeds limit {max_bytes}"
                )
            }
            Self::ExpandedBodyTooLarge { max_bytes } => {
                write!(
                    f,
                    "secret substitution expanded body exceeds limit {max_bytes}"
                )
            }
            Self::EmptyPlaceholder => {
                f.write_str("secret substitution rejected empty placeholder")
            }
        }
    }
}

impl std::error::Error for SecretSubstitutionGuardError {}

fn is_forbidden_integrity_header(name: &str) -> bool {
    matches!(
        name,
        "trailer"
            | "x-amz-trailer"
            | "x-amz-decoded-content-length"
            | "content-md5"
            | "digest"
            | "content-digest"
            | "repr-digest"
            | "x-amz-content-sha256"
    ) || name.starts_with("x-amz-checksum-")
}

/// Validates that `headers` permit safe in-place secret placeholder substitution.
///
/// Fails closed if any `content-encoding` token is non-identity (or non-UTF-8),
/// or if any trailer, decoded-length, digest, MD5, or `x-amz-checksum-*` header
/// is present.
pub fn headers_support_secret_substitution(
    headers: &HeaderMap,
) -> Result<(), SecretSubstitutionGuardError> {
    // Inspect all occurrences so a secondary header cannot smuggle an encoding.
    for value in headers.get_all(header::CONTENT_ENCODING) {
        let raw = value
            .to_str()
            .map_err(|_| SecretSubstitutionGuardError::InvalidHeaderValue("content-encoding".into()))?;
        for token in raw.split(',') {
            let encoding = token.trim_matches(|c: char| c.is_ascii_whitespace());
            if !encoding.is_empty() && !encoding.eq_ignore_ascii_case("identity") {
                return Err(SecretSubstitutionGuardError::UnsupportedContentEncoding(
                    encoding.to_ascii_lowercase(),
                ));
            }
        }
    }

    for name in headers.keys() {
        let lower = name.as_str();
        if is_forbidden_integrity_header(lower) {
            return Err(SecretSubstitutionGuardError::IntegrityHeaderPresent(
                lower.to_owned(),
            ));
        }
    }

    Ok(())
}

/// Performs single-pass, exact placeholder substitution bounded by `max_bytes`.
///
/// Never logs placeholder or replacement bytes. When multiple placeholders match
/// at the same position, the longest match wins (ties broken by earlier entry).
/// Replacement bytes are not re-scanned, preventing double substitution.
pub fn substitute_secrets_bounded(
    body: &[u8],
    replacements: &[(&[u8], &[u8])],
    max_bytes: usize,
) -> Result<Vec<u8>, SecretSubstitutionGuardError> {
    if body.len() > max_bytes {
        return Err(SecretSubstitutionGuardError::BodyTooLarge {
            size: body.len(),
            max_bytes,
        });
    }
    for (placeholder, _) in replacements {
        if placeholder.is_empty() {
            return Err(SecretSubstitutionGuardError::EmptyPlaceholder);
        }
    }
    if body.is_empty() || replacements.is_empty() {
        return Ok(body.to_vec());
    }

    // First-byte lookup table lets non-matching spans copy in contiguous slices.
    let mut starts = [false; 256];
    for (placeholder, _) in replacements {
        starts[placeholder[0] as usize] = true;
    }

    let mut out = Vec::with_capacity(body.len());
    let mut i = 0usize;
    while i < body.len() {
        let lit_start = i;
        while i < body.len() && !starts[body[i] as usize] {
            i += 1;
        }
        if i > lit_start {
            append_bounded(&mut out, &body[lit_start..i], max_bytes)?;
        }
        if i == body.len() {
            break;
        }

        let tail = &body[i..];
        let mut best: Option<(&[u8], &[u8])> = None;
        for &(placeholder, replacement) in replacements {
            if tail.starts_with(placeholder)
                && best.is_none_or(|(prev, _)| placeholder.len() > prev.len())
            {
                best = Some((placeholder, replacement));
            }
        }

        if let Some((placeholder, replacement)) = best {
            append_bounded(&mut out, replacement, max_bytes)?;
            i += placeholder.len();
        } else {
            append_bounded(&mut out, &body[i..=i], max_bytes)?;
            i += 1;
        }
    }

    Ok(out)
}

/// Rejects integrity-sensitive headers before running bounded secret substitution.
pub fn substitute_secrets_for_headers(
    headers: &HeaderMap,
    body: &[u8],
    replacements: &[(&[u8], &[u8])],
    max_bytes: usize,
) -> Result<Vec<u8>, SecretSubstitutionGuardError> {
    headers_support_secret_substitution(headers)?;
    substitute_secrets_bounded(body, replacements, max_bytes)
}

fn append_bounded(
    out: &mut Vec<u8>,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), SecretSubstitutionGuardError> {
    let next_len = out
        .len()
        .checked_add(bytes.len())
        .ok_or(SecretSubstitutionGuardError::ExpandedBodyTooLarge { max_bytes })?;
    if next_len > max_bytes {
        return Err(SecretSubstitutionGuardError::ExpandedBodyTooLarge { max_bytes });
    }
    out.extend_from_slice(bytes);
    Ok(())
}

#[cfg(test)]
mod tests {
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

    use super::*;

    fn headers_with(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for &(k, v) in pairs {
            map.append(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        map
    }

    #[test]
    fn allows_plain_and_identity_encoded_headers() {
        let plain = headers_with(&[
            ("content-type", "application/json"),
            ("content-length", "42"),
            ("authorization", "Bearer placeholder"),
        ]);
        assert_eq!(headers_support_secret_substitution(&plain), Ok(()));

        let identity = headers_with(&[("content-encoding", "identity")]);
        assert_eq!(headers_support_secret_substitution(&identity), Ok(()));

        let multi_identity = headers_with(&[("content-encoding", "identity, IDENTITY")]);
        assert_eq!(headers_support_secret_substitution(&multi_identity), Ok(()));
    }

    #[test]
    fn rejects_non_identity_content_encoding_and_smuggled_headers() {
        for encoding in ["gzip", "br", "deflate", "zstd", "identity, gzip", "GZIP"] {
            let headers = headers_with(&[("content-encoding", encoding)]);
            assert!(matches!(
                headers_support_secret_substitution(&headers),
                Err(SecretSubstitutionGuardError::UnsupportedContentEncoding(_))
            ));
        }

        let smuggled = headers_with(&[
            ("content-encoding", "identity"),
            ("content-encoding", "br"),
        ]);
        assert_eq!(
            headers_support_secret_substitution(&smuggled),
            Err(SecretSubstitutionGuardError::UnsupportedContentEncoding(
                "br".into()
            ))
        );

        let mut invalid = HeaderMap::new();
        invalid.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_bytes(b"\xff").unwrap(),
        );
        assert_eq!(
            headers_support_secret_substitution(&invalid),
            Err(SecretSubstitutionGuardError::InvalidHeaderValue(
                "content-encoding".into()
            ))
        );
    }

    #[test]
    fn rejects_all_integrity_and_trailer_headers() {
        for name in [
            "trailer",
            "Trailer",
            "x-amz-trailer",
            "x-amz-decoded-content-length",
            "content-md5",
            "digest",
            "content-digest",
            "repr-digest",
            "x-amz-content-sha256",
            "x-amz-checksum-crc32",
            "x-amz-checksum-sha256",
            "x-amz-checksum-mode",
        ] {
            let headers = headers_with(&[(name, "value")]);
            assert_eq!(
                headers_support_secret_substitution(&headers),
                Err(SecretSubstitutionGuardError::IntegrityHeaderPresent(
                    name.to_ascii_lowercase()
                )),
                "expected rejection for header {name}"
            );
        }
    }

    #[test]
    fn substitutes_exact_placeholders_without_double_expansion() {
        let body = b"a=__KEY__ b=__KEY_LONG__ c=__KEY__";
        let out = substitute_secrets_bounded(
            body,
            &[
                (b"__KEY__", b"__KEY_LONG__"),
                (b"__KEY_LONG__", b"SECRET-2"),
            ],
            128,
        )
        .unwrap();
        assert_eq!(out, b"a=__KEY_LONG__ b=SECRET-2 c=__KEY_LONG__");
    }

    #[test]
    fn substitutes_with_first_entry_winning_same_length_tie() {
        let out = substitute_secrets_bounded(
            b"__TOK__",
            &[(b"__TOK__", b"first"), (b"__TOK__", b"second")],
            64,
        )
        .unwrap();
        assert_eq!(out, b"first");
    }

    #[test]
    fn handles_empty_body_and_empty_replacements() {
        assert_eq!(substitute_secrets_bounded(b"", &[(b"x", b"y")], 10).unwrap(), b"");
        assert_eq!(substitute_secrets_bounded(b"hello", &[], 10).unwrap(), b"hello");
        assert_eq!(
            substitute_secrets_bounded(b"hello", &[], 4),
            Err(SecretSubstitutionGuardError::BodyTooLarge {
                size: 5,
                max_bytes: 4
            })
        );
    }

    #[test]
    fn rejects_empty_placeholder_and_enforces_bounds() {
        assert_eq!(
            substitute_secrets_bounded(b"abc", &[(b"", b"x")], 10),
            Err(SecretSubstitutionGuardError::EmptyPlaceholder)
        );
        assert_eq!(
            substitute_secrets_bounded(b"abcdef", &[(b"a", b"x")], 5),
            Err(SecretSubstitutionGuardError::BodyTooLarge {
                size: 6,
                max_bytes: 5
            })
        );
        let err = substitute_secrets_bounded(b"xx", &[(b"x", b"secret-value")], 10).unwrap_err();
        assert_eq!(
            err,
            SecretSubstitutionGuardError::ExpandedBodyTooLarge { max_bytes: 10 }
        );
        // Error display must never leak replacement secret values.
        assert!(!err.to_string().contains("secret-value"));
    }

    #[test]
    fn substitute_for_headers_checks_headers_before_body() {
        let headers = headers_with(&[("content-digest", "sha-256=:abc=:")]);
        let err = substitute_secrets_for_headers(
            &headers,
            b"token=__TOK__",
            &[(b"__TOK__", b"super-secret")],
            1024,
        )
        .unwrap_err();
        assert_eq!(
            err,
            SecretSubstitutionGuardError::IntegrityHeaderPresent("content-digest".into())
        );
        assert!(!err.to_string().contains("super-secret"));

        let ok_headers = headers_with(&[("content-encoding", "identity")]);
        let out = substitute_secrets_for_headers(
            &ok_headers,
            b"token=__TOK__",
            &[(b"__TOK__", b"val")],
            1024,
        )
        .unwrap();
        assert_eq!(out, b"token=val");
    }

    #[test]
    fn handles_partial_prefix_overlap_and_boundary_size() {
        let body = b"__A__B";
        let out = substitute_secrets_bounded(body, &[(b"__A__Z", b"1"), (b"__A__", b"2")], 6)
            .unwrap();
        assert_eq!(out, b"2B");
        assert_eq!(
            substitute_secrets_bounded(b"exact", &[], 5).unwrap(),
            b"exact"
        );
        assert_eq!(
            substitute_secrets_bounded(b"x", &[(b"x", b"12345")], 5).unwrap(),
            b"12345"
        );
    }
}
