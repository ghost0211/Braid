//! Online community skin store: static JSON registry sources, on-demand catalog fetch
//! (zero background polling), streaming bounded archive downloads (<= 25 MiB), mandatory
//! SHA-256 checksum verification with temporary file cleanup, and reuse of WP-121's
//! `skins::install_skin_archive_bytes` secure package installer (contract v1.45).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use braid_protocol::{
    RemoteSkinEntry, SkinRegistryCatalog, SkinRegistrySource, SkinRegistrySourceError, SkinSummary,
};
use braid_store::Store;
use futures::future::join_all;
use parking_lot::Mutex as SyncMutex;
use reqwest::{Client, Url, redirect};
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracing::warn;
use ulid::Ulid;
use zip::ZipArchive;

use crate::error::{BraidError, Result};
use crate::skins::{
    self, MAX_SVG_CSS_BYTES, is_builtin_skin_id, themes_dir_for_store, validate_skin_id,
};
use crate::support::{map_store_error, now_ms};

/// SQLite KV key storing [`SkinRegistrySource`] list without schema migrations.
pub const SKIN_REGISTRY_SOURCES_KEY: &str = "skin_registry_sources";

/// Stable ID of the built-in official Braid community skin registry.
pub const OFFICIAL_REGISTRY_ID: &str = "official";
/// Display name of the built-in official Braid community skin registry.
pub const OFFICIAL_REGISTRY_NAME: &str = "Braid Official Community Registry";
/// Default static GitHub raw `registry.json` URL for the official community skin store,
/// published from the Braid repository's `marketplace/` directory.
pub const OFFICIAL_REGISTRY_URL: &str =
    "https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/registry.json";

/// Maximum number of configured registry sources (including the built-in official source).
pub const MAX_REGISTRY_SOURCES: usize = 16;
/// Maximum allowed `registry.json` index response size (2 MiB).
pub const MAX_REGISTRY_INDEX_BYTES: usize = 2 * 1024 * 1024;
/// Maximum allowed remote `.braid-skin` download size (25 MiB).
pub const MAX_REMOTE_ARCHIVE_BYTES: usize = 25 * 1024 * 1024;

const INDEX_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const ARCHIVE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_REDIRECTS: usize = 5;
const MAX_URL_LEN: usize = 2048;
const MAX_SOURCE_NAME_LEN: usize = 100;
const MAX_ENTRIES_PER_SOURCE: usize = 512;

type CachedCatalogMap = HashMap<PathBuf, HashMap<(String, String), RemoteSkinEntry>>;

static CATALOG_CACHE: LazyLock<SyncMutex<CachedCatalogMap>> =
    LazyLock::new(|| SyncMutex::new(HashMap::new()));

static PROD_INDEX_CLIENT: LazyLock<std::result::Result<Client, String>> =
    LazyLock::new(|| build_http_client(INDEX_FETCH_TIMEOUT, false));

static PROD_DOWNLOAD_CLIENT: LazyLock<std::result::Result<Client, String>> =
    LazyLock::new(|| build_http_client(ARCHIVE_DOWNLOAD_TIMEOUT, false));

fn build_http_client(
    timeout: Duration,
    allow_loopback_http: bool,
) -> std::result::Result<Client, String> {
    #[allow(
        deprecated,
        reason = "Use the same locked TLS crypto provider as Tauri's updater"
    )]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let policy = redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many HTTP redirects.");
        }
        match validate_store_url(attempt.url().as_str(), allow_loopback_http) {
            Ok(_) => attempt.follow(),
            Err(err) => attempt.error(err.message),
        }
    });

    let mut builder = Client::builder()
        .timeout(timeout)
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(policy)
        .user_agent(concat!("Braid/", env!("CARGO_PKG_VERSION")));

    if allow_loopback_http {
        builder = builder.no_proxy();
    }

    builder.build().map_err(|err| err.to_string())
}

/// Returns the built-in official Braid community skin registry source.
pub fn official_registry_source() -> SkinRegistrySource {
    SkinRegistrySource {
        id: OFFICIAL_REGISTRY_ID.to_owned(),
        name: OFFICIAL_REGISTRY_NAME.to_owned(),
        url: OFFICIAL_REGISTRY_URL.to_owned(),
        enabled: true,
        builtin: true,
    }
}

/// Validates a registry index, preview image, or skin archive download URL.
///
/// In production (`allow_loopback_http == false`), strictly requires `https://` with a valid host
/// and no embedded credentials. Local loopback `http://127.0.0.1` / `http://[::1]` / `http://localhost`
/// is permitted only when explicitly enabled for offline unit tests.
pub fn validate_store_url(raw: &str, allow_loopback_http: bool) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin store URL must be non-empty and at most 2048 characters.",
        ));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!(
                "Skin store URL contains forbidden whitespace or control characters: '{trimmed}'"
            ),
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid skin store URL '{trimmed}': {err}"),
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Skin store URL must not contain embedded credentials.",
        ));
    }

    let host = parsed.host_str().ok_or_else(|| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Skin store URL is missing a host: '{trimmed}'"),
        )
    })?;

    match parsed.scheme() {
        "https" => Ok(trimmed.to_owned()),
        "http" if allow_loopback_http && is_loopback_host(host) => Ok(trimmed.to_owned()),
        other => Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Skin store URL must use https:// (received scheme '{other}'): '{trimmed}'"),
        )),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "127.0.0.1" || lower == "localhost" || lower == "[::1]" || lower == "::1"
}

/// Validates and normalizes a 64-character hexadecimal SHA-256 digest to lowercase.
pub fn normalize_sha256_hex(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Remote skin SHA-256 digest must be a 64-character hexadecimal string.",
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Constant-time ASCII equality for fixed-length lowercase SHA-256 hex strings.
fn sha256_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Returns `true` when `remote` is strictly newer than `installed`.
pub fn is_newer_skin_version(installed: &str, remote: &str) -> bool {
    let clean_installed = installed.trim().trim_start_matches(['v', 'V']);
    let clean_remote = remote.trim().trim_start_matches(['v', 'V']);
    if clean_installed.is_empty() || clean_remote.is_empty() {
        return false;
    }

    if let (Ok(v_inst), Ok(v_rem)) = (
        parse_lenient_semver(clean_installed),
        parse_lenient_semver(clean_remote),
    ) {
        return v_rem.cmp_precedence(&v_inst).is_gt();
    }

    let inst_parts: Vec<u64> = clean_installed
        .split('.')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect();
    let rem_parts: Vec<u64> = clean_remote
        .split('.')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect();
    if !inst_parts.is_empty() && !rem_parts.is_empty() {
        let len = inst_parts.len().max(rem_parts.len());
        for i in 0..len {
            let a = *inst_parts.get(i).unwrap_or(&0);
            let b = *rem_parts.get(i).unwrap_or(&0);
            if b > a {
                return true;
            }
            if b < a {
                return false;
            }
        }
        return false;
    }

    false
}

/// Returns `true` when `current_app_version` satisfies an optional `min_app_version` constraint
/// (i.e., `min_app_version` is absent, empty, or `<= current_app_version`).
pub fn is_app_version_compatible(current_app_version: &str, min_app_version: Option<&str>) -> bool {
    let Some(required) = min_app_version.map(str::trim).filter(|v| !v.is_empty()) else {
        return true;
    };
    !is_newer_skin_version(current_app_version, required)
}

/// Validates that the running Braid version meets a remote skin's `min_app_version` requirement
/// before downloading its `.braid-skin` archive.
pub fn check_min_app_version_compatibility(
    skin_id: &str,
    min_app_version: Option<&str>,
    current_app_version: &str,
) -> Result<()> {
    if is_app_version_compatible(current_app_version, min_app_version) {
        return Ok(());
    }
    let required = min_app_version
        .unwrap_or_default()
        .trim()
        .trim_start_matches(['v', 'V']);
    let current = current_app_version.trim().trim_start_matches(['v', 'V']);
    Err(BraidError::new(
        BraidError::CONFLICT,
        format!(
            "Skin '{skin_id}' requires Braid v{required} or newer (current version: v{current}). Please update Braid before installing."
        ),
    ))
}

fn parse_lenient_semver(raw: &str) -> std::result::Result<Version, semver::Error> {
    if let Ok(v) = Version::parse(raw) {
        return Ok(v);
    }
    // Support "1.2" -> "1.2.0" cleanly.
    if raw.matches('.').count() == 1 {
        return Version::parse(&format!("{raw}.0"));
    }
    Version::parse(raw)
}

// -----------------------------------------------------------------------------
// Public Store-backed Entry Points
// -----------------------------------------------------------------------------

/// Lists all configured skin registry sources (always starting with the built-in official source).
pub async fn list_registry_sources(store: &Store) -> Result<Vec<SkinRegistrySource>> {
    let raw = store
        .provider_configs()
        .get(SKIN_REGISTRY_SOURCES_KEY)
        .await
        .map_err(map_store_error)?;

    if let Some(value) = raw
        && let Ok(parsed) = serde_json::from_value::<Vec<SkinRegistrySource>>(value)
    {
        return Ok(ensure_official_source_present(parsed));
    }

    // Backwards compatibility: import any URLs saved in WP-121's `SkinSettings.registry_urls`.
    let mut sources = vec![official_registry_source()];
    if let Ok(settings) = skins::get_skin_settings(store).await {
        for (idx, url) in settings.registry_urls.into_iter().enumerate() {
            let trimmed = url.trim().to_owned();
            if trimmed.is_empty() || trimmed == OFFICIAL_REGISTRY_URL {
                continue;
            }
            sources.push(SkinRegistrySource {
                id: format!("custom-{}", idx + 1),
                name: format!("Custom Registry {}", idx + 1),
                url: trimmed,
                enabled: true,
                builtin: false,
            });
        }
    }
    Ok(sources)
}

/// Validates and persists skin registry sources (enforcing strict `https://` URLs).
pub async fn save_registry_sources(
    store: &Store,
    sources: Vec<SkinRegistrySource>,
) -> Result<Vec<SkinRegistrySource>> {
    save_registry_sources_with_policy(store, sources, false).await
}

/// On-demand fetch of remote skin catalogs from enabled registry sources (or one specific `source_id`).
///
/// Never runs automatically in the background; invoked strictly on explicit user navigation or refresh.
pub async fn fetch_registry_catalog(
    store: &Store,
    source_id: Option<&str>,
) -> Result<SkinRegistryCatalog> {
    let client = PROD_INDEX_CLIENT
        .as_ref()
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.clone()))?;
    fetch_registry_catalog_internal(store, source_id, client, false, MAX_REGISTRY_INDEX_BYTES).await
}

