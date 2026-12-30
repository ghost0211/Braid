//! Non-interactive OpenSSH transport for POSIX workspaces and agent stdio.

use std::{
    collections::hash_map::RandomState,
    hash::{BuildHasher, Hash, Hasher},
    path::{Component, Path, PathBuf},
    process::{Output, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use braid_protocol::{FileReadResult, RemoteDirEntry, SshHostConfig, SshTestResult};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

/// Maximum size (20 MiB) of a local attachment streamed to a remote SSH host.
pub const MAX_SSH_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ATTACHMENT_NAME_CHARS: usize = 160;
const MAX_ATTACHMENT_NAME_BYTES: usize = 200;
const ULID_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static ULID_SEQ: AtomicU64 = AtomicU64::new(1);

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
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);
/// Short timeout for the read-only SSH health/liveness probe.
pub const SSH_HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

const UPLOAD_ATTACHMENT_SCRIPT: &str = r#"set -eu
umask 077
home="${HOME:-}"
[ -n "$home" ] || exit 41
case "$home" in /*) ;; *) exit 41;; esac
real_home=$(cd -P "$home" 2>/dev/null && printf '%s' "$PWD") || exit 41
case "$real_home/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
base="${real_home%/}/.braid"
root="${base}/attachments"
dir="${root}/$1"
if [ -L "$base" ] || [ -L "$root" ] || [ -L "$dir" ]; then exit 45; fi
mkdir -p -- "$dir" || exit 48
chmod 700 -- "$root" "$dir" 2>/dev/null || :
cd -P "$dir" || exit 44
case "$PWD/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
case "$PWD" in
    "${real_home%/}/.braid/attachments/$1") ;;
    *) exit 45;;
esac
tmp=".braid-upload.tmp.$$"
if [ "$2" = "$tmp" ]; then tmp=".braid-upload-alt.tmp.$$"; fi
trap 'rm -f -- "$tmp"' EXIT INT TERM HUP
head -c 20971521 > "$tmp" || exit 49
size=$(stat -c %s "$tmp" 2>/dev/null || stat -f %z "$tmp") || exit 49
[ "$size" -le 20971520 ] || exit 42
chmod 600 -- "$tmp" || exit 49
mv -f -- "$tmp" "$2" || exit 49
trap - EXIT INT TERM HUP
printf '%s/%s\0' "$PWD" "$2""#;

const READ_ATTACHMENT_SCRIPT: &str = r#"home="${HOME:-}"
[ -n "$home" ] || exit 45
case "$home" in /*) ;; *) exit 45;; esac
real_home=$(cd -P "$home" 2>/dev/null && printf '%s' "$PWD") || exit 45
case "$real_home/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
base="${real_home%/}/.braid"
root="${base}/attachments"
dir="${root}/$2"
expected="${dir}/$3"
[ "$1" = "$expected" ] || exit 45
if [ -L "$base" ] || [ -L "$root" ] || [ -L "$dir" ]; then exit 45; fi
cd -P "$dir" || exit 44
[ "$PWD" = "$dir" ] || exit 45
case "$PWD/" in
    */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*) exit 45;;
