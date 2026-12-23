//! Domain types and IPC DTOs for the custom skin package engine (contract v1.44).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

fn default_schema_version() -> u32 {
    1
}

fn default_skin_version() -> String {
    "1.0.0".to_owned()
}

fn default_active_skin_id() -> String {
    "default".to_owned()
}

fn default_bg_opacity() -> f64 {
    1.0
}

fn default_scrim_opacity() -> f64 {
    0.45
}

/// Customizable icon slots that a skin package may override via sanitized `.svg`, `.png`, `.webp`, or `.gif` assets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinIconSlot {
    /// Application emblem / brand logo.
    AppLogo,
    /// Left rail: Chat / New Chat.
    NavNewChat,
    /// Left rail: Multi-Agent Compare.
    NavCompare,
    /// Left rail: Cross-Agent Workflows.
    NavWorkflows,
    /// Left rail: Scheduled Tasks.
    NavSchedules,
    /// Left rail: Task Board.
    NavBoard,
    /// Left rail: Usage Analytics.
    NavUsage,
    /// Left rail: Approval Inbox.
    NavApprovals,
    /// Left rail: Settings.
    NavSettings,
    /// Provider badge: Antigravity (agy).
    ProviderAgy,
    /// Provider badge: OpenAI Codex.
    ProviderCodex,
    /// Provider badge: Claude Code.
    ProviderClaude,
    /// Provider badge: OpenCode.
    ProviderOpencode,
    /// Provider badge: Pi Agent.
    ProviderPi,
    /// Provider badge: Kimi Code.
    ProviderKimi,
    /// Provider badge: MiniMax Code.
    ProviderMinimax,
    /// Provider badge: Generic / Custom ACP.
    ProviderAcp,
    /// Composer primary send action glyph.
    ComposerSend,
    /// Empty-state / landing decorative emblem.
    EmptyStateEmblem,
    /// Running task status indicator glyph.
    StatusRunning,
    /// Left dock / rail bottom: theme toggle button.
    NavThemeToggle,
    /// Left dock / rail bottom: account quota button.
    NavQuota,
    /// Sidebar project folder: collapsed.
    FolderClosed,
    /// Sidebar project folder: expanded.
    FolderOpen,
    /// Sidebar project folder: remote SSH workspace.
    FolderRemote,
    /// Sidebar project folder: workspace with active schedules.
    FolderScheduled,
    /// Sidebar project folder: workspace with running sessions.
    FolderRunning,
}

/// Image sizing behavior for a skin background layer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinBackgroundFit {
    /// Fill container while preserving aspect ratio (CSS `background-size: cover`).
    #[default]
    Cover,
    /// Fit entire image inside container (CSS `background-size: contain`).
    Contain,
    /// Repeat image across container (CSS `background-repeat: repeat; background-size: auto`).
    Tile,
}

/// Configuration for one optional background image layer (`app`, `sidebar`, or `conversation`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinBackgroundLayer {
    /// Relative path inside the skin package (`assets/...`).
    pub asset: String,
    /// Image sizing / tiling behavior.
    #[serde(default)]
    pub fit: SkinBackgroundFit,
    /// Optional safe CSS `background-position` (e.g. `"center"`, `"top left"`, `"50% 30%"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub position: Option<String>,
    /// Background image opacity (`0.0..=1.0`).
    #[serde(default = "default_bg_opacity")]
    pub opacity: f64,
    /// Optional Gaussian blur applied to the image layer in pixels (`0.0..=24.0`).
    #[serde(default)]
    pub blur_px: f64,
    /// Readability scrim overlay opacity (`0.0..=0.9`).
    #[serde(default = "default_scrim_opacity")]
    pub scrim_opacity: f64,
}

/// Built-in zero-script GPU dynamic background preset kind.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinBackgroundMotionKind {
    /// No dynamic layer.
    #[default]
    None,
    /// Soft drifting aurora ribbons.
    Aurora,
    /// Subtle floating light particles.
    Particles,
    /// Gently falling petals.
    Petals,
    /// Perspective neon grid drift.
    Grid,
    /// Expanding concentric ripples.
    Ripples,
    /// Layered parallax snowfall with gentle wind sway.
    Snow,
}

