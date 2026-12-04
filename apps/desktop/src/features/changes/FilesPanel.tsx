import type { FileReadResult, Task } from "@braid/protocol-ts";
import { ArrowUpRight, FileCode2, FileWarning, FolderOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CodeViewer } from "../../components/code";
import { Button, EmptyState, Skeleton, toast } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSelectedTask, useUiStore } from "../../stores/ui";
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
  }, [task.workspaceId]);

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
    const parts = activePath.split(/[\\/]+/).filter(Boolean);
    return parts.map((label, idx) => ({
      label,
      prefix: parts.slice(0, idx + 1).join("/"),
      isLeaf: idx === parts.length - 1,
    }));
  }, [activePath]);

  const openInEditor = () => {
    void api
      .workspaceOpenExternal(task.workspaceId, "editor")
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
        <nav className="files-breadcrumb" aria-label="文件路径面包屑">
          {segments.length === 0 ? (
            <span>工作区文件</span>
          ) : (
            segments.map((segment, idx) => (
              <span
                key={segment.prefix}
                className={segment.isLeaf ? "files-breadcrumb-leaf" : undefined}
                title={activePath ?? undefined}
              >
                {idx > 0 && <span className="files-breadcrumb-sep"> / </span>}
                {segment.label}
              </span>
            ))
          )}
        </nav>
        {workspaceFiles.length > 0 && (
          <Button onClick={() => setShowPicker((prev) => !prev)}>
            <FolderOpen size={12} aria-hidden="true" />
            {showPicker ? "返回预览" : "浏览"}
          </Button>
        )}
        <Button onClick={openInEditor}>
          <ArrowUpRight size={12} aria-hidden="true" />
          在编辑器打开
        </Button>
      </header>

      {showPicker || !activePath ? (
        <div className="files-picker">
          {workspaceFiles.length > 0 ? (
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
