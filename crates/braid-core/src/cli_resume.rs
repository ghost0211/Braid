//! Native CLI session resume command generation, mutual-exclusion detaching, and
//! cross-platform external terminal launching (contract v1.39).

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;

use braid_protocol::{ProviderConfig, SshHostConfig, Task, TaskCliResumeInfo, TaskStatus};
use braid_store::Store;

use crate::approval::ApprovalBroker;
use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::question::QuestionBroker;
use crate::registry::ProviderRegistry;
use crate::scheduler::TaskScheduler;
use crate::session::SessionManager;
use crate::ssh::{Ssh, posix_quote, provider_host, valid_absolute_path};
use crate::support::map_store_error;

/// Antigravity Desktop internal prefix persisted by Braid on imported desktop sessions.
const AGY_DESKTOP_PREFIX: &str = "desktop:";
/// Default `--app-data-dir` name used by Antigravity Desktop.
const AGY_DESKTOP_APP_DATA_DIR: &str = "antigravity";

/// Context dependencies required to resolve native CLI resume metadata and perform
/// mutual-exclusion handoff safely.
pub(crate) struct CliResumeContext<'a> {
    pub store: &'a Store,
    pub registry: &'a Arc<ProviderRegistry>,
    pub event_bus: &'a Arc<EventBus>,
    pub approvals: &'a Arc<ApprovalBroker>,
    pub questions: &'a Arc<QuestionBroker>,
    pub scheduler: &'a Arc<TaskScheduler>,
    pub sessions: &'a Arc<SessionManager>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SupportedCliKind {
    Codex,
    Claude,
    OpenCode,
    Pi,
    Kimi,
    Agy,
}

impl SupportedCliKind {
    fn from_kind_str(kind: &str) -> Option<Self> {
        match kind {
            "codex" => Some(Self::Codex),
            "claude" => Some(Self::Claude),
            "opencode" => Some(Self::OpenCode),
            "pi" => Some(Self::Pi),
            "kimi" => Some(Self::Kimi),
            "agy" => Some(Self::Agy),
            _ => None,
        }
    }

    fn default_binary(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Kimi => "kimi",
            Self::Agy => "agy",
        }
    }

    fn remote_host_command(self, host: &SshHostConfig) -> Option<&str> {
        let raw = match self {
            Self::Codex => host.codex_command.as_deref(),
            Self::Claude => host.claude_command.as_deref(),
            Self::OpenCode => host.opencode_command.as_deref(),
            Self::Pi => host.pi_command.as_deref(),
            Self::Agy => host.agy_command.as_deref(),
            Self::Kimi => None,
        };
        raw.map(str::trim).filter(|s| !s.is_empty())
    }

    fn default_local_can_sync_back(self) -> bool {
        matches!(
            self,
            Self::Codex | Self::Claude | Self::OpenCode | Self::Kimi | Self::Agy
        )
    }
}

enum ParsedProvider {
    Local(SupportedCliKind),
    Remote {
        host_id: String,
        kind: SupportedCliKind,
    },
    Unsupported {
        is_remote: bool,
        reason: String,
    },
}

fn parse_provider(provider_id: &str) -> ParsedProvider {
    if let Some(rest) = provider_id.strip_prefix("ssh:") {
        let Some((host_id, kind_str)) = rest.split_once(':') else {
            return ParsedProvider::Unsupported {
                is_remote: true,
                reason: format!("无效的 SSH 远端 Agent 标识「{provider_id}」。"),
            };
        };
        if host_id.trim().is_empty() {
            return ParsedProvider::Unsupported {
                is_remote: true,
                reason: format!("无效的 SSH 远端 Agent 标识「{provider_id}」。"),
            };
        }
        if kind_str.starts_with("acp:") {
            return ParsedProvider::Unsupported {
                is_remote: true,
                reason: "远端自定义 ACP Agent 暂不支持自动生成原生 CLI 恢复命令。".into(),
            };
        }
        return match SupportedCliKind::from_kind_str(kind_str) {
            Some(kind) => ParsedProvider::Remote {
                host_id: host_id.to_owned(),
                kind,
            },
            None => ParsedProvider::Unsupported {
                is_remote: true,
                reason: format!("当前远端 Agent（{kind_str}）暂不支持原生 CLI 接续。"),
            },
        };
    }

    if provider_id == "mock" {
        return ParsedProvider::Unsupported {
            is_remote: false,
            reason: "Mock 测试 Agent 不支持原生 CLI 接续。".into(),
        };
    }

    if provider_id.starts_with("acp:") {
        return ParsedProvider::Unsupported {
            is_remote: false,
            reason: "自定义 ACP Agent 暂不支持自动生成原生 CLI 恢复命令。".into(),
        };
    }

    match SupportedCliKind::from_kind_str(provider_id) {
        Some(kind) => ParsedProvider::Local(kind),
        None => ParsedProvider::Unsupported {
            is_remote: false,
            reason: format!("当前 Agent（{provider_id}）暂不支持原生 CLI 接续。"),
        },
    }
}

/// Pure query returning native CLI resume command metadata without detaching any live session.
pub(crate) async fn task_cli_resume_info(
    ctx: CliResumeContext<'_>,
    task_id: &str,
) -> Result<TaskCliResumeInfo> {
    ctx.event_bus.flush().await;
    let task = load_task(ctx.store, task_id).await?;
    build_task_cli_resume_info(ctx.store, ctx.registry, &task).await
}

/// Mutual-exclusion handoff core: rejects running/starting/awaiting-approval tasks with
/// `CONFLICT`, verifies resume support, releases Braid's live in-memory session handle so
/// the native CLI has exclusive history access, and returns [`TaskCliResumeInfo`].
pub(crate) async fn task_detach_for_cli(
    ctx: CliResumeContext<'_>,
    task_id: &str,
) -> Result<TaskCliResumeInfo> {
    ctx.event_bus.flush().await;
    let task = load_task(ctx.store, task_id).await?;

    // Fast-fail conflict check before computing resume metadata so running/awaiting tasks
    // always receive a clear CONFLICT error instructing the user to stop the active turn first.
    if is_task_busy(&task, ctx.scheduler, ctx.approvals, ctx.questions) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "任务正在运行或等待审批，请先停止当前轮次后再切回原生 CLI。",
        ));
    }

    let info = build_task_cli_resume_info(ctx.store, ctx.registry, &task).await?;
    if !info.supported {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            info.unsupported_reason
                .unwrap_or_else(|| "当前任务不支持在原生 CLI 中继续。".into()),
        ));
    }

    // Re-checks active/approval/scheduler/question state atomically under the per-task lock,
    // shuts down any live session handle, and marks the task Disconnected.
    ctx.sessions.detach_active_session(task_id).await?;
    Ok(info)
}

/// Performs [`task_detach_for_cli`] mutual-exclusion release and opens a platform system
/// terminal executing the native resume command safely.
pub(crate) async fn task_open_in_external_terminal(
    ctx: CliResumeContext<'_>,
    task_id: &str,
) -> Result<()> {
    let info = task_detach_for_cli(ctx, task_id).await?;

    if !info.is_remote {
        let cwd_path = Path::new(&info.cwd);
        let metadata = tokio::fs::metadata(cwd_path).await.map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("任务工作目录不存在或不可访问「{}」：{err}", info.cwd),
            )
        })?;
        if !metadata.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("任务工作目录不是有效文件夹：「{}」", info.cwd),
            ));
        }
    }

    tokio::task::spawn_blocking(move || spawn_external_terminal(&info))
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("拉起系统终端任务异常终止：{err}"),
            )
        })?
}

