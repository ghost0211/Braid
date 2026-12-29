//! Custom skin package engine: validation, safe installation, export, controlled asset reading,
//! built-in presets, WCAG contrast inspection, and safe-mode startup fallback (contract v1.44–v1.65).
//!
//! Security invariants:
//! - Strictly allowlists `manifest.json`, optional validated `custom.css` / `effects.css`,
//!   optional zero-privilege sandboxed `scene/*.html` (rendered strictly inside `sandbox="allow-scripts"`
//!   iframe with network-disabled CSP), and validated media/font/SVG files under `assets/`.
//!   Any standalone `.js`, executable, or unknown extension is rejected.
//! - Zip-Slip, symlink, and zip-bomb defense: rejects `..`, absolute paths, Windows drive prefixes,
//!   symlink entries (ZIP & directory), > 128 files, > 25 MiB total uncompressed bytes, > 8 MiB
//!   single image, > 10 MiB single font, and > 512 KiB single SVG/CSS/JSON using bounded reads.
//! - SVG sanitization: strips processing instructions, DOCTYPE/ENTITY, `<script>`, `<foreignObject>`,
//!   `<iframe>`, `<object>`, `<embed>`, `on*` event attributes, `javascript:`/`vbscript:`/`data:`
//!   and external `http(s)://` references (including HTML entity obfuscation).
//! - Token whitelist & CSS validation: filters unknown token keys against `tokens.css`; rejects
//!   dangerous token values and `custom.css` containing `@import`, external `url(...)`,
//!   `expression(`, `behavior:`, `-moz-binding`, or `</style`. Only package-local `url("asset://...")`
//!   pointing to an existing validated asset is allowed in `custom.css`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use braid_protocol::{
    SaveCustomSkinInput, SkinAssetData, SkinBackgroundConfig, SkinBackgroundFit,
    SkinBackgroundLayer, SkinBackgroundMotionKind, SkinCodeTheme, SkinComposerEffect,
    SkinComposerStyle, SkinContrastWarning, SkinDetail, SkinDockStyle, SkinFolderStyle,
    SkinFontFace, SkinIconSlot, SkinManifest, SkinPolarity, SkinProjectRunningEffect,
    SkinRunningEffect, SkinSceneEffect, SkinSceneEffectKind, SkinSceneLayer,
    SkinSceneLayerBlendMode, SkinSceneLayerMotion, SkinSceneLayerMotionKind,
    SkinSceneLayerReducedMotion, SkinSceneLayerTheme, SkinSceneSandbox, SkinSettings, SkinSummary,
    SkinVariants,
};
use braid_store::Store;
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use tracing::warn;
use ulid::Ulid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::{BraidError, Result};
use crate::skin_effects_css::{
    ALLOWED_SVG_ANIMATE_ATTRS, MAX_EFFECTS_CSS_BYTES, sanitize_svg_inline_style,
    sanitize_svg_inline_style_attr, validate_effects_css,
};
use crate::skin_sandbox::{
    DEFAULT_SCENE_HTML_PATH, MAX_SCENE_HTML_BYTES, validate_scene_html,
    validate_scene_html_rel_path,
};
use crate::support::{map_store_error, now_ms};

/// SQLite KV key storing [`SkinSettings`] inside existing storage without schema migrations.
pub const SKIN_SETTINGS_STORAGE_KEY: &str = "skin_settings";

/// Environment variable that forces Braid to boot into the built-in default skin with custom CSS disabled.
pub const SAFE_SKIN_ENV_VAR: &str = "BRAID_SAFE_SKIN";

/// Built-in curated preset IDs (immutable, cannot be overwritten or uninstalled).
pub const BUILTIN_SKIN_IDS: &[&str] =
    &["default", "catppuccin", "tokyo-night", "nord", "rose-pine"];

/// Maximum total uncompressed size across all files in a skin package (25 MiB).
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: usize = 25 * 1024 * 1024;
/// Maximum compressed archive file size accepted for installation (32 MiB).
pub const MAX_ARCHIVE_BYTES: usize = 32 * 1024 * 1024;
/// Maximum size of a single raster image asset (8 MiB).
pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum size of a single local looping video wallpaper asset (15 MiB).
pub const MAX_VIDEO_BYTES: usize = 15 * 1024 * 1024;
/// Maximum size of a single font asset (10 MiB).
pub const MAX_FONT_BYTES: usize = 10 * 1024 * 1024;
/// Maximum size of a single SVG, CSS, or JSON file (512 KiB).
pub const MAX_SVG_CSS_BYTES: usize = 512 * 1024;
/// Maximum number of files permitted in a skin package.
pub const MAX_FILES_IN_PACKAGE: usize = 128;
/// Maximum number of anchored `background.sceneEffects` entries allowed per skin.
pub const MAX_SCENE_EFFECTS: usize = 24;
/// Maximum number of declarative `background.sceneLayers` entries allowed per skin (contract v1.64).
pub const MAX_SCENE_LAYERS: usize = 24;
/// Maximum number of vertices in a single `background.sceneLayers[].clipPolygon`.
pub const MAX_SCENE_LAYER_CLIP_POINTS: usize = 24;

const INTERNAL_META_FILENAME: &str = ".braid-skin-meta.json";
const MAX_REGISTRY_URLS: usize = 16;

/// Complete semantic CSS token whitelist derived from `apps/desktop/src/styles/tokens.css`.
pub const ALLOWED_CSS_TOKENS: &[&str] = &[
    "--bg-app",
    "--bg-rail",
    "--bg-sidebar",
    "--bg-panel",
    "--bg-elevated",
    "--bg-subtle",
    "--bg-hover",
    "--bg-selected",
    "--border",
    "--border-subtle",
    "--border-strong",
    "--text-primary",
    "--text-secondary",
    "--text-tertiary",
    "--accent",
    "--bg-send",
    "--text-on-send",
    "--text-on-error",
    "--status-running",
    "--status-approval",
    "--status-approval-text",
    "--status-approval-bg",
    "--status-approval-bg-hover",
    "--status-done",
    "--status-error",
    "--diff-add-bg",
    "--diff-del-bg",
    "--bg-code",
    "--text-code",
    "--text-on-accent",
    "--p-agy",
    "--p-codex",
    "--p-claude",
    "--p-opencode",
    "--p-pi",
    "--p-kimi",
    "--p-minimax",
    "--p-acp",
    "--overlay",
    "--shadow-frame",
    "--shadow-composer",
    "--shadow-floating",
    "--font-sans",
    "--font-mono",
    "--radius-chip",
    "--radius-control",
    "--radius-panel",
    "--radius-frame",
    "--radius-composer",
    "--radius-pill",
];

/// Built-in safe Shiki theme IDs bundled with the desktop frontend.
pub const ALLOWED_SHIKI_THEMES: &[&str] = &[
    "ayu-dark",
    "ayu-light",
    "catppuccin-frappe",
    "catppuccin-latte",
    "catppuccin-macchiato",
    "catppuccin-mocha",
    "dracula",
    "everforest-dark",
    "everforest-light",
    "github-dark",
    "github-dark-dimmed",
    "github-light",
    "gruvbox-dark-medium",
    "gruvbox-light-medium",
    "kanagawa-lotus",
    "kanagawa-wave",
    "monokai",
    "night-owl",
    "night-owl-light",
    "nord",
    "one-dark-pro",
    "one-light",
    "poimandres",
    "rose-pine",
    "rose-pine-dawn",
    "rose-pine-moon",
    "solarized-dark",
    "solarized-light",
    "tokyo-night",
    "vesper",
    "vitesse-dark",
    "vitesse-light",
];

static SKIN_LOCKS: LazyLock<SyncMutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(|| SyncMutex::new(HashMap::new()));

fn skin_lock_for(themes_dir: &Path) -> Arc<AsyncMutex<()>> {
    let mut map = SKIN_LOCKS.lock();
    Arc::clone(
        map.entry(themes_dir.to_path_buf())
            .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledSkinMeta {
    installed_at: i64,
    sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssetKind {
    Image,
    Video,
    Svg,
    Font,
}

impl AssetKind {
    fn from_ext(ext: &str) -> Option<Self> {
        match ext {
            "png" | "jpg" | "jpeg" | "webp" | "avif" | "gif" => Some(Self::Image),
            "webm" | "mp4" => Some(Self::Video),
            "svg" => Some(Self::Svg),
            "woff2" | "ttf" | "otf" => Some(Self::Font),
            _ => None,
        }
    }

    fn max_bytes(self) -> usize {
        match self {
            Self::Image => MAX_IMAGE_BYTES,
            Self::Video => MAX_VIDEO_BYTES,
            Self::Svg => MAX_SVG_CSS_BYTES,
            Self::Font => MAX_FONT_BYTES,
        }
    }
}

fn is_video_asset_path(path: &str) -> bool {
    file_extension_lower(path)
        .as_deref()
        .is_some_and(|ext| AssetKind::from_ext(ext) == Some(AssetKind::Video))
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "gif" => Some("image/gif"),
        "webm" => Some("video/webm"),
        "mp4" => Some("video/mp4"),
        "svg" => Some("image/svg+xml"),
        "woff2" => Some("font/woff2"),
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        _ => None,
    }
}

/// Resolves the themes storage directory (`$BRAID_DATA_DIR/themes`).
pub fn themes_dir_for_store(store: &Store) -> PathBuf {
    store.paths().data_dir().join("themes")
}

/// Returns `true` when `BRAID_SAFE_SKIN` is set to a truthy value (`1`, `true`, `yes`).
pub fn is_safe_skin_mode() -> bool {
    parse_safe_skin_env(std::env::var(SAFE_SKIN_ENV_VAR).ok().as_deref())
}

/// Pure parser for `BRAID_SAFE_SKIN` values (deterministic for unit testing).
pub fn parse_safe_skin_env(value: Option<&str>) -> bool {
    value.is_some_and(|raw| {
        matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Validates a skin ID against `^[a-z0-9][a-z0-9_-]{0,63}$`.
pub fn validate_skin_id(id: &str) -> Result<&str> {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin ID must be 1..=64 ASCII characters matching [a-z0-9][a-z0-9_-]{0,63}.",
        ));
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid skin ID '{id}': must start with a lowercase letter or digit."),
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Invalid skin ID '{id}': only lowercase letters, digits, '-' and '_' are allowed."
            ),
        ));
    }
    Ok(id)
}

/// Returns `true` if `skin_id` is one of the 5 immutable built-in presets.
pub fn is_builtin_skin_id(skin_id: &str) -> bool {
    BUILTIN_SKIN_IDS.contains(&skin_id)
}

// -----------------------------------------------------------------------------
// Public Store-backed Entry Points
// -----------------------------------------------------------------------------

/// Lists the 5 built-in presets followed by all valid locally installed skins.
pub async fn list_skins(store: &Store) -> Result<Vec<SkinSummary>> {
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || list_skins_sync(&themes_dir))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Loads full inspected detail for either a built-in preset or an installed skin.
pub async fn get_skin(store: &Store, skin_id: &str) -> Result<SkinDetail> {
    let skin_id = validate_skin_id(skin_id)?.to_owned();
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || get_skin_sync(&themes_dir, &skin_id))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Loads persisted skin settings, applying `BRAID_SAFE_SKIN=1` startup fallback when active.
pub async fn get_skin_settings(store: &Store) -> Result<SkinSettings> {
    get_skin_settings_with_safe_mode(store, is_safe_skin_mode()).await
}

/// Loads persisted skin settings with an explicit `safe_mode` flag (for deterministic testing).
pub async fn get_skin_settings_with_safe_mode(
    store: &Store,
    safe_mode: bool,
) -> Result<SkinSettings> {
    let raw = store
        .provider_configs()
        .get(SKIN_SETTINGS_STORAGE_KEY)
        .await
        .map_err(map_store_error)?;
    let mut settings = match raw {
        Some(value) => serde_json::from_value::<SkinSettings>(value).unwrap_or_default(),
        None => SkinSettings::default(),
    };
    settings.safe_mode = safe_mode;

    if safe_mode {
        settings.active_skin_id = "default".to_owned();
        settings.allow_custom_css = false;
        return Ok(settings);
    }

    // Validate that the active skin still exists; otherwise safely fall back to default.
    let themes_dir = themes_dir_for_store(store);
    if !is_builtin_skin_id(&settings.active_skin_id) {
        let valid_id = validate_skin_id(&settings.active_skin_id).is_ok();
        let exists = valid_id
            && themes_dir
                .join(&settings.active_skin_id)
                .join("manifest.json")
                .is_file();
        if !exists {
            settings.active_skin_id = "default".to_owned();
        }
    }
    Ok(settings)
}

/// Validates and persists skin settings.
pub async fn set_skin_settings(store: &Store, mut settings: SkinSettings) -> Result<SkinSettings> {
    let id = validate_skin_id(settings.active_skin_id.trim())?.to_owned();
    let themes_dir = themes_dir_for_store(store);
    if !is_builtin_skin_id(&id) {
        let manifest_path = themes_dir.join(&id).join("manifest.json");
        if !manifest_path.is_file() {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Skin '{id}' is not installed."),
            ));
        }
    }

    if settings.registry_urls.len() > MAX_REGISTRY_URLS {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("At most {MAX_REGISTRY_URLS} skin registry URLs are permitted."),
        ));
    }
    let mut cleaned_urls = Vec::with_capacity(settings.registry_urls.len());
    for raw_url in &settings.registry_urls {
        let trimmed = raw_url.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !is_safe_registry_url(trimmed) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Skin registry URL must use https:// (or loopback http://): '{trimmed}'"),
            ));
        }
        if !cleaned_urls.iter().any(|existing| existing == trimmed) {
            cleaned_urls.push(trimmed.to_owned());
        }
    }

    settings.active_skin_id = id;
    settings.registry_urls = cleaned_urls;
    settings.safe_mode = false;

    let value = serde_json::to_value(&settings)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    store
        .provider_configs()
        .set(SKIN_SETTINGS_STORAGE_KEY, &value)
        .await
        .map_err(map_store_error)?;

    settings.safe_mode = is_safe_skin_mode();
    Ok(settings)
}

/// Installs a skin package from a local `.braid-skin`/`.zip` archive, `.braid-theme.json`/`.json`
/// file, or directory into `$BRAID_DATA_DIR/themes/<id>/`.
pub async fn install_skin_from_path(store: &Store, path: &str) -> Result<SkinSummary> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin source path must not be empty.",
        ));
    }
    let source_path = PathBuf::from(trimmed);
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || install_from_path_sync(&themes_dir, &source_path))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Installs a single-file JSON skin (`.braid-theme.json`) directly from JSON text.
pub async fn install_skin_from_json(store: &Store, json: &str) -> Result<SkinSummary> {
    if json.len() > MAX_SVG_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Skin JSON exceeds maximum allowed size of {} KiB.",
                MAX_SVG_CSS_BYTES / 1024
            ),
        ));
    }
    let json_owned = json.to_owned();
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || install_from_json_sync(&themes_dir, &json_owned))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Validates and installs a `.braid-skin` / `.zip` archive directly from raw bytes.
///
/// Exposed for both WP-121 local archive installation and WP-122 remote skin store downloads.
pub async fn install_skin_archive_bytes(store: &Store, bytes: Vec<u8>) -> Result<SkinSummary> {
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || install_archive_bytes_sync(&themes_dir, &bytes))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Validates and saves a custom skin (`manifest` + optional `custom.css` + Base64 assets) into
/// `$BRAID_DATA_DIR/themes/<id>/`. Reused directly by the WP-122 visual skin studio.
pub async fn save_custom_skin(store: &Store, input: SaveCustomSkinInput) -> Result<SkinSummary> {
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || save_custom_skin_sync(&themes_dir, input))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Exports a built-in or installed skin to a portable `.braid-skin` ZIP archive at `dest_path`.
///
/// If `dest_path` points to an existing directory, the archive is written as `<dest_path>/<skin_id>.braid-skin`.
pub async fn export_skin(store: &Store, skin_id: &str, dest_path: &str) -> Result<String> {
    let skin_id = validate_skin_id(skin_id)?.to_owned();
    let trimmed = dest_path.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Export destination path must not be empty.",
        ));
    }
    let dest = PathBuf::from(trimmed);
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || export_skin_sync(&themes_dir, &skin_id, &dest))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

/// Deletes a user-installed skin. Built-in skins cannot be deleted. If the deleted skin was active,
/// the persisted active skin automatically falls back to `"default"`.
pub async fn delete_skin(store: &Store, skin_id: &str) -> Result<()> {
    let skin_id = validate_skin_id(skin_id)?.to_owned();
    if is_builtin_skin_id(&skin_id) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Built-in skin '{skin_id}' cannot be deleted."),
        ));
    }

    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    let id_for_delete = skin_id.clone();
    let themes_for_delete = themes_dir.clone();
    tokio::task::spawn_blocking(move || {
        let target = themes_for_delete.join(&id_for_delete);
        if !target.exists() {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Skin '{id_for_delete}' is not installed."),
            ));
        }
        let meta = fs::symlink_metadata(&target).map_err(io_err)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Skin directory target is invalid.",
            ));
        }
        fs::remove_dir_all(&target).map_err(io_err)?;
        Ok(())
    })
    .await
    .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))??;

    // Auto-fallback to default if the deleted skin was persisted as active.
    let raw = store
        .provider_configs()
        .get(SKIN_SETTINGS_STORAGE_KEY)
        .await
        .map_err(map_store_error)?;
    if let Some(value) = raw
        && let Ok(mut persisted) = serde_json::from_value::<SkinSettings>(value)
        && persisted.active_skin_id == skin_id
    {
        persisted.active_skin_id = "default".to_owned();
        persisted.safe_mode = false;
        let next = serde_json::to_value(&persisted)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        store
            .provider_configs()
            .set(SKIN_SETTINGS_STORAGE_KEY, &next)
            .await
            .map_err(map_store_error)?;
    }

    Ok(())
}

/// Reads a single validated asset inside `$BRAID_DATA_DIR/themes/<skin_id>/<relative_path>`,
/// rejecting any path traversal, symlink escape, or disallowed file type.
pub async fn read_skin_asset(
    store: &Store,
    skin_id: &str,
    relative_path: &str,
) -> Result<SkinAssetData> {
    let skin_id = validate_skin_id(skin_id)?.to_owned();
    let trimmed_path = relative_path.trim();
    let rel = if is_root_preview_path(trimmed_path) {
        normalize_archive_entry_path(trimmed_path, false)?
    } else {
        validate_asset_relative_path(trimmed_path)?
    };
    let themes_dir = themes_dir_for_store(store);
    let _guard = skin_lock_for(&themes_dir).lock_owned().await;
    tokio::task::spawn_blocking(move || read_skin_asset_sync(&themes_dir, &skin_id, &rel))
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
}

// -----------------------------------------------------------------------------
// Synchronous Core Implementation
// -----------------------------------------------------------------------------

fn io_err(err: std::io::Error) -> BraidError {
    BraidError::new(BraidError::INTERNAL, err.to_string())
}

fn is_safe_registry_url(url: &str) -> bool {
    if url.chars().any(char::is_control) || url.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") {
        return lower.len() > "https://".len();
    }
    lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("http://[::1]")
}

fn list_skins_sync(themes_dir: &Path) -> Result<Vec<SkinSummary>> {
    let mut results = Vec::new();
    for id in BUILTIN_SKIN_IDS {
        let detail = build_builtin_detail(id).expect("valid builtin skin id");
        results.push(detail.summary);
    }

    if !themes_dir.exists() {
        return Ok(results);
    }

    let mut installed = Vec::new();
    let entries = fs::read_dir(themes_dir).map_err(io_err)?;
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name();
        let Some(id) = name.to_str() else {
            continue;
        };
        if id.starts_with('.') || is_builtin_skin_id(id) || validate_skin_id(id).is_err() {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        match load_installed_detail_sync(themes_dir, id) {
            Ok(detail) => installed.push(detail.summary),
            Err(err) => {
                warn!(skin_id = id, error = %err, "Skipping invalid installed skin directory");
            }
        }
    }

    installed.sort_by(|a, b| {
        b.installed_at
            .cmp(&a.installed_at)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    results.extend(installed);
    Ok(results)
}

fn get_skin_sync(themes_dir: &Path, skin_id: &str) -> Result<SkinDetail> {
    if let Some(builtin) = build_builtin_detail(skin_id) {
        return Ok(builtin);
    }
    load_installed_detail_sync(themes_dir, skin_id)
}

fn load_installed_detail_sync(themes_dir: &Path, skin_id: &str) -> Result<SkinDetail> {
    let skin_dir = themes_dir.join(skin_id);
    if !skin_dir.is_dir() {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("Skin '{skin_id}' is not installed."),
        ));
    }
    let dir_meta = fs::symlink_metadata(&skin_dir).map_err(io_err)?;
    if dir_meta.file_type().is_symlink() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Skin '{skin_id}' directory cannot be a symlink."),
        ));
    }

    let manifest_path = skin_dir.join("manifest.json");
    let manifest_raw = read_bounded_regular_file(&manifest_path, MAX_SVG_CSS_BYTES)?;
    let mut parsed_manifest = parse_skin_manifest_bytes(
        &manifest_raw,
        &format!("Invalid manifest.json in skin '{skin_id}'"),
    )?;
    if parsed_manifest.id != skin_id {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Skin directory '{skin_id}' does not match manifest id '{}'.",
                parsed_manifest.id
            ),
        ));
    }

    // 0.8.5 installed Coral Aquarium 2.0.0 before it understood the preset.
    // It persisted a normalized manifest without motion. Match only those exact
    // bytes so edits (including explicitly disabling motion) are never undone.
    const STRIPPED_AQUARIUM_MANIFEST: &str =
        "7770f0d13558638c2f3be789a7f0c91126b753adb478a925604245568d06a226";
    if skin_id == "coral-aquarium"
        && parsed_manifest.version == "2.0.0"
        && let Some(bg) = parsed_manifest.background.as_mut()
        && bg.motion.is_none()
        && hex_lower(&Sha256::digest(&manifest_raw)) == STRIPPED_AQUARIUM_MANIFEST
    {
        bg.motion = Some(braid_protocol::SkinBackgroundMotion {
            kind: SkinBackgroundMotionKind::Aquarium,
            intensity: Some(1.0),
            speed: Some(1.0),
        });
    }

    // Enumerate installed asset files under `assets/`.
    let mut asset_files = Vec::new();
    let assets_root = skin_dir.join("assets");
    if assets_root.exists() {
        collect_installed_asset_paths(&skin_dir, &assets_root, &mut asset_files)?;
    }
    for ext in PREVIEW_ASSET_EXTENSIONS {
        let rel = format!("preview.{ext}");
        let candidate = skin_dir.join(&rel);
        if let Ok(meta) = fs::symlink_metadata(&candidate)
            && meta.is_file()
            && !meta.file_type().is_symlink()
        {
            asset_files.push(rel);
        }
    }
    asset_files.sort();
    asset_files.dedup();
    let asset_set: HashSet<String> = asset_files.iter().cloned().collect();

    let (manifest, contrast_warnings) =
        validate_and_normalize_manifest(parsed_manifest, &asset_set)?;

    let custom_css = match manifest.custom_css_path.as_deref() {
        Some(css_rel) => {
            let css_rel_norm = validate_custom_css_rel_path(css_rel)?;
            let css_path = resolve_safe_child_path(&skin_dir, &css_rel_norm)?;
            if css_path.exists() {
                let bytes = read_bounded_regular_file(&css_path, MAX_SVG_CSS_BYTES)?;
                let text = String::from_utf8(bytes).map_err(|_| {
                    BraidError::new(BraidError::INVALID_PATH, "custom.css must be valid UTF-8.")
                })?;
                validate_custom_css(&text, &asset_set)?;
                Some(text)
            } else {
                None
            }
        }
        None => None,
    };

    let effects_css = match manifest.effects_css_path.as_deref() {
        Some(css_rel) => {
            let css_rel_norm = validate_custom_css_rel_path(css_rel)?;
            let css_path = resolve_safe_child_path(&skin_dir, &css_rel_norm)?;
            if css_path.exists() {
                let bytes = read_bounded_regular_file(&css_path, MAX_EFFECTS_CSS_BYTES)?;
                let text = String::from_utf8(bytes).map_err(|_| {
                    BraidError::new(BraidError::INVALID_PATH, "effects.css must be valid UTF-8.")
                })?;
                validate_effects_css(&text, &asset_set)?;
                Some(text)
            } else {
                None
            }
        }
        None => None,
    };

    let scene_html = match manifest
        .background
        .as_ref()
        .and_then(|bg| bg.scene_sandbox.as_ref())
        .map(|sb| sb.entry.as_str())
    {
        Some(scene_rel) => {
            let scene_rel_norm = validate_scene_html_rel_path(scene_rel)?;
            let scene_path = resolve_safe_child_path(&skin_dir, &scene_rel_norm)?;
            if scene_path.exists() {
                let bytes = read_bounded_regular_file(&scene_path, MAX_SCENE_HTML_BYTES)?;
                let text = String::from_utf8(bytes).map_err(|_| {
                    BraidError::new(
                        BraidError::INVALID_PATH,
                        "sceneSandbox HTML must be valid UTF-8.",
                    )
                })?;
                validate_scene_html(&text)?;
                Some(text)
            } else {
                None
            }
        }
        None => None,
    };

    let meta = fs::read(skin_dir.join(INTERNAL_META_FILENAME))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<InstalledSkinMeta>(&bytes).ok());

    let preview_asset = select_preview_asset(&manifest, &asset_set);
    let summary = build_skin_summary(
        &manifest,
        SkinSummaryMeta {
            builtin: false,
            has_custom_css: custom_css.is_some(),
            has_effects_css: effects_css.is_some(),
            has_scene_sandbox: scene_html.is_some(),
            warnings: &contrast_warnings,
            installed_at: meta.as_ref().map(|m| m.installed_at),
            sha256: meta.map(|m| m.sha256),
            preview_asset,
        },
    );

    Ok(SkinDetail {
        summary,
        manifest,
        custom_css,
        effects_css,
        scene_html,
        contrast_warnings,
        asset_files,
    })
}

fn collect_installed_asset_paths(
    skin_root: &Path,
    dir: &Path,
    out: &mut Vec<String>,
) -> Result<()> {
    let dir_meta = fs::symlink_metadata(dir).map_err(io_err)?;
    if dir_meta.file_type().is_symlink() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Symlinks are not allowed inside skin directories.",
        ));
    }
    for entry in fs::read_dir(dir).map_err(io_err)? {
        let entry = entry.map_err(io_err)?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(io_err)?;
        if meta.file_type().is_symlink() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Symlinks are not allowed inside skin directories.",
            ));
        }
        if meta.is_dir() {
            collect_installed_asset_paths(skin_root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(skin_root)
                .map_err(|_| BraidError::new(BraidError::INVALID_PATH, "Invalid asset path."))?;
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            let validated = validate_asset_relative_path(&rel_str)?;
            out.push(validated);
        }
    }
    Ok(())
}

fn install_from_path_sync(themes_dir: &Path, source: &Path) -> Result<SkinSummary> {
    let meta = fs::symlink_metadata(source).map_err(|err| {
        BraidError::new(
            BraidError::NOT_FOUND,
            format!(
                "Skin source '{}' could not be read: {err}",
                source.display()
            ),
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin source cannot be a symbolic link.",
        ));
    }

    if meta.is_dir() {
        let files = collect_directory_package(source)?;
        return install_validated_files_sync(themes_dir, files);
    }

    if !meta.is_file() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin source must be a .braid-skin/.zip archive, .braid-theme.json file, or directory.",
        ));
    }

    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if ext == "json" {
        let bytes = read_bounded_regular_file(source, MAX_SVG_CSS_BYTES)?;
        let text = String::from_utf8(bytes).map_err(|_| {
            BraidError::new(
                BraidError::INVALID_PATH,
                "Skin JSON file must be valid UTF-8.",
            )
        })?;
        return install_from_json_sync(themes_dir, &text);
    }

    let bytes = read_bounded_regular_file(source, MAX_ARCHIVE_BYTES)?;
    // Support JSON files with arbitrary extensions if they start with '{' after whitespace,
    // otherwise treat as ZIP archive.
    let trimmed_start = bytes.iter().copied().find(|b| !b.is_ascii_whitespace());
    if trimmed_start == Some(b'{') {
        if bytes.len() > MAX_SVG_CSS_BYTES {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Skin JSON file exceeds 512 KiB limit.",
            ));
        }
        let text = String::from_utf8(bytes).map_err(|_| {
            BraidError::new(
                BraidError::INVALID_PATH,
                "Skin JSON file must be valid UTF-8.",
            )
        })?;
        return install_from_json_sync(themes_dir, &text);
    }

    install_archive_bytes_sync(themes_dir, &bytes)
}