/// Downloads a remote `.braid-skin` archive with strict `https://` and `<= 25 MiB` streaming limits,
/// verifies its mandatory SHA-256 digest (rejecting & cleaning up temp files on mismatch), and
/// installs it via WP-121's `skins::install_skin_archive_bytes`.
pub async fn install_from_registry(
    store: &Store,
    registry_id: &str,
    skin_id: &str,
) -> Result<SkinSummary> {
    let index_client = PROD_INDEX_CLIENT
        .as_ref()
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.clone()))?;
    let download_client = PROD_DOWNLOAD_CLIENT
        .as_ref()
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.clone()))?;
    install_from_registry_internal(
        store,
        registry_id,
        skin_id,
        index_client,
        download_client,
        false,
        MAX_REGISTRY_INDEX_BYTES,
        MAX_REMOTE_ARCHIVE_BYTES,
    )
    .await
}

// -----------------------------------------------------------------------------
// Internal Policy-Parameterized Implementation (reused by offline TcpListener tests)
// -----------------------------------------------------------------------------

fn ensure_official_source_present(raw: Vec<SkinRegistrySource>) -> Vec<SkinRegistrySource> {
    let mut official = official_registry_source();
    let mut customs = Vec::new();
    for item in raw {
        if item.id == OFFICIAL_REGISTRY_ID {
            official.enabled = item.enabled;
        } else if item.url.trim().trim_end_matches('/')
            == OFFICIAL_REGISTRY_URL.trim_end_matches('/')
        {
            // Drop legacy custom entries that now duplicate the built-in official URL
            // (e.g. users who manually added `ghost0211/Braid/main/marketplace/registry.json`
            // before upgrading from v0.6.2).
            continue;
        } else {
            customs.push(SkinRegistrySource {
                builtin: false,
                ..item
            });
        }
    }
    let mut out = Vec::with_capacity(customs.len() + 1);
    out.push(official);
    out.extend(customs);
    out
}

async fn save_registry_sources_with_policy(
    store: &Store,
    sources: Vec<SkinRegistrySource>,
    allow_loopback_http: bool,
) -> Result<Vec<SkinRegistrySource>> {
    if sources.len() > MAX_REGISTRY_SOURCES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("At most {MAX_REGISTRY_SOURCES} skin registry sources are permitted."),
        ));
    }

    let existing = list_registry_sources(store).await?;
    let prev_official_enabled = existing
        .iter()
        .find(|s| s.id == OFFICIAL_REGISTRY_ID)
        .is_none_or(|s| s.enabled);

    let mut official = official_registry_source();
    official.enabled = prev_official_enabled;

    let mut seen_ids = HashSet::new();
    let mut seen_urls = HashSet::new();
    seen_ids.insert(OFFICIAL_REGISTRY_ID.to_owned());
    seen_urls.insert(OFFICIAL_REGISTRY_URL.to_owned());

    let mut normalized = Vec::with_capacity(sources.len().max(1));
    let mut custom_sources = Vec::new();

    for source in sources {
        let trimmed_id = source.id.trim();
        if trimmed_id == OFFICIAL_REGISTRY_ID {
            official.enabled = source.enabled;
            continue;
        }

        let valid_id = validate_skin_id(trimmed_id)?.to_owned();
        let valid_name = source.name.trim().to_owned();
        if valid_name.is_empty() || valid_name.len() > MAX_SOURCE_NAME_LEN {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Registry source name must be 1..={MAX_SOURCE_NAME_LEN} characters."),
            ));
        }
        let valid_url = validate_store_url(&source.url, allow_loopback_http)?;

        if !seen_ids.insert(valid_id.clone()) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Duplicate skin registry source ID '{valid_id}'."),
            ));
        }
        if !seen_urls.insert(valid_url.clone()) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Duplicate skin registry URL '{valid_url}'."),
            ));
        }

        custom_sources.push(SkinRegistrySource {
            id: valid_id,
            name: valid_name,
            url: valid_url,
            enabled: source.enabled,
            builtin: false,
        });
    }

    normalized.push(official);
    normalized.extend(custom_sources);

    let value = serde_json::to_value(&normalized)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    store
        .provider_configs()
        .set(SKIN_REGISTRY_SOURCES_KEY, &value)
        .await
        .map_err(map_store_error)?;

    // Keep `SkinSettings.registry_urls` aligned with configured custom sources.
    if let Ok(mut skin_settings) = skins::get_skin_settings_with_safe_mode(store, false).await {
        skin_settings.registry_urls = normalized
            .iter()
            .filter(|s| !s.builtin)
            .map(|s| s.url.clone())
            .collect();
        let _ = skins::set_skin_settings(store, skin_settings).await;
    }

    Ok(normalized)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRegistryIndex {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default, alias = "entries")]
    skins: Vec<RawRemoteSkinEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRemoteSkinEntry {
    id: String,
    name: String,
    #[serde(default)]
    author: Option<String>,
    version: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    preview_swatches: Vec<String>,
    #[serde(default)]
    preview_image_url: Option<String>,
    download_url: String,
    sha256: String,
    #[serde(default)]
    size_bytes: Option<u64>,
    #[serde(default)]
    min_app_version: Option<String>,
}

