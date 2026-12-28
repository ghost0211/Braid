import type { SkinDetail } from "@braid/protocol-ts";
import { RotateCcw, SlidersHorizontal } from "lucide-react";
import { Button } from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import {
  clearSkinDisplayOverride,
  MAX_OVERRIDE_BG_SCRIM_OPACITY,
  MAX_OVERRIDE_COMPOSER_BLUR_PX,
  MAX_OVERRIDE_COMPOSER_OPACITY,
  MAX_OVERRIDE_PANEL_BLUR_PX,
  MAX_OVERRIDE_PANEL_OPACITY,
  MIN_OVERRIDE_BG_SCRIM_OPACITY,
  MIN_OVERRIDE_COMPOSER_BLUR_PX,
  MIN_OVERRIDE_COMPOSER_OPACITY,
  MIN_OVERRIDE_PANEL_BLUR_PX,
  MIN_OVERRIDE_PANEL_OPACITY,
  SKIN_DISPLAY_PRESETS,
  type SkinDisplayPresetId,
  setSkinDisplayOverride,
  useSkinDisplayOverride,
} from "../../stores/skin-overrides";

const PRESET_IDS: readonly SkinDisplayPresetId[] = [
  "crisp",
  "softGlass",
  "highReadability",
];

export interface SkinDisplayTuningCardProps {
  detail: SkinDetail;
  displayName: string;
}

/**
 * Live per-skin display override card in Settings -> Appearance.
 * Lets users tune frosted panel blur (down to 0px crisp wallpaper), panel opacity,
 * background scrim darkness, and composer frosted glass on any active wallpaper skin
 * without editing the package.
 */
