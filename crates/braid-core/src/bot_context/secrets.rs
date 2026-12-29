//! Sensitive credential and private-key detector for Bot memory and prompt inputs.
//!
//! Runs before saving `MEMORY.md`, assembling prompts, or accepting plan items.
//! Returned [`SecretFinding`] values and tracing logs intentionally omit any matched
//! credential text or surrounding fragment so secrets can never leak into errors or logs.

use std::fmt;

use tracing::warn;

use crate::bot_context::error::{BotContextError, BotContextResult};

/// Unified placeholder substituted whenever persisted or IPC-exposed Bot text contains
/// a recognized secret or credential pattern.
pub const BOT_REDACTED_SECRET_PLACEHOLDER: &str = "[已脱敏：检测到疑似密钥片段]";

/// Category of a detected credential or private key pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SecretKind {
    /// OpenAI / Anthropic API key (`sk-...`, `sk-ant-...`, `sk-proj-...`).
    OpenAiOrAnthropicKey,
    /// GitHub personal access, OAuth, or fine-grained token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`).
    GitHubToken,
    /// AWS access key ID (`AKIA...` or `ASIA...`).
    AwsAccessKeyId,
    /// Google API key (`AIza...`).
    GoogleApiKey,
    /// Slack bot/user/app token (`xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`).
    SlackToken,
    /// PEM / OpenSSH / PGP private key block header (`-----BEGIN ... PRIVATE KEY-----`).
    PemPrivateKey,
    /// High-risk `Authorization: Bearer <token>` header carrying a non-placeholder token.
    AuthorizationBearer,
    /// Generic credential assignment such as `api_key=...`, `token=...`, `access_token=...`, or `secret_key=...`.
    GenericSecretAssignment,
}

impl fmt::Display for SecretKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let label = match self {
            Self::OpenAiOrAnthropicKey => "openai_or_anthropic_key",
            Self::GitHubToken => "github_token",
            Self::AwsAccessKeyId => "aws_access_key_id",
            Self::GoogleApiKey => "google_api_key",
            Self::SlackToken => "slack_token",
            Self::PemPrivateKey => "pem_private_key",
            Self::AuthorizationBearer => "authorization_bearer",
            Self::GenericSecretAssignment => "generic_secret_assignment",
        };
        f.write_str(label)
    }
}

/// Redacted metadata for a detected credential pattern (never stores secret content).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecretFinding {
    pub kind: SecretKind,
    /// 1-based line number where the pattern begins.
    pub line: usize,
}

/// Scans `text` for common credential, API key, private key, and bearer token patterns.
///
/// Returns findings in line order. Finding structs contain only the pattern category and
/// 1-based line number; matched text is never returned.
pub fn scan_for_secrets(text: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for (idx, line) in text.split('\n').enumerate() {
        let line_no = idx + 1;
        let clean_line = line.strip_suffix('\r').unwrap_or(line);
        scan_line(clean_line, line_no, &mut findings);
    }
    findings
}

/// Replaces `text` with [`BOT_REDACTED_SECRET_PLACEHOLDER`] if any recognized secret
/// pattern is detected; otherwise returns `text` verbatim.
pub fn sanitize_secret_text(text: &str) -> String {
    if scan_for_secrets(text).is_empty() {
        text.to_owned()
    } else {
        BOT_REDACTED_SECRET_PLACEHOLDER.to_owned()
    }
}

/// Optional wrapper around [`sanitize_secret_text`].
pub fn sanitize_optional_secret_text(text: Option<&str>) -> Option<String> {
    text.map(sanitize_secret_text)
}

/// Fails with [`BotContextError::SecretDetected`] if `text` contains any recognized secret pattern.
///
/// Logs only `location`, `kind`, and `line` via `tracing::warn!` — never raw text or excerpts.
pub fn ensure_no_secrets(text: &str, location: &'static str) -> BotContextResult<()> {
    if let Some(finding) = scan_for_secrets(text).into_iter().next() {
        warn!(
            location = location,
            secret_kind = %finding.kind,
            line = finding.line,
            "Rejected Bot text containing potential credential"
        );
        return Err(BotContextError::SecretDetected {
            location,
            kind: finding.kind,
        });
    }
    Ok(())
}

