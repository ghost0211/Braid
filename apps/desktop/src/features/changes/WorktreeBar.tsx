import type { MergeStrategy, Task } from "@braid/protocol-ts";
import {
  AlertTriangle,
  ExternalLink,
  GitBranch,
  LoaderCircle,
} from "lucide-react";
import { useState } from "react";
import {
  Button,
  Dialog,
  Switch,
  Textarea,
  Tooltip,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import "./worktree.css";

export interface WorktreeBarProps {
  task: Task;
  /** Optional callback triggered after a successful merge, commit, or discard. */
  onAfterAction?: () => void;
}

interface MergeConflictState {
  message: string;
  files: string[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

function errorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

/** Extracts conflicted file paths from a backend merge-conflict error message. */
export function parseMergeConflictFiles(error: unknown): string[] {
  const text = errorMessage(error);
  const files: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      files.push(trimmed);
    }
  };

  let inConflictList = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.includes("冲突文件：") || trimmed.includes("冲突文件:")) {
      inConflictList = true;
      continue;
    }
    if (inConflictList && trimmed.startsWith("- ")) {
      pushUnique(trimmed.slice(2));
      continue;
    }
    const gitMatch = /^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+)$/i.exec(
      trimmed,
    );
    if (gitMatch?.[1]) {
      pushUnique(gitMatch[1]);
    }
  }

  return files;
}

/** Returns whether an IPC error represents a Git merge conflict. */
export function isMergeConflictError(error: unknown): boolean {
  const text = errorMessage(error);
  const code = errorCode(error);
  if (parseMergeConflictFiles(error).length > 0) return true;
  if (
    code === "conflict" &&
    (text.includes("合并存在冲突") || /merge conflict/i.test(text))
  ) {
    return true;
  }
  return text.includes("合并存在冲突") || /merge conflict/i.test(text);
}

async function refreshTaskInStore(taskId: string): Promise<void> {
  try {
    const updated = await api.taskGet(taskId);
    useTasksStore.getState().upsert(updated);
  } catch {
    // Task may already have been updated via event stream or deleted.
  }
}

