import type { RemoteSkinEntry, SkinRegistryCatalog } from "@braid/protocol-ts";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Download,
  Globe,
  RefreshCw,
  Search,
  ShieldCheck,
  Tag,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  Input,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { skinTagKey } from "../../stores/skin-tags";
import { useSkinsStore } from "../../stores/skins";
import { useUpdaterStore } from "../updater/store";
import {
  paginateSkins,
  SKIN_PAGE_SIZE,
  SkinPagination,
} from "./SkinPagination";
import { SkinRegistryDialog } from "./SkinRegistryDialog";
import {
  CAPABILITY_TAG_KEYS,
  collectDiscoverTagFacets,
  formatSkinTagLabel,
  matchesDiscoverSelectedTags,
  searchableTagTokens,
} from "./skin-tags";

const SWATCH_SLOT_NAMES = ["bg", "panel", "text", "accent", "status"] as const;
const INITIAL_VISIBLE_TAG_CHIPS = 10;

type DiscoverTagFilter =
  | "all"
  | "dark"
  | "light"
  | "animated"
  | "background"
  | "icons"
  | "fonts";

const DISCOVER_TAGS: readonly DiscoverTagFilter[] = [
  "all",
  "dark",
  "light",
  "animated",
  "background",
  "icons",
  "fonts",
] as const;

function mapCardTagToCapabilityFilter(
  tagKey: string,
): DiscoverTagFilter | null {
  if (tagKey === "dark" || tagKey === "light") return tagKey;
  if (tagKey === "animated" || tagKey === "motion" || tagKey === "dynamic") {
    return "animated";
  }
  if (tagKey === "background" || tagKey === "wallpaper" || tagKey === "glass") {
    return "background";
  }
  if (tagKey === "icons" || tagKey === "icon") return "icons";
  if (tagKey === "fonts" || tagKey === "font") return "fonts";
  return null;
}

function matchesTagFilter(
  entry: RemoteSkinEntry,
  tagFilter: DiscoverTagFilter,
): boolean {
  if (tagFilter === "all") return true;
  const tags = entry.tags.map((item) => item.toLowerCase());
  if (tagFilter === "animated") {
    return tags.some(
      (tag) =>
        tag === "animated" ||
        tag === "motion" ||
        tag === "dynamic" ||
        tag === "aurora" ||
        tag === "particles" ||
        tag === "petals" ||
        tag === "grid" ||
        tag === "ripples" ||
        tag === "snow" ||
        tag === "video" ||
        tag === "living-scene",
    );
  }
  if (tagFilter === "background") {
    return tags.some(
      (tag) => tag === "background" || tag === "wallpaper" || tag === "glass",
    );
  }
  if (tagFilter === "icons") {
    return tags.some((tag) => tag === "icons" || tag === "icon");
  }
  if (tagFilter === "fonts") {
    return tags.some((tag) => tag === "fonts" || tag === "font");
  }
  return tags.includes(tagFilter);
}

function formatBytesCompact(
  sizeBytes: number | null | undefined,
): string | null {
  if (
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0
  ) {
    return null;
  }
  if (sizeBytes >= 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (sizeBytes >= 1024) {
    return `${Math.round(sizeBytes / 1024)} KiB`;
  }
  return `${sizeBytes} B`;
}

function parseAppVersionParts(raw: string): {
  core: number[];
  pre: string[] | null;
} | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("+", 1)[0]?.trim();
  if (!cleaned) return null;
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  const segments = coreStr.split(".");
  if (segments.length === 0) return null;
  const core: number[] = [];
  for (const seg of segments) {
    if (!/^\d+$/.test(seg)) return null;
    core.push(Number.parseInt(seg, 10));
  }
  const pre = preStr ? preStr.split(".") : null;
  return { core, pre };
}

/**
 * Returns `true` when `currentVersion` is strictly lower than `minAppVersion`.
 * Missing, blank, or unparseable `minAppVersion` values are treated as compatible.
 */
