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
  Clock3,
  Monitor,
  RotateCcw,
  Search,
  Server,
  Settings,
  Star,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Popover, ProviderDot, Tooltip } from "../../components/ui";
import { useT } from "../../i18n";
import {
  getPreviousModelId,
  getRememberedModelEffort,
  recordRecentModel,
  rememberModelEffort,
  toggleFavoriteModel,
  useProviderModelPrefs,
} from "../../stores/model-prefs";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "./model-picker.css";
import {
  effortLabels,
  getCachedProviderModels,
  providerLabel,
  providerUnavailable,
} from "./options";

const emptyDisabledModels: readonly string[] = [];
const MODEL_SEARCH_THRESHOLD = 8;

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

function extractVendorInfo(model: ModelInfo): {
  vendor: string | null;
  shortName: string;
} {
  const displayName = model.displayName.trim();
  const slashSep = displayName.indexOf(" / ");
  if (slashSep > 0) {
    const vendor = displayName.slice(0, slashSep).trim();
    const rest = displayName.slice(slashSep + 3).trim();
    if (vendor) {
      return {
        vendor,
        shortName: rest || displayName,
      };
    }
  }

  const idSlash = model.id.indexOf("/");
  if (idSlash > 0) {
    const vendor = model.id.slice(0, idSlash).trim();
    if (vendor) {
      const dotSuffix = ` · ${vendor}`;
      const shortName = displayName
        .toLowerCase()
        .endsWith(dotSuffix.toLowerCase())
        ? displayName.slice(0, displayName.length - dotSuffix.length).trim() ||
          displayName
        : displayName;
      return { vendor, shortName };
    }
  }

  return { vendor: null, shortName: displayName };
}

function formatContextWindowHint(model: ModelInfo): string | null {
  const candidate = (model as ModelInfo & { contextWindow?: unknown })
    .contextWindow;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    return null;
  }
  if (candidate <= 0) return null;
  if (candidate >= 1_000_000) {
    const millions = Number((candidate / 1_000_000).toFixed(1));
    return `${millions}M`;
  }
  if (candidate >= 1_000) {
    return `${Math.round(candidate / 1_000)}K`;
  }
  return `${Math.round(candidate)}`;
}