fn install_from_json_sync(themes_dir: &Path, json: &str) -> Result<SkinSummary> {
    let mut files = BTreeMap::new();
    files.insert("manifest.json".to_owned(), json.as_bytes().to_vec());
    install_validated_files_sync(themes_dir, files)
}

/// Validates and installs a `.braid-skin` / `.zip` archive from raw bytes synchronously.
pub fn install_archive_bytes_sync(themes_dir: &Path, bytes: &[u8]) -> Result<SkinSummary> {
    if bytes.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin archive is empty.",
        ));
    }
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Skin archive exceeds maximum allowed size of {} MiB.",
                MAX_ARCHIVE_BYTES / (1024 * 1024)
            ),
        ));
    }

    let reader = Cursor::new(bytes);
    let mut archive = ZipArchive::new(reader).map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid .braid-skin / ZIP archive: {err}"),
        )
    })?;

    let mut raw_entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_bytes: usize = 0;

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Failed to read ZIP entry #{idx}: {err}"),
            )
        })?;

        let raw_name = entry
            .name()
            .map_err(|err| {
                BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Invalid ZIP entry name at #{idx}: {err}"),
                )
            })?
            .into_owned();

        // Reject symlinks unconditionally (both via zip helper and explicit Unix mode bits).
        let unix_is_symlink = entry
            .unix_mode()
            .is_some_and(|mode| (mode & 0o170000) == 0o120000);
        if entry.is_symlink() || unix_is_symlink {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Symlink entry '{raw_name}' is forbidden in skin archives."),
            ));
        }

        // Validate path safety BEFORE ignoring directories or macOS junk.
        let normalized = normalize_archive_entry_path(&raw_name, entry.is_dir())?;
        if entry.is_dir() {
            continue;
        }
        if is_ignored_os_metadata_entry(&normalized) {
            continue;
        }

        if raw_entries.len() >= MAX_FILES_IN_PACKAGE {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Skin archive exceeds maximum file count ({MAX_FILES_IN_PACKAGE})."),
            ));
        }

        let per_file_limit = per_file_byte_limit(&normalized)?;
        let mut buf = Vec::new();
        let mut limited = (&mut entry).take((per_file_limit + 1) as u64);
        limited.read_to_end(&mut buf).map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Failed to decompress '{normalized}': {err}"),
            )
        })?;
        if buf.len() > per_file_limit {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "File '{normalized}' exceeds size limit ({} KiB).",
                    per_file_limit / 1024
                ),
            ));
        }

        total_bytes = total_bytes.saturating_add(buf.len());
        if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Skin archive exceeds total uncompressed limit of {} MiB.",
                    MAX_TOTAL_UNCOMPRESSED_BYTES / (1024 * 1024)
                ),
            ));
        }

        raw_entries.push((normalized, buf));
    }

    let files = unwrap_optional_single_root_folder(raw_entries)?;
    install_validated_files_sync(themes_dir, files)
}

fn collect_directory_package(root: &Path) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut files = BTreeMap::new();
    let mut total_bytes: usize = 0;
    walk_source_dir(root, root, &mut files, &mut total_bytes)?;
    Ok(files)
}

fn walk_source_dir(
    root: &Path,
    current: &Path,
    files: &mut BTreeMap<String, Vec<u8>>,
    total_bytes: &mut usize,
) -> Result<()> {
    let meta = fs::symlink_metadata(current).map_err(io_err)?;
    if meta.file_type().is_symlink() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Symlink '{}' is forbidden in skin packages.",
                current.display()
            ),
        ));
    }

    for entry in fs::read_dir(current).map_err(io_err)? {
        let entry = entry.map_err(io_err)?;
        let path = entry.path();
        let entry_meta = fs::symlink_metadata(&path).map_err(io_err)?;
        if entry_meta.file_type().is_symlink() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "Symlink '{}' is forbidden in skin packages.",
                    path.display()
                ),
            ));
        }
        let rel = path
            .strip_prefix(root)
            .map_err(|_| BraidError::new(BraidError::INVALID_PATH, "Path escaped package root."))?;
        let rel_str = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let normalized = normalize_archive_entry_path(&rel_str, entry_meta.is_dir())?;

        if entry_meta.is_dir() {
            if normalized == "__MACOSX" {
                continue;
            }
            walk_source_dir(root, &path, files, total_bytes)?;
            continue;
        }
        if is_ignored_os_metadata_entry(&normalized) {
            continue;
        }
        if files.len() >= MAX_FILES_IN_PACKAGE {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Skin directory exceeds maximum file count ({MAX_FILES_IN_PACKAGE})."),
            ));
        }

        let per_file_limit = per_file_byte_limit(&normalized)?;
        let buf = read_bounded_regular_file(&path, per_file_limit)?;
        *total_bytes = total_bytes.saturating_add(buf.len());
        if *total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Skin directory exceeds total uncompressed limit of {} MiB.",
                    MAX_TOTAL_UNCOMPRESSED_BYTES / (1024 * 1024)
                ),
            ));
        }
        if files.insert(normalized.clone(), buf).is_some() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Duplicate file entry '{normalized}' in skin package."),
            ));
        }
    }
    Ok(())
}

fn save_custom_skin_sync(themes_dir: &Path, input: SaveCustomSkinInput) -> Result<SkinSummary> {
    let skin_id = validate_skin_id(&input.manifest.id)?.to_owned();
    if is_builtin_skin_id(&skin_id) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Cannot overwrite built-in skin '{skin_id}'."),
        ));
    }

    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut total_bytes: usize = 0;

    // Optionally preserve existing validated assets when editing an installed skin (WP-122 studio).
    if input.preserve_existing_assets {
        let existing_skin_dir = themes_dir.join(&skin_id);
        for ext in PREVIEW_ASSET_EXTENSIONS {
            let rel = format!("preview.{ext}");
            let candidate = existing_skin_dir.join(&rel);
            if let Ok(meta) = fs::symlink_metadata(&candidate)
                && meta.is_file()
                && !meta.file_type().is_symlink()
            {
                let data = read_bounded_regular_file(&candidate, MAX_IMAGE_BYTES)?;
                total_bytes = total_bytes.saturating_add(data.len());
                if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                    return Err(BraidError::new(
                        BraidError::CONFLICT,
                        "Skin package exceeds total uncompressed limit of 25 MiB.",
                    ));
                }
                files.insert(rel, data);
            }
        }
        let existing_assets_dir = themes_dir.join(&skin_id).join("assets");
        if existing_assets_dir.is_dir() {
            let mut existing_paths = Vec::new();
            collect_installed_asset_paths(
                &themes_dir.join(&skin_id),
                &existing_assets_dir,
                &mut existing_paths,
            )?;
            for rel in existing_paths {
                let limit = per_file_byte_limit(&rel)?;
                let full = resolve_safe_child_path(&themes_dir.join(&skin_id), &rel)?;
                let data = read_bounded_regular_file(&full, limit)?;
                total_bytes = total_bytes.saturating_add(data.len());
                if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                    return Err(BraidError::new(
                        BraidError::CONFLICT,
                        "Skin package exceeds total uncompressed limit of 25 MiB.",
                    ));
                }
                files.insert(rel, data);
            }
        }
    }

    for asset in input.assets {
        let rel = validate_asset_relative_path(&asset.relative_path)?;
        let limit = per_file_byte_limit(&rel)?;
        let decoded = decode_base64_bounded(&asset.data_base64, limit)?;
        if let Some(old) = files.remove(&rel) {
            total_bytes = total_bytes.saturating_sub(old.len());
        }
        total_bytes = total_bytes.saturating_add(decoded.len());
        if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Skin package exceeds total uncompressed limit of 25 MiB.",
            ));
        }
        files.insert(rel, decoded);
    }

    let mut manifest = input.manifest;
    if let Some(css) = input.custom_css {
        let trimmed = css.trim();
        if !trimmed.is_empty() {
            if css.len() > MAX_SVG_CSS_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "custom.css exceeds 512 KiB limit.",
                ));
            }
            let css_rel = manifest
                .custom_css_path
                .clone()
                .unwrap_or_else(|| "custom.css".to_owned());
            let css_rel = validate_custom_css_rel_path(&css_rel)?;
            total_bytes = total_bytes.saturating_add(css.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            manifest.custom_css_path = Some(css_rel.clone());
            files.insert(css_rel, css.into_bytes());
        } else {
            manifest.custom_css_path = None;
        }
    } else if input.preserve_existing_assets
        && let Some(css_rel_raw) = manifest.custom_css_path.clone()
    {
        let css_rel = validate_custom_css_rel_path(&css_rel_raw)?;
        let existing_css = resolve_safe_child_path(&themes_dir.join(&skin_id), &css_rel)?;
        if existing_css.is_file() {
            let data = read_bounded_regular_file(&existing_css, MAX_SVG_CSS_BYTES)?;
            total_bytes = total_bytes.saturating_add(data.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            files.insert(css_rel, data);
        }
    }
    if let Some(effects_css) = input.effects_css {
        let trimmed = effects_css.trim();
        if !trimmed.is_empty() {
            if effects_css.len() > MAX_EFFECTS_CSS_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "effects.css exceeds 64 KiB limit.",
                ));
            }
            let css_rel = manifest
                .effects_css_path
                .clone()
                .unwrap_or_else(|| "effects.css".to_owned());
            let css_rel = validate_custom_css_rel_path(&css_rel)?;
            total_bytes = total_bytes.saturating_add(effects_css.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            manifest.effects_css_path = Some(css_rel.clone());
            files.insert(css_rel, effects_css.into_bytes());
        } else {
            manifest.effects_css_path = None;
        }
    } else if input.preserve_existing_assets
        && let Some(css_rel_raw) = manifest.effects_css_path.clone()
    {
        let css_rel = validate_custom_css_rel_path(&css_rel_raw)?;
        let existing_css = resolve_safe_child_path(&themes_dir.join(&skin_id), &css_rel)?;
        if existing_css.is_file() {
            let data = read_bounded_regular_file(&existing_css, MAX_EFFECTS_CSS_BYTES)?;
            total_bytes = total_bytes.saturating_add(data.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            files.insert(css_rel, data);
        }
    }

    if let Some(scene_html) = input.scene_html {
        let trimmed = scene_html.trim();
        if !trimmed.is_empty() {
            if scene_html.len() > MAX_SCENE_HTML_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "sceneSandbox HTML exceeds 256 KiB limit.",
                ));
            }
            let bg = manifest.background.get_or_insert_with(Default::default);
            let sb = bg.scene_sandbox.get_or_insert_with(|| SkinSceneSandbox {
                entry: DEFAULT_SCENE_HTML_PATH.to_owned(),
                fps_cap: None,
                speed: None,
                intensity: None,
                pointer: true,
                reduced_motion: SkinSceneLayerReducedMotion::Freeze,
            });
            let entry = validate_scene_html_rel_path(&sb.entry)?;
            total_bytes = total_bytes.saturating_add(scene_html.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            sb.entry = entry.clone();
            files.insert(entry, scene_html.into_bytes());
        } else if let Some(bg) = manifest.background.as_mut() {
            bg.scene_sandbox = None;
        }
    } else if input.preserve_existing_assets
        && let Some(entry_raw) = manifest
            .background
            .as_ref()
            .and_then(|bg| bg.scene_sandbox.as_ref())
            .map(|sb| sb.entry.clone())
    {
        let entry = validate_scene_html_rel_path(&entry_raw)?;
        let existing_scene = resolve_safe_child_path(&themes_dir.join(&skin_id), &entry)?;
        if existing_scene.is_file() {
            let data = read_bounded_regular_file(&existing_scene, MAX_SCENE_HTML_BYTES)?;
            total_bytes = total_bytes.saturating_add(data.len());
            if total_bytes > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Skin package exceeds total uncompressed limit of 25 MiB.",
                ));
            }
            files.insert(entry, data);
        }
    }

    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    files.insert("manifest.json".to_owned(), manifest_bytes);

    install_validated_files_sync(themes_dir, files)
}

fn install_validated_files_sync(
    themes_dir: &Path,
    mut raw_files: BTreeMap<String, Vec<u8>>,
) -> Result<SkinSummary> {
    if raw_files.len() > MAX_FILES_IN_PACKAGE {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Skin package exceeds maximum file count ({MAX_FILES_IN_PACKAGE})."),
        ));
    }

    let manifest_bytes = raw_files.remove("manifest.json").ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            "Skin package is missing required manifest.json.",
        )
    })?;
    if manifest_bytes.len() > MAX_SVG_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "manifest.json exceeds 512 KiB limit.",
        ));
    }

    let parsed_manifest =
        parse_skin_manifest_bytes(&manifest_bytes, "Failed to parse manifest.json")?;

    let skin_id = validate_skin_id(&parsed_manifest.id)?.to_owned();
    if is_builtin_skin_id(&skin_id) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Skin ID '{skin_id}' is reserved for a built-in preset."),
        ));
    }

    // Extract optional custom CSS and safe effects CSS paths before processing asset files.
    let declared_css_path = match parsed_manifest.custom_css_path.as_deref() {
        Some(raw_css) => Some(validate_custom_css_rel_path(raw_css)?),
        None => None,
    };
    let declared_effects_css_path = match parsed_manifest.effects_css_path.as_deref() {
        Some(raw_css) => Some(validate_custom_css_rel_path(raw_css)?),
        None => None,
    };
    let declared_scene_html_path = match parsed_manifest
        .background
        .as_ref()
        .and_then(|bg| bg.scene_sandbox.as_ref())
        .map(|sb| sb.entry.as_str())
    {
        Some(raw_scene) => Some(validate_scene_html_rel_path(raw_scene)?),
        None => None,
    };
    if let (Some(c), Some(e)) = (
        declared_css_path.as_deref(),
        declared_effects_css_path.as_deref(),
    ) && c.eq_ignore_ascii_case(e)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "customCssPath and effectsCssPath must reference distinct files.",
        ));
    }

    let mut validated_assets: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut custom_css_text: Option<(String, String)> = None;
    let mut effects_css_text: Option<(String, String)> = None;
    let mut scene_html_text: Option<(String, String)> = None;

    for (rel_path, bytes) in raw_files {
        if rel_path == INTERNAL_META_FILENAME {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Reserved internal metadata file is not allowed inside skin packages.",
            ));
        }

        if declared_css_path.as_deref() == Some(rel_path.as_str())
            || (declared_css_path.is_none() && rel_path == "custom.css")
        {
            if bytes.len() > MAX_SVG_CSS_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "custom.css exceeds 512 KiB limit.",
                ));
            }
            let text = String::from_utf8(bytes).map_err(|_| {
                BraidError::new(BraidError::INVALID_PATH, "custom.css must be valid UTF-8.")
            })?;
            custom_css_text = Some((rel_path, text));
            continue;
        }

        if declared_effects_css_path.as_deref() == Some(rel_path.as_str())
            || (declared_effects_css_path.is_none() && rel_path == "effects.css")
        {
            if bytes.len() > MAX_EFFECTS_CSS_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "effects.css exceeds 64 KiB limit.",
                ));
            }
            let text = String::from_utf8(bytes).map_err(|_| {
                BraidError::new(BraidError::INVALID_PATH, "effects.css must be valid UTF-8.")
            })?;
            effects_css_text = Some((rel_path, text));
            continue;
        }

        if declared_scene_html_path.as_deref() == Some(rel_path.as_str()) {
            if bytes.len() > MAX_SCENE_HTML_BYTES {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "sceneSandbox HTML exceeds 256 KiB limit.",
                ));
            }
            let text = String::from_utf8(bytes).map_err(|_| {
                BraidError::new(
                    BraidError::INVALID_PATH,
                    "sceneSandbox HTML must be valid UTF-8.",
                )
            })?;
            scene_html_text = Some((rel_path, text));
            continue;
        }

        if is_root_preview_path(&rel_path) {
            let ext = file_extension_lower(&rel_path).ok_or_else(|| {
                BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Unsupported preview asset '{rel_path}'."),
                )
            })?;
            let cleaned = validate_preview_or_image_asset(&ext, bytes, &rel_path)?;
            validated_assets.insert(rel_path, cleaned);
            continue;
        }

        // Every remaining file MUST be a strictly allowed media/font/SVG asset under `assets/`.
        let valid_rel = validate_asset_relative_path(&rel_path)?;
        let ext = file_extension_lower(&valid_rel).ok_or_else(|| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Unsupported asset file '{valid_rel}'."),
            )
        })?;
        let kind = AssetKind::from_ext(&ext).ok_or_else(|| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Disallowed file type in skin package: '{valid_rel}'."),
            )
        })?;
        if bytes.len() > kind.max_bytes() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Asset '{valid_rel}' exceeds size limit."),
            ));
        }

        let cleaned_bytes = match kind {
            AssetKind::Svg => {
                let raw_svg = String::from_utf8(bytes).map_err(|_| {
                    BraidError::new(
                        BraidError::INVALID_PATH,
                        format!("SVG asset '{valid_rel}' must be valid UTF-8."),
                    )
                })?;
                sanitize_svg(&raw_svg)?.into_bytes()
            }
            AssetKind::Image | AssetKind::Video | AssetKind::Font => {
                validate_binary_magic(&ext, &bytes, &valid_rel)?;
                bytes
            }
        };

        validated_assets.insert(valid_rel, cleaned_bytes);
    }

    let asset_set: HashSet<String> = validated_assets.keys().cloned().collect();
    let mut normalized_manifest = parsed_manifest;
    if custom_css_text.is_some() && normalized_manifest.custom_css_path.is_none() {
        normalized_manifest.custom_css_path = Some("custom.css".to_owned());
    } else if let Some(expected_css) = declared_css_path.as_deref()
        && custom_css_text
            .as_ref()
            .is_none_or(|(p, _)| p != expected_css)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Manifest declares customCssPath '{expected_css}', but file is missing."),
        ));
    }

    if effects_css_text.is_some() && normalized_manifest.effects_css_path.is_none() {
        normalized_manifest.effects_css_path = Some("effects.css".to_owned());
    } else if let Some(expected_effects) = declared_effects_css_path.as_deref()
        && effects_css_text
            .as_ref()
            .is_none_or(|(p, _)| p != expected_effects)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Manifest declares effectsCssPath '{expected_effects}', but file is missing."),
        ));
    }

    if let Some(expected_scene) = declared_scene_html_path.as_deref()
        && scene_html_text
            .as_ref()
            .is_none_or(|(p, _)| p != expected_scene)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Manifest declares background.sceneSandbox.entry '{expected_scene}', but file is missing."
            ),
        ));
    }

    let (manifest, contrast_warnings) =
        validate_and_normalize_manifest(normalized_manifest, &asset_set)?;

    if let Some((_, ref css)) = custom_css_text {
        validate_custom_css(css, &asset_set)?;
    }
    if let Some((_, ref css)) = effects_css_text {
        validate_effects_css(css, &asset_set)?;
    }
    if let Some((_, ref html)) = scene_html_text {
        validate_scene_html(html)?;
    }

    let normalized_manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;

    // Compute deterministic package SHA-256 across normalized manifest, CSS, sandbox HTML, and sanitized assets.
    let mut hasher = Sha256::new();
    hasher.update(b"manifest.json\0");
    hasher.update(&normalized_manifest_bytes);
    if let Some((ref css_rel, ref css)) = custom_css_text {
        hasher.update(css_rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(css.as_bytes());
    }
    if let Some((ref css_rel, ref css)) = effects_css_text {
        hasher.update(css_rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(css.as_bytes());
    }
    if let Some((ref scene_rel, ref html)) = scene_html_text {
        hasher.update(scene_rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(html.as_bytes());
    }
    for (rel, data) in &validated_assets {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(data);
    }
    let sha256 = hex_lower(&hasher.finalize());
    let installed_at = now_ms();

    // Atomic staged installation into `$BRAID_DATA_DIR/themes/<id>/`.
    fs::create_dir_all(themes_dir).map_err(io_err)?;
    let staging = StagingDir::create(themes_dir)?;

    fs::write(
        staging.path().join("manifest.json"),
        &normalized_manifest_bytes,
    )
    .map_err(io_err)?;
    if let Some((ref css_rel, ref css)) = custom_css_text {
        let target = staging.path().join(css_rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        fs::write(target, css.as_bytes()).map_err(io_err)?;
    }
    if let Some((ref css_rel, ref css)) = effects_css_text {
        let target = staging.path().join(css_rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        fs::write(target, css.as_bytes()).map_err(io_err)?;
    }
    if let Some((ref scene_rel, ref html)) = scene_html_text {
        let target = staging.path().join(scene_rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        fs::write(target, html.as_bytes()).map_err(io_err)?;
    }
    for (rel, data) in &validated_assets {
        let target = staging.path().join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        fs::write(target, data).map_err(io_err)?;
    }

    let meta = InstalledSkinMeta {
        installed_at,
        sha256: sha256.clone(),
    };
    let meta_bytes = serde_json::to_vec_pretty(&meta)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    fs::write(staging.path().join(INTERNAL_META_FILENAME), meta_bytes).map_err(io_err)?;

    let final_dir = themes_dir.join(&skin_id);
    let backup_dir = if final_dir.exists() {
        let backup = themes_dir.join(format!(".backup-{}-{}", skin_id, Ulid::generate()));
        fs::rename(&final_dir, &backup).map_err(io_err)?;
        Some(backup)
    } else {
        None
    };

    if let Err(err) = staging.commit(&final_dir) {
        if let Some(backup) = backup_dir {
            let _ = fs::rename(backup, &final_dir);
        }
        return Err(err);
    }

    if let Some(backup) = backup_dir {
        let _ = fs::remove_dir_all(backup);
    }

    let preview_asset = select_preview_asset(&manifest, &asset_set);
    Ok(build_skin_summary(
        &manifest,
        SkinSummaryMeta {
            builtin: false,
            has_custom_css: custom_css_text.is_some(),
            has_effects_css: effects_css_text.is_some(),
            has_scene_sandbox: scene_html_text.is_some(),
            warnings: &contrast_warnings,
            installed_at: Some(installed_at),
            sha256: Some(sha256),
            preview_asset,
        },
    ))
}

fn export_skin_sync(themes_dir: &Path, skin_id: &str, dest_path: &Path) -> Result<String> {
    let detail = get_skin_sync(themes_dir, skin_id)?;

    let final_path = if dest_path.is_dir() {
        dest_path.join(format!("{skin_id}.braid-skin"))
    } else {
        dest_path.to_path_buf()
    };

    if let Some(parent) = final_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(io_err)?;
    }

    let file = fs::File::create(&final_path).map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!(
                "Failed to create export file '{}': {err}",
                final_path.display()
            ),
        )
    })?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let manifest_bytes = serde_json::to_vec_pretty(&detail.manifest)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    zip.start_file("manifest.json", options)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    zip.write_all(&manifest_bytes).map_err(io_err)?;

    if let Some(css) = &detail.custom_css {
        let css_rel = detail
            .manifest
            .custom_css_path
            .as_deref()
            .unwrap_or("custom.css");
        let css_rel = validate_custom_css_rel_path(css_rel)?;
        zip.start_file(&css_rel, options)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        zip.write_all(css.as_bytes()).map_err(io_err)?;
    }

    if let Some(effects_css) = &detail.effects_css {
        let css_rel = detail
            .manifest
            .effects_css_path
            .as_deref()
            .unwrap_or("effects.css");
        let css_rel = validate_custom_css_rel_path(css_rel)?;
        zip.start_file(&css_rel, options)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        zip.write_all(effects_css.as_bytes()).map_err(io_err)?;
    }

    if let Some(scene_html) = &detail.scene_html {
        let scene_rel = detail
            .manifest
            .background
            .as_ref()
            .and_then(|bg| bg.scene_sandbox.as_ref())
            .map(|sb| sb.entry.as_str())
            .unwrap_or(DEFAULT_SCENE_HTML_PATH);
        let scene_rel = validate_scene_html_rel_path(scene_rel)?;
        zip.start_file(&scene_rel, options)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        zip.write_all(scene_html.as_bytes()).map_err(io_err)?;
    }

    if !detail.summary.builtin {
        let skin_dir = themes_dir.join(skin_id);
        for rel in &detail.asset_files {
            let full = resolve_safe_child_path(&skin_dir, rel)?;
            let limit = per_file_byte_limit(rel)?;
            let data = read_bounded_regular_file(&full, limit)?;
            zip.start_file(rel, options)
                .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
            zip.write_all(&data).map_err(io_err)?;
        }
    }

    zip.finish()
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;

    Ok(final_path.to_string_lossy().into_owned())
}

fn read_skin_asset_sync(
    themes_dir: &Path,
    skin_id: &str,
    relative_path: &str,
) -> Result<SkinAssetData> {
    if is_builtin_skin_id(skin_id) {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("Built-in skin '{skin_id}' does not bundle external asset files."),
        ));
    }

    let skin_dir = themes_dir.join(skin_id);
    if !skin_dir.is_dir() {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("Skin '{skin_id}' is not installed."),
        ));
    }

    let full_path = resolve_safe_child_path(&skin_dir, relative_path)?;
    let ext = file_extension_lower(relative_path).ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Unsupported asset path '{relative_path}'."),
        )
    })?;
    let kind = AssetKind::from_ext(&ext).ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Disallowed asset extension in '{relative_path}'."),
        )
    })?;
    let mime_type = mime_for_ext(&ext)
        .ok_or_else(|| BraidError::new(BraidError::INVALID_PATH, "Unsupported asset MIME type."))?
        .to_owned();

    let mut bytes = read_bounded_regular_file(&full_path, kind.max_bytes())?;
    if kind == AssetKind::Svg {
        let raw_svg = String::from_utf8(bytes).map_err(|_| {
            BraidError::new(BraidError::INVALID_PATH, "SVG asset must be valid UTF-8.")
        })?;
        bytes = sanitize_svg(&raw_svg)?.into_bytes();
    } else {
        validate_binary_magic(&ext, &bytes, relative_path)?;
    }

    let size = bytes.len() as u64;
    let data_base64 = BASE64_STANDARD.encode(&bytes);
    Ok(SkinAssetData {
        relative_path: relative_path.to_owned(),
        mime_type,
        data_base64,
        size,
    })
}

// -----------------------------------------------------------------------------
// Path, Staging & Binary Validation Helpers
// -----------------------------------------------------------------------------

struct StagingDir {
    path: PathBuf,
    committed: bool,
}

impl StagingDir {
    fn create(parent: &Path) -> Result<Self> {
        let path = parent.join(format!(".staging-{}", Ulid::generate()));
        fs::create_dir_all(&path).map_err(io_err)?;
        Ok(Self {
            path,
            committed: false,
        })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn commit(mut self, dest: &Path) -> Result<()> {
        fs::rename(&self.path, dest).map_err(io_err)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn read_bounded_regular_file(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("File '{}' not found.", path.display()),
            )
        } else {
            io_err(err)
        }
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Path '{}' must be a regular non-symlink file.",
                path.display()
            ),
        ));
    }
    if meta.len() > limit as u64 {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "File '{}' exceeds size limit ({} KiB).",
                path.display(),
                limit / 1024
            ),
        ));
    }
    let file = fs::File::open(path).map_err(io_err)?;
    let mut buf = Vec::with_capacity(meta.len().min(limit as u64) as usize);
    file.take((limit + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(io_err)?;
    if buf.len() > limit {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("File '{}' exceeds size limit.", path.display()),
        ));
    }
    Ok(buf)
}

fn resolve_safe_child_path(root: &Path, normalized_rel: &str) -> Result<PathBuf> {
    let canonical_root = fs::canonicalize(root).map_err(io_err)?;
    let mut current = canonical_root.clone();
    for segment in normalized_rel.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Unsafe relative path '{normalized_rel}'."),
            ));
        }
        current.push(segment);
        let meta = fs::symlink_metadata(&current).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Asset '{normalized_rel}' does not exist."),
                )
            } else {
                io_err(err)
            }
        })?;
        if meta.file_type().is_symlink() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Symlink component rejected in '{normalized_rel}'."),
            ));
        }
    }
    let canonical_target = fs::canonicalize(&current).map_err(io_err)?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Path '{normalized_rel}' escaped skin directory."),
        ));
    }
    Ok(canonical_target)
}

