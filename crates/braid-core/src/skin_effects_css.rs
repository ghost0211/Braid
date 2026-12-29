//! Strict allowlist validator for safe auto-applied skin `effects.css` stylesheets
//! and inline SVG `<style>` animation blocks (contract v1.63).
//!
//! Security model:
//! - Enforces every `validate_custom_css` red-line first (zero external URLs/protocols,
//!   only verified package-local `asset://` URLs, no `@import`, no expressions).
//! - Caps `effects.css` at 64 KiB.
//! - Permits ONLY `@keyframes`, safe `@media` queries (`prefers-reduced-motion`,
//!   `prefers-color-scheme`, viewport width), and style rules targeting Braid's public
//!   semantic skin hook classes (e.g. `.ui-status`, `.task-row-status-dot`, `.task-row`,
//!   `.sidebar-project-row`, `.prompt-editor`, `.app-rail-item`, `.skin-bg-layer`).
//! - Permits ONLY safe decorative, paint, and motion properties (never `position: fixed`,
//!   `display: none`, non-empty `content`, `pointer-events: auto`, or overlay `z-index`).

use std::collections::HashSet;

use crate::error::{BraidError, Result};
use crate::skins::{strip_css_comments_pub, validate_custom_css};

/// Maximum size for an auto-applied `effects.css` stylesheet (64 KiB).
pub const MAX_EFFECTS_CSS_BYTES: usize = 64 * 1024;

/// Maximum nesting depth for `@media` blocks inside `effects.css`.
const MAX_BLOCK_DEPTH: usize = 4;

/// Public semantic skin hook classes that `effects.css` selectors may target.
///
/// Every selector in `effects.css` must reference at least one of these hooks as a
/// complete class token, ensuring skin animations cannot restyle dialogs, menus,
/// approval cards, or global document layout.
pub const ALLOWED_EFFECTS_CSS_HOOKS: &[&str] = &[
    // Session & task status indicators
    ".ui-status",
    ".task-row-status-dot",
    ".task-row",
    ".task-row-title",
    ".task-row-agent",
    ".ui-provider-dot",
    ".skin-icon",
    ".skin-icon-svg",
    // Sidebar projects & folders
    ".sidebar-project-row",
    ".sidebar-project-toggle",
    ".sidebar-scratch-header",
    ".sidebar-scratch-toggle",
    ".project-folder-icon",
    ".sidebar-running-badge",
    // Left dock / icon rail
    ".app-rail",
    ".app-rail-item",
    ".app-rail-badge",
    ".app-rail-logo",
    // Prompt composer
    ".prompt-editor",
    ".prompt-editor-fx",
    ".prompt-send-btn",
    ".task-composer",
    // Backdrop & motion layers
    ".skin-bg-layer",
    ".skin-motion-layer",
    ".skin-scene-layer",
    ".skin-scene-effect",
    // Conversation accents & empty states
    ".msg-streaming",
    ".turn-running",
    ".conv-empty-emblem",
    ".new-task-emblem",
];

const FORBIDDEN_SELECTOR_SUBSTRINGS: &[&str] = &[
    ".ui-dialog",
    ".ui-menu",
    ".ui-popover",
    ".ui-overlay",
    ".ui-toast",
    ".settings-page",
    ".approval-",
];

const FORBIDDEN_SELECTOR_ELEMENTS: &[&str] = &[
    "html", "body", "head", "script", "style", "iframe", "dialog", "input", "textarea", "select",
];

const ALLOWED_EFFECTS_PROPERTIES: &[&str] = &[
    // Motion & transforms
    "animation",
    "animation-name",
    "animation-duration",
    "animation-timing-function",
    "animation-delay",
    "animation-iteration-count",
    "animation-direction",
    "animation-fill-mode",
    "animation-play-state",
    "transition",
    "transition-property",
    "transition-duration",
    "transition-timing-function",
    "transition-delay",
    "transform",
    "transform-origin",
    "transform-style",
    "perspective",
    "will-change",
    // Paint & visual effects
    "opacity",
    "color",
    "background",
    "background-color",
    "background-image",
    "background-position",
    "background-size",
    "background-repeat",
    "background-clip",
    "-webkit-background-clip",
    "background-origin",
    "background-blend-mode",
    "border",
    "border-width",
    "border-style",
    "border-color",
    "border-radius",
    "border-top",
    "border-right",
    "border-bottom",
    "border-left",
    "border-top-color",
    "border-right-color",
    "border-bottom-color",
    "border-left-color",
    "border-top-width",
    "border-right-width",
    "border-bottom-width",
    "border-left-width",
    "border-top-style",
    "border-right-style",
    "border-bottom-style",
    "border-left-style",
    "outline",
    "outline-color",
    "outline-offset",
    "outline-style",
    "outline-width",
    "box-shadow",
    "text-shadow",
    "filter",
    "backdrop-filter",
    "-webkit-backdrop-filter",
    "mix-blend-mode",
    "clip-path",
    "mask",
    "mask-image",
    "mask-size",
    "mask-position",
    "mask-repeat",
    "mask-composite",
    "-webkit-mask",
    "-webkit-mask-image",
    "-webkit-mask-size",
    "-webkit-mask-position",
    "-webkit-mask-repeat",
    "-webkit-mask-composite",
    // SVG presentation
    "fill",
    "fill-opacity",
    "stroke",
    "stroke-opacity",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    // Bounded decorative pseudo-element / indicator geometry
    "position",
    "top",
    "right",
    "bottom",
    "left",
    "inset",
    "width",
    "height",
    "min-width",
    "min-height",
    "max-width",
    "max-height",
    "margin",
    "margin-top",
    "margin-right",
    "margin-bottom",
    "margin-left",
    "display",
    "content",
    "overflow",
    "pointer-events",
    "isolation",
    "z-index",
];

