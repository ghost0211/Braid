import type { SkinDetail, SkinSummary } from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Code2,
  Copy,
  Download,
  FileJson,
  FolderOpen,
  Image as ImageIcon,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Type as TypeIcon,
  Upload,
  X,
} from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  Switch,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
import {
  pruneDeletedSkinTags,
  skinTagKey,
  useSkinUserTags,
} from "../../stores/skin-tags";
import { useSkinsStore } from "../../stores/skins";
import { isBuiltinSkinId } from "./presets";
import {
  clearSkinPreviewCache,
  loadSkinPreviewUrl,
  retainSkinPreviewCache,
  skinPreviewCacheKey,
} from "./preview-cache";
import { SkinDiscoverPanel } from "./SkinDiscoverPanel";
import { SkinDisplayTuningCard } from "./SkinDisplayTuningCard";
import {
  paginateSkins,
  SKIN_PAGE_SIZE,
  SkinPagination,
} from "./SkinPagination";
import { SkinStudioDialog, type SkinStudioMode } from "./SkinStudioDialog";
import { SkinTagEditorDialog } from "./SkinTagEditorDialog";
import {
  collectInstalledTagFacets,
  formatSkinTagLabel,
  getInstalledCardDisplayTags,
  matchesInstalledSelectedTags,
  searchableTagTokens,
} from "./skin-tags";
import "./skins.css";

const SWATCH_SLOT_NAMES = ["bg", "panel", "text", "accent", "status"] as const;
const INITIAL_VISIBLE_INSTALLED_TAGS = 10;
type SkinsViewTab = "installed" | "discover";
type InstalledSkinFilter = "all" | "builtin" | "custom";
const INSTALLED_FILTERS: readonly InstalledSkinFilter[] = [
  "all",
  "builtin",
  "custom",
] as const;

