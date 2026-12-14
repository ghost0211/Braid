//! Dual-engine speech-to-text transcription and readiness probing (`openaiApi` + `whisperCli`).
//!
//! Security invariants:
//! - API keys are read exclusively from the user-specified environment variable at runtime,
//!   never persisted, and never echoed in IPC responses, errors, or tracing logs.
//! - Audio payloads are strictly validated for Base64 syntax, <= 25 MiB decoded size, and
//!   `RIFF....WAVE` header magic before touching network or disk.
//! - Offline `whisper-cli` invokes the binary via argument array (no shell), hides the console
//!   window on Windows (`CREATE_NO_WINDOW`), enforces a bounded timeout, and unconditionally
//!   removes its temporary WAV file via an RAII `Drop` guard.

use std::ffi::{OsStr, OsString};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use braid_protocol::{
    VoiceConfig, VoiceEngine, VoiceProbeResult, VoiceTranscribeInput, VoiceTranscribeResult,
};
use reqwest::Client;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tracing::{debug, warn};
use ulid::Ulid;

use crate::error::{BraidError, Result};

/// Maximum permitted decoded WAV size (25 MiB, matching OpenAI Whisper API limit).
pub const MAX_AUDIO_WAV_BYTES: usize = 25 * 1024 * 1024;
/// HTTP timeout for OpenAI-compatible transcription calls.
pub const HTTP_TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(120);
/// Execution timeout for local `whisper-cli` subprocesses.
pub const WHISPER_CLI_TIMEOUT: Duration = Duration::from_secs(120);

const MAX_ERROR_BODY_CHARS: usize = 320;
const MAX_LANGUAGE_LEN: usize = 16;
const MAX_PROCESS_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Stable error codes returned across IPC for voice operations.
pub const CODE_VOICE_DISABLED: &str = "voice_disabled";
pub const CODE_VOICE_INVALID_CONFIG: &str = "voice_invalid_config";
pub const CODE_VOICE_INVALID_AUDIO: &str = "voice_invalid_audio";
pub const CODE_VOICE_MISSING_API_KEY: &str = "voice_missing_api_key";
pub const CODE_VOICE_API_ERROR: &str = "voice_api_error";
pub const CODE_VOICE_WHISPER_UNAVAILABLE: &str = "voice_whisper_unavailable";
pub const CODE_VOICE_WHISPER_FAILED: &str = "voice_whisper_failed";

static HTTP: LazyLock<std::result::Result<Client, reqwest::Error>> = LazyLock::new(|| {
    #[allow(
        deprecated,
        reason = "Use the same locked TLS crypto provider as Tauri's updater"
    )]
    let _ = rustls::crypto::ring::default_provider().install_default();
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(HTTP_TRANSCRIBE_TIMEOUT)
        .user_agent(concat!("Braid/", env!("CARGO_PKG_VERSION")))
        .build()
});

/// Returns `true` when `name` matches `[A-Za-z_][A-Za-z0-9_]*`.
pub fn is_valid_env_var_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    rest.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// Validates an OpenAI-compatible base URL: strictly `http://` or `https://`,
/// no control characters, no embedded whitespace, no userinfo credentials, and valid authority.
pub fn validate_api_base_url(raw: &str) -> Result<String> {
    if raw.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not contain control characters",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not be empty",
        ));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not contain whitespace",
        ));
    }

    let (scheme, rest) = if let Some(after) = strip_prefix_ascii_ci(trimmed, "https://") {
        ("https://", after)
    } else if let Some(after) = strip_prefix_ascii_ci(trimmed, "http://") {
        ("http://", after)
    } else {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must start with http:// or https://",
        ));
    };

    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl is missing a host name",
        ));
    }
    if authority.contains('@') {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not embed credentials; configure apiKeyEnv instead",
        ));
    }
    validate_authority(authority)?;

    // Reject query/fragment on base URL so endpoint joining stays unambiguous.
    let remainder = &rest[authority_end..];
    if remainder.contains('?') || remainder.contains('#') {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not contain query parameters or fragments",
        ));
    }

    Ok(format!("{scheme}{rest}"))
}

fn validate_authority(authority: &str) -> Result<()> {
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let Some(close) = bracketed.find(']') else {
            return Err(BraidError::new(
                CODE_VOICE_INVALID_CONFIG,
                "apiBaseUrl contains an unclosed IPv6 host bracket",
            ));
        };
        let host = &bracketed[..close];
        let tail = &bracketed[close + 1..];
        let port = if tail.is_empty() {
            None
        } else if let Some(p) = tail.strip_prefix(':') {
            Some(p)
        } else {
            return Err(BraidError::new(
                CODE_VOICE_INVALID_CONFIG,
                "apiBaseUrl contains invalid characters after IPv6 host",
            ));
        };
        (host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return Err(BraidError::new(
                CODE_VOICE_INVALID_CONFIG,
                "apiBaseUrl IPv6 addresses must be enclosed in brackets",
            ));
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    if host.is_empty() {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl is missing a host name",
        ));
    }
    if let Some(port_str) = port
        && (port_str.is_empty() || port_str.parse::<u16>().is_err())
    {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl contains an invalid port number",
        ));
    }
    Ok(())
}

fn strip_prefix_ascii_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() < prefix.len() {
        return None;
    }
    let head = text.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        text.get(prefix.len()..)
    } else {
        None
    }
}

/// Resolves the concrete `/audio/transcriptions` POST URL from a validated base URL.
pub fn build_transcriptions_url(api_base_url: &str) -> Result<String> {
    let valid = validate_api_base_url(api_base_url)?;
    let trimmed = valid.trim_end_matches('/');
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let path = after_scheme
        .find('/')
        .map(|idx| &after_scheme[idx..])
        .unwrap_or("");

    if path.to_ascii_lowercase().ends_with("/audio/transcriptions") {
        Ok(trimmed.to_owned())
    } else if path.is_empty() {
        Ok(format!("{trimmed}/v1/audio/transcriptions"))
    } else {
        Ok(format!("{trimmed}/audio/transcriptions"))
    }
}

