//! Internal helpers shared across `braid-core` modules.

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use braid_git::GitError;
use braid_protocol::{ContentBlock, FileReadScope, Task, TaskEvent, ToolOutput};
use braid_store::{Store, StoreError};

use crate::error::{BraidError, Result};

/// Returns the current Unix timestamp in milliseconds.
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Converts a [`StoreError`] into an IPC-ready [`BraidError`].
pub(crate) fn map_store_error(err: StoreError) -> BraidError {
    match err {
        StoreError::NotFound { entity, id } => {
            BraidError::new(BraidError::NOT_FOUND, format!("{entity} '{id}' not found"))
        }
        other => {
            let message = other.to_string();
            let lower = message.to_ascii_lowercase();
            if lower.contains("unique constraint") || lower.contains("foreign key constraint") {
                BraidError::new(BraidError::CONFLICT, message)
            } else {
                BraidError::new(BraidError::INTERNAL, message)
            }
        }
    }
}

/// Converts a [`GitError`] into an IPC-ready [`BraidError`].
pub(crate) fn map_git_error(err: GitError) -> BraidError {
    match err {
        GitError::Ssh(err) => crate::ssh::map_ssh_error(err),
        GitError::NotInstalled(msg) => BraidError::new(BraidError::PROVIDER_UNAVAILABLE, msg),
        GitError::NotRepository(path) => BraidError::new(
            BraidError::CONFLICT,
            format!("Directory '{}' is not a Git repository", path.display()),
        ),
        GitError::InvalidPath(path) => BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid repository path: '{path}'"),
        ),
        GitError::PathOutsideRepository(path) => BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path escapes repository: '{}'", path.display()),
        ),
        GitError::PathIsDirectory(path) => BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path is a directory: '{}'", path.display()),
        ),
        GitError::EmptyRepository(path) => BraidError::new(
            BraidError::CONFLICT,
            format!(
                "仓库 '{}' 尚无提交记录，无法创建独立 worktree，请先提交一次初始版本。",
                path.display()
            ),
        ),
        GitError::InvalidBranch(branch) => BraidError::new(
            BraidError::CONFLICT,
            format!("无效的 Git 分支名：'{branch}'"),
        ),
        GitError::BranchAlreadyExists(branch) => BraidError::new(
            BraidError::CONFLICT,
            format!("分支 '{branch}' 已存在，请更换分支名或直接切换。"),
        ),
        GitError::BranchNotFound(branch) => BraidError::new(
            BraidError::NOT_FOUND,
            format!("本地分支 '{branch}' 不存在。"),
        ),
        GitError::CheckoutFailed { branch, message } => BraidError::new(
            BraidError::CONFLICT,
            format!("切换分支 '{branch}' 失败：{message}"),
        ),
        GitError::WorktreeExists(path) => BraidError::new(
            BraidError::CONFLICT,
            format!("worktree 目录已存在：'{}'", path.display()),
        ),
        GitError::NothingToCommit => {
            BraidError::new(BraidError::CONFLICT, "当前 worktree 没有可提交的改动。")
        }
        GitError::DirtyWorkingTree(path) => BraidError::new(
            BraidError::CONFLICT,
            format!(
                "源工作区 '{}' 存在未提交改动或进行中的合并操作，请先提交或清理后再合并。",
                path.display()
            ),
        ),
        GitError::MergeConflict {
            branch,
            target,
            files,
        } => BraidError::new(
            BraidError::CONFLICT,
            format_merge_conflict_message(&branch, &target, &files),
        ),
        other => BraidError::new(BraidError::INTERNAL, other.to_string()),
    }
}

/// Formats a user-facing merge conflict message that also supports structured UI parsing.
pub(crate) fn format_merge_conflict_message(
    branch: &str,
    target: &str,
    files: &[String],
) -> String {
    let mut msg = format!(
        "合并存在冲突（目标分支 {target}，来源分支 {branch}），已安全停止且未修改源工作区。冲突文件："
    );
    for file in files {
        msg.push('\n');
        msg.push_str("- ");
        msg.push_str(file);
    }
    msg
}

/// Strips Windows verbatim prefixes (`\\?\` / `\\?\UNC\`) produced by `canonicalize`.
pub(crate) fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        path
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Compares two paths using platform semantics (case-insensitive on Windows).
pub(crate) fn paths_equal(left: &Path, right: &Path) -> bool {
    let left = strip_windows_verbatim(left.to_path_buf());
    let right = strip_windows_verbatim(right.to_path_buf());
    #[cfg(windows)]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Returns whether `candidate` is equal to or strictly inside `root`.
pub(crate) fn path_starts_with(candidate: &Path, root: &Path) -> bool {
    let candidate = strip_windows_verbatim(candidate.to_path_buf());
    let root = strip_windows_verbatim(root.to_path_buf());

    let mut cand_comps = candidate.components();
    for root_comp in root.components() {
        let Some(cand_comp) = cand_comps.next() else {
            return false;
        };
        #[cfg(windows)]
        {
            if !cand_comp
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&root_comp.as_os_str().to_string_lossy())
            {
                return false;
            }
        }
        #[cfg(not(windows))]
        {
            if cand_comp != root_comp {
                return false;
            }
        }
    }
    true
}