const ALLOWED_SVG_STYLE_PROPERTIES: &[&str] = &[
    "animation",
    "animation-name",
    "animation-duration",
    "animation-timing-function",
    "animation-delay",
    "animation-iteration-count",
    "animation-direction",
    "animation-fill-mode",
    "animation-play-state",
    "transform",
    "transform-origin",
    "opacity",
    "fill",
    "fill-opacity",
    "stroke",
    "stroke-opacity",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "filter",
    "mix-blend-mode",
    "will-change",
];

/// Strict visual-only `attributeName` allowlist for SVG `<animate>` and `<animateTransform>`.
pub const ALLOWED_SVG_ANIMATE_ATTRS: &[&str] = &[
    "transform",
    "opacity",
    "fill",
    "fill-opacity",
    "stroke",
    "stroke-opacity",
    "stroke-width",
    "stroke-dashoffset",
    "stroke-dasharray",
    "r",
    "rx",
    "ry",
    "cx",
    "cy",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "width",
    "height",
    "d",
    "points",
    "offset",
    "stop-color",
    "stop-opacity",
    "stddeviation",
    "scale",
    "viewbox",
];

/// Safe attribute names permitted inside `effects.css` `[attr...]` selectors.
/// Prevents data exfiltration via `[title^="..."]`, `[data-task-id^="..."]`, etc.
const ALLOWED_EFFECTS_SELECTOR_ATTRS: &[&str] = &[
    "data-status",
    "data-kind",
    "data-running",
    "data-running-custom",
    "data-custom-icon",
    "data-theme",
    "data-active",
    "data-selected",
    "data-paused",
    "data-reduced-motion",
    "data-focused",
    "data-composer-style",
    "data-composer-effect",
    "data-dock-style",
    "data-folder-style",
    "data-project-running",
    "data-open",
    "data-collapsed",
    "data-fixed-height",
    "data-layer-id",
    "data-layer-motion",
    "aria-current",
    "aria-expanded",
    "aria-selected",
    "aria-busy",
    "aria-disabled",
];

/// Safe SVG element names allowed as tag selectors inside inline SVG `<style>`.
const ALLOWED_SVG_STYLE_ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "path",
    "circle",
    "ellipse",
    "rect",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "defs",
    "use",
    "lineargradient",
    "radialgradient",
    "stop",
];

/// Validates a safe auto-applied `effects.css` stylesheet against Braid's strict allowlist.
pub fn validate_effects_css(css: &str, available_assets: &HashSet<String>) -> Result<()> {
    if css.len() > MAX_EFFECTS_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "effects.css exceeds maximum allowed size of {} KiB.",
                MAX_EFFECTS_CSS_BYTES / 1024
            ),
        ));
    }

    // Disallow CSS backslash escapes entirely in safe effects.css to eliminate hex/CRLF obfuscation.
    if css.contains('\\') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css must not contain CSS backslash escape sequences ('\\').",
        ));
    }

    // Enforce all custom.css red lines (NUL, @import, external URLs, asset:// checks).
    validate_custom_css(css, available_assets)?;

    let stripped = strip_css_comments_pub(css);
    if has_unclosed_quote_or_comment(css) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css contains an unclosed string literal or comment.",
        ));
    }
    validate_css_blocks(&stripped, 0, false, None)
}

/// Validates and reconstructs an inline `<style>` block inside a skin SVG icon (paint & motion properties only).
/// Returns freshly reconstructed, comment-free CSS so raw unparsed input is never passed through verbatim.
pub fn sanitize_svg_inline_style(css: &str) -> Result<String> {
    if css.len() > MAX_EFFECTS_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "Inline SVG <style> exceeds size limit.",
        ));
    }
    if css.contains('\\') || has_unclosed_quote_or_comment(css) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Inline SVG <style> contains disallowed escapes or unclosed quotes/comments.",
        ));
    }
    let empty_assets = HashSet::new();
    validate_custom_css(css, &empty_assets)?;
    let stripped = strip_css_comments_pub(css);
    let lower = stripped.to_ascii_lowercase();
    if lower.contains("url(") || lower.contains("/*") || lower.contains("*/") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Inline SVG <style> must not use url(...) or embedded comment tokens.",
        ));
    }
    let mut reconstructed = String::with_capacity(stripped.len());
    validate_css_blocks(&stripped, 0, true, Some(&mut reconstructed))?;
    Ok(reconstructed)
}