/** Bottom action bar for isolated Git worktree tasks (merge, commit, discard). */
export function WorktreeBar({ task, onAfterAction }: WorktreeBarProps) {
  const worktree = task.worktree;
  const [mergeOpen, setMergeOpen] = useState(false);
  const [strategy, setStrategy] = useState<MergeStrategy>(
    () => useSettingsStore.getState().settings.defaultMergeStrategy,
  );
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<MergeConflictState | null>(null);

  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);

  const [discardOpen, setDiscardOpen] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [discardBusy, setDiscardBusy] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  if (!worktree) return null;

  const isActive =
    task.status === "starting" ||
    task.status === "running" ||
    task.status === "awaitingApproval";
  const disabledHint = isActive
    ? "任务运行中，请先停止或等待本轮结束后再操作 worktree"
    : undefined;
  const anyBusy = mergeBusy || commitBusy || discardBusy;

  const openMergeDialog = () => {
    setStrategy(useSettingsStore.getState().settings.defaultMergeStrategy);
    setMergeError(null);
    setConflict(null);
    setMergeOpen(true);
  };

  const openCommitDialog = () => {
    setCommitError(null);
    setCommitMessage(task.title.trim() ? `chore: ${task.title.trim()}` : "");
    setCommitOpen(true);
  };

  const openDiscardDialog = () => {
    setDiscardError(null);
    setDeleteBranch(true);
    setDiscardOpen(true);
  };

  const handleMerge = async () => {
    setMergeBusy(true);
    setMergeError(null);
    setConflict(null);
    try {
      await api.worktreeMerge(task.id, strategy);
      await refreshTaskInStore(task.id);
      setMergeOpen(false);
      toast(`已合并 ${worktree.branch} 到 ${worktree.baseBranch}`);
      onAfterAction?.();
    } catch (error) {
      if (isMergeConflictError(error)) {
        setConflict({
          message: errorMessage(error),
          files: parseMergeConflictFiles(error),
        });
      } else {
        setMergeError(errorMessage(error));
      }
    } finally {
      setMergeBusy(false);
    }
  };

  const handleOpenEditor = async () => {
    try {
      await api.workspaceOpenExternal(task.workspaceId, "editor");
      toast("已在外部编辑器中打开源工作区");
    } catch (error) {
      toast(`无法打开编辑器：${errorMessage(error)}`, "error");
    }
  };

  const handleCommit = async () => {
    const trimmed = commitMessage.trim();
    if (!trimmed) return;
    setCommitBusy(true);
    setCommitError(null);
    try {
      await api.worktreeCommit(task.id, trimmed);
      await refreshTaskInStore(task.id);
      setCommitOpen(false);
      toast(`已在 ${worktree.branch} 提交改动`);
      onAfterAction?.();
    } catch (error) {
      setCommitError(errorMessage(error));
    } finally {
      setCommitBusy(false);
    }
  };

  const handleDiscard = async () => {
    setDiscardBusy(true);
    setDiscardError(null);
    try {
      await api.worktreeDiscard(task.id, deleteBranch);
      await refreshTaskInStore(task.id);
      setDiscardOpen(false);
      toast(
        deleteBranch
          ? `已丢弃 worktree 并删除分支 ${worktree.branch}`
          : `已丢弃 worktree（保留分支 ${worktree.branch}）`,
      );
      onAfterAction?.();
    } catch (error) {
      setDiscardError(errorMessage(error));
    } finally {
      setDiscardBusy(false);
    }
  };

  return (
    <>
      <footer className="changes-worktree-bar worktree-bar">
        <Tooltip
          content={`分支 ${worktree.branch} ← ${worktree.baseBranch} (${worktree.baseCommit.slice(0, 8)})\n${worktree.path}`}
        >
          <span className="worktree-bar-meta" title={worktree.path}>
            <GitBranch size={12} aria-hidden="true" />
            <span className="changes-worktree-branch worktree-bar-branch">
              {worktree.branch}
            </span>
          </span>
        </Tooltip>

        <div className="worktree-bar-actions">
          <Button
            variant="primary"
            disabled={isActive || anyBusy}
            title={
              disabledHint ??
              `将 ${worktree.branch} 合并回 ${worktree.baseBranch}`
            }
            onClick={openMergeDialog}
          >
            合并到 {worktree.baseBranch}
          </Button>
          <Button
            disabled={isActive || anyBusy}
            title={disabledHint ?? `在 ${worktree.branch} 上提交当前改动`}
            onClick={openCommitDialog}
          >
            提交
          </Button>
          <Button
            variant="danger"
            disabled={isActive || anyBusy}
            title={disabledHint ?? "删除此 worktree 目录并可选删除分支"}
            onClick={openDiscardDialog}
          >
            丢弃
          </Button>
        </div>
      </footer>

      {/* Merge confirm & conflict dialog */}
      <Dialog.Root
        open={mergeOpen}
        onOpenChange={(open) => {
          if (!mergeBusy) setMergeOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>合并到 {worktree.baseBranch}？</Dialog.Title>
          <Dialog.Description>
            将隔离分支的改动合并回源工作区。如有冲突将自动停止，不会破坏源工作区。
          </Dialog.Description>

          <div className="worktree-dialog-meta">
            <div className="worktree-dialog-meta-row">
              <span>来源分支</span>
              <code>{worktree.branch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>目标分支</span>
              <code>{worktree.baseBranch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>Worktree 目录</span>
              <code>{worktree.path}</code>
            </div>
          </div>

          {!conflict ? (
            <>
              <fieldset
                className="worktree-strategy-group"
                aria-label="合并策略"
              >
                <legend>合并策略</legend>
                <label
                  className="worktree-strategy-option"
                  data-checked={strategy === "noFf" ? "true" : "false"}
                >
                  <input
                    type="radio"
                    name={`wt-merge-strategy-${task.id}`}
                    value="noFf"
                    checked={strategy === "noFf"}
                    disabled={mergeBusy}
                    onChange={() => setStrategy("noFf")}
                  />
                  <span>
                    <strong>保留提交历史（--no-ff）</strong>
                    <small>
                      在目标分支创建合并提交，保留 worktree 分支记录
                    </small>
                  </span>
                </label>
                <label
                  className="worktree-strategy-option"
                  data-checked={strategy === "squash" ? "true" : "false"}
                >
                  <input
                    type="radio"
                    name={`wt-merge-strategy-${task.id}`}
                    value="squash"
                    checked={strategy === "squash"}
                    disabled={mergeBusy}
                    onChange={() => setStrategy("squash")}
                  />
                  <span>
                    <strong>压缩为单个提交（--squash）</strong>
                    <small>将分支全部改动压缩为目标分支上的一条干净提交</small>
                  </span>
                </label>
              </fieldset>

              <p className="worktree-hint">
                若 worktree 中存在未提交改动，合并前会自动提交到分支{" "}
                <code>{worktree.branch}</code>。
              </p>

              {mergeError && (
                <div className="worktree-error" role="alert">
                  {mergeError}
                </div>
              )}

              <div className="dialog-actions">
                <Button
                  disabled={mergeBusy}
                  onClick={() => setMergeOpen(false)}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={mergeBusy}
                  onClick={() => void handleMerge()}
                >
                  {mergeBusy && <LoaderCircle size={13} className="spin" />}
                  确认合并
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="worktree-conflict-box" role="alert">
                <div className="worktree-conflict-head">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>合并存在冲突，已安全停止（源工作区未被破坏）</span>
                </div>
                {conflict.files.length > 0 ? (
                  <ul
                    className="worktree-conflict-list"
                    aria-label="冲突文件列表"
                  >
                    {conflict.files.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="worktree-hint">{conflict.message}</p>
                )}
                <p className="worktree-hint">
                  请在外部编辑器中打开源工作区处理冲突后再重新合并。
                </p>
              </div>

              <div className="dialog-actions">
                <Button onClick={() => setMergeOpen(false)}>关闭</Button>
                <Button
                  variant="primary"
                  onClick={() => void handleOpenEditor()}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  在编辑器中处理
                </Button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Root>

      {/* Commit dialog */}
      <Dialog.Root
        open={commitOpen}
        onOpenChange={(open) => {
          if (!commitBusy) setCommitOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>提交 worktree 改动</Dialog.Title>
          <Dialog.Description>
            将分支 {worktree.branch} 中的全部改动暂存并提交，不会影响源工作区。
          </Dialog.Description>

          <div className="worktree-field">
            <label htmlFor={`wt-commit-msg-${task.id}`}>提交信息</label>
            <Textarea
              id={`wt-commit-msg-${task.id}`}
              aria-label="提交信息"
              className="worktree-commit-input"
              placeholder="输入提交信息，例如 feat: 实现登录校验"
              value={commitMessage}
              disabled={commitBusy}
              onChange={(event) => setCommitMessage(event.target.value)}
            />
          </div>

          {commitError && (
            <div className="worktree-error" role="alert">
              {commitError}
            </div>
          )}

          <div className="dialog-actions">
            <Button disabled={commitBusy} onClick={() => setCommitOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={commitBusy || !commitMessage.trim()}
              onClick={() => void handleCommit()}
            >
              {commitBusy && <LoaderCircle size={13} className="spin" />}
              确认提交
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Discard confirm dialog */}
      <Dialog.Root
        open={discardOpen}
        onOpenChange={(open) => {
          if (!discardBusy) setDiscardOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>丢弃 worktree？</Dialog.Title>
          <Dialog.Description>
            将删除 worktree 目录中的隔离副本，未合并的改动会永久丢失且不可撤销。
          </Dialog.Description>

          <div className="worktree-dialog-meta">
            <div className="worktree-dialog-meta-row">
              <span>分支</span>
              <code>{worktree.branch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>目录</span>
              <code>{worktree.path}</code>
            </div>
          </div>

          <div className="worktree-toggle-row">
            <Switch
              aria-label="同时删除分支"
              checked={deleteBranch}
              disabled={discardBusy}
              onCheckedChange={setDeleteBranch}
            />
            <span>
              同时删除分支 <code>{worktree.branch}</code>
            </span>
          </div>

          {discardError && (
            <div className="worktree-error" role="alert">
              {discardError}
            </div>
          )}

          <div className="dialog-actions">
            <Button
              disabled={discardBusy}
              onClick={() => setDiscardOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              disabled={discardBusy}
              onClick={() => void handleDiscard()}
            >
              {discardBusy && <LoaderCircle size={13} className="spin" />}
              确认丢弃
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
