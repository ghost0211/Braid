//! Source-repository configuration and local, opt-in script execution.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    time::{Duration, Instant},
};

use braid_protocol::{
    ProjectConfigInfo, ProjectScriptDef, ProjectScriptKind, ProjectScriptRunResult,
    WorktreeCopyReport,
};
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::{
    error::{BraidError, Result},
    process::spawn_agent,
};

const FILE_LIMIT: u64 = 10 * 1024 * 1024;
pub(crate) const LOG_LIMIT: usize = 12 * 1024;

#[derive(Deserialize)]
struct Config {
    worktree: Option<CopyOptions>,
    scripts: Option<Scripts>,
}
#[derive(Deserialize)]
struct CopyOptions {
    #[serde(rename = "copyFiles")]
    files: Option<Vec<String>>,
}
#[derive(Default, Deserialize)]
struct Scripts {
    setup: Option<String>,
    dev: Option<Dev>,
    check: Option<String>,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Dev {
    Short(String),
    Full {
        command: Option<String>,
        #[serde(rename = "previewUrl")]
        preview_url: Option<String>,
    },
}

fn invalid(message: impl std::fmt::Display) -> BraidError {
    BraidError::new(
        BraidError::CONFLICT,
        format!("braid.json 配置错误 / Invalid configuration: {message}"),
    )
}

fn fingerprint(bytes: &[u8]) -> String {
    // Use the SHA-256 provider already linked into Braid.
    let sha = rustls::crypto::ring::cipher_suite::TLS13_AES_128_GCM_SHA256
        .tls13()
        .unwrap()
        .common
        .hash_provider;
    sha.hash(bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn command(text: Option<String>) -> Result<Option<String>> {
    let Some(text) = text.filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };
    // Dev is typed into a PTY. Enforce the same single-command grammar here
    // as for the two commands which use the managed process runner.
    argv(&text)?;
    Ok(Some(text.trim().to_owned()))
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and other reparse points.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

fn read(root: &Path) -> Result<Option<(ProjectConfigInfo, Vec<String>)>> {
    let path = root.join("braid.json");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if linked(&meta) || !meta.is_file() => {
            return Err(invalid("expected a regular file"));
        }
        Err(e) => return Err(invalid(e)),
        _ => {}
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(invalid)?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(invalid)?;
    if bytes.len() > 1024 * 1024 {
        return Err(invalid("file exceeds 1 MiB"));
    }
    let config: Config =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(invalid)?;
    let scripts = config.scripts.unwrap_or_default();
    let (dev, preview_url) = match scripts.dev {
        Some(Dev::Short(s)) => (Some(s), None),
        Some(Dev::Full {
            command,
            preview_url,
        }) => (command, preview_url),
        None => (None, None),
    };
    Ok(Some((
        ProjectConfigInfo {
            sha256: fingerprint(&bytes),
            setup_command: command(scripts.setup)?,
            check_command: command(scripts.check)?,
            dev: command(dev)?.map(|command| ProjectScriptDef {
                command,
                preview_url: preview_url.filter(|s| !s.trim().is_empty()),
            }),
        },
        config.worktree.and_then(|w| w.files).unwrap_or_default(),
    )))
}

pub(crate) async fn info(root: &Path) -> Result<Option<ProjectConfigInfo>> {
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || read(&root).map(|c| c.map(|v| v.0)))
        .await
        .map_err(invalid)?
}

fn unsafe_path() -> io::Error {
    io::Error::other("unsafe path")
}

fn copy_one(source: &Path, dest: &Path, name: &str) -> io::Result<bool> {
    let parts: Vec<_> = name.split(['/', '\\']).collect();
    for part in &parts {
        let lower = part.to_ascii_lowercase();
        if part.is_empty()
            || matches!(*part, "." | "..")
            || part.ends_with(['.', ' '])
            || part.contains(':')
            || part.chars().any(char::is_control)
            || lower == ".git"
            || lower.starts_with("git~")
            || lower.starts_with(".git~")
        {
            return Err(unsafe_path());
        }
    }
    let mut src = source.to_owned();
    for part in &parts {
        src.push(part);
        match fs::symlink_metadata(&src) {
            Ok(meta) if linked(&meta) => return Err(unsafe_path()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            other => {
                other?;
            }
        }
    }
    let src = src.canonicalize()?;
    let meta = src.metadata()?;
    if !src.starts_with(source) || !meta.is_file() {
        return Err(unsafe_path());
    }
    if meta.len() > FILE_LIMIT {
        return Err(io::Error::other("> 10 MiB"));
    }
    let mut bytes = Vec::new();
    File::open(src)?
        .take(FILE_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > FILE_LIMIT {
        return Err(io::Error::other("> 10 MiB"));
    }

    let (file, dirs) = parts.split_last().ok_or_else(unsafe_path)?;
    let mut parent = dest.to_owned();
    for dir in dirs {
        parent.push(dir);
        if let Err(e) = fs::create_dir(&parent)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e);
        }
        let meta = fs::symlink_metadata(&parent)?;
        if linked(&meta) || !meta.is_dir() || !parent.canonicalize()?.starts_with(dest) {
            return Err(unsafe_path());
        }
    }
    let target = parent.join(file);
    if let Ok(meta) = fs::symlink_metadata(&target)
        && (linked(&meta) || !meta.is_file())
    {
        return Err(unsafe_path());
    }
    // Never truncate an existing link or hardlink. Install the complete file atomically.
    let temp = parent.join(format!(".braid-copy-{}", ulid::Ulid::generate()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(&temp)?;
    let result = out.write_all(&bytes);
    drop(out);
    if let Err(e) = result.and_then(|_| fs::rename(&temp, target)) {
        let _ = fs::remove_file(temp);
        return Err(e);
    }
    Ok(true)
}

pub(crate) fn copy_files(source: &Path, dest: &Path) -> Result<Option<WorktreeCopyReport>> {
    let Some((_, files)) = read(source)? else {
        return Ok(None);
    };
    if files.is_empty() {
        return Ok(None);
    }
    let source = source.canonicalize().map_err(invalid)?;
    let dest = dest.canonicalize().map_err(invalid)?;
    let mut report = WorktreeCopyReport::default();
    for name in files {
        match copy_one(&source, &dest, &name) {
            Ok(true) => report.copied += 1,
            Ok(false) => report.skipped.push(name),
            Err(e) => report.rejected.push(format!("{name:?} ({e})")),
        }
    }
    Ok(Some(report))
}

// Drain the entire pipe without retaining unbounded output.
pub(crate) async fn tail(
    mut pipe: impl AsyncRead + Unpin,
    limit: usize,
) -> io::Result<(Vec<u8>, bool)> {
    let mut output = Vec::new();
    let mut block = [0; 8192];
    let mut truncated = false;
    loop {
        let len = pipe.read(&mut block).await?;
        if len == 0 {
            break;
        }
        output.extend_from_slice(&block[..len]);
        if output.len() > limit {
            output.drain(..output.len() - limit);
            truncated = true;
        }
    }
    Ok((output, truncated))
}

pub(crate) fn redact(text: &str) -> String {
    text.lines()
        .map(|line| {
            let lower = line.to_ascii_lowercase();
            let compact = lower.replace([' ', '\t', '"', '\''], "");
            if [
                "authorization:",
                "authorization=",
                "api_key=",
                "api_key:",
                "api-key:",
                "apikey=",
                "token=",
                "token:",
                "password=",
                "password:",
                "secret=",
                "secret:",
                "ghp_",
                "ghs_",
                "gho_",
                "ghu_",
                "ghr_",
                "github_pat_",
                "bearer ",
            ]
            .iter()
            .any(|s| lower.contains(s) || compact.contains(s))
                || (lower.contains("://") && lower.contains('@'))
            {
                "[redacted]"
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn log_tail(text: &str, truncated: bool) -> (String, bool) {
    let clean = redact(text);
    let start = clean.ceil_char_boundary(clean.len().saturating_sub(LOG_LIMIT));
    (clean[start..].to_owned(), truncated || start > 0)
}

// Parse simple quoted arguments only. Never interpolate values into a shell expression.
fn argv(command: &str) -> Result<Vec<String>> {
    let mut args = Vec::new();
    let mut arg = String::new();
    let mut quote = None;
    for c in command.chars() {
        if c.is_control() || "&|;<>$%!\x60^()".contains(c) {
            return Err(invalid("shell operators are not supported"));
        }
        if quote == Some(c) {
            quote = None;
        } else if quote.is_none() && matches!(c, '"' | '\'') {
            quote = Some(c);
        } else if quote.is_none() && c == ' ' {
            if !arg.is_empty() {
                args.push(std::mem::take(&mut arg));
            }
        } else {
            arg.push(c);
        }
    }
    if !arg.is_empty() {
        args.push(arg);
    }
    if quote.is_some() || args.is_empty() || args.iter().any(|s| s.contains('"')) {
        return Err(invalid("invalid command arguments"));
    }
    Ok(args)
}

pub(crate) async fn run(
    root: &Path,
    cwd: &Path,
    kind: ProjectScriptKind,
    sha256: &str,
) -> Result<ProjectScriptRunResult> {
    let config = info(root)
        .await?
        .filter(|c| c.sha256 == sha256)
        .ok_or_else(|| invalid("configuration changed, refresh before running"))?;
    let (command, seconds) = match kind {
        ProjectScriptKind::Setup => (config.setup_command, 300),
        ProjectScriptKind::Check => (config.check_command, 600),
    };
    let args = argv(&command.ok_or_else(|| invalid("script not configured"))?)?;
    execute(cwd, args, Duration::from_secs(seconds)).await
}

async fn execute(
    cwd: &Path,
    args: Vec<String>,
    timeout: Duration,
) -> Result<ProjectScriptRunResult> {
    // Strip Windows `\\?\` verbatim prefixes so `cmd.exe` never rejects the working directory.
    let cwd = crate::support::strip_windows_verbatim(cwd.to_path_buf());
    #[cfg(windows)]
    let args = if args[0].to_ascii_lowercase().ends_with(".exe") {
        args
    } else {
        ["cmd.exe", "/D", "/V:OFF", "/S", "/C"]
            .map(String::from)
            .into_iter()
            .chain(args)
            .collect()
    };
    let (program, args) = args.split_first().unwrap();
    let start = Instant::now();
    let mut child = spawn_agent(program, args, &cwd, &[])?;
    drop(child.take_stdin());
    let stdout = child.take_stdout().unwrap();
    let completed = tokio::time::timeout(timeout, async {
        tokio::try_join!(child.wait(), tail(stdout, LOG_LIMIT * 2))
    })
    .await;
    let Ok(completed) = completed else {
        child.kill_tree().await.map_err(invalid)?;
        return Err(invalid("script timed out"));
    };
    child.shutdown(Duration::ZERO).await.map_err(invalid)?;
    let (status, (bytes, truncated)) = completed.map_err(invalid)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    let stderr = child.recent_stderr();
    if !stderr.is_empty() {
        text.push('\n');
        text.push_str(&stderr.join("\n"));
    }
    let (output, truncated) = log_tail(&text, truncated || stderr.len() == 64);
    Ok(ProjectScriptRunResult {
        exit_code: status.code().unwrap_or(-1),
        duration_ms: start.elapsed().as_millis() as u32,
        output,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix("项目 测试 ")
            .tempdir()
            .unwrap()
    }

    #[test]
    fn config_shapes_hash_and_errors() {
        let dir = project();
        let root = dir.path();
        let path = root.join("braid.json");
        assert!(read(root).unwrap().is_none());
        assert_eq!(
            fingerprint(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        fs::write(&path, r#"{"scripts":{"dev":"pnpm dev","setup":" "}}"#).unwrap();
        let c = read(root).unwrap().unwrap().0;
        assert_eq!(c.dev.unwrap().command, "pnpm dev");
        assert!(c.setup_command.is_none());
        fs::write(
            &path,
            r#"{"scripts":{"dev":{"command":"npm start","previewUrl":"http://localhost:3000"}}}"#,
        )
        .unwrap();
        let dev = read(root).unwrap().unwrap().0.dev.unwrap();
        assert_eq!(dev.preview_url.unwrap(), "http://localhost:3000");
        for bad in [
            "{",
            r#"{"scripts":{"dev":88}}"#,
            r#"{"scripts":{"dev":"hello\nexit"}}"#,
            r#"{"scripts":{"dev":"pnpm dev && other"}}"#,
        ] {
            fs::write(&path, bad).unwrap();
            assert!(read(root).unwrap_err().message.contains("braid.json"));
        }
        assert!(argv("echo ok && exit").is_err());
        assert_eq!(argv("tool \"中文 路径\"").unwrap(), ["tool", "中文 路径"]);
    }

    #[test]
    fn copies_nested_rejects_escape_and_oversize() {
        let src = project();
        let dest = project();
        fs::create_dir(src.path().join("子 目录")).unwrap();
        fs::write(src.path().join("子 目录/.env"), "sample").unwrap();
        File::create(src.path().join("large"))
            .unwrap()
            .set_len(FILE_LIMIT + 1)
            .unwrap();
        fs::write(src.path().join("braid.json"),r#"{"worktree":{"copyFiles":["子 目录/.env","missing","../x","a\\..\\x","C:\\tmp","/root",".GiT/config",".git. /config","large","secret:ads"]}}"#).unwrap();
        let r = copy_files(src.path(), dest.path()).unwrap().unwrap();
        assert_eq!(r.copied, 1);
        assert_eq!(r.skipped, ["missing"]);
        assert_eq!(r.rejected.len(), 8);
        assert_eq!(
            fs::read(dest.path().join("子 目录/.env")).unwrap(),
            b"sample"
        );
    }

    #[test]
    fn blocks_links_on_both_sides() {
        let src = project();
        let dest = project();
        let external = project();
        fs::write(external.path().join("file"), "outside").unwrap();
        for (from, to) in [(src.path(), dest.path()), (dest.path(), src.path())] {
            let link = from.join("link");
            #[cfg(unix)]
            std::os::unix::fs::symlink(external.path(), &link).unwrap();
            #[cfg(windows)]
            {
                let status = std::process::Command::new("cmd.exe")
                    .args(["/D", "/C", "mklink", "/J"])
                    .arg(&link)
                    .arg(external.path())
                    .output()
                    .unwrap();
                assert!(status.status.success());
            }
            fs::create_dir(to.join("link")).unwrap();
            fs::write(to.join("link/file"), "local").unwrap();
            assert!(
                copy_one(
                    &src.path().canonicalize().unwrap(),
                    &dest.path().canonicalize().unwrap(),
                    "link/file"
                )
                .is_err()
            );
            assert_eq!(fs::read(external.path().join("file")).unwrap(), b"outside");
            fs::remove_file(to.join("link/file")).unwrap();
            fs::remove_dir(to.join("link")).unwrap();
            #[cfg(unix)]
            fs::remove_file(link).unwrap();
            #[cfg(windows)]
            fs::remove_dir(link).unwrap();
        }
    }

    #[tokio::test]
    async fn timeout_stops_the_managed_command() {
        let dir = project();
        #[cfg(windows)]
        let command = "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 30";
        #[cfg(unix)]
        let command = "sleep 30";
        let error = execute(
            dir.path(),
            argv(command).unwrap(),
            Duration::from_millis(100),
        )
        .await
        .unwrap_err();
        assert!(error.message.contains("timed out"));
    }

    #[tokio::test]
    async fn script_hash_exit_code_and_tail() {
        let dir = project();
        let root = dir.path();
        fs::write(
            root.join("输出 文件.txt"),
            format!("{}end", "x".repeat(32000)),
        )
        .unwrap();
        #[cfg(windows)]
        let scripts = r#"{"scripts":{"check":"exit /b 7","setup":"type '输出 文件.txt'"}}"#;
        #[cfg(unix)]
        let scripts = r#"{"scripts":{"check":"false","setup":"cat '输出 文件.txt'"}}"#;
        fs::write(root.join("braid.json"), scripts).unwrap();
        let hash = info(root).await.unwrap().unwrap().sha256;
        let r = run(root, root, ProjectScriptKind::Setup, &hash)
            .await
            .unwrap();
        assert!(r.truncated && r.output.ends_with("end") && r.output.len() <= LOG_LIMIT);
        assert_eq!(r.exit_code, 0);
        assert_ne!(
            run(root, root, ProjectScriptKind::Check, &hash)
                .await
                .unwrap()
                .exit_code,
            0
        );
        fs::write(root.join("braid.json"), "{}").unwrap();
        assert!(
            run(root, root, ProjectScriptKind::Setup, &hash)
                .await
                .is_err()
        );
    }
}
