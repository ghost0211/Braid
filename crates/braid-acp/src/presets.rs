//! Data-driven first-party ACP presets (Kimi Code, MiniMax Code) on top of the
//! shared [`AcpProvider`] pool, plus cross-platform CLI discovery and Windows
//! npm `.cmd` shim unwrapping.
//!
//! A preset is plain static data ([`PresetAcpSpec`]) instead of a bespoke
//! thousand-line crate. [`PresetAcpFlavor`] turns that data into a full
//! [`AcpFlavor`] implementation with:
//! - Lightweight probing (`<binary> --version` first, then an `initialize`
//!   handshake) that leaves zero empty sessions behind
//! - Modern `configOptions` handling (`model` / `mode` via
//!   [`AcpConnection::set_model_default`] / [`AcpConnection::set_mode_default`]
//!   and `thought_level` / `effort` reasoning strength)
//! - Automatic model discovery from `session/new` and cache refresh
//! - Slash commands, interactive elicitation tool-call mapping, and the WP-91
//!   shared/per-task process pool
//!
//! Discovery never reads agent credential files. It only inspects executables,
//! `<binary> --version` output, and the ACP handshake.

use std::env;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::SessionSpec;
use braid_protocol::{
    Effort, ModelInfo, NoticeLevel, ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus,
    SlashCommand, TaskEvent,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use tracing::{debug, warn};

use crate::{
    AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider,
    JSONRPC_METHOD_NOT_FOUND, ProcessMode, SessionConfigOption, extract_models_from_setup,
};

/// Upper bound for a single ACP `initialize` handshake during probing.
const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
/// Grace period used when tearing down the temporary probe process.
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_millis(300);
/// Upper bound for the `<binary> --version` pre-flight probe.
const VERSION_TIMEOUT: Duration = Duration::from_secs(8);

/// Static, data-driven definition of a first-party ACP CLI preset.
///
/// Everything a preset needs lives here so adding a new first-party agent is a
/// data change plus a registration line, never a new provider crate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PresetAcpSpec {
    /// Stable provider identifier (`"kimi"`, `"minimax"`).
    pub id: &'static str,
    /// Display name shown in the UI (`"Kimi Code"`).
    pub display_name: &'static str,
    /// CLI executable name resolved through `PATH` and standard install dirs.
    pub binary: &'static str,
    /// Process-level arguments that switch the CLI into ACP stdio mode.
    pub acp_args: &'static [&'static str],
    /// Arguments used for the lightweight version pre-flight probe.
    pub version_args: &'static [&'static str],
    /// Dotfile-free login command surrounded by backticks so the settings UI can
    /// offer a one-click copy of the documented login flow.
    pub login_command: &'static str,
    /// Remediation text shown when the CLI is missing.
    pub install_guidance: &'static str,
    /// Remediation text shown when the CLI is installed but not logged in.
    pub login_guidance: &'static str,
    /// Whether native ACP external history (`session/list`) is enabled by default.
    pub supports_external_sessions: bool,
}

impl PresetAcpSpec {
    /// Returns the canonical registered [`ProviderId`] for this preset.
    pub fn provider_id(&self) -> ProviderId {
        self.id.to_string()
    }

    /// Login guidance relying on the preset's own backticked login command.
    pub fn login_hint(&self) -> &'static str {
        self.login_guidance
    }
}

/// **Kimi Code** (Moonshot AI) — `kimi acp`.
pub mod kimi {
    use super::PresetAcpSpec;

    /// Stable provider identifier.
    pub const PROVIDER_ID: &str = "kimi";
    /// Display name surfaced in the settings rail and sidebar badges.
    pub const DISPLAY_NAME: &str = "Kimi Code";
    /// CLI executable name.
    pub const BINARY: &str = "kimi";

    /// Official built-in preset for `kimi acp`.
    pub const PRESET: PresetAcpSpec = PresetAcpSpec {
        id: PROVIDER_ID,
        display_name: DISPLAY_NAME,
        binary: BINARY,
        acp_args: &["acp"],
        version_args: &["--version"],
        login_command: "`kimi`",
        install_guidance: "未找到 Kimi Code CLI（kimi）。请在 PowerShell 中运行 `npm i -g @moonshot-ai/kimi-code` \
（或使用 winget 安装，Windows 需先准备好 Git Bash 依赖），确认 kimi 在 PATH 中后重新检测。",
        login_guidance: "Kimi Code 尚未登录。请在终端运行 `kimi` 后输入 `/login` 完成授权（也可运行 `kimi acp --login`），然后重新检测。",
        supports_external_sessions: true,
    };
}

/// **MiniMax Code** — `mcode acp`.
pub mod minimax {
    use super::PresetAcpSpec;

    /// Stable provider identifier.
    pub const PROVIDER_ID: &str = "minimax";
    /// Display name surfaced in the settings rail and sidebar badges.
    pub const DISPLAY_NAME: &str = "MiniMax Code";
    /// CLI executable name.
    pub const BINARY: &str = "mcode";

    /// Official built-in preset for `mcode acp`.
    pub const PRESET: PresetAcpSpec = PresetAcpSpec {
        id: PROVIDER_ID,
        display_name: DISPLAY_NAME,
        binary: BINARY,
        acp_args: &["acp"],
        version_args: &["--version"],
        login_command: "`mcode login`",
        install_guidance: "未找到 MiniMax Code CLI（mcode）。请在 PowerShell 中运行 `npm i -g @minimax-ai/code`，\
确认 mcode 在 PATH 中后重新检测。",
        login_guidance: "MiniMax Code 尚未登录。请在终端运行 `mcode login` 完成授权，然后重新检测。",
        supports_external_sessions: false,
    };
}

/// All first-party presets, in settings display order.
pub const BUILTIN_PRESETS: &[&PresetAcpSpec] = &[&kimi::PRESET, &minimax::PRESET];

/// Looks up a built-in preset spec by provider ID.
pub fn preset_spec(id: &str) -> Option<&'static PresetAcpSpec> {
    BUILTIN_PRESETS
        .iter()
        .copied()
        .find(|preset| preset.id == id)
}

/// Validated launch definition for a preset-backed ACP provider.
#[derive(Debug, Clone)]
pub struct PresetAcpConfig {
    spec: &'static PresetAcpSpec,
    executable: Option<PathBuf>,
    extra_args: Vec<String>,
    env: Vec<(String, String)>,
    process_mode: ProcessMode,
}

impl PresetAcpConfig {
    /// Creates a preset configuration with no user overrides.
    pub fn new(spec: &'static PresetAcpSpec) -> Self {
        Self {
            spec,
            executable: None,
            extra_args: Vec::new(),
            env: Vec::new(),
            process_mode: ProcessMode::Shared,
        }
    }