async fn fetch_registry_catalog_internal(
    store: &Store,
    source_id: Option<&str>,
    client: &Client,
    allow_loopback_http: bool,
    max_index_bytes: usize,
) -> Result<SkinRegistryCatalog> {
    let sources = list_registry_sources(store).await?;
    let target_sources: Vec<SkinRegistrySource> = match source_id.map(str::trim) {
        Some(id) if !id.is_empty() => {
            let found: Vec<_> = sources.iter().filter(|s| s.id == id).cloned().collect();
            if found.is_empty() {
                return Err(BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Skin registry source '{id}' was not found."),
                ));
            }
            found
        }
        _ => sources.iter().filter(|s| s.enabled).cloned().collect(),
    };

    let installed_versions: HashMap<String, String> = skins::list_skins(store)
        .await?
        .into_iter()
        .filter(|s| !s.builtin)
        .map(|s| (s.id, s.version))
        .collect();

    let fetches = target_sources.into_iter().map(|source| {
        let installed_ref = &installed_versions;
        async move {
            let outcome = fetch_single_source(
                client,
                &source,
                installed_ref,
                allow_loopback_http,
                max_index_bytes,
            )
            .await;
            (source, outcome)
        }
    });

    let results = join_all(fetches).await;

    let mut entries = Vec::new();
    let mut errors = Vec::new();

    for (source, outcome) in results {
        match outcome {
            Ok(source_entries) => entries.extend(source_entries),
            Err(err) => {
                warn!(
                    source_id = %source.id,
                    url = %source.url,
                    error = %err,
                    "Failed to fetch skin registry source"
                );
                errors.push(SkinRegistrySourceError {
                    source_id: source.id,
                    source_name: source.name,
                    url: source.url,
                    message: err.message,
                });
            }
        }
    }

    // Update per-themes-dir cache so `skin_registry_install` can resolve downloaded entries cleanly.
    let cache_key = themes_dir_for_store(store);
    {
        let mut guard = CATALOG_CACHE.lock();
        let entry_map = guard.entry(cache_key).or_default();
        if source_id.is_none() {
            entry_map.clear();
        } else if let Some(sid) = source_id {
            entry_map.retain(|(reg, _), _| reg != sid);
        }
        for entry in &entries {
            entry_map.insert((entry.registry_id.clone(), entry.id.clone()), entry.clone());
        }
    }

    Ok(SkinRegistryCatalog {
        fetched_at: now_ms(),
        sources,
        entries,
        errors,
    })
}

async fn fetch_single_source(
    client: &Client,
    source: &SkinRegistrySource,
    installed_versions: &HashMap<String, String>,
    allow_loopback_http: bool,
    max_index_bytes: usize,
) -> Result<Vec<RemoteSkinEntry>> {
    let valid_url = validate_store_url(&source.url, allow_loopback_http)?;

    let mut response = client
        .get(&valid_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .header(reqwest::header::PRAGMA, "no-cache")
        .send()
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to fetch registry '{}': {err}", source.name),
            )
        })?;

    if !response.status().is_success() {
        return Err(BraidError::new(
            BraidError::INTERNAL,
            format!(
                "Registry '{}' returned HTTP {}",
                source.name,
                response.status()
            ),
        ));
    }

    if let Some(len) = response.content_length()
        && len > max_index_bytes as u64
    {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Registry index exceeds maximum allowed size ({} bytes).",
                max_index_bytes
            ),
        ));
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("Failed reading registry response body: {err}"),
        )
    })? {
        if body.len().saturating_add(chunk.len()) > max_index_bytes {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Registry index exceeded maximum allowed size ({} bytes).",
                    max_index_bytes
                ),
            ));
        }
        body.extend_from_slice(&chunk);
    }

    let index: RawRegistryIndex = serde_json::from_slice(&body).map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid registry JSON from '{}': {err}", source.name),
        )
    })?;

    if let Some(version) = index.schema_version
        && version != 1
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Unsupported registry schemaVersion {version} (expected 1)."),
        ));
    }

    let mut seen_skin_ids = HashSet::new();
    let mut validated = Vec::new();

    for raw in index.skins.into_iter().take(MAX_ENTRIES_PER_SOURCE) {
        let Ok(id) = validate_skin_id(raw.id.trim()).map(str::to_owned) else {
            continue;
        };
        if is_builtin_skin_id(&id) || !seen_skin_ids.insert(id.clone()) {
            continue;
        }
        let name = raw.name.trim().to_owned();
        let version = raw.version.trim().to_owned();
        if name.is_empty() || version.is_empty() {
            continue;
        }
        let Ok(download_url) = validate_store_url(&raw.download_url, allow_loopback_http) else {
            continue;
        };
        let Ok(sha256) = normalize_sha256_hex(&raw.sha256) else {
            continue;
        };
        if raw
            .size_bytes
            .is_some_and(|sz| sz > MAX_REMOTE_ARCHIVE_BYTES as u64)
        {
            continue;
        }
        let preview_image_url = raw
            .preview_image_url
            .as_deref()
            .and_then(|url| validate_store_url(url, allow_loopback_http).ok());

        let tags: Vec<String> = raw
            .tags
            .into_iter()
            .map(|t| t.trim().to_ascii_lowercase())
            .filter(|t| !t.is_empty() && t.len() <= 32)
            .take(12)
            .collect();
        let preview_swatches: Vec<String> = raw
            .preview_swatches
            .into_iter()
            .map(|c| c.trim().to_owned())
            .filter(|c| c.starts_with('#') && (c.len() == 4 || c.len() == 7 || c.len() == 9))
            .take(5)
            .collect();

        let installed_version = installed_versions.get(&id).cloned();
        let update_available = installed_version
            .as_deref()
            .is_some_and(|inst| is_newer_skin_version(inst, &version));

        validated.push(RemoteSkinEntry {
            id,
            name,
            author: raw
                .author
                .map(|a| a.trim().to_owned())
                .filter(|a| !a.is_empty()),
            version,
            description: raw
                .description
                .map(|d| d.trim().to_owned())
                .filter(|d| !d.is_empty()),
            tags,
            preview_swatches,
            preview_image_url,
            download_url,
            sha256,
            size_bytes: raw.size_bytes,
            min_app_version: raw
                .min_app_version
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
            registry_id: source.id.clone(),
            installed_version,
            update_available,
        });
    }

    Ok(validated)
}

/// RAII temporary download file guard guaranteeing cleanup on error, mismatch, or completion.
struct TempDownloadGuard {
    path: PathBuf,
}

impl TempDownloadGuard {
    fn create(themes_dir: &Path) -> Result<(Self, fs::File)> {
        fs::create_dir_all(themes_dir)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        let path = themes_dir.join(format!(".tmp-download-{}.braid-skin", Ulid::generate()));
        let file = fs::File::create(&path)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        Ok((Self { path }, file))
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDownloadGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[allow(clippy::too_many_arguments)]
async fn install_from_registry_internal(
    store: &Store,
    registry_id: &str,
    skin_id: &str,
    index_client: &Client,
    download_client: &Client,
    allow_loopback_http: bool,
    max_index_bytes: usize,
    max_archive_bytes: usize,
) -> Result<SkinSummary> {
    let registry_id = registry_id.trim();
    let skin_id = validate_skin_id(skin_id.trim())?.to_owned();
    if is_builtin_skin_id(&skin_id) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("Built-in skin '{skin_id}' cannot be overwritten by a remote package."),
        ));
    }

    let themes_dir = themes_dir_for_store(store);
    let mut entry_opt = {
        let guard = CATALOG_CACHE.lock();
        guard
            .get(&themes_dir)
            .and_then(|map| map.get(&(registry_id.to_owned(), skin_id.clone())))
            .cloned()
    };

    if entry_opt.is_none() {
        let catalog = fetch_registry_catalog_internal(
            store,
            Some(registry_id),
            index_client,
            allow_loopback_http,
            max_index_bytes,
        )
        .await?;
        entry_opt = catalog
            .entries
            .into_iter()
            .find(|item| item.registry_id == registry_id && item.id == skin_id);
        if entry_opt.is_none()
            && let Some(err) = catalog.errors.first()
        {
            return Err(BraidError::new(BraidError::INTERNAL, err.message.clone()));
        }
    }

    let entry = entry_opt.ok_or_else(|| {
        BraidError::new(
            BraidError::NOT_FOUND,
            format!("Skin '{skin_id}' was not found in registry '{registry_id}'."),
        )
    })?;

    // Reject incompatible skins before making any network download request for the ZIP archive.
    check_min_app_version_compatibility(
        &skin_id,
        entry.min_app_version.as_deref(),
        env!("CARGO_PKG_VERSION"),
    )?;

    let download_url = validate_store_url(&entry.download_url, allow_loopback_http)?;
    let expected_sha256 = normalize_sha256_hex(&entry.sha256)?;

    // Stream download to temp file with strict size cap + incremental SHA-256 verification.
    let verified_bytes = download_and_verify_archive(
        download_client,
        &themes_dir,
        &download_url,
        &expected_sha256,
        &skin_id,
        max_archive_bytes,
    )
    .await?;

    // Defense-in-depth: confirm the archive's manifest.json ID matches the requested catalog skin ID.
    verify_archive_manifest_id(&verified_bytes, &skin_id)?;

    // Reuse WP-121's full verification, SVG sanitizer, CSS validator, and atomic installer.
    let summary = skins::install_skin_archive_bytes(store, verified_bytes).await?;

    // Refresh cached installation state for this entry.
    {
        let mut guard = CATALOG_CACHE.lock();
        if let Some(map) = guard.get_mut(&themes_dir)
            && let Some(cached) = map.get_mut(&(registry_id.to_owned(), skin_id))
        {
            cached.installed_version = Some(summary.version.clone());
            cached.update_available = is_newer_skin_version(&summary.version, &cached.version);
        }
    }

    Ok(summary)
}