/// Reads a bounded raster image for use as a local prompt attachment.
pub(crate) async fn read_attachment_image(
    raw: &str,
) -> Result<braid_protocol::AttachmentImageData> {
    use tokio::io::AsyncReadExt;

    const LIMIT: u64 = 10 * 1024 * 1024;
    let invalid = |message: &str| BraidError::new(BraidError::INVALID_PATH, message);
    let path = Path::new(raw);
    let raster_type =
        |path: &Path| crate::diff::image_mime_type(path).filter(|mime| *mime != "image/svg+xml");
    let mime = raster_type(path)
        .filter(|_| path.is_absolute())
        .ok_or_else(|| invalid("请选择 PNG、JPEG、WebP、GIF 或 BMP 格式的本地图片"))?;
    let canonical = tokio::fs::canonicalize(path)
        .await
        .map_err(|_| invalid("图片路径不可用"))?;
    if raster_type(&canonical) != Some(mime) {
        return Err(invalid("图片路径指向的文件格式不一致"));
    }
    let metadata = tokio::fs::metadata(&canonical)
        .await
        .map_err(|_| invalid("无法读取图片信息"))?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err(invalid("图片必须是普通文件且大小不超过 10 MiB"));
    }
    let mut file = tokio::fs::File::open(canonical)
        .await
        .map_err(|_| invalid("无法打开图片"))?;
    let mut header = [0; 12];
    file.read_exact(&mut header)
        .await
        .map_err(|_| invalid("图片文件不完整"))?;
    let matches_format = match mime {
        "image/png" => header.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => header.starts_with(b"\xff\xd8\xff"),
        "image/gif" => header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a"),
        "image/webp" => header.starts_with(b"RIFF") && &header[8..] == b"WEBP",
        "image/bmp" => header.starts_with(b"BM"),
        _ => false,
    };
    if !matches_format {
        return Err(invalid("图片内容与扩展名不匹配"));
    }
    let mut bytes = header.to_vec();
    file.take(LIMIT + 1 - header.len() as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| invalid("无法读取图片"))?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("图片大小不超过 10 MiB"));
    }
    Ok(braid_protocol::AttachmentImageData {
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        mime_type: mime.into(),
        data_base64: crate::diff::encode_base64(&bytes),
    })
}

/// A validated path guaranteed to resolve inside a task's working directory.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedTaskPath {
    /// Absolute filesystem path inside `cwd`.
    pub absolute: PathBuf,
    /// Relative path from `cwd` normalized with `/` separators.
    pub relative_posix: String,
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static ARTIFACT_TEST_HOME: PathBuf;
}

/// A validated read-only local preview path together with its authorization scope.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedReadonlyPath {
    pub path: PathBuf,
    pub scope: FileReadScope,
    pub workspace_name: Option<String>,
}

/// Marker embedded in errors rejected by the hard sensitive/credential path blocklist.
pub(crate) const SENSITIVE_PATH_ERROR_MSG: &str =
    "出于安全限制，不允许预览敏感目录或凭据文件（sensitive_path）。";

fn resolve_home_pair_sync_fallback() -> Option<PathBuf> {
    #[cfg(test)]
    {
        ARTIFACT_TEST_HOME
            .try_with(Clone::clone)
            .ok()
            .or_else(std::env::home_dir)
    }
    #[cfg(not(test))]
    {
        std::env::home_dir()
    }
}

/// Checks whether a local path hits a protected OS/credential directory or sensitive secret
/// filename. Always checked on both the logical path and the canonicalized real path.
pub(crate) fn is_forbidden_local_sensitive_path(
    path: &Path,
    home: Option<&Path>,
    canonical_home: Option<&Path>,
) -> bool {
    let cleaned = strip_windows_verbatim(path.to_path_buf());
    let posix = cleaned.to_string_lossy().replace('\\', "/");
    let lower = posix.to_ascii_lowercase();
    if lower.is_empty() || lower.contains('\0') {
        return true;
    }

    // Block POSIX and Windows OS system/credential roots.
    if lower.starts_with("/etc/passwd")
        || lower.starts_with("/etc/shadow")
        || lower.starts_with("/etc/gshadow")
        || lower.starts_with("/etc/sudoers")
        || lower.starts_with("/proc/")
        || lower == "/proc"
        || lower.starts_with("/sys/")
        || lower == "/sys"
        || lower.contains("/windows/system32/")
        || lower.contains("/windows/syswow64/")
        || lower.ends_with("/windows/win.ini")
        || lower.ends_with("/windows/system.ini")
        || lower.contains("/google/chrome/user data/")
        || lower.contains("/microsoft/edge/user data/")
        || lower.contains("/mozilla/firefox/profiles/")
    {
        return true;
    }

    let in_home_private = [home, canonical_home].into_iter().flatten().any(|base| {
        [
            ".ssh",
            ".aws",
            ".gnupg",
            ".kube",
            ".docker",
            ".codex",
            ".opencode",
            ".config/gh",
            ".config/gcloud",
            ".config/opencode",
        ]
        .iter()
        .any(|dir| path_starts_with(&cleaned, &base.join(dir)))
    });
    if in_home_private {
        return true;
    }

    let in_approved_artifact = [home, canonical_home].into_iter().flatten().any(|base| {
        [".gemini/antigravity-cli/brain", ".claude/plans"]
            .iter()
            .any(|dir| path_starts_with(&cleaned, &base.join(dir)))
    });

    let segments: Vec<String> = lower
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(str::to_owned)
        .collect();
    let Some(leaf) = segments.last() else {
        return true;
    };

    for (idx, seg) in segments.iter().enumerate() {
        if matches!(
            seg.as_str(),
            ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker" | ".git" | ".codex" | ".opencode"
        ) {
            return true;
        }
        if seg == ".config"
            && segments
                .get(idx + 1)
                .is_some_and(|next| matches!(next.as_str(), "gh" | "gcloud" | "opencode"))
        {
            return true;
        }
        if !in_approved_artifact && matches!(seg.as_str(), ".gemini" | ".claude") {
            return true;
        }
    }

    is_sensitive_local_filename(leaf)
}