    /// Overrides the executable resolved through `PATH`.
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        let executable = executable.into();
        self.executable = (!executable.as_os_str().is_empty()).then_some(executable);
        self
    }

    /// Appends process-level arguments applied to every pooled process.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables applied to every pooled process.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    /// Selects the process pooling strategy.
    pub fn with_process_mode(mut self, process_mode: ProcessMode) -> Self {
        self.process_mode = process_mode;
        self
    }

    /// Returns the static preset definition.
    pub fn spec(&self) -> &'static PresetAcpSpec {
        self.spec
    }

    /// Returns the canonical registered [`ProviderId`].
    pub fn provider_id(&self) -> ProviderId {
        self.spec.provider_id()
    }

    /// Returns the preset display name.
    pub fn display_name(&self) -> &'static str {
        self.spec.display_name
    }

    /// Returns the configured executable override, if any.
    pub fn executable(&self) -> Option<&Path> {
        self.executable.as_deref()
    }

    /// Returns the configured extra process arguments.
    pub fn extra_args(&self) -> &[String] {
        &self.extra_args
    }

    /// Returns the configured extra environment variables.
    pub fn env(&self) -> &[(String, String)] {
        &self.env
    }

    /// Returns the configured process pooling strategy.
    pub fn process_mode(&self) -> ProcessMode {
        self.process_mode
    }

    /// Resolves the launchable program (including Windows npm `.cmd` unwrapping).
    pub fn resolve_program(&self) -> Option<ResolvedProgram> {
        find_preset_program(self.spec, self.executable.as_deref())
    }
}

/// A resolved executable plus any leading arguments required to launch it.
///
/// Windows npm shims are unwrapped to `node.exe <entry.js>` so Braid never
/// spawns ACP stdio sessions through `cmd.exe /c`, which would break argument
/// escaping on paths with spaces/CJK text and leave orphaned `conhost`
/// processes behind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedProgram {
    /// Program passed to the child process.
    pub program: PathBuf,
    /// Leading arguments required by the resolved launcher (for example the JS entry).
    pub args_prefix: Vec<String>,
    /// Original discovered shim path when unwrapping happened.
    pub shim: Option<PathBuf>,
}

impl ResolvedProgram {
    /// Wraps a plain executable that needs no leading arguments.
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args_prefix: Vec::new(),
            shim: None,
        }
    }

    /// Returns the path shown to users (`executable` in [`ProviderInfo`]).
    pub fn display_path(&self) -> &Path {
        self.shim.as_deref().unwrap_or(&self.program)
    }
}

/// Data-driven ACP flavor backed by a built-in [`PresetAcpSpec`].
///
/// The configuration lives behind an `RwLock` so provider settings can be hot-reloaded
/// in place without dropping live sessions that share an unchanged launch profile.
pub struct PresetAcpFlavor {
    config: RwLock<PresetAcpConfig>,
    pool: AcpProcessPool,
    models: Mutex<Option<Vec<ModelInfo>>>,
}

/// ACP provider backed by a built-in preset.
pub type PresetAcpProvider = AcpProvider<PresetAcpFlavor>;

/// Creates a preset provider using the standard process pool settings.
pub fn preset_acp_provider(config: PresetAcpConfig) -> PresetAcpProvider {
    preset_acp_provider_with_config(config, AcpPoolConfig::default())
}

/// Creates a preset provider with custom pool limits and the configured process mode.
pub fn preset_acp_provider_with_config(
    config: PresetAcpConfig,
    mut pool: AcpPoolConfig,
) -> PresetAcpProvider {
    pool.process_mode = config.process_mode();
    PresetAcpProvider::with_config_and_pool(config, AcpProcessPool::new(pool))
}

impl PresetAcpProvider {
    /// Updates provider metadata while keeping the pool for an unchanged launch profile.
    pub fn with_config_and_pool(config: PresetAcpConfig, pool: AcpProcessPool) -> Self {
        Self::with_pool(PresetAcpFlavor::new(config, pool.clone()), pool)
    }

    /// Replaces an idle standalone provider configuration after draining its pool.
    pub async fn set_config(&mut self, config: PresetAcpConfig) {
        self.shutdown_pool().await;
        *self = preset_acp_provider_with_config(config, self.pool().config());
    }
}

impl PresetAcpFlavor {
    /// Creates a flavor from a preset configuration sharing `pool`.
    pub fn new(config: PresetAcpConfig, pool: AcpProcessPool) -> Self {
        Self {
            config: RwLock::new(config),
            pool,
            models: Mutex::new(None),
        }
    }

    /// Returns a snapshot of the active preset configuration.
    pub fn config(&self) -> PresetAcpConfig {
        self.config.read().clone()
    }

    /// Hot-swaps the preset configuration and drops cached model discovery.
    pub fn set_config(&self, config: PresetAcpConfig) {
        *self.config.write() = config;
        *self.models.lock() = None;
    }

    fn resolve_program(&self) -> Option<ResolvedProgram> {
        self.config().resolve_program()
    }

    fn base_info(&self, status: ProviderStatus) -> ProviderInfo {
        let config = self.config();
        ProviderInfo {
            id: config.provider_id(),
            display_name: config.display_name().to_string(),
            status,
            version: None,
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: false,
                images: false,
                set_model: false,
                set_mode: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }

    fn launch_for(&self, resolved: &ResolvedProgram, spec: Option<&SessionSpec>) -> AcpLaunch {
        self.compose_launch(resolved.program.clone(), resolved.args_prefix.clone(), spec)
    }

    /// Launch profile used when the CLI cannot be resolved.
    ///
    /// Spawning the bare binary name surfaces a clear `NotFound` error in core
    /// instead of silently falling back to another agent.
    fn unresolved_launch(&self, spec: Option<&SessionSpec>) -> AcpLaunch {
        let config = self.config();
        let program = config
            .executable()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(config.spec().binary));
        self.compose_launch(program, Vec::new(), spec)
    }

    fn compose_launch(
        &self,
        program: PathBuf,
        args_prefix: Vec<String>,
        spec: Option<&SessionSpec>,
    ) -> AcpLaunch {
        let config = self.config();
        let mut args = args_prefix;
        args.extend(config.spec().acp_args.iter().map(|arg| (*arg).to_string()));
        args.extend(config.extra_args().iter().cloned());
        let mut env = config.env().to_vec();
        if let Some(spec) = spec {
            args.extend(spec.extra_args.iter().cloned());
            for (key, value) in &spec.env {
                if let Some(existing) = env.iter_mut().find(|(k, _)| k == key) {
                    existing.1 = value.clone();
                } else {
                    env.push((key.clone(), value.clone()));
                }
            }
        }
        AcpLaunch { program, args, env }
    }

    async fn read_version(&self, resolved: &ResolvedProgram) -> VersionProbe {
        let config = self.config();
        let spec = config.spec();
        let mut command = tokio::process::Command::new(&resolved.program);
        command
            .args(&resolved.args_prefix)
            .args(spec.version_args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (key, value) in config.env() {
            command.env(key, value);
        }
        #[cfg(windows)]
        {
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return VersionProbe::Missing;
            }
            Err(error) => {
                debug!(
                    provider_id = %spec.id,
                    %error,
                    "Preset CLI version probe could not spawn"
                );
                return VersionProbe::Unavailable;
            }
        };

        match tokio::time::timeout(VERSION_TIMEOUT, child.wait_with_output()).await {
            Ok(Ok(output)) => VersionProbe::Output {
                stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            },
            Ok(Err(error)) => {
                debug!(
                    provider_id = %spec.id,
                    %error,
                    "Preset CLI version probe failed"
                );
                VersionProbe::Unavailable
            }
            Err(_) => VersionProbe::TimedOut,
        }
    }