/// Optional zero-script GPU dynamic background layer configuration.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinBackgroundMotion {
    /// Dynamic backdrop preset kind.
    #[serde(default)]
    pub kind: SkinBackgroundMotionKind,
    /// Effect intensity (`0.1..=1.0`, defaults to `0.5`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub intensity: Option<f64>,
    /// Animation speed multiplier (`0.25..=2.0`, defaults to `1.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub speed: Option<f64>,
}

/// Optional background layers and frosted-glass panel settings for a skin.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinBackgroundConfig {
    /// Whole-window background layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub app: Option<SkinBackgroundLayer>,
    /// Left sidebar background layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub sidebar: Option<SkinBackgroundLayer>,
    /// Conversation reading surface background layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub conversation: Option<SkinBackgroundLayer>,
    /// Translucent panel opacity (`0.55..=1.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub panel_opacity: Option<f64>,
    /// Panel backdrop frosted blur radius in pixels (`0.0..=24.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub panel_blur_px: Option<f64>,
    /// Optional zero-script GPU dynamic background layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub motion: Option<SkinBackgroundMotion>,
}

/// Running indicator effect used during active agent execution.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinRunningEffect {
    /// Classic rotating ring (default).
    #[default]
    Spinner,
    /// Soft breathing glow.
    Pulse,
    /// Twin orbiting dots.
    Orbit,
    /// Rhythmic sound-wave bars.
    Wave,
    /// Sweeping light beam.
    Beam,
    /// Twinkling starbursts.
    Sparkle,
}

/// Project folder visual treatment in the sidebar.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinFolderStyle {
    /// Classic folder rows.
    #[default]
    Default,
    /// Accent-tinted folder icons with a soft highlight.
    Tinted,
    /// Rounded capsule project headers.
    Badge,
    /// Minimal borderless folder rows.
    Minimal,
}

/// Left dock / icon rail visual treatment.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinDockStyle {
    /// Classic rounded square highlight.
    #[default]
    Default,
    /// Soft pill-shaped highlight.
    Pill,
    /// Left accent vertical indicator bar.
    Indicator,
    /// Glowing accent outline.
    Glow,
    /// Floating rounded island grouping.
    Floating,
}

/// Visual effect applied to sidebar project rows that have active running sessions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinProjectRunningEffect {
    /// Soft breathing glow & tinted surface (default).
    #[default]
    Pulse,
    /// Luminous animated vertical bar along the left edge.
    Bar,
    /// Diagonal glossy shimmer sweep across the project row.
    Shimmer,
    /// Illuminated accent border with gentle breathing halo.
    Border,
    /// Drifting multi-stop aurora gradient tint across the row.
    Aurora,
    /// Subtle badge & folder tint only (no row animation).
    Minimal,
}

/// Optional expressive runtime effects for running indicators, folders, and the left dock.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinEffectsConfig {
    /// Active task running indicator animation style.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub running_effect: Option<SkinRunningEffect>,
    /// Left dock icon rail style.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dock_style: Option<SkinDockStyle>,
    /// Sidebar project folder style.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub folder_style: Option<SkinFolderStyle>,
    /// Sidebar project row effect when the project has running sessions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_running_effect: Option<SkinProjectRunningEffect>,
}

/// Optional Shiki syntax-highlighting theme IDs for dark and light modes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinCodeTheme {
    /// Built-in safe Shiki theme ID used when dark mode is active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dark: Option<String>,
    /// Built-in safe Shiki theme ID used when light mode is active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub light: Option<String>,
}

/// Declarative custom `@font-face` asset entry bundled inside a skin package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinFontFace {
    /// CSS `font-family` name registered by the skin runtime.
    pub family: String,
    /// Relative path to a `.woff2`, `.ttf`, or `.otf` file under `assets/`.
    pub src: String,
    /// Optional CSS `font-weight` descriptor (e.g. `"400"`, `"400 700"`, `"bold"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub weight: Option<String>,
    /// Optional CSS `font-style` descriptor (`"normal"`, `"italic"`, `"oblique"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub style: Option<String>,
}

