import type { FileDiffSummary, FileReadResult, Task } from "@braid/protocol-ts";
import {
  ArrowLeft,
  ArrowUpDown,
  Check,
  ChevronRight,
  ClipboardCheck,
  Copy,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileWarning,
  GitCompareArrows,
  Globe,
  Image as ImageIcon,
  Layers,
  ListChecks,
  LocateFixed,
  Maximize2,
  RefreshCw,
  Table2,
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
  Select,
  Skeleton,
  Tooltip,
  toast,
} from "../../components/ui";
import {
  formatRelativeTime,
  type MessageKey,
  t,
  useLocale,
  useT,
} from "../../i18n";
import { api } from "../../lib/ipc";
import { useTranscript } from "../../stores/transcript";
import {
  type RightPanelPayload,
  useSelectedTask,
  useUiStore,
} from "../../stores/ui";
import {
  DataArtifactViewer,
  DocxArtifactViewer,
  HtmlArtifactViewer,
  PdfArtifactViewer,
  TableArtifactViewer,
} from "./artifact-viewers";
import {
  ARTIFACT_SOURCE_LABELS,
  type ArtifactFilter,
  type ArtifactItem,
  type ArtifactKind,
  type ArtifactSort,
  collectArtifacts,
  createAdHocArtifact,
  estimateBase64Bytes,
  filterArtifacts,
  formatArtifactBytes,
  formatArtifactChangeKind,
  MAX_IMAGE_PREVIEW_BYTES,
  normalizeArtifactPath,
  resolveRelativeArtifactPath,
  sortArtifacts,
} from "./artifacts";
import { PlanReviewToolbar } from "./PlanReviewToolbar";
import {
  classifyPlanArtifact,
  findWalkthroughScreenshots,
  type PlanArtifactEntry,
  type PlanArtifactRole,
  type PlanVersionSnapshot,
  parseTaskChecklist,
  partitionPlanArtifacts,
  recordPlanSnapshot,
  setTaskChecklistCache,
  type TaskChecklistProgress,
  usePlanAnnotations,
  usePlanVersions,
  useTaskChecklist,
} from "./plan-artifacts";
import { computePlanDiff } from "./plan-diff";
import "./artifacts.css";

const REFRESH_THROTTLE_MS = 800;
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

type MarkdownViewMode = "rendered" | "source" | "diff";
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
  return zoom === "fit" ? t("artifacts.zoomFit") : `${Math.round(zoom * 100)}%`;
}

function planRoleLabelKey(role: PlanArtifactRole): MessageKey {
  if (role === "plan") return "artifacts.plan.role.plan";
  if (role === "tasks") return "artifacts.plan.role.tasks";
  return "artifacts.plan.role.walkthrough";
}