/// Validates an inline `<style>` block inside a skin SVG icon (paint & motion properties only).
pub fn validate_svg_inline_style(css: &str) -> Result<()> {
    let _ = sanitize_svg_inline_style(css)?;
    Ok(())
}

/// Validates and reconstructs a single SVG element's inline `style="..."` attribute value.
/// Returns `None` if empty or invalid (unsafe declarations cause the attribute to be stripped).
pub fn sanitize_svg_inline_style_attr(raw_decls: &str) -> Option<String> {
    let trimmed = raw_decls.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || has_unclosed_quote_or_comment(trimmed)
    {
        return None;
    }
    let stripped = strip_css_comments_pub(trimmed);
    let lower = stripped.to_ascii_lowercase();
    if lower.contains("url(")
        || lower.contains("expression(")
        || lower.contains("@import")
        || lower.contains("behavior:")
        || lower.contains("-moz-binding")
        || lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("//")
    {
        return None;
    }
    let mut out = String::new();
    validate_declarations(&stripped, true, Some(&mut out)).ok()?;
    let final_str = out.trim();
    (!final_str.is_empty()).then(|| final_str.to_owned())
}

fn has_unclosed_quote_or_comment(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut i = 0;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return true;
            }
            continue;
        }
        i += 1;
    }
    quote.is_some()
}

fn validate_css_blocks(
    input: &str,
    depth: usize,
    svg_mode: bool,
    mut out: Option<&mut String>,
) -> Result<()> {
    if depth > MAX_BLOCK_DEPTH {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css exceeds maximum nesting depth.",
        ));
    }

    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b';') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }

        let prelude_start = i;
        let mut quote: Option<u8> = None;
        let mut paren_depth: usize = 0;
        let mut found_open_brace = false;

        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if b == q {
                    quote = None;
                }
            } else {
                match b {
                    b'"' | b'\'' => quote = Some(b),
                    b'(' => paren_depth += 1,
                    b')' => paren_depth = paren_depth.saturating_sub(1),
                    b'{' if paren_depth == 0 => {
                        found_open_brace = true;
                        break;
                    }
                    b';' if paren_depth == 0 => {
                        return Err(BraidError::new(
                            BraidError::INVALID_PATH,
                            "effects.css does not allow standalone top-level statements.",
                        ));
                    }
                    b'}' if paren_depth == 0 => {
                        return Err(BraidError::new(
                            BraidError::INVALID_PATH,
                            "effects.css contains an unmatched closing brace '}'.",
                        ));
                    }
                    _ => {}
                }
            }
            i += 1;
        }

        if !found_open_brace {
            let tail = input[prelude_start..].trim();
            if tail.is_empty() {
                break;
            }
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "effects.css contains an unclosed rule prelude.",
            ));
        }

        let prelude = input[prelude_start..i].trim();
        let body_start = i + 1;
        let body_end = find_matching_brace(input, i)?;
        let body = &input[body_start..body_end];
        i = body_end + 1;

        if let Some(at_rest) = prelude.strip_prefix('@') {
            validate_at_rule(at_rest.trim(), body, depth, svg_mode, out.as_deref_mut())?;
        } else if svg_mode {
            let clean_sels = validate_svg_selector_list(prelude)?;
            let mut decl_buf = String::new();
            validate_declarations(body, true, Some(&mut decl_buf))?;
            if let Some(buf) = out.as_deref_mut()
                && !decl_buf.is_empty()
            {
                buf.push_str(&clean_sels.join(", "));
                buf.push_str(" { ");
                buf.push_str(&decl_buf);
                buf.push_str(" }\n");
            }
        } else {
            validate_effects_selector_list(prelude)?;
            validate_declarations(body, false, None)?;
        }
    }

    Ok(())
}

fn find_matching_brace(input: &str, open_brace_idx: usize) -> Result<usize> {
    let bytes = input.as_bytes();
    let mut i = open_brace_idx + 1;
    let mut brace_depth: usize = 1;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => quote = Some(b),
                b'{' => brace_depth += 1,
                b'}' => {
                    brace_depth -= 1;
                    if brace_depth == 0 {
                        return Ok(i);
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }

    Err(BraidError::new(
        BraidError::INVALID_PATH,
        "effects.css contains an unclosed '{' block.",
    ))
}

fn validate_at_rule(
    at_prelude: &str,
    body: &str,
    depth: usize,
    svg_mode: bool,
    mut out: Option<&mut String>,
) -> Result<()> {
    let name_end = at_prelude
        .find(|c: char| c.is_ascii_whitespace() || c == '(')
        .unwrap_or(at_prelude.len());
    let rule_name = at_prelude[..name_end].to_ascii_lowercase();
    let args = at_prelude[name_end..].trim();

    match rule_name.as_str() {
        "keyframes" | "-webkit-keyframes" => {
            if !is_safe_css_ident(args) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("effects.css @keyframes name '{args}' is invalid."),
                ));
            }
            let mut kf_body = String::new();
            validate_keyframes_body(
                body,
                svg_mode,
                if out.is_some() {
                    Some(&mut kf_body)
                } else {
                    None
                },
            )?;
            if let Some(buf) = out.as_deref_mut() {
                buf.push('@');
                buf.push_str(&rule_name);
                buf.push(' ');
                buf.push_str(args);
                buf.push_str(" { ");
                buf.push_str(&kf_body);
                buf.push_str(" }\n");
            }
            Ok(())
        }
        "media" => {
            validate_media_query(args)?;
            let mut inner = String::new();
            validate_css_blocks(
                body,
                depth + 1,
                svg_mode,
                if out.is_some() {
                    Some(&mut inner)
                } else {
                    None
                },
            )?;
            if let Some(buf) = out
                && !inner.is_empty()
            {
                buf.push_str("@media ");
                buf.push_str(args);
                buf.push_str(" {\n");
                buf.push_str(&inner);
                buf.push_str("}\n");
            }
            Ok(())
        }
        _ => Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "effects.css at-rule '@{rule_name}' is forbidden; only @keyframes and @media are allowed."
            ),
        )),
    }
}

