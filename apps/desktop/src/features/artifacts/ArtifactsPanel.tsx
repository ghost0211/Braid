import type { FileDiffSummary, FileReadResult, Task } from "@braid/protocol-ts";
import {
  ArrowLeft,
  ArrowUpDown,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  FileWarning,
  Image as ImageIcon,
  Layers,
  Maximize2,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../../components/markdown";
import {
  Button,
  Dialog,
  EmptyState,
  IconButton,
  ScrollArea,
  Skeleton,
  Tooltip,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTranscript } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  ARTIFACT_SOURCE_LABELS,
  type ArtifactFilter,
  type ArtifactItem,
  type ArtifactSort,
  collectArtifacts,
  estimateBase64Bytes,
  filterArtifacts,
  formatArtifactBytes,
  formatArtifactChangeKind,
  MAX_IMAGE_PREVIEW_BYTES,
  normalizeArtifactPath,
  resolveRelativeArtifactPath,
  sortArtifacts,
} from "./artifacts";
import "./artifacts.css";

const REFRESH_THROTTLE_MS = 800;
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

type MarkdownViewMode = "rendered" | "source";
type ImageZoom = "fit" | number;

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

function stepZoom(current: ImageZoom, direction: -1 | 1): number {
  if (current === "fit") {
    return direction > 0 ? 1.25 : 0.75;
  }
  if (direction > 0) {
    const next = ZOOM_STEPS.find((step) => step > current + 0.001);
    return next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < current - 0.001) {
      return ZOOM_STEPS[i];
    }
  }
  return ZOOM_STEPS[0];
}

function formatZoomLabel(zoom: ImageZoom): string {
  return zoom === "fit" ? "适应" : `${Math.round(zoom * 100)}%`;
}