export function isAppVersionBelowMin(
  currentVersion: string,
  minAppVersion: string | null | undefined,
): boolean {
  if (!minAppVersion?.trim()) return false;
  const current = parseAppVersionParts(currentVersion);
  const required = parseAppVersionParts(minAppVersion);
  if (!current || !required) return false;

  const len = Math.max(current.core.length, required.core.length);
  for (let i = 0; i < len; i += 1) {
    const a = current.core[i] ?? 0;
    const b = required.core[i] ?? 0;
    if (a < b) return true;
    if (a > b) return false;
  }

  if (current.pre && !required.pre) return true;
  if (!current.pre && required.pre) return false;
  if (current.pre && required.pre) {
    const preLen = Math.max(current.pre.length, required.pre.length);
    for (let i = 0; i < preLen; i += 1) {
      const a = current.pre[i];
      const b = required.pre[i];
      if (a === undefined) return true;
      if (b === undefined) return false;
      if (a === b) continue;
      const aNum = /^\d+$/.test(a);
      const bNum = /^\d+$/.test(b);
      if (aNum && bNum) {
        return Number.parseInt(a, 10) < Number.parseInt(b, 10);
      }
      if (aNum !== bNum) return aNum;
      return a < b;
    }
  }
  return false;
}

function formatRequiredVersion(version: string | null | undefined): string {
  return (version ?? "").trim().replace(/^v/i, "");
}

function isSafeHttpsPreviewUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  if (typeof URL === "function") {
    try {
      return new URL(url).protocol === "https:";
    } catch {
      return false;
    }
  }
  return /^https:\/\/[^\s/]+/i.test(url);
}

/**
 * On-demand online community skin store panel.
 *
 * Zero background polling: this panel is mounted strictly when the user switches into
 * the "Discover Skins" tab and fetches only on mount or explicit Refresh / Source save.
 */
