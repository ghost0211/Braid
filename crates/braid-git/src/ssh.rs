//! Non-interactive OpenSSH transport for POSIX workspaces and agent stdio.

use std::{
    path::{Path, PathBuf},
    process::{Output, Stdio},
    sync::Arc,
    time::Duration,
};

use braid_protocol::{FileReadResult, RemoteDirEntry, SshHostConfig, SshTestResult};
use tokio::process::Command;

const PATH_SETUP: &str = r#"
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
"#;

const AGENT_PATH_SETUP: &str = r#"
case "$1" in /*) export PATH="${1%/*}:$PATH";; esac
if { ! command -v "$1" >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; } &&
   [ -r "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
    nvm use --silent default >/dev/null 2>&1 || :
fi
"#;
const OUTPUT_TIMEOUT: Duration = Duration::from_secs(45);

const CREATE_DIR_SCRIPT: &str = r#"case "$1/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
if [ -d "$1" ]; then exit 46; fi
if [ -e "$1" ] || [ -L "$1" ]; then exit 47; fi
anc=$1
while [ "$anc" != "/" ] && [ -n "$anc" ] && [ ! -e "$anc" ]; do
    next=${anc%/*}
    [ -n "$next" ] || next=/
    [ "$next" != "$anc" ] || break
    anc=$next
done
if [ -d "$anc" ]; then
    real_anc=$(cd -P "$anc" 2>/dev/null && printf '%s' "$PWD")
    case "$real_anc/" in
        */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
    esac
fi
mkdir -p -- "$1" || exit 48
cd -P "$1" || exit 44
case "$PWD/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
printf '%s\0' "$PWD""#;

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
    host: Arc<SshHostConfig>,
    executable: PathBuf,
}

impl Ssh {
    /// Uses the system OpenSSH executable.
    pub fn new(host: SshHostConfig) -> Result<Self, SshError> {
        let name = if cfg!(windows) { "ssh.exe" } else { "ssh" };
        let executable = std::env::var_os("PATH")
            .and_then(|value| {
                std::env::split_paths(&value)
                    .filter(|path| path.is_absolute())
                    .map(|dir| dir.join(name))
                    .find(|candidate| candidate.is_file())
            })
            .unwrap_or_else(|| PathBuf::from(name));
        Self::with_executable(host, executable)
    }

    /// Uses the specified OpenSSH executable, for example a deterministic test shim.
    pub fn with_executable(host: SshHostConfig, executable: PathBuf) -> Result<Self, SshError> {
        validate(&host)?;
        Ok(Self {
            host: Arc::new(host),
            executable,
        })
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
        self.agent_argv_with_setup(program, args, "")
    }

    /// Builds an agent launch with a caller-supplied shell prelude after PATH setup.
    /// Only pass trusted shell code here. Program and args remain positional.
    pub fn agent_argv_with_setup(&self, program: &str, args: &[&str], setup: &str) -> Vec<String> {
        let argv = [program]
            .into_iter()
            .chain(args.iter().copied())
            .collect::<Vec<_>>();
        self.argv(&format!("{AGENT_PATH_SETUP}{setup}\nexec \"$@\""), &argv)
    }

    /// Executes a bounded operation that has no stdin.
    pub async fn output(&self, script: &str, args: &[&str]) -> Result<Output, SshError> {
        self.run(self.argv(script, args), OUTPUT_TIMEOUT).await
    }

    /// Executes a short-lived remote CLI command.
    pub async fn agent_output(&self, program: &str, args: &[&str]) -> Result<Output, SshError> {
        self.agent_output_with_timeout(program, args, OUTPUT_TIMEOUT)
            .await
    }

    /// Executes a remote CLI command with a caller-specified timeout.
    pub async fn agent_output_with_timeout(
        &self,
        program: &str,
        args: &[&str],
        timeout: Duration,
    ) -> Result<Output, SshError> {
        self.run(self.agent_argv(program, args), timeout).await
    }

    /// Executes a remote CLI command with a trusted shell prelude and a timeout.
    pub async fn agent_output_with_setup(
        &self,
        program: &str,
        args: &[&str],
        setup: &str,
        timeout: Duration,
    ) -> Result<Output, SshError> {
        self.run(self.agent_argv_with_setup(program, args, setup), timeout)
            .await
    }