async fn load_task(store: &Store, task_id: &str) -> Result<Task> {
    store
        .tasks()
        .get(task_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, format!("任务 '{task_id}' 不存在。")))
}

fn is_task_busy(
    task: &Task,
    scheduler: &TaskScheduler,
    approvals: &ApprovalBroker,
    questions: &QuestionBroker,
) -> bool {
    matches!(
        task.status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    ) || scheduler.is_tracked(&task.id)
        || approvals
            .list_pending()
            .iter()
            .any(|pending| pending.task_id == task.id)
        || questions.has_pending_blocking(&task.id)
}

async fn build_task_cli_resume_info(
    store: &Store,
    registry: &ProviderRegistry,
    task: &Task,
) -> Result<TaskCliResumeInfo> {
    let workspace = store
        .workspaces()
        .get(&task.workspace_id)
        .await
        .map_err(map_store_error)?;
    let workspace_is_remote = workspace
        .as_ref()
        .is_some_and(|ws| ws.ssh_host_id.is_some());
    let parsed = parse_provider(&task.provider);
    let is_remote = workspace_is_remote
        || provider_host(&task.provider).is_some()
        || matches!(
            parsed,
            ParsedProvider::Remote { .. }
                | ParsedProvider::Unsupported {
                    is_remote: true,
                    ..
                }
        );

    let cwd = if task.cwd.trim().is_empty() {
        workspace
            .as_ref()
            .map(|ws| ws.path.clone())
            .unwrap_or_default()
    } else {
        task.cwd.clone()
    };

    let raw_session_id = task
        .provider_session_id
        .as_deref()
        .filter(|id| !id.trim().is_empty());

    let is_agy = matches!(
        parsed,
        ParsedProvider::Local(SupportedCliKind::Agy)
            | ParsedProvider::Remote {
                kind: SupportedCliKind::Agy,
                ..
            }
    );
    let display_session_id = |raw: Option<&str>| -> Option<String> {
        let raw = raw?;
        if contains_control_chars(raw) {
            return None;
        }
        if is_agy && let Some(stripped) = raw.strip_prefix(AGY_DESKTOP_PREFIX) {
            return (!stripped.trim().is_empty()).then(|| stripped.to_owned());
        }
        Some(raw.to_owned())
    };

    let unsupported = |reason: String, session_id: Option<String>| TaskCliResumeInfo {
        supported: false,
        provider_session_id: session_id,
        command_line: None,
        argv: Vec::new(),
        cwd: cwd.clone(),
        is_remote,
        can_sync_back: false,
        unsupported_reason: Some(reason),
    };

    if task.archived {
        return Ok(unsupported(
            "已归档任务无法在原生 CLI 中继续，请先取消归档。".into(),
            display_session_id(raw_session_id),
        ));
    }

    let Some(raw_session_id) = raw_session_id else {
        return Ok(unsupported(
            "该会话尚未分配原生会话 ID，请先发送至少一条消息。".into(),
            None,
        ));
    };

    if contains_control_chars(raw_session_id) {
        return Ok(unsupported(
            "会话 ID 包含非法控制字符，出于安全原因拒绝生成恢复命令。".into(),
            None,
        ));
    }

    if cwd.trim().is_empty() || contains_control_chars(&cwd) {
        return Ok(unsupported(
            "任务工作目录无效或包含非法控制字符，无法生成原生恢复命令。".into(),
            display_session_id(Some(raw_session_id)),
        ));
    }

    let provider_config = load_provider_config(store, &task.provider).await?;

    match parsed {
        ParsedProvider::Unsupported { reason, .. } => Ok(unsupported(
            reason,
            display_session_id(Some(raw_session_id)),
        )),
        ParsedProvider::Local(kind) => {
            if is_remote {
                return Ok(unsupported(
                    "工作区与 Agent 主机类型不一致，无法生成原生恢复命令。".into(),
                    display_session_id(Some(raw_session_id)),
                ));
            }
            let (effective_session_id, cli_args) = match build_cli_args(kind, raw_session_id, false)
            {
                Ok(pair) => pair,
                Err(reason) => {
                    return Ok(unsupported(
                        reason,
                        display_session_id(Some(raw_session_id)),
                    ));
                }
            };
            let program = match resolve_local_executable(kind, &provider_config) {
                Ok(exe) => exe,
                Err(reason) => return Ok(unsupported(reason, Some(effective_session_id))),
            };

            let mut argv = Vec::with_capacity(1 + cli_args.len());
            argv.push(program);
            argv.extend(cli_args);
            let command_line = format_platform_command(&argv);
            let can_sync_back = resolve_can_sync_back(registry, &task.provider, kind, false);

            Ok(TaskCliResumeInfo {
                supported: true,
                provider_session_id: Some(effective_session_id),
                command_line: Some(command_line),
                argv,
                cwd,
                is_remote: false,
                can_sync_back,
                unsupported_reason: None,
            })
        }
        ParsedProvider::Remote { host_id, kind } => {
            let (effective_session_id, cli_args) = match build_cli_args(kind, raw_session_id, true)
            {
                Ok(pair) => pair,
                Err(reason) => {
                    return Ok(unsupported(
                        reason,
                        display_session_id(Some(raw_session_id)),
                    ));
                }
            };
            if !valid_absolute_path(&cwd) {
                return Ok(unsupported(
                    "远端工作目录路径无效，须为不含 .. 的 POSIX 绝对路径。".into(),
                    Some(effective_session_id),
                ));
            }
            let Some(host) = store
                .ssh_hosts()
                .get(&host_id)
                .await
                .map_err(map_store_error)?
            else {
                return Ok(unsupported(
                    format!("找不到对应的 SSH 远端主机配置「{host_id}」。"),
                    Some(effective_session_id),
                ));
            };
            if !host.enabled {
                return Ok(unsupported(
                    format!("SSH 远端主机「{}」已停用，请在设置中重新启用。", host.name),
                    Some(effective_session_id),
                ));
            }
            if let Err(err) = Ssh::new(host.clone()) {
                return Ok(unsupported(err.to_string(), Some(effective_session_id)));
            }

            let remote_program = match resolve_remote_executable(kind, &host, &provider_config) {
                Ok(exe) => exe,
                Err(reason) => return Ok(unsupported(reason, Some(effective_session_id))),
            };

            let remote_script = build_remote_resume_script(&cwd, &remote_program, &cli_args);

            let mut argv = vec!["ssh".to_owned(), "-t".to_owned()];
            if let Some(port) = host.port {
                argv.push("-p".to_owned());
                argv.push(port.to_string());
            }
            if let Some(user) = host
                .user
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                argv.push("-l".to_owned());
                argv.push(user.to_owned());
            }
            if let Some(identity) = host
                .identity_file
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                argv.push("-i".to_owned());
                argv.push(identity.to_owned());
            }
            argv.extend(host.extra_ssh_args.iter().cloned());
            argv.push("--".to_owned());
            argv.push(host.host.clone());
            argv.push(remote_script);

            let command_line = format_platform_command(&argv);
            let can_sync_back = resolve_can_sync_back(registry, &task.provider, kind, true);

            Ok(TaskCliResumeInfo {
                supported: true,
                provider_session_id: Some(effective_session_id),
                command_line: Some(command_line),
                argv,
                cwd,
                is_remote: true,
                can_sync_back,
                unsupported_reason: None,
            })
        }
    }
}