/// Validates an optional language code (`[A-Za-z][A-Za-z0-9_-]*`, length <= 16).
pub fn validate_language(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "language must not contain control characters",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_LANGUAGE_LEN {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "language code is too long",
        ));
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphabetic()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
    {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "language must start with a letter and contain only ASCII letters, digits, '-' or '_'",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

fn validate_optional_path(raw: Option<&str>, field_name: &str) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            format!("{field_name} must not contain control characters"),
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_owned()))
    }
}

/// Normalizes and validates a [`VoiceConfig`] before saving or using it.
pub fn normalize_and_validate_config(config: VoiceConfig) -> Result<VoiceConfig> {
    if config.api_base_url.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiBaseUrl must not contain control characters",
        ));
    }
    if config.api_model.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiModel must not contain control characters",
        ));
    }
    if config.api_key_env.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiKeyEnv must not contain control characters",
        ));
    }

    let raw_url = config.api_base_url.trim();
    let api_base_url = if config.engine == VoiceEngine::OpenaiApi || !raw_url.is_empty() {
        validate_api_base_url(raw_url)?
    } else {
        String::new()
    };

    let api_model = config.api_model.trim().to_owned();
    if config.engine == VoiceEngine::OpenaiApi && api_model.is_empty() {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiModel must not be empty when using the OpenAI-compatible API engine",
        ));
    }

    let api_key_env = config.api_key_env.trim().to_owned();
    // Never echo `api_key_env` in errors in case the user accidentally pasted a raw secret key.
    if !api_key_env.is_empty() && !is_valid_env_var_name(&api_key_env) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_CONFIG,
            "apiKeyEnv must be a valid environment variable name matching [A-Za-z_][A-Za-z0-9_]* (do not paste a raw API key)",
        ));
    }

    let language = validate_language(config.language.as_deref())?;
    let whisper_cli_path =
        validate_optional_path(config.whisper_cli_path.as_deref(), "whisperCliPath")?;
    let whisper_model_path =
        validate_optional_path(config.whisper_model_path.as_deref(), "whisperModelPath")?;

    Ok(VoiceConfig {
        enabled: config.enabled,
        engine: config.engine,
        api_base_url,
        api_model,
        api_key_env,
        language,
        whisper_cli_path,
        whisper_model_path,
    })
}

/// Pure-Rust RFC 4648 Base64 decoder with strict pre-allocation size ceiling.
pub fn decode_base64_bounded(input: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let mut cleaned_len: usize = 0;
    let mut last_two = [0u8; 2];

    for &b in input.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        cleaned_len += 1;
        last_two[0] = last_two[1];
        last_two[1] = b;
    }

    if cleaned_len == 0 {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            "Audio payload is empty",
        ));
    }
    if !cleaned_len.is_multiple_of(4) {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            "Audio payload is not valid Base64 (invalid length)",
        ));
    }

    let padding = match last_two {
        [b'=', b'='] => 2usize,
        [_, b'='] => 1usize,
        _ => 0usize,
    };
    let expected_len = (cleaned_len / 4) * 3 - padding;
    if expected_len > max_bytes {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            format!(
                "Audio payload ({expected_len} bytes) exceeds maximum allowed size of {} MiB",
                max_bytes / (1024 * 1024)
            ),
        ));
    }

    let mut out = Vec::with_capacity(expected_len);
    let mut quad = [0u8; 4];
    let mut q_idx = 0usize;
    let mut seen_padding = false;

    for &b in input.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        quad[q_idx] = b;
        q_idx += 1;
        if q_idx == 4 {
            if seen_padding {
                return Err(BraidError::new(
                    CODE_VOICE_INVALID_AUDIO,
                    "Audio payload contains non-trailing Base64 padding",
                ));
            }
            let a = decode_b64_digit(quad[0])?;
            let b_val = decode_b64_digit(quad[1])?;
            let c_pad = quad[2] == b'=';
            let d_pad = quad[3] == b'=';

            if c_pad && !d_pad {
                return Err(BraidError::new(
                    CODE_VOICE_INVALID_AUDIO,
                    "Audio payload has malformed Base64 padding",
                ));
            }

            out.push((a << 2) | (b_val >> 4));
            if !c_pad {
                let c = decode_b64_digit(quad[2])?;
                out.push(((b_val & 0x0f) << 4) | (c >> 2));
                if !d_pad {
                    let d = decode_b64_digit(quad[3])?;
                    out.push(((c & 0x03) << 6) | d);
                } else {
                    seen_padding = true;
                }
            } else {
                seen_padding = true;
            }
            q_idx = 0;
        }
    }

    if out.len() > max_bytes {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            format!(
                "Audio payload exceeds maximum allowed size of {} MiB",
                max_bytes / (1024 * 1024)
            ),
        ));
    }
    Ok(out)
}

#[inline]
fn decode_b64_digit(byte: u8) -> Result<u8> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            "Audio payload contains invalid Base64 characters",
        )),
    }
}

/// Decodes `audio_wav_base64` and verifies size <= 25 MiB and `RIFF....WAVE` header magic.
pub fn decode_and_validate_wav(audio_wav_base64: &str) -> Result<Vec<u8>> {
    let bytes = decode_base64_bounded(audio_wav_base64, MAX_AUDIO_WAV_BYTES)?;
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(BraidError::new(
            CODE_VOICE_INVALID_AUDIO,
            "Audio payload is not a valid WAV file (expected RIFF....WAVE header)",
        ));
    }
    Ok(bytes)
}