function resolveImageDataUrl(
  artifact: ArtifactItem,
  result: FileReadResult | null,
): { src: string; mimeType: string; size: number } | null {
  if (artifact.inlineImage) {
    const { mimeType, dataBase64 } = artifact.inlineImage;
    return {
      src: `data:${mimeType};base64,${dataBase64}`,
      mimeType,
      size: estimateBase64Bytes(dataBase64),
    };
  }
  if (!result) return null;
  if (result.dataBase64) {
    const mimeType =
      result.mimeType ||
      (artifact.path.toLowerCase().endsWith(".svg")
        ? "image/svg+xml"
        : "image/png");
    return {
      src: `data:${mimeType};base64,${result.dataBase64}`,
      mimeType,
      size: result.size,
    };
  }
  if (
    result.text &&
    (result.mimeType === "image/svg+xml" ||
      artifact.path.toLowerCase().endsWith(".svg"))
  ) {
    return {
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(result.text)}`,
      mimeType: "image/svg+xml",
      size: result.size,
    };
  }
  return null;
}

function ImageStage({
  src,
  alt,
  zoom,
  naturalSize,
  onNaturalSize,
  className,
}: {
  src: string;
  alt: string;
  zoom: ImageZoom;
  naturalSize: { width: number; height: number } | null;
  onNaturalSize: (size: { width: number; height: number }) => void;
  className?: string;
}) {
  const isFit = zoom === "fit";
  const imgStyle = isFit
    ? undefined
    : naturalSize
      ? {
          width: `${Math.max(1, Math.round(naturalSize.width * zoom))}px`,
          height: `${Math.max(1, Math.round(naturalSize.height * zoom))}px`,
        }
      : {
          width: `${Math.round(zoom * 100)}%`,
        };

  return (
    <div
      className={`artifacts-image-stage ${className ?? ""}`}
      data-zoom-mode={isFit ? "fit" : "manual"}
    >
      <img
        src={src}
        alt={alt}
        className="artifacts-image-el"
        data-zoom-mode={isFit ? "fit" : "manual"}
        data-zoom-scale={isFit ? "fit" : String(zoom)}
        style={imgStyle}
        onLoad={(event) => {
          const target = event.currentTarget;
          if (target.naturalWidth > 0 && target.naturalHeight > 0) {
            onNaturalSize({
              width: target.naturalWidth,
              height: target.naturalHeight,
            });
          }
        }}
      />
    </div>
  );
}

function ArtifactDetailView({
  task,
  artifact,
  allArtifacts,
  onBack,
  onSelectArtifact,
}: {
  task: Task;
  artifact: ArtifactItem;
  allArtifacts: readonly ArtifactItem[];
  onBack: () => void;
  onSelectArtifact: (id: string) => void;
}) {
  const openRightPanel = useUiStore((state) => state.openRightPanel);
  const [result, setResult] = useState<FileReadResult | null>(null);
  const [loading, setLoading] = useState(!artifact.inlineImage);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [mdMode, setMdMode] = useState<MarkdownViewMode>("rendered");
  const [copied, setCopied] = useState(false);
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxZoom, setLightboxZoom] = useState<ImageZoom>("fit");
  const [naturalSize, setNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (artifact.inlineImage) {
      setResult(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    void reloadTick;
    setLoading(true);
    setError(null);

    void api
      .fileRead(task.id, artifact.path)
      .then((res) => {
        if (cancelled) return;
        setResult(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setResult(null);
        setError(errorMessage(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, artifact.path, artifact.inlineImage, reloadTick]);

  const handleCopyPath = useCallback(() => {
    void navigator.clipboard
      .writeText(artifact.path)
      .then(() => {
        setCopied(true);
        toast("已复制路径");
        window.setTimeout(() => setCopied(false), 900);
      })
      .catch(() => {
        toast("复制失败，请检查剪贴板权限", "error");
      });
  }, [artifact.path]);

  const handleOpenInFiles = useCallback(() => {
    if (artifact.inlineImage) return;
    openRightPanel("files", { path: artifact.path });
  }, [artifact.inlineImage, artifact.path, openRightPanel]);

  const handleOpenMarkdownRef = useCallback(
    (hrefPath: string) => {
      const resolved =
        resolveRelativeArtifactPath(artifact.path, hrefPath, task.cwd) ??
        normalizeArtifactPath(hrefPath, task.cwd);
      if (resolved) {
        const matched = allArtifacts.find(
          (item) =>
            !item.inlineImage &&
            item.path.toLowerCase() === resolved.toLowerCase(),
        );
        if (matched) {
          onSelectArtifact(matched.id);
          return;
        }
        openRightPanel("files", { path: resolved });
        return;
      }
      openRightPanel("files", { path: hrefPath });
    },
    [allArtifacts, artifact.path, onSelectArtifact, openRightPanel, task.cwd],
  );

  const imagePreview =
    artifact.kind === "image" ? resolveImageDataUrl(artifact, result) : null;

  const isOversizedImage =
    artifact.kind === "image" &&
    !artifact.inlineImage &&
    result !== null &&
    !imagePreview &&
    result.size > MAX_IMAGE_PREVIEW_BYTES;

  const metaSummary = useMemo(() => {
    const parts: string[] = [];
    if (artifact.inlineImage) {
      parts.push("对话图片");
      parts.push(artifact.inlineImage.mimeType);
      const size = estimateBase64Bytes(artifact.inlineImage.dataBase64);
      if (size > 0) parts.push(formatArtifactBytes(size));
      return parts.join(" · ");
    }
    parts.push(artifact.path);
    if (result) {
      parts.push(formatArtifactBytes(result.size));
    }
    return parts.join(" · ");
  }, [artifact, result]);

  const openLightbox = useCallback(() => {
    setLightboxZoom("fit");
    setLightboxOpen(true);
  }, []);

  return (
    <div className="artifacts-detail" data-artifact-kind={artifact.kind}>
      <header className="artifacts-detail-bar">
        <Button
          variant="ghost"
          className="artifacts-back-btn"
          onClick={onBack}
          aria-label="返回产物列表"
        >
          <ArrowLeft size={13} aria-hidden="true" />
          返回
        </Button>
        <span className="artifacts-detail-title" title={artifact.path}>
          {artifact.name}
        </span>
        <div className="artifacts-detail-actions">
          {!artifact.inlineImage && (
            <>
              <Tooltip content="复制路径">
                <IconButton label="复制路径" onClick={handleCopyPath}>
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                </IconButton>
              </Tooltip>
              <Tooltip content="在 Files 中打开">
                <IconButton label="在 Files 中打开" onClick={handleOpenInFiles}>
                  <FileCode2 size={13} />
                </IconButton>
              </Tooltip>
            </>
          )}
          {artifact.kind === "image" && imagePreview && (
            <Tooltip content="全屏灯箱查看">
              <IconButton label="全屏查看" onClick={openLightbox}>
                <Maximize2 size={13} />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="artifacts-subbar">
        <span className="artifacts-subbar-meta" title={metaSummary}>
          {metaSummary}
        </span>
        {artifact.kind === "markdown" && (
          <fieldset className="artifacts-mode-toggle" aria-label="文档预览模式">
            <button
              type="button"
              aria-pressed={mdMode === "rendered"}
              onClick={() => setMdMode("rendered")}
            >
              渲染
            </button>
            <button
              type="button"
              aria-pressed={mdMode === "source"}
              onClick={() => setMdMode("source")}
            >
              源码
            </button>
          </fieldset>
        )}
      </div>

      {artifact.kind === "image" && imagePreview && (
        <div
          className="artifacts-zoom-bar"
          role="toolbar"
          aria-label="图片缩放控制"
        >
          <Tooltip content="缩小">
            <IconButton
              label="缩小"
              disabled={typeof zoom === "number" && zoom <= ZOOM_STEPS[0]}
              onClick={() => setZoom((prev) => stepZoom(prev, -1))}
            >
              <ZoomOut size={13} />
            </IconButton>
          </Tooltip>
          <span className="artifacts-zoom-readout" aria-live="polite">
            {formatZoomLabel(zoom)}
          </span>
          <Tooltip content="放大">
            <IconButton
              label="放大"
              disabled={
                typeof zoom === "number" &&
                zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]
              }
              onClick={() => setZoom((prev) => stepZoom(prev, 1))}
            >
              <ZoomIn size={13} />
            </IconButton>
          </Tooltip>
          <button
            type="button"
            className="artifacts-zoom-btn"
            aria-pressed={zoom === "fit"}
            onClick={() => setZoom("fit")}
          >
            适应
          </button>
          <button
            type="button"
            className="artifacts-zoom-btn"
            aria-pressed={zoom === 1}
            onClick={() => setZoom(1)}
          >
            1:1
          </button>
          <span className="artifacts-zoom-spacer" />
          <button
            type="button"
            className="artifacts-zoom-btn"
            onClick={openLightbox}
          >
            全屏灯箱
          </button>
        </div>
      )}

      <div className="artifacts-preview-body">
        {loading ? (
          <div
            className="artifacts-loading"
            role="status"
            aria-label="加载产物内容"
          >
            <Skeleton />
            <Skeleton />
            <Skeleton />
          </div>
        ) : error ? (
          <div className="artifacts-degraded">
            <FileWarning size={20} aria-hidden="true" />
            <span>无法读取产物：{error}</span>
            <code>{artifact.path}</code>
            <Button onClick={() => setReloadTick((tick) => tick + 1)}>
              <RefreshCw size={12} aria-hidden="true" />
              重试
            </Button>
          </div>
        ) : artifact.kind === "markdown" ? (
          result?.binary || result?.text == null ? (
            <div className="artifacts-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                文档超过预览上限或为非文本内容（
                {formatArtifactBytes(result?.size ?? 0)}）
              </span>
              <code>{artifact.path}</code>
            </div>
          ) : mdMode === "source" ? (
            <pre
              className="artifacts-source"
              data-testid="artifact-markdown-source"
            >
              <code>{result.text}</code>
            </pre>
          ) : (
            <ScrollArea className="artifacts-md-scroll">
              <div className="artifacts-md-content">
                <Markdown onOpenFile={handleOpenMarkdownRef}>
                  {result.text}
                </Markdown>
              </div>
            </ScrollArea>
          )
        ) : imagePreview ? (
          <ImageStage
            src={imagePreview.src}
            alt={artifact.name}
            zoom={zoom}
            naturalSize={naturalSize}
            onNaturalSize={setNaturalSize}
          />
        ) : isOversizedImage && result ? (
          <div className="artifacts-degraded">
            <ImageIcon size={22} aria-hidden="true" />
            <span>
              图片超过 10 MB 内联预览上限（{formatArtifactBytes(result.size)}）
            </span>
            <p className="artifacts-degraded-hint">
              为避免内存占用过高，超过 10 MiB 的图片不加载 Base64
              预览，请在外部查看器中打开。
            </p>
            <code>{artifact.path}</code>
          </div>
        ) : (
          <div className="artifacts-degraded">
            <ImageIcon size={22} aria-hidden="true" />
            <span>
              暂无法预览此图片
              {result ? `（${formatArtifactBytes(result.size)}）` : ""}
            </span>
            <code>{artifact.path}</code>
          </div>
        )}
      </div>

      {artifact.kind === "image" && imagePreview && (
        <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
          <Dialog.Content className="artifacts-lightbox-dialog">
            <div className="artifacts-lightbox-header">
              <div className="artifacts-lightbox-info">
                <Dialog.Title className="artifacts-lightbox-title">
                  {artifact.name}
                </Dialog.Title>
                <Dialog.Description className="artifacts-lightbox-desc">
                  {artifact.inlineImage ? "对话图片" : artifact.path}
                  {naturalSize
                    ? ` · ${naturalSize.width} × ${naturalSize.height}`
                    : ""}
                  {` · ${formatArtifactBytes(imagePreview.size)}`}
                </Dialog.Description>
              </div>
              <div className="artifacts-lightbox-controls">
                <IconButton
                  label="灯箱缩小"
                  disabled={
                    typeof lightboxZoom === "number" &&
                    lightboxZoom <= ZOOM_STEPS[0]
                  }
                  onClick={() => setLightboxZoom((prev) => stepZoom(prev, -1))}
                >
                  <ZoomOut size={14} />
                </IconButton>
                <span className="artifacts-zoom-readout">
                  {formatZoomLabel(lightboxZoom)}
                </span>
                <IconButton
                  label="灯箱放大"
                  disabled={
                    typeof lightboxZoom === "number" &&
                    lightboxZoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]
                  }
                  onClick={() => setLightboxZoom((prev) => stepZoom(prev, 1))}
                >
                  <ZoomIn size={14} />
                </IconButton>
                <button
                  type="button"
                  className="artifacts-zoom-btn"
                  aria-pressed={lightboxZoom === "fit"}
                  onClick={() => setLightboxZoom("fit")}
                >
                  适应
                </button>
                <button
                  type="button"
                  className="artifacts-zoom-btn"
                  aria-pressed={lightboxZoom === 1}
                  onClick={() => setLightboxZoom(1)}
                >
                  1:1
                </button>
                <Dialog.Close asChild>
                  <IconButton label="关闭灯箱">
                    <X size={14} />
                  </IconButton>
                </Dialog.Close>
              </div>
            </div>
            <ImageStage
              src={imagePreview.src}
              alt={artifact.name}
              zoom={lightboxZoom}
              naturalSize={naturalSize}
              onNaturalSize={setNaturalSize}
              className="artifacts-lightbox-stage"
            />
          </Dialog.Content>
        </Dialog.Root>
      )}
    </div>
  );
}

function TaskArtifactsPanel({ task }: { task: Task }) {
  const rightTab = useUiStore((state) => state.rightTab);
  const payload = useUiStore((state) => state.rightPanelPayload);
  const transcript = useTranscript(task.id, task.lastEventSeq);

  const [diffs, setDiffs] = useState<FileDiffSummary[]>([]);
  const [diffLoading, setDiffLoading] = useState(true);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ArtifactFilter>("all");
  const [sort, setSort] = useState<ArtifactSort>("recent");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const lastRefreshAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedSignalRef = useRef(false);

  const scheduleThrottledRefresh = useCallback(() => {
    const now = Date.now();
    const elapsed = now - lastRefreshAtRef.current;
    if (elapsed >= REFRESH_THROTTLE_MS && !timerRef.current) {
      lastRefreshAtRef.current = now;
      setRefreshTick((tick) => tick + 1);
      return;
    }
    if (!timerRef.current) {
      const wait = Math.max(50, REFRESH_THROTTLE_MS - elapsed);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        lastRefreshAtRef.current = Date.now();
        setRefreshTick((tick) => tick + 1);
      }, wait);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // Auto-refresh diff summaries when task events or diff stats update (throttled).
  useEffect(() => {
    void task.lastEventSeq;
    void task.diffStats.files;
    void task.diffStats.additions;
    void task.diffStats.deletions;
    if (!mountedSignalRef.current) {
      mountedSignalRef.current = true;
      lastRefreshAtRef.current = Date.now();
      return;
    }
    scheduleThrottledRefresh();
  }, [
    task.lastEventSeq,
    task.diffStats.files,
    task.diffStats.additions,
    task.diffStats.deletions,
    scheduleThrottledRefresh,
  ]);

  useEffect(() => {
    let cancelled = false;
    void refreshTick;
    setDiffLoading(true);
    setDiffError(null);

    void api
      .diffTask(task.id)
      .then((summaries) => {
        if (cancelled) return;
        setDiffs(summaries);
        setDiffLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffError(errorMessage(err));
        setDiffLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, refreshTick]);

  const artifacts = useMemo(() => {
    const collected = collectArtifacts({
      diffs,
      items: transcript?.items ?? [],
      taskCwd: task.cwd,
    });
    return sortArtifacts(collected, sort);
  }, [diffs, transcript?.items, task.cwd, sort]);

  const counts = useMemo(() => {
    let markdown = 0;
    let image = 0;
    for (const item of artifacts) {
      if (item.kind === "markdown") markdown += 1;
      else image += 1;
    }
    return { all: artifacts.length, markdown, image };
  }, [artifacts]);

  const visibleArtifacts = useMemo(
    () => filterArtifacts(artifacts, filter),
    [artifacts, filter],
  );

  // Respond to openRightPanel("artifacts", { path }) requests.
  useEffect(() => {
    if (rightTab !== "artifacts" || !payload?.path) return;
    const normalized = normalizeArtifactPath(payload.path, task.cwd);
    if (!normalized) return;
    const match = artifacts.find(
      (item) =>
        !item.inlineImage &&
        item.path.toLowerCase() === normalized.toLowerCase(),
    );
    if (match) {
      setSelectedId(match.id);
    }
  }, [rightTab, payload?.path, artifacts, task.cwd]);

  const selectedArtifact = useMemo(
    () => artifacts.find((item) => item.id === selectedId) ?? null,
    [artifacts, selectedId],
  );

  const handleManualRefresh = useCallback(() => {
    lastRefreshAtRef.current = Date.now();
    setRefreshTick((tick) => tick + 1);
  }, []);

  if (selectedArtifact) {
    return (
      <section className="artifacts-panel" aria-label="产物预览">
        <ArtifactDetailView
          key={selectedArtifact.id}
          task={task}
          artifact={selectedArtifact}
          allArtifacts={artifacts}
          onBack={() => setSelectedId(null)}
          onSelectArtifact={setSelectedId}
        />
      </section>
    );
  }

  return (
    <section className="artifacts-panel" aria-label="任务产物">
      <header className="artifacts-toolbar">
        <fieldset className="artifacts-filters" aria-label="产物类型筛选">
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            <span>全部</span>
            <span className="artifacts-filter-count">{counts.all}</span>
          </button>
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "markdown"}
            onClick={() => setFilter("markdown")}
          >
            <span>文档</span>
            <span className="artifacts-filter-count">{counts.markdown}</span>
          </button>
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "image"}
            onClick={() => setFilter("image")}
          >
            <span>图片</span>
            <span className="artifacts-filter-count">{counts.image}</span>
          </button>
        </fieldset>

        <div className="artifacts-toolbar-actions">
          <Tooltip
            content={
              sort === "recent"
                ? "当前按最近出现排序，点击切换为按路径排序"
                : "当前按路径排序，点击切换为按最近出现排序"
            }
          >
            <IconButton
              label={
                sort === "recent" ? "切换为按路径排序" : "切换为按最近出现排序"
              }
              onClick={() =>
                setSort((prev) => (prev === "recent" ? "path" : "recent"))
              }
            >
              <ArrowUpDown size={13} />
            </IconButton>
          </Tooltip>
          <Tooltip content="刷新产物列表">
            <IconButton label="刷新产物列表" onClick={handleManualRefresh}>
              <RefreshCw size={13} />
            </IconButton>
          </Tooltip>
        </div>
      </header>

      {diffError && artifacts.length > 0 && (
        <div className="artifacts-error-banner" role="alert">
          <span>同步改动产物失败：{diffError}</span>
          <Button onClick={handleManualRefresh}>重试</Button>
        </div>
      )}

      {diffLoading && artifacts.length === 0 ? (
        <div
          className="artifacts-loading"
          role="status"
          aria-label="加载产物列表"
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : diffError && artifacts.length === 0 ? (
        <EmptyState
          icon={<FileWarning size={22} aria-hidden="true" />}
          title="加载产物失败"
        >
          <p className="artifacts-empty-desc">{diffError}</p>
          <Button onClick={handleManualRefresh}>
            <RefreshCw size={12} aria-hidden="true" />
            重试
          </Button>
        </EmptyState>
      ) : artifacts.length === 0 ? (
        <EmptyState
          icon={<Layers size={22} aria-hidden="true" />}
          title="本任务暂无文档或图片产物"
        >
          <p className="artifacts-empty-desc">
            任务新增或修改的 Markdown
            文档、图片，以及对话中引用或附带的图片会自动汇总于此。
          </p>
        </EmptyState>
      ) : visibleArtifacts.length === 0 ? (
        <EmptyState
          icon={
            filter === "image" ? (
              <ImageIcon size={22} aria-hidden="true" />
            ) : (
              <FileText size={22} aria-hidden="true" />
            )
          }
          title={
            filter === "image"
              ? "当前任务暂无图片产物"
              : "当前任务暂无 Markdown 文档产物"
          }
        >
          <Button onClick={() => setFilter("all")}>查看全部产物</Button>
        </EmptyState>
      ) : (
        <ScrollArea className="artifacts-scroll">
          <ul className="artifacts-list" aria-label="产物列表">
            {visibleArtifacts.map((item) => {
              const changeBadge = item.change
                ? formatArtifactChangeKind(item.change)
                : null;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className="artifacts-item-btn"
                    title={item.path}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <span
                      className="artifacts-item-icon"
                      data-kind={item.kind}
                      aria-hidden="true"
                    >
                      {item.inlineImage ? (
                        <img
                          className="artifacts-item-thumb"
                          src={`data:${item.inlineImage.mimeType};base64,${item.inlineImage.dataBase64}`}
                          alt=""
                        />
                      ) : item.kind === "markdown" ? (
                        <FileText size={15} />
                      ) : (
                        <ImageIcon size={15} />
                      )}
                    </span>
                    <span className="artifacts-item-main">
                      <span className="artifacts-item-top">
                        <span className="artifacts-item-name">{item.name}</span>
                        {changeBadge && (
                          <span
                            className="artifacts-change-badge"
                            data-kind={changeBadge.letter}
                            title={changeBadge.label}
                          >
                            {changeBadge.letter}
                          </span>
                        )}
                      </span>
                      <span className="artifacts-item-bottom">
                        <span className="artifacts-item-dir">
                          {item.inlineImage
                            ? item.inlineImage.mimeType
                            : item.directory || "工作区根目录"}
                        </span>
                        <span className="artifacts-source-badge">
                          {ARTIFACT_SOURCE_LABELS[item.source]}
                        </span>
                      </span>
                    </span>
                    <ChevronRight
                      size={14}
                      className="artifacts-item-chevron"
                      aria-hidden="true"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </ScrollArea>
      )}
    </section>
  );
}

/** Right-panel Artifacts tab: aggregates Markdown documents and images with inline preview and lightbox. */
export function ArtifactsPanel() {
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="artifacts-panel">
        <EmptyState
          icon={<Layers size={22} aria-hidden="true" />}
          title="未选择任务"
        />
      </div>
    );
  }
  return <TaskArtifactsPanel key={task.id} task={task} />;
}
