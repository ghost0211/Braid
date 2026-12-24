import type {
  GitStatus,
  ModeInfo,
  Task,
  TaskCliResumeInfo,
} from "@braid/protocol-ts";
import {
  Check,
  Copy,
  ExternalLink,
  FileJson,
  GitBranch,
  Hash,
  Layers,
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
  SquareTerminal,
  Terminal,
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
import { t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import {
  useIsImportedTranscript,
  useTranscriptSession,
  useTranscriptStore,
} from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { setReviewEntryHint } from "../changes/review/utils";
import { HandoffDialog, TaskLineage } from "../handoff";
import type { HandoffDialogMode } from "../handoff/HandoffDialog";
import { parseRemoteProviderId } from "../settings/provider-meta";
import {
  continueInBuiltinTerminal,
  continueInExternalTerminal,
  copyCliResumeCommand,
  copyProviderSessionId,
  fetchCliResumeInfo,
  getCliResumeMenuState,
} from "../terminal/cli-resume";
import { useTerminalStore } from "../terminal/store";
import { SideQuestion } from "./SideQuestion";
import "./conversation-header.css";

function modeLabel(modeId: string): string {
  switch (modeId) {
    case "default":
      return t("conversation.header.mode.default");
    case "accept-edits":
      return t("conversation.header.mode.acceptEdits");
    case "auto":
      return t("conversation.header.mode.auto");
    case "plan":
      return t("conversation.header.mode.plan");
    default:
      return modeId;
  }
}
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
  const remote = parseRemoteProviderId(provider);
  if (remote) {
    return remote.isCustomAcp ? remote.slug : providerLabel(remote.kind);
  }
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
    displayName: modeLabel(task.mode),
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
  const tr = useT();
  const task = useHeaderTask(taskId);
  const session = useTranscriptSession(task?.id, task?.lastEventSeq);
  const imported = useIsImportedTranscript(task?.id);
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
  const [handoffModal, setHandoffModal] = useState<{
    taskId: string;
    mode: HandoffDialogMode;
    targetProvider: string | null;
  } | null>(null);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [busy, setBusy] = useState<"stop" | "delete" | "title" | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [resumeEntry, setResumeEntry] = useState<{
    key: string;
    info: TaskCliResumeInfo;
  } | null>(null);
  const resumeRequestId = useRef(0);
  const cliHandoff = useTerminalStore((state) =>
    task ? state.cliHandoffByTask[task.id] : undefined,
  );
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
      ["agy", "codex", "claude", "opencode", "kimi"].includes(task.provider) &&
      !workspace?.sshHostId,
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
        console.warn(
          t("conversation.header.autoSyncWarn", { error: errorText(error) }),
        );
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
  const resumeKey = `${task.id}|${task.provider}|${task.providerSessionId ?? ""}|${task.archived}`;
  const resumeInfo = resumeEntry?.key === resumeKey ? resumeEntry.info : null;
  const cliMenu = getCliResumeMenuState(task, workspace, resumeInfo);
  const loadResumeInfo = () => {
    const reqId = ++resumeRequestId.current;
    const key = resumeKey;
    void fetchCliResumeInfo(task.id).then((info) => {
      if (resumeRequestId.current === reqId && info) {
        setResumeEntry({ key, info });
      }
    });
  };

  async function syncManually(id: string) {
    setSyncing(true);
    try {
      const { changed } = await syncSource(id);
      toast(
        changed
          ? tr("conversation.header.syncedNew")
          : tr("conversation.header.alreadySynced"),
      );
    } catch (error) {
      toast(
        tr("conversation.header.syncFailed", { error: errorText(error) }),
        "error",
      );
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
      toast(
        tr("conversation.header.renameFailed", { error: errorText(error) }),
        "error",
      );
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
      toast(
        tr("conversation.header.modeFailed", { error: errorText(error) }),
        "error",
      );
    }
  };

  const openRawLog = async () => {
    try {
      const path = await api.diagnosticsRawLog(task.id);
      toast(path);
    } catch (error) {
      toast(
        tr("conversation.header.rawLogFailed", { error: errorText(error) }),
        "error",
      );
    }
  };

  const stopTask = async () => {
    setBusy("stop");
    try {
      await useTasksStore.getState().cancel(task.id);
      toast(tr("conversation.header.stopRequested"), "info");
    } catch (error) {
      toast(
        tr("conversation.header.stopFailed", { error: errorText(error) }),
        "error",
      );
    } finally {
      setBusy(null);
    }
  };

  const deleteTask = async () => {
    setBusy("delete");
    try {
      await useTasksStore.getState().remove(task.id);
      setConfirmDelete(false);
      toast(tr("conversation.header.deleted"));
    } catch (error) {
      toast(
        tr("conversation.header.deleteFailed", { error: errorText(error) }),
        "error",
      );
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
                <Server
                  size={13}
                  role="img"
                  aria-label={tr("conversation.header.sshProjectAria")}
                />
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
            aria-label={tr("sidebar.task.inputAria")}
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
            title={tr("conversation.header.doubleClickRename")}
            onDoubleClick={() => {
              titleEditingRef.current = true;
              setTitleDraft(task.title);
              setEditingTitle(true);
            }}
          >
            {task.title}
          </h1>
        )}

        {busy === "title" && (
          <LoaderCircle size={12} className="spin" aria-hidden="true" />
        )}

        {task.status === "starting" && (
          <span className="conversation-starting" role="status">
            <LoaderCircle size={12} aria-hidden="true" />
            {tr("conversation.header.starting", {
              provider: providerLabel(task.provider),
            })}
          </span>
        )}

        {!isScratch && task.worktree && (
          <Popover.Root open={worktreeOpen} onOpenChange={setWorktreeOpen}>
            <Tooltip
              content={tr("conversation.header.worktreeTooltip", {
                base: task.worktree.baseBranch,
                sha: task.worktree.baseCommit.slice(0, 8),
                path: task.worktree.path,
              })}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="conversation-worktree-link"
                  data-worktree="true"
                  aria-label={tr("conversation.header.worktreeAria", {
                    branch: task.worktree.branch,
                  })}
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
                {tr("conversation.header.worktreeTitle")}
              </div>
              <dl className="conversation-worktree-pop-list">
                <div>
                  <dt>{tr("conversation.header.currentBranch")}</dt>
                  <dd>
                    <code>{task.worktree.branch}</code>
                  </dd>
                </div>
                <div>
                  <dt>{tr("conversation.header.baseBranch")}</dt>
                  <dd>
                    <code>{task.worktree.baseBranch}</code>
                    <span className="conversation-worktree-sha">
                      {task.worktree.baseCommit.slice(0, 8)}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>{tr("conversation.header.isolatedDir")}</dt>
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
                      .then(() =>
                        toast(tr("conversation.header.copiedWorktreePath")),
                      )
                      .catch(() => toast(tr("common.copyPathFailed"), "error"));
                  }}
                >
                  <Copy size={12} aria-hidden="true" />
                  {tr("common.copyPath")}
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    useUiStore.getState().openRightPanel("changes");
                    setWorktreeOpen(false);
                  }}
                >
                  {tr("conversation.header.mergeAndManage")}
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
            <Tooltip
              content={tr("conversation.header.gitBranchTooltip", {
                branch: gitStatus.branch,
              })}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="conversation-worktree-link"
                  aria-label={tr("conversation.header.gitBranchAria", {
                    branch: gitStatus.branch,
                  })}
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
                {tr("conversation.header.gitBranchTitle")}
              </div>
              <dl className="conversation-worktree-pop-list">
                <div>
                  <dt>{tr("conversation.header.branch")}</dt>
                  <dd>
                    <code>{gitStatus.branch}</code>
                  </dd>
                </div>
                <div>
                  <dt>{tr("conversation.header.commitOffset")}</dt>
                  <dd>
                    {gitStatus.ahead > 0 || gitStatus.behind > 0
                      ? tr("conversation.header.aheadBehind", {
                          ahead: gitStatus.ahead,
                          behind: gitStatus.behind,
                        })
                      : tr("conversation.header.noCommitOffset")}
                  </dd>
                </div>
                <div>
                  <dt>{tr("conversation.header.workspaceStatus")}</dt>
                  <dd>
                    {gitStatus.changed + gitStatus.untracked > 0
                      ? tr("conversation.header.modifiedUntracked", {
                          changed: gitStatus.changed,
                          untracked: gitStatus.untracked,
                        })
                      : tr("conversation.header.workspaceClean")}
                  </dd>
                </div>
                <div>
                  <dt>{tr("conversation.header.workingDir")}</dt>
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
                  {tr("conversation.header.viewChanges")}
                </Button>
              </div>
            </Popover.Content>
          </Popover.Root>
        )}
        <TaskLineage task={task} />
      </div>

      <div className="conversation-header-actions">
        {cliHandoff?.canSyncBack && (
          <button
            type="button"
            className="terminal-cli-sync-btn"
            disabled={isRunning || syncing}
            onClick={() => void syncManually(task.id)}
          >
            <RefreshCw
              size={12}
              className={syncing ? "spin" : undefined}
              aria-hidden="true"
            />
            <span>
              {syncing
                ? tr("conversation.header.syncingSource")
                : tr("cliResume.syncBack")}
            </span>
          </button>
        )}
        {!task.archived && <SideQuestion key={task.id} task={task} />}
        <DropdownMenu.Root
          onOpenChange={(open) => {
            if (open) loadResumeInfo();
          }}
        >
          <DropdownMenu.Trigger asChild>
            <IconButton
              label={tr("sidebar.task.moreActions")}
              className="conversation-head-icon"
            >
              <MoreHorizontal size={16} aria-hidden="true" />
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
                {syncing
                  ? tr("conversation.header.syncingSource")
                  : tr("conversation.header.syncSource")}
              </DropdownMenu.Item>
            )}
            {canSetMode && (
              <>
                <DropdownMenu.Label className="ui-menu-label">
                  {tr("conversation.header.sessionMode")}
                </DropdownMenu.Label>
                {modes.map((mode) => (
                  <DropdownMenu.Item
                    key={mode.id}
                    className="ui-menu-item"
                    onSelect={() => void changeMode(mode.id)}
                  >
                    <SlidersHorizontal size={13} aria-hidden="true" />
                    <span>
                      {mode.displayName}
                      {mode.description && (
                        <small className="menu-description">
                          {mode.description}
                        </small>
                      )}
                    </span>
                    {mode.id === currentMode && (
                      <Check
                        size={14}
                        className="menu-trailing"
                        aria-hidden="true"
                      />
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
                      toast(
                        tr("conversation.header.openEditorFailed", {
                          error: errorText(error),
                        }),
                        "error",
                      ),
                    );
                }}
              >
                <ExternalLink size={14} aria-hidden="true" />
                {tr("common.openInEditorFull")}
              </DropdownMenu.Item>
            )}

            <DropdownMenu.Item
              className="ui-menu-item"
              disabled={isRunning || task.archived}
              onSelect={() =>
                setHandoffModal({
                  taskId: task.id,
                  mode: "continue",
                  targetProvider: task.provider,
                })
              }
            >
              <Layers size={14} aria-hidden="true" />
              {tr("conversation.continuation.actionContinue")}
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="ui-menu-item"
              onSelect={() =>
                setHandoffModal({
                  taskId: task.id,
                  mode: "handoff",
                  targetProvider: null,
                })
              }
            >
              <SquareArrowRight size={14} aria-hidden="true" />
              {tr("conversation.header.handoffTo")}
            </DropdownMenu.Item>

            <DropdownMenu.Separator className="ui-menu-separator" />
            <DropdownMenu.Label className="ui-menu-label">
              {tr("cliResume.menuSection")}
            </DropdownMenu.Label>
            <DropdownMenu.Item
              className="ui-menu-item"
              disabled={!cliMenu.canBuiltinTerminal}
              onSelect={() => void continueInBuiltinTerminal(task)}
            >
              <SquareTerminal size={14} aria-hidden="true" />
              {tr("cliResume.openInBuiltinTerminal")}
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="ui-menu-item"
              disabled={!cliMenu.canExternalTerminal}
              onSelect={() =>
                void continueInExternalTerminal(task, workspace, resumeInfo)
              }
            >
              <Terminal size={14} aria-hidden="true" />
              {tr("cliResume.openInExternalTerminal")}
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="ui-menu-item"
              disabled={!cliMenu.canCopyCommand}
              onSelect={() => void copyCliResumeCommand(task)}
            >
              <Copy size={14} aria-hidden="true" />
              {tr("cliResume.copyCommand")}
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="ui-menu-item"
              disabled={!cliMenu.canCopySessionId}
              onSelect={() => void copyProviderSessionId(task, resumeInfo)}
            >
              <Hash size={14} aria-hidden="true" />
              {tr("cliResume.copySessionId")}
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="ui-menu-separator" />

            <DropdownMenu.Item
              className="ui-menu-item"
              onSelect={() => void openRawLog()}
            >
              <FileJson size={14} aria-hidden="true" />
              {tr("conversation.header.viewRawLog")}
            </DropdownMenu.Item>

            {isRunning && (
              <DropdownMenu.Item
                className="ui-menu-item"
                data-danger="true"
                disabled={busy === "stop"}
                onSelect={() => void stopTask()}
              >
                <Square size={13} fill="currentColor" aria-hidden="true" />
                {tr("conversation.header.stopTurn")}
              </DropdownMenu.Item>
            )}

            <DropdownMenu.Separator className="ui-menu-separator" />
            <DropdownMenu.Item
              className="ui-menu-item"
              data-danger="true"
              onSelect={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
              {tr("conversation.header.deleteChat")}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>

        <IconButton
          label={
            !isScratch && hasChanges
              ? tr("conversation.header.toggleRightPanelWithChanges", {
                  count: task.diffStats.files,
                })
              : tr("conversation.header.toggleRightPanel")
          }
          className="conversation-head-icon"
          data-active={rightPanelOpen || undefined}
          onClick={toggleRightPanel}
        >
          <PanelRight size={16} aria-hidden="true" />
          {!isScratch && hasChanges && (
            <span className="conversation-head-dot" aria-hidden="true" />
          )}
        </IconButton>

        {!isScratch && (
          <IconButton
            label={
              hasChanges
                ? tr("changes.fullReview")
                : tr("conversation.header.reviewNoChanges")
            }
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
            <Maximize2 size={15} aria-hidden="true" />
          </IconButton>
        )}
      </div>

      {handoffModal && handoffModal.taskId === task.id && (
        <HandoffDialog
          key={`${task.id}:${handoffModal.mode}`}
          task={task}
          mode={handoffModal.mode}
          initialTargetProvider={handoffModal.targetProvider}
          onClose={() => setHandoffModal(null)}
        />
      )}

      <Dialog.Root open={confirmDelete} onOpenChange={setConfirmDelete}>
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title>
            {tr("conversation.header.deleteConfirmTitle")}
          </Dialog.Title>
          <Dialog.Description>
            {tr("conversation.header.deleteConfirmDesc", {
              title: task.title,
            })}
          </Dialog.Description>
          <div className="dialog-actions">
            <Button onClick={() => setConfirmDelete(false)}>
              {tr("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={busy === "delete"}
              onClick={() => void deleteTask()}
            >
              {busy === "delete" && (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              )}
              {tr("common.delete")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </header>
  );
}
