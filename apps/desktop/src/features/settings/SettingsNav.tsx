import {
  ArrowLeft,
  Blocks,
  Keyboard,
  Palette,
  Search,
  SlidersHorizontal,
  Smartphone,
  Wrench,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  bilingualTerms,
  type Locale,
  type MessageKey,
  t,
  useI18n,
} from "../../i18n";
import { settingsSearchSynonyms } from "../../i18n/search-keywords";
import { type SettingsSection, useUiStore } from "../../stores/ui";
import "./settings.css";

export type SettingsCategory = SettingsSection;

export interface SettingsSearchEntry {
  labelKey: MessageKey;
  label: string;
  keywords: readonly string[];
}

export interface SettingsCategoryMeta {
  id: SettingsCategory;
  labelKey: MessageKey;
  label: string;
  icon: typeof SlidersHorizontal;
  group: "app" | "agents" | "system";
  keywords: readonly string[];
  entries: readonly SettingsSearchEntry[];
}

export interface SettingsNavGroup {
  id: SettingsCategoryMeta["group"];
  labelKey: MessageKey;
  label: string;
}

function makeGroup(
  id: SettingsCategoryMeta["group"],
  labelKey: MessageKey,
): SettingsNavGroup {
  return {
    id,
    labelKey,
    get label() {
      return t(labelKey);
    },
  };
}

function makeEntry(
  labelKey: MessageKey,
  keywords: readonly string[],
): SettingsSearchEntry {
  return {
    labelKey,
    get label() {
      return t(labelKey);
    },
    keywords: [...bilingualTerms(labelKey), ...keywords],
  };
}

function makeCategory(spec: {
  id: SettingsCategory;
  labelKey: MessageKey;
  icon: typeof SlidersHorizontal;
  group: SettingsCategoryMeta["group"];
  keywords: readonly string[];
  entries: readonly SettingsSearchEntry[];
}): SettingsCategoryMeta {
  return {
    id: spec.id,
    labelKey: spec.labelKey,
    get label() {
      return t(spec.labelKey);
    },
    icon: spec.icon,
    group: spec.group,
    keywords: [...bilingualTerms(spec.labelKey), ...spec.keywords],
    entries: spec.entries,
  };
}

export const settingsNavGroups: readonly SettingsNavGroup[] = [
  makeGroup("app", "settings.nav.group.app"),
  makeGroup("agents", "settings.nav.group.agents"),
  makeGroup("system", "settings.nav.group.system"),
];