function useInstalledPreviewUrls(
  allSkins: SkinSummary[],
  visibleSkins: SkinSummary[],
) {
  const [urls, setUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    const validKeys = new Set<string>();
    for (const skin of allSkins) {
      const key = skinPreviewCacheKey(skin);
      if (key) validKeys.add(key);
    }
    retainSkinPreviewCache(validKeys);
    setUrls((prev) => {
      const next: Record<string, string> = {};
      for (const key of validKeys) {
        if (prev[key]) next[key] = prev[key];
      }
      return next;
    });
  }, [allSkins]);

  useEffect(() => {
    let cancelled = false;
    const entries: Array<{ skin: SkinSummary; key: string }> = [];
    for (const skin of visibleSkins) {
      const key = skinPreviewCacheKey(skin);
      if (!key) continue;
      entries.push({ skin, key });
    }
    for (const { skin, key } of entries) {
      void loadSkinPreviewUrl(skin, key).then((url) => {
        if (cancelled || !url) return;
        setUrls((prev) => (prev[key] === url ? prev : { ...prev, [key]: url }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [visibleSkins]);

  useEffect(() => {
    return () => {
      clearSkinPreviewCache();
    };
  }, []);

  return urls;
}

function MiniPalettePreview({ skin }: { skin: SkinSummary }) {
  const swatches = skin.previewSwatches;
  const appBg = swatches[0] ?? "var(--bg-app)";
  const panelBg = swatches[1] ?? "var(--bg-panel)";
  const textPrimary = swatches[2] ?? "var(--text-primary)";
  const accent = swatches[3] ?? "var(--accent)";
  const status = swatches[4] ?? "var(--status-done)";
  return (
    <div
      className="skin-card-preview skin-card-preview--palette"
      data-testid={`skin-card-preview-${skin.id}`}
      data-preview-kind="swatches"
      aria-hidden="true"
    >
      <div className="skin-mini-window">
        <div className="skin-mini-rail" style={{ backgroundColor: appBg }} />
        <div className="skin-mini-sidebar" style={{ backgroundColor: appBg }}>
          <span
            className="skin-mini-sidebar-line"
            style={{ backgroundColor: panelBg }}
          />
          <span
            className="skin-mini-sidebar-line skin-mini-sidebar-line--short"
            style={{ backgroundColor: panelBg }}
          />
        </div>
        <div className="skin-mini-panel" style={{ backgroundColor: panelBg }}>
          <span
            className="skin-mini-text-line"
            style={{ backgroundColor: textPrimary }}
          />
          <span
            className="skin-mini-text-line skin-mini-text-line--short"
            style={{ backgroundColor: textPrimary }}
          />
          <span
            className="skin-mini-accent-bar"
            style={{ backgroundColor: accent }}
          />
          <span className="skin-mini-dot" style={{ backgroundColor: status }} />
        </div>
      </div>
    </div>
  );
}

function localizedSkinName(
  skin: SkinSummary,
  t: (key: MessageKey) => string,
): string {
  if (skin.builtin && isBuiltinSkinId(skin.id)) {
    return t(`skins.preset.${skin.id}.name` as MessageKey);
  }
  return skin.name;
}

function localizedSkinDescription(
  skin: SkinSummary,
  t: (key: MessageKey) => string,
): string | null {
  if (skin.builtin && isBuiltinSkinId(skin.id)) {
    return t(`skins.preset.${skin.id}.desc` as MessageKey);
  }
  return skin.description ?? null;
}

/** Skin library, visual theme studio, and on-demand community skin store inside Settings -> Appearance. */
export function SkinsSection() {
  const t = useT();
  const skins = useSkinsStore((state) => state.skins);
  const settings = useSkinsStore((state) => state.settings);
  const activeDetail = useSkinsStore((state) => state.activeDetail);
  const lockedPolarity = useSkinsStore((state) => state.lockedPolarity);
  const ready = useSkinsStore((state) => state.ready);
  const load = useSkinsStore((state) => state.load);
  const selectSkin = useSkinsStore((state) => state.selectSkin);
  const setAllowCustomCss = useSkinsStore((state) => state.setAllowCustomCss);
  const restoreDefault = useSkinsStore((state) => state.restoreDefault);
  const installFromPath = useSkinsStore((state) => state.installFromPath);
  const installFromJson = useSkinsStore((state) => state.installFromJson);
  const exportSkin = useSkinsStore((state) => state.exportSkin);
  const deleteSkin = useSkinsStore((state) => state.deleteSkin);
  const openThemesDir = useSkinsStore((state) => state.openThemesDir);

  const userTagsMap = useSkinUserTags();
  const [viewTab, setViewTab] = useState<SkinsViewTab>("installed");
  const [installedQuery, setInstalledQuery] = useState("");
  const [installedFilter, setInstalledFilter] =
    useState<InstalledSkinFilter>("all");
  const [selectedInstalledTags, setSelectedInstalledTags] = useState<string[]>(
    [],
  );
  const [showAllInstalledTags, setShowAllInstalledTags] = useState(false);
  const [tagEditorSkinId, setTagEditorSkinId] = useState<string | null>(null);
  const [installedPage, setInstalledPage] = useState(1);
  const [jsonDialogOpen, setJsonDialogOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [importingJson, setImportingJson] = useState(false);
  const [busySkinId, setBusySkinId] = useState<string | null>(null);
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioMode, setStudioMode] = useState<SkinStudioMode>("create");
  const [studioBaseDetail, setStudioBaseDetail] = useState<SkinDetail | null>(
    null,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const sourceFilteredInstalledSkins = useMemo(
    () =>
      skins.filter((skin) => {
        if (installedFilter === "builtin" && !skin.builtin) return false;
        if (installedFilter === "custom" && skin.builtin) return false;
        return true;
      }),
    [skins, installedFilter],
  );

  const installedTagFacets = useMemo(
    () =>
      collectInstalledTagFacets(sourceFilteredInstalledSkins, userTagsMap, t),
    [sourceFilteredInstalledSkins, userTagsMap, t],
  );

  const visibleInstalledTagFacets = useMemo(() => {
    if (
      showAllInstalledTags ||
      installedTagFacets.length <= INITIAL_VISIBLE_INSTALLED_TAGS
    ) {
      return installedTagFacets;
    }
    const selectedSet = new Set(selectedInstalledTags);
    const base = installedTagFacets.slice(0, INITIAL_VISIBLE_INSTALLED_TAGS);
    const extras = installedTagFacets
      .slice(INITIAL_VISIBLE_INSTALLED_TAGS)
      .filter((facet) => selectedSet.has(facet.key));
    return [...base, ...extras];
  }, [installedTagFacets, showAllInstalledTags, selectedInstalledTags]);

  const hiddenInstalledTagCount = Math.max(
    0,
    installedTagFacets.length - visibleInstalledTagFacets.length,
  );

  const toggleInstalledTag = useCallback((rawTag: string) => {
    const key = skinTagKey(rawTag);
    if (!key) return;
    setSelectedInstalledTags((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
    setInstalledPage(1);
  }, []);

  const filteredInstalledSkins = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    return sourceFilteredInstalledSkins.filter((skin) => {
      const userTags = userTagsMap[skin.id] ?? [];
      if (
        !matchesInstalledSelectedTags(skin, userTags, selectedInstalledTags)
      ) {
        return false;
      }
      if (!q) return true;
      const localizedName = localizedSkinName(skin, t);
      const localizedDesc = localizedSkinDescription(skin, t) ?? "";
      const hay = [
        localizedName,
        skin.name,
        skin.id,
        skin.author ?? "",
        localizedDesc,
        skin.description ?? "",
        ...searchableTagTokens(skin.tags, t),
        ...userTags,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [
    sourceFilteredInstalledSkins,
    userTagsMap,
    selectedInstalledTags,
    installedQuery,
    t,
  ]);

  const tagEditorSkin = useMemo(
    () =>
      tagEditorSkinId
        ? (skins.find((skin) => skin.id === tagEditorSkinId) ?? null)
        : null,
    [skins, tagEditorSkinId],
  );

  const installedPageView = useMemo(
    () => paginateSkins(filteredInstalledSkins, installedPage, SKIN_PAGE_SIZE),
    [filteredInstalledSkins, installedPage],
  );

  const previewUrls = useInstalledPreviewUrls(skins, installedPageView.items);

  useEffect(() => {
    if (!ready) {
      void load().catch(() => undefined);
    }
  }, [load, ready]);

  const handleOpenStudioCreate = () => {
    setStudioMode("create");
    setStudioBaseDetail(null);
    setStudioOpen(true);
  };

  const handleOpenStudioFromSkin = async (
    skin: SkinSummary,
    mode: "edit" | "duplicate",
  ) => {
    try {
      setBusySkinId(skin.id);
      const detail = await api.skinGet(skin.id);
      setStudioMode(mode);
      setStudioBaseDetail(detail);
      setStudioOpen(true);
    } catch (error) {
      reportError(error);
    } finally {
      setBusySkinId(null);
    }
  };

  const handleSelectSkin = async (skin: SkinSummary) => {
    try {
      setBusySkinId(skin.id);
      await selectSkin(skin.id);
      toast(t("skins.toast.applied", { name: localizedSkinName(skin, t) }));
    } catch (error) {
      reportError(error);
    } finally {
      setBusySkinId(null);
    }
  };

  const handleRestoreDefault = async () => {
    try {
      await restoreDefault();
      toast(t("skins.toast.restoredDefault"));
    } catch (error) {
      reportError(error);
    }
  };

  const handleImportFileClick = async () => {
    if (isMockApi) {
      fileInputRef.current?.click();
      return;
    }
    try {
      const selected = await invoke<string | null>("plugin:dialog|open", {
        options: {
          multiple: false,
          directory: false,
          title: t("skins.dialog.importTitle"),
          filters: [
            {
              name: "Braid Skin Package",
              extensions: ["braid-skin", "zip", "json"],
            },
          ],
        },
      });
      if (!selected?.trim()) return;
      const summary = await installFromPath(selected.trim());
      toast(t("skins.toast.installed", { name: summary.name }));
    } catch (error) {
      reportError(error);
    }
  };

  const handleBrowserFileSelected = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const summary = file.name.toLowerCase().endsWith(".json")
        ? await installFromJson(await file.text())
        : await installFromPath(file.name);
      toast(t("skins.toast.installed", { name: summary.name }));
    } catch (error) {
      reportError(error);
    }
  };

  const handleInstallJsonSubmit = async () => {
    const trimmed = jsonDraft.trim();
    if (!trimmed) {
      setJsonError(t("skins.importDialog.emptyError"));
      return;
    }
    setImportingJson(true);
    setJsonError(null);
    try {
      const summary = await installFromJson(trimmed);
      setJsonDialogOpen(false);
      setJsonDraft("");
      toast(t("skins.toast.installed", { name: summary.name }));
    } catch (error) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : String(error);
      setJsonError(message);
    } finally {
      setImportingJson(false);
    }
  };

  const handleExportSkin = async (skin: SkinSummary) => {
    try {
      const dest = isMockApi
        ? window.prompt(t("skins.prompt.exportPath"), `${skin.id}.braid-skin`)
        : await invoke<string | null>("plugin:dialog|open", {
            options: {
              directory: true,
              multiple: false,
              title: t("skins.dialog.exportDirTitle"),
            },
          });
      if (!dest?.trim()) return;
      const exportedPath = await exportSkin(skin.id, dest.trim());
      toast(t("skins.toast.exported", { path: exportedPath }));
    } catch (error) {
      reportError(error);
    }
  };

  const handleDeleteSkin = async (skin: SkinSummary) => {
    try {
      setBusySkinId(skin.id);
      await deleteSkin(skin.id);
      pruneDeletedSkinTags(skin.id);
      toast(t("skins.toast.deleted", { name: localizedSkinName(skin, t) }));
    } catch (error) {
      reportError(error);
    } finally {
      setBusySkinId(null);
    }
  };

  const handleOpenDir = async () => {
    try {
      await openThemesDir();
      if (isMockApi) {
        toast(t("skins.toast.mockOpenDir"));
      }
    } catch (error) {
      reportError(error);
    }
  };

  const handleViewTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: SkinsViewTab,
  ) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const next: SkinsViewTab =
      event.key === "Home"
        ? "installed"
        : event.key === "End"
          ? "discover"
          : current === "installed"
            ? "discover"
            : "installed";
    setViewTab(next);
    document.getElementById(`skins-view-tab-${next}`)?.focus();
  };

  return (
    <div data-setting="skins" className="settings-row settings-row--stacked">
      <div className="skins-section">
        <div className="skins-toolbar">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("skins.sectionTitle")}
            </span>
            <span className="settings-row-desc">{t("skins.sectionDesc")}</span>
          </div>
          <div className="skins-toolbar-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".braid-skin,.zip,.json"
              className="skin-hidden-file-input"
              aria-hidden="true"
              tabIndex={-1}
              onChange={(event) => void handleBrowserFileSelected(event)}
            />
            <Button variant="primary" onClick={handleOpenStudioCreate}>
              <Plus size={14} aria-hidden="true" />
              {t("skins.studio.action.newSkin")}
            </Button>
            <Button onClick={() => void handleImportFileClick()}>
              <Upload size={14} aria-hidden="true" />
              {t("skins.action.importFile")}
            </Button>
            <Button
              onClick={() => {
                setJsonError(null);
                setJsonDialogOpen(true);
              }}
            >
              <FileJson size={14} aria-hidden="true" />
              {t("skins.action.importJson")}
            </Button>
            <Button onClick={() => void handleOpenDir()}>
              <FolderOpen size={14} aria-hidden="true" />
              {t("skins.action.openDir")}
            </Button>
            {settings.activeSkinId !== "default" && (
              <Button
                variant="ghost"
                onClick={() => void handleRestoreDefault()}
              >
                <RotateCcw size={14} aria-hidden="true" />
                {t("skins.action.restoreDefault")}
              </Button>
            )}
          </div>
        </div>

        <div
          className="ui-tabs-list skins-view-tabs"
          role="tablist"
          aria-label={t("skins.sectionTitle")}
        >
          <button
            id="skins-view-tab-installed"
            type="button"
            role="tab"
            className="ui-tabs-trigger"
            aria-selected={viewTab === "installed"}
            aria-controls="skins-view-panel-installed"
            data-state={viewTab === "installed" ? "active" : "inactive"}
            tabIndex={viewTab === "installed" ? 0 : -1}
            onClick={() => setViewTab("installed")}
            onKeyDown={(event) => handleViewTabKeyDown(event, "installed")}
          >
            {t("skins.store.tab.installed")}
          </button>
          <button
            id="skins-view-tab-discover"
            type="button"
            role="tab"
            className="ui-tabs-trigger"
            aria-selected={viewTab === "discover"}
            aria-controls="skins-view-panel-discover"
            data-state={viewTab === "discover" ? "active" : "inactive"}
            tabIndex={viewTab === "discover" ? 0 : -1}
            onClick={() => setViewTab("discover")}
            onKeyDown={(event) => handleViewTabKeyDown(event, "discover")}
          >
            {t("skins.store.tab.discover")}
          </button>
        </div>

        {viewTab === "installed" ? (
          <div
            id="skins-view-panel-installed"
            role="tabpanel"
            aria-labelledby="skins-view-tab-installed"
            className="skins-tabpanel"
          >
            {settings.safeMode && (
              <div className="skins-safe-banner" role="status">
                <span>{t("skins.safeModeBanner")}</span>
              </div>
            )}

            {lockedPolarity && (
              <div
                className="settings-row-desc"
                data-testid="skin-polarity-hint"
              >
                {t("skins.lockedPolarityHint", {
                  polarity:
                    lockedPolarity === "dark"
                      ? t("skins.polarity.dark")
                      : t("skins.polarity.light"),
                })}
              </div>
            )}

            {!settings.safeMode &&
              activeDetail &&
              activeDetail.summary.id !== "default" &&
              activeDetail.manifest.background?.app && (
                <SkinDisplayTuningCard
                  detail={activeDetail}
                  displayName={localizedSkinName(activeDetail.summary, t)}
                />
              )}

            {skins.length > 0 && (
              <>
                <div className="skins-installed-toolbar">
                  <div className="skins-discover-search">
                    <Search
                      size={14}
                      className="skins-discover-search-icon"
                      aria-hidden="true"
                    />
                    <Input
                      aria-label={t("skins.installed.searchAria")}
                      placeholder={t("skins.installed.searchPlaceholder")}
                      value={installedQuery}
                      onChange={(event) => {
                        setInstalledQuery(event.target.value);
                        setInstalledPage(1);
                      }}
                    />
                  </div>
                  <span
                    className="skins-count-pill"
                    data-testid="skins-installed-count"
                  >
                    {filteredInstalledSkins.length === skins.length
                      ? t("skins.tags.countTotal", { total: skins.length })
                      : t("skins.tags.countFiltered", {
                          matched: filteredInstalledSkins.length,
                          total: skins.length,
                        })}
                  </span>
                  <fieldset
                    className="skins-discover-filters skin-fieldset-reset"
                    aria-label={t("skins.installed.filterGroupAria")}
                  >
                    {INSTALLED_FILTERS.map((filter) => (
                      <button
                        key={filter}
                        type="button"
                        className="skin-filter-chip"
                        aria-pressed={installedFilter === filter}
                        data-active={installedFilter === filter || undefined}
                        onClick={() => {
                          setInstalledFilter(filter);
                          if (filter === "all") setSelectedInstalledTags([]);
                          setInstalledPage(1);
                        }}
                      >
                        {t(`skins.installed.filter.${filter}` as MessageKey)}
                      </button>
                    ))}
                  </fieldset>
                </div>

                {installedTagFacets.length > 0 && (
                  <fieldset
                    className="skins-tag-filter-bar skin-fieldset-reset"
                    aria-label={t("skins.tags.installedGroupAria")}
                    data-testid="skins-installed-tag-filters"
                  >
                    <span className="skins-tag-bar-label">
                      <Tag size={12} aria-hidden="true" />
                      {t("skins.tags.label")}
                    </span>
                    {visibleInstalledTagFacets.map((facet) => {
                      const active = selectedInstalledTags.includes(facet.key);
                      return (
                        <button
                          key={facet.key}
                          type="button"
                          className={`skin-filter-chip skin-filter-chip--tag${facet.isUser ? " skin-filter-chip--user" : ""}`}
                          aria-pressed={active}
                          data-active={active || undefined}
                          data-tag-key={facet.key}
                          onClick={() => toggleInstalledTag(facet.key)}
                        >
                          {facet.isUser && <Tag size={11} aria-hidden="true" />}
                          <span>{facet.label}</span>
                          <span className="skin-filter-count">
                            {facet.count}
                          </span>
                        </button>
                      );
                    })}
                    {hiddenInstalledTagCount > 0 && (
                      <button
                        type="button"
                        className="skin-filter-chip skin-filter-chip--ghost"
                        onClick={() => setShowAllInstalledTags(true)}
                      >
                        {t("skins.tags.showMore", {
                          count: hiddenInstalledTagCount,
                        })}
                      </button>
                    )}
                    {showAllInstalledTags &&
                      installedTagFacets.length >
                        INITIAL_VISIBLE_INSTALLED_TAGS && (
                        <button
                          type="button"
                          className="skin-filter-chip skin-filter-chip--ghost"
                          onClick={() => setShowAllInstalledTags(false)}
                        >
                          {t("skins.tags.showLess")}
                        </button>
                      )}
                    {selectedInstalledTags.length > 0 && (
                      <button
                        type="button"
                        className="skin-filter-chip skin-filter-chip--clear"
                        onClick={() => {
                          setSelectedInstalledTags([]);
                          setInstalledPage(1);
                        }}
                      >
                        <X size={11} aria-hidden="true" />
                        {t("skins.tags.clear")}
                      </button>
                    )}
                  </fieldset>
                )}
              </>
            )}

            {installedPageView.total === 0 ? (
              <div className="skins-discover-empty">
                {t("skins.installed.empty")}
              </div>
            ) : (
              <>
                <ul className="skins-grid" aria-label={t("skins.sectionTitle")}>
                  {installedPageView.items.map((skin) => {
                    const active =
                      !settings.safeMode && settings.activeSkinId === skin.id;
                    const displayName = localizedSkinName(skin, t);
                    const description = localizedSkinDescription(skin, t);
                    const polarityLabel =
                      skin.polarity === "dual"
                        ? t("skins.badge.polarityDual")
                        : skin.polarity === "dark"
                          ? t("skins.badge.polarityDark")
                          : t("skins.badge.polarityLight");
                    const previewKey = skinPreviewCacheKey(skin);
                    const previewUrl = previewKey
                      ? previewUrls[previewKey]
                      : undefined;

                    return (
                      <li
                        key={skin.id}
                        className="skin-card"
                        data-skin-id={skin.id}
                        data-active={active || undefined}
                      >
                        <button
                          type="button"
                          className="skin-card-select"
                          aria-pressed={active}
                          disabled={busySkinId === skin.id}
                          onClick={() => void handleSelectSkin(skin)}
                        >
                          <div className="skin-card-preview-wrap">
                            {skin.previewAsset && previewUrl ? (
                              <div
                                className="skin-card-preview skin-card-preview--image"
                                data-testid={`skin-card-preview-${skin.id}`}
                                data-preview-kind="image"
                                aria-hidden="true"
                              >
                                <img
                                  src={previewUrl}
                                  alt=""
                                  aria-hidden="true"
                                  className="skin-card-preview-img"
                                  loading="lazy"
                                />
                              </div>
                            ) : (
                              <MiniPalettePreview skin={skin} />
                            )}
                            <div
                              className="skin-swatches skin-card-swatches"
                              aria-hidden="true"
                            >
                              {skin.previewSwatches
                                .slice(0, 5)
                                .map((color, pos) => (
                                  <span
                                    key={`${skin.id}-${SWATCH_SLOT_NAMES[pos]}-${color}`}
                                    className="skin-swatch"
                                    style={{ backgroundColor: color }}
                                  />
                                ))}
                            </div>
                          </div>
                          <div className="skin-card-head">
                            <span className="skin-card-name">
                              {displayName}
                            </span>
                            <span className="skin-card-version">
                              v{skin.version}
                            </span>
                          </div>
                          {description && (
                            <p className="skin-card-desc">{description}</p>
                          )}
                          <div className="skin-card-badges">
                            {active && (
                              <span className="skin-badge skin-badge--active">
                                {t("skins.badge.active")}
                              </span>
                            )}
                            {skin.builtin && (
                              <span className="skin-badge">
                                {t("skins.badge.builtin")}
                              </span>
                            )}
                            <span className="skin-badge">{polarityLabel}</span>
                            {skin.hasBackground && (
                              <span className="skin-badge">
                                <ImageIcon size={11} aria-hidden="true" />
                                {t("skins.badge.background")}
                              </span>
                            )}
                            {skin.hasFonts && (
                              <span className="skin-badge">
                                <TypeIcon size={11} aria-hidden="true" />
                                {t("skins.badge.fonts")}
                              </span>
                            )}
                            {skin.hasIcons && (
                              <span className="skin-badge">
                                <Sparkles size={11} aria-hidden="true" />
                                {t("skins.badge.icons")}
                              </span>
                            )}
                            {skin.hasEffectsCss && (
                              <span className="skin-badge">
                                <Sparkles size={11} aria-hidden="true" />
                                {t("skins.badge.effectsCss")}
                              </span>
                            )}
                            {skin.hasSceneSandbox && (
                              <span className="skin-badge">
                                <Sparkles size={11} aria-hidden="true" />
                                {t("skins.badge.sceneSandbox")}
                              </span>
                            )}
                            {skin.hasCustomCss && (
                              <span className="skin-badge">
                                <Code2 size={11} aria-hidden="true" />
                                {t("skins.badge.customCss")}
                              </span>
                            )}
                            {skin.contrastWarningCount > 0 && (
                              <span
                                className="skin-badge skin-badge--warn"
                                data-testid={`skin-contrast-warn-${skin.id}`}
                              >
                                <AlertTriangle size={11} aria-hidden="true" />
                                {t("skins.badge.contrastWarn", {
                                  count: skin.contrastWarningCount,
                                })}
                              </span>
                            )}
                          </div>
                        </button>

                        <div
                          className="skin-card-tags-row"
                          data-testid={`skin-card-tags-${skin.id}`}
                        >
                          {(userTagsMap[skin.id] ?? []).map((tag) => {
                            const key = skinTagKey(tag);
                            const active = selectedInstalledTags.includes(key);
                            return (
                              <button
                                key={`user:${key}`}
                                type="button"
                                className="skin-card-tag-btn skin-card-tag-btn--user"
                                aria-label={t("skins.tags.filterByAria", {
                                  tag,
                                })}
                                aria-pressed={active}
                                data-active={active || undefined}
                                onClick={() => toggleInstalledTag(tag)}
                              >
                                <Tag size={10} aria-hidden="true" />
                                {tag}
                              </button>
                            );
                          })}
                          {getInstalledCardDisplayTags(skin).map((tag) => {
                            const key = skinTagKey(tag);
                            const label = formatSkinTagLabel(tag, t);
                            const active = selectedInstalledTags.includes(key);
                            return (
                              <button
                                key={`pkg:${key}`}
                                type="button"
                                className="skin-card-tag-btn"
                                aria-label={t("skins.tags.filterByAria", {
                                  tag: label,
                                })}
                                aria-pressed={active}
                                data-active={active || undefined}
                                onClick={() => toggleInstalledTag(tag)}
                              >
                                {label}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            className="skin-card-tag-add"
                            aria-label={t("skins.tags.editAria", {
                              name: displayName,
                            })}
                            onClick={() => setTagEditorSkinId(skin.id)}
                          >
                            <Tag size={10} aria-hidden="true" />
                            {t("skins.tags.addShort")}
                          </button>
                        </div>

                        <div className="skin-card-footer">
                          <span className="skin-card-author">
                            {skin.author ?? skin.id}
                          </span>
                          <div className="skin-card-actions">
                            {!skin.builtin && (
                              <IconButton
                                label={t("skins.studio.action.editAria", {
                                  name: displayName,
                                })}
                                disabled={busySkinId === skin.id}
                                onClick={() =>
                                  void handleOpenStudioFromSkin(skin, "edit")
                                }
                              >
                                <Pencil size={13} aria-hidden="true" />
                              </IconButton>
                            )}
                            <IconButton
                              label={t("skins.studio.action.duplicateAria", {
                                name: displayName,
                              })}
                              disabled={busySkinId === skin.id}
                              onClick={() =>
                                void handleOpenStudioFromSkin(skin, "duplicate")
                              }
                            >
                              <Copy size={13} aria-hidden="true" />
                            </IconButton>
                            <IconButton
                              label={t("skins.action.exportAria", {
                                name: displayName,
                              })}
                              onClick={() => void handleExportSkin(skin)}
                            >
                              <Download size={13} aria-hidden="true" />
                            </IconButton>
                            {!skin.builtin && (
                              <IconButton
                                label={t("skins.action.deleteAria", {
                                  name: displayName,
                                })}
                                disabled={busySkinId === skin.id}
                                onClick={() => void handleDeleteSkin(skin)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </IconButton>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <SkinPagination
                  page={installedPageView.page}
                  pages={installedPageView.pages}
                  from={installedPageView.from}
                  to={installedPageView.to}
                  total={installedPageView.total}
                  ariaLabel={t("skins.pagination.installedAria")}
                  testId="skins-installed-pagination"
                  onPageChange={setInstalledPage}
                />
              </>
            )}

            <div className="settings-row" data-setting="allowSkinCustomCss">
              <div className="settings-row-info">
                <span className="settings-row-label">
                  {t("skins.customCss.label")}
                </span>
                <span className="settings-row-desc">
                  {t("skins.customCss.desc")}
                </span>
              </div>
              <Switch
                aria-label={t("skins.customCss.aria")}
                checked={settings.allowCustomCss}
                onCheckedChange={(checked) => {
                  void setAllowCustomCss(checked).catch(reportError);
                }}
              />
            </div>
          </div>
        ) : (
          <div
            id="skins-view-panel-discover"
            role="tabpanel"
            aria-labelledby="skins-view-tab-discover"
            className="skins-tabpanel"
          >
            <SkinDiscoverPanel />
          </div>
        )}
      </div>

      <SkinStudioDialog
        open={studioOpen}
        mode={studioMode}
        baseDetail={studioBaseDetail}
        onOpenChange={setStudioOpen}
      />

      <SkinTagEditorDialog
        skin={tagEditorSkin}
        displayName={tagEditorSkin ? localizedSkinName(tagEditorSkin, t) : ""}
        onOpenChange={(open) => {
          if (!open) setTagEditorSkinId(null);
        }}
      />

      <Dialog.Root open={jsonDialogOpen} onOpenChange={setJsonDialogOpen}>
        <Dialog.Content size="md">
          <Dialog.Title className="ui-dialog-title">
            {t("skins.importDialog.title")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {t("skins.importDialog.desc")}
          </Dialog.Description>
          <textarea
            className="skin-json-textarea"
            aria-label={t("skins.importDialog.textareaAria")}
            placeholder={t("skins.importDialog.placeholder")}
            value={jsonDraft}
            onChange={(event) => {
              setJsonDraft(event.target.value);
              if (jsonError) setJsonError(null);
            }}
          />
          {jsonError && (
            <p className="skin-import-error" role="alert">
              {jsonError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setJsonDialogOpen(false)}
              disabled={importingJson}
            >
              {t("skins.importDialog.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={importingJson}
              onClick={() => void handleInstallJsonSubmit()}
            >
              {importingJson
                ? t("skins.importDialog.submitting")
                : t("skins.importDialog.submit")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
