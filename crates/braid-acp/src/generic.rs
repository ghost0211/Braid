//! Adapter for user-configured ACP stdio agents.

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::SessionSpec;
use braid_protocol::{
    CustomAcpProviderConfig, ModelInfo, ProviderCapabilities, ProviderId, ProviderInfo,
    ProviderProcessMode, ProviderStatus, SlashCommand,
};
use tokio::sync::Mutex;
use tracing::debug;

use crate::{
    AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider,
    JSONRPC_METHOD_NOT_FOUND, ProcessMode, extract_models_from_setup,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_millis(300);

/// Validates an unprefixed custom ACP identifier and returns its trimmed form.
pub fn validate_custom_acp_id(id: &str) -> Result<&str> {
    let id = id.trim();
    let alphanumeric = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if id.len() > 40
        || !id.bytes().next().is_some_and(alphanumeric)
        || !id
            .bytes()
            .all(|b| alphanumeric(b) || b == b'_' || b == b'-')
    {
        return Err(invalid(
            "标识须以小写英文字母或数字开头，最多 40 个字符，仅允许小写英文字母、数字、下划线和连字符。",
        ));
    }
    Ok(id)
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

/// Validated launch definition for a generic ACP provider.
#[derive(Clone)]
pub struct GenericAcpConfig(CustomAcpProviderConfig);

impl TryFrom<CustomAcpProviderConfig> for GenericAcpConfig {
    type Error = BraidError;

    fn try_from(config: CustomAcpProviderConfig) -> Result<Self> {
        Ok(Self(validate_custom_acp_config(config)?))
    }
}

/// An ACP flavor with user-defined CLI and runtime metadata discovery.
pub struct GenericAcpFlavor {
    config: GenericAcpConfig,
    pool: AcpProcessPool,
    models: Mutex<Option<Vec<ModelInfo>>>,
}

/// ACP provider backed by a configured local CLI.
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
    pool.process_mode = match config.0.process_mode {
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
    fn launch_for(&self, program: PathBuf) -> AcpLaunch {
        AcpLaunch {
            program,
            args: self.config.0.args.clone(),
            env: self
                .config
                .0
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        }
    }

    async fn discover_models(&self) -> Result<Vec<ModelInfo>> {
        let Some(program) = resolve_command(&self.config.0.command) else {
            return Ok(Vec::new());
        };
        let cwd = env::temp_dir();
        let launch = self.launch_for(program);
        let lease = self
            .pool
            .acquire(
                &format!("{}:metadata", self.id()),
                &launch,
                &[],
                "__models__",
                &cwd,
                Path::new(""),
            )
            .await?;
        let conn = lease.connection();
        let (id, setup) = conn.session_new(&cwd, Path::new("")).await?;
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
        format!("acp:{}", self.config.0.id)
    }

    fn display_name(&self) -> &str {
        &self.config.0.display_name
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        let command = &self.config.0.command;
        let mut launch =
            self.launch_for(resolve_command(command).unwrap_or_else(|| command.into()));
        launch.args.extend(spec.extra_args.iter().cloned());
        launch.env.extend(spec.env.iter().cloned());
        launch
    }

    async fn probe(&self) -> ProviderInfo {
        let command = &self.config.0.command;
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
        let Some(program) = resolve_command(command) else {
            info.status_detail = Some(format!(
                "未找到可执行文件「{command}」，请确认已安装并在 PATH 中，或在设置中填写完整路径。"
            ));
            return info;
        };

        info.executable = Some(program.to_string_lossy().into_owned());
        let pool = AcpProcessPool::new(AcpPoolConfig {
            request_timeout: PROBE_TIMEOUT,
            shutdown_grace: PROBE_SHUTDOWN_GRACE,
            ..AcpPoolConfig::default()
        });
        let launch = self.launch_for(program);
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
                    load_session: caps.supports_load_session(),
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
                    info.status_detail =
                        Some("Agent 需要登录。请在终端按该 CLI 的说明完成登录后重新检测。".into());
                } else {
                    info.status = ProviderStatus::Error;
                    info.status_detail = Some(
                        if detail.contains("timed out") {
                            "ACP initialize 握手超时（12 秒）。请检查命令是否以 ACP 模式启动。"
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
        let Some(program) = resolve_command(&self.config.0.command) else {
            return Ok(Vec::new());
        };
        let temp = env::temp_dir();
        let cwd = cwd.unwrap_or(&temp);
        let launch = self.launch_for(program);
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
                .probe_available_commands(cwd, Duration::from_millis(750))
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
        if let Some(model) = &spec.model {
            optional_method(conn.set_model(session_id, model).await, "session/set_model")?;
        }
        if let Some(mode) = &spec.mode {
            optional_method(conn.set_mode(session_id, mode).await, "session/set_mode")?;
        }
        Ok(())
    }
}

fn optional_method(result: Result<()>, method: &'static str) -> Result<()> {
    match result {
        Err(error)
            if error
                .message
                .starts_with(&format!("JSON-RPC error ({JSONRPC_METHOD_NOT_FOUND}):")) =>
        {
            debug!(
                method,
                "ACP agent does not implement optional session method"
            );
            Ok(())
        }
        result => result,
    }
}

fn resolve_command(command: &str) -> Option<PathBuf> {
    let command_path = Path::new(command);
    let candidates = executable_candidates(command_path);
    let executable = |path: &Path| {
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
    };
    if command.contains(['/', '\\']) || command_path.has_root() {
        return candidates
            .iter()
            .find_map(|path| executable(Path::new(path)));
    }
    for dir in env::split_paths(&env::var_os("PATH")?) {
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
    None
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