/// Constructs an RFC 7578 `multipart/form-data` payload for `/v1/audio/transcriptions`.
pub fn build_multipart_form(
    wav_bytes: &[u8],
    model: &str,
    language: Option<&str>,
    prompt: Option<&str>,
) -> (String, Vec<u8>) {
    let boundary = format!("----BraidVoice{}", Ulid::generate());
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);

    append_file_part(
        &mut body,
        &boundary,
        "file",
        "audio.wav",
        "audio/wav",
        wav_bytes,
    );
    append_text_part(&mut body, &boundary, "model", model);
    append_text_part(&mut body, &boundary, "response_format", "json");
    if let Some(lang) = language {
        append_text_part(&mut body, &boundary, "language", lang);
    }
    if let Some(hint) = prompt.map(str::trim).filter(|text| !text.is_empty()) {
        append_text_part(&mut body, &boundary, "prompt", hint);
    }

    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"--\r\n");

    (boundary, body)
}

fn append_text_part(buf: &mut Vec<u8>, boundary: &str, name: &str, value: &str) {
    buf.extend_from_slice(b"--");
    buf.extend_from_slice(boundary.as_bytes());
    buf.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"");
    buf.extend_from_slice(name.as_bytes());
    buf.extend_from_slice(b"\"\r\n\r\n");
    buf.extend_from_slice(value.as_bytes());
    buf.extend_from_slice(b"\r\n");
}

fn append_file_part(
    buf: &mut Vec<u8>,
    boundary: &str,
    name: &str,
    filename: &str,
    content_type: &str,
    data: &[u8],
) {
    buf.extend_from_slice(b"--");
    buf.extend_from_slice(boundary.as_bytes());
    buf.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"");
    buf.extend_from_slice(name.as_bytes());
    buf.extend_from_slice(b"\"; filename=\"");
    buf.extend_from_slice(filename.as_bytes());
    buf.extend_from_slice(b"\"\r\nContent-Type: ");
    buf.extend_from_slice(content_type.as_bytes());
    buf.extend_from_slice(b"\r\n\r\n");
    buf.extend_from_slice(data);
    buf.extend_from_slice(b"\r\n");
}

fn redact_secret(text: &str, secret: Option<&str>) -> String {
    match secret.filter(|value| !value.is_empty()) {
        Some(secret_val) => text.replace(secret_val, "[REDACTED]"),
        None => text.to_owned(),
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

/// Resolves the `whisper-cli` executable either from an explicit path or from `PATH`.
pub fn resolve_whisper_cli(
    configured_path: Option<&str>,
    path_env: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(raw) = configured_path.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if candidate.is_absolute() || raw.contains('/') || raw.contains('\\') {
            return candidate.is_file().then_some(candidate);
        }
        return find_in_path(raw, path_env);
    }
    find_in_path("whisper-cli", path_env)
}

fn find_in_path(program: &str, path_env: Option<&OsStr>) -> Option<PathBuf> {
    let path_var = path_env?;
    let candidates = executable_candidates(program);
    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in &candidates {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

fn executable_candidates(program: &str) -> Vec<OsString> {
    #[cfg(windows)]
    {
        let has_ext = Path::new(program).extension().is_some();
        if has_ext {
            vec![OsString::from(program)]
        } else {
            vec![
                OsString::from(format!("{program}.exe")),
                OsString::from(format!("{program}.cmd")),
                OsString::from(format!("{program}.bat")),
                OsString::from(program),
            ]
        }
    }
    #[cfg(not(windows))]
    {
        vec![OsString::from(program)]
    }
}

/// RAII temporary WAV file guard that unconditionally removes the file on drop.
struct TempAudioFile {
    path: PathBuf,
}

impl TempAudioFile {
    fn create(wav_bytes: &[u8]) -> Result<Self> {
        let path = std::env::temp_dir().join(format!("braid-voice-{}.wav", Ulid::generate()));
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to create temporary audio file: {err}"),
                )
            })?;
        // Wrap in guard before writing so partial writes are still cleaned up on error.
        let guard = Self { path };
        file.write_all(wav_bytes).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to write temporary audio file: {err}"),
            )
        })?;
        file.flush().map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to flush temporary audio file: {err}"),
            )
        })?;
        drop(file);
        Ok(guard)
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempAudioFile {
    fn drop(&mut self) {
        if let Err(err) = std::fs::remove_file(&self.path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            warn!(
                path = %self.path.display(),
                error = %err,
                "Failed to remove temporary voice audio file"
            );
        }
    }
}

/// Probes whether the configured voice engine is ready using the host process environment.
pub fn probe_voice(config: &VoiceConfig) -> VoiceProbeResult {
    let path_env = std::env::var_os("PATH");
    probe_voice_with(config, |name| std::env::var(name).ok(), path_env.as_deref())
}

