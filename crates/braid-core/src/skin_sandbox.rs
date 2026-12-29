//! Validation helpers for Layer 3 zero-privilege sandboxed procedural skin scenes
//! (`background.sceneSandbox`, contract v1.65).
//!
//! Security model:
//! - Hard runtime isolation is enforced by `<iframe sandbox="allow-scripts">` (opaque origin,
//!   no `allow-same-origin`, no popups/forms/modals/top-navigation, `pointer-events: none`) plus
//!   an un-bypassable `Content-Security-Policy` `<meta>` injected by Braid at the top of `srcdoc`
//!   (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
//!   img-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; ...`).
//! - This module provides defense-in-depth static validation on install, load, save, and export:
//!   - Restricts the entry path strictly to `scene/<name>.html` (single file, no subdirs, no `..`).
//!   - Caps file size to [`MAX_SCENE_HTML_BYTES`] (256 KiB) and rejects NUL bytes.
//!   - Rejects forbidden tags (`<base>`, `<iframe>`, `<frame>`, `<object>`, `<embed>`, `<applet>`,
//!     `<portal>`, `<form>`, `<meta http-equiv="refresh|set-cookie|content-security-policy">`).
//!   - Rejects external/host URL schemes inside HTML loader attributes (`src`, `href`, `xlink:href`,
//!     `poster`, `action`, `formaction`, `data`) or CSS `@import` / `url(...)`.
//!   - Rejects explicit Tauri IPC / parent-DOM access probes as an immediate authoring tripwire.

use crate::error::{BraidError, Result};

/// Maximum size of a self-contained sandboxed scene HTML file (256 KiB).
pub const MAX_SCENE_HTML_BYTES: usize = 256 * 1024;

/// Default relative path for a skin's sandboxed procedural scene.
pub const DEFAULT_SCENE_HTML_PATH: &str = "scene/index.html";

const WINDOWS_RESERVED_FILENAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

fn is_windows_reserved_stem(filename: &str) -> bool {
    let stem = filename
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    WINDOWS_RESERVED_FILENAMES.contains(&stem.as_str())
}

/// Validates that `raw` is a safe single-level HTML path strictly under `scene/` (e.g. `"scene/index.html"`).
pub fn validate_scene_html_rel_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid sceneSandbox entry path '{raw}'."),
        ));
    }
    if trimmed.starts_with('/') || trimmed.contains(':') || trimmed.contains("..") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("sceneSandbox entry path must be relative: '{raw}'."),
        ));
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() != 2 || parts[0] != "scene" {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "sceneSandbox entry path must be a direct .html file under scene/ (e.g. '{DEFAULT_SCENE_HTML_PATH}'), received '{raw}'."
            ),
        ));
    }
    let file = parts[1];
    if file.is_empty()
        || file.len() > 64
        || !file
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid sceneSandbox filename '{file}'."),
        ));
    }
    if !file.to_ascii_lowercase().ends_with(".html") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("sceneSandbox entry '{raw}' must end with .html."),
        ));
    }
    if !file
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("sceneSandbox filename '{file}' contains unsupported characters."),
        ));
    }
    if is_windows_reserved_stem(file) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("sceneSandbox filename '{file}' uses a reserved Windows device name."),
        ));
    }
    Ok(format!("scene/{file}"))
}

const FORBIDDEN_TAGS: &[&str] = &[
    "base", "iframe", "frame", "frameset", "object", "embed", "applet", "portal", "form",
];

const FORBIDDEN_RESOURCE_ATTRS: &[&str] = &[
    "src",
    "href",
    "xlink:href",
    "poster",
    "action",
    "formaction",
    "data",
    "srcset",
];

const FORBIDDEN_SCHEMES: &[&str] = &[
    "http://", "https://", "//", "ws://", "wss://", "ftp://", "file://", "tauri://", "ipc://",
    "asset://",
];