export const settingsCategories: readonly SettingsCategoryMeta[] = [
  makeCategory({
    id: "general",
    labelKey: "settings.nav.cat.general",
    icon: SlidersHorizontal,
    group: "app",
    keywords: settingsSearchSynonyms.catGeneral,
    entries: [
      makeEntry(
        "settings.nav.entry.defaultAgent",
        settingsSearchSynonyms.entryDefaultAgent,
      ),
      makeEntry(
        "settings.nav.entry.defaultModel",
        settingsSearchSynonyms.entryDefaultModel,
      ),
      makeEntry(
        "settings.nav.entry.defaultEffort",
        settingsSearchSynonyms.entryDefaultEffort,
      ),
      makeEntry(
        "settings.nav.entry.defaultApproval",
        settingsSearchSynonyms.entryDefaultApproval,
      ),
      makeEntry(
        "settings.nav.entry.enterSend",
        settingsSearchSynonyms.entryEnterSend,
      ),
      makeEntry(
        "settings.nav.entry.closeWindow",
        settingsSearchSynonyms.entryCloseWindow,
      ),
      makeEntry(
        "settings.nav.entry.defaultWorktree",
        settingsSearchSynonyms.entryDefaultWorktree,
      ),
      makeEntry(
        "settings.nav.entry.defaultMergeStrategy",
        settingsSearchSynonyms.entryDefaultMergeStrategy,
      ),
      makeEntry(
        "settings.nav.entry.externalEditor",
        settingsSearchSynonyms.entryExternalEditor,
      ),
      makeEntry(
        "settings.nav.entry.linkOpenMode",
        settingsSearchSynonyms.entryLinkOpenMode,
      ),
      makeEntry(
        "settings.nav.entry.maxConcurrent",
        settingsSearchSynonyms.entryMaxConcurrent,
      ),
      makeEntry(
        "settings.nav.entry.idleReclaim",
        settingsSearchSynonyms.entryIdleReclaim,
      ),
      makeEntry(
        "settings.nav.entry.locale",
        settingsSearchSynonyms.entryLocale,
      ),
      makeEntry(
        "settings.nav.entry.notifications",
        settingsSearchSynonyms.entryNotifications,
      ),
    ],
  }),
  makeCategory({
    id: "appearance",
    labelKey: "settings.nav.cat.appearance",
    icon: Palette,
    group: "app",
    keywords: settingsSearchSynonyms.catAppearance,
    entries: [
      makeEntry("settings.nav.entry.theme", settingsSearchSynonyms.entryTheme),
      makeEntry(
        "settings.nav.entry.density",
        settingsSearchSynonyms.entryDensity,
      ),
      makeEntry(
        "settings.nav.entry.conversationDensity",
        settingsSearchSynonyms.entryConversationDensity,
      ),
      makeEntry(
        "settings.nav.entry.boardView",
        settingsSearchSynonyms.entryBoardView,
      ),
      makeEntry(
        "settings.nav.entry.diffMode",
        settingsSearchSynonyms.entryDiffMode,
      ),
      makeEntry(
        "settings.nav.entry.fontSize",
        settingsSearchSynonyms.entryFontSize,
      ),
    ],
  }),
  makeCategory({
    id: "shortcuts",
    labelKey: "settings.nav.cat.shortcuts",
    icon: Keyboard,
    group: "app",
    keywords: settingsSearchSynonyms.catShortcuts,
    entries: [
      makeEntry(
        "settings.nav.entry.navShortcuts",
        settingsSearchSynonyms.entryNavShortcuts,
      ),
      makeEntry(
        "settings.nav.entry.sessionShortcuts",
        settingsSearchSynonyms.entrySessionShortcuts,
      ),
    ],
  }),
  makeCategory({
    id: "providers",
    labelKey: "settings.nav.cat.providers",
    icon: Blocks,
    group: "agents",
    keywords: settingsSearchSynonyms.catProviders,
    entries: [
      makeEntry(
        "settings.nav.entry.localProviders",
        settingsSearchSynonyms.entryLocalProviders,
      ),
      makeEntry(
        "settings.nav.entry.launchArgsEnv",
        settingsSearchSynonyms.entryLaunchArgsEnv,
      ),
      makeEntry(
        "settings.nav.entry.customAcp",
        settingsSearchSynonyms.entryCustomAcp,
      ),
      makeEntry(
        "settings.nav.entry.sshHosts",
        settingsSearchSynonyms.entrySshHosts,
      ),
    ],
  }),
  makeCategory({
    id: "remote",
    labelKey: "settings.nav.cat.remote",
    icon: Smartphone,
    group: "system",
    keywords: settingsSearchSynonyms.catRemote,
    entries: [
      makeEntry(
        "settings.nav.entry.remoteGateway",
        settingsSearchSynonyms.entryRemoteGateway,
      ),
      makeEntry(
        "settings.nav.entry.remotePairing",
        settingsSearchSynonyms.entryRemotePairing,
      ),
      makeEntry(
        "settings.nav.entry.remoteDevices",
        settingsSearchSynonyms.entryRemoteDevices,
      ),
    ],
  }),
  makeCategory({
    id: "advanced",
    labelKey: "settings.nav.cat.advanced",
    icon: Wrench,
    group: "system",
    keywords: settingsSearchSynonyms.catAdvanced,
    entries: [
      makeEntry(
        "settings.nav.entry.appUpdates",
        settingsSearchSynonyms.entryAppUpdates,
      ),
      makeEntry(
        "settings.nav.entry.dataDir",
        settingsSearchSynonyms.entryDataDir,
      ),
      makeEntry(
        "settings.nav.entry.worktreeRoot",
        settingsSearchSynonyms.entryWorktreeRoot,
      ),
      makeEntry(
        "settings.nav.entry.logRetention",
        settingsSearchSynonyms.entryLogRetention,
      ),
      makeEntry(
        "settings.nav.entry.exportDiagnostics",
        settingsSearchSynonyms.entryExportDiagnostics,
      ),
      makeEntry(
        "settings.nav.entry.pruneWorktrees",
        settingsSearchSynonyms.entryPruneWorktrees,
      ),
      makeEntry(
        "settings.nav.entry.onboarding",
        settingsSearchSynonyms.entryOnboarding,
      ),
    ],
  }),
];

export interface FilteredSettingsItem {
  category: SettingsCategoryMeta;
  matchedHint: string | null;
  entryKey?: MessageKey;
  labelMatch: boolean;
}

/** Filters settings categories by bilingual category labels, group labels, or nested setting keywords. */
export function filterSettingsCategories(
  query: string,
  locale?: Locale,
): FilteredSettingsItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return settingsCategories.map((category) => ({
      category,
      matchedHint: null,
      labelMatch: false,
    }));
  }

  const groupSearchText = new Map(
    settingsNavGroups.map(
      (group) => [group.id, bilingualTerms(group.labelKey).join(" ")] as const,
    ),
  );
  const results: FilteredSettingsItem[] = [];

  for (const category of settingsCategories) {
    const labelText = bilingualTerms(category.labelKey)
      .join(" ")
      .toLocaleLowerCase();
    const labelMatch = terms.every((term) => labelText.includes(term));

    const matchedEntry = category.entries.find((entry) => {
      const entryText = [...bilingualTerms(entry.labelKey), ...entry.keywords]
        .join(" ")
        .toLocaleLowerCase();
      return terms.every((term) => entryText.includes(term));
    });

    if (labelMatch || matchedEntry) {
      results.push({
        category,
        entryKey: labelMatch ? undefined : matchedEntry?.labelKey,
        matchedHint: labelMatch
          ? null
          : matchedEntry
            ? t(matchedEntry.labelKey, undefined, locale)
            : null,
        labelMatch,
      });
      continue;
    }

    const fullText = [
      ...bilingualTerms(category.labelKey),
      groupSearchText.get(category.group) ?? "",
      ...category.keywords,
      ...category.entries.flatMap((entry) => [
        ...bilingualTerms(entry.labelKey),
        ...entry.keywords,
      ]),
    ]
      .join(" ")
      .toLocaleLowerCase();

    if (terms.every((term) => fullText.includes(term))) {
      results.push({
        category,
        matchedHint: null,
        labelMatch: false,
      });
    }
  }

  return results;
}

