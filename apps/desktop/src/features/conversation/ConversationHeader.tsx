import type { GitStatus, ModeInfo, Task } from "@braid/protocol-ts";
import {
  Check,
  Copy,
  ExternalLink,
  FileJson,
  GitBranch,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Square,
  SquareArrowRight,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DropdownMenu,
  IconButton,
  Popover,
  Tooltip,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useTranscript, useTranscriptStore } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { setReviewEntryHint } from "../changes/review/utils";
import { HandoffDialog, TaskLineage } from "../handoff";
import "./conversation-header.css";

const modeLabels: Record<string, string> = {
  default: "询问",
  "accept-edits": "接受编辑",
  auto: "自动",
  plan: "规划",
};
const lastSourceCheck = new Map<string, number>();
interface SourceSyncResult {
  task: Task;
  changed: boolean;
}
const sourceChecks = new Map<string, Promise<SourceSyncResult>>();
const SOURCE_CHECK_COOLDOWN_MS = 30_000;

function syncSource(taskId: string): Promise<SourceSyncResult> {
  const pending = sourceChecks.get(taskId);
  if (pending) return pending;
  lastSourceCheck.set(taskId, Date.now());
  const prev = useTasksStore
    .getState()
    .tasks.find((task) => task.id === taskId);
  const request = api
    .taskSyncExternal(taskId)
    .then((task) => {
      useTasksStore.getState().upsert(task);
      const changed = prev
        ? task.lastEventSeq !== prev.lastEventSeq ||
          task.updatedAt !== prev.updatedAt
        : false;
      // A tail refresh may keep the same event count while rewriting older
      // events, so event count alone cannot decide whether to reload.
      if (changed) void useTranscriptStore.getState().resetTask(taskId);
      return { task, changed };
    })
    .finally(() => sourceChecks.delete(taskId));
  sourceChecks.set(taskId, request);
  return request;
}

function useHeaderTask(taskId: string | undefined): Task | undefined {
  const selected = useSelectedTask();
  const override = useTasksStore((state) =>
    taskId ? state.tasks.find((task) => task.id === taskId) : undefined,
  );
  return taskId ? override : selected;
}

function providerLabel(provider: string): string {
  if (provider === "agy") return "agy";
  if (provider === "codex") return "codex";
  if (provider === "claude") return "claude";
  if (provider === "opencode") return "OpenCode";
  if (provider === "pi") return "Pi";
  if (provider === "mock") return "mock";
  return provider.startsWith("acp:") ? provider.slice(4) : provider;
}

function fallbackMode(task: Task): ModeInfo | null {
  if (!task.mode) return null;
  return {
    id: task.mode,
    displayName: modeLabels[task.mode] ?? task.mode,
    description: null,
  };
}

function errorText(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);
}