async fn download_and_verify_archive(
    client: &Client,
    themes_dir: &Path,
    download_url: &str,
    expected_sha256: &str,
    skin_id: &str,
    max_archive_bytes: usize,
) -> Result<Vec<u8>> {
    let mut response = client.get(download_url).send().await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to download skin '{skin_id}': {err}"),
        )
    })?;

    if !response.status().is_success() {
        return Err(BraidError::new(
            BraidError::INTERNAL,
            format!(
                "Download failed for skin '{skin_id}' with HTTP {}",
                response.status()
            ),
        ));
    }

    if let Some(content_len) = response.content_length()
        && content_len > max_archive_bytes as u64
    {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "Skin archive '{}' exceeds maximum download limit of {} bytes.",
                skin_id, max_archive_bytes
            ),
        ));
    }

    let (temp_guard, mut temp_file) = TempDownloadGuard::create(themes_dir)?;
    let mut hasher = Sha256::new();
    let mut total_bytes: usize = 0;

    while let Some(chunk) = response.chunk().await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("Interrupted while downloading skin '{skin_id}': {err}"),
        )
    })? {
        let next_total = total_bytes.saturating_add(chunk.len());
        if next_total > max_archive_bytes {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Skin archive '{}' exceeded maximum download limit of {} bytes.",
                    skin_id, max_archive_bytes
                ),
            ));
        }
        temp_file
            .write_all(&chunk)
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        hasher.update(&chunk);
        total_bytes = next_total;
    }

    temp_file
        .flush()
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    drop(temp_file);

    if total_bytes == 0 {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Downloaded skin archive '{skin_id}' is empty."),
        ));
    }

    let actual_sha256 = hex_lower(&hasher.finalize());
    if !sha256_eq(&actual_sha256, expected_sha256) {
        // `temp_guard` drops here and immediately removes the unverified temporary file.
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "SHA-256 checksum mismatch for skin '{skin_id}': expected {expected_sha256}, got {actual_sha256}."
            ),
        ));
    }

    let verified_bytes = fs::read(temp_guard.path())
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    drop(temp_guard);
    Ok(verified_bytes)
}

#[derive(Deserialize)]
struct ManifestIdOnly {
    id: String,
}

