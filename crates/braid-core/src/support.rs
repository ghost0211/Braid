//! Internal helpers shared across `braid-core` modules.

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use braid_git::GitError;
use braid_protocol::ContentBlock;
use braid_store::StoreError;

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

/// Local preview/open only. Mutations and diffs must always use resolve_task_path.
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
}