async fn load_provider_config(store: &Store, provider_id: &str) -> Result<ProviderConfig> {
    let raw = store
        .provider_configs()
        .get(provider_id)
        .await
        .map_err(map_store_error)?;
    let config = raw
        .and_then(|val| serde_json::from_value::<ProviderConfig>(val).ok())
        .unwrap_or_default();
    Ok(config)
}

fn resolve_local_executable(
    kind: SupportedCliKind,
    config: &ProviderConfig,
) -> std::result::Result<String, String> {
    if let Some(custom) = config
        .executable
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if contains_control_chars(custom) {
            return Err("自定义 Agent 可执行路径包含非法控制字符。".into());
        }
        return Ok(custom.to_owned());
    }
    Ok(kind.default_binary().to_owned())
}

fn resolve_remote_executable(
    kind: SupportedCliKind,
    host: &SshHostConfig,
    config: &ProviderConfig,
) -> std::result::Result<String, String> {
    if let Some(custom) = config
        .executable
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if contains_control_chars(custom) || !is_safe_remote_command(custom) {
            return Err("远端 Agent 命令须为命令名或不含 .. 的 POSIX 绝对路径。".into());
        }
        return Ok(custom.to_owned());
    }
    if let Some(host_cmd) = kind.remote_host_command(host) {
        return Ok(host_cmd.to_owned());
    }
    Ok(kind.default_binary().to_owned())
}

fn is_safe_remote_command(command: &str) -> bool {
    if command.starts_with('/') {
        valid_absolute_path(command)
    } else {
        !command.is_empty()
            && !command.starts_with('-')
            && command
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }
}

/// Builds a single-line, double-quote-free POSIX command for interactive SSH session
/// resumption (`ssh -t ... <script>`).
///
/// Non-login SSH command execution starts with a minimal system `PATH` (typically
/// `/usr/bin:/bin`), omitting `~/.local/bin`, `~/.npm-global/bin`, nvm, Homebrew, etc.
/// Prepending standard user/agent bin directories (plus an absolute binary's parent dir)
/// and falling back to `~/.profile` + `nvm.sh` mirrors [`Ssh::agent_argv`] while keeping
/// the script single-line and free of `"` so Windows PowerShell 5.1 passes it intact to
/// `ssh.exe` both via `-EncodedCommand` and clipboard copy-paste.
fn build_remote_resume_script(cwd: &str, remote_program: &str, cli_args: &[String]) -> String {
    let mut path_prefix = String::new();
    if remote_program.starts_with('/')
        && let Some(parent) = Path::new(remote_program).parent()
        && let Some(parent_str) = parent.to_str()
        && !parent_str.is_empty()
        && parent_str != "/"
    {
        path_prefix.push_str(&quote_posix_arg(parent_str));
        path_prefix.push(':');
    }

    let quoted_program = quote_posix_arg(remote_program);
    let mut remote_argv = Vec::with_capacity(1 + cli_args.len());
    remote_argv.push(remote_program.to_owned());
    remote_argv.extend(cli_args.iter().cloned());
    let remote_cmd = format_posix_command(&remote_argv);

    format!(
        "PATH={path_prefix}$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:$HOME/.opencode/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.volta/bin:$HOME/.cargo/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; \
         export PATH; \
         if ! command -v {quoted_program} >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then \
           [ -r $HOME/.profile ] && . $HOME/.profile >/dev/null 2>&1 || :; \
           if [ -r ${{NVM_DIR:-$HOME/.nvm}}/nvm.sh ]; then \
             NVM_DIR=${{NVM_DIR:-$HOME/.nvm}}; export NVM_DIR; \
             . $NVM_DIR/nvm.sh >/dev/null 2>&1; \
             nvm use --silent default >/dev/null 2>&1 || :; \
           fi; \
         fi; \
         cd -P -- {} && exec {remote_cmd}",
        posix_quote(cwd)
    )
}

fn build_cli_args(
    kind: SupportedCliKind,
    raw_session_id: &str,
    is_remote: bool,
) -> std::result::Result<(String, Vec<String>), String> {
    match kind {
        SupportedCliKind::Codex => Ok((
            raw_session_id.to_owned(),
            vec!["resume".to_owned(), raw_session_id.to_owned()],
        )),
        SupportedCliKind::Claude => Ok((
            raw_session_id.to_owned(),
            vec!["--resume".to_owned(), raw_session_id.to_owned()],
        )),
        SupportedCliKind::OpenCode => Ok((
            raw_session_id.to_owned(),
            vec!["--session".to_owned(), raw_session_id.to_owned()],
        )),
        SupportedCliKind::Pi => Ok((
            raw_session_id.to_owned(),
            vec!["--session".to_owned(), raw_session_id.to_owned()],
        )),
        SupportedCliKind::Kimi => Ok((
            raw_session_id.to_owned(),
            vec!["--resume".to_owned(), raw_session_id.to_owned()],
        )),
        SupportedCliKind::Agy => {
            if let Some(stripped) = raw_session_id.strip_prefix(AGY_DESKTOP_PREFIX) {
                if is_remote {
                    return Err("Antigravity 桌面版会话仅支持在本机原生 CLI 中恢复。".into());
                }
                if stripped.trim().is_empty() {
                    return Err("Antigravity 桌面版会话 ID 为空，无法恢复。".into());
                }
                return Ok((
                    stripped.to_owned(),
                    vec![
                        "--app-data-dir".to_owned(),
                        AGY_DESKTOP_APP_DATA_DIR.to_owned(),
                        "--resume".to_owned(),
                        stripped.to_owned(),
                    ],
                ));
            }
            Ok((
                raw_session_id.to_owned(),
                vec!["--resume".to_owned(), raw_session_id.to_owned()],
            ))
        }
    }
}

fn resolve_can_sync_back(
    registry: &ProviderRegistry,
    provider_id: &str,
    kind: SupportedCliKind,
    is_remote: bool,
) -> bool {
    if is_remote {
        return false;
    }
    match registry.get(provider_id) {
        Ok(provider) => provider.supports_external_sessions(),
        Err(_) => kind.default_local_can_sync_back(),
    }
}

fn contains_control_chars(value: &str) -> bool {
    value.chars().any(char::is_control)
}

/// Strictly safe ASCII subset that needs no shell quoting in either POSIX sh or PowerShell.
fn is_safe_bare_token(token: &str) -> bool {
    !token.is_empty()
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/'))
}

/// Quotes one token safely for POSIX shells (`sh`/`bash`/`zsh`).
pub fn quote_posix_arg(arg: &str) -> String {
    if is_safe_bare_token(arg) {
        arg.to_owned()
    } else {
        posix_quote(arg)
    }
}

/// Formats `argv` into a single shell-safe POSIX command line.
pub fn format_posix_command(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| quote_posix_arg(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Always single-quotes `arg` for PowerShell (`'` escaped as `''`).
/// Inside PowerShell single quotes, `$`, `` ` ``, `"`, `;`, `|`, `&`, and Unicode are literal.
pub fn quote_powershell_single(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "''"))
}