fn validate_media_query(query: &str) -> Result<()> {
    if query.is_empty() || query.len() > 200 {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css @media query is empty or too long.",
        ));
    }
    let lower = query.to_ascii_lowercase();
    for ch in lower.chars() {
        if !(ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                ' ' | '\t' | '\n' | '\r' | '(' | ')' | ':' | '-' | '.' | ',' | '<' | '>' | '='
            ))
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css @media query contains disallowed character '{ch}'."),
            ));
        }
    }
    // Verify any feature name before `:` is from the safe media-feature allowlist.
    for segment in lower.split('(').skip(1) {
        let Some(inner) = segment.split(')').next() else {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "effects.css @media query has an unclosed parenthesis.",
            ));
        };
        let feature = inner
            .split([':', '<', '>', '='])
            .next()
            .unwrap_or("")
            .trim();
        let allowed = matches!(
            feature,
            "prefers-reduced-motion"
                | "prefers-color-scheme"
                | "min-width"
                | "max-width"
                | "width"
                | "hover"
                | "pointer"
        );
        if !allowed {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css @media feature '{feature}' is not allowed."),
            ));
        }
    }
    Ok(())
}

fn validate_keyframes_body(body: &str, svg_mode: bool, mut out: Option<&mut String>) -> Result<()> {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        while i < bytes.len() && bytes[i] != b'{' {
            i += 1;
        }
        if i >= bytes.len() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "effects.css @keyframes contains an unclosed stop.",
            ));
        }
        let stop_prelude = body[start..i].trim();
        let mut clean_stops = Vec::new();
        for stop in stop_prelude.split(',') {
            let s = stop.trim().to_ascii_lowercase();
            let valid_pct = s.strip_suffix('%').is_some_and(is_strict_percentage_number);
            if s != "from" && s != "to" && !valid_pct {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("effects.css @keyframes stop '{s}' is invalid."),
                ));
            }
            clean_stops.push(s);
        }
        let end = find_matching_brace(body, i)?;
        let mut decl_buf = String::new();
        validate_declarations(
            &body[i + 1..end],
            svg_mode,
            if out.is_some() {
                Some(&mut decl_buf)
            } else {
                None
            },
        )?;
        if let Some(buf) = out.as_deref_mut() {
            buf.push_str(&clean_stops.join(", "));
            buf.push_str(" { ");
            buf.push_str(&decl_buf);
            buf.push_str(" } ");
        }
        i = end + 1;
    }
    Ok(())
}

fn split_top_level(input: &str, delimiter: u8) -> Vec<&str> {
    let bytes = input.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut quote: Option<u8> = None;
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => quote = Some(b),
                b'(' => paren_depth += 1,
                b')' => paren_depth = paren_depth.saturating_sub(1),
                b'[' => bracket_depth += 1,
                b']' => bracket_depth = bracket_depth.saturating_sub(1),
                d if d == delimiter && paren_depth == 0 && bracket_depth == 0 => {
                    parts.push(&input[start..i]);
                    start = i + 1;
                }
                _ => {}
            }
        }
        i += 1;
    }
    parts.push(&input[start..]);
    parts
}

fn validate_effects_selector_list(prelude: &str) -> Result<()> {
    let selectors = split_top_level(prelude, b',');
    if selectors.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css rule has an empty selector.",
        ));
    }
    for raw in selectors {
        let sel = raw.trim();
        if sel.is_empty() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "effects.css rule contains an empty selector segment.",
            ));
        }
        validate_single_effects_selector(sel)?;
    }
    Ok(())
}