esac
file="./$3"
case "$PWD/$3" in */.[sS][sS][hH]/*|*/.[gG][iI][tT]/*|*/.[cC][oO][dD][eE][xX]/[aA][uU][tT][hH].[jJ][sS][oO][nN]|*/.[gG][eE][mM][iI][nN][iI]/[oO][aA][uU][tT][hH]_[cC][rR][eE][dD][sS].[jJ][sS][oO][nN]|*/.[cC][lL][aA][uU][dD][eE]/.[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS].[jJ][sS][oO][nN]) exit 45;; esac
[ ! -L "$file" ] || exit 45
[ -e "$file" ] || exit 44
[ -f "$file" ] || exit 45
size=$(stat -c %s "$file" 2>/dev/null || stat -f %z "$file") || exit 46
printf '%s\n' "$size"
limit=${4:-2097152}
[ "$size" -le "$limit" ] || limit=8192
exec head -c "$limit" "$file""#;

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

    /// Builds an interactive TTY SSH launch (`-tt`, without `BatchMode=yes`) for CLI flows
    /// that need terminal prompts (such as `/login` inside an embedded PTY or system terminal).
    pub fn interactive_agent_argv(&self, program: &str, args: &[&str], setup: &str) -> Vec<String> {
        let mut argv = [
            "-tt",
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
        let command = format!("{PATH_SETUP}\n{AGENT_PATH_SETUP}{setup}\nexec \"$@\"");
        let positional = [program]
            .into_iter()
            .chain(args.iter().copied())
            .map(posix_quote)
            .collect::<Vec<_>>()
            .join(" ");
        argv.push(format!(
            "exec sh -lc {} braid {positional}",
            posix_quote(&command)
        ));
        argv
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
        let joined = format!("{}/{}", dir.trim_end_matches('/'), relative);
        if is_forbidden_remote_path(&joined) {
            return Err(SshError::Invalid(
                "出于安全限制，不允许预览敏感目录或凭据文件。",
            ));
        }
        let limit = remote_preview_byte_limit(relative).to_string();
        let output = self
            .output(
                r#"
cd -P "$1" || exit 44
root=$PWD
case "$2" in
    */*) cd -P "./${2%/*}" || exit 44 ;;
esac
case "$PWD/" in "${root%/}/"*) ;; *) exit 45;; esac
base=${2##*/}
file=./$base
lower=$(printf '%s' "$PWD/$base" | tr '[:upper:]' '[:lower:]')
case "$lower" in
    */.ssh/*|*/.aws/*|*/.gnupg/*|*/.kube/*|*/.docker/*|*/.git/*|*/.codex/*|*/.opencode/*|*/.config/gh/*|*/.config/gcloud/*|/etc/passwd|/etc/shadow|/etc/gshadow|/etc/sudoers|/etc/sudoers.d/*|/proc/*|/sys/*) exit 45;;
    */.gemini/antigravity-cli/brain/*|*/.claude/plans/*) ;;
    */.gemini/*|*/.claude/*) exit 45;;
esac
lower_base=$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')
case "$lower_base" in
    .env.example|.env.sample|.env.template) ;;
    .env|.env.*|*.pem|*.key|*.p12|*.pfx|*.jks|*.keystore|*.kdbx|*.ppk|id_rsa|id_rsa.*|id_ed25519|id_ed25519.*|id_ecdsa|id_ecdsa.*|id_dsa|id_dsa.*|authorized_keys|known_hosts|auth.json|oauth_creds.json|.credentials.json|credentials.json|credentials|.netrc|.npmrc|.pypirc|.git-credentials|secrets.json|secrets.yaml|secrets.yml|secrets.toml|master.key|cookies.sqlite) exit 45;;
esac
[ ! -L "$file" ] || exit 45
[ -e "$file" ] || exit 44
[ -f "$file" ] || exit 45
size=$(stat -c %s "$file" 2>/dev/null || stat -f %z "$file") || exit 46
printf '%s\n' "$size"
limit=${3:-2097152}
[ "$size" -le "$limit" ] || limit=8192
exec head -c "$limit" "$file"
"#,
                &[dir, relative, &limit],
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
        parse_file_read_output_for_path(relative, &output.stdout).map(Some)
    }

    /// Reads an authorized non-workspace regular file on the remote SSH host for
    /// read-only preview, enforcing canonical path checks, symlink rejection, and the
    /// sensitive directory / credential file blocklist both locally and remotely.
    pub async fn read_external_file(
        &self,
        abs_path: &str,
    ) -> Result<Option<FileReadResult>, SshError> {
        if !valid_absolute_path(abs_path) || abs_path.ends_with('/') {
            return Err(SshError::Invalid(
                "远端文件路径必须为合法的 POSIX 绝对文件路径。",
            ));
        }
        if is_forbidden_remote_path(abs_path) {
            return Err(SshError::Invalid(
                "出于安全限制，不允许预览敏感目录或凭据文件。",
            ));
        }
        let limit = remote_preview_byte_limit(abs_path).to_string();
        let output = self
            .output(
                r#"
target=$1
base=${target##*/}
[ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] || exit 45
dir=${target%/*}
[ -n "$dir" ] || dir=/
cd -P "$dir" || exit 44
file=./$base
lower=$(printf '%s' "$PWD/$base" | tr '[:upper:]' '[:lower:]')
case "$lower" in
    */.ssh/*|*/.aws/*|*/.gnupg/*|*/.kube/*|*/.docker/*|*/.git/*|*/.codex/*|*/.opencode/*|*/.config/gh/*|*/.config/gcloud/*|/etc/passwd|/etc/shadow|/etc/gshadow|/etc/sudoers|/etc/sudoers.d/*|/proc/*|/sys/*) exit 45;;
    */.gemini/antigravity-cli/brain/*|*/.claude/plans/*) ;;
    */.gemini/*|*/.claude/*) exit 45;;
esac
lower_base=$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')
case "$lower_base" in
    .env.example|.env.sample|.env.template) ;;
    .env|.env.*|*.pem|*.key|*.p12|*.pfx|*.jks|*.keystore|*.kdbx|*.ppk|id_rsa|id_rsa.*|id_ed25519|id_ed25519.*|id_ecdsa|id_ecdsa.*|id_dsa|id_dsa.*|authorized_keys|known_hosts|auth.json|oauth_creds.json|.credentials.json|credentials.json|credentials|.netrc|.npmrc|.pypirc|.git-credentials|secrets.json|secrets.yaml|secrets.yml|secrets.toml|master.key|cookies.sqlite) exit 45;;
esac
[ ! -L "$file" ] || exit 45
[ -e "$file" ] || exit 44
[ -f "$file" ] || exit 45
size=$(stat -c %s "$file" 2>/dev/null || stat -f %z "$file") || exit 46
printf '%s\n' "$size"
limit=${2:-2097152}
[ "$size" -le "$limit" ] || limit=8192
exec head -c "$limit" "$file"
"#,
                &[abs_path, &limit],
            )
            .await?;
        match output.status.code() {
            Some(44) => return Ok(None),
            Some(45) => {
                return Err(SshError::Invalid(
                    "出于安全限制，不允许预览敏感目录、凭据文件或符号链接目标。",
                ));
            }
            Some(0) => {}
            _ => return Err(SshError::Failed(failure_message(&output))),
        }
        parse_file_read_output_for_path(abs_path, &output.stdout).map(Some)
    }

    /// Streams a validated local regular file over SSH `stdin` into the remote user's
    /// isolated `$HOME/.braid/attachments/<ulid>/<safe_filename>` directory and returns
    /// its canonical POSIX path.
    pub async fn upload_attachment(&self, local_path: &Path) -> Result<String, SshError> {
        if local_path.as_os_str().is_empty() || local_path.to_string_lossy().contains('\0') {
            return Err(SshError::Invalid("本机附件路径不能为空或包含非法字符。"));
        }
        let normalized = normalize_local_path(local_path);
        if is_forbidden_local_path(&normalized) {
            return Err(SshError::Invalid(
                "出于安全限制，不允许上传 .ssh、.git 或 Agent 凭据文件。",
            ));
        }
        let sym_meta = tokio::fs::symlink_metadata(&normalized)
            .await
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::NotFound {
                    SshError::Invalid("本机附件文件不存在。")
                } else {
                    SshError::Failed(format!("无法读取本机附件信息：{err}"))
                }
            })?;
        if sym_meta.file_type().is_symlink() {
            return Err(SshError::Invalid("出于安全限制，不允许上传符号链接文件。"));
        }
        if sym_meta.is_dir() {
            return Err(SshError::Invalid("不支持上传目录，请选择单个常规文件。"));
        }
        if !sym_meta.is_file() {
            return Err(SshError::Invalid("仅支持上传本机常规文件。"));
        }
        if sym_meta.len() > MAX_SSH_ATTACHMENT_BYTES {
            return Err(SshError::Invalid(
                "附件大小超过 20 MiB 上限，无法上传到远端主机。",
            ));
        }

        if let Ok(canonical) = tokio::fs::canonicalize(&normalized).await
            && is_forbidden_local_path(&canonical)
        {
            return Err(SshError::Invalid(
                "出于安全限制，不允许上传 .ssh、.git 或 Agent 凭据文件。",
            ));
        }

        let mut file = tokio::fs::File::open(&normalized).await.map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                SshError::Invalid("本机附件文件不存在。")
            } else {
                SshError::Failed(format!("无法打开本机附件文件：{err}"))
            }
        })?;
        let file_meta = file
            .metadata()
            .await
            .map_err(|err| SshError::Failed(format!("无法校验本机附件信息：{err}")))?;
        if !file_meta.is_file() {
            return Err(SshError::Invalid("仅支持上传本机常规文件。"));
        }
        if file_meta.len() > MAX_SSH_ATTACHMENT_BYTES {
            return Err(SshError::Invalid(
                "附件大小超过 20 MiB 上限，无法上传到远端主机。",
            ));
        }

        let raw_name = normalized.file_name().map(|name| name.to_string_lossy());
        let safe_name = sanitize_attachment_filename(raw_name.as_deref().unwrap_or(""));
        let id = generate_ulid();
        let argv = self.argv(UPLOAD_ATTACHMENT_SCRIPT, &[&id, &safe_name]);

        let mut command = Command::new(self.executable());
        command
            .args(argv)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);

        let mut child = command.spawn()?;
        let mut child_stdin = child
            .stdin
            .take()
            .ok_or_else(|| SshError::Failed("无法建立 SSH 标准输入管道。".into()))?;
        let mut child_stdout = child
            .stdout
            .take()
            .ok_or_else(|| SshError::Failed("无法建立 SSH 标准输出管道。".into()))?;
        let mut child_stderr = child
            .stderr
            .take()
            .ok_or_else(|| SshError::Failed("无法建立 SSH 标准错误管道。".into()))?;

        enum CopyOutcome {
            Completed,
            TooLarge,
            BrokenPipe,
            Io(std::io::Error),
        }

        let transfer = async {
            let read_stdout = async {
                let mut buf = Vec::new();
                child_stdout.read_to_end(&mut buf).await.map(|_| buf)
            };
            let read_stderr = async {
                let mut buf = Vec::new();
                child_stderr.read_to_end(&mut buf).await.map(|_| buf)
            };
            let write_stdin = async {
                let mut chunk = vec![0u8; 64 * 1024];
                let mut total: u64 = 0;
                loop {
                    let n = match file.read(&mut chunk).await {
                        Ok(0) => break,
                        Ok(n) => n,
                        Err(err) => return CopyOutcome::Io(err),
                    };
                    total = total.saturating_add(n as u64);
                    if total > MAX_SSH_ATTACHMENT_BYTES {
                        // Send one excess byte so remote size check rejects and removes temp file.
                        let _ = child_stdin.write_all(&[0u8]).await;
                        drop(child_stdin);
                        return CopyOutcome::TooLarge;
                    }
                    if let Err(err) = child_stdin.write_all(&chunk[..n]).await {
                        if err.kind() == std::io::ErrorKind::BrokenPipe {
                            drop(child_stdin);
                            return CopyOutcome::BrokenPipe;
                        }
                        return CopyOutcome::Io(err);
                    }
                }
                if let Err(err) = child_stdin.flush().await {
                    if err.kind() == std::io::ErrorKind::BrokenPipe {
                        drop(child_stdin);
                        return CopyOutcome::BrokenPipe;
                    }
                    return CopyOutcome::Io(err);
                }
                drop(child_stdin);
                CopyOutcome::Completed
            };

            let (copy_outcome, stdout_res, stderr_res) =
                tokio::join!(write_stdin, read_stdout, read_stderr);

            if matches!(copy_outcome, CopyOutcome::TooLarge) {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(SshError::Invalid(
                    "附件大小超过 20 MiB 上限，无法上传到远端主机。",
                ));
            }

            let status = child.wait().await?;
            let stdout = stdout_res?;
            let stderr = stderr_res?;
            let output = Output {
                status,
                stdout,
                stderr,
            };

            if output.status.code() == Some(255) {
                return Err(SshError::Failed(connection_hint(&String::from_utf8_lossy(
                    &output.stderr,
                ))));
            }
            match output.status.code() {
                Some(0) => {}
                Some(41) => {
                    return Err(SshError::Failed(
                        "远端主机未配置有效的 HOME 目录，无法保存附件。".into(),
                    ));
                }
                Some(42) => {
                    return Err(SshError::Invalid(
                        "附件大小超过 20 MiB 上限，无法上传到远端主机。",
                    ));
                }
                Some(45) => {
                    return Err(SshError::Invalid(
                        "远端附件目录指向符号链接或受保护路径（.ssh / .git），已拒绝上传。",
                    ));
                }
                _ => return Err(SshError::Failed(failure_message(&output))),
            }

            match copy_outcome {
                CopyOutcome::Completed => {}
                CopyOutcome::BrokenPipe => {
                    return Err(SshError::Failed("SSH 附件流在写入完成前意外断开。".into()));
                }
                CopyOutcome::Io(err) => {
                    return Err(SshError::Failed(format!("上传附件流式传输失败：{err}")));
                }
                CopyOutcome::TooLarge => {
                    return Err(SshError::Invalid(
                        "附件大小超过 20 MiB 上限，无法上传到远端主机。",
                    ));
                }
            }

            let remote_path = output
                .stdout
                .strip_suffix(&[0])
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .filter(|path| valid_absolute_path(path))
                .ok_or(SshError::Invalid("远端附件路径输出无效。"))?;
            if !remote_path.ends_with(&format!("/.braid/attachments/{id}/{safe_name}")) {
                return Err(SshError::Invalid(
                    "远端返回的附件路径与目标隔离目录不匹配。",
                ));
            }
            Ok(remote_path.to_owned())
        };

        tokio::time::timeout(UPLOAD_TIMEOUT, transfer)
            .await
            .map_err(|_| SshError::Timeout)?
    }

    /// Reads a controlled read-only preview of a regular file previously uploaded to
    /// `$HOME/.braid/attachments/<ulid>/<file>` on this SSH host.
    pub async fn read_attachment_file(
        &self,
        path: &str,
    ) -> Result<Option<FileReadResult>, SshError> {
        let Some((ulid_seg, file_seg)) = parse_remote_attachment_path(path) else {
            return Err(SshError::Invalid(
                "远端附件路径不在受控目录 $HOME/.braid/attachments 内或属于受保护路径。",
            ));
        };
        let limit = remote_preview_byte_limit(file_seg).to_string();
        let output = self
            .output(READ_ATTACHMENT_SCRIPT, &[path, ulid_seg, file_seg, &limit])
            .await?;
        match output.status.code() {
            Some(44) => return Ok(None),
            Some(45) => {
                return Err(SshError::Invalid(
                    "远端附件越出受控目录、指向符号链接或属于受保护路径。",
                ));
            }
            Some(0) => {}
            _ => return Err(SshError::Failed(failure_message(&output))),
        }
        parse_file_read_output_for_path(file_seg, &output.stdout).map(Some)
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

    /// Short (5s) read-only liveness probe used before resuming a remote session.
    pub async fn probe_health(&self) -> Result<(), SshError> {
        let output = self
            .run(self.argv("printf ok >/dev/null", &[]), SSH_HEALTH_TIMEOUT)
            .await?;
        if output.status.success() {
            Ok(())
        } else {
            Err(SshError::Failed(failure_message(&output)))
        }
    }

    /// Resets any stale SSH connection state before reconnecting.
    ///
    /// Every invocation pins `ControlMaster=no` and `ControlPath=none`, so Braid never
    /// keeps a persistent multiplexed socket to clean up; this hook documents and
    /// centralizes the reset point for callers and future transport changes.
    pub fn reset_stale_connection(&self) {}

    /// Short health probe followed by a reset on failure and a fresh full environment check.
    pub async fn reconnect_test(&self) -> SshTestResult {
        if self.probe_health().await.is_err() {
            self.reset_stale_connection();
        }
        self.test().await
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

/// Returns `true` when stderr/message text matches typical transient SSH network
/// interruption or laptop sleep/wake transport failures.
pub fn is_transient_network_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "broken pipe",
        "connection reset",
        "client_loop: send disconnect",
        "connection timed out",
        "mux_client_request_session",
        "operation timed out",
        "connection closed",
        "network is unreachable",
        "no route to host",
        "software caused connection abort",
        "ssh 连接已断开",
        "ssh 连接因网络中断",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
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
    } else if is_transient_network_error(stderr) {
        "SSH 连接已断开（网络中断或休眠唤醒），请稍后重试；系统将在下次发送消息时自动重连并恢复会话。"
            .into()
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

/// Checks whether a remote POSIX path targets a protected credential/system directory or
/// sensitive secret filename that must never be previewed.
pub fn is_forbidden_remote_path(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.contains('\0') {
        return true;
    }
    let normalized = if lower.starts_with('/') {
        lower
    } else {
        format!("/{lower}")
    };

    if normalized.starts_with("/etc/passwd")
        || normalized.starts_with("/etc/shadow")
        || normalized.starts_with("/etc/gshadow")
        || normalized.starts_with("/etc/sudoers")
        || normalized.starts_with("/proc/")
        || normalized == "/proc"
        || normalized.starts_with("/sys/")
        || normalized == "/sys"
    {
        return true;
    }

    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    let Some(&leaf) = segments.last() else {
        return true;
    };

    let in_approved_agent_artifact = normalized.contains("/.gemini/antigravity-cli/brain/")
        || normalized.contains("/.claude/plans/");

    for (idx, &seg) in segments.iter().enumerate() {
        if matches!(
            seg,
            ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker" | ".git" | ".codex" | ".opencode"
        ) {
            return true;
        }
        if seg == ".config"
            && segments
                .get(idx + 1)
                .is_some_and(|next| matches!(*next, "gh" | "gcloud" | "opencode"))
        {
            return true;
        }
        if !in_approved_agent_artifact && matches!(seg, ".gemini" | ".claude") {
            return true;
        }
    }

    if is_sensitive_filename_lower(leaf) {
        return true;
    }
    if in_approved_agent_artifact
        && [
            "auth", "token", "cred", "secret", "key", "password", "passwd", "cookie",
        ]
        .iter()
        .any(|pattern| leaf.contains(pattern))
    {
        return true;
    }
    false
}

fn is_sensitive_filename_lower(leaf: &str) -> bool {
    if matches!(leaf, ".env.example" | ".env.sample" | ".env.template") {
        return false;
    }
    if leaf == ".env" || leaf.starts_with(".env.") {
        return true;
    }
    if matches!(
        leaf,
        "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | "authorized_keys"
            | "known_hosts"
            | "auth.json"
            | "oauth_creds.json"
            | ".credentials.json"
            | "credentials.json"
            | "credentials"
            | ".netrc"
            | ".npmrc"
            | ".pypirc"
            | ".git-credentials"
            | "secrets.json"
            | "secrets.yaml"
            | "secrets.yml"
            | "secrets.toml"
            | "master.key"
            | "cookies.sqlite"
            | "login data"
    ) {
        return true;
    }
    if leaf.starts_with("id_rsa.")
        || leaf.starts_with("id_ed25519.")
        || leaf.starts_with("id_ecdsa.")
        || leaf.starts_with("id_dsa.")
    {
        return true;
    }
    matches!(
        Path::new(leaf).extension().and_then(|ext| ext.to_str()),
        Some("pem" | "key" | "p12" | "pfx" | "jks" | "keystore" | "kdbx" | "ppk" | "ovpn")
    )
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

const REMOTE_TEXT_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;
const REMOTE_IMAGE_PREVIEW_BYTES: u64 = 10 * 1024 * 1024;
const REMOTE_DOC_PREVIEW_BYTES: u64 = 15 * 1024 * 1024;
const SSH_BASE64_TABLE: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn remote_binary_preview_meta(path: &str) -> Option<(&'static str, u64)> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("image/png", REMOTE_IMAGE_PREVIEW_BYTES)),
        "jpg" | "jpeg" => Some(("image/jpeg", REMOTE_IMAGE_PREVIEW_BYTES)),
        "gif" => Some(("image/gif", REMOTE_IMAGE_PREVIEW_BYTES)),
        "webp" => Some(("image/webp", REMOTE_IMAGE_PREVIEW_BYTES)),
        "bmp" => Some(("image/bmp", REMOTE_IMAGE_PREVIEW_BYTES)),
        "svg" => Some(("image/svg+xml", REMOTE_IMAGE_PREVIEW_BYTES)),
        "pdf" => Some(("application/pdf", REMOTE_DOC_PREVIEW_BYTES)),
        "xlsx" => Some((
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            REMOTE_DOC_PREVIEW_BYTES,
        )),
        "docx" => Some((
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            REMOTE_DOC_PREVIEW_BYTES,
        )),
        _ => None,
    }
}

fn remote_preview_byte_limit(path: &str) -> u64 {
    remote_binary_preview_meta(path)
        .map(|(_, limit)| limit)
        .unwrap_or(REMOTE_TEXT_PREVIEW_BYTES)
}

fn encode_base64_ssh(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let (chunks, remainder) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(SSH_BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(SSH_BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(SSH_BASE64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(SSH_BASE64_TABLE[(n & 0x3f) as usize] as char);
    }
    match remainder {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(SSH_BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(SSH_BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [a, b] => {
            let n = ((*a as u32) << 16) | ((*b as u32) << 8);
            out.push(SSH_BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(SSH_BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(SSH_BASE64_TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn parse_file_read_output_for_path(path: &str, stdout: &[u8]) -> Result<FileReadResult, SshError> {
    let end = stdout
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or(SshError::Invalid("远端文件预览输出无效。"))?;
    let header = &stdout[..end];
    let bytes = &stdout[end + 1..];
    let size = std::str::from_utf8(header)
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or(SshError::Invalid("远端文件大小无效。"))?;

    if let Some((mime_type, max_bytes)) = remote_binary_preview_meta(path) {
        if size > max_bytes || bytes.len() as u64 != size {
            return Ok(FileReadResult {
                text: None,
                binary: true,
                size,
                data_base64: None,
                mime_type: Some(mime_type.to_owned()),
                scope: None,
                workspace_name: None,
            });
        }
        let encoded = encode_base64_ssh(bytes);
        if mime_type == "image/svg+xml" {
            let decoded = (!bytes.contains(&0))
                .then(|| std::str::from_utf8(bytes).ok())
                .flatten();
            return Ok(FileReadResult {
                text: decoded
                    .filter(|_| size <= REMOTE_TEXT_PREVIEW_BYTES)
                    .map(str::to_owned),
                binary: decoded.is_none(),
                size,
                data_base64: Some(encoded),
                mime_type: Some(mime_type.to_owned()),
                scope: None,
                workspace_name: None,
            });
        }
        return Ok(FileReadResult {
            text: None,
            binary: true,
            size,
            data_base64: Some(encoded),
            mime_type: Some(mime_type.to_owned()),
            scope: None,
            workspace_name: None,
        });
    }

    let decoded = std::str::from_utf8(bytes).ok();
    let binary = bytes.contains(&0) || (size <= REMOTE_TEXT_PREVIEW_BYTES && decoded.is_none());
    Ok(FileReadResult {
        text: if !binary && size <= REMOTE_TEXT_PREVIEW_BYTES {
            decoded.map(str::to_owned)
        } else {
            None
        },
        binary,
        size,
        data_base64: None,
        mime_type: None,
        scope: None,
        workspace_name: None,
    })
}

fn generate_ulid() -> String {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
        & ((1u64 << 48) - 1);
    let seq = ULID_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();

    let mut h1 = RandomState::new().build_hasher();
    seq.hash(&mut h1);
    pid.hash(&mut h1);
    now_ms.hash(&mut h1);
    let r_hi = h1.finish();

    let mut h2 = RandomState::new().build_hasher();
    r_hi.hash(&mut h2);
    seq.wrapping_mul(0x9E37_79B9_7F4A_7C15).hash(&mut h2);
    let r_lo = h2.finish();

    let value: u128 = ((now_ms as u128) << 80) | ((r_hi as u128) << 16) | ((r_lo as u128) & 0xFFFF);

    let mut buf = [0u8; 26];
    for (i, slot) in buf.iter_mut().enumerate() {
        let shift = (25 - i) * 5;
        let idx = ((value >> shift) & 0x1f) as usize;
        *slot = ULID_ALPHABET[idx];
    }
    String::from_utf8(buf.to_vec()).expect("ASCII Crockford Base32")
}

fn is_valid_ulid(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() == 26 && bytes[0] <= b'7' && bytes.iter().all(|b| ULID_ALPHABET.contains(b))
}

fn normalize_local_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix("//?/UNC/") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(rest) = raw.strip_prefix("//?/") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn is_forbidden_local_path(path: &Path) -> bool {
    let mut prev: Option<String> = None;
    for component in path.components() {
        if let Component::Normal(segment) = component {
            let lower = segment.to_string_lossy().to_ascii_lowercase();
            if lower == ".ssh" || lower == ".git" {
                return true;
            }
            if let Some(parent) = prev.as_deref()
                && matches!(
                    (parent, lower.as_str()),
                    (".codex", "auth.json")
                        | (".gemini", "oauth_creds.json")
                        | (".claude", ".credentials.json")
                )
            {
                return true;
            }
            prev = Some(lower);
        } else {
            prev = None;
        }
    }
    false
}

fn is_sensitive_credential_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "id_rsa"
            | "id_rsa.pub"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | "authorized_keys"
            | "known_hosts"
            | "auth.json"
            | "oauth_creds.json"
            | "credentials.json"
            | "credentials"
            | "passwd"
            | "shadow"
    ) {
        return true;
    }
    matches!(
        lower.rsplit_once('.').map(|(_, ext)| ext),
        Some("pem" | "key" | "p12" | "pfx" | "jks" | "kdbx" | "ppk")
    )
}

/// Extracts a safe remote attachment filename from a raw basename or path, replacing
/// separators/control characters/NUL, falling back to `attachment` for empty/`.`/`..`,
/// and bounding length while preserving the original extension.
pub fn sanitize_attachment_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch, '/' | '\\' | '\0') || ch.is_control() {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "attachment".to_owned();
    }
    truncate_filename_preserving_ext(trimmed)
}

/// Extracts the basename from a local Windows or POSIX path (including `\\?\` verbatim
/// paths) and sanitizes it for remote storage.
pub fn attachment_filename_from_path(raw_path: &str) -> String {
    let stripped = raw_path
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw_path.strip_prefix(r"\\?\"))
        .or_else(|| raw_path.strip_prefix("//?/UNC/"))
        .or_else(|| raw_path.strip_prefix("//?/"))
        .unwrap_or(raw_path);
    let basename = stripped.rsplit(['/', '\\']).next().unwrap_or("");
    sanitize_attachment_filename(basename)
}

fn truncate_to_limits(input: &str, max_chars: usize, max_bytes: usize) -> &str {
    let mut end = 0;
    for (chars, (idx, ch)) in input.char_indices().enumerate() {
        let next_end = idx + ch.len_utf8();
        if chars >= max_chars || next_end > max_bytes {
            break;
        }
        end = next_end;
    }
    &input[..end]
}

fn truncate_filename_preserving_ext(name: &str) -> String {
    if name.chars().count() <= MAX_ATTACHMENT_NAME_CHARS && name.len() <= MAX_ATTACHMENT_NAME_BYTES
    {
        return name.to_owned();
    }
    if let Some(dot_idx) = name.rfind('.')
        && dot_idx > 0
        && dot_idx + 1 < name.len()
    {
        let stem = &name[..dot_idx];
        let ext = &name[dot_idx..]; // includes leading '.'
        let ext_chars = ext.chars().count();
        let ext_bytes = ext.len();
        if !ext.chars().any(char::is_whitespace)
            && ext_chars <= 25
            && ext_bytes <= 33
            && ext_chars < MAX_ATTACHMENT_NAME_CHARS
            && ext_bytes < MAX_ATTACHMENT_NAME_BYTES
        {
            let max_stem_chars = MAX_ATTACHMENT_NAME_CHARS - ext_chars;
            let max_stem_bytes = MAX_ATTACHMENT_NAME_BYTES - ext_bytes;
            let truncated_stem =
                truncate_to_limits(stem, max_stem_chars, max_stem_bytes).trim_end();
            let safe_stem =
                if truncated_stem.is_empty() || truncated_stem == "." || truncated_stem == ".." {
                    "attachment"
                } else {
                    truncated_stem
                };
            let candidate = format!("{safe_stem}{ext}");
            if candidate.chars().count() <= MAX_ATTACHMENT_NAME_CHARS
                && candidate.len() <= MAX_ATTACHMENT_NAME_BYTES
            {
                return candidate;
            }
        }
    }
    let truncated =
        truncate_to_limits(name, MAX_ATTACHMENT_NAME_CHARS, MAX_ATTACHMENT_NAME_BYTES).trim_end();
    if truncated.is_empty() || truncated == "." || truncated == ".." {
        "attachment".to_owned()
    } else {
        truncated.to_owned()
    }
}

/// Validates and parses a remote controlled attachment path of the form
/// `<home>/.braid/attachments/<ulid>/<filename>`, returning `(<ulid>, <filename>)`.
pub fn parse_remote_attachment_path(path: &str) -> Option<(&str, &str)> {
    if !valid_absolute_path(path) || path.chars().any(char::is_control) || path.contains('\\') {
        return None;
    }
    let (prefix, rest) = path.rsplit_once("/.braid/attachments/")?;
    if !prefix.is_empty() {
        if !prefix.starts_with('/') || prefix.contains("/.braid/attachments") {
            return None;
        }
        for part in prefix.split('/').filter(|p| !p.is_empty()) {
            if matches!(part, "." | "..")
                || part.eq_ignore_ascii_case(".ssh")
                || part.eq_ignore_ascii_case(".git")
            {
                return None;
            }
        }
    }
    let (ulid_seg, file_seg) = rest.split_once('/')?;
    if file_seg.is_empty()
        || file_seg.contains('/')
        || file_seg == "."
        || file_seg == ".."
        || file_seg.starts_with('.')
        || !is_valid_ulid(ulid_seg)
        || is_sensitive_credential_filename(file_seg)
    {
        return None;
    }
    Some((ulid_seg, file_seg))
}

/// Returns `true` when `path` is a structurally valid remote controlled attachment path
/// under `<home>/.braid/attachments/<ulid>/<file>`.
pub fn is_remote_attachment_path(path: &str) -> bool {
    parse_remote_attachment_path(path).is_some()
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

    #[test]
    fn generate_ulid_produces_unique_valid_26_char_ids() {
        let first = generate_ulid();
        let second = generate_ulid();
        assert_eq!(first.len(), 26);
        assert_eq!(second.len(), 26);
        assert!(is_valid_ulid(&first), "invalid ulid: {first}");
        assert!(is_valid_ulid(&second), "invalid ulid: {second}");
        assert_ne!(first, second);
    }

    #[test]
    fn sanitize_attachment_filename_handles_special_chars_unicode_and_length() {
        assert_eq!(
            sanitize_attachment_filename("产品 需求说明书 v2.docx"),
            "产品 需求说明书 v2.docx"
        );
        assert_eq!(
            sanitize_attachment_filename("a/b\\c\0\n\t.md"),
            "a_b_c___.md"
        );
        assert_eq!(sanitize_attachment_filename(""), "attachment");
        assert_eq!(sanitize_attachment_filename("   "), "attachment");
        assert_eq!(sanitize_attachment_filename("."), "attachment");
        assert_eq!(sanitize_attachment_filename(".."), "attachment");

        let long_ascii = format!("{}.pdf", "a".repeat(220));
        let cleaned_ascii = sanitize_attachment_filename(&long_ascii);
        assert!(cleaned_ascii.ends_with(".pdf"));
        assert!(cleaned_ascii.chars().count() <= MAX_ATTACHMENT_NAME_CHARS);
        assert!(cleaned_ascii.len() <= MAX_ATTACHMENT_NAME_BYTES);

        let long_cjk = format!("{}.md", "中".repeat(120));
        let cleaned_cjk = sanitize_attachment_filename(&long_cjk);
        assert!(cleaned_cjk.ends_with(".md"));
        assert!(cleaned_cjk.chars().count() <= MAX_ATTACHMENT_NAME_CHARS);
        assert!(cleaned_cjk.len() <= MAX_ATTACHMENT_NAME_BYTES);

        assert_eq!(
            attachment_filename_from_path(r"C:\Users\alice\测试 报告.pdf"),
            "测试 报告.pdf"
        );
        assert_eq!(
            attachment_filename_from_path(r"\\?\D:\docs\设计 规范.docx"),
            "设计 规范.docx"
        );
        assert_eq!(
            attachment_filename_from_path("//?/C:/共享资料/query.sql"),
            "query.sql"
        );
        assert_eq!(
            attachment_filename_from_path("/tmp/notes/spec.md"),
            "spec.md"
        );
    }

    #[test]
    fn parse_remote_attachment_path_validates_strict_structure_and_rejects_escapes() {
        let valid_id = "01JABCDEFGHJKMNPQRSTVWXYZ0";
        assert_eq!(
            parse_remote_attachment_path(&format!(
                "/home/alice/.braid/attachments/{valid_id}/测试 报告.pdf"
            )),
            Some((valid_id, "测试 报告.pdf"))
        );
        assert!(is_remote_attachment_path(&format!(
            "/Users/alice/.braid/attachments/{valid_id}/spec.md"
        )));

        for rejected in [
            "relative/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/a.md",
            "/home/alice/.ssh/id_rsa",
            "/home/alice/.braid/attachments/../../.ssh/id_rsa",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/../secret.md",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/sub/spec.md",
            "/home/alice/.braid/attachments/short/spec.md",
            "/home/alice/.braid/attachments/01jabcdefghjkmnpqrstvwxyz0/spec.md",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/.env",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/.braid-upload.tmp.12",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/auth.json",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/id_rsa",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/private.pem",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/key.key",
            "/home/alice/.ssh/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/spec.md",
            "/home/alice/.git/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/spec.md",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/a\nb.md",
        ] {
            assert!(
                !is_remote_attachment_path(rejected),
                "expected remote attachment path to be rejected: {rejected}"
            );
        }
    }

    #[tokio::test]
    async fn upload_attachment_local_prechecks_reject_missing_dir_oversized_symlink_and_credentials()
     {
        let dir = tempfile::tempdir().expect("tempdir");
        let ssh =
            Ssh::with_executable(sample_host(), PathBuf::from("nonexistent-ssh-bin")).expect("ssh");

        // 1. Missing file
        let err = ssh
            .upload_attachment(&dir.path().join("does-not-exist.md"))
            .await
            .expect_err("missing file must fail");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");

        // 2. Directory
        let subdir = dir.path().join("folder");
        std::fs::create_dir(&subdir).unwrap();
        let err = ssh
            .upload_attachment(&subdir)
            .await
            .expect_err("directory must fail");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");

        // 3. Oversized (> 20 MiB)
        let big = dir.path().join("oversized.bin");
        let file = std::fs::File::create(&big).unwrap();
        file.set_len(MAX_SSH_ATTACHMENT_BYTES + 1).unwrap();
        drop(file);
        let err = ssh
            .upload_attachment(&big)
            .await
            .expect_err("oversized file must fail");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");

        // 4. Protected local credential paths (.ssh / .git / .codex/auth.json)
        for rel in [".ssh/id_rsa", ".git/config", ".codex/auth.json"] {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "secret").unwrap();
            let err = ssh
                .upload_attachment(&path)
                .await
                .expect_err("protected path must fail");
            assert!(
                matches!(err, SshError::Invalid(_)),
                "expected Invalid for {rel}, got {err:?}"
            );
        }

        // 5. Local symlink rejection (cross-platform)
        let target = dir.path().join("real.md");
        std::fs::write(&target, "# real").unwrap();
        let link = dir.path().join("linked.md");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let err = ssh
                .upload_attachment(&link)
                .await
                .expect_err("symlink must fail");
            assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");
        }
        #[cfg(windows)]
        {
            if let Err(win_err) = std::os::windows::fs::symlink_file(&target, &link) {
                assert_eq!(win_err.raw_os_error(), Some(1314));
                let junction = dir.path().join("linked_dir");
                let status = std::process::Command::new("cmd")
                    .args(["/d", "/c", "mklink", "/J"])
                    .arg(&junction)
                    .arg(&subdir)
                    .status()
                    .unwrap();
                assert!(status.success());
                let err = ssh
                    .upload_attachment(&junction)
                    .await
                    .expect_err("junction must fail");
                assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");
            } else {
                let err = ssh
                    .upload_attachment(&link)
                    .await
                    .expect_err("symlink must fail");
                assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");
            }
        }
    }

    #[cfg(unix)]
    fn create_fake_ssh_shim(dir: &Path, remote_home: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;

        let shim = dir.join("fake-ssh.sh");
        let quoted_home = posix_quote(remote_home.to_str().expect("utf8 remote home"));
        let script = format!(
            r#"#!/bin/sh
set -eu
seen_batch=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        -o)
            shift
            if [ "${{1:-}}" = "BatchMode=yes" ]; then seen_batch=1; fi
            shift
            ;;
        --)
            shift
            break
            ;;
        *)
            shift
            ;;
    esac
done
[ "$seen_batch" -eq 1 ] || {{ echo "missing BatchMode=yes" >&2; exit 255; }}
[ "$#" -eq 2 ] || {{ echo "unexpected ssh positional count: $#" >&2; exit 255; }}
remote_cmd=$2
export HOME={quoted_home}
exec /bin/sh -c "$remote_cmd"
"#
        );
        std::fs::write(&shim, script).expect("write fake ssh shim");
        let mut perms = std::fs::metadata(&shim).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&shim, perms).expect("chmod fake ssh shim");
        shim
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_attachment_streams_text_and_binary_with_unicode_spaces_and_strict_perms() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let remote_home = dir.path().join("remote home");
        std::fs::create_dir_all(&remote_home).unwrap();
        let shim = create_fake_ssh_shim(dir.path(), &remote_home);
        let ssh = Ssh::with_executable(sample_host(), shim).unwrap();

        // 1. Text file with Chinese characters, spaces, and apostrophe
        let local_doc = dir.path().join("测试 '设计' 方案.md");
        let doc_content = "# 架构方案\n支持中文、空格与 '单引号'。\n";
        std::fs::write(&local_doc, doc_content).unwrap();

        let remote_doc_path = ssh
            .upload_attachment(&local_doc)
            .await
            .expect("upload text doc");
        assert!(
            is_remote_attachment_path(&remote_doc_path),
            "unexpected path: {remote_doc_path}"
        );
        assert!(remote_doc_path.ends_with("/测试 '设计' 方案.md"));
        let on_disk_doc = PathBuf::from(&remote_doc_path);
        assert_eq!(std::fs::read_to_string(&on_disk_doc).unwrap(), doc_content);
        let file_mode = std::fs::metadata(&on_disk_doc)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600);
        let dir_mode = std::fs::metadata(on_disk_doc.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        // Ensure no leftover temp files in the upload directory
        let entries: Vec<_> = std::fs::read_dir(on_disk_doc.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);

        // 2. Binary file containing NUL bytes across multiple 64 KiB chunks
        let local_bin = dir.path().join("报表 数据.xlsx");
        let mut bin_bytes = Vec::with_capacity(140 * 1024);
        for i in 0..(140 * 1024) {
            bin_bytes.push(if i % 17 == 0 { 0u8 } else { (i % 251) as u8 });
        }
        std::fs::write(&local_bin, &bin_bytes).unwrap();
        let remote_bin_path = ssh
            .upload_attachment(&local_bin)
            .await
            .expect("upload binary file");
        assert!(is_remote_attachment_path(&remote_bin_path));
        assert_eq!(std::fs::read(&remote_bin_path).unwrap(), bin_bytes);

        // 3. Empty file (0 bytes)
        let local_empty = dir.path().join("empty.txt");
        std::fs::write(&local_empty, b"").unwrap();
        let remote_empty_path = ssh
            .upload_attachment(&local_empty)
            .await
            .expect("upload empty file");
        assert_eq!(std::fs::read(&remote_empty_path).unwrap(), b"");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_attachment_rejects_remote_symlink_tampering() {
        let dir = tempfile::tempdir().expect("tempdir");
        let remote_home = dir.path().join("remote-home");
        let outside = dir.path().join("outside-target");
        std::fs::create_dir_all(remote_home.join(".braid")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, remote_home.join(".braid/attachments")).unwrap();

        let shim = create_fake_ssh_shim(dir.path(), &remote_home);
        let ssh = Ssh::with_executable(sample_host(), shim).unwrap();

        let local_doc = dir.path().join("spec.md");
        std::fs::write(&local_doc, "hello").unwrap();

        let err = ssh
            .upload_attachment(&local_doc)
            .await
            .expect_err("symlinked attachments dir must be rejected");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_attachment_file_allows_regular_attachments_and_blocks_escapes_and_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let remote_home = dir.path().join("remote-home");
        let remote_ssh_dir = remote_home.join(".ssh");
        std::fs::create_dir_all(&remote_ssh_dir).unwrap();
        std::fs::write(remote_ssh_dir.join("id_rsa"), "FAKE-KEY").unwrap();

        let shim = create_fake_ssh_shim(dir.path(), &remote_home);
        let ssh = Ssh::with_executable(sample_host(), shim).unwrap();

        // Upload a text doc and a binary doc
        let local_md = dir.path().join("SQL 查询.sql");
        std::fs::write(&local_md, "SELECT * FROM users;\n").unwrap();
        let remote_md = ssh.upload_attachment(&local_md).await.unwrap();

        let local_bin = dir.path().join("blob.pdf");
        std::fs::write(&local_bin, b"%PDF-1.7\x00\x01\x02\xff").unwrap();
        let remote_bin = ssh.upload_attachment(&local_bin).await.unwrap();

        // 1. Preview regular text attachment
        let md_res = ssh
            .read_attachment_file(&remote_md)
            .await
            .unwrap()
            .expect("md preview");
        assert!(!md_res.binary);
        assert_eq!(md_res.text.as_deref(), Some("SELECT * FROM users;\n"));
        assert_eq!(md_res.size, "SELECT * FROM users;\n".len() as u64);

        // 2. Preview binary attachment
        let bin_res = ssh
            .read_attachment_file(&remote_bin)
            .await
            .unwrap()
            .expect("bin preview");
        assert!(bin_res.binary);
        assert_eq!(bin_res.text, None);

        // 3. Large text file (> 2 MiB) returns truncated metadata without text
        let big_ulid = generate_ulid();
        let big_dir = remote_home.join(".braid/attachments").join(&big_ulid);
        std::fs::create_dir_all(&big_dir).unwrap();
        let big_file = big_dir.join("large.log");
        std::fs::write(&big_file, vec![b'x'; 2 * 1024 * 1024 + 128]).unwrap();
        let canonical_home = std::fs::canonicalize(&remote_home).unwrap();
        let big_remote_path = format!(
            "{}/.braid/attachments/{big_ulid}/large.log",
            canonical_home.to_string_lossy()
        );
        let big_res = ssh
            .read_attachment_file(&big_remote_path)
            .await
            .unwrap()
            .expect("large log preview");
        assert!(!big_res.binary);
        assert_eq!(big_res.text, None);
        assert_eq!(big_res.size, 2 * 1024 * 1024 + 128);

        // 4. Missing valid attachment returns Ok(None)
        let missing_path = format!(
            "{}/.braid/attachments/{big_ulid}/missing.md",
            canonical_home.to_string_lossy()
        );
        assert!(
            ssh.read_attachment_file(&missing_path)
                .await
                .unwrap()
                .is_none()
        );

        // 5. Symlink inside attachment dir pointing to .ssh/id_rsa is rejected
        let symlink_file = big_dir.join("notes.md");
        std::os::unix::fs::symlink(remote_ssh_dir.join("id_rsa"), &symlink_file).unwrap();
        let symlink_remote_path = format!(
            "{}/.braid/attachments/{big_ulid}/notes.md",
            canonical_home.to_string_lossy()
        );
        let err = ssh
            .read_attachment_file(&symlink_remote_path)
            .await
            .expect_err("symlink attachment must fail");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");

        // 6. Forged different HOME prefix is rejected on the remote side
        let forged_path = format!("/home/other/.braid/attachments/{big_ulid}/large.log");
        let err = ssh
            .read_attachment_file(&forged_path)
            .await
            .expect_err("mismatched HOME prefix must fail");
        assert!(matches!(err, SshError::Invalid(_)), "got {err:?}");
    }

    #[test]
    fn classifies_transient_ssh_network_disconnects_and_keeps_config_errors_distinct() {
        for transient in [
            "client_loop: send disconnect: Broken pipe",
            "Connection reset by 10.0.0.5 port 22",
            "ssh: connect to host dev port 22: Connection timed out",
            "mux_client_request_session: session request failed",
            "Operation timed out after 10 seconds",
            "Connection closed by 10.0.0.5 port 22",
            "SSH 连接已断开（网络中断或休眠唤醒）",
        ] {
            assert!(
                is_transient_network_error(transient),
                "expected transient: {transient}"
            );
            assert!(
                !connection_hint(transient).contains("unknown"),
                "transient failure must produce an actionable hint"
            );
        }
        assert!(connection_hint("client_loop: send disconnect: Broken pipe").contains("已断开"));
        assert!(!is_transient_network_error(
            "Permission denied (publickey)."
        ));
        assert!(!is_transient_network_error("Host key verification failed."));
        assert!(!is_transient_network_error(
            "remote host identification has changed"
        ));
        assert!(connection_hint("Permission denied (publickey).").contains("认证失败"));
    }

    #[test]
    fn ssh_argv_pins_no_persistent_control_socket_and_reset_is_safe() {
        let host = SshHostConfig {
            id: "dev".into(),
            name: "Dev".into(),
            host: "dev.example".into(),
            port: Some(22),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: None,
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
            claude_command: None,
        };
        let ssh =
            Ssh::with_executable(host, std::path::PathBuf::from("ssh")).expect("valid ssh config");
        let argv = ssh.argv("true", &[]);
        assert!(
            argv.windows(2)
                .any(|pair| pair == ["-o", "ControlMaster=no"])
        );
        assert!(
            argv.windows(2)
                .any(|pair| pair == ["-o", "ControlPath=none"])
        );
        ssh.reset_stale_connection();
        assert_eq!(SSH_HEALTH_TIMEOUT, Duration::from_secs(5));
    }
}