/** Exits settings view using navigation history when valid, falling back to the active task or new chat. */
export function exitSettingsView() {
  const { canGoBack, navHistory, navIndex, selectedTaskId, goBack, setView } =
    useUiStore.getState();
  const prev = navIndex > 0 ? navHistory[navIndex - 1] : undefined;
  if (
    canGoBack &&
    prev &&
    prev.view !== "settings" &&
    prev.view !== "onboarding"
  ) {
    goBack();
    return;
  }
  setView(selectedTaskId ? "main" : "newTask");
}

/** Codex-style settings sidebar rendered inside the shell sidebar slot when view === "settings". */
export function SettingsNav() {
  const { locale, t: tr } = useI18n();
  const settingsCategory = useUiStore((state) => state.settingsCategory);
  const openSettings = useUiStore((state) => state.openSettings);
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const filteredItems = useMemo(
    () => filterSettingsCategories(query, locale),
    [query, locale],
  );

  const groupedSections = useMemo(
    () =>
      settingsNavGroups
        .map((group) => ({
          ...group,
          items: filteredItems.filter(
            (item) => item.category.group === group.id,
          ),
        }))
        .filter((section) => section.items.length > 0),
    [filteredItems],
  );

  const jumpTo = (category: SettingsCategory, entryKey?: MessageKey) => {
    window.dispatchEvent(
      new CustomEvent("braid:settings-jump", {
        detail: entryKey?.split(".").at(-1),
      }),
    );
    openSettings(category);
  };

  const handleQuickJump = () => {
    if (filteredItems.length === 0) return;
    const target =
      filteredItems.find((item) => item.labelMatch) ?? filteredItems[0];
    jumpTo(target.category.id, target.entryKey);
  };

  return (
    <aside
      id="braid-settings-nav"
      className="sidebar settings-nav"
      aria-label={tr("settings.nav.aria")}
    >
      <div className="settings-nav-head">
        <h1 className="settings-nav-title">{tr("settings.nav.title")}</h1>
        <button
          type="button"
          className="settings-nav-back"
          onClick={exitSettingsView}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{tr("common.back")}</span>
        </button>
      </div>

      <div className="settings-nav-search-wrap">
        <div className="settings-nav-search">
          <Search
            size={14}
            className="settings-nav-search-icon"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            className="settings-nav-search-input"
            aria-label={tr("settings.nav.searchAria")}
            placeholder={tr("settings.nav.searchPlaceholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleQuickJump();
              } else if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="settings-nav-search-clear"
              aria-label={tr("settings.nav.clearSearch")}
              title={tr("settings.nav.clearSearch")}
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <nav
        className="settings-nav-scroll"
        aria-label={tr("settings.nav.categoriesAria")}
      >
        {groupedSections.length === 0 ? (
          <div className="settings-nav-empty" role="status">
            <p>{tr("settings.nav.empty")}</p>
            <button
              type="button"
              className="settings-nav-empty-clear"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              {tr("common.clearSearch")}
            </button>
          </div>
        ) : (
          groupedSections.map((group) => (
            <section
              key={group.id}
              className="settings-nav-group"
              aria-labelledby={`settings-nav-group-${group.id}`}
            >
              <div
                id={`settings-nav-group-${group.id}`}
                className="settings-nav-group-label"
              >
                {tr(group.labelKey)}
              </div>
              <div className="settings-nav-list">
                {group.items.map(({ category, matchedHint, entryKey }) => {
                  const Icon = category.icon;
                  const active = settingsCategory === category.id;
                  return (
                    <button
                      key={category.id}
                      type="button"
                      className="settings-nav-item"
                      data-active={active}
                      data-category-id={category.id}
                      aria-current={active ? "page" : undefined}
                      onClick={() => jumpTo(category.id, entryKey)}
                    >
                      <Icon
                        size={15}
                        className="settings-nav-item-icon"
                        aria-hidden="true"
                      />
                      <span className="settings-nav-item-body">
                        <span className="settings-nav-item-label">
                          {tr(category.labelKey)}
                        </span>
                        {matchedHint && (
                          <span className="settings-nav-item-hint">
                            {tr("settings.nav.matched", { label: matchedHint })}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </nav>
    </aside>
  );
}