export function SkinDisplayTuningCard({
  detail,
  displayName,
}: SkinDisplayTuningCardProps) {
  const t = useT();
  const skinId = detail.summary.id;
  const bg = detail.manifest.background;
  const appLayer = bg?.app;
  const override = useSkinDisplayOverride(skinId);

  if (!bg || !appLayer) return null;

  const defaultBlurPx = Math.round(bg.panelBlurPx ?? 0);
  const defaultPanelOpacity = Math.round((bg.panelOpacity ?? 1) * 100) / 100;
  const defaultScrimOpacity =
    Math.round((appLayer.scrimOpacity ?? 0) * 100) / 100;
  const hasPanelGlass = defaultPanelOpacity < 0.999 || defaultBlurPx > 0;
  const defaultComposerBlurPx = Math.round(
    bg.composerBlurPx ?? (hasPanelGlass ? Math.max(8, defaultBlurPx) : 0),
  );
  const defaultComposerOpacity =
    Math.round(
      (bg.composerOpacity ??
        (hasPanelGlass
          ? Math.min(0.9, Math.max(0.5, defaultPanelOpacity + 0.06))
          : 1)) * 100,
    ) / 100;

  const currentBlurPx = override?.panelBlurPx ?? defaultBlurPx;
  const currentPanelOpacity = override?.panelOpacity ?? defaultPanelOpacity;
  const currentScrimOpacity = override?.bgScrimOpacity ?? defaultScrimOpacity;
  const currentComposerBlurPx =
    override?.composerBlurPx ?? defaultComposerBlurPx;
  const currentComposerOpacity =
    override?.composerOpacity ?? defaultComposerOpacity;

  const hasCustomOverride = Boolean(
    override &&
      (override.panelBlurPx !== undefined ||
        override.panelOpacity !== undefined ||
        override.bgScrimOpacity !== undefined ||
        override.composerBlurPx !== undefined ||
        override.composerOpacity !== undefined),
  );

  const applyPreset = (presetId: SkinDisplayPresetId) => {
    setSkinDisplayOverride(skinId, SKIN_DISPLAY_PRESETS[presetId]);
  };

  return (
    <section
      className="skin-tuning-card"
      data-testid="skin-display-tuning"
      aria-label={t("skins.tuning.title")}
    >
      <div className="skin-tuning-header">
        <div className="skin-tuning-title-group">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span className="skin-tuning-title">{t("skins.tuning.title")}</span>
          <span className="skin-tuning-skin-pill">{displayName}</span>
        </div>
        {hasCustomOverride && (
          <Button
            variant="ghost"
            onClick={() => clearSkinDisplayOverride(skinId)}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {t("skins.tuning.reset")}
          </Button>
        )}
      </div>

      <p className="skin-tuning-desc">{t("skins.tuning.desc")}</p>

      <fieldset
        className="skin-tuning-presets skin-fieldset-reset"
        aria-label={t("skins.tuning.presetsAria")}
      >
        {PRESET_IDS.map((presetId) => {
          const preset = SKIN_DISPLAY_PRESETS[presetId];
          const active =
            currentBlurPx === preset.panelBlurPx &&
            Math.abs(currentPanelOpacity - preset.panelOpacity) < 0.015 &&
            Math.abs(currentScrimOpacity - preset.bgScrimOpacity) < 0.015 &&
            currentComposerBlurPx === preset.composerBlurPx &&
            Math.abs(currentComposerOpacity - preset.composerOpacity) < 0.015;
          return (
            <button
              key={presetId}
              type="button"
              className="skin-filter-chip"
              aria-pressed={active}
              data-active={active || undefined}
              data-testid={`skin-tuning-preset-${presetId}`}
              onClick={() => applyPreset(presetId)}
            >
              {t(`skins.tuning.preset.${presetId}` as MessageKey)}
            </button>
          );
        })}
      </fieldset>

      <div className="skin-tuning-sliders">
        <label className="skin-tuning-slider-field">
          <span className="skin-tuning-slider-label">
            <span>{t("skins.tuning.panelBlur")}</span>
            <strong className="skin-tuning-slider-value">
              {currentBlurPx === 0
                ? t("skins.tuning.blurOff")
                : `${currentBlurPx}px`}
            </strong>
          </span>
          <input
            type="range"
            className="skin-tuning-range"
            aria-label={t("skins.tuning.panelBlur")}
            min={MIN_OVERRIDE_PANEL_BLUR_PX}
            max={MAX_OVERRIDE_PANEL_BLUR_PX}
            step={1}
            value={currentBlurPx}
            onChange={(event) =>
              setSkinDisplayOverride(skinId, {
                panelBlurPx: Number(event.target.value),
              })
            }
          />
        </label>

        <label className="skin-tuning-slider-field">
          <span className="skin-tuning-slider-label">
            <span>{t("skins.tuning.panelOpacity")}</span>
            <strong className="skin-tuning-slider-value">
              {Math.round(currentPanelOpacity * 100)}%
            </strong>
          </span>
          <input
            type="range"
            className="skin-tuning-range"
            aria-label={t("skins.tuning.panelOpacity")}
            min={MIN_OVERRIDE_PANEL_OPACITY}
            max={MAX_OVERRIDE_PANEL_OPACITY}
            step={0.02}
            value={currentPanelOpacity}
            onChange={(event) =>
              setSkinDisplayOverride(skinId, {
                panelOpacity: Number(event.target.value),
              })
            }
          />
        </label>

        <label className="skin-tuning-slider-field">
          <span className="skin-tuning-slider-label">
            <span>{t("skins.tuning.bgScrim")}</span>
            <strong className="skin-tuning-slider-value">
              {Math.round(currentScrimOpacity * 100)}%
            </strong>
          </span>
          <input
            type="range"
            className="skin-tuning-range"
            aria-label={t("skins.tuning.bgScrim")}
            min={MIN_OVERRIDE_BG_SCRIM_OPACITY}
            max={MAX_OVERRIDE_BG_SCRIM_OPACITY}
            step={0.02}
            value={currentScrimOpacity}
            onChange={(event) =>
              setSkinDisplayOverride(skinId, {
                bgScrimOpacity: Number(event.target.value),
              })
            }
          />
        </label>

        <label className="skin-tuning-slider-field">
          <span className="skin-tuning-slider-label">
            <span>{t("skins.tuning.composerBlur")}</span>
            <strong className="skin-tuning-slider-value">
              {currentComposerBlurPx === 0
                ? t("skins.tuning.blurOff")
                : `${currentComposerBlurPx}px`}
            </strong>
          </span>
          <input
            type="range"
            className="skin-tuning-range"
            aria-label={t("skins.tuning.composerBlur")}
            min={MIN_OVERRIDE_COMPOSER_BLUR_PX}
            max={MAX_OVERRIDE_COMPOSER_BLUR_PX}
            step={1}
            value={currentComposerBlurPx}
            onChange={(event) =>
              setSkinDisplayOverride(skinId, {
                composerBlurPx: Number(event.target.value),
              })
            }
          />
        </label>

        <label className="skin-tuning-slider-field">
          <span className="skin-tuning-slider-label">
            <span>{t("skins.tuning.composerOpacity")}</span>
            <strong className="skin-tuning-slider-value">
              {Math.round(currentComposerOpacity * 100)}%
            </strong>
          </span>
          <input
            type="range"
            className="skin-tuning-range"
            aria-label={t("skins.tuning.composerOpacity")}
            min={MIN_OVERRIDE_COMPOSER_OPACITY}
            max={MAX_OVERRIDE_COMPOSER_OPACITY}
            step={0.02}
            value={currentComposerOpacity}
            onChange={(event) =>
              setSkinDisplayOverride(skinId, {
                composerOpacity: Number(event.target.value),
              })
            }
          />
        </label>
      </div>
    </section>
  );
}
