import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Code2,
  Copy,
  ExternalLink,
  Globe,
  Info,
  Maximize2,
  Monitor,
  MousePointerClick,
  Plus,
  RotateCw,
  ShieldAlert,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Button,
  EmptyState,
  IconButton,
  Tooltip,
  toast,
} from "../../components/ui";
import { type MessageKey, useI18n } from "../../i18n";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useTranscriptItems } from "../../stores/transcript";
import {
  type RightPanelPayload,
  useSelectedTask,
  useUiStore,
} from "../../stores/ui";
import {
  appendPickedElementToDraft,
  attachSameOriginPicker,
  PICKED_STYLE_KEYS,
  type PickedElementInfo,
  type PickedElementPreviewImage,
} from "./element-picker";
import {
  getAccessibleSameOriginDocument,
  getBridgeScriptSnippet,
  getViteBridgePluginSnippet,
  type InspectorChannelStatus,
  postBridgeCommand,
  validateBridgeMessageEvent,
} from "./inspector-bridge";
import {
  extractLocalPreviewUrls,
  formatPreviewChipLabel,
  getRememberedPreviewUrl,
  getTaskPreviewHistory,
  normalizePreviewUrl,
  openExternalPreviewUrl,
  PREVIEW_IFRAME_SANDBOX,
  type PreviewUrlErrorCode,
  rememberPreviewUrl,
  setTaskPreviewHistory,
} from "./url";
import "./preview.css";

export type PreviewViewportPreset = "auto" | "desktop" | "tablet" | "mobile";

export interface ViewportPresetConfig {
  id: PreviewViewportPreset;
  width: number | null;
  height: number | null;
  labelKey: MessageKey;
  shortLabel: string;
}

export const PREVIEW_VIEWPORT_PRESETS: readonly ViewportPresetConfig[] = [
  {
    id: "auto",
    width: null,
    height: null,
    labelKey: "preview.viewport.auto",
    shortLabel: "100%",
  },
  {
    id: "desktop",
    width: 1280,
    height: 800,
    labelKey: "preview.viewport.desktop",
    shortLabel: "1280",
  },
  {
    id: "tablet",
    width: 768,
    height: 1024,
    labelKey: "preview.viewport.tablet",
    shortLabel: "768",
  },
  {
    id: "mobile",
    width: 390,
    height: 844,
    labelKey: "preview.viewport.mobile",
    shortLabel: "390",
  },
] as const;

export interface ViewportFrameMetrics {
  preset: PreviewViewportPreset;
  logicalWidth: number | null;
  logicalHeight: number | null;
  scale: number;
  displayWidth: number | null;
  displayHeight: number | null;
}

interface PreviewNavState {
  taskId: string | null;
  entries: string[];
  index: number;
  reloadKey: number;
}

interface UrlValidationError {
  code: PreviewUrlErrorCode;
  protocol?: string;
}

const MAX_HISTORY_ENTRIES = 50;
const STAGE_PADDING = 24;
const MIN_VIEWPORT_SCALE = 0.2;