/// Dark and/or light CSS design-token override maps.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinVariants {
    /// Token overrides applied when dark mode is active (`--bg-app`, `--accent`, etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dark: Option<BTreeMap<String, String>>,
    /// Token overrides applied when light mode is active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub light: Option<BTreeMap<String, String>>,
}

/// Declarative `manifest.json` (`schemaVersion: 1`) for a portable Braid skin package.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinManifest {
    /// Manifest format version; must be `1`.
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    /// Stable skin identifier matching `^[a-z0-9][a-z0-9_-]{0,63}$`.
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Optional skin author or organization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub author: Option<String>,
    /// Semantic version string (e.g. `"1.0.0"`).
    #[serde(default = "default_skin_version")]
    pub version: String,
    /// Optional short description shown in Appearance settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    /// Optional discovery tags.
    #[serde(default)]
    pub tags: Vec<String>,
    /// 4–5 swatch hex colors previewed on skin cards.
    #[serde(default)]
    pub preview_swatches: Vec<String>,
    /// Dark and/or light token maps (at least one variant must be present).
    #[serde(default)]
    pub variants: SkinVariants,
    /// Optional Shiki syntax-highlight theme overrides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub code_theme: Option<SkinCodeTheme>,
    /// Optional background images and panel glassmorphism parameters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub background: Option<SkinBackgroundConfig>,
    /// Optional custom font-face declarations.
    #[serde(default)]
    pub fonts: Vec<SkinFontFace>,
    /// Optional icon slot overrides pointing to sanitized assets under `assets/`.
    #[serde(default)]
    pub icons: BTreeMap<SkinIconSlot, String>,
    /// Optional default Lucide stroke width (`1.2..=2.4`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub icon_stroke_width: Option<f64>,
    /// Optional relative path to a validated CSS file (e.g. `"custom.css"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_css_path: Option<String>,
    /// Optional expressive effects for running indicators, folders, and the left dock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effects: Option<SkinEffectsConfig>,
}

/// Supported theme polarity modes for a skin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SkinPolarity {
    /// Provides both dark and light variants; follows Braid's `dark / light / system` setting.
    Dual,
    /// Provides only a dark variant; locks `data-theme="dark"` while active.
    Dark,
    /// Provides only a light variant; locks `data-theme="light"` while active.
    Light,
}

/// Non-blocking WCAG AA readability diagnostic when a skin's token pair drops below `4.5:1`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinContrastWarning {
    /// Variant name (`"dark"` or `"light"`).
    pub variant: String,
    /// Foreground token key (e.g. `"--text-secondary"`).
    pub foreground_token: String,
    /// Background token key (e.g. `"--bg-panel"`).
    pub background_token: String,
    /// Computed WCAG 2.1 contrast ratio.
    pub ratio: f64,
    /// Recommended WCAG AA minimum ratio (`4.5`).
    pub minimum: f64,
}

/// Compact summary returned by `skin_list` and install/save operations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub author: Option<String>,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub preview_swatches: Vec<String>,
    /// `true` for the 5 built-in presets shipped with Braid (cannot be deleted).
    pub builtin: bool,
    pub polarity: SkinPolarity,
    pub has_background: bool,
    pub has_fonts: bool,
    pub has_icons: bool,
    pub has_custom_css: bool,
    /// Count of foreground/background pairs below WCAG AA (`4.5:1`).
    pub contrast_warning_count: u32,
    /// UTC millisecond timestamp when installed locally (`null` for built-in presets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub installed_at: Option<i64>,
    /// Deterministic SHA-256 hex digest of the validated package contents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub sha256: Option<String>,
    /// Auto-selected preview/background asset path for installed skin cards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub preview_asset: Option<String>,
}

/// Full inspected skin payload returned by `skin_get`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinDetail {
    pub summary: SkinSummary,
    pub manifest: SkinManifest,
    /// Validated `custom.css` source text, if bundled by the skin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_css: Option<String>,
    /// Non-blocking WCAG contrast warnings computed across all declared variants.
    #[serde(default)]
    pub contrast_warnings: Vec<SkinContrastWarning>,
    /// Relative paths of all validated asset files inside the installed skin directory.
    #[serde(default)]
    pub asset_files: Vec<String>,
}

