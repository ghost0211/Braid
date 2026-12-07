//! Non-interactive OpenSSH transport for POSIX workspaces and agent stdio.

use std::{
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};

use braid_protocol::{SshHostConfig, SshTestResult};
use tokio::process::Command;

const PATH_SETUP: &str = r#"
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
"#;

const AGENT_PATH_SETUP: &str = r#"
if ! command -v "$1" >/dev/null 2>&1 && [ -r "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
    nvm use --silent default >/dev/null 2>&1 || :
fi
"#;

/// SSH configuration or process failure.
#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("无法启动本机 OpenSSH，请确认 ssh 已安装并位于 PATH：{0}")]
    Spawn(#[from] std::io::Error),
    #[error("SSH 命令超时，请检查主机连通性或稍后重试。")]
    Timeout,
    #[error("{0}")]
    Failed(String),
}

/// A validated OpenSSH destination. The same argv construction is used for probes,
/// Git and file operations, and long-lived provider connections.
#[derive(Debug, Clone)]
pub struct Ssh {
    host: SshHostConfig,
    executable: PathBuf,
}

impl Ssh {
    /// Uses the system OpenSSH executable.
    pub fn new(host: SshHostConfig) -> Result<Self, SshError> {
        Self::with_executable(
            host,
            PathBuf::from(if cfg!(windows) { "ssh.exe" } else { "ssh" }),
        )
    }

    /// Uses the specified OpenSSH executable, for example a deterministic test shim.
    pub fn with_executable(host: SshHostConfig, executable: PathBuf) -> Result<Self, SshError> {
        validate(&host)?;
        Ok(Self { host, executable })
    }

    /// Local executable for the process pool.
    pub fn executable(&self) -> &Path {
        &self.executable
    }

    /// Saved settings for the destination.
    pub fn host(&self) -> &SshHostConfig {
        &self.host
    }

    /// Runs a static POSIX script with dynamic inputs supplied as quoted positional arguments.
    pub fn argv(&self, script: &str, args: &[&str]) -> Vec<String> {
        let mut argv = [
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
        ]
        .map(str::to_owned)
        .to_vec();
        if let Some(port) = self.host.port {
            argv.extend(["-p".into(), port.to_string()]);
        }
        if let Some(user) = &self.host.user {
            argv.extend(["-l".into(), user.clone()]);
        }
        if let Some(identity) = &self.host.identity_file {
            argv.extend(["-i".into(), identity.clone()]);
        }
        argv.extend(self.host.extra_ssh_args.iter().cloned());
        argv.extend(["--".into(), self.host.host.clone()]);
        let command = format!("{PATH_SETUP}\n{script}");
        let positional = args
            .iter()
            .map(|s| posix_quote(s))
            .collect::<Vec<_>>()
            .join(" ");
        argv.push(format!(
            "exec sh -lc {} braid {positional}",
            posix_quote(&command)
        ));
        argv
    }

    /// Builds a stdio launch, keeping the remote CLI and its arguments distinct.
    /// A fixed remote home cwd allows sharing one process across task directories.
    pub fn agent_argv(&self, program: &str, args: &[&str]) -> Vec<String> {
        let argv = [program]
            .into_iter()
            .chain(args.iter().copied())
            .collect::<Vec<_>>();
        self.argv(&format!("{AGENT_PATH_SETUP}\nexec \"$@\""), &argv)
    }

    /// Executes a bounded operation that has no stdin.
    pub async fn output(&self, script: &str, args: &[&str]) -> Result<Output, SshError> {
        self.run(self.argv(script, args)).await
    }

    /// Executes a short-lived remote CLI command.
    pub async fn agent_output(&self, program: &str, args: &[&str]) -> Result<Output, SshError> {
        self.run(self.agent_argv(program, args)).await
    }

    async fn run(&self, argv: Vec<String>) -> Result<Output, SshError> {
        let mut command = Command::new(self.executable());
        command.args(argv).stdin(Stdio::null()).kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let output = tokio::time::timeout(Duration::from_secs(45), command.output())
            .await
            .map_err(|_| SshError::Timeout)??;
        if output.status.code() == Some(255) {
            return Err(SshError::Failed(connection_hint(&String::from_utf8_lossy(
                &output.stderr,
            ))));
        }
        Ok(output)
    }

    /// Tests the system and version commands without opening an agent session.
    pub async fn test(&self) -> SshTestResult {
        let base = self
            .output(r#"printf '%s\0%s\0' "$(uname -s)" "$HOME""#, &[])
            .await;
        let base = match base {
            Ok(output) if output.status.success() => output,
            Ok(output) => {
                return SshTestResult {
                    error: Some(failure_message(&output)),
                    ..Default::default()
                };
            }
            Err(error) => {
                return SshTestResult {
                    error: Some(error.to_string()),
                    ..Default::default()
                };
            }
        };
        let data = String::from_utf8_lossy(&base.stdout);
        let mut fields = data.split('\0');
        let os = fields.next().filter(|s| !s.is_empty()).map(str::to_owned);
        let remote_home = fields
            .next()
            .filter(|s| s.starts_with('/'))
            .map(str::to_owned);
        let (git, agy, codex) = tokio::join!(
            self.agent_output("git", &["--version"]),
            self.agent_output(
                self.host.agy_command.as_deref().unwrap_or("agy"),
                &["--version"]
            ),
            self.agent_output(
                self.host.codex_command.as_deref().unwrap_or("codex"),
                &["--version"]
            ),
        );
        let version = |result: Result<Output, SshError>| {
            let output = result.ok().filter(|o| o.status.success())?;
            [&output.stdout, &output.stderr]
                .into_iter()
                .find_map(|bytes| {
                    String::from_utf8_lossy(bytes)
                        .lines()
                        .map(str::trim)
                        .find(|line| !line.is_empty())
                        .map(str::to_owned)
                })
        };
        SshTestResult {
            reachable: true,
            os,
            remote_home,
            git_version: version(git),
            agy_version: version(agy),
            codex_version: version(codex),
            error: None,
        }
    }
}

/// Quotes one shell word, including an empty word or an embedded apostrophe.
pub fn posix_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Turns OpenSSH failures into actionable messages without echoing configuration.
pub fn connection_hint(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("remote host identification has changed") {
        "SSH 主机指纹已变更，请先向管理员核对指纹，再更新本机 known_hosts。".into()
    } else if lower.contains("host key verification failed") || lower.contains("host key is known")
    {
        "SSH 主机尚未受信任。请在本机终端执行 ssh <主机>，核对指纹后接受，再重试。".into()
    } else if lower.contains("permission denied") || lower.contains("authentication failed") {
        "SSH 认证失败。请检查本机 OpenSSH 配置、私钥路径或 ssh-agent，然后重试。".into()
    } else {
        "SSH 连接失败或已断开，请检查主机地址、网络和本机 SSH 配置后重试。".into()
    }
}

/// Formats a failure from a remote command that was reached.
pub fn failure_message(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let message = stderr.trim();
    if message.is_empty() {
        format!("远端命令退出：{}", output.status)
    } else {
        message.chars().take(1000).collect()
    }
}

fn validate(host: &SshHostConfig) -> Result<(), SshError> {
    let id_valid = !host.id.is_empty()
        && host.id.len() <= 64
        && host
            .id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    let words = [&host.host, &host.name]
        .into_iter()
        .map(String::as_str)
        .chain(
            [
                &host.user,
                &host.identity_file,
                &host.default_remote_root,
                &host.agy_command,
                &host.codex_command,
            ]
            .into_iter()
            .flatten()
            .map(String::as_str),
        );
    if !id_valid
        || host.port == Some(0)
        || words.into_iter().any(|word| {
            word.trim().is_empty()
                || word.chars().any(char::is_control)
                || word.to_ascii_uppercase().contains("PRIVATE KEY-----")
        })
    {
        return Err(SshError::Invalid(
            "SSH 主机配置包含空值、非法字符或无效 ID。私钥字段只接受本机文件路径。",
        ));
    }
    if host.host.starts_with('-')
        || !host
            .host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-%".contains(&b))
        || host.user.as_ref().is_some_and(|user| {
            !user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return Err(SshError::Invalid(
            "请填写有效的 SSH 主机名、IP 或 Host 别名，用户名请单独填写。",
        ));
    }
    if host
        .default_remote_root
        .as_deref()
        .is_some_and(|path| !valid_absolute_path(path))
        || [&host.agy_command, &host.codex_command]
            .into_iter()
            .flatten()
            .any(|command| {
                if command.starts_with('/') {
                    !valid_absolute_path(command)
                } else {
                    command.starts_with('-')
                        || !command
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                }
            })
    {
        return Err(SshError::Invalid(
            "远端目录须为 POSIX 绝对路径，Agent 命令须为命令名或 POSIX 绝对路径。",
        ));
    }
    // Permit only narrowly typed options. Free-form OpenSSH options could launch local
    // commands, override connection controls, or enable a subsystem/forwarding instead.
    let mut args = host.extra_ssh_args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "-4" | "-6" | "-C" => {}
            "-o" if args.next().is_some_and(|item| {
                matches!(
                    item,
                    "IdentitiesOnly=yes" | "IdentitiesOnly=no" | "IPQoS=none"
                )
            }) => {}
            _ => {
                return Err(SshError::Invalid(
                    "额外 SSH 参数仅支持 -4、-6、-C、-o IdentitiesOnly=yes/no 和 -o IPQoS=none。其他连接选项请配置到本机 SSH Host 别名。",
                ));
            }
        }
    }
    Ok(())
}

/// Checks that a remote path is absolute and has no traversal or NUL.
pub fn valid_absolute_path(path: &str) -> bool {
    path.starts_with('/') && !path.contains('\0') && !path.split('/').any(|part| part == "..")
}

/// Converts a Rust path carrier to a UTF-8 POSIX path without native path operations.
pub fn path_text(path: &Path) -> Result<&str, SshError> {
    path.as_os_str()
        .to_str()
        .filter(|s| valid_absolute_path(s))
        .ok_or(SshError::Invalid("远端路径须为 POSIX 绝对路径。"))
}
