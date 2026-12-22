//! Domain types and IPC DTOs for the online community skin store (contract v1.45).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

fn default_source_enabled() -> bool {
    true
}

/// Configured static JSON registry source for discovering remote Braid skin packages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinRegistrySource {
    /// Stable source identifier (e.g. `"official"` or a validated custom slug).
    pub id: String,
    /// Human-readable display name shown in source management UI.
    pub name: String,
    /// Static `registry.json` HTTPS endpoint URL (loopback HTTP allowed only in local tests).
    pub url: String,
    /// Whether this source is included when the user manually refreshes the skin store.
    #[serde(default = "default_source_enabled")]
    pub enabled: bool,
    /// `true` for the built-in official Braid community registry (can be disabled, cannot be deleted).
    #[serde(default)]
    pub builtin: bool,
}

/// Single remote skin package entry fetched from a static skin registry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkinEntry {
    /// Validated skin package identifier matching `^[a-z0-9][a-z0-9_-]{0,63}$`.
    pub id: String,
    /// Human-readable skin display name.
    pub name: String,
    /// Optional skin author or community maintainer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub author: Option<String>,
    /// Semantic version string published in the registry (e.g. `"1.2.0"`).
    pub version: String,
    /// Optional short description shown in the store card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    /// Optional discovery tags (e.g. `"dark"`, `"light"`, `"background"`, `"icons"`, `"fonts"`).
    #[serde(default)]
    pub tags: Vec<String>,
    /// 4–5 hex preview swatch colors rendered on the store card.
    #[serde(default)]
    pub preview_swatches: Vec<String>,
    /// Optional validated HTTPS preview image URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub preview_image_url: Option<String>,
    /// Validated HTTPS `.braid-skin` archive download URL.
    pub download_url: String,
    /// Required lowercase 64-character SHA-256 hex digest of the `.braid-skin` archive bytes.
    pub sha256: String,
    /// Optional archive size in bytes (must not exceed 25 MiB).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub size_bytes: Option<u64>,
    /// Optional minimum Braid desktop app version recommended for this skin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub min_app_version: Option<String>,
    /// Identifier of the [`SkinRegistrySource`] that supplied this entry.
    pub registry_id: String,
    /// Currently installed local version of this skin ID, if installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub installed_version: Option<String>,
    /// `true` when `installed_version` is present and the remote `version` is newer.
    #[serde(default)]
    pub update_available: bool,
}

/// Non-fatal per-source fetch or parse diagnostic returned inside [`SkinRegistryCatalog`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinRegistrySourceError {
    pub source_id: String,
    pub source_name: String,
    pub url: String,
    pub message: String,
}

/// Aggregated on-demand catalog returned by `skin_registry_fetch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkinRegistryCatalog {
    /// UTC millisecond timestamp when this catalog was fetched.
    pub fetched_at: i64,
    /// Snapshot of all configured registry sources.
    #[serde(default)]
    pub sources: Vec<SkinRegistrySource>,
    /// Validated remote skin entries across queried enabled sources.
    #[serde(default)]
    pub entries: Vec<RemoteSkinEntry>,
    /// Source-level network or index parse errors (do not block healthy sources).
    #[serde(default)]
    pub errors: Vec<SkinRegistrySourceError>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skin_store_dtos_serialize_camel_case_and_roundtrip() {
        let source = SkinRegistrySource {
            id: "official".into(),
            name: "Braid Official Registry".into(),
            url: "https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/registry.json"
                .into(),
            enabled: true,
            builtin: true,
        };
        let source_val = serde_json::to_value(&source).expect("serialize source");
        assert_eq!(source_val["id"], "official");
        assert_eq!(source_val["enabled"], true);
        assert_eq!(source_val["builtin"], true);
        let source_back: SkinRegistrySource =
            serde_json::from_value(source_val).expect("deserialize source");
        assert_eq!(source_back, source);

        let entry = RemoteSkinEntry {
            id: "midnight-sakura".into(),
            name: "Midnight Sakura".into(),
            author: Some("Braid Community".into()),
            version: "1.2.0".into(),
            description: Some("Frosted violet theme with sakura wallpaper.".into()),
            tags: vec!["dark".into(), "background".into(), "fonts".into()],
            preview_swatches: vec![
                "#1e1e2e".into(),
                "#313244".into(),
                "#cdd6f4".into(),
                "#cba6f7".into(),
            ],
            preview_image_url: Some("https://skins.braid.dev/previews/midnight-sakura.png".into()),
            download_url: "https://skins.braid.dev/packages/midnight-sakura-1.2.0.braid-skin"
                .into(),
            sha256: "a".repeat(64),
            size_bytes: Some(245_760),
            min_app_version: Some("0.5.9".into()),
            registry_id: "official".into(),
            installed_version: Some("1.0.0".into()),
            update_available: true,
        };

        let catalog = SkinRegistryCatalog {
            fetched_at: 1_766_275_200_000,
            sources: vec![source],
            entries: vec![entry],
            errors: vec![SkinRegistrySourceError {
                source_id: "community-mirror".into(),
                source_name: "Community Mirror".into(),
                url: "https://mirror.example/registry.json".into(),
                message: "HTTP 503 Service Unavailable".into(),
            }],
        };

        let val = serde_json::to_value(&catalog).expect("serialize catalog");
        assert_eq!(val["fetchedAt"], 1_766_275_200_000_i64);
        assert_eq!(
            val["entries"][0]["previewImageUrl"],
            "https://skins.braid.dev/previews/midnight-sakura.png"
        );
        assert_eq!(
            val["entries"][0]["downloadUrl"],
            "https://skins.braid.dev/packages/midnight-sakura-1.2.0.braid-skin"
        );
        assert_eq!(val["entries"][0]["sizeBytes"], 245_760);
        assert_eq!(val["entries"][0]["minAppVersion"], "0.5.9");
        assert_eq!(val["entries"][0]["registryId"], "official");
        assert_eq!(val["entries"][0]["installedVersion"], "1.0.0");
        assert_eq!(val["entries"][0]["updateAvailable"], true);
        assert_eq!(val["errors"][0]["sourceId"], "community-mirror");
        assert_eq!(val["errors"][0]["sourceName"], "Community Mirror");

        let back: SkinRegistryCatalog = serde_json::from_value(val).expect("deserialize catalog");
        assert_eq!(back, catalog);
    }
}