    async fn discover_models(&self) -> Result<Vec<ModelInfo>> {
        let Some(resolved) = self.resolve_program() else {
            return Ok(Vec::new());
        };
        let cwd = env::temp_dir();
        let lease = self
            .pool
            .acquire(
                &format!("{}:metadata", self.id()),
                &self.launch_for(&resolved, None),
                &[],
                "__models__",
                &cwd,
                Path::new(""),
            )
            .await?;
        let conn = lease.connection();
        let (id, setup) = conn.session_new(&cwd, Path::new("")).await?;
        if conn.session_close(&id).await.is_err() {
            debug!(
                provider_id = %self.id(),
                "Preset ACP model probe session did not close cleanly"
            );
        }
        Ok(extract_models_from_setup(&setup))
    }

    async fn models(&self, refresh: bool) -> Result<Vec<ModelInfo>> {
        if !refresh && let Some(models) = self.models.lock().clone() {
            return Ok(models);
        }
        let models = match self.discover_models().await {
            Ok(models) => models,
            Err(error) => {
                debug!(
                    provider_id = %self.id(),
                    %error,
                    "Preset ACP model discovery failed"
                );
                return Ok(Vec::new());
            }
        };
        *self.models.lock() = Some(models.clone());
        Ok(models)
    }
}

/// Outcome of the `<binary> --version` pre-flight probe.
enum VersionProbe {
    /// The executable disappeared between discovery and spawn.
    Missing,
    /// The CLI could not be spawned or exited abnormally; the ACP handshake decides.
    Unavailable,
    /// The CLI ignored `--version` and kept running; the ACP handshake decides.
    TimedOut,
    /// Captured output lines.
    Output { stdout: String, stderr: String },
}

impl VersionProbe {
    fn version(&self) -> Option<String> {
        match self {
            VersionProbe::Output { stdout, stderr } => parse_preset_version(stdout, stderr),
            _ => None,
        }
    }
}

#[async_trait]
impl AcpFlavor for PresetAcpFlavor {
    fn id(&self) -> ProviderId {
        self.config().provider_id()
    }

    fn supports_external_sessions(&self) -> bool {
        self.config().spec().supports_external_sessions
    }

    fn external_session_timestamp(&self, timestamp: &str) -> Option<i64> {
        braid_core::usage_analytics::parse_rfc3339_ms(timestamp)
    }

    async fn side_question(
        &self,
        conn: &AcpConnection,
        id: &str,
        question: &str,
    ) -> Result<String> {
        if self.id() != minimax::PROVIDER_ID {
            return Err(BraidError::not_implemented("side question"));
        }
        let question = question.trim();
        if question.is_empty() || question.chars().count() > 4096 {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Expected a question of 1–4096 characters",
            ));
        }
        let result = conn
            .request(
                "mcode/session/btw",
                serde_json::json!({
                    "sessionId": id,
                    "question": question,
                }),
            )
            .await
            .map_err(|err| {
                if is_optional_method_missing(&err) {
                    BraidError::not_implemented("mcode/session/btw")
                } else {
                    err
                }
            })?;
        result
            .get("answer")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| BraidError::new(BraidError::INTERNAL, "Missing MiniMax side answer"))
    }

    fn display_name(&self) -> &str {
        self.config().display_name()
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        match self.resolve_program() {
            Some(resolved) => self.launch_for(&resolved, Some(spec)),
            None => self.unresolved_launch(Some(spec)),
        }
    }

    async fn probe(&self) -> ProviderInfo {
        let spec = self.config().spec();
        let Some(resolved) = self.resolve_program() else {
            let mut info = self.base_info(ProviderStatus::NotInstalled);
            info.status_detail = Some(spec.install_guidance.to_string());
            return info;
        };

        let mut info = self.base_info(ProviderStatus::NotInstalled);
        info.executable = Some(resolved.display_path().to_string_lossy().into_owned());

        // 1. Lightweight pre-flight: `<binary> --version` proves the CLI is runnable
        //    without creating an ACP session.
        let version_probe = self.read_version(&resolved).await;
        if matches!(version_probe, VersionProbe::Missing) {
            info.status_detail = Some(spec.install_guidance.to_string());
            return info;
        }
        info.version = version_probe.version();

        // 2. ACP `initialize` handshake confirms protocol support and login state.
        let pool = AcpProcessPool::new(AcpPoolConfig {
            request_timeout: PROBE_TIMEOUT,
            shutdown_grace: PROBE_SHUTDOWN_GRACE,
            ..AcpPoolConfig::default()
        });
        let result = pool
            .acquire(
                &info.id,
                &self.launch_for(&resolved, None),
                &[],
                "__probe__",
                &env::temp_dir(),
                Path::new(""),
            )
            .await;

        match result {
            Ok(lease) => {
                let init = lease.connection().initialize_result();
                let caps = &init.agent_capabilities;
                info.status = ProviderStatus::Ready;
                if info.version.is_none() {
                    info.version = init
                        .agent_info
                        .as_ref()
                        .map(|agent| agent.version.clone())
                        .filter(|version| !version.is_empty());
                }
                info.capabilities = ProviderCapabilities {
                    load_session: caps.supports_load_session() || caps.supports_resume_session(),
                    images: caps.prompt_capabilities.image,
                    set_model: true,
                    set_mode: true,
                    slash_commands: true,
                    plan: true,
                    usage: false,
                };
            }
            Err(error) => {
                let detail = error.message.to_ascii_lowercase();
                if looks_like_auth_failure(&detail) {
                    info.status = ProviderStatus::NotLoggedIn;
                    info.status_detail = Some(spec.login_hint().to_string());
                } else {
                    info.status = ProviderStatus::Error;
                    info.status_detail = Some(if detail.contains("timed out") {
                        format!(
                            "{} 的 ACP initialize 握手超时（12 秒）。请确认 `{} {}` 能进入 ACP stdio 模式。",
                            spec.display_name,
                            spec.binary,
                            spec.acp_args.join(" ")
                        )
                    } else {
                        format!(
                            "{} 的 ACP initialize 握手失败。请在终端运行 `{} {}` 检查输出，并确认 CLI 已更新到支持 ACP 的版本。",
                            spec.display_name,
                            spec.binary,
                            spec.acp_args.join(" ")
                        )
                    });
                }
            }
        }

        pool.shutdown_all().await;
        info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        self.models(false).await
    }

    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.models(true).await
    }

    async fn list_commands(
        &self,
        pool: &AcpProcessPool,
        cwd: Option<&Path>,
    ) -> Result<Vec<SlashCommand>> {
        let Some(resolved) = self.resolve_program() else {
            return Ok(Vec::new());
        };
        let temp = env::temp_dir();
        let session_cwd = cwd.unwrap_or(&temp).to_path_buf();
        let result = async {
            let lease = pool
                .acquire(
                    &format!("{}:metadata", self.id()),
                    &self.launch_for(&resolved, None),
                    &[],
                    "__commands__",
                    &temp,
                    Path::new(""),
                )
                .await?;
            lease
                .connection()
                .probe_available_commands(&session_cwd, Duration::from_millis(750))
                .await
        }
        .await;
        Ok(result.unwrap_or_default())
    }

    async fn configure_session(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        spec: &SessionSpec,
    ) -> Result<()> {
        let config = self.config();
        let preset = config.spec();
        if let Some(model) = spec
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            debug!(
                provider_id = %preset.id,
                session_id = %session_id,
                model,
                "Configuring preset ACP session model"
            );
            if let Err(error) = conn.set_model_default(session_id, model).await {
                warn!(
                    provider_id = %preset.id,
                    session_id = %session_id,
                    model,
                    %error,
                    "Failed to configure preset ACP model; degrading to Notice"
                );
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!(
                        "设置 {} 模型 `{model}` 失败，已保持默认模型：{error}",
                        preset.display_name
                    ),
                );
            }
        }

        if let Some(effort) = spec.effort.as_ref() {
            match apply_effort(conn, session_id, effort).await {
                Ok(Some(value)) => {
                    debug!(
                        provider_id = %preset.id,
                        session_id = %session_id,
                        effort = %value,
                        "Configured preset ACP thought level"
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    warn!(
                        provider_id = %preset.id,
                        session_id = %session_id,
                        %error,
                        "Failed to configure preset ACP thought level; degrading to Notice"
                    );
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!(
                            "设置 {} 思考强度失败，已保持当前强度：{error}",
                            preset.display_name
                        ),
                    );
                }
            }
        }

        if let Some(mode) = spec
            .mode
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            debug!(
                provider_id = %preset.id,
                session_id = %session_id,
                mode,
                "Configuring preset ACP session mode"
            );
            if let Err(error) = conn.set_mode_default(session_id, mode).await {
                warn!(
                    provider_id = %preset.id,
                    session_id = %session_id,
                    mode,
                    %error,
                    "Failed to configure preset ACP mode; degrading to Notice"
                );
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!(
                        "设置 {} 模式 `{mode}` 失败，已保持默认模式：{error}",
                        preset.display_name
                    ),
                );
            }
        }

        Ok(())
    }

    async fn set_effort(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        effort: Option<Effort>,
    ) -> Result<()> {
        let Some(effort) = effort else {
            return Ok(());
        };
        match apply_effort(conn, session_id, &effort).await {
            Ok(Some(value)) => {
                debug!(
                    provider_id = %self.id(),
                    session_id = %session_id,
                    effort = %value,
                    "Updated preset ACP thought level"
                );
                Ok(())
            }
            Ok(None) => Ok(()),
            Err(error) if is_optional_method_missing(&error) => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn extra_mapping(&self, update: &Value) -> Vec<TaskEvent> {
        crate::map_ask_question_tool_call(update)
    }
}

/// Returns the advertised reasoning-effort control, when the agent exposes one.
///
/// Matches ACP's `category == "thought_level"` as well as the `effort` /
/// `reasoning_effort` variants used by newer agents.
pub fn effort_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options.iter().find(|option| {
        matches!(
            normalize_key(option.effective_category()).as_str(),
            "thoughtlevel"
                | "effort"
                | "reasoningeffort"
                | "reasoning"
                | "thinking"
                | "thinkinglevel"
        )
    })
}