/** Pure 44px single-line conversation header with title, optional worktree link, and 3 quiet icons. */
export function ConversationHeader({ taskId }: { taskId?: string } = {}) {
  const task = useHeaderTask(taskId);
  const transcript = useTranscript(task?.id, task?.lastEventSeq);
  const providerInfo = useProvidersStore((state) =>
    state.providers.find((provider) => provider.id === task?.provider),
  );
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task?.workspaceId),
  );
  const rightPanelOpen = useUiStore((state) => state.rightPanelOpen);
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel);
  const setView = useUiStore((state) => state.setView);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [handoffTaskId, setHandoffTaskId] = useState<string | null>(null);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [busy, setBusy] = useState<"stop" | "delete" | "title" | null>(null);
  const [syncing, setSyncing] = useState(false);
  const checkedOnVisit = useRef<{ taskId?: string; checked: boolean }>({
    checked: false,
  });
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleEditingRef = useRef(false);

  const plainGitTaskId =
    task && !isScratchWorkspace(task.workspaceId) && !task.worktree
      ? task.id
      : null;

  useEffect(() => {
    if (!plainGitTaskId) {
      setGitStatus(null);
      return;
    }
    let active = true;
    void api.gitStatus(plainGitTaskId).then(
      (status) => {
        if (active) setGitStatus(status);
      },
      () => {
        if (active) setGitStatus(null);
      },
    );
    return () => {
      active = false;
    };
  }, [plainGitTaskId]);

  useEffect(() => {
    if (!editingTitle) return;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editingTitle]);

  const canSyncSource = Boolean(
    task?.providerSessionId &&
      ["agy", "codex", "opencode"].includes(task.provider) &&
      !workspace?.sshHostId,
  );
  const imported = transcript?.items.some(
    (item) =>
      item.kind === "notice" &&
      item.message.startsWith("已从 ") &&
      item.message.includes(" 导入历史会话"),
  );
  const autoSyncId =
    canSyncSource &&
    imported &&
    (task?.status === "idle" || task?.status === "disconnected")
      ? task.id
      : null;
  useEffect(() => {
    if (checkedOnVisit.current.taskId !== task?.id) {
      checkedOnVisit.current = { taskId: task?.id, checked: false };
    }
    if (!autoSyncId) return;
    const checkSource = () => {
      if (
        Date.now() - (lastSourceCheck.get(autoSyncId) ?? -Infinity) <
        SOURCE_CHECK_COOLDOWN_MS
      )
        return;
      void syncSource(autoSyncId).catch((error: unknown) => {
        console.warn(`自动同步源会话失败：${errorText(error)}`);
      });
    };
    if (!checkedOnVisit.current.checked) {
      checkedOnVisit.current.checked = true;
      checkSource();
    }
    // Coming back from an agent's desktop window should pick up new turns
    // without making the user leave and re-enter the conversation.
    const checkWhenVisible = () => {
      if (document.visibilityState === "visible") checkSource();
    };
    window.addEventListener("focus", checkSource);
    document.addEventListener("visibilitychange", checkWhenVisible);
    return () => {
      window.removeEventListener("focus", checkSource);
      document.removeEventListener("visibilitychange", checkWhenVisible);
    };
  }, [task?.id, autoSyncId]);

  if (!task) return null;

  const isScratch = isScratchWorkspace(task.workspaceId);
  const session = transcript?.session;
  const modes = session?.modes.length
    ? session.modes
    : [fallbackMode(task)].filter((mode): mode is ModeInfo => Boolean(mode));
  const currentMode = task.mode ?? session?.currentMode ?? null;
  const isRunning =
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval";
  const canSetMode =
    providerInfo?.status === "ready" &&
    providerInfo.capabilities.setMode !== false &&
    modes.length > 0;
  const hasChanges = task.diffStats.files > 0;

  async function syncManually(id: string) {
    setSyncing(true);
    try {
      const { changed } = await syncSource(id);
      toast(changed ? "已同步源会话的新轮次" : "源会话当前已是最新");
    } catch (error) {
      toast(`同步源会话失败：${errorText(error)}`, "error");
    } finally {
      setSyncing(false);
    }
  }

  const commitTitle = async () => {
    if (!titleEditingRef.current) return;
    titleEditingRef.current = false;
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (!next || next === task.title) return;
    setBusy("title");
    try {
      await useTasksStore.getState().update(task.id, { title: next });
    } catch (error) {
      toast(`重命名失败：${errorText(error)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const changeMode = async (mode: string) => {
    if (mode === currentMode) return;
    try {
      await api.taskSetMode(task.id, mode);
      const updated = await api.taskGet(task.id);
      useTasksStore.getState().upsert(updated);
    } catch (error) {
      toast(`切换模式失败：${errorText(error)}`, "error");
    }
  };

  const openRawLog = async () => {
    try {
      const path = await api.diagnosticsRawLog(task.id);
      toast(path);
    } catch (error) {
      toast(`无法读取原始日志：${errorText(error)}`, "error");
    }
  };

  const stopTask = async () => {
    setBusy("stop");
    try {
      await useTasksStore.getState().cancel(task.id);
      toast("已请求停止当前轮次", "info");
    } catch (error) {
      toast(`停止失败：${errorText(error)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const deleteTask = async () => {
    setBusy("delete");
    try {
      await useTasksStore.getState().remove(task.id);
      setConfirmDelete(false);
      toast("任务已删除");
    } catch (error) {
      toast(`删除失败：${errorText(error)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <header className="conversation-head" data-task-id={task.id}>
      <div className="conversation-title-wrap">
        {isScratch ? (
          <span className="conversation-kind-icon" aria-hidden="true">
            <MessageSquare size={15} />
          </span>
        ) : (
          workspace && (
            <span className="conversation-title-prefix">
              {workspace.sshHostId && (
                <Server size={13} role="img" aria-label="SSH 项目" />
              )}
              <span
                className="conversation-project-name"
                title={workspace.name}
              >
                {workspace.name}
              </span>
              <span className="conversation-title-separator" aria-hidden="true">
                /
              </span>
            </span>
          )
        )}

        {editingTitle ? (
          <input
            ref={titleInputRef}
            className="conversation-title-input"
            aria-label="任务标题"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void commitTitle();
              } else if (event.key === "Escape") {
                event.preventDefault();
                titleEditingRef.current = false;
                setEditingTitle(false);
              }
            }}
          />
        ) : (
          <h1
            className="conversation-title"
            title="双击重命名"
            onDoubleClick={() => {
              titleEditingRef.current = true;
              setTitleDraft(task.title);
              setEditingTitle(true);
            }}
          >
            {task.title}
          </h1>
        )}

        {busy === "title" && <LoaderCircle size={12} className="spin" />}

        {task.status === "starting" && (
          <span className="conversation-starting" role="status">
            <LoaderCircle size={12} />
            正在启动 {providerLabel(task.provider)}…
          </span>
        )}

        {!isScratch && task.worktree && (
          <Popover.Root open={worktreeOpen} onOpenChange={setWorktreeOpen}>
            <Tooltip
              content={`独立 worktree · 基于 ${task.worktree.baseBranch} (${task.worktree.baseCommit.slice(0, 8)})\n${task.worktree.path}`}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="conversation-worktree-link"
                  data-worktree="true"
                  aria-label={`Worktree 分支 ${task.worktree.branch}`}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>{task.worktree.branch}</span>
                </button>
              </Popover.Trigger>
            </Tooltip>
            <Popover.Content
              align="start"
              className="conversation-worktree-pop"
            >
              <div className="conversation-worktree-pop-title">
                独立 Git Worktree
              </div>
              <dl className="conversation-worktree-pop-list">
                <div>
                  <dt>当前分支</dt>
                  <dd>
                    <code>{task.worktree.branch}</code>
                  </dd>
                </div>
                <div>
                  <dt>基线分支</dt>
                  <dd>
                    <code>{task.worktree.baseBranch}</code>
                    <span className="conversation-worktree-sha">
                      {task.worktree.baseCommit.slice(0, 8)}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>隔离目录</dt>
                  <dd>
                    <code>{task.worktree.path}</code>
                  </dd>
                </div>
              </dl>
              <div className="conversation-worktree-pop-actions">
                <Button
                  onClick={() => {
                    const wtPath = task.worktree?.path;
                    if (!wtPath) return;
                    void navigator.clipboard
                      ?.writeText(wtPath)
                      .then(() => toast("已复制 worktree 路径"))
                      .catch(() => toast("复制路径失败", "error"));
                  }}
                >
                  <Copy size={12} aria-hidden="true" />
                  复制路径
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    useUiStore.getState().openRightPanel("changes");
                    setWorktreeOpen(false);
                  }}
                >
                  合并与管理
                </Button>
              </div>
            </Popover.Content>
          </Popover.Root>
        )}

        {!isScratch && !task.worktree && gitStatus?.branch && (
          <Popover.Root
            open={branchOpen}
            onOpenChange={(nextOpen) => {
              setBranchOpen(nextOpen);
              if (nextOpen && plainGitTaskId) {
                void api.gitStatus(plainGitTaskId).then(setGitStatus, () => {});
              }
            }}
          >
            <Tooltip content={`当前 Git 分支 ${gitStatus.branch}`}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="conversation-worktree-link"
                  aria-label={`当前分支 ${gitStatus.branch}`}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>{gitStatus.branch}</span>
                </button>
              </Popover.Trigger>
            </Tooltip>
            <Popover.Content
              align="start"
              className="conversation-worktree-pop"
            >
              <div className="conversation-worktree-pop-title">
                当前 Git 分支
              </div>
              <dl className="conversation-worktree-pop-list">
                <div>
                  <dt>分支</dt>
                  <dd>
                    <code>{gitStatus.branch}</code>
                  </dd>
                </div>
                <div>
                  <dt>提交偏移</dt>
                  <dd>
                    {gitStatus.ahead > 0 || gitStatus.behind > 0
                      ? `领先 ${gitStatus.ahead} · 落后 ${gitStatus.behind}`
                      : "无未同步提交偏移"}
                  </dd>
                </div>
                <div>
                  <dt>工作区状态</dt>
                  <dd>
                    {gitStatus.changed + gitStatus.untracked > 0
                      ? `已修改 ${gitStatus.changed} · 未跟踪 ${gitStatus.untracked}`
                      : "工作区干净"}
                  </dd>
                </div>
                <div>
                  <dt>工作目录</dt>
                  <dd>
                    <code>{task.cwd}</code>
                  </dd>
                </div>
              </dl>
              <div className="conversation-worktree-pop-actions">
                <Button
                  variant="primary"
                  onClick={() => {
                    useUiStore.getState().openRightPanel("changes");
                    setBranchOpen(false);
                  }}
                >
                  查看改动
                </Button>
              </div>
            </Popover.Content>
          </Popover.Root>
        )}
        <TaskLineage task={task} />
      </div>

      <div className="conversation-header-actions">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton label="更多任务操作" className="conversation-head-icon">
              <MoreHorizontal size={16} />
            </IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" className="conversation-menu">
            {canSyncSource && (
              <DropdownMenu.Item
                className="ui-menu-item"
                disabled={isRunning || syncing}
                onSelect={() => void syncManually(task.id)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {syncing ? "正在同步源会话…" : "同步源会话"}
              </DropdownMenu.Item>
            )}
            {canSetMode && (
              <>
                <DropdownMenu.Label className="ui-menu-label">
                  会话模式
                </DropdownMenu.Label>
                {modes.map((mode) => (
                  <DropdownMenu.Item
                    key={mode.id}
                    className="ui-menu-item"
                    onSelect={() => void changeMode(mode.id)}
                  >
                    <SlidersHorizontal size={13} />
                    <span>
                      {mode.displayName}
                      {mode.description && (
                        <small className="menu-description">
                          {mode.description}
                        </small>
                      )}
                    </span>
                    {mode.id === currentMode && (
                      <Check size={14} className="menu-trailing" />
                    )}
                  </DropdownMenu.Item>
                ))}
                <DropdownMenu.Separator className="ui-menu-separator" />
              </>
            )}

            {!isScratch && (
              <DropdownMenu.Item
                className="ui-menu-item"
                onSelect={() => {
                  void api
                    .workspaceOpenExternal(task.workspaceId, "editor")
                    .catch((error: unknown) =>
                      toast(`无法打开编辑器：${errorText(error)}`, "error"),
                    );
                }}
              >
                <ExternalLink size={14} />
                在编辑器中打开
              </DropdownMenu.Item>
            )}

            <DropdownMenu.Item
              className="ui-menu-item"
              onSelect={() => setHandoffTaskId(task.id)}
            >
              <SquareArrowRight size={14} aria-hidden="true" />
              转交给…
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="ui-menu-item"
              onSelect={() => void openRawLog()}
            >
              <FileJson size={14} />
              查看原始日志
            </DropdownMenu.Item>

            {isRunning && (
              <DropdownMenu.Item
                className="ui-menu-item"
                data-danger="true"
                disabled={busy === "stop"}
                onSelect={() => void stopTask()}
              >
                <Square size={13} fill="currentColor" />
                停止当前轮次
              </DropdownMenu.Item>
            )}

            <DropdownMenu.Separator className="ui-menu-separator" />
            <DropdownMenu.Item
              className="ui-menu-item"
              data-danger="true"
              onSelect={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} />
              删除会话
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>

        {!isScratch && (
          <IconButton
            label={
              hasChanges
                ? `切换右面板（${task.diffStats.files} 个改动文件）`
                : "切换右面板"
            }
            className="conversation-head-icon"
            data-active={rightPanelOpen || undefined}
            onClick={toggleRightPanel}
          >
            <PanelRight size={16} />
            {hasChanges && (
              <span className="conversation-head-dot" aria-hidden="true" />
            )}
          </IconButton>
        )}

        {!isScratch && (
          <IconButton
            label={hasChanges ? "全屏审阅" : "全屏审阅（暂无改动）"}
            className="conversation-head-icon"
            data-has-changes={hasChanges || undefined}
            disabled={!hasChanges}
            onClick={() => {
              setReviewEntryHint({
                taskId: task.id,
                scope: "task",
                path: null,
              });
              setView("review");
            }}
          >
            <Maximize2 size={15} />
          </IconButton>
        )}
      </div>

      {handoffTaskId === task.id && (
        <HandoffDialog
          key={task.id}
          task={task}
          onClose={() => setHandoffTaskId(null)}
        />
      )}

      <Dialog.Root open={confirmDelete} onOpenChange={setConfirmDelete}>
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title>删除会话？</Dialog.Title>
          <Dialog.Description>
            “{task.title}”的事件、原始日志与关联元数据会被删除，此操作不可撤销。
          </Dialog.Description>
          <div className="dialog-actions">
            <Button onClick={() => setConfirmDelete(false)}>取消</Button>
            <Button
              variant="danger"
              disabled={busy === "delete"}
              onClick={() => void deleteTask()}
            >
              {busy === "delete" && <LoaderCircle size={13} className="spin" />}
              删除
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </header>
  );
}