fn validate_single_effects_selector(selector: &str) -> Result<()> {
    if selector.contains('*') || selector.contains('\\') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css must not use universal selector '*' or escape sequences.",
        ));
    }
    let lower = selector.to_ascii_lowercase();
    for forbidden in FORBIDDEN_SELECTOR_SUBSTRINGS {
        if lower.contains(forbidden) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "effects.css selector '{selector}' targets forbidden UI scope '{forbidden}'."
                ),
            ));
        }
    }
    // Reject selector-logic pseudo-classes that can escape hook boundaries.
    for forbidden_pseudo in [
        ":not(",
        ":has(",
        ":is(",
        ":matches(",
        ":-webkit-any(",
        ":-moz-any(",
        ":global(",
        ":host(",
        ":host-context(",
    ] {
        if lower.contains(forbidden_pseudo) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "effects.css selector '{selector}' uses forbidden functional pseudo-class '{forbidden_pseudo}'."
                ),
            ));
        }
    }

    // Check bare element tokens outside attribute brackets `[...]` and pseudo-classes.
    if selector_targets_forbidden_element(&lower) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("effects.css selector '{selector}' targets a forbidden global HTML element."),
        ));
    }

    // Validate every `[attr...]` selector against the safe UI state attribute allowlist
    // and ensure `:where(...)` only contains safe attribute selectors.
    validate_effects_selector_attrs_and_where(&lower, selector)?;

    // Walk compound segments separated by combinators (` `, `>`, `+`, `~`).
    // The subject (rightmost compound selector) MUST directly carry an allowed skin hook class
    // or reside inside a descendant/child (` `, `>`) subtree of an allowed hook (sibling `~`/`+` resets).
    let segments = split_selector_combinators(&lower)?;
    if segments.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css rule has an empty selector.",
        ));
    }
    let mut inside_hook_subtree = false;
    for (comb, compound) in &segments {
        let has_hook = compound_has_allowed_hook(compound);
        match comb {
            None => {
                inside_hook_subtree = has_hook;
            }
            Some(b' ') | Some(b'>') => {
                if has_hook {
                    inside_hook_subtree = true;
                }
            }
            Some(b'~') | Some(b'+') => {
                // Sibling combinators can jump out of a hook element to unrelated DOM siblings.
                inside_hook_subtree = has_hook;
            }
            _ => {
                inside_hook_subtree = false;
            }
        }
    }
    // Also reject `:root` as the subject itself (can only appear as leading ancestor prefix).
    if let Some((_, last)) = segments.last()
        && last.contains(":root")
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("effects.css selector '{selector}' must not target :root directly."),
        ));
    }

    if !inside_hook_subtree {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "effects.css selector '{selector}' must target a Braid public skin hook or its descendant subtree (e.g. .ui-status, .task-row-status-dot, .sidebar-project-row, .prompt-editor)."
            ),
        ));
    }
    Ok(())
}

fn is_safe_effects_attr_name(attr_lower: &str) -> bool {
    attr_lower.starts_with("data-skin") || ALLOWED_EFFECTS_SELECTOR_ATTRS.contains(&attr_lower)
}

fn validate_effects_selector_attrs_and_where(lower: &str, original: &str) -> Result<()> {
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            let start = i + 1;
            let mut j = start;
            let mut quote: Option<u8> = None;
            while j < bytes.len() {
                let b = bytes[j];
                if let Some(q) = quote {
                    if b == q {
                        quote = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b']' {
                    break;
                }
                j += 1;
            }
            if j >= bytes.len() {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("effects.css selector '{original}' has an unclosed '['."),
                ));
            }
            let inner = lower[start..j].trim();
            let attr_name = inner
                .split(|c: char| {
                    c.is_ascii_whitespace() || matches!(c, '=' | '~' | '|' | '^' | '$' | '*')
                })
                .next()
                .unwrap_or("")
                .trim();
            if !is_safe_effects_attr_name(attr_name) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "effects.css selector attribute '[{attr_name}]' is not in the safe UI state allowlist."
                    ),
                ));
            }
            i = j + 1;
            continue;
        }
        if lower[i..].starts_with(":where(") {
            let start = i + ":where(".len();
            let mut j = start;
            let mut depth = 1usize;
            while j < bytes.len() && depth > 0 {
                if bytes[j] == b'(' {
                    depth += 1;
                } else if bytes[j] == b')' {
                    depth -= 1;
                }
                j += 1;
            }
            if depth != 0 {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("effects.css selector '{original}' has an unclosed :where()."),
                ));
            }
            let inner = lower[start..j - 1].trim();
            if !is_single_bracket_attr(inner) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    "effects.css :where(...) may only wrap a single safe [data-*] attribute selector.",
                ));
            }
            validate_effects_selector_attrs_and_where(inner, original)?;
            i = j;
            continue;
        }
        i += 1;
    }
    Ok(())
}