    async fn run(&self, argv: Vec<String>, timeout: Duration) -> Result<Output, SshError> {
        let mut command = Command::new(self.executable());
        command.args(argv).stdin(Stdio::null()).kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let output = tokio::time::timeout(timeout, command.output())
            .await
            .map_err(|_| SshError::Timeout)??;
        if output.status.code() == Some(255) {
            return Err(SshError::Failed(connection_hint(&String::from_utf8_lossy(
                &output.stderr,
            ))));
        }
        Ok(output)
    }

    /// Resolves an accessible POSIX directory using the remote filesystem.
    /// With no argument, resolves the login user's home.
    pub async fn canonical_dir(&self, path: Option<&str>) -> Result<String, SshError> {
        if path.is_some_and(|path| !valid_absolute_path(path)) {
            return Err(SshError::Invalid(
                "远端目录须为 POSIX 绝对路径，不能包含 ..。",
            ));
        }
        let output = self
            .output(
                r#"cd -P "${1:-$HOME}" || exit 44
case "$PWD/" in */.[sS][sS][hH]/*) exit 45;; esac
printf '%s\0' "$PWD""#,
                &[path.unwrap_or("")],
            )
            .await?;
        if !output.status.success() {
            return Err(SshError::Invalid("无法打开远端目录，请检查路径与权限。"));
        }
        let path = output
            .stdout
            .strip_suffix(&[0])
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .filter(|path| valid_absolute_path(path))
            .ok_or(SshError::Invalid("远端目录输出无效。"))?;
        Ok(path.to_owned())
    }

    /// Ensures the remote user's isolated `$HOME/.braid/scratch` directory exists and
    /// returns its canonical physical POSIX path.
    pub async fn ensure_scratch_dir(&self) -> Result<String, SshError> {
        let output = self
            .output(
                r#"base="${HOME:-/tmp}"
dir="${base%/}/.braid/scratch"
mkdir -p "$dir" || exit 48
cd -P "$dir" || exit 44
case "$PWD/" in */.[sS][sS][hH]/*) exit 45;; esac
printf '%s\0' "$PWD""#,
                &[],
            )
            .await?;
        if !output.status.success() {
            return Err(SshError::Failed(failure_message(&output)));
        }
        let path = output
            .stdout
            .strip_suffix(&[0])
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .filter(|path| valid_absolute_path(path))
            .ok_or(SshError::Invalid("远端临时目录输出无效。"))?;
        Ok(path.to_owned())
    }

    /// Lists immediate directories and regular files below the selected path.
    pub async fn list_dir(&self, path: Option<&str>) -> Result<Vec<RemoteDirEntry>, SshError> {
        let dir = self
            .canonical_dir(path.or(self.host.default_remote_root.as_deref()))
            .await?;
        let text = self
            .checked_output(
                r#"cd -P "$1" || exit 44
for item in ./* ./.[!.]* ./..?*; do
    name=${item#./}
    case "$name" in .[sS][sS][hH]|.[gG][iI][tT]) continue;; esac
    if [ -d "$item" ]; then printf 'd\0%s\0' "$name"
    elif [ -f "$item" ] && [ ! -L "$item" ]; then printf 'f\0%s\0' "$name"; fi
done"#,
                &[&dir],
            )
            .await?;
        let mut fields = text.split(|byte| *byte == 0);
        let mut entries = Vec::new();
        while let (Some(kind), Some(name)) = (fields.next(), fields.next()) {
            if let Ok(name) = std::str::from_utf8(name) {
                entries.push(RemoteDirEntry {
                    name: name.to_owned(),
                    path: format!("{}/{}", dir.trim_end_matches('/'), name),
                    is_dir: kind == b"d",
                });
            }
        }
        entries.sort_unstable_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Ok(entries)
    }

    /// Creates a new directory on the remote host (supporting nested segments) and returns its
    /// canonical physical POSIX path.
    pub async fn create_dir(&self, path: &str) -> Result<String, SshError> {
        validate_create_dir_path(path)?;
        let output = self.output(CREATE_DIR_SCRIPT, &[path]).await?;
        match output.status.code() {
            Some(0) => {}
            Some(45) => {
                return Err(SshError::Invalid(
                    "不能在受保护目录（.ssh / .git）内创建远端目录。",
                ));
            }
            Some(46) => {
                return Err(SshError::Invalid("该远端目录已存在。"));
            }
            Some(47) => {
                return Err(SshError::Invalid("该路径已存在同名文件，无法创建目录。"));
            }
            Some(48) => {
                return Err(SshError::Failed(failure_message(&output)));
            }
            _ => {
                return Err(SshError::Failed(failure_message(&output)));
            }
        }
        let created = output
            .stdout
            .strip_suffix(&[0])
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .filter(|path| valid_absolute_path(path))
            .ok_or(SshError::Invalid("远端目录输出无效。"))?;
        Ok(created.to_owned())
    }

    /// Lists files under the specified working directory, scoped to that directory even
    /// if its repository starts higher up.
    pub async fn list_files(&self, dir: &str, limit: usize) -> Result<Vec<String>, SshError> {
        let bytes = self.checked_output(r#"
cd -P "$1" || exit 44
case "$PWD/" in */.[sS][sS][hH]/*) exit 45;; esac
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
if git rev-parse --is-inside-work-tree 2>/dev/null | grep -qx true; then
    exec git ls-files --cached --others --exclude-standard -z
fi
exec find . \( -name .git -o -name .ssh -o -name node_modules -o -name target \) -prune -o -type f -print0
"#, &[dir]).await?;
        let mut files = nul_strings(&bytes)
            .map(|path| path.strip_prefix("./").unwrap_or(path))
            .filter(|path| valid_relative_path(path))
            .map(str::to_owned)
            .take(limit)
            .collect::<Vec<_>>();
        files.sort_unstable();
        files.dedup();
        Ok(files)
    }

    /// Reads a bounded preview. The parent must resolve inside the working directory
    /// and the final component must be a regular file.
    pub async fn read_file(
        &self,
        dir: &str,
        relative: &str,
    ) -> Result<Option<FileReadResult>, SshError> {
        if !valid_absolute_path(dir) || !valid_relative_path(relative) {
            return Err(SshError::Invalid("文件路径必须位于远端工作区内。"));
        }
        let output = self
            .output(
                r#"
cd -P "$1" || exit 44
root=$PWD
case "$2" in
    */*) cd -P "./${2%/*}" || exit 44 ;;
esac
case "$PWD/" in "${root%/}/"*) ;; *) exit 45;; esac
file=./${2##*/}
case "$PWD/${2##*/}" in */.[sS][sS][hH]/*|*/.[cC][oO][dD][eE][xX]/[aA][uU][tT][hH].[jJ][sS][oO][nN]|*/.[gG][eE][mM][iI][nN][iI]/[oO][aA][uU][tT][hH]_[cC][rR][eE][dD][sS].[jJ][sS][oO][nN]) exit 45;; esac
[ ! -L "$file" ] || exit 45
[ -e "$file" ] || exit 44
[ -f "$file" ] || exit 45
size=$(stat -c %s "$file" 2>/dev/null || stat -f %z "$file") || exit 46
printf '%s\n' "$size"
limit=2097152
[ "$size" -le "$limit" ] || limit=8192
exec head -c "$limit" "$file"
"#,
                &[dir, relative],
            )
            .await?;
        match output.status.code() {
            Some(44) => return Ok(None),
            Some(45) => {
                return Err(SshError::Invalid(
                    "远端文件越出工作区、指向符号链接或属于受保护路径。",
                ));
            }
            Some(0) => {}
            _ => return Err(SshError::Failed(failure_message(&output))),
        }
        let end = output
            .stdout
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or(SshError::Invalid("远端文件预览输出无效。"))?;
        let header = &output.stdout[..end];
        let bytes = &output.stdout[end + 1..];
        let size = std::str::from_utf8(header)
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or(SshError::Invalid("远端文件大小无效。"))?;
        let decoded = std::str::from_utf8(bytes).ok();
        let binary = bytes.contains(&0) || (size <= 2_097_152 && decoded.is_none());
        Ok(Some(FileReadResult {
            text: if !binary && size <= 2_097_152 {
                decoded.map(str::to_owned)
            } else {
                None
            },
            binary,
            size,
            data_base64: None,
            mime_type: None,
        }))
    }

    /// Executes a remote operation, requiring a successful exit code.
    pub async fn checked_output(&self, script: &str, args: &[&str]) -> Result<Vec<u8>, SshError> {
        let output = self.output(script, args).await?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(SshError::Failed(failure_message(&output)))
        }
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
        let (git, agy, codex, claude, opencode, pi) = tokio::join!(
            self.agent_output("git", &["--version"]),
            self.agent_output(
                self.host.agy_command.as_deref().unwrap_or("agy"),
                &["--version"]
            ),
            self.agent_output(
                self.host.codex_command.as_deref().unwrap_or("codex"),
                &["--version"]
            ),
            self.agent_output(
                self.host.claude_command.as_deref().unwrap_or("claude"),
                &["--version"]
            ),
            self.agent_output(
                self.host.opencode_command.as_deref().unwrap_or("opencode"),
                &["--version"]
            ),
            self.agent_output(
                self.host.pi_command.as_deref().unwrap_or("pi"),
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
            opencode_version: version(opencode),
            pi_version: version(pi),
            error: None,
            claude_version: version(claude),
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
                &host.claude_command,
                &host.opencode_command,
                &host.pi_command,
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
        .identity_file
        .as_deref()
        .is_some_and(|path| !Path::new(path).is_absolute() && !path.starts_with("~/"))
    {
        return Err(SshError::Invalid(
            "私钥字段只接受本机绝对路径或 ~/ 开头的文件路径。",
        ));
    }
    if host
        .default_remote_root
        .as_deref()
        .is_some_and(|path| !valid_absolute_path(path))
        || [
            &host.agy_command,
            &host.codex_command,
            &host.claude_command,
            &host.opencode_command,
            &host.pi_command,
        ]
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

/// Validates a repo/workspace relative POSIX file path without native path parsing.
pub fn valid_relative_path(path: &str) -> bool {
    !path.contains('\0')
        && !path.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || part.eq_ignore_ascii_case(".git")
                || part.eq_ignore_ascii_case(".ssh")
        })
}