fn scan_line(line: &str, line_no: usize, out: &mut Vec<SecretFinding>) {
    let bytes = line.as_bytes();
    let len = bytes.len();

    if contains_pem_private_key_header(line) {
        out.push(SecretFinding {
            kind: SecretKind::PemPrivateKey,
            line: line_no,
        });
    }

    if contains_authorization_bearer(line) {
        out.push(SecretFinding {
            kind: SecretKind::AuthorizationBearer,
            line: line_no,
        });
    }

    let mut i = 0;
    while i < len {
        // Only check prefix-based tokens at clean token boundaries.
        if !is_token_start_boundary(bytes, i) {
            i += 1;
            continue;
        }

        if let Some((kind, consumed)) = match_prefixed_secret(bytes, i) {
            out.push(SecretFinding {
                kind,
                line: line_no,
            });
            i += consumed;
            continue;
        }

        i += 1;
    }

    if contains_generic_secret_assignment(line) {
        out.push(SecretFinding {
            kind: SecretKind::GenericSecretAssignment,
            line: line_no,
        });
    }
}

fn is_token_start_boundary(bytes: &[u8], pos: usize) -> bool {
    if pos == 0 {
        return true;
    }
    let prev = bytes[pos - 1];
    !(prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'-')
}

fn is_token_end_boundary(bytes: &[u8], pos: usize) -> bool {
    if pos >= bytes.len() {
        return true;
    }
    let next = bytes[pos];
    !(next.is_ascii_alphanumeric() || next == b'_')
}

fn match_prefixed_secret(bytes: &[u8], start: usize) -> Option<(SecretKind, usize)> {
    let tail = &bytes[start..];

    // 1. OpenAI / Anthropic keys: `sk-ant-...`, `sk-proj-...`, `sk-...` (>= 16 token chars after `sk-`).
    if tail.starts_with(b"sk-") {
        let rest_start = start + 3;
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
        });
        if run >= 16 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::OpenAiOrAnthropicKey, 3 + run));
        }
    }

    // 2. GitHub fine-grained PAT: `github_pat_` + >= 20 `[A-Za-z0-9_]`.
    if tail.starts_with(b"github_pat_") {
        let rest_start = start + b"github_pat_".len();
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_alphanumeric() || b == b'_'
        });
        if run >= 20 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::GitHubToken, b"github_pat_".len() + run));
        }
    }

    // 3. GitHub classic / OAuth / App tokens: `gh[pousr]_` + >= 20 `[A-Za-z0-9_]`.
    if tail.len() >= 4
        && tail[0] == b'g'
        && tail[1] == b'h'
        && matches!(tail[2], b'p' | b'o' | b'u' | b's' | b'r')
        && tail[3] == b'_'
    {
        let rest_start = start + 4;
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_alphanumeric() || b == b'_'
        });
        if run >= 20 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::GitHubToken, 4 + run));
        }
    }

    // 4. AWS Access Key ID: `AKIA` or `ASIA` + exactly 16 `[0-9A-Z]`.
    if tail.starts_with(b"AKIA") || tail.starts_with(b"ASIA") {
        let rest_start = start + 4;
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_uppercase() || b.is_ascii_digit()
        });
        if run == 16 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::AwsAccessKeyId, 4 + run));
        }
    }

    // 5. Google API key: `AIza` + >= 20 `[0-9A-Za-z_-]`.
    if tail.starts_with(b"AIza") {
        let rest_start = start + 4;
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
        });
        if run >= 20 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::GoogleApiKey, 4 + run));
        }
    }

    // 6. Slack tokens: `xox[baprs]-` + >= 10 `[A-Za-z0-9-]`.
    if tail.len() >= 5
        && tail[0] == b'x'
        && tail[1] == b'o'
        && tail[2] == b'x'
        && matches!(tail[3], b'b' | b'a' | b'p' | b'r' | b's')
        && tail[4] == b'-'
    {
        let rest_start = start + 5;
        let run = count_while(bytes, rest_start, |b| {
            b.is_ascii_alphanumeric() || b == b'-'
        });
        if run >= 10 && is_token_end_boundary(bytes, rest_start + run) {
            return Some((SecretKind::SlackToken, 5 + run));
        }
    }

    None
}