/// Probes voice readiness with injectable environment lookup and `PATH` for deterministic testing.
pub fn probe_voice_with<F>(
    config: &VoiceConfig,
    env_lookup: F,
    path_env: Option<&OsStr>,
) -> VoiceProbeResult
where
    F: Fn(&str) -> Option<String>,
{
    let normalized = match normalize_and_validate_config(config.clone()) {
        Ok(cfg) => cfg,
        Err(err) => {
            return VoiceProbeResult {
                ready: false,
                engine: config.engine,
                summary: err.message,
                resolved_executable: None,
                api_key_env_set: false,
                model_exists: false,
                detail: None,
            };
        }
    };

    match normalized.engine {
        VoiceEngine::OpenaiApi => {
            let endpoint = match build_transcriptions_url(&normalized.api_base_url) {
                Ok(url) => url,
                Err(err) => {
                    return VoiceProbeResult {
                        ready: false,
                        engine: VoiceEngine::OpenaiApi,
                        summary: err.message,
                        resolved_executable: None,
                        api_key_env_set: false,
                        model_exists: false,
                        detail: None,
                    };
                }
            };

            if normalized.api_key_env.is_empty() {
                return VoiceProbeResult {
                    ready: true,
                    engine: VoiceEngine::OpenaiApi,
                    summary: format!(
                        "Ready ({}, unauthenticated local endpoint)",
                        normalized.api_model
                    ),
                    resolved_executable: None,
                    api_key_env_set: false,
                    model_exists: false,
                    detail: Some(endpoint),
                };
            }

            let key_set = env_lookup(&normalized.api_key_env)
                .map(|val| !val.trim().is_empty())
                .unwrap_or(false);

            if key_set {
                VoiceProbeResult {
                    ready: true,
                    engine: VoiceEngine::OpenaiApi,
                    summary: format!("Ready ({})", normalized.api_model),
                    resolved_executable: None,
                    api_key_env_set: true,
                    model_exists: false,
                    detail: Some(endpoint),
                }
            } else {
                VoiceProbeResult {
                    ready: false,
                    engine: VoiceEngine::OpenaiApi,
                    summary: format!("Environment variable {} is not set", normalized.api_key_env),
                    resolved_executable: None,
                    api_key_env_set: false,
                    model_exists: false,
                    detail: Some(format!(
                        "Set {} in your system environment or clear apiKeyEnv for unauthenticated local servers.",
                        normalized.api_key_env
                    )),
                }
            }
        }
        VoiceEngine::WhisperCli => {
            let resolved = resolve_whisper_cli(normalized.whisper_cli_path.as_deref(), path_env);
            let model_exists = normalized
                .whisper_model_path
                .as_deref()
                .map(|path| Path::new(path).is_file())
                .unwrap_or(false);

            let ready = resolved.is_some() && model_exists;
            let summary = match (&resolved, model_exists) {
                (Some(_), true) => "Local whisper-cli and model are ready".to_owned(),
                (None, false) => "whisper-cli executable and model file were not found".to_owned(),
                (None, true) => "whisper-cli executable was not found".to_owned(),
                (Some(_), false) => "GGML model file was not found".to_owned(),
            };
            let detail = match (&resolved, model_exists) {
                (Some(bin), true) => Some(bin.display().to_string()),
                (None, _) => Some(
                    "Install whisper.cpp (whisper-cli) into PATH or set an explicit executable path."
                        .to_owned(),
                ),
                (Some(_), false) => Some(
                    "Configure the absolute path to a downloaded ggml-*.bin model file.".to_owned(),
                ),
            };

            VoiceProbeResult {
                ready,
                engine: VoiceEngine::WhisperCli,
                summary,
                resolved_executable: resolved.map(|p| p.display().to_string()),
                api_key_env_set: false,
                model_exists,
                detail,
            }
        }
    }
}

/// Transcribes a recorded WAV clip using the configured engine and host environment.
pub async fn transcribe(
    config: &VoiceConfig,
    input: VoiceTranscribeInput,
) -> Result<VoiceTranscribeResult> {
    let path_env = std::env::var_os("PATH");
    transcribe_with(
        config,
        input,
        |name| std::env::var(name).ok(),
        path_env.as_deref(),
        WHISPER_CLI_TIMEOUT,
    )
    .await
}

async fn transcribe_with<F>(
    config: &VoiceConfig,
    input: VoiceTranscribeInput,
    env_lookup: F,
    path_env: Option<&OsStr>,
    whisper_timeout: Duration,
) -> Result<VoiceTranscribeResult>
where
    F: Fn(&str) -> Option<String>,
{
    if !config.enabled {
        return Err(BraidError::new(
            CODE_VOICE_DISABLED,
            "Voice input is disabled in settings",
        ));
    }

    let normalized = normalize_and_validate_config(config.clone())?;
    let override_lang = validate_language(input.language.as_deref())?;
    let effective_language = override_lang.or_else(|| normalized.language.clone());
    let prompt = sanitize_prompt(input.prompt.as_deref());

    // Validate WAV size & header BEFORE any network call or temp file write.
    let wav_bytes = decode_and_validate_wav(&input.audio_wav_base64)?;

    let started = Instant::now();
    let text = match normalized.engine {
        VoiceEngine::OpenaiApi => {
            transcribe_openai_api(
                &normalized,
                &wav_bytes,
                effective_language.as_deref(),
                prompt.as_deref(),
                env_lookup,
            )
            .await?
        }
        VoiceEngine::WhisperCli => {
            transcribe_whisper_cli(
                &normalized,
                &wav_bytes,
                effective_language.as_deref(),
                prompt.as_deref(),
                path_env,
                whisper_timeout,
            )
            .await?
        }
    };

    let duration_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    debug!(
        engine = ?normalized.engine,
        duration_ms,
        text_len = text.len(),
        "Voice transcription completed"
    );

    Ok(VoiceTranscribeResult {
        text,
        engine: normalized.engine,
        duration_ms,
        language: effective_language,
    })
}

