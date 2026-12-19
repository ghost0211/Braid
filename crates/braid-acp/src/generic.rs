//! Adapter for user-configured ACP stdio agents (local or over SSH).

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::SessionSpec;
use braid_core::ssh::{Ssh, map_ssh_error, posix_quote, valid_absolute_path};
use braid_protocol::{
    CustomAcpProviderConfig, Effort, ModelInfo, NoticeLevel, ProviderCapabilities, ProviderId,
    ProviderInfo, ProviderProcessMode, ProviderStatus, SlashCommand, TaskEvent,
};
use serde_json::Value;
use tokio::sync::Mutex;
use tracing::{debug, warn};

use crate::{
    AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider, ProcessMode,
    ResolvedProgram, apply_effort, extract_models_from_setup, is_optional_method_missing,
    resolve_runtime_program, standard_install_candidates,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_millis(300);

const REMOTE_WHICH_SCRIPT: &str = r#"
case "$1" in /*) export PATH="${1%/*}:$PATH";; esac
if { ! command -v "$1" >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; } &&
   [ -r "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
    nvm use --silent default >/dev/null 2>&1 || :
fi
command -v "$1"
"#;

/// Computes the canonical registered [`ProviderId`] for a custom ACP agent:
/// `acp:<slug>` when local, or `ssh:<host_id>:acp:<slug>` when bound to an SSH host.
pub fn custom_acp_provider_id(id: &str, ssh_host_id: Option<&str>) -> ProviderId {
    match ssh_host_id.map(str::trim).filter(|host| !host.is_empty()) {
        Some(host_id) => format!("ssh:{host_id}:acp:{id}"),
        None => format!("acp:{id}"),
    }
}

/// Validates an unprefixed custom ACP identifier and returns its trimmed form.
pub fn validate_custom_acp_id(id: &str) -> Result<&str> {
    let id = id.trim();
    if !braid_core::ssh::is_valid_custom_acp_slug(id) {
        return Err(invalid(
            "标识须以小写英文字母或数字开头，最多 40 个字符，仅允许小写英文字母、数字、下划线和连字符。",
        ));
    }
    Ok(id)
}

fn is_valid_ssh_host_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_remote_command(command: &str) -> bool {
    if command.is_empty()
        || command.chars().any(char::is_control)
        || command.to_ascii_uppercase().contains("PRIVATE KEY-----")
    {
        return false;
    }
    if command.starts_with('/') {
        valid_absolute_path(command)
    } else {
        !command.starts_with('-')
            && command
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }
}

fn is_valid_posix_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn remote_env_setup(env: &[(String, String)]) -> String {
    env.iter()
        .filter(|(key, _)| is_valid_posix_env_name(key))
        .map(|(key, value)| format!("export {key}={}", posix_quote(value)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Validates and normalizes a user-supplied definition without logging its inputs.
pub fn validate_custom_acp_config(
    mut config: CustomAcpProviderConfig,
) -> Result<CustomAcpProviderConfig> {
    config.id = validate_custom_acp_id(&config.id)?.to_owned();
    config.display_name = config.display_name.trim().to_owned();
    if config.display_name.is_empty() || config.display_name.chars().count() > 60 {
        return Err(invalid("展示名称须为 1 到 60 个字符。"));
    }
    if config.command.trim().is_empty() || config.command.contains(['\r', '\n', '\0']) {
        return Err(invalid("请填写单行可执行命令或路径。"));
    }
    config.command = config.command.trim().to_owned();
    config.ssh_host_id = config
        .ssh_host_id
        .map(|host| host.trim().to_owned())
        .filter(|host| !host.is_empty());
    if let Some(host_id) = &config.ssh_host_id {
        if !is_valid_ssh_host_id(host_id) {
            return Err(invalid("SSH 主机标识无效。"));
        }
        if !is_valid_remote_command(&config.command) {
            return Err(invalid(
                "远端可执行命令须为命令名或 POSIX 绝对路径，不能包含 .. 或控制字符。",
            ));
        }
    }
    if config.args.iter().any(|arg| arg.contains('\0')) {
        return Err(invalid("启动参数不能包含空字符。"));
    }
    config.args.retain(|arg| !arg.trim().is_empty());
    for entry in &mut config.env {
        if entry.key.contains(['=', '\r', '\n', '\0']) || entry.value.contains('\0') {
            return Err(invalid(
                "环境变量键名不能包含等号、换行或空字符，值不能包含空字符。",
            ));
        }
        entry.key = entry.key.trim().to_owned();
    }
    config.env.retain(|entry| !entry.key.is_empty());
    Ok(config)
}

fn invalid(message: &'static str) -> BraidError {
    BraidError::new(BraidError::INVALID_PATH, message)
}

/// Validated launch definition for a generic ACP provider (local or remote over SSH).
#[derive(Clone)]
pub struct GenericAcpConfig {
    definition: CustomAcpProviderConfig,
    remote: Option<Ssh>,
}

impl GenericAcpConfig {
    /// Binds this custom ACP adapter to execute over the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.definition.ssh_host_id = Some(ssh.host().id.clone());
        self.remote = Some(ssh);
        self
    }

    /// Returns `true` when this custom ACP provider runs over SSH.
    pub fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    /// Returns the SSH transport if configured for remote execution.
    pub fn remote(&self) -> Option<&Ssh> {
        self.remote.as_ref()
    }

    /// Returns the validated user definition.
    pub fn definition(&self) -> &CustomAcpProviderConfig {
        &self.definition
    }

    /// Returns the canonical registered provider ID (`acp:<slug>` or `ssh:<host>:acp:<slug>`).
    pub fn provider_id(&self) -> ProviderId {
        match &self.remote {
            Some(ssh) => format!("ssh:{}:acp:{}", ssh.host().id, self.definition.id),
            None => {
                custom_acp_provider_id(&self.definition.id, self.definition.ssh_host_id.as_deref())
            }
        }
    }
}

impl TryFrom<CustomAcpProviderConfig> for GenericAcpConfig {
    type Error = BraidError;

    fn try_from(config: CustomAcpProviderConfig) -> Result<Self> {
        Ok(Self {
            definition: validate_custom_acp_config(config)?,
            remote: None,
        })
    }
}

/// An ACP flavor with user-defined CLI and runtime metadata discovery.
pub struct GenericAcpFlavor {
    config: GenericAcpConfig,
    pool: AcpProcessPool,
    models: Mutex<Option<Vec<ModelInfo>>>,
}

/// ACP provider backed by a configured local or SSH remote CLI.
pub type GenericAcpProvider = AcpProvider<GenericAcpFlavor>;

/// Creates a generic provider with the standard process pool settings.
pub fn generic_acp_provider(config: GenericAcpConfig) -> GenericAcpProvider {
    generic_acp_provider_with_config(
        config,
        AcpPoolConfig {
            request_timeout: PROBE_TIMEOUT,
            ..AcpPoolConfig::default()
        },
    )
}

/// Creates a generic provider with custom pool limits and the configured process mode.
pub fn generic_acp_provider_with_config(
    config: GenericAcpConfig,
    mut pool: AcpPoolConfig,
) -> GenericAcpProvider {
    pool.process_mode = match config.definition.process_mode {
        ProviderProcessMode::Shared => ProcessMode::Shared,
        ProviderProcessMode::PerTask => ProcessMode::PerTask,
    };
    GenericAcpProvider::with_config_and_pool(config, AcpProcessPool::new(pool))
}

impl GenericAcpProvider {
    /// Updates provider metadata while keeping the pool for an unchanged launch profile.
    pub fn with_config_and_pool(config: GenericAcpConfig, pool: AcpProcessPool) -> Self {
        Self::with_pool(
            GenericAcpFlavor {
                config,
                pool: pool.clone(),
                models: Mutex::new(None),
            },
            pool,
        )
    }

    /// Replaces an idle standalone provider configuration after draining its pool.
    pub async fn set_config(&mut self, config: GenericAcpConfig) {
        self.shutdown_pool().await;
        *self = generic_acp_provider_with_config(config, self.pool().config());
    }
}

impl GenericAcpFlavor {
    fn launch_for(&self, resolved: &ResolvedProgram) -> AcpLaunch {
        let mut args = resolved.args_prefix.clone();
        args.extend(self.config.definition.args.iter().cloned());
        AcpLaunch {
            program: resolved.program.clone(),
            args,
            env: self
                .config
                .definition
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        }
    }

    /// Resolves the configured command, unwrapping Windows npm `.cmd` shims.
    fn resolve_program(&self) -> Option<ResolvedProgram> {
        resolve_command(&self.config.definition.command).map(|path| resolve_runtime_program(&path))
    }

    fn launch_for_remote(
        &self,
        ssh: &Ssh,
        extra_args: &[String],
        extra_env: &[(String, String)],
    ) -> AcpLaunch {
        let mut args = self.config.definition.args.clone();
        args.extend(extra_args.iter().cloned());
        let mut env: Vec<(String, String)> = self
            .config
            .definition
            .env
            .iter()
            .map(|entry| (entry.key.clone(), entry.value.clone()))
            .collect();
        for (key, value) in extra_env {
            if let Some(existing) = env.iter_mut().find(|(k, _)| k == key) {
                existing.1 = value.clone();
            } else {
                env.push((key.clone(), value.clone()));
            }
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let setup = remote_env_setup(&env);
        AcpLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh.agent_argv_with_setup(&self.config.definition.command, &arg_refs, &setup),
            env: Vec::new(),
        }
    }

    async fn resolve_remote_cwd(&self, ssh: &Ssh) -> Result<PathBuf> {
        if let Some(root) = ssh
            .host()
            .default_remote_root
            .as_deref()
            .filter(|path| valid_absolute_path(path))
        {
            return Ok(PathBuf::from(root));
        }
        ssh.canonical_dir(None)
            .await
            .map(PathBuf::from)
            .map_err(map_ssh_error)
    }

    async fn discover_models(&self) -> Result<Vec<ModelInfo>> {
        let (launch, spawn_cwd, session_cwd) = if let Some(ssh) = &self.config.remote {
            let remote_cwd = self.resolve_remote_cwd(ssh).await?;
            (
                self.launch_for_remote(ssh, &[], &[]),
                env::temp_dir(),
                remote_cwd,
            )
        } else {
            let Some(resolved) = self.resolve_program() else {
                return Ok(Vec::new());
            };
            let cwd = env::temp_dir();
            (self.launch_for(&resolved), cwd.clone(), cwd)
        };
        let lease = self
            .pool
            .acquire(
                &format!("{}:metadata", self.id()),
                &launch,
                &[],
                "__models__",
                &spawn_cwd,
                Path::new(""),
            )
            .await?;
        let conn = lease.connection();
        let (id, setup) = conn.session_new(&session_cwd, Path::new("")).await?;
        if conn.session_close(&id).await.is_err() {
            debug!(provider_id = %self.id(), "ACP model probe session did not close cleanly");
        }
        Ok(extract_models_from_setup(&setup))
    }

    async fn models(&self, refresh: bool) -> Result<Vec<ModelInfo>> {
        let mut cached = self.models.lock().await;
        if !refresh && let Some(models) = cached.as_ref() {
            return Ok(models.clone());
        }
        let models = match self.discover_models().await {
            Ok(models) => models,
            Err(_) => return Ok(Vec::new()),
        };
        *cached = Some(models.clone());
        Ok(models)
    }
}

#[async_trait]
impl AcpFlavor for GenericAcpFlavor {
    fn id(&self) -> ProviderId {
        self.config.provider_id()
    }

    fn display_name(&self) -> &str {
        &self.config.definition.display_name
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        if let Some(ssh) = &self.config.remote {
            return self.launch_for_remote(ssh, &spec.extra_args, &spec.env);
        }
        let command = &self.config.definition.command;
        let resolved = self
            .resolve_program()
            .unwrap_or_else(|| ResolvedProgram::new(PathBuf::from(command)));
        let mut launch = self.launch_for(&resolved);
        launch.args.extend(spec.extra_args.iter().cloned());
        launch.env.extend(spec.env.iter().cloned());
        launch
    }

    async fn probe(&self) -> ProviderInfo {
        let command = &self.config.definition.command;
        let mut info = ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: ProviderStatus::NotInstalled,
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
        };
        let is_remote = self.config.remote.is_some();
        let launch = if let Some(ssh) = &self.config.remote {
            match ssh.output(REMOTE_WHICH_SCRIPT, &[command.as_str()]).await {
                Ok(output) if output.status.success() => {
                    let resolved = String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .map(str::trim)
                        .find(|line| !line.is_empty())
                        .map(str::to_owned);
                    info.executable = Some(resolved.unwrap_or_else(|| command.clone()));
                    self.launch_for_remote(ssh, &[], &[])
                }
                Ok(_) => {
                    info.status = ProviderStatus::NotInstalled;
                    info.status_detail = Some(format!(
                        "远端主机「{}」未找到可执行文件「{command}」，请确认已安装并在 PATH 中，或填写远端完整 POSIX 路径。",
                        ssh.host().name
                    ));
                    return info;
                }
                Err(error) => {
                    info.status = ProviderStatus::Error;
                    info.status_detail = Some(error.to_string());
                    return info;
                }
            }
        } else {
            let Some(resolved) = self.resolve_program() else {
                info.status_detail = Some(format!(
                    "未找到可执行文件「{command}」，请确认已安装并在 PATH 中，或在设置中填写完整路径。"
                ));
                return info;
            };
            info.executable = Some(resolved.display_path().to_string_lossy().into_owned());
            self.launch_for(&resolved)
        };

        let pool = AcpProcessPool::new(AcpPoolConfig {
            request_timeout: PROBE_TIMEOUT,
            shutdown_grace: PROBE_SHUTDOWN_GRACE,
            ..AcpPoolConfig::default()
        });
        let result = pool
            .acquire(
                &info.id,
                &launch,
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
                info.version = init
                    .agent_info
                    .as_ref()
                    .map(|agent| agent.version.clone())
                    .filter(|version| !version.is_empty());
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
                // A CLI may include its environment in stderr or error payloads.
                let detail = error.message.to_ascii_lowercase();
                if [
                    "auth", "login", "log in", "sign in", "401", "-32000", "登录", "认证",
                ]
                .iter()
                .any(|hint| detail.contains(hint))
                {
                    info.status = ProviderStatus::NotLoggedIn;
                    info.status_detail = Some(
                        if is_remote {
                            "远端 Agent 需要登录。请在远端终端按该 CLI 的说明完成登录后重新检测。"
                        } else {
                            "Agent 需要登录。请在终端按该 CLI 的说明完成登录后重新检测。"
                        }
                        .into(),
                    );
                } else {
                    info.status = ProviderStatus::Error;
                    info.status_detail = Some(
                        if detail.contains("timed out") {
                            "ACP initialize 握手超时（12 秒）。请检查命令是否以 ACP 模式启动。"
                        } else if is_remote {
                            "远端 ACP initialize 握手失败。请在远端终端检查启动命令、参数和 ACP 协议支持。"
                        } else {
                            "ACP initialize 握手失败。请在终端检查启动命令、参数和 ACP 协议支持。"
                        }
                        .into(),
                    );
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
        let temp = env::temp_dir();
        let (launch, session_cwd) = if let Some(ssh) = &self.config.remote {
            let remote_cwd = match cwd.filter(|dir| dir.to_str().is_some_and(valid_absolute_path)) {
                Some(dir) => dir.to_path_buf(),
                None => match self.resolve_remote_cwd(ssh).await {
                    Ok(dir) => dir,
                    Err(_) => return Ok(Vec::new()),
                },
            };
            (self.launch_for_remote(ssh, &[], &[]), remote_cwd)
        } else {
            let Some(resolved) = self.resolve_program() else {
                return Ok(Vec::new());
            };
            (
                self.launch_for(&resolved),
                cwd.unwrap_or(&temp).to_path_buf(),
            )
        };
        let result = async {
            let lease = pool
                .acquire(
                    &format!("{}:metadata", self.id()),
                    &launch,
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
        // 1. Model: prefer modern `session/set_config_option("model", ...)` and fall back to
        //    the legacy `session/set_model` method.
        if let Some(model) = spec
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            debug!(
                session_id = %session_id,
                model,
                "Configuring generic ACP session model"
            );
            if let Err(error) = conn.set_model_default(session_id, model).await
                && !is_optional_method_missing(&error)
            {
                warn!(
                    session_id = %session_id,
                    model,
                    %error,
                    "Failed to configure generic ACP model; degrading to Notice"
                );
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!(
                        "设置 {} 模型 `{model}` 失败，已保持默认模型：{error}",
                        self.display_name()
                    ),
                );
            }
        }

        // 2. Reasoning effort: only when the agent advertises `thought_level` / `effort`.
        if let Some(effort) = spec.effort.as_ref() {
            match apply_effort(conn, session_id, effort).await {
                Ok(Some(value)) => debug!(
                    session_id = %session_id,
                    thought_level = %value,
                    "Configured generic ACP thought_level"
                ),
                Ok(None) => {}
                Err(error) if is_optional_method_missing(&error) => {}
                Err(error) => {
                    warn!(
                        session_id = %session_id,
                        %error,
                        "Failed to configure generic ACP thought level; degrading to Notice"
                    );
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!(
                            "设置 {} 思考强度失败，已保持当前强度：{error}",
                            self.display_name()
                        ),
                    );
                }
            }
        }

        // 3. Mode: prefer `session/set_mode`, falling back to `session/set_config_option`.
        if let Some(mode) = spec
            .mode
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            debug!(
                session_id = %session_id,
                mode,
                "Configuring generic ACP session mode"
            );
            if let Err(error) = conn.set_mode_default(session_id, mode).await
                && !is_optional_method_missing(&error)
            {
                warn!(
                    session_id = %session_id,
                    mode,
                    %error,
                    "Failed to configure generic ACP mode; degrading to Notice"
                );
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!(
                        "设置 {} 模式 `{mode}` 失败，已保持默认模式：{error}",
                        self.display_name()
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
                    session_id = %session_id,
                    thought_level = %value,
                    "Updated generic ACP thought_level"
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

fn resolve_command(command: &str) -> Option<PathBuf> {
    let command_path = Path::new(command);
    let candidates = executable_candidates(command_path);
    if command.contains(['/', '\\']) || command_path.has_root() {
        return candidates
            .iter()
            .find_map(|path| executable(Path::new(path)));
    }
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            if let Some(path) = candidates
                .iter()
                .find_map(|name| executable(&dir.join(name)))
            {
                return Some(path);
            }
        }
    }
    // npm global installs and platform-standard locations may not be on the PATH
    // inherited by a GUI app launched from Explorer or a shortcut.
    standard_install_candidates(command)
        .iter()
        .find_map(|path| executable(path))
}

fn executable(path: &Path) -> Option<PathBuf> {
    let meta = path.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    // Anchor relative paths before the child changes its working directory.
    std::path::absolute(path).ok()
}

fn executable_candidates(command: &Path) -> Vec<OsString> {
    #[cfg(windows)]
    if command.extension().is_none() {
        // std::process::Command handles batch scripts with Windows argument escaping.
        // Do not interpolate user-supplied arguments into a cmd.exe /C string.
        let extensions = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        return extensions
            .split(';')
            .filter(|ext| {
                ext.starts_with('.') && ext[1..].bytes().all(|b| b.is_ascii_alphanumeric())
            })
            .map(|ext| {
                let mut name = command.as_os_str().to_owned();
                name.push(ext);
                name
            })
            .chain(std::iter::once(command.as_os_str().to_owned()))
            .collect();
    }
    vec![command.as_os_str().to_owned()]
}