/// Persisted skin engine preferences stored under SQLite KV key `"skin_settings"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinSettings {
    /// Currently active skin ID (defaults to `"default"`).
    #[serde(default = "default_active_skin_id")]
    pub active_skin_id: String,
    /// Whether custom CSS from installed skins is permitted (defaults to `false`).
    #[serde(default)]
    pub allow_custom_css: bool,
    /// Optional remote skin registry URLs (reserved for WP-122 skin store).
    #[serde(default)]
    pub registry_urls: Vec<String>,
    /// Runtime indicator set to `true` when `BRAID_SAFE_SKIN=1` forces default fallback.
    #[serde(default)]
    pub safe_mode: bool,
}

impl Default for SkinSettings {
    fn default() -> Self {
        Self {
            active_skin_id: default_active_skin_id(),
            allow_custom_css: false,
            registry_urls: Vec::new(),
            safe_mode: false,
        }
    }
}

/// Single binary or SVG asset supplied to `skin_save_custom`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinAssetInput {
    /// Relative target path inside the skin directory (e.g. `"assets/bg/app.webp"`).
    pub relative_path: String,
    /// Standard Base64-encoded file bytes.
    pub data_base64: String,
}

/// Input payload for `skin_save_custom` (also reused by the WP-122 visual skin studio).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SaveCustomSkinInput {
    pub manifest: SkinManifest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_css: Option<String>,
    #[serde(default)]
    pub assets: Vec<SkinAssetInput>,
    /// When `true`, existing validated assets for this skin ID not listed in `assets` are preserved.
    #[serde(default)]
    pub preserve_existing_assets: bool,
}