/// Quotes one token safely for PowerShell (unquoted only for strictly safe ASCII tokens).
pub fn quote_powershell_arg(arg: &str) -> String {
    if is_safe_bare_token(arg) {
        arg.to_owned()
    } else {
        quote_powershell_single(arg)
    }
}

/// Formats `argv` into a single PowerShell-safe command line (prepending `& ` when the
/// executable itself requires quoting, such as paths containing spaces, `:\`, or CJK).
pub fn format_powershell_command(argv: &[String]) -> String {
    let Some((program, rest)) = argv.split_first() else {
        return String::new();
    };
    let quoted_program = quote_powershell_arg(program);
    let prefix = if quoted_program.starts_with('\'') {
        format!("& {quoted_program}")
    } else {
        quoted_program
    };
    if rest.is_empty() {
        return prefix;
    }
    let formatted_rest = rest
        .iter()
        .map(|arg| quote_powershell_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    format!("{prefix} {formatted_rest}")
}

/// Unconditionally quotes every argument with PowerShell single quotes and uses `&` call operator.
fn format_powershell_strict_invocation(argv: &[String]) -> String {
    let Some((program, rest)) = argv.split_first() else {
        return String::new();
    };
    let mut parts = Vec::with_capacity(2 + rest.len());
    parts.push("&".to_owned());
    parts.push(quote_powershell_single(program));
    parts.extend(rest.iter().map(|arg| quote_powershell_single(arg)));
    parts.join(" ")
}

/// Formats `argv` using the native shell syntax for the current host OS.
pub fn format_platform_command(argv: &[String]) -> String {
    #[cfg(windows)]
    {
        format_powershell_command(argv)
    }
    #[cfg(not(windows))]
    {
        format_posix_command(argv)
    }
}

/// Encodes a PowerShell command string as UTF-16LE Base64 for `-EncodedCommand`.
/// Avoids all `cmd.exe`, Windows Terminal `;` splitting, quote-mangling, and codepage issues.
pub fn encode_powershell_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64_encode(&bytes)
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Structured launch specification for one external terminal emulator candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalTerminalCommand {
    /// Terminal emulator executable name or resolved path.
    pub program: String,
    /// Arguments passed directly to the emulator without shell interpretation.
    pub args: Vec<String>,
    /// Optional local working directory set on the spawned process.
    pub cwd: Option<String>,
    /// On Windows, whether to spawn with `CREATE_NEW_CONSOLE` (true for direct `powershell.exe`).
    pub create_new_console: bool,
}

/// Builds Windows external terminal candidates (`wt.exe`, falling back to `powershell.exe`).
///
/// Uses PowerShell `-NoExit -EncodedCommand <utf16le-base64>` so neither `wt.exe` (`;` splitting),
/// `cmd.exe`, nor ANSI codepages can ever corrupt or inject into CJK/space/quoted arguments.
pub fn build_windows_external_commands(
    info: &TaskCliResumeInfo,
    wt_program: Option<&str>,
) -> Vec<ExternalTerminalCommand> {
    let invocation = format_powershell_strict_invocation(&info.argv);
    let ps_script = if info.is_remote {
        invocation
    } else {
        format!(
            "Set-Location -LiteralPath {}; {}",
            quote_powershell_single(&info.cwd),
            invocation
        )
    };
    let encoded = encode_powershell_utf16le_base64(&ps_script);

    let mut candidates = Vec::with_capacity(2);
    if let Some(wt) = wt_program {
        let mut args = Vec::new();
        // `wt.exe` treats unescaped `;` as a subcommand separator; skip `-d` if `;` appears
        // and let `Set-Location -LiteralPath` inside the encoded script switch directory safely.
        if !info.is_remote && !info.cwd.contains(';') {
            args.push("-d".to_owned());
            args.push(info.cwd.clone());
        }
        args.extend([
            "--".to_owned(),
            "powershell.exe".to_owned(),
            "-NoExit".to_owned(),
            "-EncodedCommand".to_owned(),
            encoded.clone(),
        ]);
        candidates.push(ExternalTerminalCommand {
            program: wt.to_owned(),
            args,
            cwd: (!info.is_remote).then(|| info.cwd.clone()),
            create_new_console: false,
        });
    }

    candidates.push(ExternalTerminalCommand {
        program: "powershell.exe".to_owned(),
        args: vec!["-NoExit".to_owned(), "-EncodedCommand".to_owned(), encoded],
        cwd: (!info.is_remote).then(|| info.cwd.clone()),
        create_new_console: true,
    });
    candidates
}

/// Builds macOS `Terminal.app` launch command via `osascript` with static AppleScript source
/// and the POSIX shell script passed safely through `on run argv` (zero AppleScript interpolation).
pub fn build_macos_external_commands(info: &TaskCliResumeInfo) -> Vec<ExternalTerminalCommand> {
    let shell_cmd = if info.is_remote {
        format_posix_command(&info.argv)
    } else {
        format!(
            "cd -- {} && {}",
            posix_quote(&info.cwd),
            format_posix_command(&info.argv)
        )
    };

    vec![ExternalTerminalCommand {
        program: "osascript".to_owned(),
        args: vec![
            "-e".to_owned(),
            "on run argv".to_owned(),
            "-e".to_owned(),
            "tell application \"Terminal\"".to_owned(),
            "-e".to_owned(),
            "activate".to_owned(),
            "-e".to_owned(),
            "do script (item 1 of argv)".to_owned(),
            "-e".to_owned(),
            "end tell".to_owned(),
            "-e".to_owned(),
            "end run".to_owned(),
            "--".to_owned(),
            shell_cmd,
        ],
        cwd: None,
        create_new_console: false,
    }]
}

/// Builds Linux external terminal emulator candidates in priority order
/// (`x-terminal-emulator`, `gnome-terminal`, `konsole`, `xterm`), passing `argv` directly
/// without any intermediate shell parsing.
pub fn build_linux_external_commands(info: &TaskCliResumeInfo) -> Vec<ExternalTerminalCommand> {
    let cwd = (!info.is_remote).then(|| info.cwd.clone());
    let specs: [(&str, &str); 4] = [
        ("x-terminal-emulator", "-e"),
        ("gnome-terminal", "--"),
        ("konsole", "-e"),
        ("xterm", "-e"),
    ];
    specs
        .into_iter()
        .map(|(emulator, flag)| {
            let mut args = Vec::with_capacity(1 + info.argv.len());
            args.push(flag.to_owned());
            args.extend(info.argv.iter().cloned());
            ExternalTerminalCommand {
                program: emulator.to_owned(),
                args,
                cwd: cwd.clone(),
                create_new_console: false,
            }
        })
        .collect()
}

/// Opens a platform system terminal executing an arbitrary argv safely (used by
/// interactive auth fallback in addition to native CLI session resume).
pub fn spawn_external_command(argv: &[String], cwd: Option<&Path>, is_remote: bool) -> Result<()> {
    spawn_external_command_with_env(argv, cwd, is_remote, &[], &[])
}

/// Launches an arbitrary argv in an external system terminal while applying custom
/// environment overrides and removals (e.g. stripping `CLAUDECODE` and forwarding `cfg.env`).
pub fn spawn_external_command_with_env(
    argv: &[String],
    cwd: Option<&Path>,
    is_remote: bool,
    env: &[(String, String)],
    env_remove: &[String],
) -> Result<()> {
    let cwd_string = cwd
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| std::env::temp_dir().to_string_lossy().into_owned());
    let info = TaskCliResumeInfo {
        supported: !argv.is_empty(),
        provider_session_id: None,
        command_line: None,
        argv: argv.to_vec(),
        cwd: cwd_string,
        is_remote,
        can_sync_back: false,
        unsupported_reason: None,
    };
    spawn_external_terminal_with_env(&info, env, env_remove)
}