fn is_sensitive_local_filename(leaf: &str) -> bool {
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
            | "win.ini"
            | "system.ini"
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

fn decode_percent_utf8(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Normalizes a raw local/remote path or `file://` URI (stripping `#L..` fragments & percent escapes).
pub(crate) fn normalize_candidate_path_text(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some(stripped) = s.strip_prefix('<').and_then(|v| v.strip_suffix('>')) {
        s = stripped.trim();
    }
    if let Some(rest) = s
        .strip_prefix("file:///")
        .or_else(|| s.strip_prefix("FILE:///"))
    {
        let decoded = decode_percent_utf8(rest);
        let bytes = decoded.as_bytes();
        // `file:///D:/foo` -> `D:/foo`; `file:///home/foo` -> `/home/foo`.
        let body = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            decoded
        } else {
            format!("/{decoded}")
        };
        return strip_line_fragment(&body).to_owned();
    }
    let decoded = if s.contains('%') {
        decode_percent_utf8(s)
    } else {
        s.to_owned()
    };
    strip_line_fragment(&decoded).to_owned()
}

fn strip_line_fragment(path: &str) -> &str {
    let without_hash = path.split('#').next().unwrap_or(path);
    let without_query = without_hash.split('?').next().unwrap_or(without_hash);
    // Strip trailing `:line` or `:line:col` while preserving Windows drive letter `C:`.
    let bytes = without_query.as_bytes();
    let min_colon = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        2
    } else {
        0
    };
    if let Some(last_colon) = without_query.rfind(':')
        && last_colon > min_colon
    {
        let tail = &without_query[last_colon + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            let prefix = &without_query[..last_colon];
            if let Some(prev_colon) = prefix.rfind(':')
                && prev_colon > min_colon
            {
                let mid = &prefix[prev_colon + 1..];
                if !mid.is_empty() && mid.bytes().all(|b| b.is_ascii_digit()) {
                    return &prefix[..prev_colon];
                }
            }
            return prefix;
        }
    }
    without_query
}

fn canonical_path_compare_key(raw: &str, is_remote: bool) -> String {
    let normalized = normalize_candidate_path_text(raw);
    let mut slashes = normalized.replace('\\', "/");
    slashes = strip_windows_verbatim_text(&slashes).to_owned();
    while slashes.len() > 1 && slashes.ends_with('/') {
        slashes.pop();
    }
    if is_remote {
        slashes
    } else if cfg!(windows) {
        slashes.to_ascii_lowercase()
    } else {
        // Normalize Windows-style drive letters case-insensitively on all hosts for unit tests.
        let bytes = slashes.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            slashes.to_ascii_lowercase()
        } else {
            slashes
        }
    }
}

fn strip_windows_verbatim_text(input: &str) -> &str {
    input
        .strip_prefix("//?/")
        .or_else(|| input.strip_prefix("//./"))
        .unwrap_or(input)
}

fn path_leaf_name(raw: &str) -> Option<String> {
    let normalized = normalize_candidate_path_text(raw).replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let leaf = trimmed.rsplit('/').next()?.trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        None
    } else {
        Some(leaf.to_owned())
    }
}

fn extract_paths_from_markdown_text(text: &str, out: &mut Vec<String>) {
    // 1. Markdown links/images: `[label](target)`
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            let start = i + 2;
            let mut depth = 1usize;
            let mut j = start;
            while j < bytes.len() && depth > 0 {
                match bytes[j] {
                    b'(' => depth += 1,
                    b')' => depth -= 1,
                    b'\r' | b'\n' => break,
                    _ => {}
                }
                if depth > 0 {
                    j += 1;
                }
            }
            if depth == 0 && j > start {
                let raw_target = text[start..j].trim();
                let target = raw_target
                    .split_once(" \"")
                    .map(|(head, _)| head)
                    .unwrap_or(raw_target)
                    .trim();
                if looks_like_file_path_token(target) {
                    out.push(target.to_owned());
                }
            }
            i = j + 1;
            continue;
        }
        i += 1;
    }

    // 2. Inline code spans containing path separators: `` `D:/proj/foo.sql` ``
    let mut in_tick = false;
    let mut tick_start = 0usize;
    for (idx, ch) in text.char_indices() {
        if ch == '`' {
            if in_tick {
                let snippet = text[tick_start..idx].trim();
                if !snippet.contains('\n') && looks_like_file_path_token(snippet) {
                    out.push(snippet.to_owned());
                }
                in_tick = false;
            } else {
                in_tick = true;
                tick_start = idx + 1;
            }
        }
    }
}

fn looks_like_file_path_token(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("data:")
    {
        return false;
    }
    if lower.starts_with("file:///") {
        return true;
    }
    let normalized = normalize_candidate_path_text(trimmed);
    looks_absolute(&normalized) && (normalized.contains('/') || normalized.contains('\\'))
}