/// Validates a sandboxed procedural scene HTML payload for static safety invariants.
pub fn validate_scene_html(html: &str) -> Result<()> {
    if html.len() > MAX_SCENE_HTML_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "scene HTML exceeds maximum size limit ({} > {MAX_SCENE_HTML_BYTES} bytes).",
                html.len()
            ),
        ));
    }
    if html.trim().is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "scene HTML must not be empty.",
        ));
    }
    if html.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "scene HTML must not contain NUL bytes.",
        ));
    }

    // Tokenize HTML structurally so `<script>` JS comparisons like `if (i < frame )` or `// comment`
    // are never falsely rejected, while obfuscated markup like `<img/src="https://...">` or
    // `<meta name=">" http-equiv="&#114;efresh">` IS reliably caught.
    scan_scene_html_markup(html)?;

    let lower = html.to_ascii_lowercase();
    for probe in [
        "__tauri__",
        "__tauri_internals__",
        "parent.document",
        "top.document",
        "parent.location",
        "top.location",
    ] {
        if lower.contains(probe) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("scene HTML must not reference host bridge/DOM symbol '{probe}'."),
            ));
        }
    }

    Ok(())
}

fn scan_scene_html_markup(html: &str) -> Result<()> {
    let bytes = html.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let Some(rel_lt) = html[i..].find('<') else {
            break;
        };
        i += rel_lt;

        // Skip HTML comments `<!-- ... -->`.
        if html[i..].starts_with("<!--") {
            if let Some(end) = html[i + 4..].find("-->") {
                i = i + 4 + end + 3;
                continue;
            }
            break;
        }
        // Skip doctype / declarations (`<!...>`).
        if i + 1 < bytes.len() && (bytes[i + 1] == b'!' || bytes[i + 1] == b'?') {
            if let Some(end) = html[i + 2..].find('>') {
                i = i + 2 + end + 1;
                continue;
            }
            break;
        }
        // Skip closing tags (`</...>`).
        if i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            if let Some(end) = html[i + 2..].find('>') {
                i = i + 2 + end + 1;
                continue;
            }
            break;
        }

        // Parse opening tag name (must start with ASCII letter right after `<`).
        let mut j = i + 1;
        if j >= bytes.len() || !bytes[j].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let name_start = j;
        while j < bytes.len()
            && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'-' || bytes[j] == b':')
        {
            j += 1;
        }
        let tag_name = html[name_start..j].to_ascii_lowercase();

        // Find end of opening tag respecting quoted attribute values so `name=">"` never closes early.
        let (attrs, tag_end) = parse_tag_attributes(html, j);

        if FORBIDDEN_TAGS.contains(&tag_name.as_str()) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("scene HTML must not contain forbidden <{tag_name}> element."),
            ));
        }

        if tag_name == "meta" {
            for (attr_name, _) in &attrs {
                if attr_name == "http-equiv" {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "scene HTML must not declare <meta http-equiv=\"...\">.",
                    ));
                }
            }
        }

        for (attr_name, attr_val) in &attrs {
            let decoded_val = decode_basic_html_entities(attr_val);
            if FORBIDDEN_RESOURCE_ATTRS.contains(&attr_name.as_str()) {
                if attr_name == "srcset" {
                    for candidate in decoded_val.split(',') {
                        let url_tok = candidate.split_whitespace().next().unwrap_or("");
                        if let Some(scheme) = match_forbidden_scheme(url_tok) {
                            return Err(BraidError::new(
                                BraidError::INVALID_PATH,
                                format!(
                                    "scene HTML must not reference external or host protocol '{scheme}' in srcset."
                                ),
                            ));
                        }
                    }
                } else if let Some(scheme) = match_forbidden_scheme(&decoded_val) {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!(
                            "scene HTML must not reference external or host protocol '{scheme}' in resource attributes."
                        ),
                    ));
                }
            }
            if attr_name == "style" {
                validate_scene_inline_css(&decoded_val)?;
            }
        }

        i = tag_end;

        // Rawtext elements: skip JS body for `<script>`, validate CSS body for `<style>`.
        if tag_name == "script" || tag_name == "style" {
            let close_needle = format!("</{tag_name}");
            let rest_lower = html[i..].to_ascii_lowercase();
            let raw_end = find_rawtext_close(&rest_lower, &close_needle)
                .map(|rel| i + rel)
                .unwrap_or(bytes.len());
            if tag_name == "style" {
                validate_scene_inline_css(&html[i..raw_end])?;
            }
            i = raw_end;
        }
    }
    Ok(())
}

