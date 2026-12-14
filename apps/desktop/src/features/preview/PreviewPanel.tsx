import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Copy,
  ExternalLink,
  Globe,
  Info,
  Maximize2,
  Monitor,
  RotateCw,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import {
  type FormEvent,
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
import { useTranscriptItems } from "../../stores/transcript";
import {
  type RightPanelPayload,
  useSelectedTask,
  useUiStore,
} from "../../stores/ui";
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
  const isExternalSite = Boolean(
    currentNormalized?.ok && !currentNormalized.isLocal,
  );
  const showEmbedNotice =
    Boolean(currentUrl) && isExternalSite && dismissedNoticeUrl !== currentUrl;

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
                onLoad={() => setLoading(false)}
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
    </section>
  );
}