/// Maps a Braid [`Effort`] onto the agent's advertised value vocabulary.
///
/// Falls back to the canonical lowercase value when the agent does not advertise
/// matching choices.
pub fn effort_option_value(effort: &Effort, option: Option<&SessionConfigOption>) -> String {
    if let Some(option) = option {
        for choice in option.flat_options() {
            if effort_aliases(effort).contains(&normalize_key(&choice.value).as_str()) {
                return choice.value.clone();
            }
        }
    }
    fallback_effort_value(effort).to_string()
}

/// Applies a reasoning effort to the advertised `thought_level` / `effort` option.
///
/// Returns `Ok(None)` when the agent does not advertise an effort control (the
/// switch is silently skipped) and `Ok(Some(value))` with the applied value.
pub async fn apply_effort(
    conn: &AcpConnection,
    session_id: &str,
    effort: &Effort,
) -> Result<Option<String>> {
    let options = conn.session_config_options(session_id);
    let Some(option) = effort_config_option(&options) else {
        return Ok(None);
    };
    let config_id = option.id.clone();
    let value = effort_option_value(effort, Some(option));
    conn.set_config_option(session_id, &config_id, value.clone())
        .await?;
    Ok(Some(value))
}

fn effort_aliases(effort: &Effort) -> &'static [&'static str] {
    match effort {
        Effort::Low => &["low", "minimal", "light"],
        Effort::Medium => &["medium", "med", "default", "normal", "standard"],
        Effort::High => &["high"],
        Effort::XHigh => &["xhigh", "extra", "extrahigh", "veryhigh"],
        Effort::Max => &["max", "maximum", "ultra"],
    }
}

fn fallback_effort_value(effort: &Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh => "xhigh",
        Effort::Max => "max",
    }
}

fn normalize_key(value: &str) -> String {
    value
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Returns true when an optional ACP method is simply not implemented (`-32601`).
pub fn is_optional_method_missing(error: &BraidError) -> bool {
    error
        .message
        .starts_with(&format!("JSON-RPC error ({JSONRPC_METHOD_NOT_FOUND}):"))
}

/// Returns true when an ACP error payload hints at a missing/expired login.
pub fn looks_like_auth_failure(detail_lowercase: &str) -> bool {
    [
        "auth",
        "login",
        "log in",
        "sign in",
        "unauthorized",
        "forbidden",
        "api key",
        "credential",
        "401",
        "403",
        "-32000",
        "登录",
        "认证",
        "授权",
    ]
    .iter()
    .any(|hint| detail_lowercase.contains(hint))
}

/// Parses a version token from `<binary> --version` output.
///
/// Accepts `"kimi 1.2.3"`, `"v1.2.3"`, and `"1.2.3"`.
pub fn parse_preset_version(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;

    for token in first_line.split_whitespace() {
        let cleaned = token
            .trim_start_matches('v')
            .trim_end_matches([',', '.', ';']);
        if cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Some(cleaned.to_string());
        }
    }
    // Only accept a non-numeric banner (for example `kimi-code (1.2.3)`) when it
    // actually carries a digit, otherwise users would see `Kimi Code` as a version.
    first_line
        .chars()
        .any(|c| c.is_ascii_digit())
        .then(|| first_line.to_string())
}

