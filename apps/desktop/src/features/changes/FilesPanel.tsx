import type {
  FileOpenTarget,
  FileReadResult,
  RemoteDirEntry,
  Task,
} from "@braid/protocol-ts";
import {
  ArrowUp,
  ArrowUpRight,
  Eye,
  FileCode2,
  FileWarning,
  FolderOpen,
  FolderSearch,
  MessageSquare,
  ShieldAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CodeViewer } from "../../components/code";
import { Markdown } from "../../components/markdown";
import {
  Button,
  EmptyState,
  IconButton,
  ScrollArea,
  Skeleton,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import {
  normalizeReviewPath,
  type ReviewComment,
} from "../../stores/review-comments";
import {
  type TranscriptItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  extractPathsFromMarkdown,
  normalizeArtifactPath,
  resolveRelativeArtifactPath,
} from "../artifacts/artifacts";
import { relativeWorkspacePath } from "../conversation/rows";
import { parseRemoteProviderId } from "../settings/provider-meta";
import {
  FileCommentsList,
  InlineCommentBar,
  useInlineComments,
} from "./InlineCommentBar";
import "./changes.css";

const OVERSIZED_FILE_BYTES = 1_500_000;

function isMarkdownFile(filePath: string | null): boolean {
  if (!filePath) return false;
  const cleaned = filePath.replace(/[#?].*$/, "").trim();
  return /\.(?:md|markdown|mdx)$/i.test(cleaned);
}

function extractBareFilename(filePath: string): string | null {
  const cleaned = filePath.trim().replace(/^(?:\.\/)+/, "");
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned === ".." ||
    /[\\/]/.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function pathLeaf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) || "/" : normalized;
}

function normalizeRootForMatch(raw: string): string {
  const replaced = raw.trim().replace(/\\/g, "/");
  const stripped =
    replaced.length > 1 ? replaced.replace(/\/+$/, "") : replaced;
  return /^[A-Za-z]:\//.test(stripped) ? stripped.toLowerCase() : stripped;
}

function matchAdditionalRoot(
  filePath: string,
  roots: readonly string[],
): { root: string; label: string; rel: string } | null {
  if (roots.length === 0) return null;
  const normalizedPath = filePath.replace(/\\/g, "/");
  const comparablePath = /^[A-Za-z]:\//.test(normalizedPath)
    ? normalizedPath.toLowerCase()
    : normalizedPath;
  for (const root of roots) {
    const rootKey = normalizeRootForMatch(root);
    if (!rootKey) continue;
    const prefix = rootKey === "/" ? "/" : `${rootKey}/`;
    if (comparablePath.startsWith(prefix)) {
      const rel = normalizedPath.slice(prefix.length);
      if (rel) {
        return { root, label: pathLeaf(root), rel };
      }
    }
  }
  return null;
}

const TOOL_INPUT_PATH_KEYS = [
  "path",
  "Path",
  "filePath",
  "file_path",
  "targetFile",
  "TargetFile",
  "absolutePath",
  "AbsolutePath",
  "file",
  "filename",
] as const;

function extractToolInputPaths(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of TOOL_INPUT_PATH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      out.push(value.trim());
    }
  }
  return out;
}

function isRelativeWorkspaceSubpath(path: string): boolean {
  return (
    Boolean(path) &&
    path !== "." &&
    path !== ".." &&
    !path.startsWith("../") &&
    !path.startsWith("/") &&
    !/^[A-Za-z]:\//.test(path)
  );
}