fn is_strict_percentage_number(num: &str) -> bool {
    if num.is_empty() {
        return false;
    }
    let mut parts = num.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    if int_part.is_empty() || !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if let Some(frac_part) = parts.next()
        && (frac_part.is_empty() || !frac_part.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if parts.next().is_some() {
        return false;
    }
    num.parse::<f32>().is_ok_and(|v| (0.0..=100.0).contains(&v))
}

fn is_single_bracket_attr(inner: &str) -> bool {
    let bytes = inner.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'[' || bytes[bytes.len() - 1] != b']' {
        return false;
    }
    let mut quote: Option<u8> = None;
    for (idx, &b) in bytes.iter().enumerate().skip(1) {
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b']' {
            return idx == bytes.len() - 1;
        } else if b == b'[' {
            return false;
        }
    }
    false
}

fn split_selector_combinators(lower: &str) -> Result<Vec<(Option<u8>, String)>> {
    let bytes = lower.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    let mut pending_comb: Option<u8> = None;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        let mut paren = 0usize;
        let mut bracket = 0usize;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'(' {
                paren += 1;
            } else if b == b')' {
                paren = paren.saturating_sub(1);
            } else if b == b'[' {
                bracket += 1;
            } else if b == b']' {
                bracket = bracket.saturating_sub(1);
            } else if paren == 0
                && bracket == 0
                && (b.is_ascii_whitespace() || matches!(b, b'>' | b'+' | b'~'))
            {
                break;
            }
            i += 1;
        }
        let seg = lower[start..i].trim();
        if !seg.is_empty() {
            out.push((pending_comb, seg.to_owned()));
        }
        // Parse combinator following this segment (explicit `>`/`+`/`~` overrides descendant space).
        let mut comb: Option<u8> = None;
        while i < bytes.len() {
            let b = bytes[i];
            if b.is_ascii_whitespace() {
                if comb.is_none() {
                    comb = Some(b' ');
                }
                i += 1;
            } else if matches!(b, b'>' | b'+' | b'~') {
                comb = Some(b);
                i += 1;
            } else {
                break;
            }
        }
        pending_comb = comb;
    }
    Ok(out)
}

fn compound_has_allowed_hook(lower_compound: &str) -> bool {
    let bytes = lower_compound.as_bytes();
    let mut i = 0;
    let mut bracket = 0usize;
    let mut paren = 0usize;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'[' {
            bracket += 1;
            i += 1;
            continue;
        }
        if b == b']' {
            bracket = bracket.saturating_sub(1);
            i += 1;
            continue;
        }
        if b == b'(' {
            paren += 1;
            i += 1;
            continue;
        }
        if b == b')' {
            paren = paren.saturating_sub(1);
            i += 1;
            continue;
        }
        if bracket == 0 && paren == 0 && b == b'.' {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
            {
                i += 1;
            }
            let class_tok = &lower_compound[start..i];
            if ALLOWED_EFFECTS_CSS_HOOKS.contains(&class_tok) {
                return true;
            }
            continue;
        }
        i += 1;
    }
    false
}

fn validate_svg_selector_list(prelude: &str) -> Result<Vec<String>> {
    let selectors = split_top_level(prelude, b',');
    if selectors.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Inline SVG <style> has an empty selector.",
        ));
    }
    let mut out = Vec::with_capacity(selectors.len());
    for raw in selectors {
        let sel = raw.trim();
        if sel.is_empty()
            || sel.contains('*')
            || sel.contains('[')
            || sel.contains(']')
            || sel.contains('#')
            || sel.contains('\\')
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Inline SVG <style> selector must use only .class or safe SVG element names.",
            ));
        }
        let lower = sel.to_ascii_lowercase();
        if lower.contains(":root")
            || lower.contains(":not(")
            || lower.contains(":has(")
            || lower.contains(":is(")
            || lower.contains(":where(")
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Inline SVG <style> must not use :root or functional pseudo-classes.",
            ));
        }
        for (_, compound) in split_selector_combinators(&lower)? {
            validate_svg_compound_selector(&compound)?;
        }
        out.push(sel.to_owned());
    }
    Ok(out)
}

fn validate_svg_compound_selector(compound: &str) -> Result<()> {
    let bytes = compound.as_bytes();
    let mut i = 0;
    let mut saw_part = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'.' {
            i += 1;
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
            {
                i += 1;
            }
            if i == start {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    "Inline SVG <style> contains an empty class selector.",
                ));
            }
            saw_part = true;
            continue;
        }
        if b.is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
                i += 1;
            }
            let tag = &compound[start..i];
            if !ALLOWED_SVG_STYLE_ELEMENTS.contains(&tag) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Inline SVG <style> element selector '{tag}' is not permitted."),
                ));
            }
            saw_part = true;
            continue;
        }
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Inline SVG <style> selector '{compound}' contains unsupported syntax."),
        ));
    }
    if !saw_part {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Inline SVG <style> contains an empty selector segment.",
        ));
    }
    Ok(())
}

fn selector_targets_forbidden_element(lower_selector: &str) -> bool {
    let bytes = lower_selector.as_bytes();
    let mut i = 0;
    let mut bracket_depth: usize = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'[' {
            bracket_depth += 1;
            i += 1;
            continue;
        }
        if b == b']' {
            bracket_depth = bracket_depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if bracket_depth > 0 {
            i += 1;
            continue;
        }
        // Skip class names (`.foo`), IDs (`#bar`), and pseudo-classes/elements (`:hover`, `::before`).
        if matches!(b, b'.' | b'#' | b':') {
            i += 1;
            if i < bytes.len() && bytes[i] == b':' {
                i += 1;
            }
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
            {
                i += 1;
            }
            continue;
        }
        if b.is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
            {
                i += 1;
            }
            let ident = &lower_selector[start..i];
            if FORBIDDEN_SELECTOR_ELEMENTS.contains(&ident) {
                return true;
            }
            continue;
        }
        i += 1;
    }
    false
}