fn find_rawtext_close(lower_rest: &str, close_needle: &str) -> Option<usize> {
    let bytes = lower_rest.as_bytes();
    let mut offset = 0;
    while let Some(pos) = lower_rest[offset..].find(close_needle) {
        let abs = offset + pos;
        let after = abs + close_needle.len();
        if after == bytes.len()
            || bytes[after].is_ascii_whitespace()
            || bytes[after] == b'>'
            || bytes[after] == b'/'
        {
            return Some(abs);
        }
        offset = after;
    }
    None
}

fn parse_tag_attributes(html: &str, mut j: usize) -> (Vec<(String, String)>, usize) {
    let bytes = html.as_bytes();
    let mut attrs = Vec::new();
    while j < bytes.len() {
        // HTML5 treats whitespace AND `/` as attribute separators (`<img/src="https://...">`).
        while j < bytes.len() && (bytes[j].is_ascii_whitespace() || bytes[j] == b'/') {
            j += 1;
        }
        if j >= bytes.len() {
            break;
        }
        if bytes[j] == b'>' {
            j += 1;
            break;
        }
        let name_start = j;
        while j < bytes.len()
            && !bytes[j].is_ascii_whitespace()
            && !matches!(bytes[j], b'=' | b'>' | b'/')
        {
            j += 1;
        }
        let attr_name = html[name_start..j].to_ascii_lowercase();
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        let attr_val = if j < bytes.len() && bytes[j] == b'=' {
            j += 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let q = bytes[j];
                j += 1;
                let val_start = j;
                while j < bytes.len() && bytes[j] != q {
                    j += 1;
                }
                let val = html[val_start..j].to_owned();
                if j < bytes.len() && bytes[j] == q {
                    j += 1;
                }
                val
            } else {
                let val_start = j;
                while j < bytes.len() && !bytes[j].is_ascii_whitespace() && bytes[j] != b'>' {
                    j += 1;
                }
                html[val_start..j].to_owned()
            }
        } else {
            String::new()
        };
        if !attr_name.is_empty() {
            attrs.push((attr_name, attr_val));
        }
    }
    (attrs, j)
}

fn decode_basic_html_entities(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '&' {
            out.push(ch);
            continue;
        }
        let mut entity = String::new();
        while let Some(&next) = chars.peek() {
            if next == ';' {
                chars.next();
                break;
            }
            if entity.len() >= 12 || next == '&' || next.is_whitespace() {
                break;
            }
            entity.push(next);
            chars.next();
        }
        let decoded = if let Some(hex) = entity
            .strip_prefix("#x")
            .or_else(|| entity.strip_prefix("#X"))
        {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
        } else if let Some(dec) = entity.strip_prefix('#') {
            dec.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            match entity.to_ascii_lowercase().as_str() {
                "colon" => Some(':'),
                "sol" => Some('/'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "tab" => Some('\t'),
                "newline" => Some('\n'),
                _ => None,
            }
        };
        if let Some(c) = decoded {
            out.push(c);
        } else {
            out.push('&');
            out.push_str(&entity);
        }
    }
    out
}

fn match_forbidden_scheme(raw: &str) -> Option<&'static str> {
    let trimmed = raw
        .trim_matches(|c: char| c.is_ascii_whitespace() || c.is_control())
        .to_ascii_lowercase();
    FORBIDDEN_SCHEMES
        .iter()
        .copied()
        .find(|&scheme| trimmed.starts_with(scheme))
}

fn validate_scene_inline_css(css: &str) -> Result<()> {
    let stripped = crate::skins::strip_css_comments_pub(css);
    let lower = stripped.to_ascii_lowercase();
    if contains_css_at_import(&lower) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "scene HTML must not contain CSS @import rules.",
        ));
    }
    if lower.contains("image-set(")
        || lower.contains("-webkit-image-set(")
        || lower.contains("cross-fade(")
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "scene HTML CSS must not use image-set() or cross-fade().",
        ));
    }
    let mut offset = 0;
    while let Some(pos) = lower[offset..].find("url(") {
        let start = offset + pos;
        let before_ok = start == 0 || !lower.as_bytes()[start - 1].is_ascii_alphanumeric();
        offset = start + 4;
        if !before_ok {
            continue;
        }
        let val = lower[offset..]
            .trim_start()
            .trim_start_matches(['"', '\''])
            .trim_start();
        if let Some(scheme) = match_forbidden_scheme(val) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "scene HTML must not reference external or host protocol '{scheme}' in CSS url()."
                ),
            ));
        }
    }
    Ok(())
}

