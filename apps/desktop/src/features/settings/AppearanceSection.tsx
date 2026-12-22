import type {
  BoardViewMode,
  ConversationDensity,
  Density,
  DiffViewMode,
  Theme,
} from "@braid/protocol-ts";
import { Columns3, List, Monitor, Moon, Sun } from "lucide-react";
import { reportError } from "../../app/actions";
import { Button } from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useSkinsStore } from "../../stores/skins";
import { SkinsSection } from "../skins";

const themeOptions: readonly {
  value: Theme;
  labelKey: MessageKey;
  descKey: MessageKey;
  icon: typeof Moon;
}[] = [
  {
    value: "dark",
    labelKey: "theme.dark",
    descKey: "settings.appearance.themeDarkDesc",
    icon: Moon,
  },
  {
    value: "light",
    labelKey: "theme.light",
    descKey: "settings.appearance.themeLightDesc",
    icon: Sun,
  },
  {
    value: "system",
    labelKey: "theme.system",
    descKey: "settings.appearance.themeSystemDesc",
    icon: Monitor,
  },
];

const densityOptions: readonly {
  value: Density;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "compact",
    labelKey: "settings.appearance.densityCompact",
    descKey: "settings.appearance.densityCompactDesc",
  },
  {
    value: "comfortable",
    labelKey: "settings.appearance.densityComfortable",
    descKey: "settings.appearance.densityComfortableDesc",
  },
];

const conversationDensityOptions: readonly {
  value: ConversationDensity;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "compact",
    labelKey: "settings.appearance.convCompact",
    descKey: "settings.appearance.convCompactDesc",
  },
  {
    value: "balanced",
    labelKey: "settings.appearance.convBalanced",
    descKey: "settings.appearance.convBalancedDesc",
  },
  {
    value: "detailed",
    labelKey: "settings.appearance.convDetailed",
    descKey: "settings.appearance.convDetailedDesc",
  },
];

const boardViewOptions: readonly {
  value: BoardViewMode;
  labelKey: MessageKey;
  descKey: MessageKey;
  icon: typeof Columns3;
}[] = [
  {
    value: "columns",
    labelKey: "settings.appearance.boardColumns",
    descKey: "settings.appearance.boardColumnsDesc",
    icon: Columns3,
  },
  {
    value: "table",
    labelKey: "settings.appearance.boardTable",
    descKey: "settings.appearance.boardTableDesc",
    icon: List,
  },
];

const diffModeOptions: readonly {
  value: DiffViewMode;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "unified",
    labelKey: "settings.appearance.diffUnified",
    descKey: "settings.appearance.diffUnifiedDesc",
  },
  {
    value: "split",
    labelKey: "settings.appearance.diffSplit",
    descKey: "settings.appearance.diffSplitDesc",
  },
];

const fontSizePresets = [12, 13, 14, 15, 16] as const;