/// Validates a remote target directory path before creating it via `mkdir -p`.
pub fn validate_create_dir_path(path: &str) -> Result<(), SshError> {
    if !valid_absolute_path(path) || path.chars().any(char::is_control) {
        return Err(SshError::Invalid(
            "远端目录须为合法的 POSIX 绝对路径，不能包含 .. 或控制字符。",
        ));
    }
    let mut has_segment = false;
    for part in path.split('/').filter(|part| !part.is_empty()) {
        has_segment = true;
        if part == "." || part == ".." {
            return Err(SshError::Invalid(
                "远端目录须为合法的 POSIX 绝对路径，不能包含 . 或 ..。",
            ));
        }
        if part.eq_ignore_ascii_case(".ssh") || part.eq_ignore_ascii_case(".git") {
            return Err(SshError::Invalid(
                "不能在受保护目录（.ssh / .git）内创建远端目录。",
            ));
        }
    }
    if !has_segment {
        return Err(SshError::Invalid("不能将根目录 / 作为新建目录。"));
    }
    Ok(())
}

fn nul_strings(bytes: &[u8]) -> impl Iterator<Item = &str> {
    bytes
        .split(|b| *b == 0)
        .filter_map(|item| std::str::from_utf8(item).ok())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_host() -> SshHostConfig {
        SshHostConfig {
            id: "dev".into(),
            name: "Dev Linux".into(),
            host: "dev.example".into(),
            port: Some(2222),
            user: Some("alice".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/alice".into()),
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
            claude_command: None,
        }
    }

    #[test]
    fn path_setup_includes_bun_and_volta_bins() {
        assert!(PATH_SETUP.contains("$HOME/.bun/bin"));
        assert!(PATH_SETUP.contains("$HOME/.volta/bin"));
        assert!(PATH_SETUP.contains("$HOME/.npm-global/bin"));
        assert!(PATH_SETUP.contains("$HOME/.local/bin"));
    }

    #[test]
    fn validate_accepts_safe_pi_command_and_rejects_unsafe_inputs() {
        for valid in [
            None,
            Some("pi"),
            Some("pi-nightly_1.8"),
            Some("/home/alice/.bun/bin/pi"),
            Some("/home/alice/.npm-global/bin/pi"),
            Some("/opt/my tools/pi"),
        ] {
            let mut host = sample_host();
            host.pi_command = valid.map(str::to_owned);
            assert!(
                validate(&host).is_ok(),
                "expected valid pi_command {valid:?}"
            );
        }

        for invalid in [
            "",
            "   ",
            "-v",
            "--version",
            "pi;rm -rf /",
            "pi $(whoami)",
            "relative/bin/pi",
            "/home/alice/../bin/pi",
            "pi\nwhoami",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            let mut host = sample_host();
            host.pi_command = Some(invalid.to_owned());
            let err = validate(&host).unwrap_err();
            assert!(
                matches!(err, SshError::Invalid(_)),
                "expected Invalid for pi_command {invalid:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn validate_accepts_safe_opencode_command_and_rejects_unsafe_inputs() {
        for valid in [
            None,
            Some("opencode"),
            Some("opencode-beta_2.4"),
            Some("/home/alice/.local/bin/opencode"),
            Some("/home/alice/.npm-global/bin/opencode"),
            Some("/opt/my tools/opencode"),
        ] {
            let mut host = sample_host();
            host.opencode_command = valid.map(str::to_owned);
            assert!(
                validate(&host).is_ok(),
                "expected valid opencode_command {valid:?}"
            );
        }

        for invalid in [
            "",
            "   ",
            "-v",
            "--version",
            "opencode;rm -rf /",
            "opencode $(whoami)",
            "relative/bin/opencode",
            "/home/alice/../bin/opencode",
            "opencode\nwhoami",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            let mut host = sample_host();
            host.opencode_command = Some(invalid.to_owned());
            let err = validate(&host).unwrap_err();
            assert!(
                matches!(err, SshError::Invalid(_)),
                "expected Invalid for opencode_command {invalid:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn validate_accepts_safe_claude_command_and_rejects_unsafe_inputs() {
        for valid in [
            None,
            Some("claude"),
            Some("claude-beta_2.1"),
            Some("/home/alice/.local/bin/claude"),
            Some("/home/alice/.npm-global/bin/claude"),
            Some("/opt/my tools/claude"),
        ] {
            let mut host = sample_host();
            host.claude_command = valid.map(str::to_owned);
            assert!(
                validate(&host).is_ok(),
                "expected valid claude_command {valid:?}"
            );
        }

        for invalid in [
            "",
            "   ",
            "-v",
            "--version",
            "claude;rm -rf /",
            "claude $(whoami)",
            "relative/bin/claude",
            "/home/alice/../bin/claude",
            "claude\nwhoami",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            let mut host = sample_host();
            host.claude_command = Some(invalid.to_owned());
            let err = validate(&host).unwrap_err();
            assert!(
                matches!(err, SshError::Invalid(_)),
                "expected Invalid for claude_command {invalid:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn validate_create_dir_path_accepts_safe_posix_paths() {
        assert!(validate_create_dir_path("/home/alice/my-app").is_ok());
        assert!(validate_create_dir_path("/home/alice/team/services/api").is_ok());
        assert!(validate_create_dir_path("/home/alice/项目 ' space/sub/").is_ok());
        assert!(validate_create_dir_path("/home/alice/.config/app").is_ok());
        assert!(validate_create_dir_path("/home/alice/.ssh-backup/app").is_ok());
    }

    #[test]
    fn validate_create_dir_path_rejects_unsafe_or_protected_paths() {
        for invalid in [
            "",
            "relative/dir",
            "/",
            "///",
            "/home/alice/../etc",
            "/home/alice/./app",
            "/home/alice/app\nrm",
            "/home/alice/app\tdir",
            "/home/alice/app\0dir",
        ] {
            let err = validate_create_dir_path(invalid).unwrap_err();
            assert!(
                matches!(err, SshError::Invalid(_)),
                "expected Invalid for {invalid:?}, got {err:?}"
            );
        }

        for protected in [
            "/home/alice/.ssh",
            "/home/alice/.ssh/keys",
            "/home/alice/.SSH/sub",
            "/home/alice/repo/.git",
            "/home/alice/repo/.GIT/hooks",
        ] {
            let err = validate_create_dir_path(protected).unwrap_err();
            assert!(
                err.to_string().contains(".ssh / .git"),
                "expected protected dir error for {protected:?}, got {err}"
            );
        }
    }

    #[test]
    fn create_dir_argv_quotes_positional_argument_safely() {
        let ssh = Ssh::with_executable(sample_host(), PathBuf::from("ssh")).unwrap();
        let path = "/home/alice/it's $(rm -rf /)/项目";
        let argv = ssh.argv(CREATE_DIR_SCRIPT, &[path]);
        let remote_cmd = argv.last().expect("remote command");
        assert!(remote_cmd.contains("mkdir -p -- \"$1\""));
        assert!(remote_cmd.contains("cd -P \"$1\""));
        assert!(remote_cmd.ends_with(&posix_quote(path)));
    }
}