fn normalize_archive_entry_path(raw: &str, is_dir: bool) -> Result<String> {
    if raw.is_empty() || raw.contains('\0') || raw.chars().any(char::is_control) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin entry path contains empty or control characters.",
        ));
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Absolute path '{raw}' is forbidden in skin packages."),
        ));
    }
    let replaced = raw.replace('\\', "/");
    let trimmed = if is_dir {
        replaced.trim_end_matches('/')
    } else {
        replaced.as_str()
    };
    if trimmed.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid empty path '{raw}' in skin package."),
        ));
    }

    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains(':') {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Unsafe path traversal or drive prefix in '{raw}'."),
            ));
        }
        if is_windows_reserved_name(seg) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Reserved filename '{seg}' is forbidden in skin packages."),
            ));
        }
        segments.push(seg);
    }

    // Secondary check using std::path::Path components.
    for comp in Path::new(trimmed).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Unsafe path component in '{raw}'."),
            ));
        }
    }

    Ok(segments.join("/"))
}

fn is_windows_reserved_name(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn is_ignored_os_metadata_entry(normalized: &str) -> bool {
    normalized.starts_with("__MACOSX/")
        || normalized == ".DS_Store"
        || normalized.ends_with("/.DS_Store")
        || normalized == "Thumbs.db"
        || normalized.ends_with("/Thumbs.db")
}

fn unwrap_optional_single_root_folder(
    entries: Vec<(String, Vec<u8>)>,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let has_root_manifest = entries.iter().any(|(p, _)| p == "manifest.json");
    let strip_prefix: Option<String> = if has_root_manifest {
        None
    } else {
        let mut prefixes: HashSet<&str> = HashSet::new();
        for (path, _) in &entries {
            if let Some((first, _)) = path.split_once('/') {
                prefixes.insert(first);
            } else {
                prefixes.clear();
                break;
            }
        }
        if prefixes.len() == 1 {
            let prefix = prefixes.into_iter().next().unwrap();
            let candidate = format!("{prefix}/manifest.json");
            if entries.iter().any(|(p, _)| p == &candidate) {
                Some(format!("{prefix}/"))
            } else {
                None
            }
        } else {
            None
        }
    };

    let mut out = BTreeMap::new();
    for (path, data) in entries {
        let final_path = match &strip_prefix {
            Some(prefix) => path.strip_prefix(prefix).unwrap_or(&path).to_owned(),
            None => path,
        };
        if out.insert(final_path.clone(), data).is_some() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Duplicate file '{final_path}' in skin archive."),
            ));
        }
    }
    Ok(out)
}

fn file_extension_lower(path: &str) -> Option<String> {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
}

fn is_allowed_archive_scene_html_path(normalized_rel: &str) -> bool {
    if validate_scene_html_rel_path(normalized_rel).is_ok() {
        return true;
    }
    // Support single-root wrapped archives (`<root>/scene/<file>.html`) before
    // `unwrap_optional_single_root_folder` strips `<root>/` (B12).
    if let Some((first, rest)) = normalized_rel.split_once('/')
        && !first.is_empty()
        && validate_scene_html_rel_path(rest).is_ok()
    {
        return true;
    }
    false
}

fn per_file_byte_limit(normalized_rel: &str) -> Result<usize> {
    let ext = file_extension_lower(normalized_rel).ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("File '{normalized_rel}' has no allowed extension."),
        )
    })?;
    if ext == "json" || ext == "css" {
        return Ok(MAX_SVG_CSS_BYTES);
    }
    if ext == "html" && is_allowed_archive_scene_html_path(normalized_rel) {
        return Ok(MAX_SCENE_HTML_BYTES);
    }
    if let Some(kind) = AssetKind::from_ext(&ext) {
        return Ok(kind.max_bytes());
    }
    Err(BraidError::new(
        BraidError::INVALID_PATH,
        format!("Forbidden file extension in skin package: '{normalized_rel}'."),
    ))
}

/// Validates that a relative asset path stays strictly under `assets/` with an allowed extension.
pub fn validate_asset_relative_path(raw: &str) -> Result<String> {
    let normalized = normalize_archive_entry_path(raw.trim(), false)?;
    if !normalized.starts_with("assets/") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Skin asset path '{raw}' must reside under 'assets/'."),
        ));
    }
    let ext = file_extension_lower(&normalized).ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Skin asset '{raw}' is missing an allowed extension."),
        )
    })?;
    if AssetKind::from_ext(&ext).is_none() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Unsupported skin asset extension '.{ext}' in '{raw}'."),
        ));
    }
    Ok(normalized)
}

fn validate_custom_css_rel_path(raw: &str) -> Result<String> {
    let normalized = normalize_archive_entry_path(raw.trim(), false)?;
    if file_extension_lower(&normalized).as_deref() != Some("css") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("customCssPath '{raw}' must end with '.css'."),
        ));
    }
    Ok(normalized)
}

const PREVIEW_ASSET_EXTENSIONS: &[&str] = &["webp", "png", "jpg", "jpeg", "gif", "svg"];

/// Root-level optional package preview asset (`preview.webp`, `preview.png`, ...).
fn is_root_preview_path(path: &str) -> bool {
    let Some((stem, ext)) = path.rsplit_once('.') else {
        return false;
    };
    stem.eq_ignore_ascii_case("preview")
        && matches!(
            ext.to_ascii_lowercase().as_str(),
            "webp" | "png" | "jpg" | "jpeg" | "gif" | "svg"
        )
}

fn validate_preview_or_image_asset(ext: &str, bytes: Vec<u8>, rel: &str) -> Result<Vec<u8>> {
    let kind = AssetKind::from_ext(ext).ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Unsupported preview asset type '{rel}'."),
        )
    })?;
    if kind != AssetKind::Image && kind != AssetKind::Svg {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Preview asset '{rel}' must be an image."),
        ));
    }
    if bytes.len() > kind.max_bytes() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Asset '{rel}' exceeds size limit."),
        ));
    }
    match kind {
        AssetKind::Svg => {
            let raw_svg = String::from_utf8(bytes).map_err(|_| {
                BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("SVG asset '{rel}' must be valid UTF-8."),
                )
            })?;
            Ok(sanitize_svg(&raw_svg)?.into_bytes())
        }
        AssetKind::Image => {
            validate_binary_magic(ext, &bytes, rel)?;
            Ok(bytes)
        }
        AssetKind::Font | AssetKind::Video => Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Preview asset '{rel}' must be an image."),
        )),
    }
}

fn select_preview_asset(
    manifest: &SkinManifest,
    available_files: &HashSet<String>,
) -> Option<String> {
    if let Some(bg) = manifest.background.as_ref() {
        for layer in [
            bg.app.as_ref(),
            bg.conversation.as_ref(),
            bg.sidebar.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(poster) = layer.poster_asset.as_ref() {
                return Some(poster.clone());
            }
            if !is_video_asset_path(&layer.asset) {
                return Some(layer.asset.clone());
            }
        }
    }
    for ext in PREVIEW_ASSET_EXTENSIONS {
        let root = format!("preview.{ext}");
        if available_files.contains(&root) {
            return Some(root);
        }
        let nested = format!("assets/preview.{ext}");
        if available_files.contains(&nested) {
            return Some(nested);
        }
    }
    None
}

fn validate_binary_magic(ext: &str, bytes: &[u8], rel: &str) -> Result<()> {
    let ok = match ext {
        "png" => bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n",
        "jpg" | "jpeg" => bytes.len() >= 3 && &bytes[..3] == b"\xff\xd8\xff",
        "webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "avif" => bytes.len() >= 12 && &bytes[4..8] == b"ftyp",
        "gif" => bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a"),
        "webm" => bytes.len() >= 4 && &bytes[..4] == b"\x1a\x45\xdf\xa3",
        "mp4" => bytes.len() >= 12 && &bytes[4..8] == b"ftyp",
        "woff2" => bytes.len() >= 4 && &bytes[..4] == b"wOF2",
        "ttf" => {
            bytes.len() >= 4
                && (&bytes[..4] == b"\x00\x01\x00\x00"
                    || &bytes[..4] == b"true"
                    || &bytes[..4] == b"ttcf")
        }
        "otf" => bytes.len() >= 4 && &bytes[..4] == b"OTTO",
        _ => false,
    };
    if !ok {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Asset '{rel}' does not match expected '{ext}' file signature."),
        ));
    }
    Ok(())
}

fn decode_base64_bounded(input: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let cleaned: String = input.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Base64 asset payload is empty.",
        ));
    }
    let estimated = (cleaned.len() / 4).saturating_mul(3);
    if estimated > max_bytes.saturating_add(3) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Asset exceeds maximum size limit ({} KiB).",
                max_bytes / 1024
            ),
        ));
    }
    let decoded = BASE64_STANDARD.decode(&cleaned).map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid Base64 asset payload: {err}"),
        )
    })?;
    if decoded.len() > max_bytes {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Asset exceeds maximum size limit ({} KiB).",
                max_bytes / 1024
            ),
        ));
    }
    Ok(decoded)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

// -----------------------------------------------------------------------------
// Manifest, Token & CSS Security Validation
// -----------------------------------------------------------------------------

/// Preprocesses raw `manifest.json` JSON before typed deserialization so unknown future enum
/// variants degrade gracefully with `tracing::warn!` instead of rejecting the entire skin package.
///
/// Security checks (`schemaVersion`, path traversal, symlink defense, `custom.css` validation,
/// SVG sanitization, file size limits, and WCAG contrast inspection) remain strictly enforced.
fn downgrade_unknown_future_manifest_enums(value: &mut serde_json::Value) {
    let Some(root) = value.as_object_mut() else {
        return;
    };
    let skin_id = root
        .get("id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("<unknown>")
        .to_owned();

    if let Some(bg) = root
        .get_mut("background")
        .and_then(serde_json::Value::as_object_mut)
    {
        for layer_name in ["app", "sidebar", "conversation"] {
            if let Some(layer) = bg
                .get_mut(layer_name)
                .and_then(serde_json::Value::as_object_mut)
                && let Some(fit_str) = layer
                    .get("fit")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                && serde_json::from_value::<SkinBackgroundFit>(serde_json::Value::String(
                    fit_str.clone(),
                ))
                .is_err()
            {
                warn!(
                    skin_id = %skin_id,
                    layer = layer_name,
                    fit = %fit_str,
                    "Downgrading unknown future background.fit value to default"
                );
                layer.remove("fit");
            }
        }

        let unknown_motion_kind = bg
            .get("motion")
            .and_then(serde_json::Value::as_object)
            .and_then(|motion| motion.get("kind"))
            .and_then(serde_json::Value::as_str)
            .filter(|kind| {
                serde_json::from_value::<SkinBackgroundMotionKind>(serde_json::Value::String(
                    (*kind).to_owned(),
                ))
                .is_err()
            })
            .map(str::to_owned);
        if let Some(kind) = unknown_motion_kind {
            warn!(
                skin_id = %skin_id,
                motion_kind = %kind,
                "Downgrading unknown future background.motion.kind by removing motion layer"
            );
            bg.remove("motion");
        }

        if let Some(scene_effects) = bg
            .get_mut("sceneEffects")
            .and_then(serde_json::Value::as_array_mut)
        {
            scene_effects.retain(|item| {
                let unknown_kind = item
                    .as_object()
                    .and_then(|obj| obj.get("kind"))
                    .and_then(serde_json::Value::as_str)
                    .filter(|kind| {
                        serde_json::from_value::<SkinSceneEffectKind>(serde_json::Value::String(
                            (*kind).to_owned(),
                        ))
                        .is_err()
                    });
                if let Some(kind) = unknown_kind {
                    warn!(
                        skin_id = %skin_id,
                        scene_effect_kind = %kind,
                        "Skipping unknown future background.sceneEffects[].kind"
                    );
                    false
                } else {
                    true
                }
            });
        }

        if let Some(scene_layers) = bg
            .get_mut("sceneLayers")
            .and_then(serde_json::Value::as_array_mut)
        {
            scene_layers.retain(|item| {
                let Some(obj) = item.as_object() else {
                    return true;
                };
                if let Some(blend) = obj
                    .get("blendMode")
                    .and_then(serde_json::Value::as_str)
                    .filter(|val| {
                        serde_json::from_value::<SkinSceneLayerBlendMode>(
                            serde_json::Value::String((*val).to_owned()),
                        )
                        .is_err()
                    })
                {
                    warn!(
                        skin_id = %skin_id,
                        blend_mode = %blend,
                        "Skipping unknown future background.sceneLayers[].blendMode"
                    );
                    return false;
                }
                if let Some(theme) =
                    obj.get("theme")
                        .and_then(serde_json::Value::as_str)
                        .filter(|val| {
                            serde_json::from_value::<SkinSceneLayerTheme>(
                                serde_json::Value::String((*val).to_owned()),
                            )
                            .is_err()
                        })
                {
                    warn!(
                        skin_id = %skin_id,
                        layer_theme = %theme,
                        "Skipping unknown future background.sceneLayers[].theme"
                    );
                    return false;
                }
                if let Some(motion) = obj.get("motion").and_then(serde_json::Value::as_object) {
                    if let Some(kind) = motion
                        .get("kind")
                        .and_then(serde_json::Value::as_str)
                        .filter(|val| {
                            serde_json::from_value::<SkinSceneLayerMotionKind>(
                                serde_json::Value::String((*val).to_owned()),
                            )
                            .is_err()
                        })
                    {
                        warn!(
                            skin_id = %skin_id,
                            motion_kind = %kind,
                            "Skipping unknown future background.sceneLayers[].motion.kind"
                        );
                        return false;
                    }
                    if let Some(reduced) = motion
                        .get("reducedMotion")
                        .and_then(serde_json::Value::as_str)
                        .filter(|val| {
                            serde_json::from_value::<SkinSceneLayerReducedMotion>(
                                serde_json::Value::String((*val).to_owned()),
                            )
                            .is_err()
                        })
                    {
                        warn!(
                            skin_id = %skin_id,
                            reduced_motion = %reduced,
                            "Skipping unknown future background.sceneLayers[].motion.reducedMotion"
                        );
                        return false;
                    }
                }
                true
            });
        }

        if let Some(sandbox) = bg
            .get_mut("sceneSandbox")
            .and_then(serde_json::Value::as_object_mut)
            && let Some(reduced) = sandbox
                .get("reducedMotion")
                .and_then(serde_json::Value::as_str)
                .filter(|val| {
                    serde_json::from_value::<SkinSceneLayerReducedMotion>(
                        serde_json::Value::String((*val).to_owned()),
                    )
                    .is_err()
                })
                .map(str::to_owned)
        {
            warn!(
                skin_id = %skin_id,
                reduced_motion = %reduced,
                "Downgrading unknown future background.sceneSandbox.reducedMotion to default"
            );
            sandbox.remove("reducedMotion");
        }
    }

    if let Some(icons) = root
        .get_mut("icons")
        .and_then(serde_json::Value::as_object_mut)
    {
        let unknown_slots: Vec<String> = icons
            .keys()
            .filter(|key| {
                serde_json::from_value::<SkinIconSlot>(serde_json::Value::String((*key).clone()))
                    .is_err()
            })
            .cloned()
            .collect();
        for slot in unknown_slots {
            warn!(
                skin_id = %skin_id,
                icon_slot = %slot,
                "Ignoring unknown future icon slot in skin manifest"
            );
            icons.remove(&slot);
        }
    }

    if let Some(effects) = root
        .get_mut("effects")
        .and_then(serde_json::Value::as_object_mut)
    {
        let mut stripped = false;
        if let Some(raw) = effects
            .get("runningEffect")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinRunningEffect>(serde_json::Value::String(raw.clone()))
                .is_err()
        {
            warn!(
                skin_id = %skin_id,
                running_effect = %raw,
                "Downgrading unknown future effects.runningEffect to default"
            );
            effects.remove("runningEffect");
            stripped = true;
        }
        if let Some(raw) = effects
            .get("dockStyle")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinDockStyle>(serde_json::Value::String(raw.clone()))
                .is_err()
        {
            warn!(
                skin_id = %skin_id,
                dock_style = %raw,
                "Downgrading unknown future effects.dockStyle to default"
            );
            effects.remove("dockStyle");
            stripped = true;
        }
        if let Some(raw) = effects
            .get("folderStyle")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinFolderStyle>(serde_json::Value::String(raw.clone()))
                .is_err()
        {
            warn!(
                skin_id = %skin_id,
                folder_style = %raw,
                "Downgrading unknown future effects.folderStyle to default"
            );
            effects.remove("folderStyle");
            stripped = true;
        }
        if let Some(raw) = effects
            .get("projectRunningEffect")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinProjectRunningEffect>(serde_json::Value::String(
                raw.clone(),
            ))
            .is_err()
        {
            warn!(
                skin_id = %skin_id,
                project_running_effect = %raw,
                "Downgrading unknown future effects.projectRunningEffect to default"
            );
            effects.remove("projectRunningEffect");
            stripped = true;
        }
        if let Some(raw) = effects
            .get("composerStyle")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinComposerStyle>(serde_json::Value::String(raw.clone()))
                .is_err()
        {
            warn!(
                skin_id = %skin_id,
                composer_style = %raw,
                "Downgrading unknown future effects.composerStyle to default"
            );
            effects.remove("composerStyle");
            stripped = true;
        }
        if let Some(raw) = effects
            .get("composerEffect")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            && serde_json::from_value::<SkinComposerEffect>(serde_json::Value::String(raw.clone()))
                .is_err()
        {
            warn!(
                skin_id = %skin_id,
                composer_effect = %raw,
                "Downgrading unknown future effects.composerEffect to default"
            );
            effects.remove("composerEffect");
            stripped = true;
        }
        if stripped && effects.is_empty() {
            root.remove("effects");
        }
    }
}

fn parse_skin_manifest_bytes(raw: &[u8], context: &str) -> Result<SkinManifest> {
    let mut value: serde_json::Value = serde_json::from_slice(raw)
        .map_err(|err| BraidError::new(BraidError::INVALID_PATH, format!("{context}: {err}")))?;
    downgrade_unknown_future_manifest_enums(&mut value);
    serde_json::from_value(value)
        .map_err(|err| BraidError::new(BraidError::INVALID_PATH, format!("{context}: {err}")))
}

fn validate_and_normalize_manifest(
    mut manifest: SkinManifest,
    available_assets: &HashSet<String>,
) -> Result<(SkinManifest, Vec<SkinContrastWarning>)> {
    if manifest.schema_version != 1 {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Unsupported skin schemaVersion {} (expected 1).",
                manifest.schema_version
            ),
        ));
    }
    validate_skin_id(&manifest.id)?;

    manifest.name = sanitize_metadata_text(&manifest.name, 80)?;
    if manifest.name.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin manifest name must not be empty.",
        ));
    }
    manifest.version = sanitize_metadata_text(&manifest.version, 32)?;
    if manifest.version.is_empty() {
        manifest.version = "1.0.0".to_owned();
    }
    manifest.author = manifest
        .author
        .take()
        .map(|v| sanitize_metadata_text(&v, 80))
        .transpose()?
        .filter(|v| !v.is_empty());
    manifest.description = manifest
        .description
        .take()
        .map(|v| sanitize_metadata_text(&v, 240))
        .transpose()?
        .filter(|v| !v.is_empty());

    let mut clean_tags = Vec::new();
    for tag in manifest.tags.drain(..) {
        let cleaned = sanitize_metadata_text(&tag, 32)?;
        if !cleaned.is_empty() && clean_tags.len() < 12 && !clean_tags.contains(&cleaned) {
            clean_tags.push(cleaned);
        }
    }
    manifest.tags = clean_tags;

    // Validate & filter dark/light token maps against whitelist.
    if manifest.variants.dark.is_none() && manifest.variants.light.is_none() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin manifest must declare at least one variant (variants.dark or variants.light).",
        ));
    }

    if let Some(dark) = manifest.variants.dark.take() {
        manifest.variants.dark = Some(validate_and_filter_token_map(dark, "dark")?);
    }
    if let Some(light) = manifest.variants.light.take() {
        manifest.variants.light = Some(validate_and_filter_token_map(light, "light")?);
    }

    // Validate Shiki code themes against safe built-in allowlist.
    if let Some(mut code_theme) = manifest.code_theme.take() {
        code_theme.dark = validate_optional_shiki_theme(code_theme.dark)?;
        code_theme.light = validate_optional_shiki_theme(code_theme.light)?;
        if code_theme.dark.is_some() || code_theme.light.is_some() {
            manifest.code_theme = Some(code_theme);
        }
    }

    // Validate background layers and glassmorphism settings.
    if let Some(mut bg) = manifest.background.take() {
        if let Some(layer) = bg.app.take() {
            bg.app = Some(validate_background_layer(layer, available_assets, "app")?);
        }
        if let Some(layer) = bg.sidebar.take() {
            bg.sidebar = Some(validate_background_layer(
                layer,
                available_assets,
                "sidebar",
            )?);
        }
        if let Some(layer) = bg.conversation.take() {
            bg.conversation = Some(validate_background_layer(
                layer,
                available_assets,
                "conversation",
            )?);
        }
        if let Some(opacity) = bg.panel_opacity {
            validate_range(opacity, 0.55, 1.0, "background.panelOpacity")?;
        }
        if let Some(blur) = bg.panel_blur_px {
            validate_range(blur, 0.0, 24.0, "background.panelBlurPx")?;
        }
        if let Some(opacity) = bg.composer_opacity {
            validate_range(opacity, 0.25, 1.0, "background.composerOpacity")?;
        }
        if let Some(blur) = bg.composer_blur_px {
            validate_range(blur, 0.0, 24.0, "background.composerBlurPx")?;
        }
        if let Some(motion) = bg.motion.take() {
            if let Some(intensity) = motion.intensity {
                validate_range(intensity, 0.1, 1.0, "background.motion.intensity")?;
            }
            if let Some(speed) = motion.speed {
                validate_range(speed, 0.25, 2.0, "background.motion.speed")?;
            }
            bg.motion = Some(motion);
        }
        if bg.scene_effects.len() > MAX_SCENE_EFFECTS {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "background.sceneEffects may declare at most {MAX_SCENE_EFFECTS} effects (received {}).",
                    bg.scene_effects.len()
                ),
            ));
        }
        let mut validated_scene_effects = Vec::with_capacity(bg.scene_effects.len());
        for (idx, effect) in bg.scene_effects.drain(..).enumerate() {
            validated_scene_effects.push(validate_scene_effect(effect, idx)?);
        }
        bg.scene_effects = validated_scene_effects;
        if bg.scene_layers.len() > MAX_SCENE_LAYERS {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "background.sceneLayers may declare at most {MAX_SCENE_LAYERS} layers (received {}).",
                    bg.scene_layers.len()
                ),
            ));
        }
        let mut validated_scene_layers = Vec::with_capacity(bg.scene_layers.len());
        for (idx, layer) in bg.scene_layers.drain(..).enumerate() {
            validated_scene_layers.push(validate_scene_layer(layer, available_assets, idx)?);
        }
        bg.scene_layers = validated_scene_layers;
        if let Some(mut sandbox) = bg.scene_sandbox.take() {
            sandbox.entry = validate_scene_html_rel_path(&sandbox.entry)?;
            if let Some(fps_cap) = sandbox.fps_cap
                && !(10..=60).contains(&fps_cap)
            {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "background.sceneSandbox.fpsCap must be between 10 and 60 (received {fps_cap})."
                    ),
                ));
            }
            if let Some(speed) = sandbox.speed {
                validate_range_f32(speed, 0.25, 2.0, "background.sceneSandbox.speed")?;
            }
            if let Some(intensity) = sandbox.intensity {
                validate_range_f32(intensity, 0.1, 1.0, "background.sceneSandbox.intensity")?;
            }
            bg.scene_sandbox = Some(sandbox);
        }
        if let Some(aspect_ratio) = bg.scene_aspect_ratio {
            validate_range_f32(aspect_ratio, 0.25, 8.0, "background.sceneAspectRatio")?;
        }
        manifest.background = Some(bg);
    }

    // Validate custom fonts.
    if manifest.fonts.len() > 16 {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "Skin manifest may declare at most 16 custom font faces.",
        ));
    }
    let mut validated_fonts = Vec::with_capacity(manifest.fonts.len());
    for font in manifest.fonts.drain(..) {
        validated_fonts.push(validate_font_face(font, available_assets)?);
    }
    manifest.fonts = validated_fonts;

    // Validate custom icon slot asset mappings.
    let mut validated_icons = BTreeMap::new();
    for (slot, raw_path) in std::mem::take(&mut manifest.icons) {
        let rel = validate_asset_relative_path(&raw_path)?;
        let ext = file_extension_lower(&rel).unwrap_or_default();
        if !matches!(ext.as_str(), "svg" | "png" | "webp" | "gif") {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Icon slot asset '{rel}' must be .svg, .png, .webp, or .gif."),
            ));
        }
        if !available_assets.contains(&rel) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Icon slot references missing asset '{rel}'."),
            ));
        }
        validated_icons.insert(slot, rel);
    }
    manifest.icons = validated_icons;

    if let Some(stroke) = manifest.icon_stroke_width {
        validate_range(stroke, 1.2, 2.4, "iconStrokeWidth")?;
    }

    if let Some(css_path) = manifest.custom_css_path.take() {
        manifest.custom_css_path = Some(validate_custom_css_rel_path(&css_path)?);
    }

    if let Some(effects_path) = manifest.effects_css_path.take() {
        let normalized = validate_custom_css_rel_path(&effects_path)?;
        if manifest
            .custom_css_path
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case(&normalized))
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "effectsCssPath must not reference the same file as customCssPath.",
            ));
        }
        manifest.effects_css_path = Some(normalized);
    }

    // Validate or auto-derive preview swatches (4..=5 safe hex colors).
    let mut clean_swatches = Vec::new();
    for swatch in manifest.preview_swatches.drain(..) {
        let trimmed = swatch.trim();
        if parse_hex_color(trimmed).is_some() && clean_swatches.len() < 5 {
            clean_swatches.push(trimmed.to_owned());
        }
    }
    if clean_swatches.is_empty() {
        clean_swatches = derive_preview_swatches(&manifest.variants);
    }
    manifest.preview_swatches = clean_swatches;

    let contrast_warnings = compute_manifest_contrast_warnings(&manifest.variants);
    Ok((manifest, contrast_warnings))
}

fn sanitize_metadata_text(raw: &str, max_chars: usize) -> Result<String> {
    if raw.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Metadata string must not contain NUL bytes.",
        ));
    }
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    Ok(trimmed.chars().take(max_chars).collect())
}

fn validate_range(value: f64, min: f64, max: f64, field: &str) -> Result<()> {
    if !value.is_finite() || value < min || value > max {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("{field} must be between {min} and {max} (received {value})."),
        ));
    }
    Ok(())
}

fn validate_range_f32(value: f32, min: f32, max: f32, field: &str) -> Result<()> {
    if !value.is_finite() || value < min || value > max {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("{field} must be between {min} and {max} (received {value})."),
        ));
    }
    Ok(())
}

fn validate_optional_shiki_theme(raw: Option<String>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !ALLOWED_SHIKI_THEMES.contains(&trimmed.as_str()) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Unsupported Shiki codeTheme '{trimmed}'."),
        ));
    }
    Ok(Some(trimmed))
}

fn is_strict_hex_color(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some(hex) = trimmed.strip_prefix('#') else {
        return false;
    };
    matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_scene_effect(mut effect: SkinSceneEffect, idx: usize) -> Result<SkinSceneEffect> {
    validate_range_f32(
        effect.x,
        0.0,
        1.0,
        &format!("background.sceneEffects[{idx}].x"),
    )?;
    validate_range_f32(
        effect.y,
        0.0,
        1.0,
        &format!("background.sceneEffects[{idx}].y"),
    )?;
    if let Some(size) = effect.size {
        validate_range_f32(
            size,
            0.01,
            0.5,
            &format!("background.sceneEffects[{idx}].size"),
        )?;
    }
    if let Some(intensity) = effect.intensity {
        validate_range_f32(
            intensity,
            0.1,
            1.0,
            &format!("background.sceneEffects[{idx}].intensity"),
        )?;
    }
    if let Some(speed) = effect.speed {
        validate_range_f32(
            speed,
            0.25,
            2.0,
            &format!("background.sceneEffects[{idx}].speed"),
        )?;
    }
    if let Some(angle_deg) = effect.angle_deg {
        validate_range_f32(
            angle_deg,
            -180.0,
            180.0,
            &format!("background.sceneEffects[{idx}].angleDeg"),
        )?;
    }
    if let Some(raw_color) = effect.color.take() {
        let trimmed = raw_color.trim();
        if !trimmed.is_empty() {
            if !is_strict_hex_color(trimmed) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "background.sceneEffects[{idx}].color must be a valid hex color (received '{trimmed}')."
                    ),
                ));
            }
            effect.color = Some(trimmed.to_owned());
        }
    }
    Ok(effect)
}