fn collect_json_path_strings(value: &serde_json::Value, depth: u8, out: &mut Vec<String>) {
    if depth > 4 {
        return;
    }
    match value {
        serde_json::Value::String(s) => {
            if looks_like_file_path_token(s) {
                out.push(s.clone());
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter().take(64) {
                collect_json_path_strings(item, depth + 1, out);
            }
        }
        serde_json::Value::Object(map) => {
            for (key, val) in map {
                let is_path_key = matches!(
                    key.as_str(),
                    "path"
                        | "Path"
                        | "filePath"
                        | "file_path"
                        | "targetFile"
                        | "TargetFile"
                        | "absolutePath"
                        | "AbsolutePath"
                        | "file"
                        | "filename"
                        | "TargetFilepath"
                        | "paths"
                        | "files"
                );
                if is_path_key
                    || matches!(
                        val,
                        serde_json::Value::Object(_) | serde_json::Value::Array(_)
                    )
                {
                    collect_json_path_strings(val, depth + 1, out);
                }
            }
        }
        _ => {}
    }
}

fn extract_paths_from_event(event: &TaskEvent, out: &mut Vec<String>) {
    match event {
        TaskEvent::FileChanged { path, .. } => out.push(path.clone()),
        TaskEvent::ToolCallStarted {
            title,
            input,
            locations,
            ..
        } => {
            for loc in locations {
                out.push(loc.path.clone());
            }
            if let Some(val) = input {
                collect_json_path_strings(val, 0, out);
            }
            extract_paths_from_markdown_text(title, out);
        }
        TaskEvent::ToolCallUpdated {
            title,
            output,
            locations,
            ..
        } => {
            if let Some(locs) = locations {
                for loc in locs {
                    out.push(loc.path.clone());
                }
            }
            if let Some(t) = title {
                extract_paths_from_markdown_text(t, out);
            }
            if let Some(ToolOutput::Text { text }) = output {
                extract_paths_from_markdown_text(text, out);
            }
        }
        TaskEvent::TurnStarted { content, .. } => {
            for block in content {
                match block {
                    ContentBlock::FileRef { path, .. } => out.push(path.clone()),
                    ContentBlock::Text { text } => extract_paths_from_markdown_text(text, out),
                    ContentBlock::Image { .. } => {}
                }
            }
        }
        TaskEvent::TurnSteered { text } => extract_paths_from_markdown_text(text, out),
        _ => {}
    }
}

/// Checks whether the persisted transcript of `task_id` explicitly references `target_path`
/// via `FileChanged`, `ToolCallStarted`/`ToolCallUpdated`, `TurnStarted`, `TurnSteered`, or
/// reconstructed `MessageDelta` agent replies.
pub(crate) async fn task_transcript_mentions_path(
    store: &Store,
    task_id: &str,
    target_path: &str,
    canonical_local: Option<&Path>,
    is_remote: bool,
) -> Result<bool> {
    let Some(leaf) = path_leaf_name(target_path) else {
        return Ok(false);
    };
    let (structured, messages) = store
        .events()
        .matching_path_reference_events(task_id, &leaf, 64)
        .await
        .map_err(map_store_error)?;
    if structured.is_empty() && messages.is_empty() {
        return Ok(false);
    }

    let target_key = canonical_path_compare_key(target_path, is_remote);
    let canonical_key = canonical_local.map(|p| {
        canonical_path_compare_key(
            &strip_windows_verbatim(p.to_path_buf()).to_string_lossy(),
            false,
        )
    });

    let mut candidates = Vec::new();
    for env in &structured {
        extract_paths_from_event(&env.event, &mut candidates);
    }
    for msg in &messages {
        extract_paths_from_markdown_text(msg, &mut candidates);
    }

    for candidate in candidates {
        let cand_key = canonical_path_compare_key(&candidate, is_remote);
        if cand_key == target_key {
            return Ok(true);
        }
        if let Some(ref canon_key) = canonical_key
            && cand_key == *canon_key
        {
            return Ok(true);
        }
        if !is_remote && let Some(canon_target) = canonical_local {
            let norm = normalize_candidate_path_text(&candidate);
            if looks_absolute(&norm)
                && let Ok(cand_real) = tokio::fs::canonicalize(Path::new(&norm)).await
                && paths_equal(
                    &strip_windows_verbatim(cand_real),
                    &strip_windows_verbatim(canon_target.to_path_buf()),
                )
            {
                return Ok(true);
            }
        }
    }

    Ok(false)
}

/// 3-layer controlled local read-only path resolver shared by `file_read`, `file_read_external`,
/// and `open_task_file`:
///
/// 0. Current `task.cwd` (`Workspace`) or approved agent artifacts (`Artifact`).
/// 1. Any other registered local Braid workspace (`OtherWorkspace`).
/// 2. Non-sensitive external path explicitly referenced in the task's persisted transcript (`TranscriptExternal`).
/// 3. Desktop-only explicit user authorization (`ExplicitExternal`) when `allow_explicit_external` is true.
///
/// Always enforces canonical path resolution, symlink safety, and the hard sensitive/credential
/// directory & filename blocklist across layers 1–3.
pub(crate) async fn resolve_readonly_local_path_layered(
    store: &Store,
    task: &Task,
    raw: &str,
    allow_explicit_external: bool,
) -> Result<ResolvedReadonlyPath> {
    let cwd = Path::new(&task.cwd);
    let home = resolve_home_pair_sync_fallback();
    let canonical_home = match &home {
        Some(h) => Some(strip_windows_verbatim(
            tokio::fs::canonicalize(h)
                .await
                .unwrap_or_else(|_| h.clone()),
        )),
        None => None,
    };

    // Layer 0a & 0b: Current task workspace & approved agent artifacts.
    let workspace_res = resolve_task_path(cwd, raw).await;
    let is_agent_private = |p: &Path| {
        [home.as_deref(), canonical_home.as_deref()]
            .into_iter()
            .flatten()
            .any(|base| {
                [".gemini", ".claude"]
                    .iter()
                    .any(|dir| path_starts_with(p, &base.join(dir)))
            })
    };

    if let Ok(ws_path) = &workspace_res {
        let real = tokio::fs::canonicalize(&ws_path.absolute)
            .await
            .unwrap_or_else(|_| ws_path.absolute.clone());
        let candidate_abs = if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            ws_path.absolute.clone()
        };
        if !is_agent_private(&candidate_abs) && !is_agent_private(&real) {
            return Ok(ResolvedReadonlyPath {
                path: ws_path.absolute.clone(),
                scope: FileReadScope::Workspace,
                workspace_name: None,
            });
        }
        // Inside `.gemini` or `.claude`: strictly allow ONLY approved artifacts.
        if let (Some(h), Some(ch)) = (home.as_deref(), canonical_home.as_deref())
            && !raw.contains('\0')
            && !raw.split(['/', '\\']).any(|s| s == ".." || s == ".")
            && let Some(artifact) = checked_artifact(h, ch, &candidate_abs).await
        {
            return Ok(ResolvedReadonlyPath {
                path: artifact,
                scope: FileReadScope::Artifact,
                workspace_name: None,
            });
        }
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            SENSITIVE_PATH_ERROR_MSG,
        ));
    }

    // Basic hygiene before examining any path outside current `task.cwd`.
    let cleaned_raw = normalize_candidate_path_text(raw);
    if cleaned_raw.trim().is_empty()
        || raw.contains('\0')
        || cleaned_raw.split(['/', '\\']).any(|s| s == "..")
        || !looks_absolute(&cleaned_raw)
    {
        return Err(workspace_res.unwrap_err());
    }

    let candidate = PathBuf::from(&cleaned_raw);
    if candidate
        .components()
        .any(|comp| matches!(comp, Component::ParentDir))
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path traversal is not allowed: '{raw}'"),
        ));
    }

    // Approved agent artifacts outside cwd (`.gemini/antigravity-cli/brain`, `.claude/plans`).
    if is_agent_private(&candidate) {
        if let (Some(h), Some(ch)) = (home.as_deref(), canonical_home.as_deref())
            && !cleaned_raw
                .split(['/', '\\'])
                .any(|s| s == ".." || s == ".")
            && let Some(artifact) = checked_artifact(h, ch, &candidate).await
        {
            return Ok(ResolvedReadonlyPath {
                path: artifact,
                scope: FileReadScope::Artifact,
                workspace_name: None,
            });
        }
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            SENSITIVE_PATH_ERROR_MSG,
        ));
    }

    // Hard sensitive / credential blocklist on logical path before touching filesystem.
    if is_forbidden_local_sensitive_path(&candidate, home.as_deref(), canonical_home.as_deref()) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            SENSITIVE_PATH_ERROR_MSG,
        ));
    }

    // Resolve real path if it exists and re-verify hard blocklist (prevents symlink escapes!).
    let canonical_opt = tokio::fs::canonicalize(&candidate)
        .await
        .ok()
        .map(strip_windows_verbatim);
    if let Some(ref real) = canonical_opt
        && (is_agent_private(real)
            || is_forbidden_local_sensitive_path(real, home.as_deref(), canonical_home.as_deref()))
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            SENSITIVE_PATH_ERROR_MSG,
        ));
    }

    // Layer 0c & Layer 1: Current workspace's additional directories (`Workspace` scope),
    // then any other registered local Braid workspace's primary or additional directories (`OtherWorkspace`).
    if let Ok(workspaces) = store.workspaces().list().await {
        if let Some(current_ws) = workspaces.iter().find(|ws| {
            ws.id == task.workspace_id
                && ws.ssh_host_id.is_none()
                && !crate::workspace::is_scratch_workspace_id(&ws.id)
        }) {
            for extra_dir in &current_ws.additional_paths {
                if let Ok(resolved_ws) = resolve_task_path(Path::new(extra_dir), &cleaned_raw).await
                {
                    let real = tokio::fs::canonicalize(&resolved_ws.absolute)
                        .await
                        .map(strip_windows_verbatim)
                        .unwrap_or_else(|_| resolved_ws.absolute.clone());
                    if is_agent_private(&real)
                        || is_forbidden_local_sensitive_path(
                            &real,
                            home.as_deref(),
                            canonical_home.as_deref(),
                        )
                    {
                        return Err(BraidError::new(
                            BraidError::INVALID_PATH,
                            SENSITIVE_PATH_ERROR_MSG,
                        ));
                    }
                    return Ok(ResolvedReadonlyPath {
                        path: resolved_ws.absolute,
                        scope: FileReadScope::Workspace,
                        workspace_name: None,
                    });
                }
            }
        }

        for ws in workspaces {
            if ws.ssh_host_id.is_some()
                || crate::workspace::is_scratch_workspace_id(&ws.id)
                || ws.id == task.workspace_id
            {
                continue;
            }
            for root_dir in std::iter::once(ws.path.as_str())
                .chain(ws.additional_paths.iter().map(String::as_str))
            {
                if let Ok(resolved_ws) = resolve_task_path(Path::new(root_dir), &cleaned_raw).await
                {
                    let real = tokio::fs::canonicalize(&resolved_ws.absolute)
                        .await
                        .map(strip_windows_verbatim)
                        .unwrap_or_else(|_| resolved_ws.absolute.clone());
                    if is_agent_private(&real)
                        || is_forbidden_local_sensitive_path(
                            &real,
                            home.as_deref(),
                            canonical_home.as_deref(),
                        )
                    {
                        return Err(BraidError::new(
                            BraidError::INVALID_PATH,
                            SENSITIVE_PATH_ERROR_MSG,
                        ));
                    }
                    return Ok(ResolvedReadonlyPath {
                        path: resolved_ws.absolute,
                        scope: FileReadScope::OtherWorkspace,
                        workspace_name: Some(ws.name),
                    });
                }
            }
        }
    }

    // Layer 2: Non-sensitive external path explicitly referenced in this task's persisted transcript.
    if task_transcript_mentions_path(
        store,
        &task.id,
        &cleaned_raw,
        canonical_opt.as_deref(),
        false,
    )
    .await?
    {
        return Ok(ResolvedReadonlyPath {
            path: canonical_opt.unwrap_or(candidate),
            scope: FileReadScope::TranscriptExternal,
            workspace_name: None,
        });
    }

    // Layer 3: Desktop-only explicit one-time user authorization.
    if allow_explicit_external {
        return Ok(ResolvedReadonlyPath {
            path: canonical_opt.unwrap_or(candidate),
            scope: FileReadScope::ExplicitExternal,
            workspace_name: None,
        });
    }

    Err(BraidError::new(
        BraidError::INVALID_PATH,
        format!("Path escapes workspace: '{raw}'"),
    ))
}