fn contains_css_at_import(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let needle = b"@import";
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let after = i + needle.len();
            if after < bytes.len()
                && (bytes[after].is_ascii_whitespace()
                    || bytes[after] == b'"'
                    || bytes[after] == b'\''
                    || bytes[after] == b'u')
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_scene_html_paths_strictly() {
        assert_eq!(
            validate_scene_html_rel_path("scene/index.html").unwrap(),
            "scene/index.html"
        );
        assert_eq!(
            validate_scene_html_rel_path("scene/aquarium-v2.html").unwrap(),
            "scene/aquarium-v2.html"
        );
        for bad in [
            "index.html",
            "assets/scene/index.html",
            "scene/sub/index.html",
            "scene/../index.html",
            "scene/.hidden.html",
            "scene/main.js",
            "/scene/index.html",
            "scene\\index.html",
        ] {
            assert!(
                validate_scene_html_rel_path(bad).is_err(),
                "expected rejection for path '{bad}'"
            );
        }
    }

    #[test]
    fn accepts_procedural_canvas_and_blocks_escape_or_exfiltration() {
        let valid = r#"<!doctype html>
<html>
<head>
<style>html,body,canvas{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;}</style>
</head>
<body>
<canvas id="c"></canvas>
<script>
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
let state = { paused: false, speed: 1, runningCount: 0 };
window.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'braid:scene:state') state = e.data;
});
function tick() {
  if (!state.paused) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
</script>
</body>
</html>"#;
        validate_scene_html(valid).expect("valid procedural canvas HTML passes");

        // Inline SVG with standard XML namespace is allowed.
        let valid_svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>"#;
        validate_scene_html(valid_svg).expect("inline SVG namespace allowed");

        for bad in [
            r#"<base href="https://evil.invalid/">"#,
            r#"<meta http-equiv="refresh" content="0;url=https://evil.invalid">"#,
            r#"<meta http-equiv="Content-Security-Policy" content="default-src *">"#,
            r#"<iframe srcdoc="<script>1</script>"></iframe>"#,
            r#"<script src="https://evil.invalid/a.js"></script>"#,
            r#"<img src="https://evil.invalid/pixel.png">"#,
            r#"<style>@import url("https://evil.invalid/a.css");</style>"#,
            r#"<style>body{background:url("https://evil.invalid/x.png")}</style>"#,
            r#"<script>window.__TAURI__.invoke('x')</script>"#,
            r#"<script>console.log(parent.document.body)</script>"#,
            r#"<form action="/x"></form>"#,
        ] {
            assert!(
                validate_scene_html(bad).is_err(),
                "expected rejection for unsafe scene HTML: {bad}"
            );
        }
    }

    #[test]
    fn handles_js_angle_brackets_and_blocks_obfuscated_meta_and_windows_reserved_names() {
        // I17: legitimate JS comparisons `< frame` and `//` comments MUST NOT trigger false positives.
        let valid_js_scene = r#"<!doctype html><html><body><canvas id="c"></canvas><script>
// Drawing loop https://example.com/docs
let frame = 60;
for (let i = 0; i < frame; i++) {
  if (i < base) continue;
}
</script></body></html>"#;
        validate_scene_html(valid_js_scene)
            .expect("legitimate JS comparisons and comments must pass");

        // B11 + I17: slash-separated attrs and entity/quote-obfuscated <meta http-equiv> MUST fail.
        for bad in [
            r#"<img/src="https://evil.invalid/a.png">"#,
            r#"<meta name=">" http-equiv="&#114;efresh" content="0;url=https://evil.invalid">"#,
            r#"<meta http-equiv="set-cookie" content="a=1">"#,
            r#"<div style="background: url('https://evil.invalid/a.png')"></div>"#,
        ] {
            assert!(
                validate_scene_html(bad).is_err(),
                "expected rejection for obfuscated HTML: {bad}"
            );
        }

        // I17: Windows reserved device names & invalid leading chars rejected symmetrically.
        for bad_path in [
            "scene/CON.html",
            "scene/nul.html",
            "scene/COM1.html",
            "scene/LPT9.html",
            "scene/_hidden.html",
            "scene/a..b.html",
        ] {
            assert!(
                validate_scene_html_rel_path(bad_path).is_err(),
                "expected path rejection for '{bad_path}'"
            );
        }
    }
}
