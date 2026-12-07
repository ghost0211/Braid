//! Path normalization and workspace containment checks for Codex events.
//!
//! Handles Windows native paths (`C:\...`), forward-slash paths (`/C:/...`),
//! `file://` URIs, UTF-8 percent-encoding, and lexical `..` traversal filtering
//! so `TaskEvent::FileChanged` only reports files inside the task workspace.

use std::path::Path;

pub(crate) fn normalize_codex_path_for(raw: &str, remote: bool) -> String {
    if !remote {
        return normalize_codex_path(raw);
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
        braid_core::ssh::posix_workspace_relative(&normalize_codex_path_for(path, true), cwd)
    } else {
        workspace_relative_path(path, cwd)
    }
}

/// Normalizes a wire path from Codex (Windows native, `/C:/...`, `file://`,
/// or percent-encoded) into a clean local path string.
pub fn normalize_codex_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let without_scheme = strip_file_scheme(trimmed);
    let decoded = percent_decode_utf8(without_scheme);
    let mut s = decoded.as_str();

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
/// forward-slash workspace-relative path (e.g. `"src/math.js"` or `"说明 文档.txt"`).
///
/// Returns `None` if `raw_path` points outside `workspace_cwd` or escapes via `..`.
pub fn workspace_relative_path(raw_path: &str, workspace_cwd: &Path) -> Option<String> {
    let norm_workspace = normalize_codex_path(&workspace_cwd.to_string_lossy());
    let norm_path = normalize_codex_path(raw_path);
    if norm_workspace.is_empty() || norm_path.is_empty() {
        return None;
    }

    let ws_parsed = ParsedPath::parse(&norm_workspace);
    let target_parsed = if is_absolute_normalized(&norm_path) {
        ParsedPath::parse(&norm_path)
    } else {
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
    if input
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        let rest = &input[7..];
        if let Some(after_localhost) = rest
            .strip_prefix("localhost/")
            .or_else(|| rest.strip_prefix("LOCALHOST/"))
        {
            return &rest[rest.len() - after_localhost.len() - 1..];
        }
        return rest;
    }
    input
}

fn percent_decode_utf8(input: &str) -> String {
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
    fn normalizes_windows_cjk_and_uri_paths() {
        assert_eq!(
            normalize_codex_path(r"C:\Users\demo\src\math.js"),
            r"C:\Users\demo\src\math.js"
        );
        assert_eq!(
            normalize_codex_path("/C:/Users/demo/src/math.js"),
            r"C:\Users\demo\src\math.js"
        );
        assert_eq!(
            normalize_codex_path("file:///c:/proj/%E6%B5%8B%E8%AF%95%20repo/a.txt"),
            r"C:\proj\测试 repo\a.txt"
        );
    }

    #[test]
    fn resolves_workspace_relative_paths_and_rejects_escapes() {
        let ws = Path::new(r"C:\Temp\测试 空间\repo");
        assert_eq!(
            workspace_relative_path(r"c:\temp\测试 空间\repo\src\math.js", ws),
            Some("src/math.js".into())
        );
        assert_eq!(
            workspace_relative_path("src/math.js", ws),
            Some("src/math.js".into())
        );
        assert_eq!(workspace_relative_path("../../outside.txt", ws), None);
        assert_eq!(
            workspace_relative_path(r"C:\Temp\测试 空间\repo-other\a.txt", ws),
            None
        );
    }
}