/// Local preview/open only. Mutations and diffs must always use resolve_task_path.
#[cfg(test)]
pub(crate) async fn resolve_readonly_task_or_artifact_path(
    cwd: &Path,
    raw: &str,
) -> Result<PathBuf> {
    let workspace = resolve_task_path(cwd, raw).await;
    #[cfg(test)]
    let home = ARTIFACT_TEST_HOME
        .try_with(Clone::clone)
        .ok()
        .or_else(std::env::home_dir);
    #[cfg(not(test))]
    let home = std::env::home_dir();
    let Some(home) = home else {
        return workspace.map(|path| path.absolute);
    };
    let canonical_home = strip_windows_verbatim(
        tokio::fs::canonicalize(&home)
            .await
            .unwrap_or_else(|_| home.clone()),
    );

    // A user may open their whole home as a workspace. Don't let that or a
    // link back into cwd (or a Windows 8.3 short alias such as RUNNER~1 vs runneradmin)
    // exempt agent-private paths from the artifact checks.
    let candidate = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else if let Ok(path) = &workspace {
        path.absolute.clone()
    } else {
        return workspace.map(|path| path.absolute);
    };
    let private = |path: &Path| {
        [home.as_path(), canonical_home.as_path()]
            .into_iter()
            .any(|base| {
                [".gemini", ".claude"]
                    .iter()
                    .any(|dir| path_starts_with(path, &base.join(dir)))
            })
    };
    let denied = match workspace {
        Ok(path) => {
            // Relative in-workspace paths retain their original spelling, even for links.
            let real = tokio::fs::canonicalize(&path.absolute)
                .await
                .unwrap_or_else(|_| path.absolute.clone());
            if !private(&candidate) && !private(&real) {
                return Ok(path.absolute);
            }
            BraidError::new(
                BraidError::INVALID_PATH,
                "Agent file is not an approved artifact",
            )
        }
        Err(err) => err,
    };
    if raw.contains('\0') || raw.split(['/', '\\']).any(|s| s == ".." || s == ".") {
        return Err(denied);
    }
    checked_artifact(&home, &canonical_home, &candidate)
        .await
        .ok_or(denied)
}