fn validate_scene_layer(
    mut layer: SkinSceneLayer,
    available_assets: &HashSet<String>,
    idx: usize,
) -> Result<SkinSceneLayer> {
    if let Some(raw_id) = layer.id.take() {
        let trimmed = raw_id.trim();
        if !trimmed.is_empty() {
            layer.id = Some(sanitize_metadata_text(trimmed, 48)?);
        }
    }
    let rel = validate_asset_relative_path(&layer.asset)?;
    let ext = file_extension_lower(&rel).unwrap_or_default();
    if !matches!(
        AssetKind::from_ext(&ext),
        Some(AssetKind::Image | AssetKind::Svg)
    ) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].asset '{rel}' must be a raster image (.png/.jpg/.webp/.avif/.gif) or sanitized .svg."
            ),
        ));
    }
    if !available_assets.contains(&rel) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("background.sceneLayers[{idx}].asset references missing file '{rel}'."),
        ));
    }
    layer.asset = rel;

    validate_range_f32(
        layer.x,
        -0.5,
        1.5,
        &format!("background.sceneLayers[{idx}].x"),
    )?;
    validate_range_f32(
        layer.y,
        -0.5,
        1.5,
        &format!("background.sceneLayers[{idx}].y"),
    )?;
    validate_range_f32(
        layer.width,
        0.005,
        2.5,
        &format!("background.sceneLayers[{idx}].width"),
    )?;
    if let Some(height) = layer.height {
        validate_range_f32(
            height,
            0.005,
            2.5,
            &format!("background.sceneLayers[{idx}].height"),
        )?;
    }
    if let Some(ox) = layer.origin_x {
        validate_range_f32(
            ox,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].originX"),
        )?;
    }
    if let Some(oy) = layer.origin_y {
        validate_range_f32(
            oy,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].originY"),
        )?;
    }
    if let Some(opacity) = layer.opacity {
        validate_range_f32(
            opacity,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].opacity"),
        )?;
    }
    if let Some(blur_px) = layer.blur_px {
        validate_range_f32(
            blur_px,
            0.0,
            24.0,
            &format!("background.sceneLayers[{idx}].blurPx"),
        )?;
    }
    if let Some(z_index) = layer.z_index
        && !(-5..=20).contains(&z_index)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].zIndex must be between -5 and 20 (received {z_index})."
            ),
        ));
    }
    if !layer.clip_polygon.is_empty() {
        if layer.clip_polygon.len() < 3 || layer.clip_polygon.len() > MAX_SCENE_LAYER_CLIP_POINTS {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "background.sceneLayers[{idx}].clipPolygon must contain between 3 and {MAX_SCENE_LAYER_CLIP_POINTS} vertices (received {}).",
                    layer.clip_polygon.len()
                ),
            ));
        }
        for (pt_idx, [px, py]) in layer.clip_polygon.iter().enumerate() {
            validate_range_f32(
                *px,
                -0.2,
                1.2,
                &format!("background.sceneLayers[{idx}].clipPolygon[{pt_idx}][0]"),
            )?;
            validate_range_f32(
                *py,
                -0.2,
                1.2,
                &format!("background.sceneLayers[{idx}].clipPolygon[{pt_idx}][1]"),
            )?;
        }
    }
    if let Some(motion) = layer.motion.take() {
        layer.motion = Some(validate_scene_layer_motion(motion, idx)?);
    }
    Ok(layer)
}

fn validate_scene_layer_motion(
    mut motion: SkinSceneLayerMotion,
    idx: usize,
) -> Result<SkinSceneLayerMotion> {
    if let Some(period_ms) = motion.period_ms
        && !(500..=120_000).contains(&period_ms)
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].motion.periodMs must be between 500 and 120000 (received {period_ms})."
            ),
        ));
    }
    if let Some(phase) = motion.phase {
        validate_range_f32(
            phase,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].motion.phase"),
        )?;
    }
    if let Some(rest_deg) = motion.rest_deg {
        validate_range_f32(
            rest_deg,
            -360.0,
            360.0,
            &format!("background.sceneLayers[{idx}].motion.restDeg"),
        )?;
    }
    if let Some(direction) = motion.direction
        && direction != 1
        && direction != -1
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].motion.direction must be 1 or -1 (received {direction})."
            ),
        ));
    }
    if let Some(amp_deg) = motion.amplitude_deg {
        let max_deg = if motion.kind == SkinSceneLayerMotionKind::Rotate {
            30.0_f32
        } else {
            180.0_f32
        };
        validate_range_f32(
            amp_deg,
            0.0,
            max_deg,
            &format!("background.sceneLayers[{idx}].motion.amplitudeDeg"),
        )?;
    }
    if let Some(ax) = motion.amplitude_x {
        validate_range_f32(
            ax,
            -1.5,
            1.5,
            &format!("background.sceneLayers[{idx}].motion.amplitudeX"),
        )?;
    }
    if let Some(ay) = motion.amplitude_y {
        validate_range_f32(
            ay,
            -1.5,
            1.5,
            &format!("background.sceneLayers[{idx}].motion.amplitudeY"),
        )?;
    }
    if let Some(scale_min) = motion.scale_min {
        validate_range_f32(
            scale_min,
            0.2,
            3.0,
            &format!("background.sceneLayers[{idx}].motion.scaleMin"),
        )?;
    }
    if let Some(scale_max) = motion.scale_max {
        validate_range_f32(
            scale_max,
            0.2,
            3.0,
            &format!("background.sceneLayers[{idx}].motion.scaleMax"),
        )?;
    }
    if let (Some(min), Some(max)) = (motion.scale_min, motion.scale_max)
        && min > max
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].motion.scaleMin ({min}) must not exceed scaleMax ({max})."
            ),
        ));
    }
    if let Some(opacity_min) = motion.opacity_min {
        validate_range_f32(
            opacity_min,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].motion.opacityMin"),
        )?;
    }
    if let Some(opacity_max) = motion.opacity_max {
        validate_range_f32(
            opacity_max,
            0.0,
            1.0,
            &format!("background.sceneLayers[{idx}].motion.opacityMax"),
        )?;
    }
    if let (Some(min), Some(max)) = (motion.opacity_min, motion.opacity_max)
        && min > max
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.sceneLayers[{idx}].motion.opacityMin ({min}) must not exceed opacityMax ({max})."
            ),
        ));
    }
    if let Some(mult) = motion.running_speed_multiplier {
        validate_range_f32(
            mult,
            0.25,
            6.0,
            &format!("background.sceneLayers[{idx}].motion.runningSpeedMultiplier"),
        )?;
    }
    if let Some(boost) = motion.running_boost_per_task {
        validate_range_f32(
            boost,
            0.0,
            2.0,
            &format!("background.sceneLayers[{idx}].motion.runningBoostPerTask"),
        )?;
    }
    if let Some(raw_group) = motion.sync_group.take() {
        let trimmed = raw_group.trim();
        if !trimmed.is_empty() {
            if trimmed.len() > 40
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "background.sceneLayers[{idx}].motion.syncGroup must be 1..=40 ASCII [a-zA-Z0-9_-] characters."
                    ),
                ));
            }
            motion.sync_group = Some(trimmed.to_owned());
        }
    }
    Ok(motion)
}

fn validate_background_layer(
    mut layer: SkinBackgroundLayer,
    available_assets: &HashSet<String>,
    layer_name: &str,
) -> Result<SkinBackgroundLayer> {
    let rel = validate_asset_relative_path(&layer.asset)?;
    let ext = file_extension_lower(&rel).unwrap_or_default();
    if !matches!(
        AssetKind::from_ext(&ext),
        Some(AssetKind::Image | AssetKind::Video)
    ) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "background.{layer_name}.asset '{rel}' must be a raster image (.png/.jpg/.webp/.avif/.gif) or local video (.webm/.mp4)."
            ),
        ));
    }
    if !available_assets.contains(&rel) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("background.{layer_name}.asset references missing file '{rel}'."),
        ));
    }
    layer.asset = rel;
    if let Some(raw_poster) = layer.poster_asset.take() {
        let trimmed = raw_poster.trim();
        if !trimmed.is_empty() {
            let poster_rel = validate_asset_relative_path(trimmed)?;
            let poster_ext = file_extension_lower(&poster_rel).unwrap_or_default();
            if AssetKind::from_ext(&poster_ext) != Some(AssetKind::Image) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "background.{layer_name}.posterAsset '{poster_rel}' must be a static raster image (.png/.jpg/.webp/.avif/.gif)."
                    ),
                ));
            }
            if !available_assets.contains(&poster_rel) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!(
                        "background.{layer_name}.posterAsset references missing file '{poster_rel}'."
                    ),
                ));
            }
            layer.poster_asset = Some(poster_rel);
        }
    }
    validate_range(
        layer.opacity,
        0.0,
        1.0,
        &format!("background.{layer_name}.opacity"),
    )?;
    validate_range(
        layer.blur_px,
        0.0,
        24.0,
        &format!("background.{layer_name}.blurPx"),
    )?;
    validate_range(
        layer.scrim_opacity,
        0.0,
        0.9,
        &format!("background.{layer_name}.scrimOpacity"),
    )?;
    if let Some(pos) = layer.position.take() {
        let trimmed = pos.trim();
        if !trimmed.is_empty() {
            if !is_safe_css_position(trimmed) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Unsafe CSS background position '{trimmed}'."),
                ));
            }
            layer.position = Some(trimmed.to_owned());
        }
    }
    Ok(layer)
}

fn is_safe_css_position(pos: &str) -> bool {
    if pos.len() > 48 {
        return false;
    }
    let parts: Vec<&str> = pos.split_whitespace().collect();
    if parts.is_empty() || parts.len() > 4 {
        return false;
    }
    parts.into_iter().all(|part| {
        let lower = part.to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "left" | "right" | "top" | "bottom" | "center"
        ) || is_safe_css_length_or_percent(&lower)
    })
}

fn is_safe_css_length_or_percent(token: &str) -> bool {
    if token == "0" {
        return true;
    }
    let body = token.strip_prefix('-').unwrap_or(token);
    for unit in ["px", "rem", "em", "%"] {
        if let Some(num) = body.strip_suffix(unit)
            && !num.is_empty()
            && num.parse::<f64>().is_ok_and(|v| v.is_finite())
        {
            return true;
        }
    }
    false
}

fn validate_font_face(
    mut font: SkinFontFace,
    available_assets: &HashSet<String>,
) -> Result<SkinFontFace> {
    let family = font.family.trim().to_owned();
    if family.is_empty()
        || family.len() > 80
        || family.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    ';' | '{' | '}' | '(' | ')' | '<' | '>' | '"' | '\'' | '\\' | '/' | '@'
                )
        })
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid font family name '{}'.", font.family),
        ));
    }
    let rel = validate_asset_relative_path(&font.src)?;
    let ext = file_extension_lower(&rel).unwrap_or_default();
    if AssetKind::from_ext(&ext) != Some(AssetKind::Font) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Font asset '{rel}' must be .woff2, .ttf, or .otf."),
        ));
    }
    if !available_assets.contains(&rel) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Font face references missing asset '{rel}'."),
        ));
    }
    if let Some(weight) = font.weight.take() {
        let trimmed = weight.trim();
        if !trimmed.is_empty() {
            if !is_safe_font_weight(trimmed) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Invalid font weight '{trimmed}'."),
                ));
            }
            font.weight = Some(trimmed.to_owned());
        }
    }
    if let Some(style) = font.style.take() {
        let trimmed = style.trim().to_ascii_lowercase();
        if !trimmed.is_empty() {
            if !matches!(trimmed.as_str(), "normal" | "italic" | "oblique") {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("Invalid font style '{trimmed}'."),
                ));
            }
            font.style = Some(trimmed);
        }
    }
    font.family = family;
    font.src = rel;
    Ok(font)
}

fn is_safe_font_weight(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    if matches!(lower.as_str(), "normal" | "bold") {
        return true;
    }
    let parts: Vec<&str> = lower.split_whitespace().collect();
    if parts.is_empty() || parts.len() > 2 {
        return false;
    }
    parts
        .into_iter()
        .all(|p| p.parse::<u16>().is_ok_and(|w| (100..=1000).contains(&w)))
}

/// Filters token keys strictly to [`ALLOWED_CSS_TOKENS`] and validates all kept values.
pub fn validate_and_filter_token_map(
    raw_map: BTreeMap<String, String>,
    variant_name: &str,
) -> Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for (key, value) in raw_map {
        if !ALLOWED_CSS_TOKENS.contains(&key.as_str()) {
            warn!(
                variant = variant_name,
                token = %key,
                "Filtering unknown CSS token key outside tokens.css whitelist"
            );
            continue;
        }
        let cleaned = validate_token_value(&key, &value)?;
        out.insert(key, cleaned);
    }
    Ok(out)
}

/// Strictly validates one CSS token value against CSS/URL injection.
pub fn validate_token_value(key: &str, raw_value: &str) -> Result<String> {
    let value = raw_value.trim();
    if value.is_empty() || value.len() > 512 {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Token '{key}' value must be 1..=512 characters."),
        ));
    }
    if value.chars().any(char::is_control) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Token '{key}' value must not contain control characters."),
        ));
    }
    if value.contains([';', '{', '}', '<', '>', '\\'])
        || value.contains("/*")
        || value.contains("*/")
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Token '{key}' value contains forbidden CSS delimiter characters."),
        ));
    }

    let lower = value.to_ascii_lowercase();
    for forbidden in [
        "@import",
        "@charset",
        "@namespace",
        "expression(",
        "url(",
        "javascript:",
        "vbscript:",
        "behavior:",
        "-moz-binding",
        "</style",
    ] {
        if lower.contains(forbidden) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Token '{key}' value contains forbidden construct '{forbidden}'."),
            ));
        }
    }

    if matches!(key, "--font-sans" | "--font-mono") {
        let ok = value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | ',' | '-' | '_' | '"' | '\'' | '.'));
        if !ok {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Font token '{key}' contains disallowed characters."),
            ));
        }
        return Ok(value.to_owned());
    }

    if key.starts_with("--radius-") {
        if !is_safe_css_length_or_percent(&lower) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Radius token '{key}' must be a valid CSS length (received '{value}')."),
            ));
        }
        return Ok(value.to_owned());
    }

    if key.starts_with("--shadow-") {
        let ok = value.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, ' ' | ',' | '.' | '-' | '#' | '(' | ')' | '%')
        });
        if !ok {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Shadow token '{key}' contains disallowed characters."),
            ));
        }
        return Ok(value.to_owned());
    }

    // Color tokens
    if !is_safe_css_color(value) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Color token '{key}' has unsupported or unsafe CSS color '{value}'."),
        ));
    }
    Ok(value.to_owned())
}

fn is_safe_css_color(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if matches!(lower.as_str(), "transparent" | "currentcolor") {
        return true;
    }
    if parse_hex_color(&lower).is_some() {
        return true;
    }
    for prefix in ["rgb(", "rgba(", "hsl(", "hsla(", "oklch(", "color-mix("] {
        if lower.starts_with(prefix) && lower.ends_with(')') {
            return lower.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, ' ' | ',' | '.' | '%' | '/' | '(' | ')' | '-' | '#')
            });
        }
    }
    false
}

/// Validates a `custom.css` payload against `@import`, external URLs, legacy IE/Mozilla expressions,
/// and HTML escape breakouts. Only `url("asset://...")` pointing to existing package assets is allowed.
pub fn validate_custom_css(css: &str, available_assets: &HashSet<String>) -> Result<()> {
    if css.len() > MAX_SVG_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "custom.css exceeds maximum allowed size of {} KiB.",
                MAX_SVG_CSS_BYTES / 1024
            ),
        ));
    }
    if css.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "custom.css must not contain NUL bytes.",
        ));
    }

    let stripped = strip_css_comments(css);
    let unescaped = decode_css_escapes(&stripped);

    for candidate in [&stripped, &unescaped] {
        let lower = candidate.to_ascii_lowercase();
        for forbidden in [
            "</style",
            "@import",
            "@charset",
            "@namespace",
            "expression(",
            "behavior:",
            "-moz-binding",
            "javascript:",
            "vbscript:",
        ] {
            if lower.contains(forbidden) {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    format!("custom.css contains forbidden directive or expression '{forbidden}'."),
                ));
            }
        }
    }

    // Validate every `url(...)` reference in the escape-normalized, comment-stripped stylesheet.
    for url_arg in extract_css_url_arguments(&unescaped)? {
        let trimmed = url_arg.trim();
        let unquoted = trimmed
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| {
                trimmed
                    .strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
            })
            .unwrap_or(trimmed)
            .trim();

        let Some(rest) = strip_prefix_ascii_ci(unquoted, "asset://") else {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "custom.css url('{unquoted}') is forbidden; only package-local asset:// URLs are allowed."
                ),
            ));
        };
        let normalized_asset = validate_asset_relative_path(rest)?;
        if !available_assets.contains(&normalized_asset) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("custom.css references missing asset 'asset://{normalized_asset}'."),
            ));
        }
    }

    // Also block CSS `image-set(...)` / `src(...)` / `cross-fade(...)` and external/protocol-relative URLs.
    let lower_unescaped = unescaped.to_ascii_lowercase();
    for forbidden_fn in ["image-set(", "-webkit-image-set(", "src(", "cross-fade("] {
        if lower_unescaped.contains(forbidden_fn) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "custom.css must not use forbidden CSS resource function '{forbidden_fn}'."
                ),
            ));
        }
    }
    // Strip legitimate `asset://` occurrences before checking for protocol-relative `//` or external protocols.
    let without_asset_scheme = lower_unescaped.replace("asset://", "asset_local:");
    for forbidden_proto in [
        "http://", "https://", "ws://", "wss://", "ftp://", "file://", "tauri://", "ipc://",
        "data:", "//",
    ] {
        if without_asset_scheme.contains(forbidden_proto) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "custom.css must not reference external or protocol-relative URL '{forbidden_proto}'."
                ),
            ));
        }
    }

    Ok(())
}

pub(crate) fn strip_css_comments_pub(input: &str) -> String {
    strip_css_comments(input)
}

fn strip_css_comments(input: &str) -> String {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(normalized.len());
    let bytes = normalized.as_bytes();
    let mut i = 0;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push('\\');
                let next_ch = normalized[i + 1..].chars().next().unwrap();
                out.push(next_ch);
                i += 1 + next_ch.len_utf8();
                continue;
            }
            if b == q {
                quote = None;
            }
            let ch = normalized[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            out.push(b as char);
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && b == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            if i + 1 < bytes.len() {
                i += 2;
            } else {
                break;
            }
            out.push(' ');
        } else {
            let ch = normalized[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn decode_css_escapes(input: &str) -> String {
    // Normalize CRLF/CR to LF first per CSS Syntax Level 3 so `u\72\r\nl` and `\\\r\n` decode accurately.
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(normalized.len());
    let mut chars = normalized.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        // CSS string line continuation (`\` immediately followed by `\n`) collapses to nothing.
        if chars.peek() == Some(&'\n') {
            let _ = chars.next();
            continue;
        }
        let mut hex = String::new();
        while hex.len() < 6 && chars.peek().is_some_and(|next| next.is_ascii_hexdigit()) {
            hex.push(chars.next().unwrap());
        }
        if !hex.is_empty() {
            // CSS consumes one optional trailing whitespace (space, tab, or normalized LF) after a hex escape.
            if chars
                .peek()
                .is_some_and(|next| matches!(next, ' ' | '\t' | '\n'))
            {
                let _ = chars.next();
            }
            if let Ok(code) = u32::from_str_radix(&hex, 16)
                && let Some(decoded) = char::from_u32(code)
            {
                out.push(decoded);
            }
        } else if let Some(escaped) = chars.next() {
            out.push(escaped);
        }
    }
    out
}

fn extract_css_url_arguments(css: &str) -> Result<Vec<String>> {
    let mut args = Vec::new();
    let bytes = css.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].len() >= 4
            && css[i..]
                .get(..4)
                .is_some_and(|s| s.eq_ignore_ascii_case("url("))
        {
            let prev_is_ident = i > 0
                && (bytes[i - 1].is_ascii_alphanumeric()
                    || bytes[i - 1] == b'-'
                    || bytes[i - 1] == b'_');
            if !prev_is_ident {
                let start = i + 4;
                let mut j = start;
                let mut quote: Option<u8> = None;
                let mut closed = false;
                while j < bytes.len() {
                    let b = bytes[j];
                    if let Some(q) = quote {
                        if b == b'\\' && j + 1 < bytes.len() {
                            j += 2;
                            continue;
                        }
                        if b == q {
                            quote = None;
                        }
                    } else if b == b'"' || b == b'\'' {
                        quote = Some(b);
                    } else if b == b')' {
                        closed = true;
                        break;
                    }
                    j += 1;
                }
                if !closed {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "custom.css contains an unclosed url(...) call.",
                    ));
                }
                args.push(css[start..j].to_owned());
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    Ok(args)
}

fn strip_prefix_ascii_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() < prefix.len() {
        return None;
    }
    let head = text.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        text.get(prefix.len()..)
    } else {
        None
    }
}

// -----------------------------------------------------------------------------
// Strong SVG Sanitizer
// -----------------------------------------------------------------------------

const SVG_XMLNS: &str = "http://www.w3.org/2000/svg";

const FORBIDDEN_SVG_TAGS: &[&str] = &[
    "script",
    "foreignobject",
    "iframe",
    "object",
    "embed",
    "applet",
    "link",
    "meta",
    "base",
    "audio",
    "video",
    "canvas",
    "frame",
    "frameset",
    "form",
    "input",
    "button",
    "textarea",
    "set",
    "animatecolor",
    "handler",
    "discard",
];

/// Strongly sanitizes an SVG document by removing processing instructions, DOCTYPE/ENTITY,
/// active/embedded elements (`<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`),
/// all `on*` event attributes, unsafe `style` blocks/attributes, and external or `javascript:` URLs.
pub fn sanitize_svg(raw: &str) -> Result<String> {
    if raw.len() > MAX_SVG_CSS_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "SVG asset exceeds 512 KiB limit.",
        ));
    }
    if raw.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "SVG asset must not contain NUL bytes.",
        ));
    }

    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    let mut skip_stack: Vec<String> = Vec::new();
    let mut in_style = false;
    let mut style_buf = String::new();

    while i < bytes.len() {
        if bytes[i] != b'<' {
            let next_lt = raw[i..].find('<').map(|off| i + off).unwrap_or(bytes.len());
            if skip_stack.is_empty() {
                if in_style {
                    style_buf.push_str(&raw[i..next_lt]);
                } else {
                    out.push_str(&raw[i..next_lt]);
                }
            }
            i = next_lt;
            continue;
        }

        // XML comment <!-- ... -->
        if raw[i..].starts_with("<!--") {
            let end = raw[i + 4..]
                .find("-->")
                .map(|off| i + 4 + off + 3)
                .unwrap_or(bytes.len());
            i = end;
            continue;
        }

        // Processing instruction <? ... ?>
        if raw[i..].starts_with("<?") {
            let end = raw[i + 2..]
                .find("?>")
                .map(|off| i + 2 + off + 2)
                .unwrap_or(bytes.len());
            i = end;
            continue;
        }

        // DOCTYPE / ENTITY / CDATA declaration <! ... >
        if raw[i..].starts_with("<!") {
            if raw[i..].starts_with("<![CDATA[") {
                let end = raw[i + 9..]
                    .find("]]>")
                    .map(|off| i + 9 + off + 3)
                    .unwrap_or(bytes.len());
                i = end;
                continue;
            }
            let end = find_declaration_end(raw, i);
            i = end;
            continue;
        }

        let Some(tag_end) = find_tag_end(raw, i) else {
            break;
        };
        let tag_body = raw[i + 1..tag_end].trim();
        i = tag_end + 1;

        if tag_body.is_empty() {
            continue;
        }

        if let Some(close_raw) = tag_body.strip_prefix('/') {
            let close_name = close_raw.split_whitespace().next().unwrap_or("");
            let close_lower = close_name.to_ascii_lowercase();
            let local = local_xml_name(&close_lower);
            if !skip_stack.is_empty() {
                if skip_stack.last().map(String::as_str) == Some(local) {
                    skip_stack.pop();
                }
                continue;
            }
            if in_style && local == "style" {
                in_style = false;
                if !style_buf.trim().is_empty()
                    && let Ok(reconstructed) = sanitize_svg_inline_style(&style_buf)
                    && !reconstructed.trim().is_empty()
                {
                    out.push_str("<style>");
                    out.push_str(&reconstructed);
                    out.push_str("</style>");
                }
                style_buf.clear();
                continue;
            }
            if !FORBIDDEN_SVG_TAGS.contains(&local) && is_valid_xml_name(close_name) {
                out.push_str("</");
                out.push_str(close_name);
                out.push('>');
            }
            continue;
        }

        let self_closing = tag_body.ends_with('/');
        let inner = if self_closing {
            tag_body[..tag_body.len() - 1].trim()
        } else {
            tag_body
        };

        let name_end = inner
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(inner.len());
        let tag_name = &inner[..name_end];
        let tag_lower = tag_name.to_ascii_lowercase();
        let local = local_xml_name(&tag_lower);

        if !skip_stack.is_empty() {
            if !self_closing && skip_stack.last().map(String::as_str) == Some(local) {
                skip_stack.push(local.to_owned());
            }
            continue;
        }

        if FORBIDDEN_SVG_TAGS.contains(&local) {
            if !self_closing {
                skip_stack.push(local.to_owned());
            }
            continue;
        }

        if local == "style" {
            if !self_closing {
                in_style = true;
                style_buf.clear();
            }
            continue;
        }

        if !is_valid_xml_name(tag_name) {
            continue;
        }

        let attrs_raw = inner[name_end..].trim();
        let cleaned_attrs = sanitize_svg_attributes(tag_name, attrs_raw);
        let cleaned_attrs = match sanitize_svg_animation_tag(local, cleaned_attrs) {
            Some(attrs) => attrs,
            None => {
                if !self_closing {
                    skip_stack.push(local.to_owned());
                }
                continue;
            }
        };

        out.push('<');
        out.push_str(tag_name);
        for (k, v) in cleaned_attrs {
            out.push(' ');
            out.push_str(&k);
            out.push_str("=\"");
            out.push_str(&escape_xml_attr(&v));
            out.push('"');
        }
        if self_closing {
            out.push_str("/>");
        } else {
            out.push('>');
        }
    }

    let trimmed = out.trim().to_owned();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.contains("<svg") {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "SVG asset does not contain a valid <svg> root element.",
        ));
    }
    Ok(trimmed)
}

fn find_declaration_end(raw: &str, start: usize) -> usize {
    let bytes = raw.as_bytes();
    let mut i = start + 2;
    let mut bracket_depth: usize = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.saturating_sub(1),
            b'>' if bracket_depth == 0 => return i + 1,
            _ => {}
        }
        i += 1;
    }
    bytes.len()
}

fn find_tag_end(raw: &str, start: usize) -> Option<usize> {
    let bytes = raw.as_bytes();
    let mut i = start + 1;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn local_xml_name(name: &str) -> &str {
    name.rsplit_once(':')
        .map(|(_, local)| local)
        .unwrap_or(name)
}

fn is_valid_xml_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
}

fn sanitize_svg_animation_tag(
    local_tag: &str,
    attrs: Vec<(String, String)>,
) -> Option<Vec<(String, String)>> {
    if !matches!(local_tag, "animate" | "animatetransform" | "animatemotion") {
        return Some(attrs);
    }

    if matches!(local_tag, "animate" | "animatetransform") {
        let attr_name = attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("attributeName"))
            .map(|(_, v)| v.trim().to_ascii_lowercase())?;
        if !ALLOWED_SVG_ANIMATE_ATTRS.contains(&attr_name.as_str()) {
            return None;
        }
    }

    let filtered = attrs
        .into_iter()
        .filter(|(k, v)| {
            let local = local_xml_name(&k.to_ascii_lowercase()).to_owned();
            // Disallow cross-element targeting on animation nodes (only `<mpath>` uses `#id`).
            if local == "href" {
                return false;
            }
            if matches!(local.as_str(), "values" | "from" | "to" | "by")
                && v.to_ascii_lowercase().contains("url(")
            {
                return false;
            }
            true
        })
        .collect();
    Some(filtered)
}