/// Controlled asset read response returned by `skin_read_asset`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinAssetData {
    pub relative_path: String,
    pub mime_type: String,
    pub data_base64: String,
    pub size: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skin_dtos_serialize_camel_case_and_roundtrip() {
        let settings: SkinSettings = serde_json::from_str("{}").expect("default settings");
        assert_eq!(settings.active_skin_id, "default");
        assert!(!settings.allow_custom_css);
        assert!(settings.registry_urls.is_empty());
        assert!(!settings.safe_mode);

        let mut dark_tokens = BTreeMap::new();
        dark_tokens.insert("--bg-app".into(), "#1e1e2e".into());
        dark_tokens.insert("--accent".into(), "#cba6f7".into());

        let mut icons = BTreeMap::new();
        icons.insert(SkinIconSlot::AppLogo, "assets/icons/logo.svg".into());
        icons.insert(SkinIconSlot::ProviderCodex, "assets/icons/codex.png".into());

        let manifest = SkinManifest {
            schema_version: 1,
            id: "midnight-sakura".into(),
            name: "Midnight Sakura".into(),
            author: Some("Braid Community".into()),
            version: "1.2.0".into(),
            description: Some("Soft violet dark theme with frosted glass.".into()),
            tags: vec!["dark".into(), "glass".into()],
            preview_swatches: vec![
                "#1e1e2e".into(),
                "#313244".into(),
                "#cdd6f4".into(),
                "#cba6f7".into(),
            ],
            variants: SkinVariants {
                dark: Some(dark_tokens),
                light: None,
            },
            code_theme: Some(SkinCodeTheme {
                dark: Some("catppuccin-mocha".into()),
                light: None,
            }),
            background: Some(SkinBackgroundConfig {
                app: Some(SkinBackgroundLayer {
                    asset: "assets/bg/app.webp".into(),
                    fit: SkinBackgroundFit::Cover,
                    position: Some("center".into()),
                    opacity: 0.35,
                    blur_px: 4.0,
                    scrim_opacity: 0.55,
                }),
                sidebar: None,
                conversation: None,
                panel_opacity: Some(0.84),
                panel_blur_px: Some(12.0),
                motion: None,
            }),
            fonts: vec![SkinFontFace {
                family: "Maple Mono".into(),
                src: "assets/fonts/maple-mono.woff2".into(),
                weight: Some("400 700".into()),
                style: Some("normal".into()),
            }],
            icons,
            icon_stroke_width: Some(1.6),
            custom_css_path: Some("custom.css".into()),
            effects: Some(SkinEffectsConfig {
                running_effect: Some(SkinRunningEffect::Wave),
                dock_style: Some(SkinDockStyle::Glow),
                folder_style: Some(SkinFolderStyle::Badge),
                project_running_effect: Some(SkinProjectRunningEffect::Aurora),
            }),
        };

        let val = serde_json::to_value(&manifest).expect("serialize manifest");
        assert_eq!(val["schemaVersion"], 1);
        assert_eq!(val["previewSwatches"][0], "#1e1e2e");
        assert_eq!(val["codeTheme"]["dark"], "catppuccin-mocha");
        assert_eq!(val["background"]["app"]["blurPx"], 4.0);
        assert_eq!(val["background"]["app"]["scrimOpacity"], 0.55);
        assert_eq!(val["background"]["panelOpacity"], 0.84);
        assert_eq!(val["background"]["panelBlurPx"], 12.0);
        assert_eq!(val["icons"]["appLogo"], "assets/icons/logo.svg");
        assert_eq!(val["icons"]["providerCodex"], "assets/icons/codex.png");
        assert_eq!(val["iconStrokeWidth"], 1.6);
        assert_eq!(val["customCssPath"], "custom.css");
        assert_eq!(val["effects"]["runningEffect"], "wave");
        assert_eq!(val["effects"]["dockStyle"], "glow");
        assert_eq!(val["effects"]["folderStyle"], "badge");
        assert_eq!(val["effects"]["projectRunningEffect"], "aurora");

        let back: SkinManifest = serde_json::from_value(val).expect("deserialize manifest");
        assert_eq!(back, manifest);

        // Backward compatibility: legacy manifest without `effects` or background `motion` still parses.
        let legacy: SkinManifest = serde_json::from_str(
            r##"{"schemaVersion":1,"id":"legacy","name":"Legacy","variants":{"dark":{"--bg-app":"#111316"}}}"##,
        )
        .expect("legacy manifest");
        assert!(legacy.effects.is_none());
        assert!(legacy.background.is_none());

        let motion_json = serde_json::json!({
            "kind": "petals",
            "intensity": 0.75,
            "speed": 1.5
        });
        let motion: SkinBackgroundMotion = serde_json::from_value(motion_json).unwrap();
        assert_eq!(motion.kind, SkinBackgroundMotionKind::Petals);
        assert_eq!(motion.intensity, Some(0.75));
        assert_eq!(motion.speed, Some(1.5));
        assert_eq!(
            serde_json::to_value(SkinBackgroundMotionKind::Ripples).unwrap(),
            "ripples"
        );
        assert_eq!(
            serde_json::to_value(SkinBackgroundMotionKind::Snow).unwrap(),
            "snow"
        );
        let snow: SkinBackgroundMotion =
            serde_json::from_value(serde_json::json!({ "kind": "snow", "intensity": 0.7 }))
                .expect("snow motion");
        assert_eq!(snow.kind, SkinBackgroundMotionKind::Snow);
        assert_eq!(
            serde_json::to_value(SkinRunningEffect::Sparkle).unwrap(),
            "sparkle"
        );
        assert_eq!(
            serde_json::to_value(SkinFolderStyle::Tinted).unwrap(),
            "tinted"
        );
        assert_eq!(
            serde_json::to_value(SkinDockStyle::Floating).unwrap(),
            "floating"
        );
        assert_eq!(
            serde_json::to_value(SkinProjectRunningEffect::Shimmer).unwrap(),
            "shimmer"
        );
        assert_eq!(
            serde_json::to_value(SkinIconSlot::FolderRunning).unwrap(),
            "folderRunning"
        );

        let asset = SkinAssetData {
            relative_path: "assets/icons/logo.svg".into(),
            mime_type: "image/svg+xml".into(),
            data_base64: "PHN2Zz48L3N2Zz4=".into(),
            size: 11,
        };
        let asset_json = serde_json::to_value(&asset).expect("serialize asset");
        assert_eq!(asset_json["relativePath"], "assets/icons/logo.svg");
        assert_eq!(asset_json["mimeType"], "image/svg+xml");
        assert_eq!(asset_json["dataBase64"], "PHN2Zz48L3N2Zz4=");
        let asset_back: SkinAssetData =
            serde_json::from_value(asset_json).expect("deserialize asset");
        assert_eq!(asset_back, asset);
    }
}