fn validate_declarations(body: &str, svg_mode: bool, mut out: Option<&mut String>) -> Result<()> {
    // Reject CSS Nesting (`{` / `}` inside a declaration block) outright.
    if body.contains('{') || body.contains('}') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "effects.css does not permit nested CSS blocks ('{' or '}') inside declarations.",
        ));
    }
    for raw_decl in split_top_level(body, b';') {
        let decl = raw_decl.trim();
        if decl.is_empty() {
            continue;
        }
        let Some((raw_prop, raw_val)) = decl.split_once(':') else {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css contains a malformed declaration '{decl}'."),
            ));
        };
        let prop = raw_prop.trim().to_ascii_lowercase();
        let val = raw_val.trim();
        if prop.is_empty() || val.is_empty() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css contains an empty property or value in '{decl}'."),
            ));
        }
        if val.contains('\\') {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css declaration value for '{prop}' must not contain escapes."),
            ));
        }

        // Custom CSS variables: forbidden in SVG <style>, restricted to `--skin-fx-*` in effects.css
        // so skins can never overwrite system design tokens like `--bg-app` or `--text-primary`.
        if let Some(var_rest) = prop.strip_prefix("--") {
            if svg_mode {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    "Inline SVG <style> must not define custom CSS properties.",
                ));
            }
            if !prop.starts_with("--skin-fx-") || !is_safe_css_ident(var_rest) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "effects.css custom property '{prop}' must use the '--skin-fx-*' prefix (cannot override system tokens)."
                    ),
                ));
            }
            if let Some(buf) = out.as_deref_mut() {
                buf.push_str(&prop);
                buf.push_str(": ");
                buf.push_str(val);
                buf.push_str("; ");
            }
            continue;
        }

        let allowed_props = if svg_mode {
            ALLOWED_SVG_STYLE_PROPERTIES
        } else {
            ALLOWED_EFFECTS_PROPERTIES
        };
        if !allowed_props.contains(&prop.as_str()) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("effects.css property '{prop}' is not permitted in safe effects mode."),
            ));
        }

        // Strip optional trailing `!important` before value-level safety checks.
        let clean_val = val
            .strip_suffix("!important")
            .map(str::trim)
            .unwrap_or(val)
            .to_ascii_lowercase();

        match prop.as_str() {
            "position" => {
                if !matches!(clean_val.as_str(), "relative" | "absolute") {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!(
                            "effects.css position '{val}' is forbidden; only 'relative' or 'absolute' is allowed."
                        ),
                    ));
                }
            }
            "display" => {
                if !matches!(
                    clean_val.as_str(),
                    "block" | "inline-block" | "flex" | "inline-flex"
                ) {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!(
                            "effects.css display '{val}' is forbidden (cannot hide UI elements)."
                        ),
                    ));
                }
            }
            "content" => {
                if clean_val != "\"\"" && clean_val != "''" {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "effects.css content must be empty (\"\") for decorative pseudo-elements only.",
                    ));
                }
            }
            "overflow" => {
                if !matches!(clean_val.as_str(), "visible" | "hidden" | "clip") {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        format!("effects.css overflow '{val}' is not allowed."),
                    ));
                }
            }
            "pointer-events" => {
                if clean_val != "none" {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "effects.css pointer-events may only be set to 'none'.",
                    ));
                }
            }
            "z-index" if clean_val != "auto" => {
                let ok = clean_val
                    .parse::<i32>()
                    .is_ok_and(|n| (-1..=5).contains(&n));
                if !ok {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "effects.css z-index must be 'auto' or an integer between -1 and 5.",
                    ));
                }
            }
            _ => {}
        }

        if let Some(buf) = out.as_deref_mut() {
            buf.push_str(&prop);
            buf.push_str(": ");
            buf.push_str(val);
            buf.push_str("; ");
        }
    }
    Ok(())
}