export function SkinDiscoverPanel() {
  const t = useT();
  const loadInstalledSkins = useSkinsStore((state) => state.load);
  const selectSkin = useSkinsStore((state) => state.selectSkin);
  const currentAppVersion = useUpdaterStore((state) => state.currentVersion);

  const [catalog, setCatalog] = useState<SkinRegistryCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<DiscoverTagFilter>("all");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [showAllTags, setShowAllTags] = useState(false);
  const [page, setPage] = useState(1);
  const [installingKey, setInstallingKey] = useState<string | null>(null);
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false);
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  const fetchCatalog = useCallback(
    async (explicit = false) => {
      setLoading(true);
      try {
        const next = await api.skinRegistryFetch();
        setCatalog(next);
        setPage(1);
        if (explicit && next.errors.length === 0) {
          toast(
            t("skins.store.toast.refreshed", { count: next.entries.length }),
          );
        }
      } catch (error) {
        reportError(error);
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  // On-demand initial fetch triggered strictly when user enters Discover tab.
  useEffect(() => {
    void fetchCatalog(false);
  }, [fetchCatalog]);

  const capabilityFilteredEntries = useMemo(() => {
    const entries = catalog?.entries ?? [];
    return entries.filter((entry) => matchesTagFilter(entry, tagFilter));
  }, [catalog, tagFilter]);

  const tagFacets = useMemo(
    () => collectDiscoverTagFacets(capabilityFilteredEntries, t),
    [capabilityFilteredEntries, t],
  );

  const visibleTagFacets = useMemo(() => {
    if (showAllTags || tagFacets.length <= INITIAL_VISIBLE_TAG_CHIPS) {
      return tagFacets;
    }
    const selectedSet = new Set(selectedTags);
    const base = tagFacets.slice(0, INITIAL_VISIBLE_TAG_CHIPS);
    const extras = tagFacets
      .slice(INITIAL_VISIBLE_TAG_CHIPS)
      .filter((facet) => selectedSet.has(facet.key));
    return [...base, ...extras];
  }, [tagFacets, showAllTags, selectedTags]);

  const hiddenTagCount = Math.max(
    0,
    tagFacets.length - visibleTagFacets.length,
  );

  const toggleSelectedTag = useCallback((rawTag: string) => {
    const key = skinTagKey(rawTag);
    if (!key) return;
    setSelectedTags((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
    setPage(1);
  }, []);

  const handleCardTagClick = useCallback(
    (rawTag: string) => {
      const key = skinTagKey(rawTag);
      if (!key) return;
      const capability = mapCardTagToCapabilityFilter(key);
      if (capability && CAPABILITY_TAG_KEYS.has(key)) {
        setTagFilter((prev) => (prev === capability ? "all" : capability));
        setPage(1);
        return;
      }
      toggleSelectedTag(key);
    },
    [toggleSelectedTag],
  );

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return capabilityFilteredEntries.filter((entry) => {
      if (!matchesDiscoverSelectedTags(entry, selectedTags)) return false;
      if (!q) return true;
      const hay = [
        entry.name,
        entry.id,
        entry.author ?? "",
        entry.description ?? "",
        ...searchableTagTokens(entry.tags, t),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [capabilityFilteredEntries, query, selectedTags, t]);

  const pageView = useMemo(
    () => paginateSkins(filteredEntries, page, SKIN_PAGE_SIZE),
    [filteredEntries, page],
  );

  const handleInstallOrUpdate = async (entry: RemoteSkinEntry) => {
    if (isAppVersionBelowMin(currentAppVersion, entry.minAppVersion)) {
      return;
    }
    const key = `${entry.registryId}:${entry.id}`;
    setInstallingKey(key);
    try {
      const summary = await api.skinRegistryInstall(entry.registryId, entry.id);
      await loadInstalledSkins();
      setCatalog((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((item) =>
                item.id === entry.id
                  ? {
                      ...item,
                      installedVersion: summary.version,
                      updateAvailable: false,
                    }
                  : item,
              ),
            }
          : prev,
      );
      if (entry.updateAvailable) {
        toast(
          t("skins.store.toast.updated", {
            name: summary.name,
            version: summary.version,
          }),
        );
      } else {
        toast(t("skins.store.toast.installed", { name: summary.name }));
      }
    } catch (error) {
      reportError(error);
    } finally {
      setInstallingKey(null);
    }
  };

  const handleApplyInstalled = async (entry: RemoteSkinEntry) => {
    try {
      await selectSkin(entry.id);
      toast(t("skins.toast.applied", { name: entry.name }));
    } catch (error) {
      reportError(error);
    }
  };

  const previewEntry = useMemo(() => {
    if (!previewKey || !catalog) return null;
    return (
      catalog.entries.find(
        (entry) => `${entry.registryId}:${entry.id}` === previewKey,
      ) ?? null
    );
  }, [catalog, previewKey]);

  const previewMotionLabels = useMemo(() => {
    if (!previewEntry) return [];
    const labels: string[] = [];
    for (const tag of previewEntry.tags) {
      const normalized = tag.toLowerCase();
      if (
        normalized === "aurora" ||
        normalized === "particles" ||
        normalized === "petals" ||
        normalized === "grid" ||
        normalized === "ripples" ||
        normalized === "snow"
      ) {
        labels.push(
          t(`skins.studio.effects.motion.${normalized}` as MessageKey),
        );
      } else if (
        normalized === "animated" ||
        normalized === "motion" ||
        normalized === "dynamic"
      ) {
        labels.push(t("skins.store.preview.dynamicBadge"));
      }
    }
    return [...new Set(labels)];
  }, [previewEntry, t]);

  const hasEnabledSources =
    !catalog || catalog.sources.some((source) => source.enabled);

  return (
    <div className="skins-discover" data-testid="skin-discover-panel">
      <div className="skins-discover-toolbar">
        <div className="skins-discover-search">
          <Search
            size={14}
            className="skins-discover-search-icon"
            aria-hidden="true"
          />
          <Input
            aria-label={t("skins.store.searchAria")}
            placeholder={t("skins.store.searchPlaceholder")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
          />
        </div>
        <div className="skins-discover-actions">
          {catalog && (
            <span
              className="skins-count-pill"
              data-testid="skins-discover-count"
            >
              {filteredEntries.length === catalog.entries.length
                ? t("skins.tags.countTotal", { total: catalog.entries.length })
                : t("skins.tags.countFiltered", {
                    matched: filteredEntries.length,
                    total: catalog.entries.length,
                  })}
            </span>
          )}
          <Button disabled={loading} onClick={() => void fetchCatalog(true)}>
            <RefreshCw
              size={13}
              className={loading ? "skin-spin" : undefined}
              aria-hidden="true"
            />
            {loading
              ? t("skins.store.action.refreshing")
              : t("skins.store.action.refresh")}
          </Button>
          <Button onClick={() => setSourcesDialogOpen(true)}>
            <Globe size={13} aria-hidden="true" />
            {t("skins.store.action.manageSources")}
          </Button>
        </div>
      </div>

      <fieldset
        className="skins-discover-filters skin-fieldset-reset"
        aria-label={t("skins.store.filterGroupAria")}
      >
        {DISCOVER_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            className="skin-filter-chip"
            aria-pressed={tagFilter === tag}
            data-active={tagFilter === tag || undefined}
            onClick={() => {
              setTagFilter(tag);
              if (tag === "all") setSelectedTags([]);
              setPage(1);
            }}
          >
            {t(`skins.store.filter.${tag}` as MessageKey)}
          </button>
        ))}
      </fieldset>

      {tagFacets.length > 0 && (
        <fieldset
          className="skins-tag-filter-bar skin-fieldset-reset"
          aria-label={t("skins.tags.discoverGroupAria")}
          data-testid="skins-discover-tag-filters"
        >
          <span className="skins-tag-bar-label">
            <Tag size={12} aria-hidden="true" />
            {t("skins.tags.label")}
          </span>
          {visibleTagFacets.map((facet) => {
            const active = selectedTags.includes(facet.key);
            return (
              <button
                key={facet.key}
                type="button"
                className="skin-filter-chip skin-filter-chip--tag"
                aria-pressed={active}
                data-active={active || undefined}
                data-tag-key={facet.key}
                onClick={() => toggleSelectedTag(facet.key)}
              >
                <span>{facet.label}</span>
                <span className="skin-filter-count">{facet.count}</span>
              </button>
            );
          })}
          {hiddenTagCount > 0 && (
            <button
              type="button"
              className="skin-filter-chip skin-filter-chip--ghost"
              onClick={() => setShowAllTags(true)}
            >
              {t("skins.tags.showMore", { count: hiddenTagCount })}
            </button>
          )}
          {showAllTags && tagFacets.length > INITIAL_VISIBLE_TAG_CHIPS && (
            <button
              type="button"
              className="skin-filter-chip skin-filter-chip--ghost"
              onClick={() => setShowAllTags(false)}
            >
              {t("skins.tags.showLess")}
            </button>
          )}
          {selectedTags.length > 0 && (
            <button
              type="button"
              className="skin-filter-chip skin-filter-chip--clear"
              onClick={() => {
                setSelectedTags([]);
                setPage(1);
              }}
            >
              <X size={11} aria-hidden="true" />
              {t("skins.tags.clear")}
            </button>
          )}
        </fieldset>
      )}

      {catalog && catalog.errors.length > 0 && (
        <div
          className="skins-safe-banner"
          role="status"
          data-testid="skin-store-source-errors"
        >
          <div className="skins-store-errors">
            <div className="skin-studio-contrast-head">
              <AlertTriangle size={14} aria-hidden="true" />
              <strong>{t("skins.store.sourceErrorsTitle")}</strong>
            </div>
            <ul className="skin-studio-contrast-list">
              {catalog.errors.map((err) => (
                <li key={`${err.sourceId}:${err.url}`}>
                  {err.sourceName}: {err.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {loading && !catalog ? (
        <div className="skins-discover-empty" role="status">
          {t("skins.store.loading")}
        </div>
      ) : !hasEnabledSources ? (
        <div className="skins-discover-empty">
          {t("skins.store.emptyNoSources")}
        </div>
      ) : pageView.total === 0 ? (
        <div className="skins-discover-empty">{t("skins.store.empty")}</div>
      ) : (
        <>
          <ul className="skins-grid" aria-label={t("skins.store.tab.discover")}>
            {pageView.items.map((entry) => {
              const entryKey = `${entry.registryId}:${entry.id}`;
              const busy = installingKey === entryKey;
              const sizeLabel = formatBytesCompact(entry.sizeBytes);
              const shortSha = `${entry.sha256.slice(0, 8)}…`;
              const requiresNewerApp = isAppVersionBelowMin(
                currentAppVersion,
                entry.minAppVersion,
              );
              const requiredVersion = formatRequiredVersion(
                entry.minAppVersion,
              );
              const incompatibleTitle =
                requiresNewerApp && requiredVersion
                  ? t("skins.store.requiresAppVersionHint", {
                      version: requiredVersion,
                      current: formatRequiredVersion(currentAppVersion),
                    })
                  : undefined;

              return (
                <li
                  key={entryKey}
                  className="skin-card skin-card--remote"
                  data-remote-skin-id={entry.id}
                >
                  <button
                    type="button"
                    className="skin-remote-open"
                    aria-label={t("skins.store.preview.openAria", {
                      name: entry.name,
                    })}
                    onClick={() => setPreviewKey(entryKey)}
                  >
                    {isSafeHttpsPreviewUrl(entry.previewImageUrl) ? (
                      <img
                        src={entry.previewImageUrl}
                        alt={entry.name}
                        className="skin-remote-preview-img"
                        loading="lazy"
                      />
                    ) : (
                      <div className="skin-swatches" aria-hidden="true">
                        {entry.previewSwatches.slice(0, 5).map((color, pos) => (
                          <span
                            key={`${entry.id}-${SWATCH_SLOT_NAMES[pos]}-${color}`}
                            className="skin-swatch"
                            style={{ backgroundColor: color }}
                          />
                        ))}
                      </div>
                    )}

                    <div className="skin-card-head">
                      <span className="skin-card-name">{entry.name}</span>
                      <span className="skin-card-version">
                        v{entry.version}
                      </span>
                    </div>

                    {entry.description && (
                      <p className="skin-card-desc">{entry.description}</p>
                    )}

                    <div className="skin-card-badges">
                      <span
                        className="skin-badge skin-badge--ok"
                        title={entry.sha256}
                        data-testid={`remote-sha-${entry.id}`}
                      >
                        <ShieldCheck size={11} aria-hidden="true" />
                        {t("skins.store.shaVerified", { hash: shortSha })}
                      </span>
                      {sizeLabel && (
                        <span className="skin-badge">{sizeLabel}</span>
                      )}
                      {entry.installedVersion && (
                        <span className="skin-badge">
                          {t("skins.store.installedVersion", {
                            version: entry.installedVersion,
                          })}
                        </span>
                      )}
                      {requiresNewerApp && requiredVersion && (
                        <span
                          className="skin-badge skin-badge--warn"
                          title={incompatibleTitle}
                          data-testid={`remote-min-version-${entry.id}`}
                        >
                          <AlertTriangle size={11} aria-hidden="true" />
                          {t("skins.store.requiresAppVersion", {
                            version: requiredVersion,
                          })}
                        </span>
                      )}
                    </div>
                  </button>

                  {entry.tags.length > 0 && (
                    <div className="skin-card-tags-row">
                      {entry.tags.map((tag) => {
                        const key = skinTagKey(tag);
                        const label = formatSkinTagLabel(tag, t);
                        const capability = mapCardTagToCapabilityFilter(key);
                        const active = capability
                          ? tagFilter === capability
                          : selectedTags.includes(key);
                        return (
                          <button
                            key={tag}
                            type="button"
                            className="skin-card-tag-btn"
                            aria-label={t("skins.tags.filterByAria", {
                              tag: label,
                            })}
                            aria-pressed={active}
                            data-active={active || undefined}
                            onClick={() => handleCardTagClick(tag)}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="skin-card-footer">
                    <span className="skin-card-author">
                      {entry.author ?? entry.registryId}
                    </span>
                    <div className="skin-card-actions">
                      {entry.updateAvailable ? (
                        <Button
                          variant="primary"
                          disabled={busy || requiresNewerApp}
                          title={incompatibleTitle}
                          onClick={() => void handleInstallOrUpdate(entry)}
                        >
                          <ArrowUpCircle size={13} aria-hidden="true" />
                          {busy
                            ? t("skins.store.action.installing")
                            : t("skins.store.action.update", {
                                version: entry.version,
                              })}
                        </Button>
                      ) : entry.installedVersion ? (
                        <>
                          <span className="skin-badge skin-badge--active">
                            <Check size={11} aria-hidden="true" />
                            {t("skins.store.action.installed")}
                          </span>
                          <Button
                            variant="ghost"
                            onClick={() => void handleApplyInstalled(entry)}
                          >
                            {t("skins.store.action.apply")}
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="primary"
                          disabled={busy || requiresNewerApp}
                          title={incompatibleTitle}
                          onClick={() => void handleInstallOrUpdate(entry)}
                        >
                          <Download size={13} aria-hidden="true" />
                          {busy
                            ? t("skins.store.action.installing")
                            : t("skins.store.action.install")}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          <SkinPagination
            page={pageView.page}
            pages={pageView.pages}
            from={pageView.from}
            to={pageView.to}
            total={pageView.total}
            ariaLabel={t("skins.pagination.discoverAria")}
            testId="skins-discover-pagination"
            onPageChange={setPage}
          />
        </>
      )}

      <Dialog.Root
        open={Boolean(previewEntry)}
        onOpenChange={(open) => {
          if (!open) setPreviewKey(null);
        }}
      >
        {previewEntry && (
          <Dialog.Content size="lg" className="skin-store-preview-dialog">
            <div className="skin-store-preview-head">
              <div>
                <Dialog.Title className="ui-dialog-title">
                  {previewEntry.name}
                </Dialog.Title>
                <Dialog.Description className="ui-dialog-description">
                  {t("skins.store.preview.desc", {
                    version: previewEntry.version,
                    author: previewEntry.author ?? previewEntry.registryId,
                  })}
                </Dialog.Description>
              </div>
              <span className="skin-badge">
                {t("skins.store.installedVersion", {
                  version: previewEntry.version,
                })}
              </span>
            </div>

            {isSafeHttpsPreviewUrl(previewEntry.previewImageUrl) ? (
              <img
                src={previewEntry.previewImageUrl}
                alt={t("skins.store.preview.previewAlt", {
                  name: previewEntry.name,
                })}
                className="skin-store-preview-large-img"
                loading="lazy"
              />
            ) : (
              <div
                className="skin-store-preview-large-swatches"
                role="img"
                aria-label={t("skins.store.preview.paletteAria", {
                  name: previewEntry.name,
                })}
              >
                {previewEntry.previewSwatches.slice(0, 5).map((color, pos) => (
                  <span
                    key={`${previewEntry.id}-${SWATCH_SLOT_NAMES[pos]}-${color}`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
            )}

            {previewEntry.description && (
              <p className="skin-store-preview-desc">
                {previewEntry.description}
              </p>
            )}

            <div className="skin-card-badges">
              <span
                className="skin-badge skin-badge--ok"
                title={previewEntry.sha256}
              >
                <ShieldCheck size={11} aria-hidden="true" />
                {t("skins.store.shaVerified", {
                  hash: `${previewEntry.sha256.slice(0, 8)}…`,
                })}
              </span>
              {formatBytesCompact(previewEntry.sizeBytes) && (
                <span className="skin-badge">
                  {formatBytesCompact(previewEntry.sizeBytes)}
                </span>
              )}
              {isAppVersionBelowMin(
                currentAppVersion,
                previewEntry.minAppVersion,
              ) &&
                formatRequiredVersion(previewEntry.minAppVersion) && (
                  <span
                    className="skin-badge skin-badge--warn"
                    title={t("skins.store.requiresAppVersionHint", {
                      version: formatRequiredVersion(
                        previewEntry.minAppVersion,
                      ),
                      current: formatRequiredVersion(currentAppVersion),
                    })}
                    data-testid={`preview-min-version-${previewEntry.id}`}
                  >
                    <AlertTriangle size={11} aria-hidden="true" />
                    {t("skins.store.requiresAppVersion", {
                      version: formatRequiredVersion(
                        previewEntry.minAppVersion,
                      ),
                    })}
                  </span>
                )}
              {previewEntry.tags.map((tag) => (
                <span key={tag} className="skin-badge">
                  {formatSkinTagLabel(tag, t)}
                </span>
              ))}
            </div>

            <section className="skin-store-preview-features">
              <h3 className="skin-studio-group-title">
                {t("skins.store.preview.featuresTitle")}
              </h3>
              <div className="skin-card-badges">
                {previewMotionLabels.length > 0 ? (
                  previewMotionLabels.map((label) => (
                    <span key={label} className="skin-badge skin-badge--active">
                      {label}
                    </span>
                  ))
                ) : (
                  <span className="skin-badge">
                    {t("skins.store.preview.standardEffects")}
                  </span>
                )}
              </div>
              {matchesTagFilter(previewEntry, "animated") && (
                <p className="skin-store-preview-desc">
                  {t("skins.store.preview.motionHint")}
                </p>
              )}
            </section>

            <DialogFooter>
              <Button variant="ghost" onClick={() => setPreviewKey(null)}>
                {t("skins.store.preview.close")}
              </Button>
              {previewEntry.updateAvailable ? (
                <Button
                  variant="primary"
                  disabled={
                    installingKey === previewKey ||
                    isAppVersionBelowMin(
                      currentAppVersion,
                      previewEntry.minAppVersion,
                    )
                  }
                  title={
                    isAppVersionBelowMin(
                      currentAppVersion,
                      previewEntry.minAppVersion,
                    )
                      ? t("skins.store.requiresAppVersionHint", {
                          version: formatRequiredVersion(
                            previewEntry.minAppVersion,
                          ),
                          current: formatRequiredVersion(currentAppVersion),
                        })
                      : undefined
                  }
                  onClick={() => void handleInstallOrUpdate(previewEntry)}
                >
                  <ArrowUpCircle size={13} aria-hidden="true" />
                  {installingKey === previewKey
                    ? t("skins.store.action.installing")
                    : t("skins.store.action.update", {
                        version: previewEntry.version,
                      })}
                </Button>
              ) : previewEntry.installedVersion ? (
                <>
                  <span className="skin-badge skin-badge--active">
                    <Check size={11} aria-hidden="true" />
                    {t("skins.store.action.installed")}
                  </span>
                  <Button
                    variant="primary"
                    onClick={() => void handleApplyInstalled(previewEntry)}
                  >
                    {t("skins.store.action.apply")}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  disabled={
                    installingKey === previewKey ||
                    isAppVersionBelowMin(
                      currentAppVersion,
                      previewEntry.minAppVersion,
                    )
                  }
                  title={
                    isAppVersionBelowMin(
                      currentAppVersion,
                      previewEntry.minAppVersion,
                    )
                      ? t("skins.store.requiresAppVersionHint", {
                          version: formatRequiredVersion(
                            previewEntry.minAppVersion,
                          ),
                          current: formatRequiredVersion(currentAppVersion),
                        })
                      : undefined
                  }
                  onClick={() => void handleInstallOrUpdate(previewEntry)}
                >
                  <Download size={13} aria-hidden="true" />
                  {installingKey === previewKey
                    ? t("skins.store.action.installing")
                    : t("skins.store.action.install")}
                </Button>
              )}
            </DialogFooter>
          </Dialog.Content>
        )}
      </Dialog.Root>

      <SkinRegistryDialog
        open={sourcesDialogOpen}
        onOpenChange={setSourcesDialogOpen}
        onSaved={() => {
          void fetchCatalog();
        }}
      />
    </div>
  );
}
