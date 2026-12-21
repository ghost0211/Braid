import type {
  Effort,
  ModelInfo,
  ProviderId,
  ProviderInfo,
} from "@braid/protocol-ts";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Server,
  Settings,
} from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { Popover, ProviderDot, Tooltip } from "../../components/ui";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  effortLabels,
  getCachedProviderModels,
  providerLabel,
  providerUnavailable,
} from "./options";

const emptyDisabledModels: readonly string[] = [];

export interface ModelEffortPickerProps {
  /** All known providers (required when `allowProviderSwitch` is true). */
  providers?: readonly ProviderInfo[];
  provider: ProviderInfo | undefined;
  providerFallbackId?: string;
  models: readonly ModelInfo[];
  selectedModelId: string | null | undefined;
  selectedEffort: Effort | null;
  disabled?: boolean;
  allowProviderSwitch?: boolean;
  canSwitchModel?: boolean;
  triggerAriaLabel?: string;
  onSelectProvider?: (providerId: ProviderId) => void;
  onSelectModel: (model: ModelInfo) => void;
  onSelectEffort: (effort: Effort | null) => void;
}

const SLIDER_PAD_PX = 10;

function defaultThumbIndex(efforts: readonly Effort[]): number {
  const med = efforts.indexOf("medium");
  if (med >= 0) return med;
  return Math.floor((efforts.length - 1) / 2);
}

function stopOffsetCss(index: number, count: number): string {
  if (count <= 1) return "50%";
  const ratio = index / (count - 1);
  return `calc(${SLIDER_PAD_PX}px + (100% - ${SLIDER_PAD_PX * 2}px) * ${ratio})`;
}

function fillWidthCss(index: number, count: number): string {
  if (count <= 1) return "100%";
  const ratio = index / (count - 1);
  return `calc(${SLIDER_PAD_PX * 2}px + (100% - ${SLIDER_PAD_PX * 2}px) * ${ratio})`;
}

function indexFromClientX(
  track: HTMLElement,
  clientX: number,
  count: number,
): number {
  if (count <= 1) return 0;
  const rect = track.getBoundingClientRect();
  const usable = Math.max(1, rect.width - SLIDER_PAD_PX * 2);
  const ratio = Math.min(
    1,
    Math.max(0, (clientX - rect.left - SLIDER_PAD_PX) / usable),
  );
  return Math.round(ratio * (count - 1));
}

/**
 * Shared Codex-style model + reasoning effort picker for both New Chat and existing tasks.
 * Opens to the segmented effort slider when the current model supports efforts, or to the
 * model list view otherwise.
 */