fn is_safe_css_ident(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return false;
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphanumeric() || first == '_' || first == '-')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_real_world_coral_aquarium_swimming_fish_effects_css() {
        let assets = HashSet::from(["assets/icons/fish.png".to_string()]);
        let css = r#"
/* Coral Aquarium swimming fish indicator defined 100% inside the skin package! */
:root[data-skin="coral-aquarium"]:where([data-skin-running-effect="spinner"])
  .task-row-status-dot[data-kind="running"] > span {
  position: relative;
  left: -1px;
  width: 12px;
  height: 9px;
  border: 0;
  border-radius: 55% 65% 65% 55% / 50%;
  background:
    radial-gradient(circle at 76% 43%, var(--bg-app) 1px, transparent 1.3px),
    linear-gradient(105deg, transparent 32%, var(--text-primary) 34% 48%, transparent 50%),
    var(--status-running);
  animation: reef-swim 1.8s ease-in-out infinite;
}

.task-row-status-dot[data-kind="running"] > span::before {
  content: "";
  position: absolute;
  top: 0;
  right: 88%;
  width: 6px;
  height: 100%;
  background: var(--status-running);
  clip-path: polygon(0 0, 100% 40%, 100% 60%, 0 100%, 18% 50%);
  transform-origin: right center;
  animation: reef-tail 450ms ease-in-out infinite alternate;
}

.sidebar-project-row[data-running="true"]::after {
  content: "";
  position: absolute;
  inset: 0;
  background-image: url("asset://assets/icons/fish.png");
  pointer-events: none;
  z-index: 1;
}

@keyframes reef-swim {
  0%, 100% { transform: translate(-1px, 1px) rotate(5deg); }
  45% { transform: translate(1px, -1px) rotate(-8deg); }
}

@keyframes reef-tail {
  from { transform: rotate(-22deg); }
  to { transform: rotate(22deg); }
}

@media (prefers-reduced-motion: reduce) {
  .task-row-status-dot[data-kind="running"] > span {
    animation: none;
  }
}
"#;
        validate_effects_css(css, &assets).expect("valid effects.css should pass");
    }

    #[test]
    fn rejects_unsafe_selectors_properties_and_exfiltration_in_effects_css() {
        let assets = HashSet::new();
        let bad_cases = [
            // Non-hook or global selector
            "body { opacity: 0.5; }",
            "* { animation: none; }",
            ".ui-dialog .ui-status { opacity: 0; }",
            ":root { --bg-app: #ff0000; }",
            // Dangerous layout / hiding / clickjacking / text spoofing properties
            ".task-row { display: none; }",
            ".task-row { position: fixed; top: 0; left: 0; }",
            ".task-row::after { content: 'Click here!'; }",
            ".task-row { pointer-events: auto; }",
            ".task-row { z-index: 9999; }",
            // Disallowed at-rule & external URL
            "@font-face { font-family: evil; }",
            "@media (min-resolution: 2dppx) { .ui-status { opacity: 0.8; } }",
            ".ui-status { background: url('https://evil.example/a.png'); }",
        ];

        for bad in bad_cases {
            assert!(
                validate_effects_css(bad, &assets).is_err(),
                "expected rejection for: {bad}"
            );
        }
    }

    #[test]
    fn validates_inline_svg_animation_styles_safely() {
        let ok_svg_css = r#"
.fin { transform-origin: center; animation: wag 0.5s ease-in-out infinite alternate; }
@keyframes wag { from { transform: rotate(-15deg); } to { transform: rotate(15deg); } }
"#;
        validate_svg_inline_style(ok_svg_css).expect("safe SVG animation CSS should pass");
        assert!(validate_svg_inline_style(".x { display: none; }").is_err());
        assert!(validate_svg_inline_style("body { opacity: 0; }").is_err());
    }

    #[test]
    fn rejects_adversarial_selector_escapes_nesting_crlf_and_svg_leaks() {
        let assets = HashSet::new();

        // Valid `--skin-fx-*` custom variable and safe `:where([data-*])` selector pass.
        validate_effects_css(
            r#":where([data-status="running"]) .ui-status { --skin-fx-glow: 1; opacity: 0.9; }"#,
            &assets,
        )
        .expect("safe --skin-fx-* and :where([data-*]) should pass");

        // B6 + B7 adversarial payloads MUST all be rejected.
        for bad in [
            ":not(.ui-status) { opacity: 0 !important; pointer-events: none !important; }",
            ":is(.ui-status, button, div) { opacity: 0; }",
            ":root:has(.app-rail) { --bg-app: #ff0000; }",
            ".app-rail ~ div { opacity: 0; }",
            r#".task-row[title^="Secret"] { opacity: 0.5; }"#,
            r#":where([data-status="a"] .evil) .ui-status { opacity: 0.5; }"#,
            ".task-row { --bg-app: #ff0000; }",
            ".task-row { color: red; & { position: fixed; z-index: 99999; } }",
            ".task-row { background-image: u\\72\r\nl(\"h\\74\r\ntps://evil.invalid/a\"); }",
            ".task-row { background-image: image-set(\"//evil.invalid/a.png\" 1x); }",
            ".task-row { opacity: 0.5; /* unclosed comment",
        ] {
            assert!(
                validate_effects_css(bad, &assets).is_err(),
                "expected effects.css rejection for adversarial payload: {bad}"
            );
        }

        // B8: SVG <style> rejects quoted `/*...*/` breakout, global HTML selectors, and custom vars.
        for bad_svg_css in [
            r#".a{--x:"/*";} body{opacity:0;} .b{--y:"*/";}"#,
            "button { opacity: 0 !important; }",
            ":root { --text-primary: transparent; }",
            ".fin { color: red; & { position: fixed; } }",
        ] {
            assert!(
                sanitize_svg_inline_style(bad_svg_css).is_err(),
                "expected SVG <style> rejection for: {bad_svg_css}"
            );
        }

        // B8: SVG element inline `style="..."` sanitizer strips layout/escape vectors & keeps safe paint props.
        assert!(sanitize_svg_inline_style_attr("position:fixed;inset:0;z-index:99999").is_none());
        assert!(
            sanitize_svg_inline_style_attr(r#"background-image:u\72\6c('https://evil.invalid')"#)
                .is_none()
        );
        let safe_inline = sanitize_svg_inline_style_attr("opacity: 0.75; fill: currentColor;")
            .expect("safe inline SVG style passes");
        assert!(safe_inline.contains("opacity: 0.75;"));
        assert!(safe_inline.contains("fill: currentColor;"));
    }
}