/** Appearance settings section: theme, density, conversation density, and base font size. */
export function AppearanceSection() {
  const t = useT();
  const settings = useSettingsStore((state) => state.settings);
  const lockedPolarity = useSkinsStore((state) => state.lockedPolarity);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setDensity = useSettingsStore((state) => state.setDensity);
  const setConversationDensity = useSettingsStore(
    (state) => state.setConversationDensity,
  );
  const save = useSettingsStore((state) => state.save);

  const updateFontSize = (next: number) => {
    const clamped = Math.min(20, Math.max(11, Math.round(next)));
    void save({ fontSize: clamped }).catch(reportError);
  };

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-appearance-h"
    >
      <header className="settings-section-header">
        <h2 id="settings-appearance-h">{t("settings.appearance.title")}</h2>
        <p>{t("settings.appearance.subtitle")}</p>
      </header>

      <div className="settings-group">
        <div
          data-setting="theme"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.appearance.theme")}
            </span>
            <span className="settings-row-desc">
              {lockedPolarity === "dark"
                ? t("settings.appearance.themeLockedDark")
                : lockedPolarity === "light"
                  ? t("settings.appearance.themeLockedLight")
                  : t("settings.appearance.themeDesc")}
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label={t("settings.appearance.theme")}
          >
            {themeOptions.map((option) => {
              const Icon = option.icon;
              const locked = lockedPolarity !== null;
              const active = locked
                ? option.value === lockedPolarity
                : settings.theme === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                  data-disabled={locked || undefined}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-theme"
                    value={option.value}
                    checked={active}
                    disabled={locked}
                    onChange={() => {
                      if (locked) return;
                      void setTheme(option.value).catch(reportError);
                    }}
                  />
                  <span className="settings-segment-title">
                    <Icon size={14} aria-hidden="true" />
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div
          data-setting="density"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.appearance.density")}
            </span>
            <span className="settings-row-desc">
              {t("settings.appearance.densityDesc")}
            </span>
          </div>
          <div
            className="settings-segmented settings-segmented--two"
            role="radiogroup"
            aria-label={t("settings.appearance.density")}
          >
            {densityOptions.map((option) => {
              const active = settings.density === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-density"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void setDensity(option.value).catch(reportError);
                    }}
                  />
                  <span className="settings-segment-title">
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div
          data-setting="conversationDensity"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.appearance.conversationDensity")}
            </span>
            <span className="settings-row-desc">
              {t("settings.appearance.conversationDensityDesc")}
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label={t("settings.appearance.conversationDensity")}
          >
            {conversationDensityOptions.map((option) => {
              const active = settings.conversationDensity === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-conversation-density"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void setConversationDensity(option.value).catch(
                        reportError,
                      );
                    }}
                  />
                  <span className="settings-segment-title">
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div
          data-setting="boardView"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.appearance.boardView")}
            </span>
            <span className="settings-row-desc">
              {t("settings.appearance.boardViewDesc")}
            </span>
          </div>
          <div
            className="settings-segmented settings-segmented--two"
            role="radiogroup"
            aria-label={t("settings.appearance.boardView")}
          >
            {boardViewOptions.map((option) => {
              const Icon = option.icon;
              const active = settings.defaultBoardView === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-board-view"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void save({ defaultBoardView: option.value }).catch(
                        reportError,
                      );
                    }}
                  />
                  <span className="settings-segment-title">
                    <Icon size={14} aria-hidden="true" />
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div
          data-setting="diffMode"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.appearance.diffMode")}
            </span>
            <span className="settings-row-desc">
              {t("settings.appearance.diffModeDesc")}
            </span>
          </div>
          <div
            className="settings-segmented settings-segmented--two"
            role="radiogroup"
            aria-label={t("settings.appearance.diffMode")}
          >
            {diffModeOptions.map((option) => {
              const active = settings.defaultDiffMode === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-diff-mode"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void save({ defaultDiffMode: option.value }).catch(
                        reportError,
                      );
                    }}
                  />
                  <span className="settings-segment-title">
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div
          data-setting="fontSize"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="setting-font-size">
              {t("settings.appearance.fontSize")}
            </label>
            <span className="settings-row-desc">
              {t("settings.appearance.fontSizeDesc", {
                size: settings.fontSize,
              })}
            </span>
          </div>
          <div className="settings-font-controls">
            <div className="settings-font-slider-row">
              <Button
                aria-label={t("settings.appearance.decreaseFont")}
                disabled={settings.fontSize <= 11}
                onClick={() => updateFontSize(settings.fontSize - 1)}
              >
                A−
              </Button>
              <input
                id="setting-font-size"
                type="range"
                min={11}
                max={20}
                step={1}
                aria-label={t("settings.appearance.fontSize")}
                className="settings-range"
                value={settings.fontSize}
                onChange={(event) => updateFontSize(Number(event.target.value))}
              />
              <Button
                aria-label={t("settings.appearance.increaseFont")}
                disabled={settings.fontSize >= 20}
                onClick={() => updateFontSize(settings.fontSize + 1)}
              >
                A+
              </Button>
            </div>
            <div className="settings-preset-list">
              {fontSizePresets.map((size) => (
                <Button
                  key={size}
                  variant={settings.fontSize === size ? "primary" : "default"}
                  className="settings-preset-btn"
                  onClick={() => updateFontSize(size)}
                >
                  {size}px
                </Button>
              ))}
            </div>
          </div>

          <section
            className="settings-preview-card"
            aria-label={t("settings.appearance.previewAria")}
          >
            <div className="settings-preview-row">
              <span>{t("settings.appearance.previewTaskTitle")}</span>
              <span className="settings-preview-diff">+42 −8</span>
            </div>
            <p className="settings-preview-body">
              {t("settings.appearance.previewBodyBefore")}
              <code>src/auth/otp.ts</code>
              {t("settings.appearance.previewBodyAfter")}
            </p>
          </section>
        </div>

        <SkinsSection />
      </div>
    </section>
  );
}