/// Upper bound for reading a batch shim script.
#[cfg(windows)]
const SHIM_READ_LIMIT: u64 = 64 * 1024;

/// Resolves a discovered CLI path, unwrapping npm `.cmd` shims on Windows.
pub fn resolve_runtime_program(executable: &Path) -> ResolvedProgram {
    #[cfg(windows)]
    if let Some(resolved) = unwrap_windows_shim(executable) {
        return resolved;
    }
    ResolvedProgram::new(executable)
}

/// Finds a preset executable, preferring an explicit user override.
///
/// Lookup order: configured path/name -> `PATH` -> platform-standard install
/// directories (`%APPDATA%\npm`, `%LOCALAPPDATA%\Programs`, `~/.local/bin`,
/// `~/.npm-global/bin`, ...).
pub fn find_preset_program(
    spec: &PresetAcpSpec,
    configured: Option<&Path>,
) -> Option<ResolvedProgram> {
    if let Some(configured) = configured {
        if configured.as_os_str().is_empty() {
            return None;
        }
        let found = if has_path_separator(configured) || configured.is_absolute() {
            configured.is_file().then(|| configured.to_path_buf())
        } else {
            search_path(configured).or_else(|| search_standard_dirs(spec.binary))
        };
        return found.map(|path| resolve_runtime_program(&path));
    }
    search_path(Path::new(spec.binary))
        .or_else(|| search_standard_dirs(spec.binary))
        .map(|path| resolve_runtime_program(&path))
}

fn has_path_separator(path: &Path) -> bool {
    let text = path.to_string_lossy();
    text.contains('/') || text.contains('\\')
}

/// Searches `PATH` for `command`, honoring `PATHEXT` ordering on Windows.
pub fn search_path(command: &Path) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(found) = first_candidate_in(&dir, command) {
            return Some(found);
        }
    }
    None
}

/// Searches platform-standard install directories for a preset CLI.
pub fn search_standard_dirs(binary: &str) -> Option<PathBuf> {
    standard_install_candidates(binary)
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Returns the platform-standard candidate paths for a preset CLI.
pub fn standard_install_candidates(binary: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            let npm_dir = PathBuf::from(appdata).join("npm");
            candidates.push(npm_dir.join(format!("{binary}.cmd")));
            candidates.push(npm_dir.join(format!("{binary}.exe")));
            candidates.push(npm_dir.join("node_modules").join(format!("{binary}.exe")));
        }
        if let Some(local_appdata) = env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_appdata);
            candidates.push(
                base.join("Programs")
                    .join(binary)
                    .join(format!("{binary}.exe")),
            );
            candidates.push(
                base.join("Programs")
                    .join(binary)
                    .join("bin")
                    .join(format!("{binary}.exe")),
            );
            candidates.push(base.join(binary).join("bin").join(format!("{binary}.exe")));
        }
        if let Some(profile) = env::var_os("USERPROFILE") {
            let home = PathBuf::from(profile);
            candidates.push(
                home.join(".local")
                    .join("bin")
                    .join(format!("{binary}.exe")),
            );
            candidates.push(
                home.join(".local")
                    .join("bin")
                    .join(format!("{binary}.cmd")),
            );
            candidates.push(home.join(".bun").join("bin").join(format!("{binary}.exe")));
            candidates.push(
                home.join("scoop")
                    .join("shims")
                    .join(format!("{binary}.exe")),
            );
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = env::var_os("HOME") {
            let home = PathBuf::from(home);
            candidates.push(home.join(".local").join("bin").join(binary));
            candidates.push(home.join(".npm-global").join("bin").join(binary));
            candidates.push(home.join(".bun").join("bin").join(binary));
        }
        candidates.push(Path::new("/usr/local/bin").join(binary));
        candidates.push(Path::new("/opt/homebrew/bin").join(binary));
    }
    candidates
}

fn first_candidate_in(dir: &Path, command: &Path) -> Option<PathBuf> {
    for name in executable_candidates(command) {
        let full = dir.join(name);
        if full.is_file() {
            return Some(full);
        }
    }
    None
}