fn sanitize_prompt(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let cleaned: String = text
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

async fn transcribe_openai_api<F>(
    config: &VoiceConfig,
    wav_bytes: &[u8],
    language: Option<&str>,
    prompt: Option<&str>,
    env_lookup: F,
) -> Result<String>
where
    F: Fn(&str) -> Option<String>,
{
    let api_key = if config.api_key_env.is_empty() {
        None
    } else {
        let value = env_lookup(&config.api_key_env)
            .map(|val| val.trim().to_owned())
            .filter(|val| !val.is_empty());
        let Some(secret) = value else {
            return Err(BraidError::new(
                CODE_VOICE_MISSING_API_KEY,
                format!(
                    "Environment variable `{}` is not set or empty",
                    config.api_key_env
                ),
            ));
        };
        Some(secret)
    };

    let url = build_transcriptions_url(&config.api_base_url)?;
    let (boundary, body) = build_multipart_form(wav_bytes, &config.api_model, language, prompt);

    let client = HTTP.as_ref().map_err(|err| {
        BraidError::new(
            CODE_VOICE_API_ERROR,
            format!("Failed to initialize HTTP client: {err}"),
        )
    })?;

    let mut request = client
        .post(&url)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body);

    if let Some(secret) = api_key.as_deref() {
        request = request.header(reqwest::header::AUTHORIZATION, format!("Bearer {secret}"));
    }

    let response = request.send().await.map_err(|err| {
        let safe = redact_secret(&err.to_string(), api_key.as_deref());
        BraidError::new(
            CODE_VOICE_API_ERROR,
            format!(
                "Transcription request failed: {}",
                truncate_chars(&safe, MAX_ERROR_BODY_CHARS)
            ),
        )
    })?;

    let status = response.status();
    let raw_bytes = response.bytes().await.map_err(|err| {
        let safe = redact_secret(&err.to_string(), api_key.as_deref());
        BraidError::new(
            CODE_VOICE_API_ERROR,
            format!(
                "Failed to read transcription response: {}",
                truncate_chars(&safe, MAX_ERROR_BODY_CHARS)
            ),
        )
    })?;
    let body_text = String::from_utf8_lossy(&raw_bytes);

    if !status.is_success() {
        let extracted = extract_api_error_message(&body_text);
        let safe = redact_secret(&extracted, api_key.as_deref());
        return Err(BraidError::new(
            CODE_VOICE_API_ERROR,
            format!(
                "Transcription API returned HTTP {}: {}",
                status.as_u16(),
                truncate_chars(safe.trim(), MAX_ERROR_BODY_CHARS)
            ),
        ));
    }

    Ok(extract_transcription_text(&body_text))
}

fn extract_api_error_message(body: &str) -> String {
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(msg) = json
            .get("error")
            .and_then(|err| err.get("message"))
            .and_then(|v| v.as_str())
        {
            return msg.to_owned();
        }
        if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
            return msg.to_owned();
        }
        if let Some(msg) = json.get("detail").and_then(|v| v.as_str()) {
            return msg.to_owned();
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        "Empty error response".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn extract_transcription_text(body: &str) -> String {
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(body)
        && let Some(text) = json.get("text").and_then(|v| v.as_str())
    {
        return text.trim().to_owned();
    }
    body.trim().to_owned()
}

async fn transcribe_whisper_cli(
    config: &VoiceConfig,
    wav_bytes: &[u8],
    language: Option<&str>,
    prompt: Option<&str>,
    path_env: Option<&OsStr>,
    timeout: Duration,
) -> Result<String> {
    let executable =
        resolve_whisper_cli(config.whisper_cli_path.as_deref(), path_env).ok_or_else(|| {
            BraidError::new(
                CODE_VOICE_WHISPER_UNAVAILABLE,
                "whisper-cli executable was not found in PATH or configured path",
            )
        })?;

    let model_path = config
        .whisper_model_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .ok_or_else(|| {
            BraidError::new(
                CODE_VOICE_WHISPER_UNAVAILABLE,
                "Configured whisper GGML model file does not exist",
            )
        })?;

    let temp_wav = TempAudioFile::create(wav_bytes)?;

    let mut args: Vec<OsString> = vec![
        OsString::from("-m"),
        model_path.into_os_string(),
        OsString::from("-f"),
        temp_wav.path().as_os_str().to_os_string(),
        OsString::from("-nt"),
    ];
    if let Some(lang) = language {
        args.push(OsString::from("-l"));
        args.push(OsString::from(lang));
    }
    if let Some(hint) = prompt {
        args.push(OsString::from("--prompt"));
        args.push(OsString::from(hint));
    }

    let mut cmd = Command::new(&executable);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|err| {
        BraidError::new(
            CODE_VOICE_WHISPER_UNAVAILABLE,
            format!("Failed to launch whisper-cli: {err}"),
        )
    })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(read_bounded_pipe(stdout_pipe, MAX_PROCESS_OUTPUT_BYTES));
    let stderr_task = tokio::spawn(read_bounded_pipe(stderr_pipe, MAX_PROCESS_OUTPUT_BYTES));

    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(BraidError::new(
                CODE_VOICE_WHISPER_FAILED,
                format!("Failed waiting for whisper-cli: {err}"),
            ));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(BraidError::new(
                CODE_VOICE_WHISPER_FAILED,
                format!("whisper-cli timed out after {} seconds", timeout.as_secs()),
            ));
        }
    };

    let stdout_bytes = stdout_task.await.unwrap_or_default();
    let stderr_bytes = stderr_task.await.unwrap_or_default();

    // Ensure temp_wav stays alive until child has fully exited, then drops immediately.
    drop(temp_wav);

    if !status.success() {
        let stderr_text = String::from_utf8_lossy(&stderr_bytes);
        let detail = truncate_chars(stderr_text.trim(), MAX_ERROR_BODY_CHARS);
        let suffix = if detail.is_empty() {
            String::new()
        } else {
            format!(": {detail}")
        };
        return Err(BraidError::new(
            CODE_VOICE_WHISPER_FAILED,
            format!(
                "whisper-cli exited with status {}{}",
                status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_owned()),
                suffix
            ),
        ));
    }

    let stdout_text = String::from_utf8_lossy(&stdout_bytes);
    let cleaned = stdout_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    Ok(cleaned)
}

