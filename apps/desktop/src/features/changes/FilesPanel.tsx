import type {
  FileOpenTarget,
  FileReadResult,
  RemoteDirEntry,
  Task,
} from "@braid/protocol-ts";
import {
  ArrowUp,
  ArrowUpRight,
  FileCode2,
  FileWarning,
  FolderOpen,
  FolderSearch,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CodeViewer } from "../../components/code";
import {
  Button,
  EmptyState,
  IconButton,
  Skeleton,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import "./changes.css";

const OVERSIZED_FILE_BYTES = 1_500_000;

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
  const rightTab = useUiStore((s) => s.rightTab);
  const payload = useUiStore((s) => s.rightPanelPayload);

  const sshHostId = useWorkspacesStore(
    (state) =>
      state.workspaces.find(({ id }) => id === task.workspaceId)?.sshHostId,
  );
  const [directory, setDirectory] = useState(task.cwd);
  const [remoteEntries, setRemoteEntries] = useState<RemoteDirEntry[]>([]);
  const [browseError, setBrowseError] = useState("");
  const [activePath, setActivePath] = useState<string | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [result, setResult] = useState<FileReadResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forceLarge, setForceLarge] = useState(false);

  useEffect(() => {
    if (rightTab === "files" && payload?.path) {
      setActivePath(payload.path);
      setShowPicker(false);
    }
  }, [rightTab, payload?.path]);

  useEffect(() => {
    if (sshHostId) return;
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
  }, [sshHostId, task.workspaceId]);

  useEffect(() => {
    if (!sshHostId) return;
    let cancelled = false;
    setBrowseError("");
    const root = task.cwd === "/" ? "/" : `${task.cwd.replace(/\/$/, "")}/`;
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
  }, [sshHostId, directory, task.cwd]);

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

    void api
      .fileRead(task.id, activePath)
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
  }, [task.id, activePath]);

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

  const openFile = (target: FileOpenTarget) => {
    void api
      .taskOpenFile(task.id, activePath, target)
      .catch((err) => toast(errorMessage(err), "error"));
  };

  const oversized =
    result !== null &&
    !result.binary &&
    result.size > OVERSIZED_FILE_BYTES &&
    !forceLarge;

  return (
    <section className="files-panel" aria-label="文件预览">
      <span className="sr-only">FilesPanel</span>
      <header className="files-toolbar">
        <nav
          className="files-breadcrumb"
          aria-label="文件路径面包屑"
          title={activePath ?? undefined}
        >
          {segments.length === 0 ? (
            <span>工作区文件</span>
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
        {(sshHostId || workspaceFiles.length > 0) && (
          <IconButton
            label={showPicker ? "返回预览" : "浏览"}
            onClick={() => setShowPicker((prev) => !prev)}
          >
            <FolderOpen size={12} aria-hidden="true" />
          </IconButton>
        )}
        {!sshHostId && (
          <>
            <IconButton
              label="在资源管理器中打开"
              onClick={() => openFile("explorer")}
            >
              <FolderSearch size={13} aria-hidden="true" />
            </IconButton>
            <IconButton label="在编辑器打开" onClick={() => openFile("editor")}>
              <ArrowUpRight size={13} aria-hidden="true" />
            </IconButton>
          </>
        )}
      </header>

      {showPicker || !activePath ? (
        <div className="files-picker">
          {sshHostId ? (
            <ul className="files-picker-list" aria-label="远端工作区文件列表">
              {browseError && <li role="alert">{browseError}</li>}
              {directory !== task.cwd && (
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
                    <span>上级目录</span>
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
                        setActivePath(
                          entry.path.slice(
                            task.cwd.length + (task.cwd === "/" ? 0 : 1),
                          ),
                        );
                        setShowPicker(false);
                      }
                    }}
                  >
                    {entry.isDir ? (
                      <FolderOpen size={13} aria-hidden="true" />
                    ) : (
                      <FileCode2 size={13} aria-hidden="true" />
                    )}
                    <span>{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : workspaceFiles.length > 0 ? (
            <ul className="files-picker-list" aria-label="工作区文件列表">
              {workspaceFiles.map((filePath) => (
                <li key={filePath}>
                  <button
                    type="button"
                    className="files-picker-item"
                    onClick={() => {
                      setActivePath(filePath);
                      setShowPicker(false);
                    }}
                  >
                    <FileCode2 size={13} aria-hidden="true" />
                    <span>{filePath}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={<FileCode2 size={22} aria-hidden="true" />}
              title="从会话中点击文件路径即可在此预览"
            />
          )}
        </div>
      ) : (
        <div className="files-content">
          {loading ? (
            <div
              className="changes-loading"
              role="status"
              aria-label="读取文件"
            >
              <Skeleton />
              <Skeleton />
              <Skeleton />
            </div>
          ) : error ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>无法读取文件：{error}</span>
              <code>{activePath}</code>
            </div>
          ) : result?.binary ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                二进制文件（{formatBytes(result.size)}），不支持文本预览
              </span>
              <code>{activePath}</code>
            </div>
          ) : result && result.text == null ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>文件超过预览上限（{formatBytes(result.size)}）</span>
            </div>
          ) : oversized && result ? (
            <div className="changes-degraded">
              <FileWarning size={20} aria-hidden="true" />
              <span>
                文件较大（{formatBytes(result.size)}），已延迟渲染以免卡顿
              </span>
              <Button onClick={() => setForceLarge(true)}>仍然加载</Button>
            </div>
          ) : result ? (
            <CodeViewer path={activePath} text={result.text ?? ""} />
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Right-panel Files tab: read-only CodeMirror preview with breadcrumb and editor launch. */
export function FilesPanel() {
  const task = useSelectedTask();
  if (!task) {
    return (
      <div className="files-panel">
        <span className="sr-only">FilesPanel</span>
        <EmptyState title="未选择任务" />
      </div>
    );
  }
  return <TaskFilesPanel key={task.id} task={task} />;
}