fn sanitize_svg_attributes(tag_name: &str, attrs_raw: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let mut saw_svg_xmlns = false;
    let bytes = attrs_raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }

        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let attr_name = &attrs_raw[name_start..i];
        if attr_name.is_empty() {
            i += 1;
            continue;
        }

        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }

        let attr_val = if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                let val = &attrs_raw[val_start..i];
                if i < bytes.len() {
                    i += 1;
                }
                val.to_owned()
            } else {
                let val_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                attrs_raw[val_start..i].to_owned()
            }
        } else {
            String::new()
        };

        if !is_valid_xml_name(attr_name) {
            continue;
        }

        let name_lower = attr_name.to_ascii_lowercase();
        let local = local_xml_name(&name_lower);

        // Strip all on* event handlers (onclick, onload, onerror, etc.).
        if name_lower.starts_with("on") || local.starts_with("on") {
            continue;
        }

        let decoded = decode_xml_entities(&attr_val);

        // Allow exact SVG default namespace declaration on `<svg>` so standalone
        // `image/svg+xml` blobs render cleanly inside `<img src="blob:...">`.
        // Every other `http://` / `https://` attribute value remains rejected below.
        if tag_name == "svg" && attr_name == "xmlns" && decoded == SVG_XMLNS {
            if !saw_svg_xmlns {
                saw_svg_xmlns = true;
                attrs.push((attr_name.to_owned(), SVG_XMLNS.to_owned()));
            }
            continue;
        }

        let compact_lower: String = decoded
            .chars()
            .filter(|c| !c.is_control() && !c.is_ascii_whitespace())
            .collect::<String>()
            .to_ascii_lowercase();

        // Reject active protocols or external URLs in any attribute.
        if compact_lower.contains("javascript:")
            || compact_lower.contains("vbscript:")
            || compact_lower.contains("data:text/html")
            || compact_lower.contains("data:image/svg")
            || compact_lower.contains("http://")
            || compact_lower.contains("https://")
            || compact_lower.contains("file://")
        {
            continue;
        }

        // Strict href / xlink:href / src / action check: allow only internal fragment refs `#id`.
        if matches!(local, "href" | "src" | "action" | "formaction") {
            let trimmed = decoded.trim();
            let valid_fragment = trimmed.starts_with('#')
                && trimmed.len() > 1
                && trimmed[1..]
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if !valid_fragment {
                continue;
            }
        }

        // Inline style attributes are strictly validated & reconstructed against SVG paint/motion allowlist.
        if local == "style" {
            if let Some(reconstructed_style) = sanitize_svg_inline_style_attr(&decoded) {
                attrs.push((attr_name.to_owned(), reconstructed_style));
            }
            continue;
        }

        attrs.push((attr_name.to_owned(), decoded));
    }
    attrs
}

