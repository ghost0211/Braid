import type { ModeInfo, ModelInfo, Task } from "@braid/protocol-ts";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  FileJson,
  GitBranch,
  LoaderCircle,
  MoreHorizontal,
  Square,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Chip,
  Dialog,
  DropdownMenu,
  IconButton,
  Popover,
  ProviderDot,
  Tooltip,
  toast,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useTranscript } from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";

const modeLabels: Record<string, string> = {
  default: "询问",
  "accept-edits": "接受编辑",
  auto: "自动",
  plan: "规划",
};
const effortLabels: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xHigh: "XHigh",
  max: "Max",
};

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
  if (provider === "mock") return "mock";
  return provider.startsWith("acp:") ? provider.slice(4) : provider;
}

function modelName(models: ModelInfo[], model: string | null): string {
  if (!model) return "默认模型";
  return models.find((item) => item.id === model)?.displayName ?? model;
}

function modeName(modes: ModeInfo[], mode: string | null): string {
  if (!mode) return "默认模式";
  return (
    modes.find((item) => item.id === mode)?.displayName ??
    modeLabels[mode] ??
    mode
  );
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
  return error instanceof Error ? error.message : String(error);
}

/** Conversation title and provider/session controls for one task. */
export function ConversationHeader({ taskId }: { taskId?: string } = {}) {
  const task = useHeaderTask(taskId);
  const transcript = useTranscript(task?.id, task?.lastEventSeq);
  const providerInfo = useProvidersStore((state) =>
    state.providers.find((provider) => provider.id === task?.provider),
  );
  const [providerModels, setProviderModels] = useState<ModelInfo[]>([]);
  const [branch, setBranch] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [busy, setBusy] = useState<"stop" | "delete" | "title" | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleEditingRef = useRef(false);

  const taskIdValue = task?.id;
  const providerId = task?.provider;
  const worktreeBranch = task?.worktree?.branch;

  useEffect(() => {
    if (!editingTitle) return;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editingTitle]);

  useEffect(() => {
    if (!providerId) return;
    let cancelled = false;
    void api
      .providerModels(providerId)
      .then((models) => {
        if (!cancelled) setProviderModels(models);
      })
      .catch(() => {
        if (!cancelled) setProviderModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

  useEffect(() => {
    if (!taskIdValue) {
      setBranch(null);
      return;
    }
    if (worktreeBranch) {
      setBranch(worktreeBranch);
    }
    let cancelled = false;
    void api
      .gitStatus(taskIdValue)
      .then((status) => {
        if (!cancelled) setBranch(status.branch ?? worktreeBranch ?? null);
      })
      .catch(() => {
        if (!cancelled) setBranch(worktreeBranch ?? null);
      });
    return () => {
      cancelled = true;
    };
  }, [taskIdValue, worktreeBranch]);

  if (!task) return null;

  const session = transcript?.session;
  const models = session?.models.length ? session.models : providerModels;
  const modes = session?.modes.length
    ? session.modes
    : [fallbackMode(task)].filter((mode): mode is ModeInfo => Boolean(mode));
  const currentModel =
    task.model ??
    session?.currentModel ??
    models.find((m) => m.isDefault)?.id ??
    null;
  const currentMode = task.mode ?? session?.currentMode ?? null;
  const currentModelLabel = `${modelName(models, currentModel)}${
    task.effort ? ` (${effortLabels[task.effort] ?? task.effort})` : ""
  }`;
  const isRunning =
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval";
  const canSetModel =
    providerInfo?.status === "ready" &&
    providerInfo.capabilities.setModel !== false;
  const canSetMode =
    providerInfo?.status === "ready" &&
    providerInfo.capabilities.setMode !== false &&
    modes.length > 0;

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

  const changeModel = async (model: string) => {
    if (model === currentModel) return;
    try {
      await api.taskSetModel(task.id, model);
      const updated = await api.taskGet(task.id);
      useTasksStore.getState().upsert(updated);
    } catch (error) {
      toast(`切换模型失败：${errorText(error)}`, "error");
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
        {task.status === "starting" && (
          <span className="conversation-starting" role="status">
            <LoaderCircle size={13} />
            正在启动 {providerLabel(task.provider)}…
          </span>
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
      </div>

      <div className="conversation-header-controls">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className="conversation-pill"
              disabled={!canSetModel}
              aria-label="切换模型"
            >
              <ProviderDot provider={task.provider} muted={!canSetModel} />
              <span>
                {providerLabel(task.provider)} · {currentModelLabel}
              </span>
              <ChevronDown size={12} />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" className="conversation-menu">
            <DropdownMenu.Label className="ui-menu-label">
              选择模型
            </DropdownMenu.Label>
            {models.length ? (
              models.map((model) => (
                <DropdownMenu.Item
                  key={model.id}
                  className="ui-menu-item"
                  onSelect={() => void changeModel(model.id)}
                >
                  <span>{model.displayName}</span>
                  {model.id === currentModel && (
                    <Check size={14} className="menu-trailing" />
                  )}
                </DropdownMenu.Item>
              ))
            ) : (
              <DropdownMenu.Item className="ui-menu-item" disabled>
                当前 Provider 未上报模型
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Root>

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className="conversation-pill"
              disabled={!canSetMode}
              aria-label="切换模式"
            >
              <span>{modeName(modes, currentMode)}</span>
              <ChevronDown size={12} />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" className="conversation-menu">
            <DropdownMenu.Label className="ui-menu-label">
              会话模式
            </DropdownMenu.Label>
            {modes.map((mode) => (
              <DropdownMenu.Item
                key={mode.id}
                className="ui-menu-item"
                onSelect={() => void changeMode(mode.id)}
              >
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
          </DropdownMenu.Content>
        </DropdownMenu.Root>

        {task.approvalPolicy === "fullAuto" && (
          <span className="conversation-full-auto" title="所有操作自动执行">
            全自动
          </span>
        )}

        {task.worktree ? (
          <Popover.Root open={worktreeOpen} onOpenChange={setWorktreeOpen}>
            <Tooltip
              content={`独立 worktree · 基于 ${task.worktree.baseBranch} (${task.worktree.baseCommit.slice(0, 8)})\n${task.worktree.path}`}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="ui-chip conversation-branch conversation-branch--worktree"
                  data-worktree="true"
                  aria-label={`Worktree 分支 ${task.worktree.branch}`}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>{task.worktree.branch}</span>
                  <small className="conversation-worktree-tag">WT</small>
                </button>
              </Popover.Trigger>
            </Tooltip>
            <Popover.Content align="end" className="conversation-worktree-pop">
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
        ) : (
          branch && (
            <Tooltip content={task.cwd || branch}>
              <Chip className="conversation-branch">
                <GitBranch size={12} />
                <span>{branch}</span>
              </Chip>
            </Tooltip>
          )
        )}
      </div>

      <div className="conversation-header-actions">
        {isRunning && (
          <Button
            variant="danger"
            className="conversation-stop"
            data-braid-stop
            disabled={busy === "stop"}
            onClick={() => void stopTask()}
          >
            {busy === "stop" ? (
              <LoaderCircle size={13} className="spin" />
            ) : (
              <Square size={12} fill="currentColor" />
            )}
            停止
          </Button>
        )}
        <Button
          className="conversation-editor"
          onClick={() => {
            void api
              .workspaceOpenExternal(task.workspaceId, "editor")
              .catch((error: unknown) =>
                toast(`无法打开编辑器：${errorText(error)}`, "error"),
              );
          }}
        >
          <ExternalLink size={13} />
          编辑器
        </Button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton label="更多任务操作">
              <MoreHorizontal size={16} />
            </IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" className="conversation-menu">
            <DropdownMenu.Item
              className="ui-menu-item"
              onSelect={() => void openRawLog()}
            >
              <FileJson size={14} />
              查看原始日志
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="ui-menu-separator" />
            <DropdownMenu.Item
              className="ui-menu-item"
              data-danger="true"
              onSelect={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} />
              删除任务
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </div>

      <Dialog.Root open={confirmDelete} onOpenChange={setConfirmDelete}>
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title>删除任务？</Dialog.Title>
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