fn contains_pem_private_key_header(line: &str) -> bool {
    const BEGIN: &str = "-----BEGIN ";
    const END_KEY: &str = "PRIVATE KEY-----";
    const END_PGP: &str = "PRIVATE KEY BLOCK-----";

    let mut offset = 0;
    while let Some(rel) = line[offset..].find(BEGIN) {
        let after_begin = offset + rel + BEGIN.len();
        let rest = &line[after_begin..];
        for suffix in [END_KEY, END_PGP] {
            if let Some(end_rel) = rest.find(suffix) {
                let label = &rest[..end_rel];
                if label.len() <= 40
                    && label.bytes().all(|b| {
                        b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ' || b == b'-'
                    })
                {
                    return true;
                }
            }
        }
        offset = after_begin;
    }
    false
}

fn contains_authorization_bearer(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let orig_bytes = line.as_bytes();
    const NEEDLE: &str = "authorization";

    let mut offset = 0;
    while let Some(rel) = lower[offset..].find(NEEDLE) {
        let start = offset + rel;
        let end_auth = start + NEEDLE.len();
        offset = end_auth;

        if start > 0
            && (lower_bytes[start - 1].is_ascii_alphanumeric() || lower_bytes[start - 1] == b'_')
        {
            continue;
        }

        let mut i = end_auth;
        if i < lower_bytes.len() && matches!(lower_bytes[i], b'"' | b'\'') {
            i += 1;
        }
        i = skip_hspaces(lower_bytes, i);
        if i >= lower_bytes.len() || lower_bytes[i] != b':' {
            continue;
        }
        i = skip_hspaces(lower_bytes, i + 1);
        if i < lower_bytes.len() && matches!(lower_bytes[i], b'"' | b'\'') {
            i += 1;
        }
        if !lower[i..].starts_with("bearer") {
            continue;
        }
        i += "bearer".len();
        let after_bearer = i;
        i = skip_hspaces(lower_bytes, i);
        if i == after_bearer || i >= orig_bytes.len() {
            continue;
        }

        let token_start = i;
        let token_len = count_while(orig_bytes, token_start, is_bearer_token_byte);
        if token_len < 16 {
            continue;
        }

        let token = &line[token_start..token_start + token_len];
        if !is_obvious_placeholder_token(token) {
            return true;
        }
    }
    false
}

fn skip_hspaces(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t') {
        idx += 1;
    }
    idx
}

fn is_bearer_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
}

fn is_obvious_placeholder_token(token: &str) -> bool {
    let upper = token.to_ascii_uppercase();
    if upper.starts_with("YOUR_")
        || upper.starts_with("EXAMPLE_")
        || upper.starts_with("PLACEHOLDER_")
        || upper.starts_with("DUMMY_")
        || upper.starts_with("CHANGEME")
        || upper.starts_with("REPLACE_ME")
        || upper.starts_with("REDACTED")
    {
        return true;
    }
    let bytes = token.as_bytes();
    bytes
        .first()
        .is_some_and(|first| bytes.iter().all(|b| b == first))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SecretKeyStrength {
    Strong,
    AmbiguousToken,
}

fn contains_generic_secret_assignment(line: &str) -> bool {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if !is_key_ident_start(bytes, i) {
            i += 1;
            continue;
        }

        let key_start = i;
        let key_len = count_while(bytes, key_start, is_key_ident_byte);
        let key_end = key_start + key_len;
        i = key_end;

        let key_quoted = key_start > 0 && matches!(bytes[key_start - 1], b'"' | b'\'');
        let raw_key = &line[key_start..key_end];
        let Some(key_strength) = classify_secret_assignment_key(raw_key) else {
            continue;
        };

        let mut j = key_end;
        if j < len && matches!(bytes[j], b'"' | b'\'') {
            j += 1;
        }
        j = skip_hspaces(bytes, j);
        if j >= len || !matches!(bytes[j], b'=' | b':') {
            continue;
        }
        let sep = bytes[j];
        j = skip_hspaces(bytes, j + 1);

        let mut val_quoted = false;
        if j < len && matches!(bytes[j], b'"' | b'\'') {
            val_quoted = true;
            j += 1;
        }
        if j >= len {
            continue;
        }

        let val_start = j;
        let val_len = count_while(bytes, val_start, is_bearer_token_byte);
        if val_len < 16 {
            continue;
        }
        let val = &line[val_start..val_start + val_len];

        // Skip values already covered by specific prefixed secret matchers so primary findings
        // retain their exact provider-specific `SecretKind`.
        if match_prefixed_secret(val.as_bytes(), 0).is_some() {
            continue;
        }

        let require_digit = sep == b':'
            && key_strength == SecretKeyStrength::AmbiguousToken
            && !key_quoted
            && !val_quoted;
        if is_probable_generic_secret_value(val, val_quoted, require_digit) {
            return true;
        }
    }

    false
}