fn decode_xml_entities(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    let bytes = raw.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some(semi_rel) = raw[i + 1..].find(';')
            && semi_rel <= 12
        {
            let entity = &raw[i + 1..i + 1 + semi_rel];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "colon" => Some(':'),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                i += semi_rel + 2;
                continue;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn escape_xml_attr(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for ch in val.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

// -----------------------------------------------------------------------------
// WCAG 2.1 Contrast Analysis & Summary Builders
// -----------------------------------------------------------------------------

fn parse_hex_color(raw: &str) -> Option<(u8, u8, u8)> {
    let hex = raw.trim().strip_prefix('#')?;
    match hex.len() {
        3 | 4 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok()?;
            let g = u8::from_str_radix(&hex[1..2], 16).ok()?;
            let b = u8::from_str_radix(&hex[2..3], 16).ok()?;
            Some((r * 17, g * 17, b * 17))
        }
        6 | 8 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            Some((r, g, b))
        }
        _ => None,
    }
}

fn relative_luminance((r, g, b): (u8, u8, u8)) -> f64 {
    let lin = |channel: u8| {
        let c = f64::from(channel) / 255.0;
        if c <= 0.03928 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/// Computes WCAG 2.1 contrast ratio between two hex colors.
pub fn contrast_ratio_hex(fg: &str, bg: &str) -> Option<f64> {
    let l1 = relative_luminance(parse_hex_color(fg)?);
    let l2 = relative_luminance(parse_hex_color(bg)?);
    let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    Some((hi + 0.05) / (lo + 0.05))
}

fn compute_manifest_contrast_warnings(variants: &SkinVariants) -> Vec<SkinContrastWarning> {
    let mut warnings = Vec::new();
    let pairs: &[(&str, &str)] = &[
        ("--text-primary", "--bg-app"),
        ("--text-primary", "--bg-panel"),
        ("--text-primary", "--bg-elevated"),
        ("--text-secondary", "--bg-app"),
        ("--text-secondary", "--bg-panel"),
        ("--text-tertiary", "--bg-panel"),
        ("--text-code", "--bg-code"),
        ("--text-on-accent", "--accent"),
        ("--text-on-send", "--bg-send"),
    ];

    for (variant_name, overrides_opt, base) in [
        ("dark", variants.dark.as_ref(), default_dark_tokens()),
        ("light", variants.light.as_ref(), default_light_tokens()),
    ] {
        let Some(overrides) = overrides_opt else {
            continue;
        };
        let mut effective = base;
        for (k, v) in overrides {
            effective.insert(k.clone(), v.clone());
        }
        for (fg_key, bg_key) in pairs {
            if let (Some(fg), Some(bg)) = (effective.get(*fg_key), effective.get(*bg_key))
                && let Some(ratio) = contrast_ratio_hex(fg, bg)
                && ratio < 4.5
            {
                warnings.push(SkinContrastWarning {
                    variant: variant_name.to_owned(),
                    foreground_token: (*fg_key).to_owned(),
                    background_token: (*bg_key).to_owned(),
                    ratio: (ratio * 100.0).round() / 100.0,
                    minimum: 4.5,
                });
            }
        }
    }
    warnings
}

fn derive_preview_swatches(variants: &SkinVariants) -> Vec<String> {
    let (overrides, base) = if let Some(dark) = &variants.dark {
        (dark, default_dark_tokens())
    } else if let Some(light) = &variants.light {
        (light, default_light_tokens())
    } else {
        return vec![
            "#111316".into(),
            "#1a1c20".into(),
            "#eceef1".into(),
            "#6e8cff".into(),
        ];
    };
    [
        "--bg-app",
        "--bg-panel",
        "--text-primary",
        "--accent",
        "--status-done",
    ]
    .into_iter()
    .filter_map(|key| overrides.get(key).or_else(|| base.get(key)).cloned())
    .filter(|val| parse_hex_color(val).is_some())
    .collect()
}

fn polarity_of(variants: &SkinVariants) -> SkinPolarity {
    match (&variants.dark, &variants.light) {
        (Some(_), Some(_)) => SkinPolarity::Dual,
        (Some(_), None) => SkinPolarity::Dark,
        (None, Some(_)) => SkinPolarity::Light,
        (None, None) => SkinPolarity::Dual,
    }
}

fn has_background_config(bg: Option<&SkinBackgroundConfig>) -> bool {
    bg.is_some_and(|cfg| {
        cfg.app.is_some()
            || cfg.sidebar.is_some()
            || cfg.conversation.is_some()
            || cfg.panel_opacity.is_some_and(|v| v < 0.999)
            || cfg.panel_blur_px.is_some_and(|v| v > 0.0)
            || cfg.composer_opacity.is_some_and(|v| v < 0.999)
            || cfg.composer_blur_px.is_some_and(|v| v > 0.0)
            || cfg.motion.as_ref().is_some_and(|motion| {
                !matches!(motion.kind, braid_protocol::SkinBackgroundMotionKind::None)
            })
            || !cfg.scene_effects.is_empty()
            || !cfg.scene_layers.is_empty()
            || cfg.scene_sandbox.is_some()
    })
}

struct SkinSummaryMeta<'a> {
    builtin: bool,
    has_custom_css: bool,
    has_effects_css: bool,
    has_scene_sandbox: bool,
    warnings: &'a [SkinContrastWarning],
    installed_at: Option<i64>,
    sha256: Option<String>,
    preview_asset: Option<String>,
}

fn build_skin_summary(manifest: &SkinManifest, meta: SkinSummaryMeta<'_>) -> SkinSummary {
    SkinSummary {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        author: manifest.author.clone(),
        version: manifest.version.clone(),
        description: manifest.description.clone(),
        tags: manifest.tags.clone(),
        preview_swatches: manifest.preview_swatches.clone(),
        builtin: meta.builtin,
        polarity: polarity_of(&manifest.variants),
        has_background: has_background_config(manifest.background.as_ref()),
        has_fonts: !manifest.fonts.is_empty(),
        has_icons: !manifest.icons.is_empty() || manifest.icon_stroke_width.is_some(),
        has_custom_css: meta.has_custom_css,
        has_effects_css: meta.has_effects_css,
        has_scene_sandbox: meta.has_scene_sandbox,
        contrast_warning_count: meta.warnings.len() as u32,
        installed_at: meta.installed_at,
        sha256: meta.sha256,
        preview_asset: meta.preview_asset,
    }
}

// -----------------------------------------------------------------------------
// 5 Built-in Curated Presets (Zero Network, WCAG AA Verified)
// -----------------------------------------------------------------------------

fn tokens(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

fn default_dark_tokens() -> BTreeMap<String, String> {
    tokens(&[
        ("--bg-app", "#111316"),
        ("--bg-rail", "#111316"),
        ("--bg-sidebar", "#111316"),
        ("--bg-panel", "#1a1c20"),
        ("--bg-elevated", "#21242a"),
        ("--bg-subtle", "#242830"),
        ("--bg-hover", "#262a33"),
        ("--bg-selected", "#2c313c"),
        ("--border", "#272b33"),
        ("--border-subtle", "rgba(255, 255, 255, 0.05)"),
        ("--border-strong", "#373d48"),
        ("--text-primary", "#eceef1"),
        ("--text-secondary", "#aeb6c4"),
        ("--text-tertiary", "#919aa8"),
        ("--accent", "#6e8cff"),
        ("--bg-send", "#eceef1"),
        ("--text-on-send", "#111316"),
        ("--text-on-error", "#ffffff"),
        ("--status-running", "#6e8cff"),
        ("--status-approval", "#f5a524"),
        ("--status-approval-text", "#f5a524"),
        ("--status-approval-bg", "rgba(245, 165, 36, 0.14)"),
        ("--status-approval-bg-hover", "rgba(245, 165, 36, 0.22)"),
        ("--status-done", "#3fb950"),
        ("--status-error", "#f04b4b"),
        ("--diff-add-bg", "rgba(63, 185, 80, 0.15)"),
        ("--diff-del-bg", "rgba(240, 75, 75, 0.15)"),
        ("--bg-code", "#121418"),
        ("--text-code", "#d0d7de"),
        ("--text-on-accent", "#0f1115"),
    ])
}

fn default_light_tokens() -> BTreeMap<String, String> {
    tokens(&[
        ("--bg-app", "#f6f8f7"),
        ("--bg-rail", "#f6f8f7"),
        ("--bg-sidebar", "#f6f8f7"),
        ("--bg-panel", "#ffffff"),
        ("--bg-elevated", "#ffffff"),
        ("--bg-subtle", "#f3f5f4"),
        ("--bg-hover", "#eef1ef"),
        ("--bg-selected", "#e5ebe8"),
        ("--border", "#e5eae7"),
        ("--border-subtle", "rgba(15, 23, 20, 0.06)"),
        ("--border-strong", "#d3dbd7"),
        ("--text-primary", "#1a1d1c"),
        ("--text-secondary", "#4a524f"),
        ("--text-tertiary", "#606965"),
        ("--accent", "#315efb"),
        ("--bg-send", "#262928"),
        ("--text-on-send", "#ffffff"),
        ("--text-on-error", "#ffffff"),
        ("--status-running", "#315efb"),
        ("--status-approval", "#824900"),
        ("--status-approval-text", "#824900"),
        ("--status-approval-bg", "rgba(212, 136, 6, 0.14)"),
        ("--status-approval-bg-hover", "rgba(212, 136, 6, 0.22)"),
        ("--status-done", "#1f883d"),
        ("--status-error", "#cf222e"),
        ("--diff-add-bg", "#e6ffec"),
        ("--diff-del-bg", "#ffebe9"),
        ("--bg-code", "#f6f8f7"),
        ("--text-code", "#1a1d1c"),
        ("--text-on-accent", "#ffffff"),
    ])
}

fn build_builtin_detail(id: &str) -> Option<SkinDetail> {
    let manifest = match id {
        "default" => SkinManifest {
            schema_version: 1,
            id: "default".into(),
            name: "Braid Default".into(),
            author: Some("Braid".into()),
            version: "1.0.0".into(),
            description: Some(
                "Clean, high-contrast minimalist palette aligned 1:1 with Braid tokens.css.".into(),
            ),
            tags: vec!["builtin".into(), "minimal".into()],
            preview_swatches: vec![
                "#111316".into(),
                "#1a1c20".into(),
                "#eceef1".into(),
                "#6e8cff".into(),
                "#3fb950".into(),
            ],
            variants: SkinVariants {
                dark: Some(default_dark_tokens()),
                light: Some(default_light_tokens()),
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("github-dark".into()),
                light: Some("github-light".into()),
            }),
            background: None,
            fonts: Vec::new(),
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        },
        "catppuccin" => SkinManifest {
            schema_version: 1,
            id: "catppuccin".into(),
            name: "Catppuccin".into(),
            author: Some("Braid Curated".into()),
            version: "1.0.0".into(),
            description: Some(
                "Soothing pastel palette pairing Mocha (dark) and Latte (light).".into(),
            ),
            tags: vec!["builtin".into(), "pastel".into()],
            preview_swatches: vec![
                "#11111b".into(),
                "#1e1e2e".into(),
                "#cdd6f4".into(),
                "#cba6f7".into(),
                "#a6e3a1".into(),
            ],
            variants: SkinVariants {
                dark: Some(tokens(&[
                    ("--bg-app", "#11111b"),
                    ("--bg-rail", "#11111b"),
                    ("--bg-sidebar", "#11111b"),
                    ("--bg-panel", "#1e1e2e"),
                    ("--bg-elevated", "#242538"),
                    ("--bg-subtle", "#292a3d"),
                    ("--bg-hover", "#313244"),
                    ("--bg-selected", "#3b3d54"),
                    ("--border", "#313244"),
                    ("--border-subtle", "rgba(205, 214, 244, 0.06)"),
                    ("--border-strong", "#45475a"),
                    ("--text-primary", "#cdd6f4"),
                    ("--text-secondary", "#bac2de"),
                    ("--text-tertiary", "#a6adc8"),
                    ("--accent", "#cba6f7"),
                    ("--text-on-accent", "#11111b"),
                    ("--bg-send", "#cdd6f4"),
                    ("--text-on-send", "#11111b"),
                    ("--status-running", "#89b4fa"),
                    ("--status-approval", "#f9e2af"),
                    ("--status-approval-text", "#f9e2af"),
                    ("--status-approval-bg", "rgba(249, 226, 175, 0.14)"),
                    ("--status-approval-bg-hover", "rgba(249, 226, 175, 0.22)"),
                    ("--status-done", "#a6e3a1"),
                    ("--status-error", "#f38ba8"),
                    ("--diff-add-bg", "rgba(166, 227, 161, 0.15)"),
                    ("--diff-del-bg", "rgba(243, 139, 168, 0.16)"),
                    ("--bg-code", "#181825"),
                    ("--text-code", "#cdd6f4"),
                ])),
                light: Some(tokens(&[
                    ("--bg-app", "#eff1f5"),
                    ("--bg-rail", "#eff1f5"),
                    ("--bg-sidebar", "#eff1f5"),
                    ("--bg-panel", "#ffffff"),
                    ("--bg-elevated", "#ffffff"),
                    ("--bg-subtle", "#e6e9ef"),
                    ("--bg-hover", "#dce0e8"),
                    ("--bg-selected", "#ccd0da"),
                    ("--border", "#dce0e8"),
                    ("--border-subtle", "rgba(76, 79, 105, 0.08)"),
                    ("--border-strong", "#bcc0cc"),
                    ("--text-primary", "#4c4f69"),
                    ("--text-secondary", "#5c5f77"),
                    ("--text-tertiary", "#6c6f85"),
                    ("--accent", "#7c3aed"),
                    ("--text-on-accent", "#ffffff"),
                    ("--bg-send", "#4c4f69"),
                    ("--text-on-send", "#ffffff"),
                    ("--status-running", "#1e66f5"),
                    ("--status-approval", "#9a5800"),
                    ("--status-approval-text", "#9a5800"),
                    ("--status-approval-bg", "rgba(223, 142, 29, 0.14)"),
                    ("--status-approval-bg-hover", "rgba(223, 142, 29, 0.22)"),
                    ("--status-done", "#2e8428"),
                    ("--status-error", "#d20f39"),
                    ("--diff-add-bg", "#e6f6e6"),
                    ("--diff-del-bg", "#fce6ec"),
                    ("--bg-code", "#eff1f5"),
                    ("--text-code", "#4c4f69"),
                ])),
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("catppuccin-mocha".into()),
                light: Some("catppuccin-latte".into()),
            }),
            background: None,
            fonts: Vec::new(),
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        },
        "tokyo-night" => SkinManifest {
            schema_version: 1,
            id: "tokyo-night".into(),
            name: "Tokyo Night".into(),
            author: Some("Braid Curated".into()),
            version: "1.0.0".into(),
            description: Some(
                "Crisp indigo night tones paired with a clean Tokyo Day light palette.".into(),
            ),
            tags: vec!["builtin".into(), "indigo".into()],
            preview_swatches: vec![
                "#16161e".into(),
                "#1f2335".into(),
                "#c0caf5".into(),
                "#7aa2f7".into(),
                "#9ece6a".into(),
            ],
            variants: SkinVariants {
                dark: Some(tokens(&[
                    ("--bg-app", "#16161e"),
                    ("--bg-rail", "#16161e"),
                    ("--bg-sidebar", "#16161e"),
                    ("--bg-panel", "#1f2335"),
                    ("--bg-elevated", "#24283b"),
                    ("--bg-subtle", "#292e42"),
                    ("--bg-hover", "#2f3549"),
                    ("--bg-selected", "#363d59"),
                    ("--border", "#292e42"),
                    ("--border-subtle", "rgba(192, 202, 245, 0.06)"),
                    ("--border-strong", "#3b4261"),
                    ("--text-primary", "#c0caf5"),
                    ("--text-secondary", "#a9b1d6"),
                    ("--text-tertiary", "#9aa5ce"),
                    ("--accent", "#7aa2f7"),
                    ("--text-on-accent", "#16161e"),
                    ("--bg-send", "#c0caf5"),
                    ("--text-on-send", "#16161e"),
                    ("--status-running", "#7aa2f7"),
                    ("--status-approval", "#e0af68"),
                    ("--status-approval-text", "#e0af68"),
                    ("--status-approval-bg", "rgba(224, 175, 104, 0.14)"),
                    ("--status-approval-bg-hover", "rgba(224, 175, 104, 0.22)"),
                    ("--status-done", "#9ece6a"),
                    ("--status-error", "#f7768e"),
                    ("--diff-add-bg", "rgba(158, 206, 106, 0.15)"),
                    ("--diff-del-bg", "rgba(247, 118, 142, 0.15)"),
                    ("--bg-code", "#1a1b26"),
                    ("--text-code", "#c0caf5"),
                ])),
                light: Some(tokens(&[
                    ("--bg-app", "#e6e7ed"),
                    ("--bg-rail", "#e6e7ed"),
                    ("--bg-sidebar", "#e6e7ed"),
                    ("--bg-panel", "#f8f9fc"),
                    ("--bg-elevated", "#ffffff"),
                    ("--bg-subtle", "#eceef4"),
                    ("--bg-hover", "#e1e3eb"),
                    ("--bg-selected", "#d5d8e4"),
                    ("--border", "#d5d8e4"),
                    ("--border-subtle", "rgba(42, 48, 72, 0.07)"),
                    ("--border-strong", "#b9bfd4"),
                    ("--text-primary", "#2a3048"),
                    ("--text-secondary", "#434a66"),
                    ("--text-tertiary", "#59617d"),
                    ("--accent", "#2e55c7"),
                    ("--text-on-accent", "#ffffff"),
                    ("--bg-send", "#2a3048"),
                    ("--text-on-send", "#ffffff"),
                    ("--status-running", "#2e55c7"),
                    ("--status-approval", "#8c5a00"),
                    ("--status-approval-text", "#8c5a00"),
                    ("--status-approval-bg", "rgba(140, 90, 0, 0.12)"),
                    ("--status-approval-bg-hover", "rgba(140, 90, 0, 0.2)"),
                    ("--status-done", "#347a2a"),
                    ("--status-error", "#c42847"),
                    ("--diff-add-bg", "#e6f6e6"),
                    ("--diff-del-bg", "#fde8ec"),
                    ("--bg-code", "#eef0f6"),
                    ("--text-code", "#2a3048"),
                ])),
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("tokyo-night".into()),
                light: Some("github-light".into()),
            }),
            background: None,
            fonts: Vec::new(),
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        },
        "nord" => SkinManifest {
            schema_version: 1,
            id: "nord".into(),
            name: "Nord".into(),
            author: Some("Braid Curated".into()),
            version: "1.0.0".into(),
            description: Some(
                "Arctic, north-bluish Polar Night (dark) and Snow Storm (light) palette.".into(),
            ),
            tags: vec!["builtin".into(), "arctic".into()],
            preview_swatches: vec![
                "#242933".into(),
                "#2e3440".into(),
                "#eceff4".into(),
                "#88c0d0".into(),
                "#a3be8c".into(),
            ],
            variants: SkinVariants {
                dark: Some(tokens(&[
                    ("--bg-app", "#242933"),
                    ("--bg-rail", "#242933"),
                    ("--bg-sidebar", "#242933"),
                    ("--bg-panel", "#2e3440"),
                    ("--bg-elevated", "#353c4a"),
                    ("--bg-subtle", "#3b4252"),
                    ("--bg-hover", "#434c5e"),
                    ("--bg-selected", "#4c566a"),
                    ("--border", "#3b4252"),
                    ("--border-subtle", "rgba(236, 239, 244, 0.06)"),
                    ("--border-strong", "#4c566a"),
                    ("--text-primary", "#eceff4"),
                    ("--text-secondary", "#d8dee9"),
                    ("--text-tertiary", "#b4becf"),
                    ("--accent", "#88c0d0"),
                    ("--text-on-accent", "#1d222b"),
                    ("--bg-send", "#eceff4"),
                    ("--text-on-send", "#242933"),
                    ("--status-running", "#88c0d0"),
                    ("--status-approval", "#ebcb8b"),
                    ("--status-approval-text", "#ebcb8b"),
                    ("--status-approval-bg", "rgba(235, 203, 139, 0.14)"),
                    ("--status-approval-bg-hover", "rgba(235, 203, 139, 0.22)"),
                    ("--status-done", "#a3be8c"),
                    ("--status-error", "#bf616a"),
                    ("--diff-add-bg", "rgba(163, 190, 140, 0.16)"),
                    ("--diff-del-bg", "rgba(191, 97, 106, 0.18)"),
                    ("--bg-code", "#262b36"),
                    ("--text-code", "#eceff4"),
                ])),
                light: Some(tokens(&[
                    ("--bg-app", "#eceff4"),
                    ("--bg-rail", "#eceff4"),
                    ("--bg-sidebar", "#eceff4"),
                    ("--bg-panel", "#f8fafc"),
                    ("--bg-elevated", "#ffffff"),
                    ("--bg-subtle", "#e5e9f0"),
                    ("--bg-hover", "#dce2ec"),
                    ("--bg-selected", "#d0d8e5"),
                    ("--border", "#d8dee9"),
                    ("--border-subtle", "rgba(46, 52, 64, 0.07)"),
                    ("--border-strong", "#bcc6d6"),
                    ("--text-primary", "#2e3440"),
                    ("--text-secondary", "#434c5e"),
                    ("--text-tertiary", "#556075"),
                    ("--accent", "#3d6b99"),
                    ("--text-on-accent", "#ffffff"),
                    ("--bg-send", "#2e3440"),
                    ("--text-on-send", "#ffffff"),
                    ("--status-running", "#3d6b99"),
                    ("--status-approval", "#8a5a12"),
                    ("--status-approval-text", "#8a5a12"),
                    ("--status-approval-bg", "rgba(138, 90, 18, 0.12)"),
                    ("--status-approval-bg-hover", "rgba(138, 90, 18, 0.2)"),
                    ("--status-done", "#407339"),
                    ("--status-error", "#b33845"),
                    ("--diff-add-bg", "#e7f3e5"),
                    ("--diff-del-bg", "#fae7e9"),
                    ("--bg-code", "#eef2f7"),
                    ("--text-code", "#2e3440"),
                ])),
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("nord".into()),
                light: Some("github-light".into()),
            }),
            background: None,
            fonts: Vec::new(),
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        },
        "rose-pine" => SkinManifest {
            schema_version: 1,
            id: "rose-pine".into(),
            name: "Rosé Pine".into(),
            author: Some("Braid Curated".into()),
            version: "1.0.0".into(),
            description: Some(
                "Warm natural pine, faux fur, and soho vibes in Main (dark) and Dawn (light)."
                    .into(),
            ),
            tags: vec!["builtin".into(), "warm".into()],
            preview_swatches: vec![
                "#191724".into(),
                "#1f1d2e".into(),
                "#e0def4".into(),
                "#ebbcba".into(),
                "#9ccfd8".into(),
            ],
            variants: SkinVariants {
                dark: Some(tokens(&[
                    ("--bg-app", "#191724"),
                    ("--bg-rail", "#191724"),
                    ("--bg-sidebar", "#191724"),
                    ("--bg-panel", "#1f1d2e"),
                    ("--bg-elevated", "#26233a"),
                    ("--bg-subtle", "#2c2842"),
                    ("--bg-hover", "#332e4d"),
                    ("--bg-selected", "#3c3659"),
                    ("--border", "#2c2842"),
                    ("--border-subtle", "rgba(224, 222, 244, 0.06)"),
                    ("--border-strong", "#403d52"),
                    ("--text-primary", "#e0def4"),
                    ("--text-secondary", "#c4bedd"),
                    ("--text-tertiary", "#a6a0c2"),
                    ("--accent", "#ebbcba"),
                    ("--text-on-accent", "#191724"),
                    ("--bg-send", "#e0def4"),
                    ("--text-on-send", "#191724"),
                    ("--status-running", "#9ccfd8"),
                    ("--status-approval", "#f6c177"),
                    ("--status-approval-text", "#f6c177"),
                    ("--status-approval-bg", "rgba(246, 193, 119, 0.14)"),
                    ("--status-approval-bg-hover", "rgba(246, 193, 119, 0.22)"),
                    ("--status-done", "#9ccfd8"),
                    ("--status-error", "#eb6f92"),
                    ("--diff-add-bg", "rgba(156, 207, 216, 0.16)"),
                    ("--diff-del-bg", "rgba(235, 111, 146, 0.16)"),
                    ("--bg-code", "#161420"),
                    ("--text-code", "#e0def4"),
                ])),
                light: Some(tokens(&[
                    ("--bg-app", "#faf4ed"),
                    ("--bg-rail", "#faf4ed"),
                    ("--bg-sidebar", "#faf4ed"),
                    ("--bg-panel", "#fffaf3"),
                    ("--bg-elevated", "#ffffff"),
                    ("--bg-subtle", "#f2e9e1"),
                    ("--bg-hover", "#ebe0d6"),
                    ("--bg-selected", "#e2d5c8"),
                    ("--border", "#e6dbd0"),
                    ("--border-subtle", "rgba(59, 53, 86, 0.07)"),
                    ("--border-strong", "#cfc1b5"),
                    ("--text-primary", "#3b3556"),
                    ("--text-secondary", "#575279"),
                    ("--text-tertiary", "#686285"),
                    ("--accent", "#9a4543"),
                    ("--text-on-accent", "#ffffff"),
                    ("--bg-send", "#3b3556"),
                    ("--text-on-send", "#ffffff"),
                    ("--status-running", "#286983"),
                    ("--status-approval", "#8c5308"),
                    ("--status-approval-text", "#8c5308"),
                    ("--status-approval-bg", "rgba(140, 83, 8, 0.12)"),
                    ("--status-approval-bg-hover", "rgba(140, 83, 8, 0.2)"),
                    ("--status-done", "#286983"),
                    ("--status-error", "#b43c5e"),
                    ("--diff-add-bg", "#e6f2f5"),
                    ("--diff-del-bg", "#fbe8ee"),
                    ("--bg-code", "#f4ede8"),
                    ("--text-code", "#3b3556"),
                ])),
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("rose-pine".into()),
                light: Some("rose-pine-dawn".into()),
            }),
            background: None,
            fonts: Vec::new(),
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        },
        _ => return None,
    };

    let contrast_warnings = compute_manifest_contrast_warnings(&manifest.variants);
    let summary = build_skin_summary(
        &manifest,
        SkinSummaryMeta {
            builtin: true,
            has_custom_css: false,
            has_effects_css: false,
            has_scene_sandbox: false,
            warnings: &contrast_warnings,
            installed_at: None,
            sha256: None,
            preview_asset: None,
        },
    );
    Some(SkinDetail {
        summary,
        manifest,
        custom_css: None,
        effects_css: None,
        scene_html: None,
        contrast_warnings,
        asset_files: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::SkinAssetInput;

    #[test]
    fn restores_only_the_unmodified_aquarium_manifest_saved_by_085() {
        let tmp = tempfile::tempdir().unwrap();
        let id = "coral-aquarium";
        let dir = tmp.path().join(id);
        let manifest = dir.join("manifest.json");
        // Exact output from the v0.8.5 installer, including its field order.
        let stripped = include_bytes!("../tests/fixtures/aquarium-v085.json");
        fs::create_dir_all(dir.join("assets/backgrounds")).unwrap();
        fs::create_dir_all(dir.join("assets/icons")).unwrap();
        fs::write(&manifest, stripped).unwrap();
        for name in ["reef", "water"] {
            fs::write(
                dir.join(format!("assets/backgrounds/{name}.webp")),
                b"RIFF0000WEBP",
            )
            .unwrap();
        }
        for name in ["fish", "bubble-plus", "reef", "fin", "bubbles"] {
            fs::write(dir.join(format!("assets/icons/{name}.svg")), b"<svg/>").unwrap();
        }
        let read = || {
            get_skin_sync(tmp.path(), id)
                .unwrap()
                .manifest
                .background
                .unwrap()
                .motion
        };
        let motion = read().expect("restore live animals on the first read");
        assert_eq!(motion.kind, SkinBackgroundMotionKind::Aquarium);
        assert_eq!((motion.speed, motion.intensity), (Some(1.0), Some(1.0)));
        assert_eq!(read(), Some(motion));
        assert_eq!(fs::read(&manifest).unwrap(), stripped);

        let mut edited: serde_json::Value = serde_json::from_slice(stripped).unwrap();
        edited["name"] = serde_json::json!("Custom reef");
        fs::write(&manifest, serde_json::to_vec(&edited).unwrap()).unwrap();
        assert!(read().is_none());
        edited["background"]["motion"] = serde_json::json!({"kind":"none"});
        fs::write(&manifest, serde_json::to_vec(&edited).unwrap()).unwrap();
        assert_eq!(read().unwrap().kind, SkinBackgroundMotionKind::None);
    }

    fn minimal_png() -> Vec<u8> {
        // Minimal valid 1x1 PNG signature + header bytes.
        vec![
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H',
            b'D', b'R',
        ]
    }

    fn minimal_woff2() -> Vec<u8> {
        vec![b'w', b'O', b'F', b'2', 0, 1, 0, 0]
    }

    fn minimal_gif() -> Vec<u8> {
        b"GIF89a\x01\x00\x01\x00\x00\x00\x00;".to_vec()
    }

    fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in entries {
                zip.start_file(*name, opts).unwrap();
                zip.write_all(data).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn all_five_builtin_presets_pass_wcag_aa_contrast_with_zero_warnings() {
        for id in BUILTIN_SKIN_IDS {
            let detail = build_builtin_detail(id).expect("builtin preset exists");
            assert!(detail.summary.builtin);
            assert_eq!(detail.summary.polarity, SkinPolarity::Dual);
            assert!(
                detail.contrast_warnings.is_empty(),
                "Built-in preset '{id}' has WCAG contrast warnings: {:?}",
                detail.contrast_warnings
            );
            assert_eq!(detail.summary.contrast_warning_count, 0);
        }
    }

    #[test]
    fn svg_sanitizer_strips_scripts_events_foreign_object_and_external_links() {
        let dirty = r##"<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>
<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)" onclick="steal()">
  <script>alert('xss')</script>
  <foreignObject width="10" height="10"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>
  <iframe src="https://evil.example"></iframe>
  <object data="https://evil.example/a"></object>
  <embed src="https://evil.example/b"/>
  <a href="javascript:alert(3)"><path d="M2 2h20" stroke="currentColor"/></a>
  <a xlink:href="&#x6a;avascript:alert(4)"><circle cx="12" cy="12" r="5" style="background:url(https://evil.example/t.png)"/></a>
  <use href="#safe-id"/>
  <use xlink:href="https://evil.example/sprite.svg#x"/>
</svg>"##;

        let cleaned = sanitize_svg(dirty).expect("sanitizes to safe svg");
        let lower = cleaned.to_ascii_lowercase();
        assert!(lower.contains("<svg"));
        assert!(lower.contains("<path"));
        assert!(lower.contains("href=\"#safe-id\""));
        assert!(!lower.contains("<script"));
        assert!(!lower.contains("foreignobject"));
        assert!(!lower.contains("<iframe"));
        assert!(!lower.contains("<object"));
        assert!(!lower.contains("<embed"));
        assert!(!lower.contains("onload"));
        assert!(!lower.contains("onclick"));
        assert!(!lower.contains("onerror"));
        assert!(!lower.contains("javascript:"));
        assert!(!lower.contains("https://evil.example"));
        assert!(!lower.contains("doctype"));
        assert!(!lower.contains("xml-stylesheet"));
        assert!(!lower.contains("url("));
    }

    #[test]
    fn css_validator_blocks_import_external_urls_and_escapes_while_allowing_local_assets() {
        let mut assets = HashSet::new();
        assets.insert("assets/bg/noise.png".to_owned());

        assert!(
            validate_custom_css(
                r#".app-shell { background-image: url("asset://assets/bg/noise.png"); }"#,
                &assets
            )
            .is_ok()
        );

        for bad in [
            r#"@import url("https://evil.example/a.css");"#,
            r#"@\69 mport "a.css";"#,
            r#".x { background: url(https://evil.example/bg.png); }"#,
            r#".x { background: url(http://evil.example/bg.png); }"#,
            r#".x { background: url(//evil.example/bg.png); }"#,
            r#".x { background: url(file:///etc/passwd); }"#,
            r#".x { background: url("asset://../secret.png"); }"#,
            r#".x { background: url("asset://assets/bg/missing.png"); }"#,
            r#".x { width: expression(alert(1)); }"#,
            r#".x { behavior: url(xss.htc); }"#,
            r#".x { -moz-binding: url(xss.xml); }"#,
            r#".x {} </style><script>alert(1)</script>"#,
        ] {
            assert!(
                validate_custom_css(bad, &assets).is_err(),
                "Expected CSS to be rejected: {bad}"
            );
        }
    }

    #[test]
    fn token_filter_strips_unknown_keys_and_rejects_malicious_values() {
        let mut map = BTreeMap::new();
        map.insert("--bg-app".into(), "#101218".into());
        map.insert("--evil-unknown-key".into(), "#ffffff".into());
        let filtered = validate_and_filter_token_map(map, "dark").unwrap();
        assert_eq!(
            filtered.get("--bg-app").map(String::as_str),
            Some("#101218")
        );
        assert!(!filtered.contains_key("--evil-unknown-key"));

        for bad_val in [
            "#111; } body { display: none",
            "url(https://evil.example/track.png)",
            "@import url(x)",
            "expression(alert(1))",
        ] {
            let mut bad_map = BTreeMap::new();
            bad_map.insert("--bg-app".into(), bad_val.into());
            assert!(
                validate_and_filter_token_map(bad_map, "dark").is_err(),
                "Expected token value rejection: {bad_val}"
            );
        }
    }

    #[tokio::test]
    async fn full_zip_json_directory_lifecycle_export_asset_read_and_unicode_paths() {
        let tmp = tempfile::tempdir().unwrap();
        // Verify Chinese characters + spaces in $BRAID_DATA_DIR and import/export paths.
        let data_dir = tmp.path().join("Braid 数据 目录");
        let store = Store::open_in(&data_dir).await.unwrap();

        // 1. Default list contains 5 built-in presets; deleting built-in is forbidden.
        let initial = list_skins(&store).await.unwrap();
        assert_eq!(initial.len(), 5);
        assert!(delete_skin(&store, "default").await.is_err());
        assert!(delete_skin(&store, "catppuccin").await.is_err());

        // 2. Install full .braid-skin ZIP with background, font, SVG icon (containing XSS to sanitize), and custom.css.
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "cyber-glass",
            "name": "Cyber Glass",
            "author": "Test Author",
            "version": "1.0.0",
            "variants": {
                "dark": {
                    "--bg-app": "#0c0f17",
                    "--bg-panel": "#131826",
                    "--text-primary": "#eef2ff",
                    "--accent": "#38bdf8",
                    "--text-on-accent": "#0c0f17",
                    "--unknown-dropped-token": "#ff00ff"
                }
            },
            "codeTheme": { "dark": "tokyo-night" },
            "background": {
                "app": {
                    "asset": "assets/bg/wall.png",
                    "fit": "cover",
                    "position": "center",
                    "opacity": 0.4,
                    "blurPx": 6.0,
                    "scrimOpacity": 0.5
                },
                "panelOpacity": 0.85,
                "panelBlurPx": 12.0
            },
            "fonts": [
                {
                    "family": "Cyber Mono",
                    "src": "assets/fonts/cyber.woff2",
                    "weight": "400 700",
                    "style": "normal"
                }
            ],
            "icons": {
                "appLogo": "assets/icons/logo.svg",
                "providerCodex": "assets/icons/codex.png"
            },
            "iconStrokeWidth": 1.6,
            "customCssPath": "custom.css"
        })
        .to_string();

        let dirty_svg = br#"<svg viewBox="0 0 24 24" onload="alert(1)"><script>x()</script><path d="M4 4h16" stroke="currentColor"/></svg>"#;
        let custom_css = br#".shell-main { background-image: url("asset://assets/bg/wall.png"); }"#;
        let png = minimal_png();
        let woff2 = minimal_woff2();

        let archive_bytes = build_zip_bytes(&[
            ("manifest.json", manifest_json.as_bytes()),
            ("custom.css", custom_css),
            ("assets/bg/wall.png", &png),
            ("assets/fonts/cyber.woff2", &woff2),
            ("assets/icons/logo.svg", dirty_svg),
            ("assets/icons/codex.png", &png),
        ]);
        let zip_path = tmp.path().join("导入 测试").join("cyber glass.braid-skin");
        fs::create_dir_all(zip_path.parent().unwrap()).unwrap();
        fs::write(&zip_path, &archive_bytes).unwrap();

        let installed = install_skin_from_path(&store, &zip_path.to_string_lossy())
            .await
            .unwrap();
        assert_eq!(installed.id, "cyber-glass");
        assert!(!installed.builtin);
        assert_eq!(installed.polarity, SkinPolarity::Dark);
        assert!(installed.has_background);
        assert!(installed.has_fonts);
        assert!(installed.has_icons);
        assert!(installed.has_custom_css);

        let detail = get_skin(&store, "cyber-glass").await.unwrap();
        assert!(
            !detail
                .manifest
                .variants
                .dark
                .as_ref()
                .unwrap()
                .contains_key("--unknown-dropped-token")
        );
        assert_eq!(detail.asset_files.len(), 4);

        // Read sanitized SVG asset via controlled reader.
        let svg_asset = read_skin_asset(&store, "cyber-glass", "assets/icons/logo.svg")
            .await
            .unwrap();
        assert_eq!(svg_asset.mime_type, "image/svg+xml");
        let svg_decoded =
            String::from_utf8(BASE64_STANDARD.decode(&svg_asset.data_base64).unwrap()).unwrap();
        assert!(!svg_decoded.contains("<script"));
        assert!(!svg_decoded.contains("onload"));
        assert!(svg_decoded.contains("<path"));

        // Path traversal on read_skin_asset MUST be rejected.
        assert!(
            read_skin_asset(&store, "cyber-glass", "../manifest.json")
                .await
                .is_err()
        );
        assert!(
            read_skin_asset(&store, "cyber-glass", "assets/../../braid.db")
                .await
                .is_err()
        );

        // 3. Activate skin, verify safe mode overrides startup load without deleting persisted settings.
        let saved_settings = set_skin_settings(
            &store,
            SkinSettings {
                active_skin_id: "cyber-glass".into(),
                allow_custom_css: true,
                registry_urls: vec!["https://skins.braid.dev/index.json".into()],
                safe_mode: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(saved_settings.active_skin_id, "cyber-glass");
        assert!(saved_settings.allow_custom_css);

        let safe = get_skin_settings_with_safe_mode(&store, true)
            .await
            .unwrap();
        assert!(safe.safe_mode);
        assert_eq!(safe.active_skin_id, "default");
        assert!(!safe.allow_custom_css);

        // 4. Export to Unicode directory path and re-import.
        let export_dir = tmp.path().join("导出 目录");
        fs::create_dir_all(&export_dir).unwrap();
        let exported_file = export_skin(&store, "cyber-glass", &export_dir.to_string_lossy())
            .await
            .unwrap();
        assert!(Path::new(&exported_file).is_file());
        assert!(exported_file.ends_with("cyber-glass.braid-skin"));

        // 5. Delete active skin -> automatically falls back to "default".
        delete_skin(&store, "cyber-glass").await.unwrap();
        let after_delete = get_skin_settings_with_safe_mode(&store, false)
            .await
            .unwrap();
        assert_eq!(after_delete.active_skin_id, "default");

        // Re-import from exported archive succeeds cleanly!
        let reimported = install_skin_from_path(&store, &exported_file)
            .await
            .unwrap();
        assert_eq!(reimported.id, "cyber-glass");

        // 6. Install from single-file .braid-theme.json and from directory.
        let json_skin = serde_json::json!({
            "schemaVersion": 1,
            "id": "solar-ink",
            "name": "Solar Ink",
            "variants": {
                "light": {
                    "--bg-app": "#fdf6e3",
                    "--bg-panel": "#ffffff",
                    "--text-primary": "#073642",
                    "--accent": "#268bd2",
                    "--text-on-accent": "#ffffff"
                }
            }
        })
        .to_string();
        let json_installed = install_skin_from_json(&store, &json_skin).await.unwrap();
        assert_eq!(json_installed.id, "solar-ink");
        assert_eq!(json_installed.polarity, SkinPolarity::Light);

        let dir_skin = tmp.path().join("本地皮肤 目录");
        fs::create_dir_all(dir_skin.join("assets/bg")).unwrap();
        fs::write(dir_skin.join("assets/bg/paper.png"), &png).unwrap();
        fs::write(
            dir_skin.join("manifest.json"),
            serde_json::json!({
                "schemaVersion": 1,
                "id": "folder-skin",
                "name": "Folder Skin",
                "variants": { "dark": { "--bg-app": "#121318" } },
                "background": {
                    "sidebar": {
                        "asset": "assets/bg/paper.png",
                        "fit": "tile",
                        "opacity": 0.25,
                        "blurPx": 0.0,
                        "scrimOpacity": 0.6
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let dir_installed = install_skin_from_path(&store, &dir_skin.to_string_lossy())
            .await
            .unwrap();
        assert_eq!(dir_installed.id, "folder-skin");
        assert!(dir_installed.has_background);

        // 7. Save custom skin directly via SaveCustomSkinInput (WP-122 contract).
        let custom_saved = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: SkinManifest {
                    schema_version: 1,
                    id: "studio-draft".into(),
                    name: "Studio Draft".into(),
                    author: Some("Designer".into()),
                    version: "0.1.0".into(),
                    description: None,
                    tags: vec!["custom".into()],
                    preview_swatches: vec![],
                    variants: SkinVariants {
                        dark: Some(tokens(&[("--bg-app", "#14161f"), ("--accent", "#ff79c6")])),
                        light: None,
                    },
                    code_theme: Some(SkinCodeTheme {
                        dark: Some("dracula".into()),
                        light: None,
                    }),
                    background: Some(SkinBackgroundConfig {
                        app: Some(SkinBackgroundLayer {
                            asset: "assets/bg/bg.png".into(),
                            fit: SkinBackgroundFit::Cover,
                            position: Some("center".into()),
                            opacity: 0.3,
                            blur_px: 2.0,
                            scrim_opacity: 0.5,
                            poster_asset: None,
                        }),
                        sidebar: None,
                        conversation: None,
                        panel_opacity: Some(0.9),
                        panel_blur_px: Some(8.0),
                        composer_opacity: Some(0.62),
                        composer_blur_px: Some(12.0),
                        motion: None,
                        scene_effects: vec![],
                        scene_layers: vec![],
                        scene_sandbox: None,
                        scene_aspect_ratio: None,
                    }),
                    fonts: vec![],
                    icons: BTreeMap::from([(
                        SkinIconSlot::NavSettings,
                        "assets/icons/gear.svg".into(),
                    )]),
                    icon_stroke_width: Some(1.8),
                    custom_css_path: None,
                    effects_css_path: None,
                    effects: None,
                },
                custom_css: Some(".app-shell { letter-spacing: 0.01em; }".into()),
                effects_css: None,
                scene_html: None,
                assets: vec![
                    SkinAssetInput {
                        relative_path: "assets/bg/bg.png".into(),
                        data_base64: BASE64_STANDARD.encode(&png),
                    },
                    SkinAssetInput {
                        relative_path: "assets/icons/gear.svg".into(),
                        data_base64: BASE64_STANDARD.encode(
                            b"<svg viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></svg>",
                        ),
                    },
                ],
                preserve_existing_assets: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(custom_saved.id, "studio-draft");
        assert!(custom_saved.has_custom_css);
        assert!(custom_saved.has_icons);
    }

    #[tokio::test]
    async fn archive_security_rejects_zip_slip_symlinks_forbidden_files_and_oversized_bombs() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let ok_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "bad-pack",
            "name": "Bad Pack",
            "variants": { "dark": { "--bg-app": "#111316" } }
        })
        .to_string();

        // 1. Zip-Slip (`..` traversal)
        let zip_slip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("../escape.png", &minimal_png()),
        ]);
        assert!(install_skin_archive_bytes(&store, zip_slip).await.is_err());

        // 2. Absolute path
        let abs_zip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("/etc/passwd.png", &minimal_png()),
        ]);
        assert!(install_skin_archive_bytes(&store, abs_zip).await.is_err());

        // 3. Forbidden .js and .html files
        let js_zip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("assets/evil.js", b"alert(1)"),
        ]);
        assert!(install_skin_archive_bytes(&store, js_zip).await.is_err());

        let html_zip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("index.html", b"<html><script>alert(1)</script></html>"),
        ]);
        assert!(install_skin_archive_bytes(&store, html_zip).await.is_err());

        // 4. Symlink entry inside ZIP
        let mut symlink_cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut symlink_cursor);
            let opts = SimpleFileOptions::default();
            zip.start_file("manifest.json", opts).unwrap();
            zip.write_all(ok_manifest.as_bytes()).unwrap();
            zip.add_symlink("assets/icons/link.svg", "/etc/passwd", opts)
                .unwrap();
            zip.finish().unwrap();
        }
        assert!(
            install_skin_archive_bytes(&store, symlink_cursor.into_inner())
                .await
                .is_err()
        );

        // 5. Oversized CSS (> 512 KiB) & zip-bomb compression check
        let huge_css = "a".repeat(MAX_SVG_CSS_BYTES + 1024);
        let bomb_zip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("custom.css", huge_css.as_bytes()),
        ]);
        assert!(install_skin_archive_bytes(&store, bomb_zip).await.is_err());

        // 6. Oversized image (> 8 MiB highly compressible payload)
        let mut huge_png = minimal_png();
        huge_png.resize(MAX_IMAGE_BYTES + 4096, 0);
        let img_bomb = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("assets/bg/huge.png", &huge_png),
        ]);
        assert!(install_skin_archive_bytes(&store, img_bomb).await.is_err());

        // 7. Oversized custom CSS with @import inside archive
        let import_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "bad-css",
            "name": "Bad CSS",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "customCssPath": "custom.css"
        })
        .to_string();
        let bad_css_zip = build_zip_bytes(&[
            ("manifest.json", import_manifest.as_bytes()),
            ("custom.css", b"@import url('https://evil.example/a.css');"),
        ]);
        assert!(
            install_skin_archive_bytes(&store, bad_css_zip)
                .await
                .is_err()
        );

        // 8. Directory symlink rejected
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let evil_dir = tmp.path().join("evil-dir-skin");
            fs::create_dir_all(evil_dir.join("assets/icons")).unwrap();
            fs::write(evil_dir.join("manifest.json"), &ok_manifest).unwrap();
            let secret = tmp.path().join("secret.svg");
            fs::write(&secret, "<svg></svg>").unwrap();
            symlink(&secret, evil_dir.join("assets/icons/link.svg")).unwrap();
            assert!(
                install_skin_from_path(&store, &evil_dir.to_string_lossy())
                    .await
                    .is_err()
            );
        }

        // 9. Windows drive-letter traversal rejected
        let win_drive_zip = build_zip_bytes(&[
            ("manifest.json", ok_manifest.as_bytes()),
            ("C:\\Windows\\evil.png", &minimal_png()),
        ]);
        assert!(
            install_skin_archive_bytes(&store, win_drive_zip)
                .await
                .is_err()
        );

        // 10. File count > 128 rejected
        let mut many_entries: Vec<(String, Vec<u8>)> =
            vec![("manifest.json".into(), ok_manifest.as_bytes().to_vec())];
        for i in 0..=MAX_FILES_IN_PACKAGE {
            many_entries.push((format!("assets/icons/i{i}.png"), minimal_png()));
        }
        let many_refs: Vec<(&str, &[u8])> = many_entries
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_slice()))
            .collect();
        let many_zip = build_zip_bytes(&many_refs);
        assert!(install_skin_archive_bytes(&store, many_zip).await.is_err());

        // 11. Total uncompressed > 25 MiB across multiple valid images rejected
        let mut four_mb_png = minimal_png();
        four_mb_png.resize(6 * 1024 * 1024, 0);
        let mut total_bomb_entries: Vec<(String, Vec<u8>)> =
            vec![("manifest.json".into(), ok_manifest.as_bytes().to_vec())];
        for i in 0..5 {
            total_bomb_entries.push((format!("assets/bg/layer{i}.png"), four_mb_png.clone()));
        }
        let total_bomb_refs: Vec<(&str, &[u8])> = total_bomb_entries
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_slice()))
            .collect();
        let total_bomb_zip = build_zip_bytes(&total_bomb_refs);
        assert!(
            install_skin_archive_bytes(&store, total_bomb_zip)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn wrapped_folder_zip_low_contrast_warnings_builtin_export_and_preserve_assets() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();

        // 1. Safe-skin env parser
        assert!(parse_safe_skin_env(Some("1")));
        assert!(parse_safe_skin_env(Some(" true ")));
        assert!(parse_safe_skin_env(Some("YES")));
        assert!(!parse_safe_skin_env(Some("0")));
        assert!(!parse_safe_skin_env(Some("false")));
        assert!(!parse_safe_skin_env(None));

        // 2. Single-root-folder ZIP with low-contrast tokens installs with non-blocking warnings.
        let low_contrast_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "fog-theme",
            "name": "Fog Theme",
            "variants": {
                "dark": {
                    "--bg-app": "#222222",
                    "--bg-panel": "#262626",
                    "--text-primary": "#333333",
                    "--text-secondary": "#383838"
                }
            },
            "icons": {
                "appLogo": "assets/icons/logo.png"
            }
        })
        .to_string();
        let wrapped_zip = build_zip_bytes(&[
            (
                "fog-theme-v1/manifest.json",
                low_contrast_manifest.as_bytes(),
            ),
            ("fog-theme-v1/assets/icons/logo.png", &minimal_png()),
            ("__MACOSX/._manifest.json", b"junk"),
        ]);
        let installed = install_skin_archive_bytes(&store, wrapped_zip)
            .await
            .unwrap();
        assert_eq!(installed.id, "fog-theme");
        assert!(installed.contrast_warning_count > 0);
        let detail = get_skin(&store, "fog-theme").await.unwrap();
        assert!(!detail.contrast_warnings.is_empty());

        // 3. save_custom_skin with preserve_existing_assets keeps existing logo.png without re-uploading it.
        let mut updated_manifest = detail.manifest.clone();
        updated_manifest.name = "Fog Theme Updated".into();
        let updated = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: updated_manifest,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![],
                preserve_existing_assets: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(updated.name, "Fog Theme Updated");
        assert!(updated.has_icons);
        let logo = read_skin_asset(&store, "fog-theme", "assets/icons/logo.png")
            .await
            .unwrap();
        assert_eq!(logo.mime_type, "image/png");

        // 4. Built-in preset export produces a valid ZIP containing manifest.json.
        let export_path = tmp.path().join("catppuccin.braid-skin");
        let written = export_skin(&store, "catppuccin", &export_path.to_string_lossy())
            .await
            .unwrap();
        let zip_bytes = fs::read(&written).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(zip_bytes)).unwrap();
        let mut entry = archive.by_name("manifest.json").unwrap();
        let mut content = String::new();
        entry.read_to_string(&mut content).unwrap();
        let exported_manifest: SkinManifest = serde_json::from_str(&content).unwrap();
        assert_eq!(exported_manifest.id, "catppuccin");
    }

    #[tokio::test]
    async fn expressive_effects_motion_gif_icon_slots_and_preview_asset_priority() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();
        let gif = minimal_gif();

        let manifest: SkinManifest = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1,
            "id": "expressive-skin",
            "name": "Expressive Skin",
            "version": "1.0.0",
            "variants": { "dark": { "--bg-app": "#101018", "--accent": "#38bdf8" } },
            "background": {
                "app": {
                    "asset": "assets/bg/app.gif",
                    "fit": "cover",
                    "opacity": 0.7,
                    "blurPx": 0,
                    "scrimOpacity": 0.2
                },
                "conversation": {
                    "asset": "assets/bg/conv.png",
                    "fit": "cover",
                    "opacity": 0.5,
                    "blurPx": 0,
                    "scrimOpacity": 0.2
                },
                "sidebar": {
                    "asset": "assets/bg/side.png",
                    "fit": "tile",
                    "opacity": 0.4,
                    "blurPx": 0,
                    "scrimOpacity": 0.2
                },
                "motion": { "kind": "petals", "intensity": 0.65, "speed": 1.25 }
            },
            "icons": {
                "statusRunning": "assets/icons/run.gif",
                "navThemeToggle": "assets/icons/theme.png",
                "navQuota": "assets/icons/quota.png",
                "folderClosed": "assets/icons/folder.png",
                "folderOpen": "assets/icons/folder.png",
                "folderRemote": "assets/icons/folder.png",
                "folderScheduled": "assets/icons/folder.png",
                "folderRunning": "assets/icons/run.gif"
            },
            "effects": {
                "runningEffect": "sparkle",
                "dockStyle": "glow",
                "folderStyle": "badge",
                "projectRunningEffect": "aurora"
            }
        }))
        .expect("parse expressive manifest");

        let mut assets = vec![
            SkinAssetInput {
                relative_path: "assets/bg/app.gif".into(),
                data_base64: BASE64_STANDARD.encode(&gif),
            },
            SkinAssetInput {
                relative_path: "assets/bg/conv.png".into(),
                data_base64: BASE64_STANDARD.encode(&png),
            },
            SkinAssetInput {
                relative_path: "assets/bg/side.png".into(),
                data_base64: BASE64_STANDARD.encode(&png),
            },
            SkinAssetInput {
                relative_path: "assets/icons/run.gif".into(),
                data_base64: BASE64_STANDARD.encode(&gif),
            },
        ];
        for path in [
            "assets/icons/theme.png",
            "assets/icons/quota.png",
            "assets/icons/folder.png",
        ] {
            assets.push(SkinAssetInput {
                relative_path: path.into(),
                data_base64: BASE64_STANDARD.encode(&png),
            });
        }

        let installed = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: manifest.clone(),
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets,
                preserve_existing_assets: false,
            },
        )
        .await
        .expect("install expressive skin");
        assert_eq!(
            installed.preview_asset.as_deref(),
            Some("assets/bg/app.gif")
        );

        let detail = get_skin(&store, "expressive-skin").await.unwrap();
        let effects = detail.manifest.effects.as_ref().expect("effects persisted");
        assert_eq!(effects.running_effect, Some(SkinRunningEffect::Sparkle));
        assert_eq!(effects.dock_style, Some(SkinDockStyle::Glow));
        assert_eq!(effects.folder_style, Some(SkinFolderStyle::Badge));
        assert_eq!(
            effects.project_running_effect,
            Some(SkinProjectRunningEffect::Aurora)
        );
        let motion = detail
            .manifest
            .background
            .as_ref()
            .and_then(|bg| bg.motion.as_ref())
            .expect("motion persisted");
        assert_eq!(motion.kind, SkinBackgroundMotionKind::Petals);
        assert_eq!(motion.intensity, Some(0.65));
        assert_eq!(motion.speed, Some(1.25));
        assert_eq!(
            detail
                .manifest
                .icons
                .get(&SkinIconSlot::StatusRunning)
                .map(String::as_str),
            Some("assets/icons/run.gif")
        );
        assert_eq!(
            detail
                .manifest
                .icons
                .get(&SkinIconSlot::FolderScheduled)
                .map(String::as_str),
            Some("assets/icons/folder.png")
        );
        assert_eq!(
            detail
                .manifest
                .icons
                .get(&SkinIconSlot::FolderRunning)
                .map(String::as_str),
            Some("assets/icons/run.gif")
        );

        let gif_asset = read_skin_asset(&store, "expressive-skin", "assets/icons/run.gif")
            .await
            .expect("read gif icon");
        assert_eq!(gif_asset.mime_type, "image/gif");
        assert_eq!(gif_asset.size, gif.len() as u64);
        let bg_gif = read_skin_asset(&store, "expressive-skin", "assets/bg/app.gif")
            .await
            .expect("read gif background");
        assert_eq!(bg_gif.mime_type, "image/gif");

        // Preview asset priority: app -> conversation -> sidebar.
        // Install valid conversation-first skin with full assets.
        let mut conv_manifest_val = manifest.clone();
        conv_manifest_val.id = "conv-preview-2".into();
        conv_manifest_val.background.as_mut().unwrap().app = None;
        conv_manifest_val.icons.clear();
        let conv_assets = vec![
            SkinAssetInput {
                relative_path: "assets/bg/conv.png".into(),
                data_base64: BASE64_STANDARD.encode(&png),
            },
            SkinAssetInput {
                relative_path: "assets/bg/side.png".into(),
                data_base64: BASE64_STANDARD.encode(&png),
            },
        ];
        let conv_summary = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: conv_manifest_val,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: conv_assets,
                preserve_existing_assets: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            conv_summary.preview_asset.as_deref(),
            Some("assets/bg/conv.png")
        );

        let mut side_manifest = manifest.clone();
        side_manifest.id = "side-preview".into();
        {
            let bg = side_manifest.background.as_mut().unwrap();
            bg.app = None;
            bg.conversation = None;
            bg.motion = None;
        }
        side_manifest.icons.clear();
        side_manifest.effects = None;
        let side_summary = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: side_manifest,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![SkinAssetInput {
                    relative_path: "assets/bg/side.png".into(),
                    data_base64: BASE64_STANDARD.encode(&png),
                }],
                preserve_existing_assets: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            side_summary.preview_asset.as_deref(),
            Some("assets/bg/side.png")
        );

        // Root-level preview.png fallback for a skin without background images.
        let root_preview_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "preview-only",
            "name": "Preview Only",
            "variants": { "dark": { "--bg-app": "#111316" } }
        })
        .to_string();
        let root_preview_zip = build_zip_bytes(&[
            ("manifest.json", root_preview_manifest.as_bytes()),
            ("preview.png", &png),
        ]);
        let root_preview_summary = install_skin_archive_bytes(&store, root_preview_zip)
            .await
            .expect("install root preview skin");
        assert_eq!(
            root_preview_summary.preview_asset.as_deref(),
            Some("preview.png")
        );
        let preview_asset = read_skin_asset(&store, "preview-only", "preview.png")
            .await
            .expect("read root preview asset");
        assert_eq!(preview_asset.mime_type, "image/png");

        // Legacy skin without effects/motion installs cleanly with preview_asset None.
        let legacy_summary = install_skin_from_json(
            &store,
            &serde_json::json!({
                "schemaVersion": 1,
                "id": "legacy-expressive",
                "name": "Legacy Expressive",
                "variants": { "dark": { "--bg-app": "#101010" } }
            })
            .to_string(),
        )
        .await
        .unwrap();
        assert!(legacy_summary.preview_asset.is_none());
        let legacy_detail = get_skin(&store, "legacy-expressive").await.unwrap();
        assert!(legacy_detail.manifest.effects.is_none());
    }

    #[tokio::test]
    async fn rejects_out_of_range_motion_fake_gif_and_invalid_icon_extension() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();
        let gif = minimal_gif();

        let base_manifest: SkinManifest = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1,
            "id": "motion-bounds",
            "name": "Motion Bounds",
            "variants": { "dark": { "--bg-app": "#111316" } }
        }))
        .unwrap();

        for (intensity, speed, expect_field) in [
            (Some(0.05), Some(1.0), "background.motion.intensity"),
            (Some(1.01), Some(1.0), "background.motion.intensity"),
            (Some(0.5), Some(0.2), "background.motion.speed"),
            (Some(0.5), Some(2.1), "background.motion.speed"),
        ] {
            let mut manifest = base_manifest.clone();
            manifest.background = Some(SkinBackgroundConfig {
                motion: Some(
                    serde_json::from_value(serde_json::json!({
                        "kind": "aurora",
                        "intensity": intensity,
                        "speed": speed
                    }))
                    .unwrap(),
                ),
                ..Default::default()
            });
            let err = save_custom_skin(
                &store,
                SaveCustomSkinInput {
                    manifest,
                    custom_css: None,
                    effects_css: None,
                    scene_html: None,
                    assets: vec![],
                    preserve_existing_assets: false,
                },
            )
            .await
            .expect_err("out-of-range motion must be rejected");
            assert!(
                err.message.contains(expect_field),
                "expected {expect_field} error, got: {}",
                err.message
            );
        }

        // Valid GIF magic bytes pass, forged GIF header is rejected.
        let mut gif_manifest = base_manifest.clone();
        gif_manifest.id = "gif-ok".into();
        let ok_summary = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: gif_manifest,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![SkinAssetInput {
                    relative_path: "assets/bg/ok.gif".into(),
                    data_base64: BASE64_STANDARD.encode(&gif),
                }],
                preserve_existing_assets: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(ok_summary.id, "gif-ok");

        let mut fake_manifest = base_manifest.clone();
        fake_manifest.id = "gif-fake".into();
        let err = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: fake_manifest,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![SkinAssetInput {
                    relative_path: "assets/bg/fake.gif".into(),
                    data_base64: BASE64_STANDARD.encode(b"GIF89x-not-a-gif"),
                }],
                preserve_existing_assets: false,
            },
        )
        .await
        .expect_err("forged gif must be rejected");
        assert!(err.message.contains("file signature"), "{}", err.message);

        let mut icon_manifest = base_manifest.clone();
        icon_manifest.id = "icon-avif".into();
        icon_manifest.icons =
            BTreeMap::from([(SkinIconSlot::StatusRunning, "assets/icons/run.avif".into())]);
        let mut avif_bytes = vec![0u8; 16];
        avif_bytes[4..8].copy_from_slice(b"ftyp");
        let err = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: icon_manifest,
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![SkinAssetInput {
                    relative_path: "assets/icons/run.avif".into(),
                    data_base64: BASE64_STANDARD.encode(&avif_bytes),
                }],
                preserve_existing_assets: false,
            },
        )
        .await
        .expect_err("icon slot must reject non svg/png/webp/gif");
        assert!(err.message.contains("Icon slot asset"), "{}", err.message);

        // Root preview with forged GIF signature is rejected as well.
        let preview_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "preview-fake-gif",
            "name": "Preview Fake Gif",
            "variants": { "dark": { "--bg-app": "#111316" } }
        })
        .to_string();
        let fake_preview_zip = build_zip_bytes(&[
            ("manifest.json", preview_manifest.as_bytes()),
            ("preview.gif", b"NOTGIF"),
            ("assets/bg/ok.png", &png),
        ]);
        assert!(
            install_skin_archive_bytes(&store, fake_preview_zip)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn forward_compat_downgrades_unknown_future_enums_while_preserving_security_guardrails() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();
        let safe_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></svg>";
        let dirty_future_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\"><script>alert(1)</script><rect width=\"10\" height=\"10\" onclick=\"alert(2)\"/></svg>";

        // 1. Archive with unknown future motion.kind, unknown icons slot, unknown effects fields,
        //    and unknown background.fit installs cleanly with graceful downgrade and SVG sanitization.
        let future_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "future-compat-skin",
            "name": "Future Compat Skin",
            "version": "3.0.0",
            "variants": {
                "dark": {
                    "--bg-app": "#0e121a",
                    "--bg-panel": "#161d29",
                    "--text-primary": "#eef4ff",
                    "--accent": "#38bdf8",
                    "--text-on-accent": "#07131e"
                }
            },
            "background": {
                "app": {
                    "asset": "assets/bg/app.png",
                    "fit": "parallax",
                    "opacity": 0.9,
                    "blurPx": 0,
                    "scrimOpacity": 0.12
                },
                "panelOpacity": 0.68,
                "panelBlurPx": 4,
                "motion": {
                    "kind": "meteor",
                    "intensity": 0.6,
                    "speed": 1.1
                }
            },
            "icons": {
                "appLogo": "assets/icons/logo.svg",
                "futureSlot": "assets/icons/future.svg"
            },
            "effects": {
                "runningEffect": "wave",
                "dockStyle": "glassIsland",
                "folderStyle": "neonTab",
                "projectRunningEffect": "hologram",
                "composerStyle": "crystalDeck",
                "composerEffect": "plasmaArc"
            }
        })
        .to_string();

        let future_zip = build_zip_bytes(&[
            ("manifest.json", future_manifest.as_bytes()),
            ("assets/bg/app.png", &png),
            ("assets/icons/logo.svg", safe_svg),
            ("assets/icons/future.svg", dirty_future_svg),
        ]);
        let summary = install_skin_archive_bytes(&store, future_zip)
            .await
            .expect("future enum manifest should gracefully downgrade and install");
        assert_eq!(summary.id, "future-compat-skin");
        assert!(summary.has_background);
        assert!(summary.has_icons);

        let detail = get_skin(&store, "future-compat-skin")
            .await
            .expect("get downgraded skin");
        let bg = detail
            .manifest
            .background
            .as_ref()
            .expect("background kept");
        assert!(
            bg.motion.is_none(),
            "unknown motion.kind should degrade by removing motion layer"
        );
        assert_eq!(
            bg.app.as_ref().expect("app layer kept").fit,
            SkinBackgroundFit::Cover
        );
        assert_eq!(detail.manifest.icons.len(), 1);
        assert_eq!(
            detail
                .manifest
                .icons
                .get(&SkinIconSlot::AppLogo)
                .map(String::as_str),
            Some("assets/icons/logo.svg")
        );
        let effects = detail.manifest.effects.as_ref().expect("known effect kept");
        assert_eq!(effects.running_effect, Some(SkinRunningEffect::Wave));
        assert!(effects.dock_style.is_none());
        assert!(effects.folder_style.is_none());
        assert!(effects.project_running_effect.is_none());
        assert!(effects.composer_style.is_none());
        assert!(effects.composer_effect.is_none());

        // Even unreferenced future SVG assets are still sanitized on install!
        let sanitized_future =
            read_skin_asset(&store, "future-compat-skin", "assets/icons/future.svg")
                .await
                .expect("read sanitized future svg");
        let decoded_svg = String::from_utf8(
            BASE64_STANDARD
                .decode(&sanitized_future.data_base64)
                .unwrap(),
        )
        .unwrap();
        assert!(!decoded_svg.contains("<script"));
        assert!(!decoded_svg.contains("onclick"));

        // 2. When ALL effects fields are unknown, effects degrades cleanly to None.
        let all_unknown_effects = serde_json::json!({
            "schemaVersion": 1,
            "id": "future-effects-only",
            "name": "Future Effects Only",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "effects": { "projectRunningEffect": "hologram" }
        })
        .to_string();
        install_skin_from_json(&store, &all_unknown_effects)
            .await
            .expect("install skin with all unknown effects");
        let effects_detail = get_skin(&store, "future-effects-only").await.unwrap();
        assert!(effects_detail.manifest.effects.is_none());

        // 3. Loading an already-on-disk manifest with future enums (simulating app downgrade) also succeeds.
        let on_disk_manifest = themes_dir_for_store(&store)
            .join("future-effects-only")
            .join("manifest.json");
        fs::write(&on_disk_manifest, &all_unknown_effects).unwrap();
        let reloaded = get_skin(&store, "future-effects-only")
            .await
            .expect("load_installed_detail_sync should gracefully downgrade on disk");
        assert!(reloaded.manifest.effects.is_none());

        // 4. Security guardrails remain strictly enforced alongside future enum fields.
        let zip_slip_with_future = build_zip_bytes(&[
            ("manifest.json", future_manifest.as_bytes()),
            ("assets/bg/app.png", &png),
            ("assets/icons/logo.svg", safe_svg),
            ("../escape.png", &png),
        ]);
        assert!(
            install_skin_archive_bytes(&store, zip_slip_with_future)
                .await
                .is_err()
        );

        let js_with_future = build_zip_bytes(&[
            ("manifest.json", future_manifest.as_bytes()),
            ("assets/bg/app.png", &png),
            ("assets/icons/logo.svg", safe_svg),
            ("assets/evil.js", b"alert(1)"),
        ]);
        assert!(
            install_skin_archive_bytes(&store, js_with_future)
                .await
                .is_err()
        );

        let bad_css_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "future-bad-css",
            "name": "Future Bad CSS",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "effects": { "projectRunningEffect": "hologram" },
            "customCssPath": "custom.css"
        })
        .to_string();
        let bad_css_zip = build_zip_bytes(&[
            ("manifest.json", bad_css_manifest.as_bytes()),
            ("custom.css", b"@import url('https://evil.example/a.css');"),
        ]);
        assert!(
            install_skin_archive_bytes(&store, bad_css_zip)
                .await
                .is_err()
        );

        let bad_schema = serde_json::json!({
            "schemaVersion": 2,
            "id": "future-schema-v2",
            "name": "Future Schema V2",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "effects": { "projectRunningEffect": "hologram" }
        })
        .to_string();
        assert!(install_skin_from_json(&store, &bad_schema).await.is_err());
    }

    fn minimal_webm() -> Vec<u8> {
        let mut bytes = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01];
        bytes.extend_from_slice(&[0x42, 0x82, 0x84, b'w', b'e', b'b', b'm']);
        bytes
    }

    fn minimal_mp4() -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 0x18]);
        bytes.extend_from_slice(b"ftyp");
        bytes.extend_from_slice(b"isom");
        bytes.extend_from_slice(&[0x00, 0x00, 0x02, 0x00]);
        bytes.extend_from_slice(b"isommp41");
        bytes
    }

    #[tokio::test]
    async fn scene_effects_validate_bounds_color_limit_and_forward_compat_downgrade() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();

        // 1. Valid manifest using all 6 scene effect kinds + sceneAspectRatio installs & round-trips.
        let valid_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "living-scene-valid",
            "name": "Living Scene Valid",
            "variants": { "dark": { "--bg-app": "#0b1320", "--text-primary": "#eef4fb" } },
            "background": {
                "app": {
                    "asset": "assets/bg/scene.png",
                    "fit": "cover",
                    "position": "center bottom",
                    "opacity": 0.92,
                    "blurPx": 0,
                    "scrimOpacity": 0.12
                },
                "sceneAspectRatio": 1.7778,
                "sceneEffects": [
                    { "kind": "flicker", "x": 0.64, "y": 0.75, "size": 0.045, "color": "#ffcf7a", "intensity": 0.8, "speed": 1.1 },
                    { "kind": "smoke", "x": 0.67, "y": 0.62, "size": 0.06, "color": "#dbe7f5", "intensity": 0.6, "speed": 0.85, "angleDeg": 22.0 },
                    { "kind": "twinkle", "x": 0.55, "y": 0.08, "size": 0.02, "color": "#fff", "intensity": 0.75, "speed": 0.9 },
                    { "kind": "glow", "x": 0.67, "y": 0.21, "size": 0.14, "color": "#dbeeff", "intensity": 0.55, "speed": 0.6 },
                    { "kind": "beam", "x": 0.86, "y": 0.41, "size": 0.28, "color": "#ffe4a8", "intensity": 0.5, "speed": 0.7, "angleDeg": -175.0 },
                    { "kind": "shimmer", "x": 0.52, "y": 0.82, "size": 0.2, "color": "#8ec5ff", "intensity": 0.45, "speed": 0.8 }
                ]
            }
        })
        .to_string();
        let valid_zip = build_zip_bytes(&[
            ("manifest.json", valid_manifest.as_bytes()),
            ("assets/bg/scene.png", &png),
        ]);
        let summary = install_skin_archive_bytes(&store, valid_zip)
            .await
            .expect("valid sceneEffects skin installs");
        assert!(summary.has_background);
        let detail = get_skin(&store, "living-scene-valid").await.unwrap();
        let bg = detail.manifest.background.as_ref().unwrap();
        assert_eq!(bg.scene_effects.len(), 6);
        assert_eq!(bg.scene_effects[0].kind, SkinSceneEffectKind::Flicker);
        assert_eq!(bg.scene_effects[1].kind, SkinSceneEffectKind::Smoke);
        assert_eq!(bg.scene_effects[1].angle_deg, Some(22.0));
        assert_eq!(bg.scene_effects[4].kind, SkinSceneEffectKind::Beam);
        assert_eq!(bg.scene_effects[5].kind, SkinSceneEffectKind::Shimmer);
        assert!((bg.scene_aspect_ratio.unwrap() - 1.7778).abs() < 1e-4);

        // 2. Exceeding MAX_SCENE_EFFECTS (> 24) is rejected with CONFLICT.
        let too_many_effects: Vec<serde_json::Value> = (0..=MAX_SCENE_EFFECTS)
            .map(|i| {
                serde_json::json!({
                    "kind": "twinkle",
                    "x": (i as f32) / 30.0,
                    "y": 0.2
                })
            })
            .collect();
        let too_many_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "too-many-scene-effects",
            "name": "Too Many Effects",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "background": { "sceneEffects": too_many_effects }
        })
        .to_string();
        let err = install_skin_from_json(&store, &too_many_json)
            .await
            .expect_err("> 24 sceneEffects must be rejected");
        assert_eq!(err.code, BraidError::CONFLICT);
        assert!(err.message.contains("24"), "{}", err.message);

        // 3. Out-of-range coordinates, sizes, intensity, speed, angleDeg, and aspect ratio rejected.
        let invalid_cases = [
            (
                serde_json::json!({ "kind": "flicker", "x": -0.01, "y": 0.5 }),
                "sceneEffects[0].x",
            ),
            (
                serde_json::json!({ "kind": "flicker", "x": 1.05, "y": 0.5 }),
                "sceneEffects[0].x",
            ),
            (
                serde_json::json!({ "kind": "flicker", "x": 0.5, "y": -0.1 }),
                "sceneEffects[0].y",
            ),
            (
                serde_json::json!({ "kind": "flicker", "x": 0.5, "y": 1.01 }),
                "sceneEffects[0].y",
            ),
            (
                serde_json::json!({ "kind": "glow", "x": 0.5, "y": 0.5, "size": 0.005 }),
                "sceneEffects[0].size",
            ),
            (
                serde_json::json!({ "kind": "glow", "x": 0.5, "y": 0.5, "size": 0.55 }),
                "sceneEffects[0].size",
            ),
            (
                serde_json::json!({ "kind": "glow", "x": 0.5, "y": 0.5, "intensity": 0.05 }),
                "sceneEffects[0].intensity",
            ),
            (
                serde_json::json!({ "kind": "glow", "x": 0.5, "y": 0.5, "intensity": 1.2 }),
                "sceneEffects[0].intensity",
            ),
            (
                serde_json::json!({ "kind": "smoke", "x": 0.5, "y": 0.5, "speed": 0.1 }),
                "sceneEffects[0].speed",
            ),
            (
                serde_json::json!({ "kind": "smoke", "x": 0.5, "y": 0.5, "speed": 2.5 }),
                "sceneEffects[0].speed",
            ),
            (
                serde_json::json!({ "kind": "beam", "x": 0.5, "y": 0.5, "angleDeg": 185.0 }),
                "sceneEffects[0].angleDeg",
            ),
            (
                serde_json::json!({ "kind": "beam", "x": 0.5, "y": 0.5, "angleDeg": -181.0 }),
                "sceneEffects[0].angleDeg",
            ),
        ];
        for (effect_val, expected_field) in invalid_cases {
            let bad = serde_json::json!({
                "schemaVersion": 1,
                "id": "bad-scene-range",
                "name": "Bad Range",
                "variants": { "dark": { "--bg-app": "#111316" } },
                "background": { "sceneEffects": [effect_val] }
            })
            .to_string();
            let err = install_skin_from_json(&store, &bad)
                .await
                .expect_err("out-of-range scene effect must fail");
            assert!(
                err.message.contains(expected_field),
                "expected {expected_field}, got: {}",
                err.message
            );
        }

        // 4. Invalid hex colors are strictly rejected.
        for bad_color in [
            "red",
            "#12",
            "#12345",
            "#gggggg",
            "#ffcf7a; background: url(https://evil.example)",
            "rgb(255, 0, 0)",
        ] {
            let bad = serde_json::json!({
                "schemaVersion": 1,
                "id": "bad-scene-color",
                "name": "Bad Color",
                "variants": { "dark": { "--bg-app": "#111316" } },
                "background": {
                    "sceneEffects": [{ "kind": "flicker", "x": 0.5, "y": 0.5, "color": bad_color }]
                }
            })
            .to_string();
            let err = install_skin_from_json(&store, &bad)
                .await
                .expect_err(&format!("expected invalid color '{bad_color}' to fail"));
            assert!(
                err.message.contains("valid hex color"),
                "unexpected error for '{bad_color}': {}",
                err.message
            );
        }

        // 5. Unknown future sceneEffects[].kind degrades gracefully (skipped while keeping known effects).
        let future_scene_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "future-scene-kind",
            "name": "Future Scene Kind",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "background": {
                "sceneEffects": [
                    { "kind": "flicker", "x": 0.6, "y": 0.7, "color": "#ffcf7a" },
                    { "kind": "lightning", "x": 0.3, "y": 0.2, "color": "#ffffff" },
                    { "kind": "fireflies", "x": 0.4, "y": 0.8 }
                ]
            }
        })
        .to_string();
        let downgraded = install_skin_from_json(&store, &future_scene_json)
            .await
            .expect("unknown future sceneEffects[].kind should be skipped gracefully");
        assert!(downgraded.has_background);
        let detail = get_skin(&store, "future-scene-kind").await.unwrap();
        let kept = &detail.manifest.background.as_ref().unwrap().scene_effects;
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].kind, SkinSceneEffectKind::Flicker);

        // Reloading on-disk manifest containing unknown future scene effect kind also degrades cleanly.
        let disk_manifest = themes_dir_for_store(&store)
            .join("future-scene-kind")
            .join("manifest.json");
        fs::write(&disk_manifest, &future_scene_json).unwrap();
        let reloaded = get_skin(&store, "future-scene-kind").await.unwrap();
        assert_eq!(
            reloaded
                .manifest
                .background
                .as_ref()
                .unwrap()
                .scene_effects
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn video_wallpapers_validate_magic_size_cap_poster_and_preview_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();
        let webm = minimal_webm();
        let mp4 = minimal_mp4();

        // 1. Valid .webm with raster posterAsset installs cleanly and exposes posterAsset as previewAsset.
        let webm_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "video-webm-poster",
            "name": "WebM Loop With Poster",
            "variants": { "dark": { "--bg-app": "#0b1320", "--text-primary": "#eef4fb" } },
            "background": {
                "app": {
                    "asset": "assets/bg/loop.webm",
                    "posterAsset": "assets/bg/poster.png",
                    "fit": "cover",
                    "position": "center",
                    "opacity": 0.9,
                    "blurPx": 0,
                    "scrimOpacity": 0.16
                },
                "panelOpacity": 0.68,
                "panelBlurPx": 4
            }
        })
        .to_string();
        let webm_zip = build_zip_bytes(&[
            ("manifest.json", webm_manifest.as_bytes()),
            ("assets/bg/loop.webm", &webm),
            ("assets/bg/poster.png", &png),
        ]);
        let webm_summary = install_skin_archive_bytes(&store, webm_zip)
            .await
            .expect("valid .webm + poster installs");
        assert!(webm_summary.has_background);
        assert_eq!(
            webm_summary.preview_asset.as_deref(),
            Some("assets/bg/poster.png")
        );
        let read_webm = read_skin_asset(&store, "video-webm-poster", "assets/bg/loop.webm")
            .await
            .expect("read installed webm");
        assert_eq!(read_webm.mime_type, "video/webm");
        assert_eq!(read_webm.size, webm.len() as u64);

        // 2. Valid .mp4 without posterAsset falls back to root preview.png (never exposing .mp4 as previewAsset).
        let mp4_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "video-mp4-fallback",
            "name": "MP4 Loop Fallback",
            "variants": { "dark": { "--bg-app": "#0b1320" } },
            "background": {
                "app": {
                    "asset": "assets/bg/loop.mp4",
                    "fit": "cover",
                    "opacity": 0.9,
                    "blurPx": 0,
                    "scrimOpacity": 0.16
                }
            }
        })
        .to_string();
        let mp4_zip = build_zip_bytes(&[
            ("manifest.json", mp4_manifest.as_bytes()),
            ("assets/bg/loop.mp4", &mp4),
            ("preview.png", &png),
        ]);
        let mp4_summary = install_skin_archive_bytes(&store, mp4_zip)
            .await
            .expect("valid .mp4 with root preview installs");
        assert_eq!(mp4_summary.preview_asset.as_deref(), Some("preview.png"));
        let read_mp4 = read_skin_asset(&store, "video-mp4-fallback", "assets/bg/loop.mp4")
            .await
            .expect("read installed mp4");
        assert_eq!(read_mp4.mime_type, "video/mp4");

        // 3. Video without posterAsset or preview image leaves previewAsset as None (no broken <img>).
        let mp4_no_preview_zip = build_zip_bytes(&[
            ("manifest.json", mp4_manifest.as_bytes()),
            ("assets/bg/loop.mp4", &mp4),
        ]);
        let mp4_none_summary = install_skin_archive_bytes(&store, mp4_no_preview_zip)
            .await
            .expect("video skin without static preview installs");
        assert!(mp4_none_summary.preview_asset.is_none());

        // 4. Forged .webm and forged .mp4 headers are strictly rejected.
        let fake_webm_zip = build_zip_bytes(&[
            ("manifest.json", webm_manifest.as_bytes()),
            ("assets/bg/loop.webm", b"NOT-AN-EBML-STREAM"),
            ("assets/bg/poster.png", &png),
        ]);
        let err = install_skin_archive_bytes(&store, fake_webm_zip)
            .await
            .expect_err("forged webm must be rejected");
        assert!(err.message.contains("file signature"), "{}", err.message);

        let fake_mp4_zip = build_zip_bytes(&[
            ("manifest.json", mp4_manifest.as_bytes()),
            ("assets/bg/loop.mp4", b"\x00\x00\x00\x18NOTFmp42\x00\x00"),
        ]);
        let err = install_skin_archive_bytes(&store, fake_mp4_zip)
            .await
            .expect_err("forged mp4 must be rejected");
        assert!(err.message.contains("file signature"), "{}", err.message);

        // 5. Video asset exceeding 15 MiB limit is rejected.
        let mut oversized_webm = vec![0u8; MAX_VIDEO_BYTES + 1];
        oversized_webm[..4].copy_from_slice(b"\x1a\x45\xdf\xa3");
        let oversized_zip = build_zip_bytes(&[
            (
                "manifest.json",
                mp4_manifest.replace("loop.mp4", "big.webm").as_bytes(),
            ),
            ("assets/bg/big.webm", &oversized_webm),
        ]);
        let err = install_skin_archive_bytes(&store, oversized_zip)
            .await
            .expect_err("video > 15 MiB must be rejected");
        assert_eq!(err.code, BraidError::CONFLICT);
        assert!(
            err.message.contains("exceeds size limit"),
            "{}",
            err.message
        );

        // 6. posterAsset referencing a video or missing asset is rejected.
        let bad_poster_video = serde_json::json!({
            "schemaVersion": 1,
            "id": "bad-poster-video",
            "name": "Bad Poster Video",
            "variants": { "dark": { "--bg-app": "#0b1320" } },
            "background": {
                "app": {
                    "asset": "assets/bg/loop.mp4",
                    "posterAsset": "assets/bg/loop.mp4",
                    "fit": "cover"
                }
            }
        })
        .to_string();
        let bad_poster_zip = build_zip_bytes(&[
            ("manifest.json", bad_poster_video.as_bytes()),
            ("assets/bg/loop.mp4", &mp4),
        ]);
        let err = install_skin_archive_bytes(&store, bad_poster_zip)
            .await
            .expect_err("video posterAsset must be rejected");
        assert!(err.message.contains("posterAsset"), "{}", err.message);

        let missing_poster_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "missing-poster",
            "name": "Missing Poster",
            "variants": { "dark": { "--bg-app": "#0b1320" } },
            "background": {
                "app": {
                    "asset": "assets/bg/loop.mp4",
                    "posterAsset": "assets/bg/missing.png",
                    "fit": "cover"
                }
            }
        })
        .to_string();
        let missing_poster_zip = build_zip_bytes(&[
            ("manifest.json", missing_poster_manifest.as_bytes()),
            ("assets/bg/loop.mp4", &mp4),
        ]);
        let err = install_skin_archive_bytes(&store, missing_poster_zip)
            .await
            .expect_err("missing posterAsset must be rejected");
        assert!(err.message.contains("missing file"), "{}", err.message);
    }

    #[tokio::test]
    async fn composer_glass_and_effects_validation_and_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();

        // 1. Valid composer frosted glass + style + effect installs and round-trips cleanly.
        let valid = serde_json::json!({
            "schemaVersion": 1,
            "id": "composer-glass-skin",
            "name": "Composer Glass Skin",
            "variants": {
                "dark": {
                    "--bg-app": "#0c1320",
                    "--bg-panel": "#132033",
                    "--text-primary": "#eef4ff",
                    "--accent": "#73e4d4",
                    "--text-on-accent": "#071a1c"
                }
            },
            "background": {
                "composerOpacity": 0.56,
                "composerBlurPx": 14.0
            },
            "effects": {
                "composerStyle": "floating",
                "composerEffect": "borderFlow"
            }
        })
        .to_string();

        let summary = install_skin_from_json(&store, &valid)
            .await
            .expect("valid composer glass manifest should install");
        assert!(summary.has_background);

        let detail = get_skin(&store, "composer-glass-skin")
            .await
            .expect("get installed composer skin");
        let bg = detail.manifest.background.as_ref().expect("background");
        assert_eq!(bg.composer_opacity, Some(0.56));
        assert_eq!(bg.composer_blur_px, Some(14.0));
        let effects = detail.manifest.effects.as_ref().expect("effects");
        assert_eq!(effects.composer_style, Some(SkinComposerStyle::Floating));
        assert_eq!(
            effects.composer_effect,
            Some(SkinComposerEffect::BorderFlow)
        );

        // 2. Out-of-range composerOpacity (< 0.25 or > 1.0) is rejected.
        for bad_opacity in [0.1, 0.24, 1.01] {
            let bad = serde_json::json!({
                "schemaVersion": 1,
                "id": "bad-composer-opacity",
                "name": "Bad Opacity",
                "variants": { "dark": { "--bg-app": "#111316" } },
                "background": { "composerOpacity": bad_opacity }
            })
            .to_string();
            let err = install_skin_from_json(&store, &bad)
                .await
                .expect_err("out-of-range composerOpacity must be rejected");
            assert_eq!(err.code, BraidError::INVALID_PATH);
            assert!(err.message.contains("composerOpacity"), "{}", err.message);
        }

        // 3. Out-of-range composerBlurPx (< 0.0 or > 24.0) is rejected.
        for bad_blur in [-1.0, 24.5, 40.0] {
            let bad = serde_json::json!({
                "schemaVersion": 1,
                "id": "bad-composer-blur",
                "name": "Bad Blur",
                "variants": { "dark": { "--bg-app": "#111316" } },
                "background": { "composerBlurPx": bad_blur }
            })
            .to_string();
            let err = install_skin_from_json(&store, &bad)
                .await
                .expect_err("out-of-range composerBlurPx must be rejected");
            assert_eq!(err.code, BraidError::INVALID_PATH);
            assert!(err.message.contains("composerBlurPx"), "{}", err.message);
        }
    }

    #[tokio::test]
    async fn v163_effects_css_animated_svg_and_status_slots_install_export_and_block_unsafe() {
        // 1. SVG sanitizer preserves safe declarative animations & paint/motion styles,
        //    while stripping event handlers, unsafe animate targets, and layout-hijacking CSS.
        let svg_in = r##"
<svg viewBox="0 0 16 16">
  <style>
    .tail { transform-origin: right center; animation: wag 400ms ease-in-out infinite alternate; }
    @keyframes wag { from { transform: rotate(-18deg); } to { transform: rotate(18deg); } }
  </style>
  <path id="swim" d="M2 8 Q8 4 14 8" fill="none"/>
  <g class="tail">
    <circle cx="8" cy="8" r="4" fill="currentColor">
      <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="2s" repeatCount="indefinite" onbegin="alert(1)"/>
      <animate attributeName="href" to="javascript:alert(1)" dur="1s"/>
    </circle>
    <circle cx="0" cy="0" r="1">
      <animateMotion dur="2s" repeatCount="indefinite"><mpath href="#swim"/></animateMotion>
    </circle>
  </g>
</svg>"##;
        let svg_out = sanitize_svg(svg_in).expect("animated svg should sanitize");
        assert!(svg_out.contains("<animateTransform"));
        assert!(svg_out.contains("<animateMotion"));
        assert!(svg_out.contains("href=\"#swim\""));
        assert!(svg_out.contains("@keyframes wag"));
        assert!(!svg_out.contains("onbegin"));
        assert!(!svg_out.contains("javascript:"));
        assert!(!svg_out.contains("attributeName=\"href\""));

        // Inline SVG style trying to hide DOM elements is dropped.
        let evil_style_svg = r#"<svg viewBox="0 0 16 16"><style>.x { display: none; }</style><circle cx="8" cy="8" r="4"/></svg>"#;
        let cleaned_evil = sanitize_svg(evil_style_svg).unwrap();
        assert!(!cleaned_evil.contains("<style>"));

        // 2. Full ZIP install -> get_skin -> export_skin roundtrip with effects.css + all status slots.
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "decoupled-reef",
            "name": "Decoupled Reef",
            "version": "1.0.0",
            "variants": { "dark": { "--bg-app": "#0c1420", "--accent": "#38bdf8" } },
            "icons": {
                "statusRunning": "assets/icons/fish.svg",
                "statusIdle": "assets/icons/fish.svg",
                "statusStarting": "assets/icons/fish.svg",
                "statusApproval": "assets/icons/fish.svg",
                "statusFailed": "assets/icons/fish.svg",
                "statusUnread": "assets/icons/fish.svg"
            },
            "effectsCssPath": "effects.css"
        })
        .to_string();
        let effects_css = br#"