function PlanRoleIcon({ role }: { role: PlanArtifactRole }) {
  if (role === "tasks") return <ListChecks size={14} aria-hidden="true" />;
  if (role === "walkthrough") {
    return <ClipboardCheck size={14} aria-hidden="true" />;
  }
  return <FileText size={14} aria-hidden="true" />;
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

function PlanChecklistBar({ progress }: { progress: TaskChecklistProgress }) {
  const tr = useT();
  if (progress.total <= 0) return null;

  return (
    <div className="artifacts-plan-progress">
      <div className="artifacts-plan-progress-row">
        <span className="artifacts-plan-progress-text">
          {tr("artifacts.plan.checklistProgress", {
            done: progress.done,
            total: progress.total,
          })}
        </span>
        {progress.inProgress > 0 && (
          <span className="artifacts-plan-progress-active">
            {tr("artifacts.plan.checklistInProgress", {
              count: progress.inProgress,
            })}
          </span>
        )}
        <span className="artifacts-plan-progress-pct">{progress.percent}%</span>
      </div>
      <div
        className="artifacts-plan-progress-track"
        role="progressbar"
        aria-valuenow={progress.done}
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-label={tr("artifacts.plan.checklistProgressAria", {
          done: progress.done,
          total: progress.total,
        })}
      >
        <div
          className="artifacts-plan-progress-fill"
          style={{ width: `${progress.percent}%` }}
        />
      </div>
    </div>
  );
}

function PlanDiffViewer({
  versions,
}: {
  versions: readonly PlanVersionSnapshot[];
}) {
  const tr = useT();
  const latest = versions[versions.length - 1];
  const baseCandidates = versions.slice(0, -1);
  const defaultBase = baseCandidates[baseCandidates.length - 1];
  const [selectedBaseVersion, setSelectedBaseVersion] = useState<string>(
    String(defaultBase?.version ?? ""),
  );

  useEffect(() => {
    if (
      !baseCandidates.some(
        (entry) => String(entry.version) === selectedBaseVersion,
      )
    ) {
      setSelectedBaseVersion(String(defaultBase?.version ?? ""));
    }
  }, [baseCandidates, defaultBase?.version, selectedBaseVersion]);

  const base =
    baseCandidates.find(
      (entry) => String(entry.version) === selectedBaseVersion,
    ) ?? defaultBase;

  const diff = useMemo(
    () =>
      base && latest ? computePlanDiff(base.content, latest.content) : null,
    [base, latest],
  );

  if (!base || !latest || !diff) return null;

  const baseOptions = [...baseCandidates].reverse().map((entry) => ({
    value: String(entry.version),
    label: tr("artifacts.plan.diffCompareOption", { version: entry.version }),
  }));

  return (
    <section
      className="artifacts-diff-view"
      aria-label={tr("artifacts.plan.diffRegionAria")}
      data-testid="plan-diff-view"
    >
      <div className="artifacts-diff-header">
        <span className="artifacts-diff-versions">
          <GitCompareArrows size={12} aria-hidden="true" />
          <span>
            {tr("artifacts.plan.diffHeader", {
              from: base.version,
              to: latest.version,
            })}
          </span>
        </span>
        <span className="artifacts-diff-stats">
          <span className="artifacts-diff-stat-add">+{diff.additions}</span>
          <span className="artifacts-diff-stat-del">-{diff.deletions}</span>
        </span>
        {baseOptions.length > 1 && (
          <Select
            label={tr("artifacts.plan.diffCompareAria")}
            value={String(base.version)}
            onValueChange={setSelectedBaseVersion}
            options={baseOptions}
            className="artifacts-diff-select"
          />
        )}
      </div>

      {!diff.hasChanges ? (
        <div className="artifacts-diff-empty">
          {tr("artifacts.plan.diffNoChanges")}
        </div>
      ) : (
        <ScrollArea className="artifacts-diff-scroll">
          <div className="artifacts-diff-lines">
            {diff.lines.map((line) => {
              const marker =
                line.kind === "added"
                  ? "+"
                  : line.kind === "removed"
                    ? "-"
                    : " ";
              return (
                <div
                  key={`${line.kind}:${line.oldLine ?? "x"}:${line.newLine ?? "x"}`}
                  className="artifacts-diff-line"
                  data-diff-kind={line.kind}
                >
                  <span className="artifacts-diff-ln">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="artifacts-diff-ln">
                    {line.newLine ?? ""}
                  </span>
                  <span className="artifacts-diff-marker" aria-hidden="true">
                    {marker}
                  </span>
                  <span className="artifacts-diff-text">
                    {line.text || " "}
                  </span>
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </section>
  );
}

function WalkthroughScreenshotThumb({
  taskId,
  image,
  onSelect,
}: {
  taskId: string;
  image: ArtifactItem;
  onSelect: (id: string) => void;
}) {
  const tr = useT();
  const [src, setSrc] = useState<string | null>(() =>
    image.inlineImage
      ? `data:${image.inlineImage.mimeType};base64,${image.inlineImage.dataBase64}`
      : null,
  );

  useEffect(() => {
    if (image.inlineImage) {
      setSrc(
        `data:${image.inlineImage.mimeType};base64,${image.inlineImage.dataBase64}`,
      );
      return;
    }
    let cancelled = false;
    void api
      .fileRead(taskId, image.path)
      .then((res) => {
        if (cancelled) return;
        const resolved = resolveImageDataUrl(image, res);
        setSrc(resolved?.src ?? null);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [image, taskId]);

  return (
    <button
      type="button"
      className="artifacts-walkthrough-thumb-btn"
      title={image.path}
      aria-label={tr("artifacts.plan.walkthroughOpenScreenshotAria", {
        name: image.name,
      })}
      onClick={() => onSelect(image.id)}
    >
      <span className="artifacts-walkthrough-thumb-frame">
        {src ? (
          <img
            src={src}
            alt={image.name}
            className="artifacts-walkthrough-thumb-img"
          />
        ) : (
          <ImageIcon size={16} aria-hidden="true" />
        )}
      </span>
      <span className="artifacts-walkthrough-thumb-name">{image.name}</span>
    </button>
  );
}

function WalkthroughScreenshotsStrip({
  taskId,
  images,
  onSelectArtifact,
}: {
  taskId: string;
  images: readonly ArtifactItem[];
  onSelectArtifact: (id: string) => void;
}) {
  const tr = useT();
  if (images.length === 0) return null;

  return (
    <section
      className="artifacts-walkthrough-strip"
      aria-label={tr("artifacts.plan.walkthroughScreenshotsAria")}
    >
      <div className="artifacts-walkthrough-strip-head">
        <ImageIcon size={12} aria-hidden="true" />
        <span>
          {tr("artifacts.plan.walkthroughScreenshotsTitle", {
            count: images.length,
          })}
        </span>
      </div>
      <div className="artifacts-walkthrough-strip-list">
        {images.map((img) => (
          <WalkthroughScreenshotThumb
            key={img.id}
            taskId={taskId}
            image={img}
            onSelect={onSelectArtifact}
          />
        ))}
      </div>
    </section>
  );
}

function PinnedPlanCard({
  task,
  entry,
  onSelect,
  onJumpToTurn,
}: {
  task: Task;
  entry: PlanArtifactEntry;
  onSelect: (id: string) => void;
  onJumpToTurn: (artifact: ArtifactItem) => void;
}) {
  const locale = useLocale();
  const tr = useT();
  const { artifact, role } = entry;
  const versions = usePlanVersions(task.id, artifact.path);
  const annotations = usePlanAnnotations(
    task.id,
    role === "plan" ? artifact.path : null,
  );
  const cachedChecklist = useTaskChecklist(
    task.id,
    role === "tasks" ? artifact.path : null,
  );

  const latestVersion = versions[versions.length - 1]?.version ?? 1;
  const relTime =
    artifact.lastTs > 0
      ? formatRelativeTime(artifact.lastTs, Date.now(), locale)
      : null;

  return (
    <li className="artifacts-plan-card" data-plan-role={role}>
      <div className="artifacts-plan-card-row">
        <button
          type="button"
          className="artifacts-plan-card-main"
          title={artifact.path}
          onClick={() => onSelect(artifact.id)}
        >
          <span className="artifacts-plan-card-top">
            <span className="artifacts-plan-role-pill" data-plan-role={role}>
              <PlanRoleIcon role={role} />
              <span>{tr(planRoleLabelKey(role))}</span>
            </span>
            <span
              className="artifacts-plan-version-badge"
              title={tr("artifacts.plan.versionTooltip", {
                version: latestVersion,
                count: Math.max(1, versions.length),
              })}
            >
              {tr("artifacts.plan.versionBadge", { version: latestVersion })}
            </span>
            {role === "plan" && annotations.length > 0 && (
              <span className="artifacts-plan-note-chip">
                {tr("artifacts.plan.annotationsCount", {
                  count: annotations.length,
                })}
              </span>
            )}
          </span>

          <span className="artifacts-plan-card-meta">
            <span className="artifacts-plan-card-name">{artifact.name}</span>
            {relTime && (
              <span className="artifacts-plan-card-time">{relTime}</span>
            )}
          </span>

          {role === "tasks" &&
            cachedChecklist &&
            cachedChecklist.progress.total > 0 && (
              <PlanChecklistBar progress={cachedChecklist.progress} />
            )}
        </button>

        {artifact.lastSeq > 0 && (
          <Tooltip content={tr("artifacts.plan.jumpToTurn")}>
            <IconButton
              label={tr("artifacts.plan.jumpToTurnAria", {
                name: artifact.name,
              })}
              className="artifacts-plan-jump-btn"
              onClick={() => onJumpToTurn(artifact)}
            >
              <LocateFixed size={13} aria-hidden="true" />
            </IconButton>
          </Tooltip>
        )}
      </div>
    </li>
  );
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
  onJumpToTurn,
}: {
  task: Task;
  artifact: ArtifactItem;
  allArtifacts: readonly ArtifactItem[];
  onBack: () => void;
  onSelectArtifact: (id: string) => void;
  onJumpToTurn: (artifact: ArtifactItem) => void;
}) {
  const tr = useT();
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

  const planRole = useMemo(
    () =>
      artifact.kind === "markdown" && !artifact.inlineImage
        ? classifyPlanArtifact(artifact.path)
        : null,
    [artifact.inlineImage, artifact.kind, artifact.path],
  );

  const versions = usePlanVersions(task.id, planRole ? artifact.path : null);
  const latestVersion = versions[versions.length - 1]?.version ?? 1;
  const hasDiff = versions.length >= 2;

  useEffect(() => {
    if (mdMode === "diff" && !hasDiff) {
      setMdMode("rendered");
    }
  }, [hasDiff, mdMode]);

  useEffect(() => {
    if (artifact.inlineImage) {
      setResult(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    void reloadTick;
    void artifact.lastSeq;
    setLoading(true);
    setError(null);

    void api
      .fileRead(task.id, artifact.path)
      .then((res) => {
        if (cancelled) return;
        setResult(res);
        setLoading(false);
        if (planRole && !res.binary && res.text != null) {
          recordPlanSnapshot(task.id, artifact.path, res.text, {
            seq: artifact.lastSeq,
          });
          if (planRole === "tasks") {
            setTaskChecklistCache(
              task.id,
              artifact.path,
              parseTaskChecklist(res.text),
              artifact.lastSeq,
            );
          }
        }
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
  }, [
    task.id,
    artifact.path,
    artifact.inlineImage,
    artifact.lastSeq,
    planRole,
    reloadTick,
  ]);

  const checklistProgress = useMemo(() => {
    if (planRole !== "tasks" || !result || result.binary || result.text == null)
      return null;
    return parseTaskChecklist(result.text);
  }, [planRole, result]);

  const walkthroughImages = useMemo(() => {
    if (planRole !== "walkthrough") return [];
    return findWalkthroughScreenshots(
      artifact,
      allArtifacts,
      result?.text ?? null,
      task.cwd,
    );
  }, [allArtifacts, artifact, planRole, result?.text, task.cwd]);

  const handleCopyPath = useCallback(() => {
    void navigator.clipboard
      .writeText(artifact.path)
      .then(() => {
        setCopied(true);
        toast(tr("artifacts.copiedPath"));
        window.setTimeout(() => setCopied(false), 900);
      })
      .catch(() => {
        toast(tr("common.copyFailed"), "error");
      });
  }, [artifact.path, tr]);

  const handleOpenInFiles = useCallback(() => {
    if (artifact.inlineImage) return;
    openRightPanel("files", { path: artifact.path });
  }, [artifact.inlineImage, artifact.path, openRightPanel]);

  const handleOpenExternal = useCallback(() => {
    if (artifact.inlineImage) return;
    void api
      .taskOpenFile(task.id, artifact.path, "editor")
      .catch((err) => toast(errorMessage(err), "error"));
  }, [artifact.inlineImage, artifact.path, task.id]);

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
      parts.push(tr("artifacts.source.userImage"));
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
  }, [artifact, result, tr]);

  const openLightbox = useCallback(() => {
    setLightboxZoom("fit");
    setLightboxOpen(true);
  }, []);

  return (
    <div
      className="artifacts-detail"
      data-artifact-kind={artifact.kind}
      data-plan-role={planRole ?? undefined}
    >
      <header className="artifacts-detail-bar">
        <Button
          variant="ghost"
          className="artifacts-back-btn"
          onClick={onBack}
          aria-label={tr("artifacts.backToListAria")}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          {tr("common.back")}
        </Button>
        <span className="artifacts-detail-title" title={artifact.path}>
          {artifact.name}
        </span>
        {planRole && (
          <span
            className="artifacts-plan-version-badge"
            title={tr("artifacts.plan.versionTooltip", {
              version: latestVersion,
              count: Math.max(1, versions.length),
            })}
          >
            {tr("artifacts.plan.versionBadge", { version: latestVersion })}
          </span>
        )}
        <div className="artifacts-detail-actions">
          {artifact.lastSeq > 0 && (
            <Tooltip content={tr("artifacts.plan.jumpToTurn")}>
              <IconButton
                label={tr("artifacts.plan.jumpToTurnAria", {
                  name: artifact.name,
                })}
                onClick={() => onJumpToTurn(artifact)}
              >
                <LocateFixed size={13} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
          {!artifact.inlineImage && (
            <>
              <IconButton
                label={tr("common.copyPath")}
                onClick={handleCopyPath}
              >
                {copied ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
              </IconButton>
              <IconButton
                label={tr("artifacts.openInFiles")}
                onClick={handleOpenInFiles}
              >
                <FileCode2 size={13} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={tr("artifacts.openExternal")}
                onClick={handleOpenExternal}
              >
                <ExternalLink size={13} aria-hidden="true" />
              </IconButton>
            </>
          )}
          {artifact.kind === "image" && imagePreview && (
            <Tooltip content={tr("artifacts.lightboxTooltip")}>
              <IconButton
                label={tr("artifacts.fullscreenView")}
                onClick={openLightbox}
              >
                <Maximize2 size={13} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="artifacts-subbar">
        <span className="artifacts-subbar-meta" title={metaSummary}>
          {metaSummary}
        </span>
        {(artifact.kind === "markdown" ||
          artifact.kind === "html" ||
          (artifact.kind === "table" &&
            !artifact.path.toLowerCase().endsWith(".xlsx")) ||
          (artifact.kind === "document" &&
            artifact.path.toLowerCase().endsWith(".docx")) ||
          (artifact.kind === "data" &&
            artifact.path.toLowerCase().endsWith(".json"))) && (
          <fieldset
            className="artifacts-mode-toggle"
            aria-label={tr("artifacts.previewModeAria")}
          >
            <button
              type="button"
              aria-pressed={mdMode === "rendered"}
              onClick={() => setMdMode("rendered")}
            >
              {artifact.kind === "data"
                ? tr("artifacts.modeFormatted")
                : tr("artifacts.modeRendered")}
            </button>
            <button
              type="button"
              aria-pressed={mdMode === "source"}
              onClick={() => setMdMode("source")}
            >
              {artifact.kind === "data"
                ? tr("artifacts.modeRaw")
                : tr("artifacts.modeSource")}
            </button>
            {artifact.kind === "markdown" && hasDiff && (
              <button
                type="button"
                aria-pressed={mdMode === "diff"}
                onClick={() => setMdMode("diff")}
              >
                {tr("artifacts.plan.viewDiff")}
              </button>
            )}
          </fieldset>
        )}
      </div>

      {planRole === "tasks" &&
        checklistProgress &&
        checklistProgress.total > 0 && (
          <div className="artifacts-detail-checklist">
            <PlanChecklistBar progress={checklistProgress} />
          </div>
        )}

      {artifact.kind === "image" && imagePreview && (
        <div
          className="artifacts-zoom-bar"
          role="toolbar"
          aria-label={tr("artifacts.zoomToolbarAria")}
        >
          <IconButton
            label={tr("artifacts.zoomOut")}
            disabled={typeof zoom === "number" && zoom <= ZOOM_STEPS[0]}
            onClick={() => setZoom((prev) => stepZoom(prev, -1))}
          >
            <ZoomOut size={13} aria-hidden="true" />
          </IconButton>
          <span className="artifacts-zoom-readout" aria-live="polite">
            {formatZoomLabel(zoom)}
          </span>
          <IconButton
            label={tr("artifacts.zoomIn")}
            disabled={
              typeof zoom === "number" &&
              zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]
            }
            onClick={() => setZoom((prev) => stepZoom(prev, 1))}
          >
            <ZoomIn size={13} aria-hidden="true" />
          </IconButton>
          <button
            type="button"
            className="artifacts-zoom-btn"
            aria-pressed={zoom === "fit"}
            onClick={() => setZoom("fit")}
          >
            {tr("artifacts.zoomFit")}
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
            {tr("artifacts.lightboxButton")}
          </button>
        </div>
      )}

      <div className="artifacts-preview-body">
        {loading ? (
          <div
            className="artifacts-loading"
            role="status"
            aria-label={tr("artifacts.loadingContent")}
          >
            <Skeleton />
            <Skeleton />
            <Skeleton />
          </div>
        ) : error ? (
          <div className="artifacts-degraded">
            <FileWarning size={20} aria-hidden="true" />
            <span>{tr("artifacts.readFailed", { error })}</span>
            <code>{artifact.path}</code>
            <Button onClick={() => setReloadTick((tick) => tick + 1)}>
              <RefreshCw size={12} aria-hidden="true" />
              {tr("common.retry")}
            </Button>
          </div>
        ) : artifact.kind === "markdown" ? (
          result?.binary || result?.text == null ? (
            <div className="artifacts-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                {tr("artifacts.nonTextDoc", {
                  size: formatArtifactBytes(result?.size ?? 0),
                })}
              </span>
              <code>{artifact.path}</code>
            </div>
          ) : mdMode === "diff" && hasDiff ? (
            <PlanDiffViewer versions={versions} />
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
                <Markdown
                  imageContext={{
                    taskId: task.id,
                    cwd: task.cwd,
                    workspaceId: task.workspaceId,
                    basePath: artifact.path,
                  }}
                  onOpenFile={handleOpenMarkdownRef}
                >
                  {result.text}
                </Markdown>
              </div>
            </ScrollArea>
          )
        ) : artifact.kind === "html" && result ? (
          <HtmlArtifactViewer
            name={artifact.name}
            path={artifact.path}
            result={result}
            mode={mdMode === "source" ? "source" : "rendered"}
          />
        ) : artifact.kind === "table" && result ? (
          <TableArtifactViewer
            path={artifact.path}
            result={result}
            mode={mdMode === "source" ? "source" : "rendered"}
            onOpenExternal={handleOpenExternal}
          />
        ) : artifact.kind === "document" && result ? (
          artifact.path.toLowerCase().endsWith(".pdf") ? (
            <PdfArtifactViewer
              name={artifact.name}
              path={artifact.path}
              result={result}
              onOpenExternal={handleOpenExternal}
            />
          ) : (
            <DocxArtifactViewer
              path={artifact.path}
              result={result}
              mode={mdMode === "source" ? "source" : "rendered"}
              onOpenExternal={handleOpenExternal}
            />
          )
        ) : artifact.kind === "data" && result ? (
          <DataArtifactViewer
            path={artifact.path}
            result={result}
            mode={mdMode === "source" ? "source" : "rendered"}
          />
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
              {tr("artifacts.oversizedImage", {
                size: formatArtifactBytes(result.size),
              })}
            </span>
            <p className="artifacts-degraded-hint">
              {tr("artifacts.oversizedImageHint")}
            </p>
            <code>{artifact.path}</code>
          </div>
        ) : (
          <div className="artifacts-degraded">
            <ImageIcon size={22} aria-hidden="true" />
            <span>
              {tr("artifacts.cannotPreviewImage", {
                size: result ? ` (${formatArtifactBytes(result.size)})` : "",
              })}
            </span>
            <code>{artifact.path}</code>
          </div>
        )}
      </div>

      {planRole === "walkthrough" &&
        !loading &&
        !error &&
        walkthroughImages.length > 0 && (
          <WalkthroughScreenshotsStrip
            taskId={task.id}
            images={walkthroughImages}
            onSelectArtifact={onSelectArtifact}
          />
        )}

      {planRole === "plan" &&
        !loading &&
        !error &&
        result &&
        !result.binary &&
        result.text != null && (
          <PlanReviewToolbar
            task={task}
            artifactPath={artifact.path}
            markdownText={result.text}
            version={latestVersion}
          />
        )}

      {artifact.kind === "image" && imagePreview && (
        <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
          <Dialog.Content className="artifacts-lightbox-dialog">
            <div className="artifacts-lightbox-header">
              <div className="artifacts-lightbox-info">
                <Dialog.Title className="artifacts-lightbox-title">
                  {artifact.name}
                </Dialog.Title>
                <Dialog.Description className="artifacts-lightbox-desc">
                  {artifact.inlineImage
                    ? tr("artifacts.source.userImage")
                    : artifact.path}
                  {naturalSize
                    ? ` · ${naturalSize.width} × ${naturalSize.height}`
                    : ""}
                  {` · ${formatArtifactBytes(imagePreview.size)}`}
                </Dialog.Description>
              </div>
              <div className="artifacts-lightbox-controls">
                <IconButton
                  label={tr("artifacts.lightboxZoomOut")}
                  disabled={
                    typeof lightboxZoom === "number" &&
                    lightboxZoom <= ZOOM_STEPS[0]
                  }
                  onClick={() => setLightboxZoom((prev) => stepZoom(prev, -1))}
                >
                  <ZoomOut size={14} aria-hidden="true" />
                </IconButton>
                <span className="artifacts-zoom-readout">
                  {formatZoomLabel(lightboxZoom)}
                </span>
                <IconButton
                  label={tr("artifacts.lightboxZoomIn")}
                  disabled={
                    typeof lightboxZoom === "number" &&
                    lightboxZoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]
                  }
                  onClick={() => setLightboxZoom((prev) => stepZoom(prev, 1))}
                >
                  <ZoomIn size={14} aria-hidden="true" />
                </IconButton>
                <button
                  type="button"
                  className="artifacts-zoom-btn"
                  aria-pressed={lightboxZoom === "fit"}
                  onClick={() => setLightboxZoom("fit")}
                >
                  {tr("artifacts.zoomFit")}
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
                  <IconButton label={tr("artifacts.closeLightbox")}>
                    <X size={14} aria-hidden="true" />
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
  const locale = useLocale();
  const tr = useT();
  const rightTab = useUiStore((state) => state.rightTab);
  const payload = useUiStore((state) => state.rightPanelPayload);
  const transcript = useTranscript(task.id, task.lastEventSeq);

  const [diffs, setDiffs] = useState<FileDiffSummary[]>([]);
  const [diffLoading, setDiffLoading] = useState(true);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ArtifactFilter>("all");
  const [sort, setSort] = useState<ArtifactSort>("recent");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adHocArtifact, setAdHocArtifact] = useState<ArtifactItem | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const lastRefreshAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedSignalRef = useRef(false);
  const syncedPlanKeysRef = useRef(new Set<string>());
  const consumedPayloadRef = useRef<RightPanelPayload | undefined>(undefined);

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
    void locale;
    const collected = collectArtifacts({
      diffs,
      items: transcript?.items ?? [],
      taskCwd: task.cwd,
    });
    return sortArtifacts(collected, sort);
  }, [diffs, transcript?.items, task.cwd, sort, locale]);

  const { pinned: pinnedPlans, regular: regularArtifacts } = useMemo(
    () => partitionPlanArtifacts(artifacts),
    [artifacts],
  );

  // Background-sync version snapshots and task.md checklist progress for pinned cards.
  useEffect(() => {
    if (pinnedPlans.length === 0) return;
    let cancelled = false;

    for (const { artifact, role } of pinnedPlans) {
      const syncKey = `${task.id}:${artifact.path}:${artifact.lastSeq}:${refreshTick}`;
      if (syncedPlanKeysRef.current.has(syncKey)) continue;
      syncedPlanKeysRef.current.add(syncKey);

      void api
        .fileRead(task.id, artifact.path)
        .then((res) => {
          if (cancelled || res.binary || res.text == null) return;
          recordPlanSnapshot(task.id, artifact.path, res.text, {
            seq: artifact.lastSeq,
          });
          if (role === "tasks") {
            setTaskChecklistCache(
              task.id,
              artifact.path,
              parseTaskChecklist(res.text),
              artifact.lastSeq,
            );
          }
        })
        .catch(() => {
          // Silently ignore background metadata fetch failures; detail view surfaces errors.
        });
    }

    return () => {
      cancelled = true;
    };
  }, [pinnedPlans, refreshTick, task.id]);

  const counts = useMemo(() => {
    const map: Record<ArtifactKind, number> = {
      markdown: 0,
      image: 0,
      table: 0,
      html: 0,
      document: 0,
      data: 0,
    };
    for (const item of artifacts) {
      map[item.kind] += 1;
    }
    return { all: artifacts.length, ...map };
  }, [artifacts]);

  const visiblePinned = useMemo(
    () => (filter === "all" || filter === "markdown" ? pinnedPlans : []),
    [filter, pinnedPlans],
  );

  const visibleRegular = useMemo(
    () => filterArtifacts(regularArtifacts, filter),
    [regularArtifacts, filter],
  );

  // Respond to openRightPanel("artifacts", { path }) requests once per payload object.
  useEffect(() => {
    if (
      rightTab !== "artifacts" ||
      !payload?.path ||
      consumedPayloadRef.current === payload
    ) {
      return;
    }
    const normalized = normalizeArtifactPath(payload.path, task.cwd);
    if (!normalized) return;
    const match = artifacts.find(
      (item) =>
        !item.inlineImage &&
        item.path.toLowerCase() === normalized.toLowerCase(),
    );
    if (match) {
      consumedPayloadRef.current = payload;
      setAdHocArtifact(null);
      setSelectedId(match.id);
      return;
    }
    const adHoc = createAdHocArtifact(payload.path, task.cwd);
    if (adHoc) {
      consumedPayloadRef.current = payload;
      setAdHocArtifact(adHoc);
      setSelectedId(adHoc.id);
    }
  }, [rightTab, payload, artifacts, task.cwd]);

  const selectedArtifact = useMemo(() => {
    const matched = artifacts.find((item) => item.id === selectedId);
    if (matched) return matched;
    if (adHocArtifact && adHocArtifact.id === selectedId) return adHocArtifact;
    return null;
  }, [adHocArtifact, artifacts, selectedId]);

  const handleManualRefresh = useCallback(() => {
    lastRefreshAtRef.current = Date.now();
    setRefreshTick((tick) => tick + 1);
  }, []);

  const handleJumpToTurn = useCallback(
    (artifact: ArtifactItem) => {
      if (artifact.lastSeq <= 0) return;
      useUiStore.getState().selectTaskAtSeq(task.id, artifact.lastSeq);
    },
    [task.id],
  );

  if (selectedArtifact) {
    return (
      <section
        className="artifacts-panel"
        aria-label={tr("artifacts.previewAria")}
      >
        <ArtifactDetailView
          key={selectedArtifact.id}
          task={task}
          artifact={selectedArtifact}
          allArtifacts={artifacts}
          onBack={() => {
            setAdHocArtifact(null);
            setSelectedId(null);
          }}
          onSelectArtifact={setSelectedId}
          onJumpToTurn={handleJumpToTurn}
        />
      </section>
    );
  }

  return (
    <section className="artifacts-panel" aria-label={tr("artifacts.panelAria")}>
      <header className="artifacts-toolbar">
        <fieldset
          className="artifacts-filters"
          aria-label={tr("artifacts.filterAria")}
        >
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            <span>{tr("common.all")}</span>
            <span className="artifacts-filter-count">{counts.all}</span>
          </button>
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "markdown"}
            onClick={() => setFilter("markdown")}
          >
            <span>{tr("artifacts.filterDocs")}</span>
            <span className="artifacts-filter-count">{counts.markdown}</span>
          </button>
          <button
            type="button"
            className="artifacts-filter-btn"
            aria-pressed={filter === "image"}
            onClick={() => setFilter("image")}
          >
            <span>{tr("artifacts.filterImages")}</span>
            <span className="artifacts-filter-count">{counts.image}</span>
          </button>
          {(counts.table > 0 || filter === "table") && (
            <button
              type="button"
              className="artifacts-filter-btn"
              aria-pressed={filter === "table"}
              onClick={() => setFilter("table")}
            >
              <span>{tr("artifacts.filterTables")}</span>
              <span className="artifacts-filter-count">{counts.table}</span>
            </button>
          )}
          {(counts.html > 0 || filter === "html") && (
            <button
              type="button"
              className="artifacts-filter-btn"
              aria-pressed={filter === "html"}
              onClick={() => setFilter("html")}
            >
              <span>{tr("artifacts.filterHtml")}</span>
              <span className="artifacts-filter-count">{counts.html}</span>
            </button>
          )}
          {(counts.document > 0 || filter === "document") && (
            <button
              type="button"
              className="artifacts-filter-btn"
              aria-pressed={filter === "document"}
              onClick={() => setFilter("document")}
            >
              <span>{tr("artifacts.filterDocuments")}</span>
              <span className="artifacts-filter-count">{counts.document}</span>
            </button>
          )}
          {(counts.data > 0 || filter === "data") && (
            <button
              type="button"
              className="artifacts-filter-btn"
              aria-pressed={filter === "data"}
              onClick={() => setFilter("data")}
            >
              <span>{tr("artifacts.filterData")}</span>
              <span className="artifacts-filter-count">{counts.data}</span>
            </button>
          )}
        </fieldset>

        <div className="artifacts-toolbar-actions">
          <Tooltip
            content={
              sort === "recent"
                ? tr("artifacts.sortByPathTooltip")
                : tr("artifacts.sortByRecentTooltip")
            }
          >
            <IconButton
              label={
                sort === "recent"
                  ? tr("artifacts.sortByPathAria")
                  : tr("artifacts.sortByRecentAria")
              }
              onClick={() =>
                setSort((prev) => (prev === "recent" ? "path" : "recent"))
              }
            >
              <ArrowUpDown size={13} aria-hidden="true" />
            </IconButton>
          </Tooltip>
          <IconButton
            label={tr("artifacts.refreshAria")}
            onClick={handleManualRefresh}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      {diffError && artifacts.length > 0 && (
        <div className="artifacts-error-banner" role="alert">
          <span>{tr("artifacts.syncFailed", { error: diffError })}</span>
          <Button onClick={handleManualRefresh}>{tr("common.retry")}</Button>
        </div>
      )}

      {diffLoading && artifacts.length === 0 ? (
        <div
          className="artifacts-loading"
          role="status"
          aria-label={tr("artifacts.loadingList")}
        >
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ) : diffError && artifacts.length === 0 ? (
        <EmptyState
          icon={<FileWarning size={22} aria-hidden="true" />}
          title={tr("artifacts.loadFailed")}
        >
          <p className="artifacts-empty-desc">{diffError}</p>
          <Button onClick={handleManualRefresh}>
            <RefreshCw size={12} aria-hidden="true" />
            {tr("common.retry")}
          </Button>
        </EmptyState>
      ) : artifacts.length === 0 ? (
        <EmptyState
          icon={<Layers size={22} aria-hidden="true" />}
          title={tr("artifacts.emptyTitle")}
        >
          <p className="artifacts-empty-desc">{tr("artifacts.emptyDesc")}</p>
        </EmptyState>
      ) : visiblePinned.length === 0 && visibleRegular.length === 0 ? (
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
              ? tr("artifacts.emptyImages")
              : filter === "markdown"
                ? tr("artifacts.emptyDocs")
                : tr("artifacts.emptyFiltered")
          }
        >
          <Button onClick={() => setFilter("all")}>
            {tr("artifacts.viewAll")}
          </Button>
        </EmptyState>
      ) : (
        <ScrollArea className="artifacts-scroll">
          {visiblePinned.length > 0 && (
            <section
              className="artifacts-plan-section"
              aria-label={tr("artifacts.plan.sectionAria")}
            >
              <div className="artifacts-plan-section-head">
                <span className="artifacts-plan-section-title">
                  {tr("artifacts.plan.sectionTitle")}
                </span>
                <span className="artifacts-plan-section-count">
                  {visiblePinned.length}
                </span>
              </div>
              <ul className="artifacts-plan-cards">
                {visiblePinned.map((entry) => (
                  <PinnedPlanCard
                    key={entry.artifact.id}
                    task={task}
                    entry={entry}
                    onSelect={setSelectedId}
                    onJumpToTurn={handleJumpToTurn}
                  />
                ))}
              </ul>
            </section>
          )}

          {visibleRegular.length > 0 && (
            <>
              {visiblePinned.length > 0 && (
                <div className="artifacts-list-divider">
                  <span>{tr("artifacts.plan.otherArtifacts")}</span>
                </div>
              )}
              <ul
                className="artifacts-list"
                aria-label={tr("artifacts.listAria")}
              >
                {visibleRegular.map((item) => {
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
                          ) : item.kind === "markdown" ||
                            item.kind === "document" ? (
                            <FileText size={15} />
                          ) : item.kind === "table" ? (
                            item.path.toLowerCase().endsWith(".xlsx") ? (
                              <FileSpreadsheet size={15} />
                            ) : (
                              <Table2 size={15} />
                            )
                          ) : item.kind === "html" ? (
                            <Globe size={15} />
                          ) : item.kind === "data" ? (
                            <FileCode2 size={15} />
                          ) : (
                            <ImageIcon size={15} />
                          )}
                        </span>
                        <span className="artifacts-item-main">
                          <span className="artifacts-item-top">
                            <span className="artifacts-item-name">
                              {item.name}
                            </span>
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
                                : item.directory ||
                                  tr("artifacts.workspaceRoot")}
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
            </>
          )}
        </ScrollArea>
      )}
    </section>
  );
}

/** Right-panel Artifacts tab: aggregates Markdown documents and images with inline preview and lightbox. */
export function ArtifactsPanel() {
  const tr = useT();
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="artifacts-panel">
        <EmptyState
          icon={<Layers size={22} aria-hidden="true" />}
          title={tr("common.noTaskSelected")}
        />
      </div>
    );
  }
  return <TaskArtifactsPanel key={task.id} task={task} />;
}