/// Checks that the ZIP archive's `manifest.json` declares `id == expected_id` (supporting both flat
/// archives and single-root-folder archives) before passing bytes into `install_skin_archive_bytes`.
fn verify_archive_manifest_id(bytes: &[u8], expected_id: &str) -> Result<()> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|err| {
        BraidError::new(
            BraidError::INVALID_PATH,
            format!("Invalid .braid-skin archive: {err}"),
        )
    })?;

    let mut candidates: Vec<(String, Vec<u8>)> = Vec::new();
    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Failed to inspect ZIP entry #{idx}: {err}"),
            )
        })?;
        if entry.is_dir() {
            continue;
        }
        let Ok(name) = entry.name() else {
            continue;
        };
        let norm = name.replace('\\', "/");
        if norm.starts_with("__MACOSX/") || norm.ends_with("/.DS_Store") || norm == ".DS_Store" {
            continue;
        }
        if norm == "manifest.json"
            || (norm.matches('/').count() == 1 && norm.ends_with("/manifest.json"))
        {
            let mut buf = Vec::new();
            (&mut entry)
                .take((MAX_SVG_CSS_BYTES + 1) as u64)
                .read_to_end(&mut buf)
                .map_err(|err| BraidError::new(BraidError::INVALID_PATH, err.to_string()))?;
            if buf.len() <= MAX_SVG_CSS_BYTES {
                candidates.push((norm, buf));
            }
        }
    }

    if candidates.len() == 1 {
        let parsed: ManifestIdOnly = serde_json::from_slice(&candidates[0].1).map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Failed to parse manifest.json inside archive: {err}"),
            )
        })?;
        if parsed.id != expected_id {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Archive manifest ID '{}' does not match requested catalog skin ID '{expected_id}'.",
                    parsed.id
                ),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use base64::Engine as _;
    use braid_protocol::{SkinManifest, SkinVariants};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    use super::*;

    async fn test_store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(dir.path()).await.expect("open store");
        (dir, store)
    }

    fn build_valid_skin_zip(id: &str, name: &str, version: &str) -> Vec<u8> {
        let mut dark = BTreeMap::new();
        dark.insert("--bg-app".into(), "#10131b".into());
        dark.insert("--bg-panel".into(), "#181d29".into());
        dark.insert("--text-primary".into(), "#edf2ff".into());
        dark.insert("--accent".into(), "#60a5fa".into());
        dark.insert("--text-on-accent".into(), "#0b1020".into());

        let manifest = SkinManifest {
            schema_version: 1,
            id: id.into(),
            name: name.into(),
            author: Some("Community Author".into()),
            version: version.into(),
            description: Some("Offline test skin package.".into()),
            tags: vec!["dark".into(), "icons".into()],
            preview_swatches: vec![
                "#10131b".into(),
                "#181d29".into(),
                "#edf2ff".into(),
                "#60a5fa".into(),
            ],
            variants: SkinVariants {
                dark: Some(dark),
                light: None,
            },
            code_theme: None,
            background: None,
            fonts: vec![],
            icons: BTreeMap::new(),
            icon_stroke_width: None,
            custom_css_path: None,
            effects_css_path: None,
            effects: None,
        };

        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("manifest.json", opts).unwrap();
            let bytes = serde_json::to_vec_pretty(&manifest).unwrap();
            zip.write_all(&bytes).unwrap();
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    fn sha256_of(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hex_lower(&hasher.finalize())
    }

    struct MockRoute {
        status: &'static str,
        content_type: &'static str,
        body: Vec<u8>,
    }

    async fn spawn_mock_http_server(
        routes: HashMap<String, MockRoute>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");
        let routes = Arc::new(routes);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");

                    let (status, content_type, body) = match routes.get(path) {
                        Some(route) => (route.status, route.content_type, route.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };

                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[test]
    fn url_validation_rejects_non_https_in_production_and_allows_loopback_only_when_permitted() {
        assert!(validate_store_url("https://example.com/registry.json", false).is_ok());
        assert!(validate_store_url("http://example.com/registry.json", false).is_err());
        assert!(validate_store_url("http://127.0.0.1:8080/registry.json", false).is_err());
        assert!(validate_store_url("file:///etc/passwd", false).is_err());
        assert!(validate_store_url("javascript:alert(1)", false).is_err());
        assert!(validate_store_url("https://user:pass@example.com/reg.json", false).is_err());
        assert!(validate_store_url("https://example.com/has space.json", false).is_err());

        // Loopback HTTP allowed strictly when test policy opts in.
        assert!(validate_store_url("http://127.0.0.1:18080/registry.json", true).is_ok());
        assert!(validate_store_url("http://example.com/registry.json", true).is_err());
        assert!(validate_store_url("file:///tmp/reg.json", true).is_err());
    }

    #[test]
    fn semver_comparison_marks_strictly_newer_versions_only() {
        assert!(is_newer_skin_version("1.0.0", "1.0.1"));
        assert!(is_newer_skin_version("1.2.0", "1.10.0"));
        assert!(is_newer_skin_version("v1.0.0", "v2.0.0"));
        assert!(is_newer_skin_version("1.2", "1.3"));
        assert!(!is_newer_skin_version("1.2.0", "1.2.0"));
        assert!(!is_newer_skin_version("2.0.0", "1.9.9"));
    }

    #[tokio::test]
    async fn offline_registry_happy_path_version_updates_and_install_reuse_wp121_engine() {
        let (_dir, store) = test_store().await;
        let zip_v1 = build_valid_skin_zip("aurora-drift", "Aurora Drift", "1.0.0");
        let zip_v2 = build_valid_skin_zip("aurora-drift", "Aurora Drift", "1.2.0");
        let sha_v1 = sha256_of(&zip_v1);
        let sha_v2 = sha256_of(&zip_v2);

        let mut routes: HashMap<String, MockRoute> = HashMap::new();
        routes.insert(
            "/pkg-v1.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: zip_v1.clone(),
            },
        );
        routes.insert(
            "/pkg-v2.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: zip_v2.clone(),
            },
        );

        // Bind server with known local base URL.
        let server_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!(
            "http://127.0.0.1:{}",
            server_listener.local_addr().unwrap().port()
        );
        let reg_v1 = serde_json::json!({
            "schemaVersion": 1,
            "skins": [{
                "id": "aurora-drift",
                "name": "Aurora Drift",
                "author": "Community Author",
                "version": "1.0.0",
                "description": "Cool aurora palette",
                "tags": ["dark", "icons"],
                "previewSwatches": ["#10131b", "#181d29", "#edf2ff", "#60a5fa"],
                "downloadUrl": format!("{base_url}/pkg-v1.braid-skin"),
                "sha256": sha_v1,
                "sizeBytes": zip_v1.len()
            }]
        });
        let reg_v2 = serde_json::json!({
            "schemaVersion": 1,
            "skins": [{
                "id": "aurora-drift",
                "name": "Aurora Drift",
                "author": "Community Author",
                "version": "1.2.0",
                "description": "Cool aurora palette v2",
                "tags": ["dark", "icons"],
                "previewSwatches": ["#10131b", "#181d29", "#edf2ff", "#60a5fa"],
                "downloadUrl": format!("{base_url}/pkg-v2.braid-skin"),
                "sha256": sha_v2,
                "sizeBytes": zip_v2.len()
            }]
        });

        routes.insert(
            "/registry-v1.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&reg_v1).unwrap(),
            },
        );
        routes.insert(
            "/registry-v2.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&reg_v2).unwrap(),
            },
        );

        let routes = Arc::new(routes);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = server_listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, ct, body) = match routes.get(path) {
                        Some(r) => (r.status, r.content_type, r.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };
                    let hdr = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        // 1. Reject http:// in production save_registry_sources
        let prod_reject = save_registry_sources(
            &store,
            vec![SkinRegistrySource {
                id: "local-dev".into(),
                name: "Local Dev".into(),
                url: format!("{base_url}/registry-v1.json"),
                enabled: true,
                builtin: false,
            }],
        )
        .await;
        assert!(prod_reject.is_err());

        // 2. Save loopback source under test policy (disable official so zero external calls happen).
        let saved = save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "local-community".into(),
                    name: "Local Community".into(),
                    url: format!("{base_url}/registry-v1.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .expect("save sources");
        assert_eq!(saved.len(), 2);
        assert!(saved[0].builtin && !saved[0].enabled);

        let client = build_http_client(INDEX_FETCH_TIMEOUT, true).expect("client");

        // 3. Fetch v1 catalog -> not installed yet
        let catalog_v1 =
            fetch_registry_catalog_internal(&store, None, &client, true, MAX_REGISTRY_INDEX_BYTES)
                .await
                .expect("fetch v1");
        assert!(catalog_v1.errors.is_empty());
        assert_eq!(catalog_v1.entries.len(), 1);
        assert_eq!(catalog_v1.entries[0].id, "aurora-drift");
        assert_eq!(catalog_v1.entries[0].installed_version, None);
        assert!(!catalog_v1.entries[0].update_available);

        // 4. Install v1 with valid SHA-256 -> installed via WP-121 engine
        let installed_v1 = install_from_registry_internal(
            &store,
            "local-community",
            "aurora-drift",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect("install v1");
        assert_eq!(installed_v1.id, "aurora-drift");
        assert_eq!(installed_v1.version, "1.0.0");

        // Verify zero leftover temp download files in themes dir.
        let themes_dir = themes_dir_for_store(&store);
        let leftover_temps: Vec<_> = fs::read_dir(&themes_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".tmp-download-")
            })
            .collect();
        assert!(leftover_temps.is_empty());

        // 5. Point registry source to v2 -> fetch marks installedVersion="1.0.0", updateAvailable=true!
        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "local-community".into(),
                    name: "Local Community".into(),
                    url: format!("{base_url}/registry-v2.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .expect("update source to v2");

        let catalog_v2 =
            fetch_registry_catalog_internal(&store, None, &client, true, MAX_REGISTRY_INDEX_BYTES)
                .await
                .expect("fetch v2");
        assert_eq!(catalog_v2.entries.len(), 1);
        assert_eq!(
            catalog_v2.entries[0].installed_version.as_deref(),
            Some("1.0.0")
        );
        assert!(catalog_v2.entries[0].update_available);

        // 6. One-click update installs v2 cleanly.
        let installed_v2 = install_from_registry_internal(
            &store,
            "local-community",
            "aurora-drift",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect("upgrade to v2");
        assert_eq!(installed_v2.version, "1.2.0");

        let catalog_after =
            fetch_registry_catalog_internal(&store, None, &client, true, MAX_REGISTRY_INDEX_BYTES)
                .await
                .expect("fetch after update");
        assert_eq!(
            catalog_after.entries[0].installed_version.as_deref(),
            Some("1.2.0")
        );
        assert!(!catalog_after.entries[0].update_available);

        server.abort();
    }

    #[tokio::test]
    async fn offline_registry_rejects_sha256_mismatch_oversized_downloads_and_gracefully_reports_corrupt_sources()
     {
        let (_dir, store) = test_store().await;
        let good_zip = build_valid_skin_zip("tampered-skin", "Tampered Skin", "1.0.0");
        let wrong_sha = "0".repeat(64);
        let oversized_blob = vec![b'A'; 4096];
        let oversized_sha = sha256_of(&oversized_blob);

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

        let reg_good = serde_json::json!({
            "schemaVersion": 1,
            "skins": [
                {
                    "id": "tampered-skin",
                    "name": "Tampered Skin",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/tampered.braid-skin"),
                    "sha256": wrong_sha
                },
                {
                    "id": "huge-skin",
                    "name": "Huge Skin",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/huge.braid-skin"),
                    "sha256": oversized_sha
                },
                {
                    "id": "bad-scheme-skin",
                    "name": "Bad Scheme",
                    "version": "1.0.0",
                    "downloadUrl": "file:///etc/passwd",
                    "sha256": "a".repeat(64)
                }
            ]
        });

        let mut routes: HashMap<String, MockRoute> = HashMap::new();
        routes.insert(
            "/good-reg.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&reg_good).unwrap(),
            },
        );
        routes.insert(
            "/corrupt-reg.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: b"{not valid json".to_vec(),
            },
        );
        routes.insert(
            "/oversized-reg.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: vec![b' '; 8192],
            },
        );
        routes.insert(
            "/tampered.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: good_zip,
            },
        );
        routes.insert(
            "/huge.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: oversized_blob,
            },
        );

        let routes = Arc::new(routes);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, ct, body) = match routes.get(path) {
                        Some(r) => (r.status, r.content_type, r.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };
                    let hdr = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "healthy".into(),
                    name: "Healthy Source".into(),
                    url: format!("{base_url}/good-reg.json"),
                    enabled: true,
                    builtin: false,
                },
                SkinRegistrySource {
                    id: "corrupt".into(),
                    name: "Corrupt Source".into(),
                    url: format!("{base_url}/corrupt-reg.json"),
                    enabled: true,
                    builtin: false,
                },
                SkinRegistrySource {
                    id: "too-big-index".into(),
                    name: "Oversized Index".into(),
                    url: format!("{base_url}/oversized-reg.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .expect("save sources");

        let client = build_http_client(INDEX_FETCH_TIMEOUT, true).expect("client");

        // Fetch with a 4 KiB index limit -> healthy source succeeds, corrupt & oversized sources return source-level errors!
        let catalog = fetch_registry_catalog_internal(&store, None, &client, true, 4096)
            .await
            .expect("catalog should gracefully return partial success");

        // `bad-scheme-skin` (file://) MUST have been filtered out!
        let ids: Vec<&str> = catalog.entries.iter().map(|e| e.id.as_str()).collect();
        assert!(ids.contains(&"tampered-skin"));
        assert!(ids.contains(&"huge-skin"));
        assert!(!ids.contains(&"bad-scheme-skin"));

        // Corrupt & oversized sources appear cleanly in `catalog.errors`.
        assert_eq!(catalog.errors.len(), 2);
        let err_sources: HashSet<&str> = catalog
            .errors
            .iter()
            .map(|e| e.source_id.as_str())
            .collect();
        assert!(err_sources.contains("corrupt"));
        assert!(err_sources.contains("too-big-index"));

        // 1. SHA-256 mismatch MUST fail immediately, NOT install the skin, and clean up temp files!
        let sha_err = install_from_registry_internal(
            &store,
            "healthy",
            "tampered-skin",
            &client,
            &client,
            true,
            4096,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect_err("SHA-256 mismatch must be rejected");
        assert!(sha_err.message.contains("SHA-256 checksum mismatch"));
        assert!(skins::get_skin(&store, "tampered-skin").await.is_err());

        let themes_dir = themes_dir_for_store(&store);
        if themes_dir.exists() {
            let leftovers: Vec<_> = fs::read_dir(&themes_dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .starts_with(".tmp-download-")
                })
                .collect();
            assert!(
                leftovers.is_empty(),
                "temp file must be removed on SHA mismatch"
            );
        }

        // 2. Oversized archive (> limit) MUST be rejected before finishing download!
        let size_err = install_from_registry_internal(
            &store,
            "healthy",
            "huge-skin",
            &client,
            &client,
            true,
            4096,
            1024, // 1 KiB cap vs 4 KiB archive
        )
        .await
        .expect_err("oversized archive must be rejected");
        assert!(size_err.message.contains("maximum download limit"));
        assert!(skins::get_skin(&store, "huge-skin").await.is_err());

        // Use spawn_mock_http_server helper so there is no dead_code warning and verify 404 graceful error.
        let (empty_base, empty_handle) = spawn_mock_http_server(HashMap::new()).await;
        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "missing-404".into(),
                    name: "Missing".into(),
                    url: format!("{empty_base}/nope.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .unwrap();
        let err_catalog = fetch_registry_catalog_internal(&store, None, &client, true, 4096)
            .await
            .unwrap();
        assert_eq!(err_catalog.errors.len(), 1);
        assert!(err_catalog.errors[0].message.contains("404"));

        empty_handle.abort();
        server.abort();
    }

    #[tokio::test]
    async fn offline_registry_reuses_wp121_security_checks_and_blocks_manifest_id_spoofing() {
        let (_dir, store) = test_store().await;

        // 1. Archive with matching SHA-256 but forbidden `.js` file inside -> WP-121 rejects!
        let mut js_zip_cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut js_zip_cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("manifest.json", opts).unwrap();
            let manifest = serde_json::json!({
                "schemaVersion": 1,
                "id": "evil-js-skin",
                "name": "Evil JS Skin",
                "variants": { "dark": { "--bg-app": "#111111" } }
            });
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            zip.start_file("assets/payload.js", opts).unwrap();
            zip.write_all(b"alert(1)").unwrap();
            zip.finish().unwrap();
        }
        let js_zip = js_zip_cursor.into_inner();
        let js_sha = sha256_of(&js_zip);

        // 2. Archive with matching SHA-256 whose manifest.id differs from catalog entry.id -> rejected!
        let spoofed_zip = build_valid_skin_zip("other-skin-id", "Spoofed", "1.0.0");
        let spoofed_sha = sha256_of(&spoofed_zip);

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

        let reg = serde_json::json!({
            "schemaVersion": 1,
            "skins": [
                {
                    "id": "evil-js-skin",
                    "name": "Evil JS Skin",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/evil-js.braid-skin"),
                    "sha256": js_sha
                },
                {
                    "id": "expected-skin",
                    "name": "Expected Skin",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/spoofed.braid-skin"),
                    "sha256": spoofed_sha
                }
            ]
        });

        let mut routes: HashMap<String, MockRoute> = HashMap::new();
        routes.insert(
            "/registry.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&reg).unwrap(),
            },
        );
        routes.insert(
            "/evil-js.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: js_zip,
            },
        );
        routes.insert(
            "/spoofed.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: spoofed_zip,
            },
        );
        let routes = Arc::new(routes);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, ct, body) = match routes.get(path) {
                        Some(r) => (r.status, r.content_type, r.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };
                    let hdr = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "sec-test".into(),
                    name: "Security Test".into(),
                    url: format!("{base_url}/registry.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .unwrap();

        let client = build_http_client(INDEX_FETCH_TIMEOUT, true).expect("client");

        let js_err = install_from_registry_internal(
            &store,
            "sec-test",
            "evil-js-skin",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect_err("archive containing .js must be rejected by WP-121 verifier");
        assert_eq!(
            js_err.code,
            BraidError::INVALID_PATH,
            "unexpected error for .js archive: {}",
            js_err.message
        );
        assert!(skins::get_skin(&store, "evil-js-skin").await.is_err());

        let spoof_err = install_from_registry_internal(
            &store,
            "sec-test",
            "expected-skin",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect_err("spoofed manifest.id must be rejected");
        assert!(
            spoof_err
                .message
                .contains("does not match requested catalog skin ID")
        );
        assert!(skins::get_skin(&store, "other-skin-id").await.is_err());

        server.abort();
    }

    #[tokio::test]
    async fn bundled_marketplace_registry_installs_all_real_packages_end_to_end() {
        let (_dir, store) = test_store().await;
        let marketplace_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../marketplace");
        let registry_raw = fs::read_to_string(marketplace_dir.join("registry.json"))
            .expect("read marketplace/registry.json");
        let mut registry_value: serde_json::Value =
            serde_json::from_str(&registry_raw).expect("parse marketplace registry");
        assert_eq!(registry_value["schemaVersion"], 1);
        assert!(OFFICIAL_REGISTRY_URL.starts_with("https://"));
        assert!(OFFICIAL_REGISTRY_URL.ends_with("/marketplace/registry.json"));

        // Bind the loopback test server first so catalog download URLs can point at it.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

        let mut expected = Vec::new();
        let mut routes: HashMap<String, MockRoute> = HashMap::new();
        let entries = registry_value["skins"]
            .as_array_mut()
            .expect("registry skins array");
        assert!(
            entries.len() >= 33,
            "marketplace should ship at least 33 curated skins (found {})",
            entries.len()
        );
        for entry in entries.iter_mut() {
            let id = entry["id"].as_str().expect("skin id").to_owned();
            let version = entry["version"].as_str().expect("skin version").to_owned();
            let file_name = entry["downloadUrl"]
                .as_str()
                .expect("downloadUrl")
                .rsplit('/')
                .next()
                .expect("package filename")
                .to_owned();
            let bytes = fs::read(marketplace_dir.join("packages").join(&file_name))
                .unwrap_or_else(|err| panic!("read package {file_name}: {err}"));
            assert_eq!(entry["sha256"].as_str().unwrap(), sha256_of(&bytes));
            assert_eq!(entry["sizeBytes"].as_u64().unwrap() as usize, bytes.len());
            let preview_name = entry["previewImageUrl"]
                .as_str()
                .expect("previewImageUrl")
                .rsplit('/')
                .next()
                .expect("preview filename")
                .to_owned();
            let preview = fs::read(marketplace_dir.join("previews").join(&preview_name))
                .unwrap_or_else(|err| panic!("read preview {preview_name}: {err}"));
            assert_eq!(&preview[..8], b"\x89PNG\r\n\x1a\n", "preview must be a PNG");
            routes.insert(
                format!("/packages/{file_name}"),
                MockRoute {
                    status: "200 OK",
                    content_type: "application/octet-stream",
                    body: bytes,
                },
            );
            entry["downloadUrl"] =
                serde_json::Value::String(format!("{base_url}/packages/{file_name}"));
            expected.push((id, version));
        }
        routes.insert(
            "/registry.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&registry_value).unwrap(),
            },
        );

        let routes = Arc::new(routes);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let (status, ct, body) = match routes.get(path) {
                        Some(r) => (r.status, r.content_type, r.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };
                    let hdr = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "local-market".into(),
                    name: "Bundled Marketplace Test".into(),
                    url: format!("{base_url}/registry.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .expect("save local marketplace source");

        let client = build_http_client(INDEX_FETCH_TIMEOUT, true).expect("client");
        let catalog =
            fetch_registry_catalog_internal(&store, None, &client, true, MAX_REGISTRY_INDEX_BYTES)
                .await
                .expect("fetch bundled marketplace catalog");
        assert!(catalog.errors.is_empty(), "{:?}", catalog.errors);
        assert_eq!(catalog.entries.len(), expected.len());

        let mut hd_webp_count = 0usize;
        for (id, version) in expected {
            let entry = catalog
                .entries
                .iter()
                .find(|item| item.id == id)
                .unwrap_or_else(|| panic!("catalog missing {id}"));
            assert_eq!(entry.version, version);
            let summary = install_from_registry_internal(
                &store,
                "local-market",
                &id,
                &client,
                &client,
                true,
                MAX_REGISTRY_INDEX_BYTES,
                MAX_REMOTE_ARCHIVE_BYTES,
            )
            .await
            .unwrap_or_else(|err| panic!("install {id} from marketplace: {}", err.message));
            assert_eq!(summary.id, id);
            assert_eq!(summary.version, version);
            assert!(!summary.builtin);
            assert_eq!(
                summary.contrast_warning_count, 0,
                "{id} has contrast warnings"
            );

            let detail = skins::get_skin(&store, &id)
                .await
                .expect("get installed skin");
            assert!(
                summary.has_effects_css,
                "{id} must bundle allowlist-validated effects.css"
            );
            assert!(
                detail
                    .effects_css
                    .as_deref()
                    .is_some_and(|css| !css.trim().is_empty()),
                "{id} detail must expose effectsCss"
            );
            for slot in [
                braid_protocol::SkinIconSlot::StatusRunning,
                braid_protocol::SkinIconSlot::StatusStarting,
                braid_protocol::SkinIconSlot::StatusApproval,
                braid_protocol::SkinIconSlot::StatusUnread,
                braid_protocol::SkinIconSlot::StatusIdle,
                braid_protocol::SkinIconSlot::StatusFailed,
            ] {
                assert!(
                    detail.manifest.icons.contains_key(&slot),
                    "{id} must define status icon slot {slot:?}"
                );
            }
            if let Some(background) = &detail.manifest.background {
                if let Some(app_layer) = &background.app {
                    assert_eq!(
                        summary.preview_asset.as_deref(),
                        Some(
                            app_layer
                                .poster_asset
                                .as_deref()
                                .unwrap_or(&app_layer.asset)
                        ),
                        "{id} should prefer a static poster for previewAsset"
                    );
                }
                if id == "coral-aquarium" {
                    assert_eq!(summary.version, "3.0.0");
                    assert!(!is_app_version_compatible(
                        "0.8.5",
                        entry.min_app_version.as_deref()
                    ));
                    assert!(
                        background.motion.is_none(),
                        "coral-aquarium v3.0.0 should migrate off hardcoded motion.kind"
                    );
                    assert!(summary.has_scene_sandbox);
                    let sandbox = background
                        .scene_sandbox
                        .as_ref()
                        .expect("coral-aquarium v3.0.0 must declare sceneSandbox");
                    assert_eq!(sandbox.entry, "scene/index.html");
                    assert!(
                        detail
                            .scene_html
                            .as_deref()
                            .is_some_and(|html| html.contains("<canvas")),
                        "coral-aquarium v3.0.0 must bundle canvas sceneHtml"
                    );
                }
                if id == "rain-city" {
                    assert_eq!(summary.version, "2.2.1");
                    assert!(background.motion.is_none());
                    assert!(summary.has_scene_sandbox);
                    let sandbox = background
                        .scene_sandbox
                        .as_ref()
                        .expect("rain-city must declare sceneSandbox for falling rain");
                    assert_eq!(sandbox.entry, "scene/index.html");
                    assert_eq!(
                        sandbox.reduced_motion,
                        braid_protocol::SkinSceneLayerReducedMotion::Freeze
                    );
                    assert!(
                        detail.scene_html.as_deref().is_some_and(
                            |html| html.contains("<canvas") && html.contains("nearDrops")
                        ),
                        "rain-city must bundle the animated rain canvas sceneHtml"
                    );
                }
                if id == "windmill-coast" {
                    assert_eq!(summary.version, "3.0.0");
                    assert!(!is_app_version_compatible(
                        "0.8.6",
                        entry.min_app_version.as_deref()
                    ));
                    assert!(
                        background.motion.is_none(),
                        "windmill-coast v3.0.0 should migrate off hardcoded motion.kind"
                    );
                    assert_eq!(background.scene_layers.len(), 3);
                    assert!(background.scene_layers.iter().any(|l| {
                        l.id.as_deref() == Some("windmill-sails")
                            && l.motion.as_ref().and_then(|m| m.sync_group.as_deref())
                                == Some("windmill-main")
                    }));
                    assert!(background.scene_layers.iter().any(|l| {
                        l.id.as_deref() == Some("windmill-shadow")
                            && l.motion.as_ref().and_then(|m| m.sync_group.as_deref())
                                == Some("windmill-main")
                    }));
                    for scene_layer in &background.scene_layers {
                        let asset = skins::read_skin_asset(&store, &id, &scene_layer.asset)
                            .await
                            .unwrap_or_else(|err| {
                                panic!(
                                    "read sceneLayer asset {}: {}",
                                    scene_layer.asset, err.message
                                )
                            });
                        assert_eq!(asset.mime_type, "image/svg+xml");
                    }
                    let poster = summary.preview_asset.as_deref().expect("windmill poster");
                    let image = skins::read_skin_asset(&store, &id, poster).await.unwrap();
                    assert_eq!(image.mime_type, "image/webp");
                    assert!(background.app.as_ref().unwrap().asset.ends_with(".webm"));
                }
                if id == "steampunk-brass" {
                    assert_eq!(summary.version, "2.1.0");
                    assert_eq!(background.scene_layers.len(), 2);
                    assert!(background.scene_layers.iter().all(|l| {
                        l.motion.as_ref().and_then(|m| m.sync_group.as_deref())
                            == Some("brass-clockwork")
                    }));
                }
                for layer in [
                    background.app.as_ref(),
                    background.sidebar.as_ref(),
                    background.conversation.as_ref(),
                ]
                .into_iter()
                .flatten()
                {
                    let asset = skins::read_skin_asset(&store, &id, &layer.asset)
                        .await
                        .unwrap_or_else(|err| panic!("read background {id}: {}", err.message));
                    let expected_mime = if layer.asset.ends_with(".webm") {
                        "video/webm"
                    } else if layer.asset.ends_with(".webp") {
                        hd_webp_count += 1;
                        "image/webp"
                    } else {
                        "image/png"
                    };
                    assert_eq!(asset.mime_type, expected_mime);
                    assert!(asset.size > 100);
                }
            }
            if let Some(icon_path) = detail.manifest.icons.values().next() {
                let asset = skins::read_skin_asset(&store, &id, icon_path)
                    .await
                    .unwrap_or_else(|err| panic!("read icon {id}: {}", err.message));
                assert_eq!(asset.mime_type, "image/svg+xml");
                let svg = String::from_utf8(
                    base64::engine::general_purpose::STANDARD
                        .decode(&asset.data_base64)
                        .unwrap(),
                )
                .expect("icon SVG utf8");
                assert!(svg.contains("<svg"));
            }
            if id == "ink-wash" {
                assert!(summary.has_custom_css);
                assert!(summary.has_effects_css);
                assert_ne!(
                    detail.manifest.custom_css_path,
                    detail.manifest.effects_css_path
                );
                assert!(
                    detail
                        .custom_css
                        .as_deref()
                        .is_some_and(|css| css.contains("::selection"))
                );
            }
            if matches!(
                id.as_str(),
                "winter-snow"
                    | "midnight-sakura"
                    | "old-town-water"
                    | "harbor-dusk"
                    | "cosmic-nebula"
            ) {
                let expected_version = match id.as_str() {
                    "winter-snow" | "midnight-sakura" | "old-town-water" | "harbor-dusk" => "2.5.0",
                    _ => "2.4.0",
                };
                assert_eq!(
                    summary.version, expected_version,
                    "{id} should be upgraded to v{expected_version}"
                );
                let bg = detail
                    .manifest
                    .background
                    .as_ref()
                    .expect("living scene skin must have background");
                assert!(
                    !bg.scene_effects.is_empty(),
                    "{id} must define sceneEffects"
                );
                assert!(
                    bg.scene_aspect_ratio.is_some(),
                    "{id} must define sceneAspectRatio"
                );
            }
            if let Some((expected_ver, expected_style, expected_effect)) = match id.as_str() {
                "windmill-coast" => Some((
                    "3.0.0",
                    braid_protocol::SkinComposerStyle::Glass,
                    braid_protocol::SkinComposerEffect::Shimmer,
                )),
                "winter-snow" => Some((
                    "2.5.0",
                    braid_protocol::SkinComposerStyle::Glass,
                    braid_protocol::SkinComposerEffect::Glow,
                )),
                "midnight-sakura" => Some((
                    "2.5.0",
                    braid_protocol::SkinComposerStyle::Floating,
                    braid_protocol::SkinComposerEffect::BorderFlow,
                )),
                "ocean-abyss" => Some((
                    "2.3.0",
                    braid_protocol::SkinComposerStyle::Pill,
                    braid_protocol::SkinComposerEffect::Aurora,
                )),
                "blueprint-draft" => Some((
                    "2.3.0",
                    braid_protocol::SkinComposerStyle::Bordered,
                    braid_protocol::SkinComposerEffect::Pulse,
                )),
                _ => None,
            } {
                assert_eq!(
                    summary.version, expected_ver,
                    "{id} should be upgraded to v{expected_ver}"
                );
                let bg = detail
                    .manifest
                    .background
                    .as_ref()
                    .expect("adapted composer skin must have background");
                assert!(
                    bg.composer_opacity.is_some() && bg.composer_blur_px.is_some(),
                    "{id} must define composerOpacity and composerBlurPx"
                );
                let eff = detail
                    .manifest
                    .effects
                    .as_ref()
                    .expect("adapted composer skin must have effects");
                assert_eq!(eff.composer_style, Some(expected_style));
                assert_eq!(eff.composer_effect, Some(expected_effect));
            }
        }
        assert!(
            hd_webp_count >= 30,
            "marketplace should ship at least 30 HD WebP wallpaper skins (found {hd_webp_count})"
        );
        let mock_catalog_len = fs::metadata(marketplace_dir.join("mock-catalog.json"))
            .expect("stat marketplace/mock-catalog.json")
            .len();
        assert!(
            mock_catalog_len <= 2 * 1024 * 1024,
            "mock-catalog.json should stay <= 2 MiB (found {mock_catalog_len} bytes)"
        );
        server.abort();
    }

    #[tokio::test]
    async fn min_app_version_blocks_incompatible_skins_before_zip_download_and_allows_compatible() {
        assert!(is_app_version_compatible("0.7.5", None));
        assert!(is_app_version_compatible("0.7.5", Some("")));
        assert!(is_app_version_compatible("0.7.5", Some("0.6.0")));
        assert!(is_app_version_compatible("0.7.5", Some("0.7.5")));
        assert!(!is_app_version_compatible("0.7.5", Some("0.7.6")));
        assert!(!is_app_version_compatible("0.7.5", Some("99.0.0")));
        assert!(!is_app_version_compatible("0.7.5", Some("v0.8.0")));

        let (_dir, store) = test_store().await;
        let future_zip = build_valid_skin_zip("future-only-skin", "Future Only", "1.0.0");
        let future_sha = sha256_of(&future_zip);
        let compat_zip = build_valid_skin_zip("compat-now-skin", "Compat Now", "1.0.0");
        let compat_sha = sha256_of(&compat_zip);

        let future_hits = Arc::new(AtomicUsize::new(0));
        let compat_hits = Arc::new(AtomicUsize::new(0));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

        let reg = serde_json::json!({
            "schemaVersion": 1,
            "skins": [
                {
                    "id": "future-only-skin",
                    "name": "Future Only",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/future.braid-skin"),
                    "sha256": future_sha,
                    "sizeBytes": future_zip.len(),
                    "minAppVersion": "99.0.0"
                },
                {
                    "id": "compat-now-skin",
                    "name": "Compat Now",
                    "version": "1.0.0",
                    "downloadUrl": format!("{base_url}/compat.braid-skin"),
                    "sha256": compat_sha,
                    "sizeBytes": compat_zip.len(),
                    "minAppVersion": env!("CARGO_PKG_VERSION")
                }
            ]
        });

        let mut routes: HashMap<String, MockRoute> = HashMap::new();
        routes.insert(
            "/registry.json".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/json",
                body: serde_json::to_vec(&reg).unwrap(),
            },
        );
        routes.insert(
            "/future.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: future_zip,
            },
        );
        routes.insert(
            "/compat.braid-skin".into(),
            MockRoute {
                status: "200 OK",
                content_type: "application/zip",
                body: compat_zip,
            },
        );
        let routes = Arc::new(routes);
        let future_hits_srv = Arc::clone(&future_hits);
        let compat_hits_srv = Arc::clone(&compat_hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                let future_hits_srv = Arc::clone(&future_hits_srv);
                let compat_hits_srv = Arc::clone(&compat_hits_srv);
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut req_buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if path == "/future.braid-skin" {
                        future_hits_srv.fetch_add(1, Ordering::SeqCst);
                    } else if path == "/compat.braid-skin" {
                        compat_hits_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    let (status, ct, body) = match routes.get(path) {
                        Some(r) => (r.status, r.content_type, r.body.as_slice()),
                        None => ("404 Not Found", "text/plain", b"Not Found".as_slice()),
                    };
                    let hdr = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        save_registry_sources_with_policy(
            &store,
            vec![
                SkinRegistrySource {
                    id: OFFICIAL_REGISTRY_ID.into(),
                    name: OFFICIAL_REGISTRY_NAME.into(),
                    url: OFFICIAL_REGISTRY_URL.into(),
                    enabled: false,
                    builtin: true,
                },
                SkinRegistrySource {
                    id: "compat-test".into(),
                    name: "Compat Test".into(),
                    url: format!("{base_url}/registry.json"),
                    enabled: true,
                    builtin: false,
                },
            ],
            true,
        )
        .await
        .unwrap();

        let client = build_http_client(INDEX_FETCH_TIMEOUT, true).expect("client");

        // 1. minAppVersion "99.0.0" MUST be rejected BEFORE downloading the ZIP archive.
        let err = install_from_registry_internal(
            &store,
            "compat-test",
            "future-only-skin",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect_err("skin requiring v99.0.0 must be blocked");
        assert_eq!(err.code, BraidError::CONFLICT);
        assert!(
            err.message.contains("99.0.0") && err.message.contains("requires Braid"),
            "unexpected error message: {}",
            err.message
        );
        assert_eq!(
            future_hits.load(Ordering::SeqCst),
            0,
            "incompatible skin ZIP must not be downloaded"
        );
        assert!(skins::get_skin(&store, "future-only-skin").await.is_err());

        // 2. minAppVersion equal to current app version installs cleanly.
        let installed = install_from_registry_internal(
            &store,
            "compat-test",
            "compat-now-skin",
            &client,
            &client,
            true,
            MAX_REGISTRY_INDEX_BYTES,
            MAX_REMOTE_ARCHIVE_BYTES,
        )
        .await
        .expect("compatible skin should install cleanly");
        assert_eq!(installed.id, "compat-now-skin");
        assert_eq!(compat_hits.load(Ordering::SeqCst), 1);

        server.abort();
    }

    #[test]
    fn ensure_official_source_deduplicates_custom_matching_official_url() {
        let legacy = vec![
            SkinRegistrySource {
                id: OFFICIAL_REGISTRY_ID.to_owned(),
                name: OFFICIAL_REGISTRY_NAME.to_owned(),
                url: "https://raw.githubusercontent.com/braid-dev/braid-skins/main/registry.json"
                    .to_owned(),
                enabled: true,
                builtin: true,
            },
            SkinRegistrySource {
                id: "custom-1".to_owned(),
                name: "皮肤源1".to_owned(),
                url: OFFICIAL_REGISTRY_URL.to_owned(),
                enabled: true,
                builtin: false,
            },
            SkinRegistrySource {
                id: "team".to_owned(),
                name: "Team".to_owned(),
                url: "https://example.com/team/registry.json".to_owned(),
                enabled: true,
                builtin: false,
            },
        ];
        let normalized = ensure_official_source_present(legacy);
        assert_eq!(normalized.len(), 2);
        assert_eq!(normalized[0].id, OFFICIAL_REGISTRY_ID);
        assert_eq!(normalized[0].url, OFFICIAL_REGISTRY_URL);
        assert_eq!(normalized[1].id, "team");
    }
}
