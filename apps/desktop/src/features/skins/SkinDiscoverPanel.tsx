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
import { useSkinsStore } from "../../stores/skins";
import {
  paginateSkins,
  SKIN_PAGE_SIZE,
  SkinPagination,
} from "./SkinPagination";
import { SkinRegistryDialog } from "./SkinRegistryDialog";

const SWATCH_SLOT_NAMES = ["bg", "panel", "text", "accent", "status"] as const;

type DiscoverTagFilter =
  | "all"
  | "dark"
  | "light"
  | "background"
  | "icons"
  | "fonts";

const DISCOVER_TAGS: readonly DiscoverTagFilter[] = [
  "all",
  "dark",
  "light",
  "background",
  "icons",
  "fonts",
] as const;

function matchesTagFilter(
  entry: RemoteSkinEntry,
  tagFilter: DiscoverTagFilter,
): boolean {
  if (tagFilter === "all") return true;
  const tags = entry.tags.map((item) => item.toLowerCase());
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

  const [catalog, setCatalog] = useState<SkinRegistryCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<DiscoverTagFilter>("all");
  const [page, setPage] = useState(1);
  const [installingKey, setInstallingKey] = useState<string | null>(null);
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false);
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  const fetchCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.skinRegistryFetch();
      setCatalog(next);
      setPage(1);
    } catch (error) {
      reportError(error);
    } finally {
      setLoading(false);
    }
  }, []);

  // On-demand initial fetch triggered strictly when user enters Discover tab.
  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  const filteredEntries = useMemo(() => {
    const entries = catalog?.entries ?? [];
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (!matchesTagFilter(entry, tagFilter)) return false;
      if (!q) return true;
      const hay = [
        entry.name,
        entry.id,
        entry.author ?? "",
        entry.description ?? "",
        ...entry.tags,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [catalog, query, tagFilter]);

  const pageView = useMemo(
    () => paginateSkins(filteredEntries, page, SKIN_PAGE_SIZE),
    [filteredEntries, page],
  );

  const handleInstallOrUpdate = async (entry: RemoteSkinEntry) => {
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
        normalized === "ripples"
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
          <Button disabled={loading} onClick={() => void fetchCatalog()}>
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
              setPage(1);
            }}
          >
            {t(`skins.store.filter.${tag}` as MessageKey)}
          </button>
        ))}
      </fieldset>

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
                      {entry.tags.map((tag) => (
                        <span key={tag} className="skin-badge">
                          {tag}
                        </span>
                      ))}
                    </div>
                  </button>

                  <div className="skin-card-footer">
                    <span className="skin-card-author">
                      {entry.author ?? entry.registryId}
                    </span>
                    <div className="skin-card-actions">
                      {entry.updateAvailable ? (
                        <Button
                          variant="primary"
                          disabled={busy}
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
                          disabled={busy}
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
              {previewEntry.tags.map((tag) => (
                <span key={tag} className="skin-badge">
                  {tag}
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
            </section>

            <DialogFooter>
              <Button variant="ghost" onClick={() => setPreviewKey(null)}>
                {t("skins.store.preview.close")}
              </Button>
              {previewEntry.updateAvailable ? (
                <Button
                  variant="primary"
                  disabled={installingKey === previewKey}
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
                  disabled={installingKey === previewKey}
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