async fn checked_artifact(home: &Path, canonical_home: &Path, candidate: &Path) -> Option<PathBuf> {
    let (matched_home, root) = [home, canonical_home]
        .into_iter()
        .flat_map(|base| {
            [".gemini/antigravity-cli/brain", ".claude/plans"]
                .into_iter()
                .map(move |dir| (base, base.join(dir)))
        })
        .find(|(_, dir)| path_starts_with(candidate, dir))?;
    let candidate = strip_windows_verbatim(candidate.to_owned());
    let tail = strip_root_components(&candidate, &root).ok()?;
    if tail.is_empty()
        || tail.iter().any(|part| {
            let name = part.to_ascii_lowercase();
            name.starts_with('.')
                || name.ends_with([' ', '.'])
                || name.contains([':', '\\'])
                || [
                    "auth",
                    "token",
                    "cred",
                    "secret",
                    "key",
                    "password",
                    "passwd",
                    "cookie",
                    "id_rsa",
                    "id_ed25519",
                    ".pem",
                    ".env",
                ]
                .iter()
                .any(|pattern| name.contains(pattern))
        })
        || !matches!(
            candidate
                .extension()?
                .to_str()?
                .to_ascii_lowercase()
                .as_str(),
            "md" | "mdx"
                | "txt"
                | "json"
                | "html"
                | "htm"
                | "csv"
                | "tsv"
                | "sql"
                | "yaml"
                | "yml"
                | "toml"
                | "xml"
                | "pdf"
                | "xlsx"
                | "docx"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "bmp"
                | "svg"
        )
    {
        return None;
    }

    // Reject links even in the configured roots. Check real names again to
    // prevent short-name aliases from bypassing hidden/credential checks.
    // On Windows, configured dot-folder prefixes (`.gemini`, `.claude`) may legitimately
    // carry FILE_ATTRIBUTE_HIDDEN on some setups, so only reject reparse points on the
    // root prefix while enforcing both HIDDEN and REPARSE_POINT inside `tail`.
    let mut expected = tokio::fs::canonicalize(canonical_home).await.ok()?;
    let root_rel = root.strip_prefix(matched_home).ok()?;
    #[cfg(windows)]
    let root_depth = root_rel.components().count();
    for (idx, component) in root_rel
        .iter()
        .chain(tail.iter().map(std::ffi::OsStr::new))
        .enumerate()
    {
        #[cfg(not(windows))]
        let _ = idx;
        expected.push(component);
        let metadata = tokio::fs::symlink_metadata(&expected).await.ok()?;
        if metadata.is_symlink() {
            return None;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // FILE_ATTRIBUTE_REPARSE_POINT (0x400) everywhere; FILE_ATTRIBUTE_HIDDEN (0x2) inside `tail`.
            let forbidden_mask = if idx < root_depth { 0x400 } else { 0x402 };
            if metadata.file_attributes() & forbidden_mask != 0 {
                return None;
            }
        }
    }
    let real = tokio::fs::canonicalize(&candidate).await.ok()?;
    if !paths_equal(&real, &expected) || !tokio::fs::metadata(&real).await.ok()?.is_file() {
        return None;
    }
    Some(strip_windows_verbatim(real))
}

/// Normalizes and validates `raw_path`, ensuring it stays strictly within `cwd`.
///
/// Rejects empty strings, NUL bytes, parent directory (`..`) traversal, absolute paths
/// pointing outside `cwd`, and symlinks whose target escapes `cwd`.
pub(crate) async fn resolve_task_path(cwd: &Path, raw_path: &str) -> Result<ResolvedTaskPath> {
    if raw_path.trim().is_empty() || raw_path.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid path: '{raw_path}'"),
        ));
    }

    // Reject parent traversal across both `/` and `\` on all platforms.
    if raw_path.split(['/', '\\']).any(|segment| segment == "..") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path traversal is not allowed: '{raw_path}'"),
        ));
    }

    let canonical_cwd = tokio::fs::canonicalize(cwd).await.map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Task working directory '{}' is unavailable: {err}",
                cwd.display()
            ),
        )
    })?;
    let clean_cwd = strip_windows_verbatim(canonical_cwd.clone());

    if looks_absolute(raw_path) {
        let candidate = PathBuf::from(raw_path);
        // Reject paths containing parent components before touching the filesystem.
        if candidate
            .components()
            .any(|comp| matches!(comp, Component::ParentDir))
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Path escapes workspace: '{raw_path}'"),
            ));
        }

        let resolved = resolve_with_existing_ancestor(&candidate).await?;
        if !path_starts_with(&resolved, &canonical_cwd) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Path escapes workspace: '{raw_path}'"),
            ));
        }

        let rel_segments = strip_root_components(&resolved, &canonical_cwd)?;
        if rel_segments.is_empty() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Path refers to workspace root instead of a file: '{raw_path}'"),
            ));
        }
        let relative_posix = rel_segments.join("/");
        let absolute = rel_segments
            .iter()
            .fold(clean_cwd, |acc, seg| acc.join(seg));
        return Ok(ResolvedTaskPath {
            absolute,
            relative_posix,
        });
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in raw_path.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        segments.push(segment);
    }

    if segments.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid relative path: '{raw_path}'"),
        ));
    }

    let candidate = segments
        .iter()
        .fold(clean_cwd.clone(), |acc, seg| acc.join(seg));

    let resolved = resolve_with_existing_ancestor(&candidate).await?;
    if !path_starts_with(&resolved, &canonical_cwd) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path escapes workspace via symlink: '{raw_path}'"),
        ));
    }

    Ok(ResolvedTaskPath {
        absolute: candidate,
        relative_posix: segments.join("/"),
    })
}