fn is_key_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_key_ident_start(bytes: &[u8], pos: usize) -> bool {
    is_key_ident_byte(bytes[pos]) && (pos == 0 || !is_key_ident_byte(bytes[pos - 1]))
}

fn matches_key_suffix(normalized: &str, suffix: &str) -> bool {
    normalized == suffix
        || normalized
            .strip_suffix(suffix)
            .is_some_and(|prefix| prefix.ends_with('_'))
}

fn classify_secret_assignment_key(raw_key: &str) -> Option<SecretKeyStrength> {
    if raw_key.len() > 64 {
        return None;
    }
    let normalized: String = raw_key
        .bytes()
        .map(|b| {
            if b == b'-' {
                '_'
            } else {
                (b as char).to_ascii_lowercase()
            }
        })
        .collect();

    const EXCLUDED_TOKEN_KEYS: &[&str] = &[
        "page_token",
        "next_page_token",
        "prev_page_token",
        "continuation_token",
        "sync_token",
        "cancellation_token",
        "cancel_token",
        "max_token",
        "input_token",
        "output_token",
        "cached_token",
        "reasoning_token",
        "total_token",
        "daily_token",
    ];
    if EXCLUDED_TOKEN_KEYS
        .iter()
        .any(|ex| matches_key_suffix(&normalized, ex))
    {
        return None;
    }

    if normalized == "token" {
        return Some(SecretKeyStrength::AmbiguousToken);
    }

    const STRONG_SUFFIXES: &[&str] = &[
        "api_key",
        "apikey",
        "access_token",
        "auth_token",
        "api_token",
        "bearer_token",
        "refresh_token",
        "session_token",
        "secret_token",
        "bot_token",
        "oauth_token",
        "private_token",
        "personal_access_token",
        "secret_key",
        "client_secret",
        "api_secret",
        "app_secret",
        "private_key",
        "signing_secret",
        "webhook_secret",
        "access_secret",
        "secret_access_key",
    ];
    if STRONG_SUFFIXES
        .iter()
        .any(|suffix| matches_key_suffix(&normalized, suffix))
    {
        return Some(SecretKeyStrength::Strong);
    }

    None
}

fn is_probable_generic_secret_value(val: &str, val_quoted: bool, require_digit: bool) -> bool {
    if val.len() < 16 || is_obvious_placeholder_token(val) {
        return false;
    }
    if !val.bytes().any(|b| b.is_ascii_alphanumeric()) {
        return false;
    }

    let lower = val.to_ascii_lowercase();
    if lower.starts_with("process.env.")
        || lower.starts_with("os.environ")
        || lower.starts_with("import.meta.")
        || lower.starts_with("std.env.")
        || lower.starts_with("env.")
        || (!val_quoted && is_plain_dotted_code_path(val))
    {
        return false;
    }

    if require_digit && !val.bytes().any(|b| b.is_ascii_digit()) {
        return false;
    }

    true
}

fn is_plain_dotted_code_path(val: &str) -> bool {
    val.contains('.')
        && !val.bytes().any(|b| b.is_ascii_digit())
        && val
            .split('.')
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
}

fn count_while(bytes: &[u8], start: usize, pred: impl Fn(u8) -> bool) -> usize {
    let mut len = 0;
    while start + len < bytes.len() && pred(bytes[start + len]) {
        len += 1;
    }
    len
}
