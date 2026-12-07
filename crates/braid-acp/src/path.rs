//! Path normalization and workspace containment checks for ACP events.
//!
//! Real-world Windows ACP servers (notably `agy` 1.5.x) emit paths in three
//! inconsistent representations:
//! 1. Native Windows absolute paths: `C:\Users\...\src\calc.js`
//! 2. Leading-slash forward-slash paths: `/C:/Users/.../src/calc.js`
//! 3. Leading-slash percent-encoded paths (e.g. `session/list` cwd, `file://` URIs):
//!    `/C:/Users/.../braid%20%E6%B5%8B%E8%AF%95` or `/d%3A/...`
//!
//! This module normalizes all of them consistently and performs lexical workspace
//! boundary checks so writes to external directories (such as agent artifact dirs)
//! are filtered out of workspace file-change events.

use std::path::Path;

pub(crate) fn normalize_acp_path_for(raw: &str, remote: bool) -> String {
    if !remote {
        return normalize_acp_path(raw);
    }
    let path = if raw
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        percent_decode_utf8(strip_file_scheme(raw))
    } else {
        raw.to_owned()
    };
    braid_core::ssh::normalize_posix_path(&path)
}

pub(crate) fn workspace_relative_path_for(path: &str, cwd: &Path, remote: bool) -> Option<String> {
    if remote {
        braid_core::ssh::posix_workspace_relative(&normalize_acp_path_for(path, true), cwd)
    } else {
        workspace_relative_path(path, cwd)
    }
}

/// Normalizes an ACP wire path (which may carry `file://`, a leading `/C:/...`
/// slash, forward slashes, or UTF-8 URL percent-encoding) into a clean local path.
pub fn normalize_acp_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let without_scheme = strip_file_scheme(trimmed);
    let decoded = percent_decode_utf8(without_scheme);
    let mut s = decoded.as_str();

    // Strip leading slash before a Windows drive letter: `/C:/...`, `/C:\...`, `/C:`.
    if is_leading_slash_windows_drive(s) {
        s = &s[1..];
    }

    if is_windows_drive_path(s) {
        normalize_windows_drive_path(s)
    } else if s.starts_with(r"\\") || s.starts_with("//") {
        normalize_unc_path(s)
    } else {
        normalize_generic_path(s)
    }
}

/// Checks whether `raw_path` lies inside `workspace_cwd` and returns a
/// forward-slash workspace-relative path (e.g. `"src/calc.js"` or `"说明 文档.txt"`).
///
/// Returns `None` if `raw_path` points outside `workspace_cwd` (such as an
/// agent's internal artifact directory or a `..` traversal escaping the root).
pub fn workspace_relative_path(raw_path: &str, workspace_cwd: &Path) -> Option<String> {
    let norm_workspace = normalize_acp_path(&workspace_cwd.to_string_lossy());
    let norm_path = normalize_acp_path(raw_path);
    if norm_workspace.is_empty() || norm_path.is_empty() {
        return None;
    }

    let ws_parsed = ParsedPath::parse(&norm_workspace);
    let target_parsed = if is_absolute_normalized(&norm_path) {
        ParsedPath::parse(&norm_path)
    } else {
        // Resolve relative path lexically inside workspace_cwd.
        let mut combined = ws_parsed.clone();
        for seg in norm_path.split(['/', '\\']) {
            combined.push_segment(seg);
        }
        combined
    };

    if !ws_parsed.same_root(&target_parsed) {
        return None;
    }
    if target_parsed.segments.len() < ws_parsed.segments.len() {
        return None;
    }

    let case_insensitive = ws_parsed.is_windows();
    for (ws_seg, target_seg) in ws_parsed.segments.iter().zip(target_parsed.segments.iter()) {
        let eq = if case_insensitive {
            ws_seg.eq_ignore_ascii_case(target_seg)
        } else {
            ws_seg == target_seg
        };
        if !eq {
            return None;
        }
    }

    let rel_segments = &target_parsed.segments[ws_parsed.segments.len()..];
    if rel_segments.is_empty() {
        return Some(".".to_string());
    }
    Some(rel_segments.join("/"))
}