function collectTranscriptRawPaths(items: readonly TranscriptItem[]): string[] {
  const rawCandidates: string[] = [];

  for (const item of items) {
    if (item.kind === "file") {
      rawCandidates.push(item.path);
    } else if (item.kind === "tool") {
      for (const loc of item.locations) {
        rawCandidates.push(loc.path);
      }
      rawCandidates.push(...extractToolInputPaths(item.input));
    } else if (item.kind === "agent") {
      for (const candidate of extractPathsFromMarkdown(item.text)) {
        rawCandidates.push(candidate);
      }
      for (const match of item.text.matchAll(/`([^`\r\n]+)`/g)) {
        const candidate = match[1].trim();
        if (/[\\/]/.test(candidate)) rawCandidates.push(candidate);
      }
    }
  }

  return rawCandidates;
}

function resolveTranscriptCandidate(
  taskCwd: string,
  raw: string,
  requireSubdir: boolean,
): string | null {
  const rel = relativeWorkspacePath(taskCwd, raw);
  if (
    isRelativeWorkspaceSubpath(rel) &&
    (!requireSubdir || rel.includes("/"))
  ) {
    return rel;
  }
  const approvedArtifact = normalizeArtifactPath(raw, taskCwd);
  if (approvedArtifact && (!requireSubdir || approvedArtifact.includes("/"))) {
    return approvedArtifact;
  }
  return null;
}

function collectTranscriptMatchingPaths(
  taskId: string,
  taskCwd: string,
  bareFilename: string,
): string[] {
  const items = useTranscriptStore.getState().tasks[taskId]?.items;
  if (!items || items.length === 0) return [];
  const target = bareFilename.toLowerCase();
  const rawCandidates = collectTranscriptRawPaths(items);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    const candidate = resolveTranscriptCandidate(taskCwd, raw, true);
    if (!candidate) continue;
    if (pathLeaf(candidate).toLowerCase() !== target) continue;
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(candidate);
    }
  }
  return out;
}

function collectScratchTranscriptFiles(
  items: readonly TranscriptItem[] | undefined,
  taskCwd: string,
): string[] {
  if (!items || items.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null) => {
    if (!candidate) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };

  for (const item of items) {
    if (item.kind === "file") {
      push(resolveTranscriptCandidate(taskCwd, item.path, false));
    } else if (item.kind === "tool") {
      for (const loc of item.locations) {
        push(resolveTranscriptCandidate(taskCwd, loc.path, false));
      }
      for (const raw of extractToolInputPaths(item.input)) {
        push(resolveTranscriptCandidate(taskCwd, raw, false));
      }
    } else if (item.kind === "agent") {
      for (const raw of extractPathsFromMarkdown(item.text)) {
        push(normalizeArtifactPath(raw, taskCwd));
      }
    }
  }

  return out;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

function TaskFilesPanel({ task }: { task: Task }) {
  const t = useT();
  const rightTab = useUiStore((s) => s.rightTab);
  const payload = useUiStore((s) => s.rightPanelPayload);

  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );
  const workspaceSshHostId = workspace?.sshHostId;
  const additionalPaths = useMemo(
    () => workspace?.additionalPaths ?? [],
    [workspace?.additionalPaths],
  );
  const additionalPathsKey = additionalPaths.join("\0");
  const sshHostId =
    workspaceSshHostId ?? parseRemoteProviderId(task.provider)?.hostId;
  const isScratch = isScratchWorkspace(task.workspaceId);
  const transcriptItems = useTranscriptStore(
    (state) => state.tasks[task.id]?.items,
  );
  const [activeRemoteRoot, setActiveRemoteRoot] = useState(task.cwd);
  const [selectedLocalRoot, setSelectedLocalRoot] = useState<string>("all");
  const [directory, setDirectory] = useState(task.cwd);
  const [remoteEntries, setRemoteEntries] = useState<RemoteDirEntry[]>([]);
  const [browseError, setBrowseError] = useState("");
  const [activePath, setActivePath] = useState<string | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const scratchFiles = useMemo(
    () =>
      isScratch && !sshHostId
        ? collectScratchTranscriptFiles(transcriptItems, task.cwd)
        : [],
    [isScratch, sshHostId, transcriptItems, task.cwd],
  );
  const pickerFiles = isScratch && !sshHostId ? scratchFiles : workspaceFiles;
  const visibleLocalFiles = useMemo(() => {
    if (sshHostId || isScratch || additionalPaths.length === 0) {
      return pickerFiles;
    }
    if (selectedLocalRoot === "all") return pickerFiles;
    if (selectedLocalRoot === "primary") {
      return pickerFiles.filter(
        (filePath) => !matchAdditionalRoot(filePath, additionalPaths),
      );
    }
    return pickerFiles.filter(
      (filePath) => matchAdditionalRoot(filePath, [selectedLocalRoot]) !== null,
    );
  }, [sshHostId, isScratch, additionalPaths, pickerFiles, selectedLocalRoot]);
  const [showPicker, setShowPicker] = useState(false);
  const [result, setResult] = useState<FileReadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    denied: boolean;
    sensitiveBlocked?: boolean;
    candidates?: string[];
  } | null>(null);
  const [explicitLoading, setExplicitLoading] = useState(false);
  const [forceLarge, setForceLarge] = useState(false);
  const [mdMode, setMdMode] = useState<"rendered" | "source">("rendered");
  const inlineComments = useInlineComments(task.id, activePath);
  const { commentCounts, fileComments } = inlineComments;
  const isMarkdown = isMarkdownFile(activePath);

  useEffect(() => {
    if (rightTab === "files" && payload?.path) {
      setActivePath(payload.path);
      setShowPicker(false);
    }
  }, [rightTab, payload]);

  useEffect(() => {
    setActiveRemoteRoot((prev) =>
      prev === task.cwd || additionalPaths.includes(prev) ? prev : task.cwd,
    );
    setSelectedLocalRoot((prev) =>
      prev === "all" || prev === "primary" || additionalPaths.includes(prev)
        ? prev
        : "all",
    );
  }, [task.cwd, additionalPaths]);

  useEffect(() => {
    if (sshHostId || isScratch) return;
    void additionalPathsKey;
    let cancelled = false;
    void api
      .workspaceSearchFiles(task.workspaceId, "", 50)
      .then((files) => {
        if (!cancelled) setWorkspaceFiles(files);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sshHostId, isScratch, task.workspaceId, additionalPathsKey]);

  useEffect(() => {
    if (!sshHostId) return;
    let cancelled = false;
    setBrowseError("");
    const root =
      activeRemoteRoot === "/"
        ? "/"
        : `${activeRemoteRoot.replace(/\/$/, "")}/`;
    void api
      .sshListDir(sshHostId, directory)
      .then((entries) => {
        if (cancelled) return;
        setRemoteEntries(entries.filter(({ path }) => path.startsWith(root)));
      })
      .catch((err) => {
        if (!cancelled) {
          setRemoteEntries([]);
          setBrowseError(errorMessage(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sshHostId, directory, activeRemoteRoot]);

  useEffect(() => {
    if (!activePath) {
      setResult(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setForceLarge(false);
    setMdMode("rendered");

    void api
      .fileRead(task.id, activePath)
      .then((res) => {
        if (cancelled) return;
        setResult(res);
        setLoading(false);
      })
      .catch(async (err) => {
        if (cancelled) return;
        setResult(null);
        const message = errorMessage(err);
        const sensitiveBlocked = /sensitive_path/i.test(message);
        const denied =
          sensitiveBlocked ||
          err?.code === "invalid_path" ||
          /path escapes workspace|invalid_path/i.test(message);
        const notFound =
          err?.code === "not_found" ||
          /not found|no such file|os error 2/i.test(message);
        const bare =
          !denied && notFound ? extractBareFilename(activePath) : null;

        if (bare) {
          const targetLower = bare.toLowerCase();
          const transcriptMatches = collectTranscriptMatchingPaths(
            task.id,
            task.cwd,
            bare,
          );
          let searchMatches: string[] = [];
          if (!isScratch && !sshHostId) {
            try {
              const searched = await api.workspaceSearchFiles(
                task.workspaceId,
                bare,
                25,
              );
              searchMatches = searched
                .map((p) => p.replace(/\\/g, "/"))
                .filter(
                  (p) =>
                    p.includes("/") &&
                    pathLeaf(p).toLowerCase() === targetLower,
                );
            } catch {
              searchMatches = [];
            }
          }
          if (cancelled) return;

          const deduped: string[] = [];
          const seen = new Set<string>();
          for (const candidate of [...transcriptMatches, ...searchMatches]) {
            const key = candidate.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              deduped.push(candidate);
            }
          }

          if (deduped.length === 1) {
            setActivePath(deduped[0]);
            return;
          }
          if (deduped.length > 1) {
            setError({ message, denied: false, candidates: deduped });
            setLoading(false);
            return;
          }
        }

        if (cancelled) return;
        setError({ message, denied, sensitiveBlocked });
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, task.cwd, task.workspaceId, activePath, isScratch, sshHostId]);

  const segments = useMemo(() => {
    if (!activePath) return [];
    const parts = activePath.split(sshHostId ? "/" : /[\\/]+/).filter(Boolean);
    const segments = parts.map((label, index) => ({
      label,
      path: parts.slice(0, index + 1).join("/"),
    }));
    const leaf = segments.at(-1);
    return segments.length > 3 && leaf
      ? [segments[0], { label: "…", path: "" }, leaf]
      : segments;
  }, [activePath, sshHostId]);

  const openFile = (target: FileOpenTarget, allowExternal?: boolean) => {
    const explicit = allowExternal ?? result?.scope === "explicitExternal";
    const request = explicit
      ? api.taskOpenFile(task.id, activePath, target, true)
      : api.taskOpenFile(task.id, activePath, target);
    void request.catch((err) => toast(errorMessage(err), "error"));
  };

  const handlePreviewExternalOnce = async () => {
    if (!activePath || explicitLoading) return;
    setExplicitLoading(true);
    try {
      const res = await api.fileReadExternal(task.id, activePath);
      setResult(res);
      setError(null);
    } catch (err) {
      const message = errorMessage(err);
      const sensitiveBlocked = /sensitive_path/i.test(message);
      const errCode =
        err && typeof err === "object" && "code" in err ? String(err.code) : "";
      setError({
        message,
        denied: sensitiveBlocked || errCode === "invalid_path",
        sensitiveBlocked,
      });
    } finally {
      setExplicitLoading(false);
    }
  };

  const resolveMarkdownPath = useCallback(
    (hrefPath: string) =>
      (activePath
        ? resolveRelativeArtifactPath(activePath, hrefPath, task.cwd)
        : null) ??
      normalizeArtifactPath(hrefPath, task.cwd) ??
      hrefPath,
    [activePath, task.cwd],
  );

  const handleOpenMarkdownRef = useCallback(
    (hrefPath: string) => {
      setActivePath(resolveMarkdownPath(hrefPath));
      setShowPicker(false);
    },
    [resolveMarkdownPath],
  );

  const handleOpenMarkdownExternal = useCallback(
    (hrefPath: string) => {
      void api
        .taskOpenFile(task.id, resolveMarkdownPath(hrefPath), "editor")
        .catch((err) => toast(errorMessage(err), "error"));
    },
    [resolveMarkdownPath, task.id],
  );

  const handleStartEditComment = useCallback(
    (comment: ReviewComment) => {
      setMdMode("source");
      inlineComments.onStartEdit(comment);
    },
    [inlineComments.onStartEdit],
  );

  const oversized =
    result !== null &&
    !result.binary &&
    result.size > OVERSIZED_FILE_BYTES &&
    !forceLarge;

  return (
    <section className="files-panel" aria-label={t("files.panelAria")}>
      <span className="sr-only">FilesPanel</span>
      <header className="files-toolbar">
        <nav
          className="files-breadcrumb"
          aria-label={t("files.breadcrumbAria")}
          title={activePath ?? undefined}
        >
          {segments.length === 0 ? (
            <span>{t("files.workspaceFiles")}</span>
          ) : (
            segments.flatMap((segment, idx) => {
              const part = (
                <span
                  key={`part-${segment.path}`}
                  className={
                    idx === segments.length - 1
                      ? "files-breadcrumb-leaf"
                      : "files-breadcrumb-directory"
                  }
                >
                  {segment.label}
                </span>
              );
              return idx === 0
                ? [part]
                : [
                    <span
                      className="files-breadcrumb-sep"
                      aria-hidden="true"
                      key={`slash-${segment.path}`}
                    >
                      /
                    </span>,
                    part,
                  ];
            })
          )}
        </nav>
        {isMarkdown && !showPicker && activePath && (
          <fieldset
            className="files-mode-toggle"
            aria-label={t("artifacts.previewModeAria")}
          >
            <button
              type="button"
              aria-pressed={mdMode === "rendered"}
              onClick={() => setMdMode("rendered")}
            >
              {t("artifacts.modeRendered")}
            </button>
            <button
              type="button"
              aria-pressed={mdMode === "source"}
              onClick={() => setMdMode("source")}
            >
              {t("artifacts.modeSource")}
            </button>
          </fieldset>
        )}
        {(sshHostId || pickerFiles.length > 0) && (
          <IconButton
            label={showPicker ? t("files.backToPreview") : t("files.browse")}
            onClick={() => setShowPicker((prev) => !prev)}
          >
            <FolderOpen size={12} aria-hidden="true" />
          </IconButton>
        )}
        {!sshHostId && (
          <>
            <IconButton
              label={t("common.openInExplorer")}
              onClick={() => openFile("explorer")}
            >
              <FolderSearch size={13} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t("common.openInEditor")}
              onClick={() => openFile("editor")}
            >
              <ArrowUpRight size={13} aria-hidden="true" />
            </IconButton>
          </>
        )}
      </header>

      {showPicker || !activePath ? (
        <div className="files-picker">
          {!isScratch && additionalPaths.length > 0 && (
            <div
              className="files-root-bar"
              role="tablist"
              aria-label={t("files.rootSwitcherAria")}
            >
              {!sshHostId && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedLocalRoot === "all"}
                  className="files-root-tab"
                  onClick={() => setSelectedLocalRoot("all")}
                >
                  {t("files.allRoots")}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={
                  sshHostId
                    ? activeRemoteRoot === task.cwd
                    : selectedLocalRoot === "primary"
                }
                className="files-root-tab"
                title={task.cwd}
                onClick={() => {
                  if (sshHostId) {
                    setActiveRemoteRoot(task.cwd);
                    setDirectory(task.cwd);
                    setRemoteEntries([]);
                  } else {
                    setSelectedLocalRoot("primary");
                  }
                }}
              >
                {t("files.primaryRoot")}
              </button>
              {additionalPaths.map((extraRoot) => {
                const selected = sshHostId
                  ? activeRemoteRoot === extraRoot
                  : selectedLocalRoot === extraRoot;
                return (
                  <button
                    key={extraRoot}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="files-root-tab"
                    title={extraRoot}
                    onClick={() => {
                      if (sshHostId) {
                        setActiveRemoteRoot(extraRoot);
                        setDirectory(extraRoot);
                        setRemoteEntries([]);
                      } else {
                        setSelectedLocalRoot(extraRoot);
                      }
                    }}
                  >
                    {pathLeaf(extraRoot)}
                  </button>
                );
              })}
            </div>
          )}
          {sshHostId ? (
            <ScrollArea className="files-picker-scroll">
              <ul
                className="files-picker-list"
                aria-label={t("files.remoteListAria")}
              >
                {browseError && <li role="alert">{browseError}</li>}
                {directory !== activeRemoteRoot && (
                  <li>
                    <button
                      type="button"
                      className="files-picker-item"
                      onClick={() =>
                        setDirectory(
                          directory.slice(0, directory.lastIndexOf("/")) || "/",
                        )
                      }
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                      <span className="files-picker-item-path">
                        {t("sidebar.remote.parentDir")}
                      </span>
                    </button>
                  </li>
                )}
                {remoteEntries.map((entry) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      className="files-picker-item"
                      onClick={() => {
                        if (entry.isDir) {
                          setDirectory(entry.path);
                          setRemoteEntries([]);
                        } else {
                          const targetPath =
                            activeRemoteRoot === task.cwd
                              ? entry.path.slice(
                                  task.cwd.length + (task.cwd === "/" ? 0 : 1),
                                )
                              : entry.path;
                          setActivePath(targetPath);
                          setShowPicker(false);
                        }
                      }}
                    >
                      {entry.isDir ? (
                        <FolderOpen size={13} aria-hidden="true" />
                      ) : (
                        <FileCode2 size={13} aria-hidden="true" />
                      )}
                      <span className="files-picker-item-path">
                        {entry.name}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          ) : visibleLocalFiles.length > 0 ? (
            <ScrollArea className="files-picker-scroll">
              <ul
                className="files-picker-list"
                aria-label={t("files.localListAria")}
              >
                {visibleLocalFiles.map((filePath) => {
                  const count =
                    commentCounts.get(normalizeReviewPath(filePath)) ?? 0;
                  const extraMatch = matchAdditionalRoot(
                    filePath,
                    additionalPaths,
                  );
                  return (
                    <li key={filePath}>
                      <button
                        type="button"
                        className="files-picker-item"
                        title={filePath}
                        onClick={() => {
                          setActivePath(filePath);
                          setShowPicker(false);
                        }}
                      >
                        <FileCode2 size={13} aria-hidden="true" />
                        {extraMatch && selectedLocalRoot === "all" && (
                          <span className="files-picker-root-badge">
                            {extraMatch.label}
                          </span>
                        )}
                        <span className="files-picker-item-path">
                          {extraMatch ? extraMatch.rel : filePath}
                        </span>
                        {count > 0 && (
                          <span className="changes-comment-badge">
                            <MessageSquare size={10} aria-hidden="true" />
                            <span>{count}</span>
                            <span className="sr-only">
                              {t("changes.commentFileCountAria", { count })}
                            </span>
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </ScrollArea>
          ) : (
            <EmptyState
              icon={<FileCode2 size={22} aria-hidden="true" />}
              title={t("files.emptyTitle")}
            />
          )}
        </div>
      ) : (
        <div className="files-content">
          {loading ? (
            <div
              className="changes-loading"
              role="status"
              aria-label={t("files.loading")}
            >
              <Skeleton />
              <Skeleton />
              <Skeleton />
            </div>
          ) : error ? (
            <div className="changes-degraded">
              {error.sensitiveBlocked ? (
                <ShieldAlert size={20} aria-hidden="true" />
              ) : (
                <FileWarning size={20} aria-hidden="true" />
              )}
              {error.sensitiveBlocked ? (
                <span>{t("files.sensitiveBlocked")}</span>
              ) : error.denied ? (
                <>
                  <span>{t("files.outsideWorkspace")}</span>
                  <div className="files-denied-actions">
                    <Button
                      variant="primary"
                      disabled={explicitLoading}
                      onClick={() => void handlePreviewExternalOnce()}
                    >
                      <Eye size={13} aria-hidden="true" />
                      {explicitLoading
                        ? t("files.previewingOnce")
                        : t("files.previewOnce")}
                    </Button>
                    {!sshHostId && (
                      <>
                        <Button onClick={() => openFile("editor", true)}>
                          <ArrowUpRight size={13} aria-hidden="true" />
                          {t("common.openInEditor")}
                        </Button>
                        <Button onClick={() => openFile("explorer", true)}>
                          <FolderSearch size={13} aria-hidden="true" />
                          {t("common.openInExplorer")}
                        </Button>
                      </>
                    )}
                    <Button
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(activePath);
                          toast(t("artifacts.copiedPath"));
                        } catch {
                          toast(t("common.copyFailed"), "error");
                        }
                      }}
                    >
                      {t("common.copyPath")}
                    </Button>
                  </div>
                </>
              ) : (
                <span>{t("files.readError", { error: error.message })}</span>
              )}
              <code>{activePath}</code>
              {error.candidates && error.candidates.length > 0 && (
                <div className="files-candidates">
                  <span className="files-candidates-label">
                    {t("files.matchingCandidates")}
                  </span>
                  <ul
                    className="files-candidates-list"
                    aria-label={t("files.matchingCandidatesAria")}
                  >
                    {error.candidates.map((candidate) => (
                      <li key={candidate}>
                        <button
                          type="button"
                          className="files-picker-item"
                          onClick={() => {
                            setActivePath(candidate);
                            setShowPicker(false);
                          }}
                        >
                          <FileCode2 size={13} aria-hidden="true" />
                          <span className="files-picker-item-path">
                            {candidate}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : result?.mimeType?.startsWith("image/") && result.dataBase64 ? (
            <>
              {(result.scope === "otherWorkspace" ||
                result.scope === "transcriptExternal" ||
                result.scope === "explicitExternal") && (
                <div
                  className="files-scope-banner"
                  data-testid="files-scope-banner"
                  data-scope={result.scope}
                >
                  {result.scope === "otherWorkspace"
                    ? t("files.scopeOtherWorkspace", {
                        name: result.workspaceName ?? "",
                      })
                    : t("files.scopeExternal")}
                </div>
              )}
              <ScrollArea className="files-md-scroll">
                <div className="files-image-preview">
                  <img
                    src={`data:${result.mimeType};base64,${result.dataBase64}`}
                    alt={pathLeaf(activePath)}
                  />
                </div>
              </ScrollArea>
            </>
          ) : result?.binary ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                {t("files.binaryError", { size: formatBytes(result.size) })}
              </span>
              <code>{activePath}</code>
            </div>
          ) : result && result.text == null ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                {t("files.oversizedLimit", { size: formatBytes(result.size) })}
              </span>
            </div>
          ) : oversized && result ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                {t("files.oversizedDelay", { size: formatBytes(result.size) })}
              </span>
              <Button onClick={() => setForceLarge(true)}>
                {t("files.loadAnyway")}
              </Button>
            </div>
          ) : result ? (
            <>
              {(result.scope === "otherWorkspace" ||
                result.scope === "transcriptExternal" ||
                result.scope === "explicitExternal") && (
                <div
                  className="files-scope-banner"
                  data-testid="files-scope-banner"
                  data-scope={result.scope}
                >
                  {result.scope === "otherWorkspace"
                    ? t("files.scopeOtherWorkspace", {
                        name: result.workspaceName ?? "",
                      })
                    : t("files.scopeExternal")}
                </div>
              )}
              <FileCommentsList
                comments={fileComments}
                editingId={inlineComments.editingComment?.id}
                onEdit={handleStartEditComment}
                onDelete={inlineComments.onDelete}
              />
              <InlineCommentBar
                draft={inlineComments.commentDraft}
                editing={inlineComments.editingComment}
                onSaveNew={inlineComments.onSaveNew}
                onSaveEdit={inlineComments.onSaveEdit}
                onCancel={inlineComments.onCancel}
              />
              {isMarkdown && mdMode === "rendered" ? (
                <ScrollArea className="files-md-scroll">
                  <div className="files-md-content">
                    <Markdown
                      imageContext={{
                        taskId: task.id,
                        cwd: task.cwd,
                        workspaceId: isScratch ? null : task.workspaceId,
                        basePath: activePath,
                      }}
                      onOpenFile={handleOpenMarkdownRef}
                      onOpenExternal={
                        sshHostId ? undefined : handleOpenMarkdownExternal
                      }
                    >
                      {result.text ?? ""}
                    </Markdown>
                  </div>
                </ScrollArea>
              ) : (
                <CodeViewer
                  path={activePath}
                  text={result.text ?? ""}
                  comments={fileComments}
                  onRequestComment={inlineComments.onRequestComment}
                  onSelectComment={inlineComments.onSelectComment}
                />
              )}
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Right-panel Files tab: read-only CodeMirror and Markdown preview with breadcrumb and editor launch. */
export function FilesPanel() {
  const t = useT();
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="files-panel">
        <span className="sr-only">FilesPanel</span>
        <EmptyState title={t("common.noTaskSelected")} />
      </div>
    );
  }
  return <TaskFilesPanel key={task.id} task={task} />;
}