.task-row-status-dot[data-kind="running"] > span {
  position: relative;
  animation: fish-bob 1.5s ease-in-out infinite;
}
@keyframes fish-bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-2px); }
}
"#;
        let zip = build_zip_bytes(&[
            ("manifest.json", manifest_json.as_bytes()),
            ("effects.css", effects_css),
            ("assets/icons/fish.svg", svg_in.as_bytes()),
        ]);

        let summary = install_skin_archive_bytes(&store, zip)
            .await
            .expect("install decoupled skin");
        assert!(summary.has_effects_css);
        assert!(!summary.has_custom_css);

        let detail = get_skin(&store, "decoupled-reef").await.unwrap();
        assert!(detail.summary.has_effects_css);
        assert!(
            detail
                .effects_css
                .as_deref()
                .unwrap()
                .contains("@keyframes fish-bob")
        );
        assert_eq!(
            detail
                .manifest
                .icons
                .get(&SkinIconSlot::StatusApproval)
                .map(String::as_str),
            Some("assets/icons/fish.svg")
        );

        let exported_path = tmp.path().join("decoupled-reef.braid-skin");
        let written = export_skin(&store, "decoupled-reef", &exported_path.to_string_lossy())
            .await
            .unwrap();
        let mut archive = ZipArchive::new(Cursor::new(fs::read(written).unwrap())).unwrap();
        let mut exported_effects = String::new();
        archive
            .by_name("effects.css")
            .expect("effects.css exported")
            .read_to_string(&mut exported_effects)
            .unwrap();
        assert!(exported_effects.contains("@keyframes fish-bob"));

        // 3. Unsafe effects.css inside a ZIP package is rejected at install time.
        let bad_zip = build_zip_bytes(&[
            ("manifest.json", manifest_json.as_bytes()),
            ("effects.css", b"body { display: none; }"),
            ("assets/icons/fish.svg", svg_in.as_bytes()),
        ]);
        let err = install_skin_archive_bytes(&store, bad_zip)
            .await
            .expect_err("unsafe effects.css must be rejected");
        assert_eq!(err.code, BraidError::INVALID_PATH);
    }

    #[tokio::test]
    async fn v164_scene_layers_validate_assets_bounds_clip_polygon_and_forward_compat() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let png = minimal_png();
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="10"/></svg>"##;

        // 1. Valid multi-layer Windmill-style declarative sceneLayers package installs & exports cleanly.
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "declarative-mill",
            "name": "Declarative Windmill",
            "variants": {
                "dark": {
                    "--bg-app": "#0d1321",
                    "--bg-panel": "#162033",
                    "--text-primary": "#eef2ff",
                    "--accent": "#38bdf8"
                }
            },
            "background": {
                "sceneAspectRatio": 1.7768,
                "sceneLayers": [
                    {
                        "id": "wall-shadow",
                        "asset": "assets/scene/sails.png",
                        "x": 0.809,
                        "y": 0.394,
                        "width": 0.442,
                        "opacity": 0.42,
                        "blendMode": "multiply",
                        "blurPx": 3.0,
                        "zIndex": 1,
                        "clipPolygon": [[0.675, 0.382], [0.783, 0.227], [0.891, 0.377], [0.911, 0.726], [0.661, 0.734]],
                        "motion": {
                            "kind": "rotate",
                            "periodMs": 20000,
                            "restDeg": 35.0,
                            "direction": 1,
                            "amplitudeDeg": 1.2,
                            "runningSpeedMultiplier": 2.0,
                            "runningBoostPerTask": 0.4,
                            "syncGroup": "sails-group"
                        }
                    },
                    {
                        "id": "sails",
                        "asset": "assets/scene/sails.png",
                        "x": 0.7835,
                        "y": 0.3666,
                        "width": 0.4187,
                        "zIndex": 2,
                        "motion": {
                            "kind": "rotate",
                            "periodMs": 20000,
                            "restDeg": 35.0,
                            "amplitudeDeg": 1.2,
                            "runningSpeedMultiplier": 2.0,
                            "runningBoostPerTask": 0.4,
                            "syncGroup": "sails-group"
                        }
                    },
                    {
                        "id": "lantern",
                        "asset": "assets/scene/lantern.svg",
                        "x": 0.22,
                        "y": 0.15,
                        "width": 0.08,
                        "originX": 0.5,
                        "originY": 0.0,
                        "theme": "dark",
                        "motion": {
                            "kind": "sway",
                            "periodMs": 4200,
                            "amplitudeDeg": 7.5,
                            "reducedMotion": "hide"
                        }
                    }
                ]
            }
        })
        .to_string();

        let zip = build_zip_bytes(&[
            ("manifest.json", manifest_json.as_bytes()),
            ("assets/scene/sails.png", &png),
            ("assets/scene/lantern.svg", svg),
        ]);
        let summary = install_skin_archive_bytes(&store, zip)
            .await
            .expect("valid sceneLayers skin installs");
        assert!(summary.has_background);

        let detail = get_skin(&store, "declarative-mill").await.unwrap();
        let layers = &detail.manifest.background.as_ref().unwrap().scene_layers;
        assert_eq!(layers.len(), 3);
        assert_eq!(layers[0].blend_mode, SkinSceneLayerBlendMode::Multiply);
        assert_eq!(layers[0].clip_polygon.len(), 5);
        assert_eq!(
            layers[0].motion.as_ref().unwrap().sync_group.as_deref(),
            Some("sails-group")
        );
        assert_eq!(layers[2].theme, Some(SkinSceneLayerTheme::Dark));
        assert_eq!(
            layers[2].motion.as_ref().unwrap().reduced_motion,
            SkinSceneLayerReducedMotion::Hide
        );

        // 2. Missing asset referenced by sceneLayers is rejected.
        let missing_zip = build_zip_bytes(&[("manifest.json", manifest_json.as_bytes())]);
        let err = install_skin_archive_bytes(&store, missing_zip)
            .await
            .expect_err("missing sceneLayers asset must fail");
        assert_eq!(err.code, BraidError::INVALID_PATH);

        // 3. Invalid clipPolygon (< 3 points) & invalid direction / scaleMin > scaleMax are rejected.
        for bad_layer in [
            serde_json::json!({
                "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                "clipPolygon": [[0.1, 0.1], [0.9, 0.9]]
            }),
            serde_json::json!({
                "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                "motion": { "kind": "rotate", "direction": 0 }
            }),
            serde_json::json!({
                "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                "motion": { "kind": "pulse", "scaleMin": 1.4, "scaleMax": 0.8 }
            }),
            serde_json::json!({
                "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                "motion": { "kind": "rotate", "syncGroup": "bad group!" }
            }),
        ] {
            let bad_manifest = serde_json::json!({
                "schemaVersion": 1,
                "id": "bad-layer-skin",
                "name": "Bad Layer",
                "variants": { "dark": { "--bg-app": "#111316" } },
                "background": { "sceneLayers": [bad_layer] }
            })
            .to_string();
            let bad_zip = build_zip_bytes(&[
                ("manifest.json", bad_manifest.as_bytes()),
                ("assets/scene/sails.png", &png),
            ]);
            assert!(
                install_skin_archive_bytes(&store, bad_zip).await.is_err(),
                "expected invalid sceneLayer to be rejected"
            );
        }

        // 4. Forward compatibility: unknown future motion.kind is skipped cleanly while keeping valid layers.
        let future_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "future-layer-skin",
            "name": "Future Layer",
            "variants": { "dark": { "--bg-app": "#111316" } },
            "background": {
                "sceneLayers": [
                    {
                        "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                        "motion": { "kind": "quantumWarp", "periodMs": 3000 }
                    },
                    {
                        "id": "kept",
                        "asset": "assets/scene/sails.png", "x": 0.5, "y": 0.5, "width": 0.2,
                        "motion": { "kind": "bob", "amplitudeY": 0.02 }
                    }
                ]
            }
        })
        .to_string();
        let future_zip = build_zip_bytes(&[
            ("manifest.json", future_manifest.as_bytes()),
            ("assets/scene/sails.png", &png),
        ]);
        install_skin_archive_bytes(&store, future_zip)
            .await
            .expect("unknown future sceneLayer motion kind should downgrade gracefully");
        let kept_detail = get_skin(&store, "future-layer-skin").await.unwrap();
        let kept = &kept_detail
            .manifest
            .background
            .as_ref()
            .unwrap()
            .scene_layers;
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id.as_deref(), Some("kept"));
        assert_eq!(
            kept[0].motion.as_ref().unwrap().kind,
            SkinSceneLayerMotionKind::Bob
        );
    }

    #[tokio::test]
    async fn v165_scene_sandbox_install_export_preserve_and_block_unsafe() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path().join("store")).await.unwrap();
        let valid_html = r#"<!doctype html><html><body><canvas id="reef"></canvas><script>
