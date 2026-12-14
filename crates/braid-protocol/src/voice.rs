//! Domain types and IPC DTOs for voice input and speech-to-text transcription (contract v1.31).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Default OpenAI-compatible transcription API base URL.
pub const DEFAULT_VOICE_API_BASE_URL: &str = "https://api.openai.com/v1";
/// Default OpenAI-compatible transcription model name.
pub const DEFAULT_VOICE_API_MODEL: &str = "whisper-1";
/// Default environment variable name holding the OpenAI-compatible API key.
pub const DEFAULT_VOICE_API_KEY_ENV: &str = "OPENAI_API_KEY";

fn default_voice_enabled() -> bool {
    true
}

fn default_api_base_url() -> String {
    DEFAULT_VOICE_API_BASE_URL.to_owned()
}

fn default_api_model() -> String {
    DEFAULT_VOICE_API_MODEL.to_owned()
}

fn default_api_key_env() -> String {
    DEFAULT_VOICE_API_KEY_ENV.to_owned()
}

/// Speech-to-text engine selected for desktop voice input.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum VoiceEngine {
    /// OpenAI-compatible `/v1/audio/transcriptions` HTTP endpoint.
    #[default]
    OpenaiApi,
    /// Local offline `whisper-cli` (`whisper.cpp`) executable.
    WhisperCli,
}

/// Persisted voice input preferences stored independently in SQLite `settings` (`"voice_config"`).
///
/// Security invariant: plaintext API keys are never persisted. Only the environment variable
/// name (`api_key_env`) is stored and resolved at transcription time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VoiceConfig {
    /// Whether voice input controls are shown in the composer and new task view.
    #[serde(default = "default_voice_enabled")]
    pub enabled: bool,
    /// Selected transcription backend.
    #[serde(default)]
    pub engine: VoiceEngine,
    /// Base URL for an OpenAI-compatible server (must use `http://` or `https://`).
    #[serde(default = "default_api_base_url")]
    pub api_base_url: String,
    /// Model identifier sent in the `model` multipart field (e.g. `whisper-1`).
    #[serde(default = "default_api_model")]
    pub api_model: String,
    /// Environment variable name holding the Bearer token, or empty for unauthenticated local servers.
    #[serde(default = "default_api_key_env")]
    pub api_key_env: String,
    /// Optional ISO-639-1 language hint (e.g. `"zh"`, `"en"`). `None` lets the engine auto-detect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub language: Option<String>,
    /// Optional explicit path to the `whisper-cli` executable (`None` searches `PATH`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub whisper_cli_path: Option<String>,
    /// Path to the local GGML `.bin` model file used by `whisper-cli`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub whisper_model_path: Option<String>,
}

impl Default for VoiceConfig {
    fn default() -> Self {
        Self {
            enabled: default_voice_enabled(),
            engine: VoiceEngine::default(),
            api_base_url: default_api_base_url(),
            api_model: default_api_model(),
            api_key_env: default_api_key_env(),
            language: None,
            whisper_cli_path: None,
            whisper_model_path: None,
        }
    }
}

/// Readiness diagnostic for the currently configured voice engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VoiceProbeResult {
    /// Whether the engine is ready to transcribe audio.
    pub ready: bool,
    /// Engine that was probed.
    pub engine: VoiceEngine,
    /// Concise, secret-free summary of the probe status.
    pub summary: String,
    /// Resolved `whisper-cli` executable path when found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub resolved_executable: Option<String>,
    /// For `openaiApi`, whether the configured `apiKeyEnv` variable is currently set and non-empty.
    #[serde(default)]
    pub api_key_env_set: bool,
    /// For `whisperCli`, whether `whisperModelPath` points to an existing readable file.
    #[serde(default)]
    pub model_exists: bool,
    /// Optional extra remediation guidance (never contains secrets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub detail: Option<String>,
}

/// Payload for transcribing a recorded 16 kHz mono WAV clip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeInput {
    /// Base64-encoded PCM WAV audio (`RIFF....WAVE`, decoded size <= 25 MiB).
    pub audio_wav_base64: String,
    /// Optional per-request language override (`"zh"`, `"en"`, etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub language: Option<String>,
    /// Optional recognition prompt / vocabulary hint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub prompt: Option<String>,
}

/// Output produced by a completed speech-to-text transcription.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscribeResult {
    /// Transcribed text (trimmed).
    pub text: String,
    /// Engine that performed the transcription.
    pub engine: VoiceEngine,
    /// Server-side transcription wall-clock duration in milliseconds.
    pub duration_ms: u64,
    /// Effective language hint applied to the request, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub language: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_config_defaults_from_empty_json() {
        let parsed: VoiceConfig = serde_json::from_str("{}").expect("empty object parses");
        assert_eq!(parsed, VoiceConfig::default());
        assert!(parsed.enabled);
        assert_eq!(parsed.engine, VoiceEngine::OpenaiApi);
        assert_eq!(parsed.api_base_url, DEFAULT_VOICE_API_BASE_URL);
        assert_eq!(parsed.api_model, DEFAULT_VOICE_API_MODEL);
        assert_eq!(parsed.api_key_env, DEFAULT_VOICE_API_KEY_ENV);
        assert_eq!(parsed.language, None);
    }

    #[test]
    fn voice_dtos_roundtrip_camel_case() {
        let config = VoiceConfig {
            enabled: true,
            engine: VoiceEngine::WhisperCli,
            api_base_url: "https://api.groq.com/openai/v1".into(),
            api_model: "whisper-large-v3-turbo".into(),
            api_key_env: "GROQ_API_KEY".into(),
            language: Some("zh".into()),
            whisper_cli_path: Some(r"C:\tools\whisper\whisper-cli.exe".into()),
            whisper_model_path: Some(r"D:\models\ggml-base.bin".into()),
        };
        let value = serde_json::to_value(&config).expect("serialize config");
        assert_eq!(value["engine"], "whisperCli");
        assert_eq!(value["apiBaseUrl"], "https://api.groq.com/openai/v1");
        assert_eq!(value["apiKeyEnv"], "GROQ_API_KEY");
        assert_eq!(value["whisperModelPath"], r"D:\models\ggml-base.bin");
        let roundtrip: VoiceConfig = serde_json::from_value(value).expect("deserialize config");
        assert_eq!(roundtrip, config);

        let probe = VoiceProbeResult {
            ready: true,
            engine: VoiceEngine::OpenaiApi,
            summary: "Ready".into(),
            resolved_executable: None,
            api_key_env_set: true,
            model_exists: false,
            detail: None,
        };
        let probe_json = serde_json::to_value(&probe).expect("serialize probe");
        assert_eq!(probe_json["apiKeyEnvSet"], true);
        assert_eq!(probe_json["modelExists"], false);
        assert!(probe_json.get("resolvedExecutable").is_none());

        let result = VoiceTranscribeResult {
            text: "Hello Braid".into(),
            engine: VoiceEngine::OpenaiApi,
            duration_ms: 420,
            language: Some("en".into()),
        };
        let res_json = serde_json::to_value(&result).expect("serialize result");
        assert_eq!(res_json["durationMs"], 420);
        let res_back: VoiceTranscribeResult =
            serde_json::from_value(res_json).expect("deserialize result");
        assert_eq!(res_back, result);
    }
}