async fn read_bounded_pipe<R>(pipe: Option<R>, limit: usize) -> Vec<u8>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let Some(pipe) = pipe else {
        return Vec::new();
    };
    let mut reader = pipe.take(limit as u64);
    let mut out = Vec::new();
    let _ = reader.read_to_end(&mut out).await;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn encode_base64(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0];
            let b1 = *chunk.get(1).unwrap_or(&0);
            let b2 = *chunk.get(2).unwrap_or(&0);
            out.push(TABLE[(b0 >> 2) as usize] as char);
            out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
            } else {
                out.push('=');
            }
            if chunk.len() > 2 {
                out.push(TABLE[(b2 & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
        out
    }

    fn minimal_pcm_wav(sample_count: usize) -> Vec<u8> {
        let data_bytes = (sample_count * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data_bytes as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        for i in 0..sample_count {
            let sample = ((i % 16) as i16) * 100;
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        wav
    }

    #[test]
    fn validates_urls_env_names_and_never_echoes_secret_like_env_values() {
        assert_eq!(
            build_transcriptions_url("https://api.openai.com/v1").unwrap(),
            "https://api.openai.com/v1/audio/transcriptions"
        );
        assert_eq!(
            build_transcriptions_url("http://127.0.0.1:8000").unwrap(),
            "http://127.0.0.1:8000/v1/audio/transcriptions"
        );
        assert_eq!(
            build_transcriptions_url("https://api.groq.com/openai/v1/").unwrap(),
            "https://api.groq.com/openai/v1/audio/transcriptions"
        );
        assert_eq!(
            build_transcriptions_url("http://127.0.0.1:9000/v1/audio/transcriptions").unwrap(),
            "http://127.0.0.1:9000/v1/audio/transcriptions"
        );

        assert!(validate_api_base_url("file:///etc/passwd").is_err());
        assert!(validate_api_base_url("ftp://example.com").is_err());
        assert!(validate_api_base_url("https://api.openai.com/v1\r\nX-Inject: 1").is_err());
        assert!(validate_api_base_url("https://user:pass@api.openai.com/v1").is_err());
        assert!(validate_api_base_url("https://example.com:99999/v1").is_err());

        // Accidentally pasting an API key into apiKeyEnv must fail without echoing the key.
        let secret = "sk-proj-super-secret-value-12345";
        let err = normalize_and_validate_config(VoiceConfig {
            api_key_env: secret.into(),
            ..VoiceConfig::default()
        })
        .unwrap_err();
        assert_eq!(err.code, CODE_VOICE_INVALID_CONFIG);
        assert!(!err.message.contains(secret));

        // Empty apiKeyEnv is permitted for unauthenticated local servers.
        let local = normalize_and_validate_config(VoiceConfig {
            api_base_url: "http://127.0.0.1:8000/v1".into(),
            api_key_env: "  ".into(),
            ..VoiceConfig::default()
        })
        .unwrap();
        assert_eq!(local.api_key_env, "");

        // Language flag injection must be rejected.
        assert!(validate_language(Some("--malicious")).is_err());
        assert_eq!(
            validate_language(Some(" zh ")).unwrap().as_deref(),
            Some("zh")
        );
    }

    #[test]
    fn validates_wav_header_base64_and_25_mib_ceiling() {
        let wav = minimal_pcm_wav(32);
        let b64 = encode_base64(&wav);
        assert_eq!(decode_and_validate_wav(&b64).unwrap(), wav);

        // Non-WAV payload rejected.
        let not_wav = encode_base64(b"OggS0000000000000000");
        let err = decode_and_validate_wav(&not_wav).unwrap_err();
        assert_eq!(err.code, CODE_VOICE_INVALID_AUDIO);

        // Truncated payload rejected.
        let short = encode_base64(b"RIFF1234");
        assert_eq!(
            decode_and_validate_wav(&short).unwrap_err().code,
            CODE_VOICE_INVALID_AUDIO
        );

        // Oversized (> 25 MiB) rejected before allocation.
        let over_limit_b64_len = ((MAX_AUDIO_WAV_BYTES + 3) / 3) * 4;
        let huge = "A".repeat(over_limit_b64_len);
        let err = decode_and_validate_wav(&huge).unwrap_err();
        assert_eq!(err.code, CODE_VOICE_INVALID_AUDIO);
        assert!(err.message.contains("25 MiB"));
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.expect("read header");
            assert!(n > 0, "unexpected EOF before headers");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            let n = stream.read(&mut tmp).await.expect("read body");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        (headers, buf[header_end..].to_vec())
    }

    #[tokio::test]
    async fn openai_api_sends_valid_multipart_and_bearer_header_to_loopback_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let wav = minimal_pcm_wav(64);
        let expected_wav = wav.clone();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (headers, body) = read_http_request(&mut socket).await;
            assert!(headers.starts_with("POST /v1/audio/transcriptions HTTP/1.1"));
            let headers_lower = headers.to_ascii_lowercase();
            assert!(
                headers_lower.contains("authorization: bearer secret-token-xyz"),
                "missing bearer token in headers: {headers}"
            );
            assert!(headers_lower.contains("content-type: multipart/form-data; boundary="));
            assert!(
                body.windows(expected_wav.len())
                    .any(|w| w == expected_wav.as_slice())
            );
            let body_str = String::from_utf8_lossy(&body);
            assert!(body_str.contains("name=\"model\"\r\n\r\nwhisper-large-v3"));
            assert!(body_str.contains("name=\"language\"\r\n\r\nzh"));
            assert!(body_str.contains("name=\"response_format\"\r\n\r\njson"));

            let payload = r#"{"text":"  你好，Braid 语音输入  "}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let config = VoiceConfig {
            enabled: true,
            engine: VoiceEngine::OpenaiApi,
            api_base_url: format!("http://{addr}/v1"),
            api_model: "whisper-large-v3".into(),
            api_key_env: "TEST_VOICE_KEY".into(),
            language: Some("zh".into()),
            whisper_cli_path: None,
            whisper_model_path: None,
        };

        let result = transcribe_with(
            &config,
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |key| (key == "TEST_VOICE_KEY").then(|| "secret-token-xyz".to_owned()),
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap();

        server.await.unwrap();
        assert_eq!(result.text, "你好，Braid 语音输入");
        assert_eq!(result.engine, VoiceEngine::OpenaiApi);
        assert_eq!(result.language.as_deref(), Some("zh"));
    }

    #[tokio::test]
    async fn openai_api_allows_empty_env_for_local_server_and_redacts_secret_on_error() {
        // 1. Missing env var fails cleanly before network call.
        let wav = minimal_pcm_wav(16);
        let missing_err = transcribe_with(
            &VoiceConfig::default(),
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| None,
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_err.code, CODE_VOICE_MISSING_API_KEY);
        assert!(missing_err.message.contains("OPENAI_API_KEY"));

        // 2. Upstream error echoing secret is redacted.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let secret = "sk-do-not-leak-98765";
        let secret_copy = secret.to_owned();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            let payload = format!(r#"{{"error":{{"message":"Invalid token {secret_copy}"}}}}"#);
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });

        let api_err = transcribe_with(
            &VoiceConfig {
                api_base_url: format!("http://{addr}"),
                api_key_env: "TEST_REDACT_KEY".into(),
                ..VoiceConfig::default()
            },
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| Some(secret.to_owned()),
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap_err();
        server.await.unwrap();
        assert_eq!(api_err.code, CODE_VOICE_API_ERROR);
        assert!(!api_err.message.contains(secret));
        assert!(api_err.message.contains("[REDACTED]"));

        // 3. Empty api_key_env sends no Authorization header.
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = tokio::spawn(async move {
            let (mut socket, _) = listener2.accept().await.unwrap();
            let (headers, _) = read_http_request(&mut socket).await;
            assert!(
                !headers.to_ascii_lowercase().contains("authorization:"),
                "unexpected Authorization header for local endpoint: {headers}"
            );
            let payload = r#"{"text":"local ok"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            socket.write_all(resp.as_bytes()).await.unwrap();
        });
        let local_res = transcribe_with(
            &VoiceConfig {
                api_base_url: format!("http://{addr2}"),
                api_key_env: String::new(),
                ..VoiceConfig::default()
            },
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| None,
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap();
        server2.await.unwrap();
        assert_eq!(local_res.text, "local ok");
    }

    fn create_whisper_stub(dir: &Path, log_path: &Path, fail: bool) -> PathBuf {
        #[cfg(windows)]
        {
            let script_path = dir.join(if fail {
                "whisper-fail.cmd"
            } else {
                "whisper-stub.cmd"
            });
            let body = if fail {
                format!(
                    "@echo off\r\n\
                     set \"WAV=\"\r\n\
                     :loop\r\n\
                     if \"%~1\"==\"\" goto done\r\n\
                     if \"%~1\"==\"-f\" (set \"WAV=%~2\" & shift)\r\n\
                     shift\r\n\
                     goto loop\r\n\
                     :done\r\n\
                     >\"{}\" echo %WAV%\r\n\
                     echo simulated whisper error 1>&2\r\n\
                     exit /b 2\r\n",
                    log_path.display()
                )
            } else {
                format!(
                    "@echo off\r\n\
                     set \"MODEL=\"\r\n\
                     set \"WAV=\"\r\n\
                     set \"LANG=\"\r\n\
                     set \"NT=0\"\r\n\
                     :loop\r\n\
                     if \"%~1\"==\"\" goto done\r\n\
                     if \"%~1\"==\"-m\" (set \"MODEL=%~2\" & shift & shift & goto loop)\r\n\
                     if \"%~1\"==\"-f\" (set \"WAV=%~2\" & shift & shift & goto loop)\r\n\
                     if \"%~1\"==\"-l\" (set \"LANG=%~2\" & shift & shift & goto loop)\r\n\
                     if \"%~1\"==\"-nt\" (set \"NT=1\" & shift & goto loop)\r\n\
                     shift\r\n\
                     goto loop\r\n\
                     :done\r\n\
                     >\"{}\" echo %WAV%\r\n\
                     if not exist \"%WAV%\" exit /b 9\r\n\
                     if not exist \"%MODEL%\" exit /b 8\r\n\
                     echo stub-ok lang=%LANG% nt=%NT%\r\n",
                    log_path.display()
                )
            };
            std::fs::write(&script_path, body).unwrap();
            script_path
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let script_path = dir.join(if fail {
                "whisper-fail.sh"
            } else {
                "whisper-stub.sh"
            });
            let body = if fail {
                format!(
                    "#!/bin/sh\n\
                     WAV=\"\"\n\
                     while [ $# -gt 0 ]; do\n\
                       if [ \"$1\" = \"-f\" ]; then WAV=\"$2\"; shift 2; continue; fi\n\
                       shift\n\
                     done\n\
                     printf '%s\\n' \"$WAV\" > \"{}\"\n\
                     echo 'simulated whisper error' >&2\n\
                     exit 2\n",
                    log_path.display()
                )
            } else {
                format!(
                    "#!/bin/sh\n\
                     MODEL=\"\"; WAV=\"\"; LANG=\"\"; NT=0\n\
                     while [ $# -gt 0 ]; do\n\
                       case \"$1\" in\n\
                         -m) MODEL=\"$2\"; shift 2 ;;\n\
                         -f) WAV=\"$2\"; shift 2 ;;\n\
                         -l) LANG=\"$2\"; shift 2 ;;\n\
                         -nt) NT=1; shift ;;\n\
                         *) shift ;;\n\
                       esac\n\
                     done\n\
                     printf '%s\\n' \"$WAV\" > \"{}\"\n\
                     [ -f \"$WAV\" ] || exit 9\n\
                     [ -f \"$MODEL\" ] || exit 8\n\
                     echo \"stub-ok lang=$LANG nt=$NT\"\n",
                    log_path.display()
                )
            };
            std::fs::write(&script_path, body).unwrap();
            let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&script_path, perms).unwrap();
            script_path
        }
    }

    #[tokio::test]
    async fn whisper_cli_stub_passes_args_handles_cjk_paths_and_cleans_temp_wav() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("语音 模型 目录");
        std::fs::create_dir_all(&nested).unwrap();
        let model_path = nested.join("ggml-tiny.bin");
        std::fs::write(&model_path, b"dummy-ggml-model").unwrap();

        let log_ok = dir.path().join("recorded-wav-ok.txt");
        let stub_ok = create_whisper_stub(dir.path(), &log_ok, false);
        let wav = minimal_pcm_wav(32);

        let config = VoiceConfig {
            enabled: true,
            engine: VoiceEngine::WhisperCli,
            api_base_url: "https://api.openai.com/v1".into(),
            api_model: "whisper-1".into(),
            api_key_env: "OPENAI_API_KEY".into(),
            language: Some("zh".into()),
            whisper_cli_path: Some(stub_ok.display().to_string()),
            whisper_model_path: Some(model_path.display().to_string()),
        };

        let probe = probe_voice_with(&config, |_| None, None);
        assert!(probe.ready);
        assert!(probe.model_exists);
        assert_eq!(
            probe.resolved_executable.as_deref(),
            Some(stub_ok.display().to_string().as_str())
        );

        let res = transcribe_with(
            &config,
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| None,
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(res.engine, VoiceEngine::WhisperCli);
        assert_eq!(res.text, "stub-ok lang=zh nt=1");

        // Verify temp WAV file written for whisper-cli was deleted by RAII Drop.
        let recorded_wav_path = std::fs::read_to_string(&log_ok).unwrap();
        let recorded_wav_path = recorded_wav_path.trim();
        assert!(!recorded_wav_path.is_empty());
        assert!(
            !Path::new(recorded_wav_path).exists(),
            "temp wav file must be cleaned up: {recorded_wav_path}"
        );

        // Failure case must ALSO clean up temp WAV file.
        let log_fail = dir.path().join("recorded-wav-fail.txt");
        let stub_fail = create_whisper_stub(dir.path(), &log_fail, true);
        let fail_cfg = VoiceConfig {
            whisper_cli_path: Some(stub_fail.display().to_string()),
            ..config
        };
        let err = transcribe_with(
            &fail_cfg,
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| None,
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, CODE_VOICE_WHISPER_FAILED);
        assert!(err.message.contains("simulated whisper error"));

        let fail_wav_path = std::fs::read_to_string(&log_fail).unwrap();
        let fail_wav_path = fail_wav_path.trim();
        assert!(!fail_wav_path.is_empty());
        assert!(
            !Path::new(fail_wav_path).exists(),
            "temp wav file must be cleaned up on failure: {fail_wav_path}"
        );
    }

    #[test]
    fn probe_reports_missing_env_and_missing_whisper_artifacts() {
        let api_missing = probe_voice_with(&VoiceConfig::default(), |_| None, None);
        assert!(!api_missing.ready);
        assert!(!api_missing.api_key_env_set);

        let api_ready = probe_voice_with(
            &VoiceConfig::default(),
            |name| (name == "OPENAI_API_KEY").then(|| "present".to_owned()),
            None,
        );
        assert!(api_ready.ready);
        assert!(api_ready.api_key_env_set);

        let api_no_auth = probe_voice_with(
            &VoiceConfig {
                api_base_url: "http://127.0.0.1:8000/v1".into(),
                api_key_env: String::new(),
                ..VoiceConfig::default()
            },
            |_| None,
            None,
        );
        assert!(api_no_auth.ready);
        assert!(!api_no_auth.api_key_env_set);

        let whisper_missing = probe_voice_with(
            &VoiceConfig {
                engine: VoiceEngine::WhisperCli,
                whisper_cli_path: Some("/nonexistent/whisper-cli".into()),
                whisper_model_path: Some("/nonexistent/model.bin".into()),
                ..VoiceConfig::default()
            },
            |_| None,
            None,
        );
        assert!(!whisper_missing.ready);
        assert!(!whisper_missing.model_exists);
        assert!(whisper_missing.resolved_executable.is_none());
    }

    #[tokio::test]
    async fn disabled_config_and_path_lookup_are_handled_cleanly() {
        let wav = minimal_pcm_wav(16);
        let disabled_err = transcribe_with(
            &VoiceConfig {
                enabled: false,
                ..VoiceConfig::default()
            },
            VoiceTranscribeInput {
                audio_wav_base64: encode_base64(&wav),
                language: None,
                prompt: None,
            },
            |_| Some("token".to_owned()),
            None,
            WHISPER_CLI_TIMEOUT,
        )
        .await
        .unwrap_err();
        assert_eq!(disabled_err.code, CODE_VOICE_DISABLED);

        // PATH auto-discovery finds `whisper-cli` (.exe on Windows, bare on Unix).
        let dir = tempfile::tempdir().unwrap();
        let bin_name = if cfg!(windows) {
            "whisper-cli.exe"
        } else {
            "whisper-cli"
        };
        let fake_bin = dir.path().join(bin_name);
        std::fs::write(&fake_bin, b"stub").unwrap();
        let path_env = std::env::join_paths([dir.path()]).unwrap();
        let found = resolve_whisper_cli(None, Some(path_env.as_os_str()));
        assert_eq!(found.as_deref(), Some(fake_bin.as_path()));
    }
}