fn looks_absolute(raw: &str) -> bool {
    if Path::new(raw).is_absolute() || raw.starts_with('/') || raw.starts_with('\\') {
        return true;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Canonicalizes `target` if it exists, or canonicalizes its nearest existing ancestor
/// and re-appends the non-existent tail components.
async fn resolve_with_existing_ancestor(target: &Path) -> Result<PathBuf> {
    if let Ok(canon) = tokio::fs::canonicalize(target).await {
        return Ok(canon);
    }

    let mut existing = target.to_path_buf();
    let mut missing_tail = Vec::new();

    loop {
        match tokio::fs::symlink_metadata(&existing).await {
            Ok(_) => break,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name().map(|s| s.to_os_string()) else {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!("Path has no existing ancestor: '{}'", target.display()),
                    ));
                };
                missing_tail.push(name);
                let Some(parent) = existing.parent() else {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!("Path has no existing parent: '{}'", target.display()),
                    ));
                };
                existing = parent.to_path_buf();
            }
            Err(_) => {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Path cannot be resolved: '{}'", target.display()),
                ));
            }
        }
    }

    let mut canon = tokio::fs::canonicalize(&existing).await.map_err(|_| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path cannot be canonicalized: '{}'", target.display()),
        )
    })?;
    for segment in missing_tail.into_iter().rev() {
        canon.push(segment);
    }
    Ok(canon)
}

fn strip_root_components(candidate: &Path, root: &Path) -> Result<Vec<String>> {
    let candidate = strip_windows_verbatim(candidate.to_path_buf());
    let root = strip_windows_verbatim(root.to_path_buf());

    let root_count = root.components().count();
    let mut out = Vec::new();
    for comp in candidate.components().skip(root_count) {
        match comp {
            Component::Normal(seg) => out.push(seg.to_string_lossy().into_owned()),
            _ => {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Unexpected path component in '{}'", candidate.display()),
                ));
            }
        }
    }
    Ok(out)
}

/// Computes a repo-relative POSIX path from a validated task path when `cwd` may be
/// a subdirectory of `repo_root`.
pub(crate) async fn repo_relative_path(
    repo_root: &Path,
    resolved: &ResolvedTaskPath,
) -> Result<String> {
    let canon_root = tokio::fs::canonicalize(repo_root).await.map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Git root '{}' is unavailable: {err}", repo_root.display()),
        )
    })?;
    let resolved_abs = resolve_with_existing_ancestor(&resolved.absolute).await?;
    if !path_starts_with(&resolved_abs, &canon_root) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path '{}' escapes Git repository", resolved.relative_posix),
        ));
    }
    let segments = strip_root_components(&resolved_abs, &canon_root)?;
    if segments.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Invalid repository file path: '{}'",
                resolved.relative_posix
            ),
        ));
    }
    Ok(segments.join("/"))
}