/** Computes logical and scaled layout dimensions for the active viewport preset. */
export function computeViewportFrameMetrics(
  preset: PreviewViewportPreset,
  stageWidth: number,
  stageHeight: number,
): ViewportFrameMetrics {
  const config =
    PREVIEW_VIEWPORT_PRESETS.find((item) => item.id === preset) ??
    PREVIEW_VIEWPORT_PRESETS[0];

  if (config.width === null || config.height === null) {
    return {
      preset: "auto",
      logicalWidth: null,
      logicalHeight: null,
      scale: 1,
      displayWidth: null,
      displayHeight: null,
    };
  }

  const innerW = Math.max(0, stageWidth - STAGE_PADDING);
  const innerH = Math.max(0, stageHeight - STAGE_PADDING);
  const scale =
    innerW > 0 && config.width > innerW
      ? Math.max(MIN_VIEWPORT_SCALE, Math.min(1, innerW / config.width))
      : 1;
  const logicalHeight =
    innerH > 0
      ? Math.max(config.height, Math.floor(innerH / scale))
      : config.height;

  return {
    preset,
    logicalWidth: config.width,
    logicalHeight,
    scale,
    displayWidth: Math.round(config.width * scale),
    displayHeight: Math.round(logicalHeight * scale),
  };
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

function renderViewportIcon(preset: PreviewViewportPreset) {
  switch (preset) {
    case "auto":
      return <Maximize2 size={13} aria-hidden="true" />;
    case "desktop":
      return <Monitor size={13} aria-hidden="true" />;
    case "tablet":
      return <Tablet size={13} aria-hidden="true" />;
    case "mobile":
      return <Smartphone size={13} aria-hidden="true" />;
  }
}

function buildRestoredNavState(
  taskId: string | null,
  workspaceId: string | null,
): PreviewNavState {
  const savedHistory = getTaskPreviewHistory(taskId);
  if (savedHistory && savedHistory.entries.length > 0) {
    return {
      taskId,
      entries: savedHistory.entries,
      index: savedHistory.index,
      reloadKey: 0,
    };
  }
  const remembered = getRememberedPreviewUrl(taskId, workspaceId);
  if (remembered) {
    return {
      taskId,
      entries: [remembered],
      index: 0,
      reloadKey: 0,
    };
  }
  return {
    taskId,
    entries: [],
    index: -1,
    reloadKey: 0,
  };
}

/** Right-panel Preview tab: lightweight sandboxed browser preview with viewport presets and transcript server discovery. */
export function PreviewPanel() {
  const { t: tr } = useI18n();
  const task = useSelectedTask();
  const taskId = task?.id ?? null;
  const workspaceId = task?.workspaceId ?? null;
  const rightPanelPayload = useUiStore((state) => state.rightPanelPayload);
  const transcriptItems = useTranscriptItems(taskId);

  const errorId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const handledPayloadRef = useRef<RightPanelPayload | undefined>(undefined);
  const prevTaskKeyRef = useRef(`${taskId ?? ""}:${workspaceId ?? ""}`);

  const [navState, setNavState] = useState<PreviewNavState>(() =>
    buildRestoredNavState(taskId, workspaceId),
  );
  const [draftUrl, setDraftUrl] = useState(() =>
    navState.index >= 0 ? navState.entries[navState.index] : "",
  );
  const [urlError, setUrlError] = useState<UrlValidationError | null>(null);
  const [viewport, setViewport] = useState<PreviewViewportPreset>("auto");
  const [loading, setLoading] = useState(() => navState.index >= 0);
  const [loadError, setLoadError] = useState(false);
  const [dismissedNoticeUrl, setDismissedNoticeUrl] = useState<string | null>(
    null,
  );
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [pickerActive, setPickerActive] = useState(false);
  const [sameOriginReady, setSameOriginReady] = useState(false);
  const [bridgeConnectedUrl, setBridgeConnectedUrl] = useState<string | null>(
    null,
  );
  const [pickedElement, setPickedElement] = useState<PickedElementInfo | null>(
    null,
  );
  const [pickedNote, setPickedNote] = useState("");
  const pickerActiveRef = useRef(pickerActive);
  pickerActiveRef.current = pickerActive;

  const currentUrl =
    navState.taskId === taskId &&
    navState.index >= 0 &&
    navState.index < navState.entries.length
      ? navState.entries[navState.index]
      : null;

  const currentNormalized = useMemo(
    () => (currentUrl ? normalizePreviewUrl(currentUrl) : null),
    [currentUrl],
  );
  const isLocalUrl = Boolean(
    currentNormalized?.ok && currentNormalized.isLocal,
  );
  const isExternalSite = Boolean(
    currentNormalized?.ok && !currentNormalized.isLocal,
  );
  const canUsePicker = Boolean(currentUrl && isLocalUrl);
  const showEmbedNotice =
    Boolean(currentUrl) && isExternalSite && dismissedNoticeUrl !== currentUrl;

  const channelStatus: InspectorChannelStatus = useMemo(() => {
    if (!currentUrl) return "idle";
    if (!isLocalUrl) return "disabled-external";
    if (sameOriginReady) return "same-origin";
    if (bridgeConnectedUrl === currentUrl) return "bridge-connected";
    return "cross-origin";
  }, [currentUrl, isLocalUrl, sameOriginReady, bridgeConnectedUrl]);

  const detectedUrls = useMemo(
    () => extractLocalPreviewUrls(transcriptItems),
    [transcriptItems],
  );

  const navigateTo = useCallback(
    (raw: string): boolean => {
      const normalized = normalizePreviewUrl(raw);
      if (!normalized.ok) {
        setUrlError({ code: normalized.error, protocol: normalized.protocol });
        return false;
      }

      setUrlError(null);
      setLoadError(false);
      setLoading(true);
      setDraftUrl(normalized.url);
      rememberPreviewUrl(taskId, workspaceId, normalized.url);

      setNavState((prev) => {
        const baseEntries = prev.taskId === taskId ? prev.entries : [];
        const baseIndex = prev.taskId === taskId ? prev.index : -1;
        const active =
          baseIndex >= 0 && baseIndex < baseEntries.length
            ? baseEntries[baseIndex]
            : null;
        if (active === normalized.url) {
          return {
            taskId,
            entries: baseEntries,
            index: baseIndex,
            reloadKey: prev.reloadKey + 1,
          };
        }
        const trimmed = baseEntries.slice(0, Math.max(0, baseIndex + 1));
        const combined = [...trimmed, normalized.url];
        const nextEntries =
          combined.length > MAX_HISTORY_ENTRIES
            ? combined.slice(combined.length - MAX_HISTORY_ENTRIES)
            : combined;
        return {
          taskId,
          entries: nextEntries,
          index: nextEntries.length - 1,
          reloadKey: prev.reloadKey,
        };
      });

      return true;
    },
    [taskId, workspaceId],
  );

  // Persist in-session history snapshot whenever the active task's history updates.
  useEffect(() => {
    if (navState.taskId !== taskId) return;
    setTaskPreviewHistory(taskId, navState.entries, navState.index);
  }, [taskId, navState.taskId, navState.entries, navState.index]);

  // Restore remembered URL / session history whenever the active task switches.
  useEffect(() => {
    const taskKey = `${taskId ?? ""}:${workspaceId ?? ""}`;
    if (prevTaskKeyRef.current === taskKey) {
      return;
    }
    prevTaskKeyRef.current = taskKey;
    const restored = buildRestoredNavState(taskId, workspaceId);
    setNavState(restored);
    const activeUrl =
      restored.index >= 0 ? restored.entries[restored.index] : "";
    setDraftUrl(activeUrl);
    setUrlError(null);
    setLoadError(false);
    setDismissedNoticeUrl(null);
    setLoading(Boolean(activeUrl));
    setPickerActive(false);
    setSameOriginReady(false);
    setBridgeConnectedUrl(null);
    setPickedElement(null);
    setPickedNote("");
  }, [taskId, workspaceId]);

  // React to explicit openRightPanel("preview", { url }) requests.
  useEffect(() => {
    if (!rightPanelPayload || rightPanelPayload === handledPayloadRef.current) {
      return;
    }
    if (!rightPanelPayload.url) return;
    handledPayloadRef.current = rightPanelPayload;
    navigateTo(rightPanelPayload.url);
  }, [rightPanelPayload, navigateTo]);

  // Measure the preview stage so fixed presets (desktop/tablet/mobile) scale cleanly inside narrow panels.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const updateSize = () => {
      const rect = stage.getBoundingClientRect();
      const width = Math.round(rect.width || stage.clientWidth || 0);
      const height = Math.round(rect.height || stage.clientHeight || 0);
      setStageSize((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height },
      );
    };

    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // Attach native error listener on iframe (React does not delegate error events on iframes).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach when reloadKey remounts the iframe element.
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !currentUrl) return;
    const handleIframeError = () => {
      setLoading(false);
      setLoadError(true);
    };
    iframe.addEventListener("error", handleIframeError);
    return () => {
      iframe.removeEventListener("error", handleIframeError);
    };
  }, [currentUrl, navState.reloadKey]);

  const probeInspectorChannel = useCallback(() => {
    if (!currentUrl || !isLocalUrl) {
      setSameOriginReady(false);
      return;
    }
    const doc = getAccessibleSameOriginDocument(iframeRef.current, currentUrl);
    if (doc) {
      setSameOriginReady(true);
    } else {
      setSameOriginReady(false);
      postBridgeCommand(iframeRef.current, currentUrl, "ping");
    }
  }, [currentUrl, isLocalUrl]);

  // Reset picker state and re-probe channel when the navigated page or reloadKey changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally reset on reloadKey changes too.
  useEffect(() => {
    setPickerActive(false);
    setBridgeConnectedUrl(null);
    setPickedElement(null);
    setPickedNote("");
    probeInspectorChannel();
  }, [currentUrl, isLocalUrl, navState.reloadKey, probeInspectorChannel]);

  // Listen for strictly validated postMessage events from local dev page bridge scripts.
  useEffect(() => {
    if (!currentUrl || !isLocalUrl) return;

    const handleBridgeMessage = (event: MessageEvent) => {
      const checked = validateBridgeMessageEvent(event, {
        expectedSource: iframeRef.current?.contentWindow ?? null,
        expectedUrl: currentUrl,
      });
      if (!checked.ok) return;

      if (checked.message.type === "ready") {
        setBridgeConnectedUrl(currentUrl);
        if (pickerActiveRef.current) {
          postBridgeCommand(iframeRef.current, currentUrl, "start");
        }
        return;
      }

      if (checked.message.type === "cancelled") {
        setPickerActive(false);
        return;
      }

      if (checked.message.type === "picked") {
        setBridgeConnectedUrl(currentUrl);
        setPickerActive(false);
        setPickedElement(checked.message.payload);
        setPickedNote("");
      }
    };

    window.addEventListener("message", handleBridgeMessage);
    return () => {
      window.removeEventListener("message", handleBridgeMessage);
    };
  }, [currentUrl, isLocalUrl]);

  // Manage active element picking across same-origin direct mode and cross-origin postMessage bridge.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rebind when reloadKey remounts the iframe.
  useEffect(() => {
    if (!pickerActive) return;
    if (!currentUrl || !isLocalUrl) {
      setPickerActive(false);
      return;
    }

    const handleHostKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPickerActive(false);
      }
    };
    window.addEventListener("keydown", handleHostKeyDown, true);

    const doc = getAccessibleSameOriginDocument(iframeRef.current, currentUrl);
    if (doc) {
      setSameOriginReady(true);
      const detach = attachSameOriginPicker(doc, {
        pageUrl: currentUrl,
        onPick: (picked) => {
          setPickedElement(picked);
          setPickedNote("");
          setPickerActive(false);
        },
        onPreviewImage: (
          selector: string,
          previewImage: PickedElementPreviewImage,
        ) => {
          setPickedElement((prev) =>
            prev && prev.selector === selector
              ? { ...prev, previewImage }
              : prev,
          );
        },
        onCancel: () => {
          setPickerActive(false);
        },
      });
      return () => {
        detach();
        window.removeEventListener("keydown", handleHostKeyDown, true);
      };
    }

    postBridgeCommand(iframeRef.current, currentUrl, "start");
    return () => {
      postBridgeCommand(iframeRef.current, currentUrl, "stop");
      window.removeEventListener("keydown", handleHostKeyDown, true);
    };
  }, [pickerActive, currentUrl, isLocalUrl, navState.reloadKey]);

  const canGoBack = navState.taskId === taskId && navState.index > 0;
  const canGoForward =
    navState.taskId === taskId &&
    navState.index >= 0 &&
    navState.index < navState.entries.length - 1;

  const handleBack = () => {
    if (!canGoBack) return;
    const nextIndex = navState.index - 1;
    const nextUrl = navState.entries[nextIndex];
    setNavState((prev) => ({ ...prev, index: nextIndex }));
    setDraftUrl(nextUrl);
    setUrlError(null);
    setLoadError(false);
    setLoading(true);
    rememberPreviewUrl(taskId, workspaceId, nextUrl);
  };

  const handleForward = () => {
    if (!canGoForward) return;
    const nextIndex = navState.index + 1;
    const nextUrl = navState.entries[nextIndex];
    setNavState((prev) => ({ ...prev, index: nextIndex }));
    setDraftUrl(nextUrl);
    setUrlError(null);
    setLoadError(false);
    setLoading(true);
    rememberPreviewUrl(taskId, workspaceId, nextUrl);
  };

  const handleRefresh = () => {
    if (!currentUrl) return;
    setLoadError(false);
    setLoading(true);
    setNavState((prev) => ({ ...prev, reloadKey: prev.reloadKey + 1 }));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    navigateTo(draftUrl);
  };

  const handleCopyUrl = async () => {
    if (!currentUrl) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard");
      }
      await navigator.clipboard.writeText(currentUrl);
      toast(tr("preview.nav.copied"));
    } catch {
      toast(tr("common.copyFailed"), "error");
    }
  };

  const handleOpenExternal = async () => {
    if (!currentUrl) return;
    try {
      await openExternalPreviewUrl(currentUrl);
    } catch (err) {
      toast(
        tr("preview.nav.openExternalFailed", { error: errorMessage(err) }),
        "error",
      );
    }
  };

  const handleTogglePicker = () => {
    if (!canUsePicker || !currentUrl) return;
    if (pickerActive) {
      setPickerActive(false);
      return;
    }
    const doc = getAccessibleSameOriginDocument(iframeRef.current, currentUrl);
    if (doc) {
      setSameOriginReady(true);
    } else if (bridgeConnectedUrl !== currentUrl) {
      postBridgeCommand(iframeRef.current, currentUrl, "ping");
      toast(tr("preview.picker.crossOriginToast"));
    }
    setPickedElement(null);
    setPickedNote("");
    setPickerActive(true);
  };

  const handleCopyBridgeSnippet = async (kind: "script" | "vite") => {
    const snippet =
      kind === "script"
        ? getBridgeScriptSnippet()
        : getViteBridgePluginSnippet();
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard");
      }
      await navigator.clipboard.writeText(snippet);
      toast(
        tr(
          kind === "script"
            ? "preview.picker.scriptCopied"
            : "preview.picker.vitePluginCopied",
        ),
      );
    } catch {
      toast(tr("common.copyFailed"), "error");
    }
  };

  const handleAddToDraft = () => {
    if (!pickedElement || !taskId) return;
    const providerInfo = task?.provider
      ? useProvidersStore
          .getState()
          .providers.find((item) => item.id === task.provider)
      : undefined;
    const includeImage = providerInfo
      ? providerInfo.capabilities.images === true
      : true;

    let imageAttached = false;
    let imageSkippedByLimit = false;
    useDraftsStore.getState().update(taskId, (current) => {
      const appended = appendPickedElementToDraft(
        current,
        pickedElement,
        pickedNote,
        { includeImage },
      );
      imageAttached = appended.imageAttached;
      imageSkippedByLimit = appended.imageSkippedByLimit;
      return appended.draft;
    });

    if (imageSkippedByLimit) {
      toast(tr("preview.picker.addedImageLimitToast"));
    } else if (imageAttached) {
      toast(tr("preview.picker.addedWithImageToast"));
    } else {
      toast(tr("preview.picker.addedToast"));
    }
    setPickedElement(null);
    setPickedNote("");
    setPickerActive(false);
  };

  const handlePickedNoteKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setPickedElement(null);
      setPickedNote("");
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      handleAddToDraft();
    }
  };

  const pickerAriaLabel = !currentUrl
    ? tr("preview.picker.disabledEmpty")
    : !isLocalUrl
      ? tr("preview.picker.disabledExternal")
      : pickerActive
        ? tr("preview.picker.toggleActive")
        : tr("preview.picker.toggle");

  const pickerTooltip = !currentUrl
    ? tr("preview.picker.disabledEmpty")
    : !isLocalUrl
      ? tr("preview.picker.externalHint")
      : pickerActive
        ? tr("preview.picker.toggleActive")
        : tr("preview.picker.toggle");

  const channelStatusText = useMemo(() => {
    switch (channelStatus) {
      case "disabled-external":
        return tr("preview.picker.externalHint");
      case "same-origin":
        return tr(
          pickerActive
            ? "preview.picker.status.sameOriginPicking"
            : "preview.picker.status.sameOrigin",
        );
      case "bridge-connected":
        return tr(
          pickerActive
            ? "preview.picker.status.bridgePicking"
            : "preview.picker.status.bridgeConnected",
        );
      case "cross-origin":
        return tr(
          pickerActive
            ? "preview.picker.status.crossOriginPicking"
            : "preview.picker.status.crossOrigin",
        );
      default:
        return "";
    }
  }, [channelStatus, pickerActive, tr]);

  const pickedStyleChips = useMemo(() => {
    if (!pickedElement) return [];
    const chips: Array<{ key: string; value: string }> = [];
    for (const key of PICKED_STYLE_KEYS) {
      const value = pickedElement.computedStyles[key]?.trim();
      if (value) {
        chips.push({ key, value });
        if (chips.length >= 8) break;
      }
    }
    return chips;
  }, [pickedElement]);

  const errorText = useMemo(() => {
    if (!urlError) return null;
    if (urlError.code === "empty") return tr("preview.error.empty");
    if (urlError.code === "blockedProtocol") {
      return tr("preview.error.blockedProtocol", {
        protocol: urlError.protocol ?? "",
      });
    }
    return tr("preview.error.invalidUrl");
  }, [urlError, tr]);

  const frameMetrics = useMemo(
    () =>
      computeViewportFrameMetrics(viewport, stageSize.width, stageSize.height),
    [viewport, stageSize.width, stageSize.height],
  );

  const rulerText = useMemo(() => {
    if (frameMetrics.logicalWidth === null) {
      return tr("preview.viewport.rulerAuto");
    }
    if (frameMetrics.scale < 0.995) {
      return tr("preview.viewport.rulerScaled", {
        width: frameMetrics.logicalWidth,
        percent: Math.round(frameMetrics.scale * 100),
      });
    }
    return tr("preview.viewport.rulerFixed", {
      width: frameMetrics.logicalWidth,
    });
  }, [frameMetrics, tr]);

  return (
    <section className="preview-panel" aria-label={tr("preview.panelAria")}>
      <div className="preview-toolbar">
        <fieldset
          className="preview-nav-group"
          aria-label={tr("preview.nav.aria")}
        >
          <IconButton
            label={tr("preview.nav.back")}
            className="preview-tool-btn"
            disabled={!canGoBack}
            onClick={handleBack}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={tr("preview.nav.forward")}
            className="preview-tool-btn"
            disabled={!canGoForward}
            onClick={handleForward}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={tr("preview.nav.refresh")}
            className="preview-tool-btn"
            disabled={!currentUrl}
            onClick={handleRefresh}
          >
            <RotateCw
              size={14}
              className={loading ? "preview-spin" : undefined}
              aria-hidden="true"
            />
          </IconButton>
        </fieldset>

        <form className="preview-address-form" onSubmit={handleSubmit}>
          <input
            type="text"
            inputMode="url"
            spellCheck={false}
            autoComplete="off"
            className="preview-address-input"
            aria-label={tr("preview.address.aria")}
            aria-invalid={Boolean(errorText) || undefined}
            aria-describedby={errorText ? errorId : undefined}
            placeholder={tr("preview.address.placeholder")}
            value={draftUrl}
            onChange={(event) => {
              setDraftUrl(event.target.value);
              if (urlError) setUrlError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setDraftUrl(currentUrl ?? "");
                setUrlError(null);
              }
            }}
          />
        </form>

        <div className="preview-action-group">
          <Tooltip content={pickerTooltip}>
            <span className="preview-picker-trigger-wrap">
              <Button
                variant="ghost"
                className="ui-icon-button preview-tool-btn preview-picker-btn"
                aria-label={pickerAriaLabel}
                aria-pressed={pickerActive}
                disabled={!canUsePicker}
                title={pickerTooltip}
                onClick={handleTogglePicker}
              >
                <MousePointerClick size={13} aria-hidden="true" />
              </Button>
            </span>
          </Tooltip>
          <IconButton
            label={tr("preview.nav.copyUrl")}
            className="preview-tool-btn"
            disabled={!currentUrl}
            onClick={() => void handleCopyUrl()}
          >
            <Copy size={13} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={tr("preview.nav.openExternal")}
            className="preview-tool-btn"
            disabled={!currentUrl}
            onClick={() => void handleOpenExternal()}
          >
            <ExternalLink size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div className="preview-subbar">
        <fieldset
          className="preview-viewport-group"
          aria-label={tr("preview.viewport.groupAria")}
        >
          {PREVIEW_VIEWPORT_PRESETS.map((preset) => {
            const active = viewport === preset.id;
            const label = tr(preset.labelKey);
            return (
              <Tooltip key={preset.id} content={label}>
                <button
                  type="button"
                  className="preview-viewport-btn"
                  aria-label={label}
                  aria-pressed={active}
                  data-preset={preset.id}
                  onClick={() => setViewport(preset.id)}
                >
                  {renderViewportIcon(preset.id)}
                </button>
              </Tooltip>
            );
          })}
        </fieldset>

        <span
          className="preview-ruler"
          data-testid="preview-ruler"
          data-viewport-preset={frameMetrics.preset}
          data-logical-width={frameMetrics.logicalWidth ?? "auto"}
          data-scale={frameMetrics.scale.toFixed(2)}
        >
          {rulerText}
        </span>
      </div>

      {currentUrl && channelStatus !== "idle" && (
        <section
          className="preview-picker-bar"
          data-testid="preview-picker-bar"
          data-channel={channelStatus}
          data-picking={pickerActive || undefined}
          aria-label={tr("preview.picker.statusAria")}
        >
          <span className="preview-picker-status">
            {channelStatus === "disabled-external" ? (
              <ShieldAlert
                size={12}
                className="preview-picker-status-icon"
                aria-hidden="true"
              />
            ) : (
              <span
                className="preview-picker-status-dot"
                data-channel={channelStatus}
                aria-hidden="true"
              />
            )}
            <span className="preview-picker-status-text">
              {channelStatusText}
            </span>
          </span>

          <div className="preview-picker-bar-actions">
            {channelStatus === "cross-origin" && (
              <>
                <Button
                  className="preview-picker-bar-btn"
                  onClick={() => void handleCopyBridgeSnippet("script")}
                >
                  <Copy size={11} aria-hidden="true" />
                  {tr("preview.picker.copyScript")}
                </Button>
                <Button
                  variant="ghost"
                  className="preview-picker-bar-btn"
                  onClick={() => void handleCopyBridgeSnippet("vite")}
                >
                  <Code2 size={11} aria-hidden="true" />
                  {tr("preview.picker.copyVitePlugin")}
                </Button>
              </>
            )}
            {pickerActive && (
              <Button
                variant="ghost"
                className="preview-picker-bar-btn"
                onClick={() => setPickerActive(false)}
              >
                {tr("preview.picker.cancel")}
              </Button>
            )}
          </div>
        </section>
      )}

      {currentUrl && detectedUrls.length > 0 && (
        <section
          className="preview-detected-bar"
          aria-label={tr("preview.detected.aria")}
        >
          <span className="preview-detected-label">
            {tr("preview.detected.label")}
          </span>
          <div className="preview-detected-list">
            {detectedUrls.map((url) => {
              const active = url === currentUrl;
              return (
                <button
                  key={url}
                  type="button"
                  className="preview-url-chip"
                  data-active={active || undefined}
                  aria-pressed={active}
                  title={tr("preview.detected.chipTitle", { url })}
                  onClick={() => navigateTo(url)}
                >
                  <span className="preview-url-chip-dot" aria-hidden="true" />
                  <span className="preview-url-chip-text">
                    {formatPreviewChipLabel(url)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {errorText && (
        <div id={errorId} className="preview-error-banner" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{errorText}</span>
        </div>
      )}

      {showEmbedNotice && (
        <div className="preview-embed-notice" role="status">
          <Info
            size={14}
            className="preview-embed-notice-icon"
            aria-hidden="true"
          />
          <span className="preview-embed-notice-text">
            {tr("preview.embedNotice.text")}
          </span>
          <Button
            className="preview-embed-notice-action"
            onClick={() => void handleOpenExternal()}
          >
            <ExternalLink size={12} aria-hidden="true" />
            {tr("preview.embedNotice.open")}
          </Button>
          <IconButton
            label={tr("preview.embedNotice.dismiss")}
            className="preview-embed-notice-dismiss"
            onClick={() => setDismissedNoticeUrl(currentUrl)}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        </div>
      )}

      <div
        ref={stageRef}
        className="preview-stage"
        data-preset={frameMetrics.preset}
        data-has-url={Boolean(currentUrl) || undefined}
      >
        {currentUrl ? (
          <div
            className={
              frameMetrics.preset === "auto"
                ? "preview-frame-outer preview-frame-outer--auto"
                : "preview-frame-outer"
            }
            data-testid="preview-frame-outer"
            data-preset={frameMetrics.preset}
            data-logical-width={frameMetrics.logicalWidth ?? "auto"}
            style={
              frameMetrics.displayWidth !== null &&
              frameMetrics.displayHeight !== null
                ? {
                    width: frameMetrics.displayWidth,
                    height: frameMetrics.displayHeight,
                  }
                : undefined
            }
          >
            <div
              className="preview-frame-inner"
              style={
                frameMetrics.logicalWidth !== null &&
                frameMetrics.logicalHeight !== null
                  ? {
                      width: frameMetrics.logicalWidth,
                      height: frameMetrics.logicalHeight,
                      transform:
                        frameMetrics.scale < 1
                          ? `scale(${frameMetrics.scale})`
                          : undefined,
                    }
                  : undefined
              }
            >
              <iframe
                ref={iframeRef}
                key={`${currentUrl}#${navState.reloadKey}`}
                src={currentUrl}
                title={tr("preview.iframeTitle", { url: currentUrl })}
                className="preview-iframe"
                data-reload-key={navState.reloadKey}
                sandbox={PREVIEW_IFRAME_SANDBOX}
                referrerPolicy="no-referrer"
                onLoad={() => {
                  setLoading(false);
                  probeInspectorChannel();
                }}
              />
            </div>

            {loadError && (
              <div className="preview-load-overlay" role="alert">
                <AlertCircle size={20} aria-hidden="true" />
                <strong>{tr("preview.loadError.title")}</strong>
                <p>{tr("preview.loadError.desc")}</p>
                <div className="preview-load-overlay-actions">
                  <Button onClick={handleRefresh}>{tr("common.retry")}</Button>
                  <Button
                    variant="primary"
                    onClick={() => void handleOpenExternal()}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    {tr("preview.nav.openExternal")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="preview-empty">
            <EmptyState
              icon={<Globe size={24} aria-hidden="true" />}
              title={tr("preview.empty.title")}
            >
              <p className="preview-empty-desc">{tr("preview.empty.desc")}</p>
              {detectedUrls.length > 0 ? (
                <section
                  className="preview-empty-detected"
                  aria-label={tr("preview.detected.aria")}
                >
                  <div className="preview-empty-detected-title">
                    {tr("preview.empty.detectedHeading")}
                  </div>
                  <div className="preview-empty-chips">
                    {detectedUrls.map((url) => (
                      <button
                        key={url}
                        type="button"
                        className="preview-url-chip preview-url-chip--large"
                        title={tr("preview.detected.chipTitle", { url })}
                        onClick={() => navigateTo(url)}
                      >
                        <span
                          className="preview-url-chip-dot"
                          aria-hidden="true"
                        />
                        <span className="preview-url-chip-text">
                          {formatPreviewChipLabel(url)}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ) : (
                <p className="preview-empty-hint">
                  {tr("preview.empty.noDetectedHint")}
                </p>
              )}
            </EmptyState>
          </div>
        )}
      </div>

      {pickedElement && (
        <section
          className="preview-picked-card"
          data-testid="preview-picked-card"
          aria-label={tr("preview.picker.cardAria")}
        >
          <div className="preview-picked-header">
            <div className="preview-picked-identity">
              <span className="preview-picked-tag">
                {`<${pickedElement.tagName}>`}
              </span>
              <code
                className="preview-picked-selector"
                title={pickedElement.selector}
              >
                {pickedElement.selector}
              </code>
            </div>
            <div className="preview-picked-header-actions">
              <span className="preview-picked-bounds">
                {tr("preview.picker.bounds", {
                  width: pickedElement.boundingRect.width,
                  height: pickedElement.boundingRect.height,
                  x: pickedElement.boundingRect.x,
                  y: pickedElement.boundingRect.y,
                })}
              </span>
              <IconButton
                label={tr("preview.picker.repick")}
                className="preview-picked-icon-btn"
                disabled={!canUsePicker}
                onClick={() => {
                  setPickedElement(null);
                  setPickedNote("");
                  setPickerActive(true);
                }}
              >
                <MousePointerClick size={12} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={tr("preview.picker.dismissCard")}
                className="preview-picked-icon-btn"
                onClick={() => {
                  setPickedElement(null);
                  setPickedNote("");
                }}
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            </div>
          </div>

          {(pickedElement.previewImage || pickedElement.textSummary) && (
            <div className="preview-picked-summary-row">
              {pickedElement.previewImage && (
                <img
                  className="preview-picked-thumb"
                  src={`data:${pickedElement.previewImage.mimeType};base64,${pickedElement.previewImage.dataBase64}`}
                  alt={tr("preview.picker.thumbnailAlt")}
                />
              )}
              {pickedElement.textSummary && (
                <p className="preview-picked-text">
                  {pickedElement.textSummary}
                </p>
              )}
            </div>
          )}

          {pickedStyleChips.length > 0 && (
            <div className="preview-picked-styles">
              {pickedStyleChips.map(({ key, value }) => (
                <span key={key} className="preview-picked-style-chip">
                  {key}: {value}
                </span>
              ))}
            </div>
          )}

          {pickedElement.outerHtml && (
            <details className="preview-picked-html-details">
              <summary className="preview-picked-html-summary">
                {tr("preview.picker.htmlSummary")}
              </summary>
              <pre className="preview-picked-html-code">
                <code>{pickedElement.outerHtml}</code>
              </pre>
            </details>
          )}

          <textarea
            className="preview-picked-note"
            rows={2}
            aria-label={tr("preview.picker.noteAria")}
            placeholder={tr("preview.picker.notePlaceholder")}
            value={pickedNote}
            onChange={(event) => setPickedNote(event.target.value)}
            onKeyDown={handlePickedNoteKeyDown}
          />

          <div className="preview-picked-footer">
            <span className="preview-picked-hint">
              {tr("preview.picker.draftOnlyHint")}
            </span>
            <div className="preview-picked-footer-actions">
              <Button
                variant="ghost"
                className="preview-picked-action-btn"
                onClick={() => {
                  setPickedElement(null);
                  setPickedNote("");
                }}
              >
                {tr("common.cancel")}
              </Button>
              <Button
                variant="primary"
                className="preview-picked-action-btn"
                disabled={!taskId}
                title={taskId ? undefined : tr("preview.picker.noTaskTooltip")}
                onClick={handleAddToDraft}
              >
                <Plus size={12} aria-hidden="true" />
                {tr("preview.picker.addToDraft")}
              </Button>
            </div>
          </div>
        </section>
      )}
    </section>
  );
}