fn executable_candidates(command: &Path) -> Vec<std::ffi::OsString> {
    #[cfg(windows)]
    {
        if command.extension().is_some() {
            return vec![command.as_os_str().to_owned()];
        }
        // Prefer real executables over POSIX shell shims that npm also writes.
        let base = command.as_os_str().to_string_lossy().into_owned();
        vec![
            format!("{base}.exe").into(),
            format!("{base}.cmd").into(),
            format!("{base}.bat").into(),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![command.as_os_str().to_owned()]
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Unwraps an npm `.cmd`/`.bat` shim into `node.exe <entry.js>`.
///
/// Custom wrapper scripts that do not delegate to a `node_modules` JS entry are
/// preserved untouched so user-authored shims keep working.
#[cfg(windows)]
fn unwrap_windows_shim(shim: &Path) -> Option<ResolvedProgram> {
    let is_batch = shim
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if !is_batch {
        return None;
    }
    let metadata = shim.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > SHIM_READ_LIMIT {
        return None;
    }
    let content = std::fs::read_to_string(shim).ok()?;
    let parent = shim.parent()?;
    let entry = parse_npm_shim_entry(&content)?;
    let script = parent.join(entry.replace('\\', std::path::MAIN_SEPARATOR_STR));
    if !script.is_file() {
        return None;
    }
    let node = node_executable(parent)?;
    Some(ResolvedProgram {
        program: node,
        args_prefix: vec![script.to_string_lossy().into_owned()],
        shim: Some(shim.to_path_buf()),
    })
}

/// Extracts the relative `node_modules\...\*.js` entry from an npm shim script.
#[cfg(windows)]
fn parse_npm_shim_entry(content: &str) -> Option<String> {
    let normalized = content.replace('/', "\\");
    let lowercase = normalized.to_ascii_lowercase();
    for (index, _) in lowercase.match_indices("node_modules\\") {
        let rest = &normalized[index..];
        let end = rest
            .find(|c: char| {
                c.is_whitespace() || c == '"' || c == '\'' || c == '^' || c == '%' || c == '>'
            })
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches(['.', '\\']);
        let lowered = candidate.to_ascii_lowercase();
        if lowered.ends_with(".js") || lowered.ends_with(".mjs") || lowered.ends_with(".cjs") {
            return Some(candidate.to_string());
        }
    }
    None
}

/// Locates `node.exe` for an unwrapped npm shim.
#[cfg(windows)]
fn node_executable(shim_dir: &Path) -> Option<PathBuf> {
    let local = shim_dir.join("node.exe");
    if local.is_file() {
        return Some(local);
    }
    if let Some(found) = search_path(Path::new("node.exe")) {
        return Some(found);
    }
    for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
        let candidate = dir.join("node.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for key in ["ProgramFiles", "ProgramW6432"] {
        if let Some(root) = env::var_os(key) {
            let candidate = PathBuf::from(root).join("nodejs").join("node.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(local_appdata) = env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local_appdata)
            .join("Programs")
            .join("nodejs")
            .join("node.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    use std::fs;

    use braid_core::provider::{EventSink, Provider, SinkMessage};
    use braid_protocol::{ApprovalPolicy, ContentBlock, QuestionAnswer, QuestionReplyMode};
    use serde_json::json;
    use tokio::sync::mpsc;
    use tokio::time::timeout;

    use super::*;

    static TEST_PRESET: PresetAcpSpec = PresetAcpSpec {
        id: "wp104-test",
        display_name: "WP-104 Test Agent",
        binary: "braid-wp104-unavailable-agent",
        acp_args: &["acp"],
        version_args: &["--version"],
        login_command: "`braid-wp104-test login`",
        install_guidance: "未找到 WP-104 测试 CLI。请安装后在 PATH 中可用。",
        login_guidance: "WP-104 测试 CLI 需要登录，请运行 `braid-wp104-test login`。",
        supports_external_sessions: false,
    };

    /// Locates the shared `fake_agent` test binary built by `cargo test`.
    fn fake_agent_path() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let profile_dir = exe.parent()?.parent()?;
        for name in ["fake_agent.exe", "fake_agent"] {
            let candidate = profile_dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    #[test]
    fn builtin_presets_keep_kimi_and_minimax_cli_profiles_in_sync() {
        assert_eq!(BUILTIN_PRESETS.len(), 2);
        assert_eq!(preset_spec("kimi"), Some(&kimi::PRESET));
        assert_eq!(preset_spec("minimax"), Some(&minimax::PRESET));
        assert_eq!(preset_spec("Kimi"), None);

        assert_eq!(kimi::PRESET.display_name, "Kimi Code");
        assert_eq!(kimi::PRESET.binary, "kimi");
        assert_eq!(kimi::PRESET.acp_args, ["acp"]);
        assert_eq!(kimi::PRESET.version_args, ["--version"]);
        assert!(kimi::PRESET.login_command.contains("`kimi"));
        assert!(kimi::PRESET.login_guidance.contains('`'));

        assert_eq!(minimax::PRESET.display_name, "MiniMax Code");
        assert_eq!(minimax::PRESET.binary, "mcode");
        assert_eq!(minimax::PRESET.acp_args, ["acp"]);
        assert_eq!(minimax::PRESET.login_command, "`mcode login`");
        assert!(minimax::PRESET.login_guidance.contains("`mcode login`"));
        assert!(kimi::PRESET.provider_id() == "kimi");
        assert!(minimax::PRESET.provider_id() == "minimax");
    }

    #[test]
    fn preset_config_carries_overrides_into_the_launch_profile() {
        let config = PresetAcpConfig::new(&kimi::PRESET)
            .with_executable("C:\\tools\\kimi\\kimi.cmd")
            .with_extra_args(vec!["--log-level".into(), "warn".into()])
            .with_env(vec![("KIMI_HOME".into(), "C:\\data".into())])
            .with_process_mode(ProcessMode::PerTask);
        assert_eq!(config.provider_id(), "kimi");
        assert_eq!(config.display_name(), "Kimi Code");
        assert_eq!(
            config.executable(),
            Some(Path::new("C:\\tools\\kimi\\kimi.cmd"))
        );
        assert_eq!(config.extra_args(), ["--log-level", "warn"]);
        assert_eq!(
            config.env(),
            [("KIMI_HOME".to_string(), "C:\\data".to_string())]
        );
        assert_eq!(config.process_mode(), ProcessMode::PerTask);

        let flavor = PresetAcpFlavor::new(config, AcpProcessPool::default());
        let spec = SessionSpec {
            task_id: "task-1".into(),
            cwd: std::env::temp_dir(),
            additional_dirs: Vec::new(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec!["--verbose".into()],
            env: vec![("KIMI_HOME".into(), "D:\\override".into())],
            raw_log_path: std::env::temp_dir().join("wp104.jsonl"),
        };
        let launch = flavor.launch(&spec);
        assert_eq!(launch.program, PathBuf::from("C:\\tools\\kimi\\kimi.cmd"));
        assert_eq!(
            launch.args,
            ["acp", "--log-level", "warn", "--verbose"],
            "preset ACP args must precede overrides"
        );
        assert_eq!(
            launch.env,
            [("KIMI_HOME".to_string(), "D:\\override".to_string())],
            "spec env must override preset env"
        );
    }

    #[test]
    fn parse_preset_version_accepts_common_cli_outputs() {
        assert_eq!(
            parse_preset_version("kimi 1.2.3\n", ""),
            Some("1.2.3".into())
        );
        assert_eq!(parse_preset_version("v0.9.0", ""), Some("0.9.0".into()));
        assert_eq!(
            parse_preset_version("", "mcode acp 2.0.1"),
            Some("2.0.1".into())
        );
        assert_eq!(parse_preset_version("", ""), None);
    }

    #[test]
    fn effort_option_detection_and_alias_mapping_follow_config_options() {
        let thought_level: SessionConfigOption = serde_json::from_value(json!({
            "id": "thought_level",
            "name": "Thinking Level",
            "category": "thought_level",
            "type": "select",
            "currentValue": "medium",
            "options": [
                {"value": "minimal", "name": "Minimal"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
                {"value": "extra-high", "name": "Extra high"}
            ]
        }))
        .unwrap();
        let effort_alias: SessionConfigOption = serde_json::from_value(json!({
            "id": "reasoningEffort",
            "name": "Reasoning effort",
            "category": "effort",
            "currentValue": "low",
            "options": [{"value": "low", "name": "Low"}, {"value": "max", "name": "Max"}]
        }))
        .unwrap();
        let model: SessionConfigOption = serde_json::from_value(json!({
            "id": "model",
            "category": "model",
            "currentValue": "kimi-k2",
            "options": [{"value": "kimi-k2", "name": "Kimi K2"}]
        }))
        .unwrap();

        let options = vec![model.clone(), thought_level.clone(), effort_alias];
        assert_eq!(
            effort_config_option(&options).map(|option| option.id.as_str()),
            Some("thought_level")
        );

        assert_eq!(
            effort_option_value(&Effort::Low, Some(&thought_level)),
            "minimal",
            "advertised aliases win over canonical values"
        );
        assert_eq!(
            effort_option_value(&Effort::XHigh, Some(&thought_level)),
            "extra-high"
        );
        assert_eq!(
            effort_option_value(&Effort::Max, Some(&thought_level)),
            "max",
            "unadvertised levels fall back to the canonical value"
        );
        assert_eq!(effort_option_value(&Effort::Medium, None), "medium");
        assert_eq!(effort_option_value(&Effort::XHigh, None), "xhigh");
        assert!(effort_config_option(&[model]).is_none());
    }

    #[test]
    fn auth_failure_and_optional_method_detection_stay_generic() {
        assert!(looks_like_auth_failure(
            "json-rpc error (-32000): authentication required"
        ));
        assert!(looks_like_auth_failure("401 unauthorized"));
        assert!(looks_like_auth_failure("请先登录"));
        assert!(!looks_like_auth_failure("method not found"));

        let missing = BraidError::new(
            BraidError::INTERNAL,
            "JSON-RPC error (-32601): Method not found: session/set_mode",
        );
        assert!(is_optional_method_missing(&missing));
        let other = BraidError::new(BraidError::INTERNAL, "JSON-RPC error (-1): boom");
        assert!(!is_optional_method_missing(&other));
    }

    #[test]
    fn standard_install_candidates_cover_platform_npm_locations() {
        let candidates = standard_install_candidates("kimi");
        assert!(!candidates.is_empty());
        #[cfg(windows)]
        {
            assert!(
                candidates
                    .iter()
                    .any(|path| path.ends_with(Path::new("npm").join("kimi.cmd"))),
                "Windows must fall back to %APPDATA%\\npm\\kimi.cmd"
            );
            assert!(
                candidates
                    .iter()
                    .any(|path| path.ends_with(Path::new("Programs").join("kimi").join("kimi.exe")))
            );
        }
        #[cfg(not(windows))]
        {
            assert!(
                candidates
                    .iter()
                    .any(|path| path.ends_with(Path::new(".local/bin/kimi")))
            );
            assert!(
                candidates
                    .iter()
                    .any(|path| path.ends_with(".npm-global/bin/kimi"))
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_npm_cmd_shim_unwraps_to_node_and_js_entry() {
        let root = tempfile::tempdir().unwrap();
        let npm_dir = root.path().join("AppData 漫游 npm");
        let entry = npm_dir
            .join("node_modules")
            .join("@moonshot-ai")
            .join("kimi-code")
            .join("bin")
            .join("kimi.js");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, "// fake entry\n").unwrap();
        fs::write(npm_dir.join("node.exe"), b"").unwrap();
        let shim = npm_dir.join("kimi.cmd");
        fs::write(
            &shim,
            "@ECHO off\r\nSETLOCAL\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) \
ELSE (\r\n  SET \"_prog=node\"\r\n)\r\nendLocal & \"%_prog%\" \"%dp0%\\node_modules\\@moonshot-ai\\kimi-code\\bin\\kimi.js\" %*\r\n",
        )
        .unwrap();

        let resolved = resolve_runtime_program(&shim);
        assert_eq!(resolved.program, npm_dir.join("node.exe"));
        assert_eq!(
            resolved.args_prefix,
            vec![entry.to_string_lossy().into_owned()]
        );
        assert_eq!(resolved.shim.as_deref(), Some(shim.as_path()));
        assert_eq!(resolved.display_path(), shim.as_path());
    }

    #[cfg(windows)]
    #[test]
    fn custom_cmd_shims_and_unknown_entries_are_left_untouched() {
        let root = tempfile::tempdir().unwrap();
        let custom = root.path().join("自定义 wrapper.cmd");
        fs::write(&custom, "@echo off\r\necho kimi 1.0.0\r\n").unwrap();
        let resolved = resolve_runtime_program(&custom);
        assert_eq!(resolved.program, custom);
        assert!(resolved.args_prefix.is_empty());
        assert!(resolved.shim.is_none());

        let missing_entry = root.path().join("dangling.cmd");
        fs::write(
            &missing_entry,
            "@echo off\r\nnode \"%dp0%\\node_modules\\ghost\\bin\\ghost.js\" %*\r\n",
        )
        .unwrap();
        let resolved = resolve_runtime_program(&missing_entry);
        assert_eq!(
            resolved.program, missing_entry,
            "a shim whose JS entry is missing must not be unwrapped"
        );
    }

    #[test]
    fn parse_npm_shim_entry_handles_forward_and_backward_slashes() {
        #[cfg(windows)]
        {
            assert_eq!(
                parse_npm_shim_entry(
                    "node \"%dp0%\\node_modules\\@minimax-ai\\code\\dist\\cli.mjs\" %*"
                ),
                Some("node_modules\\@minimax-ai\\code\\dist\\cli.mjs".to_string())
            );
            assert_eq!(
                parse_npm_shim_entry("node '%dp0%/node_modules/pkg/bin/run.cjs' %*"),
                Some("node_modules\\pkg\\bin\\run.cjs".to_string())
            );
            assert_eq!(parse_npm_shim_entry("@echo off\r\nexit /b 0\r\n"), None);
        }
    }

    #[tokio::test]
    async fn probe_reports_not_installed_with_install_guidance() {
        let provider = preset_acp_provider(
            PresetAcpConfig::new(&TEST_PRESET).with_executable(
                std::env::temp_dir()
                    .join("braid-wp104-missing")
                    .join("wp104-agent.cmd"),
            ),
        );
        let info = provider.probe().await;
        assert_eq!(info.id, "wp104-test");
        assert_eq!(info.display_name, "WP-104 Test Agent");
        assert_eq!(info.status, ProviderStatus::NotInstalled);
        assert!(info.executable.is_none());
        assert_eq!(
            info.status_detail.as_deref(),
            Some(TEST_PRESET.install_guidance)
        );
        assert_eq!(provider.pool().active_process_count().await, 0);
    }

    #[tokio::test]
    async fn fake_agent_probe_reports_ready_with_version_capabilities_and_no_residue() {
        let Some(agent) = fake_agent_path() else {
            eprintln!("skipping: fake_agent binary is not built in this profile");
            return;
        };
        let provider =
            preset_acp_provider(PresetAcpConfig::new(&TEST_PRESET).with_executable(agent));
        let info = provider.probe().await;
        assert_eq!(info.status, ProviderStatus::Ready);
        assert_eq!(info.version.as_deref(), Some("0.1.0"));
        assert!(info.executable.is_some());
        assert!(info.capabilities.load_session);
        assert!(info.capabilities.images);
        assert!(info.capabilities.set_model);
        assert!(info.capabilities.set_mode);
        assert!(info.capabilities.slash_commands);
        assert!(info.capabilities.plan);
        assert_eq!(
            provider.pool().active_process_count().await,
            0,
            "probe must not leave pooled processes behind"
        );
    }

    #[tokio::test]
    async fn fake_agent_probe_maps_auth_failures_to_not_logged_in_with_login_hint() {
        let Some(agent) = fake_agent_path() else {
            eprintln!("skipping: fake_agent binary is not built in this profile");
            return;
        };
        let provider = preset_acp_provider(
            PresetAcpConfig::new(&TEST_PRESET)
                .with_executable(agent)
                .with_extra_args(vec!["--auth-required".into()]),
        );
        let info = provider.probe().await;
        assert_eq!(info.status, ProviderStatus::NotLoggedIn);
        let detail = info.status_detail.unwrap_or_default();
        assert_eq!(detail, TEST_PRESET.login_guidance);
        assert!(detail.contains("`braid-wp104-test login`"));
        assert_eq!(provider.pool().active_process_count().await, 0);
    }

    #[tokio::test]
    async fn fake_agent_model_discovery_caches_and_refreshes() {
        let Some(agent) = fake_agent_path() else {
            eprintln!("skipping: fake_agent binary is not built in this profile");
            return;
        };
        let provider =
            preset_acp_provider(PresetAcpConfig::new(&TEST_PRESET).with_executable(agent));
        let models = provider.list_models().await.unwrap();
        assert!(
            models
                .iter()
                .any(|model| model.id == "fake-fast" && model.is_default)
        );
        assert!(models.iter().any(|model| model.id == "fake-smart"));
        let smart = models
            .iter()
            .find(|model| model.id == "fake-smart")
            .unwrap();
        assert_eq!(smart.efforts, [Effort::Low, Effort::High]);
        assert_eq!(provider.list_models().await.unwrap(), models);
        assert_eq!(provider.list_models_fresh().await.unwrap(), models);
    }

    async fn collect_turn(rx: &mut mpsc::UnboundedReceiver<SinkMessage>) -> String {
        timeout(Duration::from_secs(10), async {
            let mut text = String::new();
            while let Some(message) = rx.recv().await {
                match message.event {
                    TaskEvent::MessageDelta { text: delta, .. } => text.push_str(&delta),
                    TaskEvent::TurnCompleted { .. } => return text,
                    _ => {}
                }
            }
            text
        })
        .await
        .expect("timed out waiting for the fake ACP turn")
    }

    #[tokio::test]
    async fn fake_agent_session_applies_model_mode_and_thought_level() {
        let Some(agent) = fake_agent_path() else {
            eprintln!("skipping: fake_agent binary is not built in this profile");
            return;
        };
        let provider =
            preset_acp_provider(PresetAcpConfig::new(&TEST_PRESET).with_executable(agent));
        let cwd = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                SessionSpec {
                    task_id: "wp104-task".into(),
                    cwd: cwd.path().to_path_buf(),
                    additional_dirs: Vec::new(),
                    model: Some("fake-smart".into()),
                    mode: Some("accept-edits".into()),
                    effort: Some(Effort::Low),
                    approval_policy: ApprovalPolicy::Ask,
                    extra_args: Vec::new(),
                    env: Vec::new(),
                    raw_log_path: cwd.path().join("wp104-session.jsonl"),
                },
                EventSink::new("wp104-task".into(), tx),
            )
            .await
            .unwrap();
        assert!(!session.provider_session_id().is_empty());

        session
            .prompt(
                "wp104".into(),
                vec![ContentBlock::Text {
                    text: "wp104".into(),
                }],
            )
            .await
            .unwrap();
        let reply = collect_turn(&mut rx).await;
        assert!(reply.contains("model=fake-smart"), "reply was: {reply}");
        assert!(reply.contains("mode=accept-edits"), "reply was: {reply}");
        assert!(
            reply.contains("thought=low"),
            "advertised effort values must be applied: {reply}"
        );

        // Runtime effort switching reuses the advertised `thought_level` option.
        session.set_effort(Some(Effort::High)).await.unwrap();
        session
            .prompt(
                "wp104-high".into(),
                vec![ContentBlock::Text {
                    text: "wp104-high".into(),
                }],
            )
            .await
            .unwrap();
        let reply = collect_turn(&mut rx).await;
        assert!(
            reply.contains("thought=high"),
            "runtime effort switching must reach the agent: {reply}"
        );
        session.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn fake_agent_preset_supports_elicitation_and_ask_question_fallback() {
        let Some(agent) = fake_agent_path() else {
            eprintln!("skipping: fake_agent binary is not built in this profile");
            return;
        };
        let provider =
            preset_acp_provider(PresetAcpConfig::new(&TEST_PRESET).with_executable(agent));
        let cwd = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                SessionSpec {
                    task_id: "wp104-question-task".into(),
                    cwd: cwd.path().to_path_buf(),
                    additional_dirs: Vec::new(),
                    model: None,
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    extra_args: Vec::new(),
                    env: Vec::new(),
                    raw_log_path: cwd.path().join("wp104-questions.jsonl"),
                },
                EventSink::new("wp104-question-task".into(), tx),
            )
            .await
            .unwrap();

        // 1. Standard ACP `elicitation/create` roundtrip (BlockingRpc).
        session
            .prompt(
                "t-elicit".into(),
                vec![ContentBlock::Text {
                    text: "elicitation_form".into(),
                }],
            )
            .await
            .unwrap();
        let request_id = timeout(Duration::from_secs(10), async {
            while let Some(message) = rx.recv().await {
                if let TaskEvent::QuestionRequested {
                    request_id,
                    mode: QuestionReplyMode::BlockingRpc,
                    questions,
                    ..
                } = message.event
                {
                    assert_eq!(questions.len(), 4);
                    return request_id;
                }
            }
            panic!("expected BlockingRpc QuestionRequested from preset ACP provider");
        })
        .await
        .expect("timed out waiting for elicitation/create");

        session
            .respond_question(
                &request_id,
                vec![
                    QuestionAnswer {
                        question_id: "env".into(),
                        selected_option_ids: vec!["prod".into()],
                        selected_labels: vec!["Production".into()],
                        custom_text: None,
                    },
                    QuestionAnswer {
                        question_id: "checks".into(),
                        selected_option_ids: vec!["lint".into(), "test".into()],
                        selected_labels: vec!["代码检查".into(), "单元测试".into()],
                        custom_text: None,
                    },
                    QuestionAnswer {
                        question_id: "retries".into(),
                        selected_option_ids: Vec::new(),
                        selected_labels: Vec::new(),
                        custom_text: Some("2".into()),
                    },
                    QuestionAnswer {
                        question_id: "dry_run".into(),
                        selected_option_ids: vec!["true".into()],
                        selected_labels: vec!["是".into()],
                        custom_text: None,
                    },
                ],
                false,
            )
            .await
            .unwrap();

        let reply = collect_turn(&mut rx).await;
        assert!(reply.contains("accept"), "reply was: {reply}");
        assert!(reply.contains("prod"), "reply was: {reply}");

        // 2. Fallback `AskUserQuestion` tool_call mapping (PromptReply).
        session
            .prompt(
                "t-fallback".into(),
                vec![ContentBlock::Text {
                    text: "ask_question_fallback".into(),
                }],
            )
            .await
            .unwrap();
        let mut fallback_seen = 0usize;
        timeout(Duration::from_secs(10), async {
            while let Some(message) = rx.recv().await {
                match message.event {
                    TaskEvent::QuestionRequested {
                        request_id,
                        mode: QuestionReplyMode::PromptReply,
                        questions,
                        ..
                    } => {
                        assert_eq!(request_id, "call_ask_fallback_1");
                        assert_eq!(questions.len(), 1);
                        fallback_seen += 1;
                    }
                    TaskEvent::TurnCompleted { .. } => break,
                    _ => {}
                }
            }
        })
        .await
        .expect("timed out waiting for AskUserQuestion fallback turn");
        assert_eq!(
            fallback_seen, 1,
            "fallback AskUserQuestion must emit exactly once per tool call"
        );

        session.shutdown().await.unwrap();
    }
}