function matchesModelQuery(
  model: ModelInfo,
  vendor: string | null,
  query: string,
): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack =
    `${model.displayName} ${model.id} ${vendor ?? ""}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function groupModelsByVendor(
  items: readonly ModelInfo[],
  fallbackLabel: string,
): Array<{ key: string; label: string; models: ModelInfo[] }> {
  const groups: Array<{ key: string; label: string; models: ModelInfo[] }> = [];
  const indexByKey = new Map<string, number>();

  for (const item of items) {
    const { vendor } = extractVendorInfo(item);
    const label = vendor ?? fallbackLabel;
    const key = label.toLowerCase();
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      groups[existingIdx].models.push(item);
    } else {
      indexByKey.set(key, groups.length);
      groups.push({ key, label, models: [item] });
    }
  }

  return groups;
}

interface ProviderEnvGroup {
  key: string;
  label: string;
  isRemote: boolean;
  providers: ProviderInfo[];
}

function providerEnvKey(providerId: string | null | undefined): string {
  if (!providerId) return "local";
  const remote = parseRemoteProviderId(providerId);
  return remote ? `ssh:${remote.hostId}` : "local";
}

function hostDisplayLabel(
  hostId: string,
  choiceDisplayName: string,
  hostNamesById: ReadonlyMap<string, string>,
): string {
  const configured = hostNamesById.get(hostId)?.trim();
  if (configured) return configured;
  const sep = choiceDisplayName.lastIndexOf(" · ");
  if (sep > 0) {
    const suffix = choiceDisplayName.slice(sep + 3).trim();
    if (suffix) return suffix;
  }
  return hostId;
}

function stripHostSuffix(
  fullLabel: string,
  hostLabel: string,
  hostId: string,
): string {
  for (const suffix of [hostLabel, hostId]) {
    const token = ` · ${suffix}`;
    if (suffix && fullLabel.endsWith(token)) {
      const trimmed = fullLabel
        .slice(0, fullLabel.length - token.length)
        .trim();
      if (trimmed) return trimmed;
    }
  }
  return fullLabel;
}

/**
 * Shared Codex-style model + reasoning effort picker for both New Chat and existing tasks.
 * Opens to the segmented effort slider when the current model supports efforts, or to the
 * enhanced model list view (search, favorites, recent, vendor groups, switch-back) otherwise.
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
  const [searchQuery, setSearchQuery] = useState("");
  const [envTab, setEnvTab] = useState<string>(() =>
    providerEnvKey(provider?.id ?? providerFallbackId),
  );
  const sshHosts = useSshHostsStore((state) => state.hosts);
  const draggingRef = useRef(false);
  const lastDragIndexRef = useRef<number | null>(null);
  const suppressStopClickRef = useRef(false);
  const pendingRestoreRef = useRef<{
    providerId: string;
    modelId: string;
    effort: Effort;
    sawDisabled: boolean;
  } | null>(null);

  const providerId = provider?.id ?? providerFallbackId;
  const modelPrefs = useProviderModelPrefs(providerId);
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

  const activeModelId = selectedModel?.id ?? selectedModelId ?? null;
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

  useEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending) return;
    if ((providerId ?? "") !== pending.providerId) {
      pendingRestoreRef.current = null;
      return;
    }
    if (disabled) {
      pending.sawDisabled = true;
      return;
    }
    if (selectedModelId === pending.modelId) {
      pendingRestoreRef.current = null;
      if (
        efforts.includes(pending.effort) &&
        effectiveEffort !== pending.effort
      ) {
        onSelectEffort(pending.effort);
      }
      return;
    }
    if (pending.sawDisabled) {
      pendingRestoreRef.current = null;
    }
  }, [
    disabled,
    efforts,
    effectiveEffort,
    onSelectEffort,
    providerId,
    selectedModelId,
  ]);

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

  const activeEnvKeyForProvider = providerEnvKey(providerId);

  useEffect(() => {
    setEnvTab(activeEnvKeyForProvider);
  }, [activeEnvKeyForProvider]);

  const providerEnvironments = useMemo<ProviderEnvGroup[]>(() => {
    if (!allowProviderSwitch || providers.length === 0) return [];
    const hostNamesById = new Map(
      sshHosts.map((host) => [host.id, host.name.trim() || host.host]),
    );
    const localProviders: ProviderInfo[] = [];
    const remoteByHost = new Map<
      string,
      { label: string; providers: ProviderInfo[] }
    >();

    for (const choice of providers) {
      const remote = parseRemoteProviderId(choice.id);
      if (!remote) {
        localProviders.push(choice);
        continue;
      }
      const existing = remoteByHost.get(remote.hostId);
      if (existing) {
        existing.providers.push(choice);
      } else {
        remoteByHost.set(remote.hostId, {
          label: hostDisplayLabel(
            remote.hostId,
            choice.displayName,
            hostNamesById,
          ),
          providers: [choice],
        });
      }
    }

    const groups: ProviderEnvGroup[] = [];
    if (localProviders.length > 0) {
      groups.push({
        key: "local",
        label: t("composer.modelPicker.envLocal"),
        isRemote: false,
        providers: localProviders,
      });
    }
    for (const [hostId, entry] of remoteByHost) {
      groups.push({
        key: `ssh:${hostId}`,
        label: entry.label,
        isRemote: true,
        providers: entry.providers,
      });
    }
    return groups;
  }, [allowProviderSwitch, providers, sshHosts, t]);

  function handleOpenChange(nextOpen: boolean) {
    if (nextOpen) {
      setPanelView(supportsEffort ? "slider" : "models");
      setEnvTab(activeEnvKeyForProvider);
    } else {
      setSearchQuery("");
    }
    setOpen(nextOpen);
  }

  function handleSelectEffortWithMemory(nextEffort: Effort | null) {
    pendingRestoreRef.current = null;
    if (providerId && activeModelId) {
      rememberModelEffort(providerId, activeModelId, nextEffort);
    }
    onSelectEffort(nextEffort);
  }

  function handleModelPick(item: ModelInfo) {
    pendingRestoreRef.current = null;
    const remembered = providerId
      ? getRememberedModelEffort(providerId, item.id, item.efforts)
      : null;

    if (providerId) {
      recordRecentModel(providerId, item.id, activeModelId);
    }
    setSearchQuery("");
    onSelectModel(item);

    if (remembered !== null && remembered !== effectiveEffort) {
      if (allowProviderSwitch) {
        onSelectEffort(remembered);
      } else {
        pendingRestoreRef.current = {
          providerId: providerId ?? "",
          modelId: item.id,
          effort: remembered,
          sawDisabled: false,
        };
      }
    }

    if (item.efforts.length > 0) {
      setPanelView("slider");
    } else {
      setOpen(false);
    }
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
    handleSelectEffortWithMemory(nextEffort);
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

  const modelById = useMemo(
    () => new Map(models.map((item) => [item.id, item])),
    [models],
  );
  const availableModelIds = useMemo(
    () => models.map((item) => item.id),
    [models],
  );
  const vendorGroupingEnabled = useMemo(() => {
    const vendors = new Set<string>();
    for (const item of models) {
      const { vendor } = extractVendorInfo(item);
      if (vendor) vendors.add(vendor.toLowerCase());
      if (vendors.size >= 2) return true;
    }
    return false;
  }, [models]);

  const previousModel = useMemo(() => {
    if (!canSwitchModel || !providerId) return null;
    const prevId = getPreviousModelId(
      providerId,
      activeModelId,
      availableModelIds,
    );
    return prevId ? (modelById.get(prevId) ?? null) : null;
  }, [canSwitchModel, providerId, activeModelId, availableModelIds, modelById]);

  const favoriteSet = useMemo(
    () => new Set(modelPrefs.favorites),
    [modelPrefs.favorites],
  );

  const favoriteModels = useMemo(
    () =>
      modelPrefs.favorites
        .map((id) => modelById.get(id))
        .filter((item): item is ModelInfo => Boolean(item)),
    [modelPrefs.favorites, modelById],
  );

  const recentOnlyModels = useMemo(
    () =>
      modelPrefs.recent
        .filter((id) => !favoriteSet.has(id))
        .map((id) => modelById.get(id))
        .filter((item): item is ModelInfo => Boolean(item)),
    [modelPrefs.recent, favoriteSet, modelById],
  );

  const remainingModels = useMemo(() => {
    if (favoriteModels.length === 0 && recentOnlyModels.length === 0) {
      return models;
    }
    const pinnedIds = new Set<string>();
    for (const item of favoriteModels) pinnedIds.add(item.id);
    for (const item of recentOnlyModels) pinnedIds.add(item.id);
    return models.filter((item) => !pinnedIds.has(item.id));
  }, [models, favoriteModels, recentOnlyModels]);

  const showSearch = models.length >= MODEL_SEARCH_THRESHOLD;
  const trimmedSearch = showSearch ? searchQuery.trim() : "";

  const filteredModels = useMemo(() => {
    if (!trimmedSearch) return models;
    return models.filter((item) =>
      matchesModelQuery(item, extractVendorInfo(item).vendor, trimmedSearch),
    );
  }, [models, trimmedSearch]);

  const otherVendorLabel = t("composer.modelPicker.otherVendor");

  const renderModelRow = (item: ModelInfo, useShortVendorLabel: boolean) => {
    const active = item.id === activeModelId;
    const isFavorite = favoriteSet.has(item.id);
    const visualLabel = useShortVendorLabel
      ? extractVendorInfo(item).shortName
      : item.displayName;
    const contextHint = formatContextWindowHint(item);
    const tierList = item.efforts.map((tier) => effortLabels[tier]).join(" / ");

    return (
      <div key={item.id} className="model-picker-row">
        <button
          type="button"
          className="composer-model-option"
          aria-pressed={active}
          aria-label={item.displayName}
          title={item.displayName}
          onClick={() => handleModelPick(item)}
        >
          <span className="model-picker-option-label">{visualLabel}</span>
          {(item.efforts.length > 0 || contextHint) && (
            <span className="model-picker-cap-tags" aria-hidden="true">
              {item.efforts.length > 0 && (
                <span
                  className="model-picker-cap-tag"
                  title={t("composer.modelPicker.reasoningTitle", {
                    tiers: tierList,
                  })}
                >
                  {t("composer.modelPicker.reasoningTag", {
                    count: item.efforts.length,
                  })}
                </span>
              )}
              {contextHint && (
                <span className="model-picker-cap-tag">
                  {t("composer.modelPicker.contextWindowTag", {
                    size: contextHint,
                  })}
                </span>
              )}
            </span>
          )}
          {active && (
            <Check size={13} className="prompt-menu-check" aria-hidden="true" />
          )}
        </button>
        {providerId && (
          <button
            type="button"
            className="model-picker-star-btn"
            aria-pressed={isFavorite}
            aria-label={
              isFavorite
                ? t("composer.modelPicker.favoriteRemoveAria", {
                    name: item.displayName,
                  })
                : t("composer.modelPicker.favoriteAddAria", {
                    name: item.displayName,
                  })
            }
            onClick={(event) => {
              event.stopPropagation();
              toggleFavoriteModel(providerId, item.id);
            }}
          >
            <Star
              size={12}
              fill={isFavorite ? "currentColor" : "none"}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
    );
  };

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
                      handleSelectEffortWithMemory(value);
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
            {(supportsEffort || previousModel) && (
              <div className="model-picker-header-bar">
                {supportsEffort && (
                  <button
                    type="button"
                    className="composer-model-back"
                    onClick={() => setPanelView("slider")}
                  >
                    <ChevronLeft size={13} aria-hidden="true" />
                    <span>{t("composer.modelPicker.backToEffort")}</span>
                  </button>
                )}
                {previousModel && (
                  <button
                    type="button"
                    className="model-picker-quick-prev"
                    disabled={disabled}
                    title={t("composer.modelPicker.switchBack", {
                      name: previousModel.displayName,
                    })}
                    onClick={() => handleModelPick(previousModel)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span className="model-picker-quick-prev-label">
                      {t("composer.modelPicker.switchBack", {
                        name: previousModel.displayName,
                      })}
                    </span>
                  </button>
                )}
              </div>
            )}

            {allowProviderSwitch &&
              providerEnvironments.length > 0 &&
              (() => {
                const showEnvTabs = providerEnvironments.length > 1;
                const activeGroup =
                  providerEnvironments.find((group) => group.key === envTab) ??
                  providerEnvironments[0];

                const renderProviderOption = (
                  choice: ProviderInfo,
                  group: ProviderEnvGroup,
                ) => {
                  const reason = providerUnavailable(choice);
                  const fullLabel = providerLabel(choice);
                  const remote = parseRemoteProviderId(choice.id);
                  const displayLabel =
                    showEnvTabs && remote
                      ? stripHostSuffix(fullLabel, group.label, remote.hostId)
                      : fullLabel;
                  const active = choice.id === provider?.id;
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
                              label: fullLabel,
                              reason,
                            })
                          : fullLabel
                      }
                      title={fullLabel}
                      onClick={() => {
                        if (disabled || reason || active) return;
                        setSearchQuery("");
                        onSelectProvider?.(choice.id);
                      }}
                    >
                      <ProviderDot
                        provider={choice.id}
                        muted={Boolean(reason)}
                      />
                      {remote && !showEnvTabs && (
                        <Server
                          size={12}
                          className="model-picker-provider-icon"
                          aria-hidden="true"
                        />
                      )}
                      <span className="model-picker-option-label">
                        {displayLabel}
                      </span>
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

                return (
                  <div className="composer-model-section composer-model-section--providers">
                    {showEnvTabs ? (
                      <div
                        className="model-picker-env-tabs"
                        role="tablist"
                        aria-label={t("composer.modelPicker.envTabsAria")}
                      >
                        {providerEnvironments.map((group) => {
                          const selected = group.key === activeGroup.key;
                          const ownsActiveProvider =
                            group.key === activeEnvKeyForProvider;
                          return (
                            <button
                              key={group.key}
                              type="button"
                              role="tab"
                              className="model-picker-env-tab"
                              aria-selected={selected}
                              data-has-active={ownsActiveProvider || undefined}
                              title={group.label}
                              onClick={() => setEnvTab(group.key)}
                            >
                              {group.isRemote ? (
                                <Server
                                  size={12}
                                  className="model-picker-env-tab-icon"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Monitor
                                  size={12}
                                  className="model-picker-env-tab-icon"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="model-picker-env-tab-label">
                                {group.label}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="composer-model-section-title">
                        {activeGroup.isRemote
                          ? `${t("composer.modelPicker.remoteProviders")} · ${activeGroup.label}`
                          : "Provider"}
                      </div>
                    )}
                    {showEnvTabs ? (
                      <div
                        className="composer-provider-list"
                        role="tabpanel"
                        aria-label={activeGroup.label}
                      >
                        {activeGroup.providers.map((choice) =>
                          renderProviderOption(choice, activeGroup),
                        )}
                      </div>
                    ) : (
                      <div className="composer-provider-list">
                        {activeGroup.providers.map((choice) =>
                          renderProviderOption(choice, activeGroup),
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

            {models.length > 0 ? (
              <div className="composer-model-section composer-model-section--models">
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
                {showSearch && (
                  <div className="model-picker-search-row">
                    <Search
                      size={13}
                      className="model-picker-search-icon"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      className="model-picker-search-input"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder={t("composer.modelPicker.searchPlaceholder")}
                      aria-label={t("composer.modelPicker.searchAria")}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="model-picker-search-clear"
                        aria-label={t("composer.modelPicker.clearSearchAria")}
                        onClick={() => setSearchQuery("")}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}

                <div className="model-picker-scroll">
                  {trimmedSearch ? (
                    filteredModels.length === 0 ? (
                      <div className="model-picker-empty" role="status">
                        {t("composer.modelPicker.searchEmpty")}
                      </div>
                    ) : vendorGroupingEnabled ? (
                      groupModelsByVendor(filteredModels, otherVendorLabel).map(
                        (group) => (
                          <div key={group.key} className="model-picker-group">
                            <div className="model-picker-group-header">
                              <span>{group.label}</span>
                              <span className="model-picker-group-count">
                                {group.models.length}
                              </span>
                            </div>
                            {group.models.map((item) =>
                              renderModelRow(item, true),
                            )}
                          </div>
                        ),
                      )
                    ) : (
                      <div className="model-picker-group">
                        {filteredModels.map((item) =>
                          renderModelRow(item, false),
                        )}
                      </div>
                    )
                  ) : (
                    <>
                      {favoriteModels.length > 0 && (
                        <div className="model-picker-group">
                          <div className="model-picker-group-header">
                            <Star size={11} aria-hidden="true" />
                            <span>{t("composer.modelPicker.favorites")}</span>
                          </div>
                          {favoriteModels.map((item) =>
                            renderModelRow(item, false),
                          )}
                        </div>
                      )}

                      {recentOnlyModels.length > 0 && (
                        <div className="model-picker-group">
                          <div className="model-picker-group-header">
                            <Clock3 size={11} aria-hidden="true" />
                            <span>{t("composer.modelPicker.recent")}</span>
                          </div>
                          {recentOnlyModels.map((item) =>
                            renderModelRow(item, false),
                          )}
                        </div>
                      )}

                      {remainingModels.length > 0 &&
                        (vendorGroupingEnabled ? (
                          groupModelsByVendor(
                            remainingModels,
                            otherVendorLabel,
                          ).map((group) => (
                            <div key={group.key} className="model-picker-group">
                              <div className="model-picker-group-header">
                                <span>{group.label}</span>
                                <span className="model-picker-group-count">
                                  {group.models.length}
                                </span>
                              </div>
                              {group.models.map((item) =>
                                renderModelRow(item, true),
                              )}
                            </div>
                          ))
                        ) : (
                          <div className="model-picker-group">
                            {(favoriteModels.length > 0 ||
                              recentOnlyModels.length > 0) && (
                              <div className="model-picker-group-header">
                                <span>
                                  {t("composer.modelPicker.allModels")}
                                </span>
                              </div>
                            )}
                            {remainingModels.map((item) =>
                              renderModelRow(item, false),
                            )}
                          </div>
                        ))}
                    </>
                  )}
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