fn strip_file_scheme(input: &str) -> &str {
    // Handle case-insensitive `file://` prefix.
    if input
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        let rest = &input[7..];
        if let Some(after_localhost) = rest
            .strip_prefix("localhost/")
            .or_else(|| rest.strip_prefix("LOCALHOST/"))
        {
            // Keep leading slash so `/C:/...` is detected cleanly.
            return &rest[rest.len() - after_localhost.len() - 1..];
        }
        return rest;
    }
    input
}

/// Decodes valid `%HH` percent-encoded UTF-8 sequences while leaving literal `%`
/// characters (not followed by two hex digits) intact.
pub fn percent_decode_utf8(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    match String::from_utf8(out) {
        Ok(decoded) => decoded,
        Err(_) => input.to_string(),
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_leading_slash_windows_drive(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && (bytes[0] == b'/' || bytes[0] == b'\\')
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes.len() == 3 || bytes[3] == b'/' || bytes[3] == b'\\')
}

fn is_windows_drive_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/' || bytes[2] == b'\\')
}

fn is_absolute_normalized(s: &str) -> bool {
    is_windows_drive_path(s) || s.starts_with('/') || s.starts_with(r"\\")
}

fn normalize_windows_drive_path(s: &str) -> String {
    let drive = s.as_bytes()[0].to_ascii_uppercase() as char;
    let rest = &s[2..];
    let mut segments = Vec::new();
    for seg in rest.split(['/', '\\']) {
        push_lexical_segment(&mut segments, seg, true);
    }
    if segments.is_empty() {
        format!("{drive}:\\")
    } else {
        format!("{drive}:\\{}", segments.join("\\"))
    }
}

fn normalize_unc_path(s: &str) -> String {
    let rest = s.trim_start_matches(['/', '\\']);
    let mut segments = Vec::new();
    for seg in rest.split(['/', '\\']) {
        push_lexical_segment(&mut segments, seg, true);
    }
    if segments.is_empty() {
        r"\\".to_string()
    } else {
        format!(r"\\{}", segments.join("\\"))
    }
}

fn normalize_generic_path(s: &str) -> String {
    let is_abs = s.starts_with('/');
    let mut segments = Vec::new();
    for seg in s.split(['/', '\\']) {
        push_lexical_segment(&mut segments, seg, is_abs);
    }
    if is_abs {
        if segments.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", segments.join("/"))
        }
    } else if segments.is_empty() {
        ".".to_string()
    } else {
        segments.join("/")
    }
}