export function ModelEffortPicker({
  providers = [],
  provider,
  providerFallbackId,
  models,
  selectedModelId,
  selectedEffort,
  disabled = false,
  allowProviderSwitch = false,
  canSwitchModel = true,
  triggerAriaLabel,
  onSelectProvider,
  onSelectModel,
  onSelectEffort,
}: ModelEffortPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [panelView, setPanelView] = useState<"slider" | "models">("slider");
  const draggingRef = useRef(false);
  const lastDragIndexRef = useRef<number | null>(null);
  const suppressStopClickRef = useRef(false);

  const providerId = provider?.id ?? providerFallbackId;
  const disabledModels = useProviderConfigsStore((state) =>
    providerId
      ? (state.configs[providerId]?.disabledModels ?? emptyDisabledModels)
      : emptyDisabledModels,
  );

  const enabledSelectedModel = models.find(
    (item) => item.id === selectedModelId,
  );
  const cachedCatalog = getCachedProviderModels(providerId);
  const disabledSelectedModel =
    !allowProviderSwitch && !enabledSelectedModel && selectedModelId
      ? cachedCatalog?.find((item) => item.id === selectedModelId)
      : undefined;
  const selectedModel =
    enabledSelectedModel ??
    disabledSelectedModel ??
    (allowProviderSwitch
      ? (models.find((item) => item.isDefault) ?? models[0])
      : undefined);

  const isCurrentModelDisabled =
    !allowProviderSwitch &&
    Boolean(selectedModelId) &&
    !enabledSelectedModel &&
    (Boolean(disabledSelectedModel) ||
      disabledModels.includes(selectedModelId ?? ""));
  const allModelsDisabled = models.length === 0 && disabledModels.length > 0;

  const efforts = selectedModel?.efforts ?? [];
  const supportsEffort = efforts.length > 0;
  const effectiveEffort =
    selectedEffort && efforts.includes(selectedEffort) ? selectedEffort : null;

  const providerName = provider
    ? providerLabel(provider)
    : (providerFallbackId ?? t("composer.modelPicker.notReady"));
  const modelName =
    selectedModel?.displayName ??
    selectedModelId ??
    (allModelsDisabled
      ? t("composer.modelPicker.allDisabled")
      : t("compare.launcher.defaultModel"));
  const effortTriggerText = effectiveEffort
    ? effortLabels[effectiveEffort]
    : null;
  const activeView =
    panelView === "slider" && supportsEffort ? "slider" : "models";

  function handleOpenChange(nextOpen: boolean) {
    if (nextOpen) {
      setPanelView(supportsEffort ? "slider" : "models");
    }
    setOpen(nextOpen);
  }

  const selectedIndex = effectiveEffort ? efforts.indexOf(effectiveEffort) : -1;
  const visualIndex =
    selectedIndex >= 0 ? selectedIndex : defaultThumbIndex(efforts);
  const sliderHeading = effectiveEffort
    ? effortLabels[effectiveEffort]
    : t("common.default");

  function commitIndex(nextIndex: number) {
    const clamped = Math.max(0, Math.min(efforts.length - 1, nextIndex));
    const nextEffort = efforts[clamped];
    if (!nextEffort || nextEffort === effectiveEffort) return;
    onSelectEffort(nextEffort);
  }

  function handleTrackPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || disabled || !supportsEffort) return;
    draggingRef.current = true;
    suppressStopClickRef.current = true;
    const track = event.currentTarget;
    track.setPointerCapture?.(event.pointerId);
    const idx = indexFromClientX(track, event.clientX, efforts.length);
    lastDragIndexRef.current = idx;
    commitIndex(idx);
  }

  function handleTrackPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current || disabled || !supportsEffort) return;
    const idx = indexFromClientX(
      event.currentTarget,
      event.clientX,
      efforts.length,
    );
    if (idx !== lastDragIndexRef.current) {
      lastDragIndexRef.current = idx;
      commitIndex(idx);
    }
  }

  function handleTrackPointerEnd() {
    draggingRef.current = false;
    lastDragIndexRef.current = null;
    queueMicrotask(() => {
      suppressStopClickRef.current = false;
    });
  }

  function handleTrackKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || !supportsEffort) return;
    const base = selectedIndex >= 0 ? selectedIndex : visualIndex;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      commitIndex(
        selectedIndex < 0 ? Math.min(efforts.length - 1, base + 1) : base + 1,
      );
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      commitIndex(selectedIndex < 0 ? Math.max(0, base - 1) : base - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      commitIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      commitIndex(efforts.length - 1);
    }
  }

  const canOpen =
    !disabled &&
    (allowProviderSwitch
      ? providers.length > 0
      : (canSwitchModel && models.length > 0) ||
        supportsEffort ||
        allModelsDisabled);

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="prompt-ghost-trigger prompt-model-trigger"
          aria-label={triggerAriaLabel ?? t("composer.modelPicker.defaultAria")}
          disabled={!canOpen}
        >
          <span className="prompt-model-name">
            {providerName} · {modelName}
          </span>
          {effortTriggerText && (
            <span className="prompt-model-effort">{effortTriggerText}</span>
          )}
        </button>
      </Popover.Trigger>

      <Popover.Content
        align="end"
        side="top"
        sideOffset={8}
        className={
          activeView === "slider"
            ? "composer-effort-popover"
            : "composer-model-popover"
        }
      >
        {activeView === "slider" ? (
          <div className="effort-slider-panel">
            <div className="effort-slider-header">
              <div
                className="effort-slider-title"
                data-default={effectiveEffort === null || undefined}
              >
                {sliderHeading}
              </div>
              {(canSwitchModel && (models.length > 0 || allowProviderSwitch)) ||
              allModelsDisabled ? (
                <button
                  type="button"
                  className="effort-slider-model-btn"
                  aria-label={t("composer.modelPicker.switchModelAria", {
                    name: modelName,
                  })}
                  onClick={() => setPanelView("models")}
                >
                  <span>{modelName}</span>
                  <ChevronRight size={12} aria-hidden="true" />
                </button>
              ) : (
                <div className="effort-slider-model-static">{modelName}</div>
              )}
            </div>

            <div
              className="effort-slider-track"
              role="slider"
              tabIndex={0}
              aria-label={t("composer.modelPicker.effortAria")}
              aria-valuemin={0}
              aria-valuemax={Math.max(0, efforts.length - 1)}
              aria-valuenow={visualIndex}
              aria-valuetext={sliderHeading}
              data-default={effectiveEffort === null || undefined}
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerEnd}
              onPointerCancel={handleTrackPointerEnd}
              onKeyDown={handleTrackKeyDown}
            >
              <div
                className="effort-slider-fill"
                style={{ width: fillWidthCss(visualIndex, efforts.length) }}
              />
              {efforts.map((value, index) => {
                const isSelected = index === visualIndex;
                const isFilled =
                  effectiveEffort !== null && index < visualIndex;
                return (
                  <button
                    key={value}
                    type="button"
                    tabIndex={-1}
                    className="effort-slider-stop"
                    style={{ left: stopOffsetCss(index, efforts.length) }}
                    aria-label={effortLabels[value]}
                    aria-pressed={effectiveEffort === value}
                    data-active={isSelected || undefined}
                    data-filled={isFilled || undefined}
                    onClick={() => {
                      if (suppressStopClickRef.current) {
                        suppressStopClickRef.current = false;
                        return;
                      }
                      onSelectEffort(value);
                    }}
                  >
                    <span className="effort-slider-dot" aria-hidden="true" />
                  </button>
                );
              })}
              <span
                className="effort-slider-thumb"
                style={{ left: stopOffsetCss(visualIndex, efforts.length) }}
                aria-hidden="true"
              />
            </div>
          </div>
        ) : (
          <div className="composer-model-panel">
            {supportsEffort && (
              <div className="composer-model-back-row">
                <button
                  type="button"
                  className="composer-model-back"
                  onClick={() => setPanelView("slider")}
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                  <span>{t("composer.modelPicker.backToEffort")}</span>
                </button>
              </div>
            )}

            {allowProviderSwitch &&
              providers.length > 0 &&
              (() => {
                const localProviders = providers.filter(
                  (choice) => !choice.id.startsWith("ssh:"),
                );
                const remoteProviders = providers.filter((choice) =>
                  choice.id.startsWith("ssh:"),
                );
                const renderProviderOption = (choice: ProviderInfo) => {
                  const reason = providerUnavailable(choice);
                  const label = providerLabel(choice);
                  const active = choice.id === provider?.id;
                  const isRemote = choice.id.startsWith("ssh:");
                  const btn = (
                    <button
                      type="button"
                      key={choice.id}
                      className="composer-model-option"
                      aria-pressed={active}
                      aria-disabled={Boolean(reason) || disabled}
                      aria-label={
                        reason
                          ? t("composer.modelPicker.unavailableAria", {
                              label,
                              reason,
                            })
                          : label
                      }
                      onClick={() => {
                        if (disabled || reason || active) return;
                        onSelectProvider?.(choice.id);
                      }}
                    >
                      <ProviderDot
                        provider={choice.id}
                        muted={Boolean(reason)}
                      />
                      {isRemote && (
                        <Server
                          size={12}
                          className="composer-option-muted"
                          aria-hidden="true"
                        />
                      )}
                      <span>{label}</span>
                      {reason ? (
                        <small className="composer-option-muted">
                          {choice.status === "notLoggedIn"
                            ? t("status.provider.notLoggedIn")
                            : choice.status === "notInstalled"
                              ? t("status.provider.notInstalled")
                              : t("status.provider.unavailable")}
                        </small>
                      ) : (
                        active && (
                          <Check
                            size={13}
                            className="prompt-menu-check"
                            aria-hidden="true"
                          />
                        )
                      )}
                    </button>
                  );
                  return reason ? (
                    <Tooltip key={choice.id} content={reason} side="left">
                      {btn}
                    </Tooltip>
                  ) : (
                    btn
                  );
                };

                if (localProviders.length > 0 && remoteProviders.length > 0) {
                  return (
                    <>
                      <div className="composer-model-section">
                        <div className="composer-model-section-title">
                          {t("composer.modelPicker.localProviders")}
                        </div>
                        <div className="composer-provider-list">
                          {localProviders.map(renderProviderOption)}
                        </div>
                      </div>
                      <div className="composer-model-section">
                        <div className="composer-model-section-title">
                          {t("composer.modelPicker.remoteProviders")}
                        </div>
                        <div className="composer-provider-list">
                          {remoteProviders.map(renderProviderOption)}
                        </div>
                      </div>
                    </>
                  );
                }

                return (
                  <div className="composer-model-section">
                    <div className="composer-model-section-title">Provider</div>
                    <div className="composer-provider-list">
                      {providers.map(renderProviderOption)}
                    </div>
                  </div>
                );
              })()}

            {models.length > 0 ? (
              <div className="composer-model-section">
                <div className="composer-model-section-title">
                  {allowProviderSwitch
                    ? t("composer.modelPicker.model")
                    : t("composer.modelPicker.providerModels", {
                        provider: providerName,
                      })}
                </div>
                {isCurrentModelDisabled && (
                  <div className="branch-picker-worktree-hint" role="status">
                    {t("composer.modelPicker.currentDisabledHint", {
                      name: modelName,
                    })}
                  </div>
                )}
                <div className="composer-model-list">
                  {models.map((item) => {
                    const active =
                      item.id === (selectedModel?.id ?? selectedModelId);
                    return (
                      <button
                        type="button"
                        key={item.id}
                        className="composer-model-option"
                        aria-pressed={active}
                        onClick={() => {
                          onSelectModel(item);
                          if (item.efforts.length > 0) {
                            setPanelView("slider");
                          } else {
                            setOpen(false);
                          }
                        }}
                      >
                        <span>{item.displayName}</span>
                        {active && (
                          <Check
                            size={13}
                            className="prompt-menu-check"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              allModelsDisabled && (
                <div className="composer-model-section">
                  <div className="composer-model-section-title">
                    {allowProviderSwitch
                      ? t("composer.modelPicker.model")
                      : t("composer.modelPicker.providerModels", {
                          provider: providerName,
                        })}
                  </div>
                  <div className="branch-picker-worktree-hint" role="status">
                    {t("composer.modelPicker.allDisabledHint")}
                  </div>
                  <button
                    type="button"
                    className="composer-model-option"
                    onClick={() => {
                      setOpen(false);
                      useUiStore.getState().openSettings("providers");
                    }}
                  >
                    <Settings size={13} aria-hidden="true" />
                    <span>{t("composer.modelPicker.goToSettings")}</span>
                  </button>
                </div>
              )
            )}
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