fn spawn_external_terminal(info: &TaskCliResumeInfo) -> Result<()> {
    spawn_external_terminal_with_env(info, &[], &[])
}

fn spawn_external_terminal_with_env(
    info: &TaskCliResumeInfo,
    env: &[(String, String)],
    env_remove: &[String],
) -> Result<()> {
    if !info.supported || info.argv.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            info.unsupported_reason
                .clone()
                .unwrap_or_else(|| "当前任务不支持在系统终端中恢复。".into()),
        ));
    }

    #[cfg(windows)]
    let candidates = {
        let wt = resolve_windows_wt();
        build_windows_external_commands(info, wt.as_deref())
    };
    #[cfg(target_os = "macos")]
    let candidates = build_macos_external_commands(info);
    #[cfg(all(unix, not(target_os = "macos")))]
    let candidates = build_linux_external_commands(info);

    let mut last_err: Option<BraidError> = None;
    for spec in candidates {
        match spawn_candidate(&spec, env, env_remove) {
            Ok(()) => return Ok(()),
            Err(err) if err.code == BraidError::PROVIDER_UNAVAILABLE => {
                last_err = Some(err);
            }
            Err(err) => return Err(err),
        }
    }

    Err(last_err.unwrap_or_else(|| {
        BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            "未找到可用的系统终端，请复制原生恢复命令后手动在终端中执行。",
        )
    }))
}