fn push_lexical_segment(segments: &mut Vec<String>, seg: &str, is_absolute: bool) {
    if seg.is_empty() || seg == "." {
        return;
    }
    if seg == ".." {
        if let Some(last) = segments.last()
            && last != ".."
        {
            segments.pop();
        } else if !is_absolute {
            segments.push("..".to_string());
        }
        return;
    }
    segments.push(seg.to_string());
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PathRoot {
    WindowsDrive(char),
    WindowsUnc(String, String),
    Posix,
    Relative,
}

#[derive(Debug, Clone)]
struct ParsedPath {
    root: PathRoot,
    segments: Vec<String>,
}

impl ParsedPath {
    fn parse(normalized: &str) -> Self {
        if is_windows_drive_path(normalized) {
            let drive = normalized.as_bytes()[0].to_ascii_uppercase() as char;
            let mut segments = Vec::new();
            for seg in normalized[2..].split(['/', '\\']) {
                push_lexical_segment(&mut segments, seg, true);
            }
            Self {
                root: PathRoot::WindowsDrive(drive),
                segments,
            }
        } else if let Some(rest) = normalized.strip_prefix(r"\\") {
            let mut parts = rest.split(['/', '\\']).filter(|s| !s.is_empty());
            let host = parts.next().unwrap_or_default().to_ascii_lowercase();
            let share = parts.next().unwrap_or_default().to_ascii_lowercase();
            let mut segments = Vec::new();
            for seg in parts {
                push_lexical_segment(&mut segments, seg, true);
            }
            Self {
                root: PathRoot::WindowsUnc(host, share),
                segments,
            }
        } else if let Some(rest) = normalized.strip_prefix('/') {
            let mut segments = Vec::new();
            for seg in rest.split(['/', '\\']) {
                push_lexical_segment(&mut segments, seg, true);
            }
            Self {
                root: PathRoot::Posix,
                segments,
            }
        } else {
            let mut segments = Vec::new();
            for seg in normalized.split(['/', '\\']) {
                push_lexical_segment(&mut segments, seg, false);
            }
            Self {
                root: PathRoot::Relative,
                segments,
            }
        }
    }

    fn is_windows(&self) -> bool {
        matches!(
            self.root,
            PathRoot::WindowsDrive(_) | PathRoot::WindowsUnc(_, _)
        )
    }

    fn same_root(&self, other: &Self) -> bool {
        self.root == other.root
    }

    fn push_segment(&mut self, seg: &str) {
        let is_abs = !matches!(self.root, PathRoot::Relative);
        push_lexical_segment(&mut self.segments, seg, is_abs);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_all_windows_acp_path_variants() {
        assert_eq!(
            normalize_acp_path(r"C:\Users\chentao\src\calc.js"),
            r"C:\Users\chentao\src\calc.js"
        );
        assert_eq!(
            normalize_acp_path("/C:/Users/chentao/src/calc.js"),
            r"C:\Users\chentao\src\calc.js"
        );
        assert_eq!(
            normalize_acp_path(
                "file:///C:/Users/chentao/braid%20%E6%B5%8B%E8%AF%95/%E8%AF%B4%E6%98%8E%20%E6%96%87%E6%A1%A3.txt"
            ),
            r"C:\Users\chentao\braid 测试\说明 文档.txt"
        );
        assert_eq!(
            normalize_acp_path("/d%3A/proj/Braid/README.md"),
            r"D:\proj\Braid\README.md"
        );
        // Literal % without two hex digits stays untouched.
        assert_eq!(
            normalize_acp_path("/C:/proj/100% done.txt"),
            r"C:\proj\100% done.txt"
        );
        // POSIX path preserves leading slash.
        assert_eq!(
            normalize_acp_path("/home/user/project/src/main.rs"),
            "/home/user/project/src/main.rs"
        );
    }

    #[test]
    fn filters_paths_outside_workspace_including_artifacts_and_parent_traversal() {
        let ws = Path::new(
            r"C:\Users\chentao\AppData\Local\Temp\braid-spike-win\braid 测试 空间\项目 一 alpha",
        );

        // In-workspace path with leading slash + forward slashes + CJK + spaces
        assert_eq!(
            workspace_relative_path(
                "/C:/Users/chentao/AppData/Local/Temp/braid-spike-win/braid 测试 空间/项目 一 alpha/说明 文档.txt",
                ws
            ),
            Some("说明 文档.txt".to_string())
        );

        // In-workspace path with percent-encoding and lowercase drive letter
        assert_eq!(
            workspace_relative_path(
                "/c:/Users/chentao/AppData/Local/Temp/braid-spike-win/braid%20%E6%B5%8B%E8%AF%95%20%E7%A9%BA%E9%97%B4/%E9%A1%B9%E7%9B%AE%20%E4%B8%80%20alpha/src/calc.js",
                ws
            ),
            Some("src/calc.js".to_string())
        );

        // Agent artifact outside workspace must be filtered out
        assert_eq!(
            workspace_relative_path(
                "/C:/Users/chentao/.gemini/antigravity-cli/brain/aa1fce40/implementation_plan.md",
                ws
            ),
            None
        );

        // Parent directory traversal escaping workspace must be filtered out
        assert_eq!(workspace_relative_path("../../outside.txt", ws), None);

        // Prefix collision (sibling directory sharing prefix) must NOT match
        assert_eq!(
            workspace_relative_path(
                r"C:\Users\chentao\AppData\Local\Temp\braid-spike-win\braid 测试 空间\项目 一 alpha-2\foo.txt",
                ws
            ),
            None
        );
    }
}