window.addEventListener('message', (e) => { if (e.data && e.data.type === 'braid:scene:state') void e.data.runningCount; });
</script></body></html>"#;
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "sandbox-reef",
            "name": "Sandbox Reef",
            "variants": {
                "dark": {
                    "--bg-app": "#0b1522",
                    "--bg-panel": "#132236",
                    "--text-primary": "#eaf6ff",
                    "--accent": "#38bdf8"
                }
            },
            "background": {
                "sceneSandbox": {
                    "entry": "scene/index.html",
                    "fpsCap": 30,
                    "speed": 1.2,
                    "intensity": 0.85,
                    "pointer": true,
                    "reducedMotion": "freeze"
                }
            }
        })
        .to_string();

        // 1. Valid ZIP with declared scene/index.html installs, loads, and exports cleanly.
        let zip = build_zip_bytes(&[
            ("manifest.json", manifest_json.as_bytes()),
            ("scene/index.html", valid_html.as_bytes()),
        ]);
        let summary = install_skin_archive_bytes(&store, zip)
            .await
            .expect("valid sceneSandbox skin installs");
        assert!(summary.has_scene_sandbox);
        assert!(summary.has_background);

        let detail = get_skin(&store, "sandbox-reef").await.unwrap();
        assert!(detail.summary.has_scene_sandbox);
        assert_eq!(detail.scene_html.as_deref(), Some(valid_html));

        let exported_path = tmp.path().join("sandbox-reef.braid-skin");
        let written = export_skin(&store, "sandbox-reef", &exported_path.to_string_lossy())
            .await
            .unwrap();
        let mut archive = ZipArchive::new(Cursor::new(fs::read(written).unwrap())).unwrap();
        let mut exported_html = String::new();
        archive
            .by_name("scene/index.html")
            .expect("scene/index.html exported")
            .read_to_string(&mut exported_html)
            .unwrap();
        assert_eq!(exported_html, valid_html);

        // 2. save_custom_skin with preserve_existing_assets and scene_html: None preserves installed scene/index.html.
        let preserved = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: detail.manifest.clone(),
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![],
                preserve_existing_assets: true,
            },
        )
        .await
        .expect("preserve existing sceneSandbox HTML on studio edit");
        assert!(preserved.has_scene_sandbox);
        let after_preserve = get_skin(&store, "sandbox-reef").await.unwrap();
        assert_eq!(after_preserve.scene_html.as_deref(), Some(valid_html));

        // 3. Undeclared scene/index.html (without background.sceneSandbox) is STILL rejected!
        let undeclared_manifest = serde_json::json!({
            "schemaVersion": 1,
            "id": "sneaky-html",
            "name": "Sneaky",
            "variants": { "dark": { "--bg-app": "#111316" } }
        })
        .to_string();
        let sneaky_zip = build_zip_bytes(&[
            ("manifest.json", undeclared_manifest.as_bytes()),
            ("scene/index.html", valid_html.as_bytes()),
        ]);
        assert!(
            install_skin_archive_bytes(&store, sneaky_zip)
                .await
                .is_err()
        );

        // 4. Unsafe HTML (external script, iframe, or Tauri probe) is rejected at install time.
        for bad_html in [
            r#"<script src="https://evil.invalid/pwn.js"></script>"#,
            r#"<iframe srcdoc="<script>1</script>"></iframe>"#,
            r#"<script>window.__TAURI_INTERNALS__.invoke('x')</script>"#,
        ] {
            let bad_zip = build_zip_bytes(&[
                ("manifest.json", manifest_json.as_bytes()),
                ("scene/index.html", bad_html.as_bytes()),
            ]);
            assert!(
                install_skin_archive_bytes(&store, bad_zip).await.is_err(),
                "expected rejection for unsafe scene HTML: {bad_html}"
            );
        }
    }

    #[tokio::test]
    async fn regression_wrapped_zip_scene_html_f32_bounds_preserve_effects_css_and_svg_hardening() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open_in(tmp.path()).await.unwrap();

        // 1. B12 + I12: Single-root wrapped ZIP with `scene/index.html`, `effects.css`, and exact f32 boundary values.
        let tiny_png = [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "id": "wrapped-bounds-skin",
            "name": "Wrapped Bounds",
            "variants": {
                "dark": {
                    "--bg-app": "#111316",
                    "--bg-panel": "#1a1c20",
                    "--text-primary": "#eceef1",
                    "--accent": "#38bdf8"
                }
            },
            "effectsCssPath": "effects.css",
            "background": {
                "sceneAspectRatio": 0.25,
                "sceneEffects": [{ "kind": "glow", "x": 0.5, "y": 0.5, "size": 0.01, "intensity": 0.1 }],
                "sceneLayers": [{
                    "id": "tiny",
                    "asset": "assets/layer.png",
                    "x": -0.5,
                    "y": 1.5,
                    "width": 0.005,
                    "height": 0.005,
                    "clipPolygon": [[-0.2, 1.2], [0.5, 0.5], [1.2, -0.2]],
                    "motion": { "kind": "pulse", "scaleMin": 0.2, "scaleMax": 3.0 }
                }],
                "sceneSandbox": {
                    "entry": "scene/index.html",
                    "fpsCap": 30,
                    "speed": 0.25,
                    "intensity": 0.1
                }
            }
        })
        .to_string();
        let valid_fx = ".ui-status { opacity: 0.9; }";
        let valid_html = "<canvas id='c'></canvas>";
        let wrapped_zip = build_zip_bytes(&[
            ("my-skin-root/manifest.json", manifest_json.as_bytes()),
            ("my-skin-root/assets/layer.png", &tiny_png),
            ("my-skin-root/effects.css", valid_fx.as_bytes()),
            ("my-skin-root/scene/index.html", valid_html.as_bytes()),
        ]);
        let summary = install_skin_archive_bytes(&store, wrapped_zip)
            .await
            .expect("wrapped ZIP with scene/index.html and exact f32 boundary values installs");
        assert!(summary.has_scene_sandbox);
        assert!(summary.has_effects_css);

        // 2. I9: save_custom_skin with preserve_existing_assets: true & effects_css: None preserves effects.css!
        let detail = get_skin(&store, "wrapped-bounds-skin").await.unwrap();
        let preserved = save_custom_skin(
            &store,
            SaveCustomSkinInput {
                manifest: detail.manifest.clone(),
                custom_css: None,
                effects_css: None,
                scene_html: None,
                assets: vec![],
                preserve_existing_assets: true,
            },
        )
        .await
        .expect("preserve_existing_assets keeps effects.css and scene_html");
        assert!(preserved.has_effects_css);
        let reloaded = get_skin(&store, "wrapped-bounds-skin").await.unwrap();
        assert_eq!(reloaded.effects_css.as_deref(), Some(valid_fx));

        // 3. B7 + B8 + I11: sanitize_svg strips <animateColor>, inline layout styles, and quoted /*...*/ style breakout.
        let dirty_svg = r#"<svg viewBox="0 0 16 16" style="position:fixed;z-index:99999"><style>.a{--x:"/*";} body{opacity:0;} .b{--y:"*/";}</style><circle cx="8" cy="8" r="4"><animateColor attributeName="fill" from="red" to="blue" dur="1s"/></circle></svg>"#;
        let clean_svg = sanitize_svg(dirty_svg).expect("svg sanitizes cleanly");
        assert!(!clean_svg.contains("position:fixed"));
        assert!(!clean_svg.contains("animateColor"));
        assert!(!clean_svg.contains("<style"));

        // 4. B7: validate_custom_css rejects CRLF hex escape, string continuation, and image-set().
        let empty_assets = HashSet::new();
        for bad_css in [
            ".a { background-image: u\\72\r\nl(\"h\\74\r\ntps://evil.invalid/a\"); }",
            ".a { background-image: url(\"https:\\\n//evil.invalid/a\"); }",
            ".a { background-image: image-set(\"//evil.invalid/a.png\" 1x); }",
        ] {
            assert!(
                validate_custom_css(bad_css, &empty_assets).is_err(),
                "expected custom.css rejection for: {bad_css}"
            );
        }
    }

    #[test]
    fn svg_sanitizer_preserves_camelcase_closing_tags_and_exact_svg_xmlns() {
        // Helper verifying strict case-sensitive XML element tag matching.
        fn assert_case_sensitive_xml_tags_balanced(xml: &str) {
            let mut stack: Vec<String> = Vec::new();
            let bytes = xml.as_bytes();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] != b'<' {
                    i += 1;
                    continue;
                }
                let tag_end = find_tag_end(xml, i).expect("every '<' must have matching '>'");
                let body = xml[i + 1..tag_end].trim();
                i = tag_end + 1;
                if let Some(close_raw) = body.strip_prefix('/') {
                    let close_name = close_raw.split_whitespace().next().unwrap_or("");
                    let open_name = stack
                        .pop()
                        .unwrap_or_else(|| panic!("unexpected closing tag </{close_name}>"));
                    assert_eq!(
                        open_name, close_name,
                        "XML tag case mismatch: <{open_name}> closed by </{close_name}>"
                    );
                } else if !body.ends_with('/') {
                    let name_end = body
                        .find(|c: char| c.is_ascii_whitespace())
                        .unwrap_or(body.len());
                    stack.push(body[..name_end].to_owned());
                }
            }
            assert!(stack.is_empty(), "unclosed XML tags remaining: {stack:?}");
        }

        let input = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#112233"/>
    </linearGradient>
    <radialGradient id="rg">
      <stop offset="0%" stop-color="#ffcc00"/>
    </radialGradient>
    <clipPath id="cp">
      <rect x="0" y="0" width="64" height="64"/>
    </clipPath>
    <filter id="blur">
      <feGaussianBlur stdDeviation="1.5"></feGaussianBlur>
    </filter>
  </defs>
  <foreignObject width="10" height="10"><div>blocked</div></foreignObject>
  <path id="track" d="M4 32 L60 32" fill="none"/>
  <g clip-path="url(#cp)" filter="url(#blur)">
    <rect width="64" height="64" fill="url(#g)"/>
    <circle cx="32" cy="32" r="8" fill="url(#rg)">
      <animateMotion dur="2s"><mpath href="#track"/></animateMotion>
    </circle>
  </g>
</svg>"##;

        let cleaned = sanitize_svg(input).expect("camelCase SVG should sanitize cleanly");
        assert_case_sensitive_xml_tags_balanced(&cleaned);
        assert!(cleaned.contains(r#"xmlns="http://www.w3.org/2000/svg""#));
        assert!(cleaned.contains("<linearGradient"));
        assert!(cleaned.contains("</linearGradient>"));
        assert!(!cleaned.contains("</lineargradient>"));
        assert!(cleaned.contains("<radialGradient"));
        assert!(cleaned.contains("</radialGradient>"));
        assert!(!cleaned.contains("</radialgradient>"));
        assert!(cleaned.contains("<clipPath"));
        assert!(cleaned.contains("</clipPath>"));
        assert!(!cleaned.contains("</clippath>"));
        assert!(cleaned.contains("<feGaussianBlur"));
        assert!(cleaned.contains("</feGaussianBlur>"));
        assert!(!cleaned.contains("</fegaussianblur>"));
        assert!(cleaned.contains("<animateMotion"));
        assert!(cleaned.contains("</animateMotion>"));
        assert!(!cleaned.contains("</animatemotion>"));
        assert!(!cleaned.to_ascii_lowercase().contains("foreignobject"));

        // Strict xmlns allowlist: ONLY exact `xmlns="http://www.w3.org/2000/svg"` on `<svg>` is allowed;
        // every other http://, https://, xmlns:xlink, or non-<svg> xmlns attribute is still stripped.
        for bad_xmlns_svg in [
            r#"<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>"#,
            r#"<svg xmlns="https://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg/extra" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>"#,
            r#"<svg xmlns:xlink="http://www.w3.org/1999/xlink" href="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></g></svg>"#,
        ] {
            let out = sanitize_svg(bad_xmlns_svg).expect("bad xmlns attributes strip cleanly");
            assert_case_sensitive_xml_tags_balanced(&out);
            assert!(
                !out.to_ascii_lowercase().contains("http://")
                    && !out.to_ascii_lowercase().contains("https://"),
                "unexpected URL attribute survived in: {out}"
            );
        }
    }
}