fn spawn_candidate(
    spec: &ExternalTerminalCommand,
    env: &[(String, String)],
    env_remove: &[String],
) -> Result<()> {
    let mut cmd = std::process::Command::new(&spec.program);
    cmd.args(&spec.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for key in env_remove {
        cmd.env_remove(key);
    }
    for (key, value) in env {
        cmd.env(key, value);
    }
    if let Some(dir) = &spec.cwd {
        cmd.current_dir(dir);
    }

    #[cfg(windows)]
    if spec.create_new_console {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }

    cmd.spawn().map(|_| ()).map_err(|err| {
        let code = if err.kind() == std::io::ErrorKind::NotFound {
            BraidError::PROVIDER_UNAVAILABLE
        } else {
            BraidError::INTERNAL
        };
        BraidError::new(code, format!("无法启动系统终端「{}」：{err}", spec.program))
    })
}

#[cfg(windows)]
fn resolve_windows_wt() -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join("wt.exe");
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use async_trait::async_trait;
    use braid_protocol::{
        ApprovalPolicy, ContentBlock, DiffStats, ModelInfo, ProviderCapabilities, ProviderId,
        ProviderInfo, ProviderStatus, ProviderUsage, SshHostConfig, Task, TaskEvent, TaskStatus,
        TurnId, Workspace,
    };
    use braid_store::Store;

    use super::*;
    use crate::BraidCore;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    fn make_workspace(id: &str, path: &str, ssh_host_id: Option<&str>) -> Workspace {
        Workspace {
            id: id.into(),
            name: "测试项目".into(),
            path: path.into(),
            ssh_host_id: ssh_host_id.map(ToOwned::to_owned),
            is_git: true,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        }
    }

    fn make_task(
        id: &str,
        workspace_id: &str,
        provider: &str,
        cwd: &str,
        provider_session_id: Option<&str>,
    ) -> Task {
        Task {
            id: id.into(),
            workspace_id: workspace_id.into(),
            title: "测试任务".into(),
            provider: provider.into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: cwd.into(),
            worktree: None,
            provider_session_id: provider_session_id.map(ToOwned::to_owned),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        }
    }

    fn sample_identity_file() -> &'static str {
        #[cfg(windows)]
        {
            r"C:\Users\alice\.ssh\id_ed25519"
        }
        #[cfg(not(windows))]
        {
            "/home/alice/.ssh/id_ed25519"
        }
    }

    fn make_ssh_host(id: &str) -> SshHostConfig {
        SshHostConfig {
            id: id.into(),
            name: "Ubuntu Dev".into(),
            host: "dev.example.com".into(),
            port: Some(2222),
            user: Some("alice".into()),
            identity_file: Some(sample_identity_file().into()),
            extra_ssh_args: vec!["-4".into(), "-C".into()],
            default_remote_root: Some("/home/alice".into()),
            agy_command: Some("/opt/agy/bin/agy".into()),
            codex_command: Some("/usr/local/bin/codex".into()),
            opencode_command: None,
            pi_command: Some("/home/alice/.local/bin/pi".into()),
            enabled: true,
            claude_command: Some("/home/alice/.local/bin/claude".into()),
        }
    }

    #[tokio::test]
    async fn builds_resume_commands_for_all_builtin_local_agents_and_custom_executables() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let local_cwd = dir.path().join("我的 工作区");
        std::fs::create_dir_all(&local_cwd).unwrap();
        let cwd_str = local_cwd.to_string_lossy().into_owned();
        let ws = make_workspace("ws-local", &cwd_str, None);
        store.workspaces().insert(&ws).await.unwrap();

        // Configure custom executable with spaces & CJK for codex.
        let custom_codex = "/opt/我的 工具/codex cli";
        store
            .provider_configs()
            .set(
                "codex",
                &serde_json::to_value(ProviderConfig {
                    executable: Some(custom_codex.into()),
                    ..ProviderConfig::default()
                })
                .unwrap(),
            )
            .await
            .unwrap();

        let cases: &[(&str, &str, Vec<&str>, bool)] = &[
            (
                "codex",
                "thread-42",
                vec![custom_codex, "resume", "thread-42"],
                true,
            ),
            (
                "claude",
                "claude-uuid-1",
                vec!["claude", "--resume", "claude-uuid-1"],
                true,
            ),
            (
                "opencode",
                "oc-sess-7",
                vec!["opencode", "--session", "oc-sess-7"],
                true,
            ),
            (
                "pi",
                "pi-sess-9",
                vec!["pi", "--session", "pi-sess-9"],
                false,
            ),
            (
                "kimi",
                "kimi-sess-3",
                vec!["kimi", "--resume", "kimi-sess-3"],
                true,
            ),
            (
                "agy",
                "agy-cli-88",
                vec!["agy", "--resume", "agy-cli-88"],
                true,
            ),
            (
                "agy",
                "desktop:agy-desk-99",
                vec![
                    "agy",
                    "--app-data-dir",
                    "antigravity",
                    "--resume",
                    "agy-desk-99",
                ],
                true,
            ),
        ];

        for (idx, (provider, sid, expected_argv, expected_sync)) in cases.iter().enumerate() {
            let task_id = format!("task-local-{idx}");
            let task = make_task(&task_id, &ws.id, provider, &cwd_str, Some(sid));
            store.tasks().insert(&task).await.unwrap();

            let info = core.task_cli_resume_info(&task_id).await.unwrap();
            assert!(info.supported, "provider {provider} should be supported");
            assert!(!info.is_remote);
            assert_eq!(info.cwd, cwd_str);
            assert_eq!(
                info.argv,
                expected_argv
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect::<Vec<_>>()
            );
            assert_eq!(info.can_sync_back, *expected_sync);
            assert!(info.unsupported_reason.is_none());
            assert!(info.command_line.is_some());

            if let Some(stripped) = sid.strip_prefix("desktop:") {
                assert_eq!(info.provider_session_id.as_deref(), Some(stripped));
            } else {
                assert_eq!(info.provider_session_id.as_deref(), Some(*sid));
            }
        }

        // Verify custom executable with spaces + CJK is safely quoted in command_line.
        let codex_info = core.task_cli_resume_info("task-local-0").await.unwrap();
        let cmd = codex_info.command_line.unwrap();
        assert!(cmd.contains("'/opt/我的 工具/codex cli'"), "cmd={cmd}");
        assert!(cmd.contains("resume thread-42"), "cmd={cmd}");

        core.shutdown().await;
    }

    #[tokio::test]
    async fn builds_safe_ssh_remote_resume_commands_for_all_remote_agents() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let host = make_ssh_host("ubuntu-dev");
        store.ssh_hosts().save(&host).await.unwrap();
        let remote_cwd = "/home/alice/研发 项目/it's a repo";
        let ws = make_workspace("ws-remote", remote_cwd, Some(&host.id));
        store.workspaces().insert(&ws).await.unwrap();

        let remote_cases: &[(&str, &str, &str)] = &[
            (
                "ssh:ubuntu-dev:codex",
                "s-codex",
                "/usr/local/bin/codex resume s-codex",
            ),
            (
                "ssh:ubuntu-dev:claude",
                "s-claude",
                "/home/alice/.local/bin/claude --resume s-claude",
            ),
            ("ssh:ubuntu-dev:opencode", "s-oc", "opencode --session s-oc"),
            (
                "ssh:ubuntu-dev:pi",
                "s-pi",
                "/home/alice/.local/bin/pi --session s-pi",
            ),
            (
                "ssh:ubuntu-dev:agy",
                "s-agy",
                "/opt/agy/bin/agy --resume s-agy",
            ),
        ];

        for (idx, (provider, sid, expected_remote_cmd)) in remote_cases.iter().enumerate() {
            let task_id = format!("task-remote-{idx}");
            let task = make_task(&task_id, &ws.id, provider, remote_cwd, Some(sid));
            store.tasks().insert(&task).await.unwrap();

            let info = core.task_cli_resume_info(&task_id).await.unwrap();
            assert!(info.supported, "remote provider {provider} should succeed");
            assert!(info.is_remote);
            assert!(!info.can_sync_back);
            assert_eq!(info.argv[0], "ssh");
            assert_eq!(info.argv[1], "-t");
            assert!(info.argv.windows(2).any(|w| w == ["-p", "2222"]));
            assert!(info.argv.windows(2).any(|w| w == ["-l", "alice"]));
            assert!(
                info.argv
                    .windows(2)
                    .any(|w| w == ["-i", sample_identity_file()])
            );
            assert!(info.argv.contains(&"-4".to_owned()));
            assert!(info.argv.contains(&"-C".to_owned()));
            assert!(info.argv.windows(2).any(|w| w == ["--", "dev.example.com"]));

            let remote_script = info.argv.last().unwrap();
            assert!(
                !remote_script.contains('"'),
                "remote resume script must not contain double quotes (PowerShell 5.1 strips them): {remote_script}"
            );
            assert!(
                !remote_script.contains('\n'),
                "remote resume script must stay single-line: {remote_script}"
            );
            assert!(
                remote_script.contains("$HOME/.local/bin")
                    && remote_script.contains("$HOME/.gemini/antigravity-cli/bin")
                    && remote_script.contains("nvm.sh"),
                "remote resume script must bootstrap user PATH and nvm: {remote_script}"
            );
            if *provider == "ssh:ubuntu-dev:agy" {
                assert!(
                    remote_script.starts_with("PATH=/opt/agy/bin:"),
                    "absolute remote program should prepend its parent dir to PATH: {remote_script}"
                );
            }
            assert!(
                remote_script.ends_with(&format!(
                    "cd -P -- {} && exec {}",
                    posix_quote(remote_cwd),
                    expected_remote_cmd
                )),
                "unexpected remote_script tail: {remote_script}"
            );
            // Single quote inside remote cwd must be POSIX-escaped as '\''.
            assert!(remote_script.contains("it'\\''s a repo"));
        }

        // Remote desktop-prefixed agy session must be rejected cleanly.
        let remote_desk = make_task(
            "task-remote-desk",
            &ws.id,
            "ssh:ubuntu-dev:agy",
            remote_cwd,
            Some("desktop:uuid-1"),
        );
        store.tasks().insert(&remote_desk).await.unwrap();
        let remote_desk_info = core.task_cli_resume_info("task-remote-desk").await.unwrap();
        assert!(!remote_desk_info.supported);
        assert_eq!(
            remote_desk_info.provider_session_id.as_deref(),
            Some("uuid-1")
        );

        // Disabled SSH host returns supported: false.
        let mut disabled_host = host;
        disabled_host.enabled = false;
        store.ssh_hosts().save(&disabled_host).await.unwrap();
        let disabled_info = core.task_cli_resume_info("task-remote-0").await.unwrap();
        assert!(!disabled_info.supported);
        assert!(disabled_info.unsupported_reason.unwrap().contains("停用"));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn prevents_shell_injection_for_special_quotes_metacharacters_and_control_chars() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let host = make_ssh_host("sec-host");
        store.ssh_hosts().save(&host).await.unwrap();
        let malicious_cwd = "/home/alice/$(touch /tmp/pwn); `id` \"中文\" 'q'";
        let ws = make_workspace("ws-sec", malicious_cwd, Some(&host.id));
        store.workspaces().insert(&ws).await.unwrap();

        let malicious_sid = "sess'; rm -rf /; $(whoami) `id` \"$HOME\"";
        let task = make_task(
            "task-sec-inject",
            &ws.id,
            "ssh:sec-host:claude",
            malicious_cwd,
            Some(malicious_sid),
        );
        store.tasks().insert(&task).await.unwrap();

        let info = core.task_cli_resume_info(&task.id).await.unwrap();
        assert!(info.supported);
        // Remote script strictly wraps both cwd and session id in POSIX single quotes.
        let remote_script = info.argv.last().unwrap();
        assert!(
            remote_script.contains(
                "cd -P -- '/home/alice/$(touch /tmp/pwn); `id` \"中文\" '\\''q'\\''' && exec "
            ),
            "remote_script={remote_script}"
        );
        assert!(remote_script.contains("--resume 'sess'\\''; rm -rf /; $(whoami) `id` \"$HOME\"'"));

        // Local POSIX and PowerShell command formatting preserve single-quoted safety.
        let posix_cmd = format_posix_command(&info.argv);
        assert!(!posix_cmd.contains("\"$HOME\"".to_owned().as_str()) || posix_cmd.contains('\''));
        let ps_cmd = format_powershell_command(&[
            r"C:\Program Files\我的 工具\codex.exe".into(),
            "resume".into(),
            "s'; Start-Process calc; $(whoami)".into(),
        ]);
        assert!(ps_cmd.starts_with(
            r"& 'C:\Program Files\我的 工具\codex.exe' resume 's''; Start-Process calc; $(whoami)'"
        ));

        // Control characters (e.g., newline injection) must be rejected outright.
        let newline_task = make_task(
            "task-sec-newline",
            &ws.id,
            "ssh:sec-host:claude",
            "/home/alice/project",
            Some("sess-ok\nrm -rf /"),
        );
        store.tasks().insert(&newline_task).await.unwrap();
        let newline_info = core.task_cli_resume_info(&newline_task.id).await.unwrap();
        assert!(!newline_info.supported);
        assert!(newline_info.command_line.is_none());
        assert!(
            newline_info
                .unsupported_reason
                .unwrap()
                .contains("控制字符")
        );

        core.shutdown().await;
    }

    #[tokio::test]
    async fn returns_unsupported_for_missing_session_id_archived_mock_and_custom_acp() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let cwd = dir.path().to_string_lossy().into_owned();
        let ws = make_workspace("ws-unsup", &cwd, None);
        store.workspaces().insert(&ws).await.unwrap();

        let no_sid = make_task("t-no-sid", &ws.id, "codex", &cwd, None);
        let mut archived = make_task("t-archived", &ws.id, "codex", &cwd, Some("sid-arch"));
        archived.archived = true;
        let mock_task = make_task("t-mock", &ws.id, "mock", &cwd, Some("sid-mock"));
        let custom_acp = make_task("t-acp", &ws.id, "acp:hermes", &cwd, Some("sid-acp"));
        let remote_acp = make_task(
            "t-remote-acp",
            &ws.id,
            "ssh:dev:acp:hermes",
            "/srv/app",
            Some("sid-racp"),
        );
        let empty_desktop = make_task("t-empty-desk", &ws.id, "agy", &cwd, Some("desktop:"));

        for task in [
            no_sid,
            archived,
            mock_task,
            custom_acp,
            remote_acp,
            empty_desktop,
        ] {
            store.tasks().insert(&task).await.unwrap();
        }

        let r_no_sid = core.task_cli_resume_info("t-no-sid").await.unwrap();
        assert!(!r_no_sid.supported);
        assert!(r_no_sid.provider_session_id.is_none());
        assert!(r_no_sid.unsupported_reason.unwrap().contains("会话 ID"));

        let r_arch = core.task_cli_resume_info("t-archived").await.unwrap();
        assert!(!r_arch.supported);
        assert_eq!(r_arch.provider_session_id.as_deref(), Some("sid-arch"));
        assert!(r_arch.unsupported_reason.unwrap().contains("归档"));

        let r_mock = core.task_cli_resume_info("t-mock").await.unwrap();
        assert!(!r_mock.supported);
        assert!(r_mock.unsupported_reason.unwrap().contains("Mock"));

        let r_acp = core.task_cli_resume_info("t-acp").await.unwrap();
        assert!(!r_acp.supported);
        assert!(r_acp.unsupported_reason.unwrap().contains("ACP"));

        let r_racp = core.task_cli_resume_info("t-remote-acp").await.unwrap();
        assert!(!r_racp.supported);
        assert!(r_racp.is_remote);
        assert!(r_racp.unsupported_reason.unwrap().contains("ACP"));

        let r_desk = core.task_cli_resume_info("t-empty-desk").await.unwrap();
        assert!(!r_desk.supported);
        assert!(r_desk.unsupported_reason.unwrap().contains("为空"));

        core.shutdown().await;
    }

    struct TrackingSession {
        session_id: String,
        shutdown_called: Arc<AtomicBool>,
    }

    #[async_trait]
    impl ProviderSession for TrackingSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, _turn_id: TurnId, _content: Vec<ContentBlock>) -> Result<()> {
            Ok(())
        }

        async fn cancel(&self) -> Result<()> {
            Ok(())
        }

        async fn set_model(&self, _model: &str) -> Result<()> {
            Ok(())
        }

        async fn set_mode(&self, _mode: &str) -> Result<()> {
            Ok(())
        }

        async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
            Ok(())
        }

        async fn shutdown(&self) -> Result<()> {
            self.shutdown_called.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    struct TrackingProvider {
        id: &'static str,
        shutdown_called: Arc<AtomicBool>,
    }

    #[async_trait]
    impl Provider for TrackingProvider {
        fn id(&self) -> ProviderId {
            self.id.into()
        }

        fn display_name(&self) -> &str {
            self.id
        }

        fn supports_external_sessions(&self) -> bool {
            true
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: self.id.into(),
                status: ProviderStatus::Ready,
                version: Some("1.0.0".into()),
                executable: Some(self.id.into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: false,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(vec![])
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            _spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            let sid = "codex-live-1".to_owned();
            sink.emit(
                None,
                TaskEvent::SessionStarted {
                    provider_session_id: sid.clone(),
                    models: vec![],
                    modes: vec![],
                    current_model: None,
                    current_mode: None,
                },
            );
            Ok(Box::new(TrackingSession {
                session_id: sid,
                shutdown_called: Arc::clone(&self.shutdown_called),
            }))
        }

        async fn resume(
            &self,
            _spec: SessionSpec,
            provider_session_id: &str,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Ok(Box::new(TrackingSession {
                session_id: provider_session_id.to_owned(),
                shutdown_called: Arc::clone(&self.shutdown_called),
            }))
        }
    }

    #[tokio::test]
    async fn detach_rejects_running_and_awaiting_approval_with_conflict_and_releases_idle_handle() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let shutdown_called = Arc::new(AtomicBool::new(false));
        core.register_provider(Arc::new(TrackingProvider {
            id: "codex",
            shutdown_called: Arc::clone(&shutdown_called),
        }));

        let cwd = dir.path().to_string_lossy().into_owned();
        let ws = make_workspace("ws-mutex", &cwd, None);
        store.workspaces().insert(&ws).await.unwrap();

        // 1. Running task -> rejected with CONFLICT.
        let mut running = make_task("t-running", &ws.id, "codex", &cwd, Some("sid-run"));
        running.status = TaskStatus::Running;
        store.tasks().insert(&running).await.unwrap();
        let err_run = core.task_detach_for_cli("t-running").await.unwrap_err();
        assert_eq!(err_run.code, BraidError::CONFLICT);
        assert!(err_run.message.contains("停止"));

        // 2. AwaitingApproval task -> rejected with CONFLICT.
        let mut awaiting = make_task("t-await", &ws.id, "codex", &cwd, Some("sid-await"));
        awaiting.status = TaskStatus::AwaitingApproval;
        store.tasks().insert(&awaiting).await.unwrap();
        let err_await = core.task_detach_for_cli("t-await").await.unwrap_err();
        assert_eq!(err_await.code, BraidError::CONFLICT);
        assert!(err_await.message.contains("审批"));

        // 3. Starting task -> rejected with CONFLICT.
        let mut starting = make_task("t-start", &ws.id, "codex", &cwd, Some("sid-start"));
        starting.status = TaskStatus::Starting;
        store.tasks().insert(&starting).await.unwrap();
        let err_start = core.task_detach_for_cli("t-start").await.unwrap_err();
        assert_eq!(err_start.code, BraidError::CONFLICT);

        // 4. Idle task with an active in-memory session handle -> shuts down handle & transitions to Disconnected.
        let idle = make_task("t-idle-live", &ws.id, "codex", &cwd, Some("codex-live-1"));
        store.tasks().insert(&idle).await.unwrap();
        core.insert_live_session_for_test(
            "t-idle-live",
            Arc::new(TrackingSession {
                session_id: "codex-live-1".into(),
                shutdown_called: Arc::clone(&shutdown_called),
            }),
        );
        assert!(core.has_live_provider_tasks("codex").await.unwrap());

        let detached_info = core.task_detach_for_cli("t-idle-live").await.unwrap();
        assert!(detached_info.supported);
        assert_eq!(detached_info.argv, vec!["codex", "resume", "codex-live-1"]);
        assert!(detached_info.can_sync_back);
        assert!(
            shutdown_called.load(Ordering::SeqCst),
            "Braid must shut down the live ProviderSession handle before native CLI resumes"
        );
        assert_eq!(
            core.task_get("t-idle-live").await.unwrap().status,
            TaskStatus::Disconnected
        );
        // Active live session map entry must be removed.
        assert!(!core.has_live_session_for_test("t-idle-live"));

        // 5. Calling detach again when already Disconnected is idempotent and succeeds.
        let detached_again = core.task_detach_for_cli("t-idle-live").await.unwrap();
        assert_eq!(detached_again, detached_info);

        // 6. task_open_in_external_terminal rejects running tasks with CONFLICT before any spawn,
        // and rejects missing local working directory with INVALID_PATH after detach.
        let open_running_err = core
            .task_open_in_external_terminal("t-running")
            .await
            .unwrap_err();
        assert_eq!(open_running_err.code, BraidError::CONFLICT);

        let missing_cwd = dir
            .path()
            .join("nonexistent-dir-wp114")
            .to_string_lossy()
            .into_owned();
        let missing_cwd_task = make_task(
            "t-missing-cwd",
            &ws.id,
            "codex",
            &missing_cwd,
            Some("sid-miss"),
        );
        store.tasks().insert(&missing_cwd_task).await.unwrap();
        let open_missing_err = core
            .task_open_in_external_terminal("t-missing-cwd")
            .await
            .unwrap_err();
        assert_eq!(open_missing_err.code, BraidError::INVALID_PATH);

        core.shutdown().await;
    }

    #[test]
    fn external_terminal_builders_produce_injection_safe_commands_for_all_platforms() {
        let local_info = TaskCliResumeInfo {
            supported: true,
            provider_session_id: Some("s'1;calc".into()),
            command_line: Some("codex resume 's'\\''1;calc'".into()),
            argv: vec![
                r"C:\Program Files\我的 工具\codex.exe".into(),
                "resume".into(),
                "s'1;calc".into(),
            ],
            cwd: r"D:\项目 目录\semi;colon".into(),
            is_remote: false,
            can_sync_back: true,
            unsupported_reason: None,
        };

        // Windows: wt.exe + powershell.exe fallback using -EncodedCommand (base64 ASCII only).
        let win = build_windows_external_commands(&local_info, Some(r"C:\Windows\wt.exe"));
        assert_eq!(win.len(), 2);
        assert_eq!(win[0].program, r"C:\Windows\wt.exe");
        // cwd contains `;`, so wt `-d` is omitted and Set-Location inside encoded script handles it.
        assert!(!win[0].args.contains(&"-d".to_owned()));
        let b64 = win[0].args.last().unwrap();
        assert!(
            b64.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')),
            "EncodedCommand must be pure base64"
        );
        // Verify exact UTF-16LE Base64 round-trip to confirm CJK + single-quote escaping is lossless.
        let expected_ps = "Set-Location -LiteralPath 'D:\\项目 目录\\semi;colon'; & 'C:\\Program Files\\我的 工具\\codex.exe' 'resume' 's''1;calc'";
        assert_eq!(b64, &encode_powershell_utf16le_base64(expected_ps));
        assert_eq!(win[1].program, "powershell.exe");
        assert!(win[1].create_new_console);

        // macOS: static AppleScript with command passed via `on run argv`.
        let mac = build_macos_external_commands(&local_info);
        assert_eq!(mac.len(), 1);
        assert_eq!(mac[0].program, "osascript");
        assert!(
            mac[0]
                .args
                .contains(&"do script (item 1 of argv)".to_owned())
        );
        let mac_payload = mac[0].args.last().unwrap();
        assert!(mac_payload.starts_with("cd -- "));
        assert!(mac_payload.contains("'s'\\''1;calc'"));

        // Linux: exact emulator fallback chain passing argv directly without shell.
        let linux = build_linux_external_commands(&local_info);
        let names: Vec<&str> = linux.iter().map(|c| c.program.as_str()).collect();
        assert_eq!(
            names,
            vec!["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"]
        );
        assert_eq!(linux[0].args[0], "-e");
        assert_eq!(linux[1].args[0], "--");
        assert_eq!(linux[1].args[1..], local_info.argv);
        assert_eq!(linux[1].cwd.as_deref(), Some(local_info.cwd.as_str()));

        // Remote SSH info omits local `cd` / `Set-Location`.
        let remote_info = TaskCliResumeInfo {
            supported: true,
            provider_session_id: Some("sid-9".into()),
            command_line: None,
            argv: vec![
                "ssh".into(),
                "-t".into(),
                "--".into(),
                "dev.example.com".into(),
                "cd -P -- '/home/alice/repo' && claude --resume sid-9".into(),
            ],
            cwd: "/home/alice/repo".into(),
            is_remote: true,
            can_sync_back: false,
            unsupported_reason: None,
        };
        let win_remote = build_windows_external_commands(&remote_info, Some("wt.exe"));
        assert!(!win_remote[0].args.contains(&"-d".to_owned()));
        assert!(win_remote[0].cwd.is_none());
        let mac_remote = build_macos_external_commands(&remote_info);
        assert!(!mac_remote[0].args.last().unwrap().starts_with("cd -- "));
        let linux_remote = build_linux_external_commands(&remote_info);
        assert!(linux_remote[0].cwd.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_resume_script_resolves_local_bin_in_minimal_non_login_ssh_env() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let fake_home = temp.path().join("home");
        let local_bin = fake_home.join(".local").join("bin");
        let work_dir = fake_home.join("项目 目录").join("it's a repo");
        std::fs::create_dir_all(&local_bin).unwrap();
        std::fs::create_dir_all(&work_dir).unwrap();

        let agy_bin = local_bin.join("agy");
        std::fs::write(
            &agy_bin,
            "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$PWD\" \"$1\" \"$2\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&agy_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let script = build_remote_resume_script(
            &work_dir.to_string_lossy(),
            "agy",
            &["--resume".into(), "105e0835-test".into()],
        );
        let output = std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .env_clear()
            .env("HOME", &fake_home)
            .env("PATH", "/usr/bin:/bin")
            .output()
            .expect("spawn /bin/sh");

        assert!(
            output.status.success(),
            "script failed: stderr={}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let canonical_work = std::fs::canonicalize(&work_dir).unwrap();
        assert_eq!(
            stdout.trim(),
            format!("{}|--resume|105e0835-test", canonical_work.display())
        );
    }
}