/// Builds a fallback task title from the first meaningful line of the prompt (at most 40 Unicode characters).
pub(crate) fn extract_fallback_title(content: &[ContentBlock]) -> Option<String> {
    for block in content {
        if let ContentBlock::Text { text } = block {
            for line in text.lines() {
                let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
                if !collapsed.is_empty() {
                    return Some(collapsed.chars().take(40).collect());
                }
            }
        }
    }
    for block in content {
        if let ContentBlock::FileRef { path, .. } = block {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.chars().take(40).collect());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolve_task_path_allows_in_bounds_and_rejects_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("测试 工作区");
        let sub = ws.join("src");
        std::fs::create_dir_all(&sub).unwrap();
        let file = sub.join("main.rs");
        std::fs::write(&file, "fn main() {}").unwrap();

        let outside = dir.path().join("secret.txt");
        std::fs::write(&outside, "secret").unwrap();

        let rel = resolve_task_path(&ws, "src/main.rs").await.unwrap();
        assert_eq!(rel.relative_posix, "src/main.rs");

        let win_rel = resolve_task_path(&ws, r".\src\main.rs").await.unwrap();
        assert_eq!(win_rel.relative_posix, "src/main.rs");

        let abs_inside = resolve_task_path(&ws, file.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(abs_inside.relative_posix, "src/main.rs");

        for bad in [
            r"..\secret.txt",
            "../secret.txt",
            r"src\..\..\secret.txt",
            outside.to_str().unwrap(),
            r"C:\Windows\System32\drivers\etc\hosts",
            "/etc/passwd",
            ".",
            "",
        ] {
            let err = resolve_task_path(&ws, bad).await.unwrap_err();
            assert_eq!(err.code, BraidError::INVALID_PATH, "failed for {bad}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn resolves_a_real_ntfs_short_alias_against_the_long_root() {
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        let alias = PathBuf::from(format!(r"{drive}\PROGRA~1"));
        let candidate = alias.join("Common Files");
        if !candidate.is_dir() {
            // Windows volumes can disable creation of 8.3 aliases.
            return;
        }
        let long_root = tokio::fs::canonicalize(&alias).await.unwrap();
        let resolved = resolve_task_path(&long_root, candidate.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(resolved.relative_posix, "Common Files");
        assert!(paths_equal(
            &resolved.absolute,
            &long_root.join("Common Files")
        ));
    }

    #[tokio::test]
    async fn artifact_guard_holds_when_home_path_uses_an_alias() {
        let dir = tempfile::tempdir().unwrap();
        let real_home = dir.path().join("runneradmin-real");
        let plans = real_home.join(".claude").join("plans");
        std::fs::create_dir_all(&plans).unwrap();
        let ok_plan = plans.join("plan.md");
        std::fs::write(&ok_plan, "# OK").unwrap();
        let canonical_ok_plan =
            strip_windows_verbatim(tokio::fs::canonicalize(&ok_plan).await.unwrap());

        let alias_home = dir.path().join("home-alias");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_home, &alias_home).unwrap();
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    alias_home.to_str().unwrap(),
                    real_home.to_str().unwrap(),
                ])
                .status()
                .unwrap();
            assert!(status.success(), "mklink /J failed");
        }

        #[cfg_attr(not(windows), allow(unused_mut))]
        let mut aliases = vec![alias_home];
        #[cfg(windows)]
        {
            let short_alias = dir.path().join("RUNNER~1");
            if short_alias.is_dir() {
                aliases.push(short_alias);
            }
        }

        for alias in aliases {
            ARTIFACT_TEST_HOME
                .scope(alias.clone(), async {
                    assert!(
                        resolve_readonly_task_or_artifact_path(&alias, ".claude/plans/secret.md")
                            .await
                            .is_err()
                    );
                    let allowed =
                        resolve_readonly_task_or_artifact_path(&alias, ".claude/plans/plan.md")
                            .await
                            .unwrap();
                    assert!(paths_equal(&allowed, &canonical_ok_plan));
                })
                .await;
        }
    }

    #[test]
    fn fallback_title_truncates_on_unicode_char_boundary() {
        let prompt = "一二三四五六七八九十".repeat(6); // 60 CJK chars
        let title = extract_fallback_title(&[ContentBlock::Text { text: prompt }]).unwrap();
        assert_eq!(title.chars().count(), 40);
    }

    #[test]
    fn fallback_title_extracts_first_non_empty_line_and_collapses_spaces() {
        let prompt = "\n   \t \n  修复   登录超时   问题  \n第二行详细背景信息不应拼入标题";
        let title = extract_fallback_title(&[ContentBlock::Text {
            text: prompt.to_owned(),
        }])
        .unwrap();
        assert_eq!(title, "修复 登录超时 问题");
    }

    #[tokio::test]
    async fn attachment_images_are_bounded_and_require_a_raster_signature() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("图片 预览（版本一）.png");
        let zip = dir.path().join("DROPP~1.ZIP");
        let png_bytes = b"\x89PNG\r\n\x1a\n\0\0\0\r";
        std::fs::write(&png, png_bytes).unwrap();
        std::fs::write(&zip, png_bytes).unwrap();
        let result = read_attachment_image(png.to_str().unwrap()).await.unwrap();
        assert_eq!(result.name, "图片 预览（版本一）.png");
        assert_eq!(result.mime_type, "image/png");
        assert_eq!(result.data_base64, crate::diff::encode_base64(png_bytes));
        assert!(read_attachment_image(zip.to_str().unwrap()).await.is_err());
        std::fs::write(&png, b"not a raster image").unwrap();
        assert!(read_attachment_image(png.to_str().unwrap()).await.is_err());
        std::fs::File::options()
            .write(true)
            .open(&png)
            .unwrap()
            .set_len(10 * 1024 * 1024 + 1)
            .unwrap();
        assert!(read_attachment_image(png.to_str().unwrap()).await.is_err());
    }

    #[tokio::test]
    async fn readonly_layered_path_trusts_current_and_other_workspace_additional_paths() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("data")).await.unwrap();

        let primary_a = dir.path().join("proj-a");
        let extra_a = dir.path().join("shared-a");
        let primary_b = dir.path().join("proj-b");
        let extra_b = dir.path().join("shared-b");
        std::fs::create_dir_all(&primary_a).unwrap();
        std::fs::create_dir_all(&extra_a).unwrap();
        std::fs::create_dir_all(&primary_b).unwrap();
        std::fs::create_dir_all(&extra_b).unwrap();

        let file_extra_a = extra_a.join("helper.ts");
        let file_extra_b = extra_b.join("schema.sql");
        let sensitive_in_extra_a = extra_a.join(".env");
        std::fs::write(&file_extra_a, "export const x = 1;").unwrap();
        std::fs::write(&file_extra_b, "SELECT 1;").unwrap();
        std::fs::write(&sensitive_in_extra_a, "SECRET=1").unwrap();

        let ws_a = braid_protocol::Workspace {
            id: "ws-a".into(),
            name: "Project A".into(),
            path: primary_a.to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git: false,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: vec![extra_a.to_string_lossy().into_owned()],
        };
        let ws_b = braid_protocol::Workspace {
            id: "ws-b".into(),
            name: "Project B".into(),
            path: primary_b.to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git: false,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 2,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: vec![extra_b.to_string_lossy().into_owned()],
        };
        store.workspaces().insert(&ws_a).await.unwrap();
        store.workspaces().insert(&ws_b).await.unwrap();

        let task_a = Task {
            id: "task-a".into(),
            workspace_id: ws_a.id.clone(),
            title: "Task A".into(),
            provider: "agy".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: braid_protocol::ApprovalPolicy::Ask,
            status: braid_protocol::TaskStatus::Idle,
            unread: false,
            cwd: ws_a.path.clone(),
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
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
        };
        store.tasks().insert(&task_a).await.unwrap();

        // Current workspace's additional directory resolves as primary Workspace scope.
        let resolved_a = resolve_readonly_local_path_layered(
            &store,
            &task_a,
            &file_extra_a.to_string_lossy(),
            false,
        )
        .await
        .expect("current workspace additional dir file should resolve");
        assert_eq!(resolved_a.scope, FileReadScope::Workspace);
        assert_eq!(resolved_a.workspace_name, None);

        // Other workspace's additional directory resolves as OtherWorkspace with that workspace's name.
        let resolved_b = resolve_readonly_local_path_layered(
            &store,
            &task_a,
            &file_extra_b.to_string_lossy(),
            false,
        )
        .await
        .expect("other workspace additional dir file should resolve");
        assert_eq!(resolved_b.scope, FileReadScope::OtherWorkspace);
        assert_eq!(resolved_b.workspace_name.as_deref(), Some("Project B"));

        // Hard sensitive/credential blocklist still protects secrets even inside attached dirs.
        let err = resolve_readonly_local_path_layered(
            &store,
            &task_a,
            &sensitive_in_extra_a.to_string_lossy(),
            true,
        )
        .await
        .expect_err("sensitive .env in attached dir must stay blocked");
        assert!(err.message.contains("sensitive_path"));
    }
}
