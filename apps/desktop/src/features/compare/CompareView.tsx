import type { ComparisonEntry, Task } from "@braid/protocol-ts";
import {
  FileDiff,
  Folder,
  GitBranch,
  MessageSquare,
  SendHorizontal,
  Trash2,
} from "lucide-react";
import { type CSSProperties, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Dialog, toast } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { AdoptWinnerDialog } from "./AdoptWinnerDialog";
import { CompareColumn, type CompareColumnTab } from "./CompareColumn";
import { CompareLauncher } from "./CompareLauncher";
import { comparisonBadgeState } from "./CompareSidebar";
import "./compare.css";

/** Main multi-agent side-by-side comparison workspace (or launcher when none selected). */
export function CompareView() {
  const comparisons = useCompareStore((state) => state.comparisons);
  const discardComparison = useCompareStore((state) => state.discard);
  const selectedComparisonId = useUiStore(
    (state) => state.selectedComparisonId,
  );
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);

  const comparison = useMemo(
    () =>
      selectedComparisonId
        ? (comparisons.find((item) => item.id === selectedComparisonId) ?? null)
        : null,
    [comparisons, selectedComparisonId],
  );

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );

  const [columnTabs, setColumnTabs] = useState<
    Record<string, CompareColumnTab>
  >({});
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [adoptTarget, setAdoptTarget] = useState<ComparisonEntry | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [archiveOnDiscard, setArchiveOnDiscard] = useState(true);
  const [discarding, setDiscarding] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);

  if (!comparison) {
    return <CompareLauncher />;
  }

  const workspace = workspaces.find((ws) => ws.id === comparison.workspaceId);
  const workspaceName = isScratchWorkspace(comparison.workspaceId)
    ? "纯文本对比"
    : (workspace?.name ?? comparison.workspaceId);
  const badge = comparisonBadgeState(comparison, tasksById);

  const getColumnTab = (taskId: string): CompareColumnTab =>
    columnTabs[taskId] ?? "chat";

  const allChat = comparison.entries.every(
    (entry) => getColumnTab(entry.taskId) === "chat",
  );
  const allDiff = comparison.entries.every(
    (entry) => getColumnTab(entry.taskId) === "diff",
  );

  function setAllColumnTabs(next: CompareColumnTab) {
    if (!comparison) return;
    setColumnTabs((prev) => {
      const updated = { ...prev };
      for (const entry of comparison.entries) {
        updated[entry.taskId] = next;
      }
      return updated;
    });
  }

  const activeTargets: Task[] = comparison.entries
    .map((entry) => tasksById.get(entry.taskId))
    .filter((task): task is Task => Boolean(task && !task.archived));

  async function handleFollowUpSend() {
    if (!comparison || sendingFollowUp) return;
    const text = followUpText.trim();
    if (!text) return;
    if (activeTargets.length === 0) {
      toast("没有可追问的未归档候选会话", "info");
      return;
    }
    setSendingFollowUp(true);
    try {
      const results = await Promise.allSettled(
        activeTargets.map((task) =>
          api.taskPrompt(task.id, [{ text: { text } }]),
        ),
      );
      const succeeded = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - succeeded;
      if (succeeded > 0) {
        setFollowUpText("");
      }
      if (failed === 0) {
        toast(`已向全部 ${succeeded} 个候选同步发送追问`);
      } else if (succeeded > 0) {
        toast(
          `已向 ${succeeded} 个候选发送追问，${failed} 个发送失败（可能正在运行中）`,
          "info",
        );
      } else {
        toast("同步追问失败，请确认候选会话状态后重试", "error");
      }
    } finally {
      setSendingFollowUp(false);
    }
  }

  async function handleConfirmDiscard() {
    if (!comparison || discarding) return;
    setDiscarding(true);
    try {
      const result = await discardComparison({
        comparisonId: comparison.id,
        archiveTasks: archiveOnDiscard,
      });
      toast("已丢弃全部候选方案");
      if (result.warnings.length > 0) {
        toast(`清理提示：${result.warnings.join("；")}`, "info");
      }
      setDiscardOpen(false);
    } catch (error) {
      reportError(error);
    } finally {
      setDiscarding(false);
    }
  }

  const winnerTask = adoptTarget
    ? tasksById.get(adoptTarget.taskId)
    : undefined;
  const gridStyle = {
    "--compare-cols": Math.max(1, comparison.entries.length),
  } as CSSProperties;

  return (
    <div className="compare-workspace" data-comparison-id={comparison.id}>
      <header className="compare-header">
        <div className="compare-header-top">
          <div className="compare-header-meta">
            <h1 className="compare-header-title" title={comparison.title}>
              {comparison.title}
            </h1>
            <span className="compare-status-badge" data-state={badge.state}>
              {badge.label}
            </span>
            <span className="compare-meta-chip">
              <Folder size={12} aria-hidden="true" />
              {workspaceName}
            </span>
            {comparison.useWorktree && comparison.baseBranch && (
              <span className="compare-meta-chip compare-meta-chip--mono">
                <GitBranch size={12} aria-hidden="true" />
                {comparison.baseBranch}
              </span>
            )}
          </div>

          <div className="compare-header-actions">
            <fieldset className="compare-segmented" aria-label="全局列视图切换">
              <button
                type="button"
                className="compare-segmented-btn"
                data-active={allChat || undefined}
                onClick={() => setAllColumnTabs("chat")}
              >
                <MessageSquare size={12} aria-hidden="true" />
                <span>全部看对话</span>
              </button>
              <button
                type="button"
                className="compare-segmented-btn"
                data-active={allDiff || undefined}
                onClick={() => setAllColumnTabs("diff")}
              >
                <FileDiff size={12} aria-hidden="true" />
                <span>全部看改动</span>
              </button>
            </fieldset>

            {comparison.status === "active" && (
              <Button
                variant="ghost"
                onClick={() => {
                  setArchiveOnDiscard(true);
                  setDiscardOpen(true);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>丢弃全部</span>
              </Button>
            )}
          </div>
        </div>

        <div className="compare-prompt-bar">
          <div
            className="compare-prompt-text"
            data-expanded={promptExpanded || undefined}
          >
            {comparison.promptPreview}
          </div>
          {comparison.promptPreview.length > 72 && (
            <button
              type="button"
              className="compare-prompt-toggle"
              onClick={() => setPromptExpanded((prev) => !prev)}
            >
              {promptExpanded ? "收起" : "展开提示词"}
            </button>
          )}
        </div>
      </header>

      <div className="compare-columns-scroll">
        <div
          className="compare-columns-grid"
          style={gridStyle}
          data-columns={comparison.entries.length}
        >
          {comparison.entries.map((entry) => (
            <CompareColumn
              key={entry.taskId}
              comparison={comparison}
              entry={entry}
              task={tasksById.get(entry.taskId)}
              tab={getColumnTab(entry.taskId)}
              onTabChange={(next) =>
                setColumnTabs((prev) => ({ ...prev, [entry.taskId]: next }))
              }
              onAdoptClick={() => setAdoptTarget(entry)}
            />
          ))}
        </div>
      </div>

      {comparison.status === "active" && (
        <form
          className="compare-followup"
          onSubmit={(event) => {
            event.preventDefault();
            void handleFollowUpSend();
          }}
        >
          <div className="compare-followup-box">
            <textarea
              className="compare-followup-input"
              aria-label="同步追问"
              rows={1}
              placeholder={`向全部 ${activeTargets.length} 个候选同步追问（Enter 发送，Shift+Enter 换行）…`}
              value={followUpText}
              disabled={sendingFollowUp}
              onChange={(event) => setFollowUpText(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void handleFollowUpSend();
                }
              }}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={
                sendingFollowUp ||
                followUpText.trim().length === 0 ||
                activeTargets.length === 0
              }
            >
              <SendHorizontal size={14} aria-hidden="true" />
              <span>{sendingFollowUp ? "发送中…" : "同步追问"}</span>
            </Button>
          </div>
        </form>
      )}

      <AdoptWinnerDialog
        open={adoptTarget !== null}
        onOpenChange={(open) => {
          if (!open) setAdoptTarget(null);
        }}
        comparison={comparison}
        winnerEntry={adoptTarget}
        winnerTask={winnerTask}
      />

      <Dialog.Root
        open={discardOpen}
        onOpenChange={(open) => {
          if (!discarding) setDiscardOpen(open);
        }}
      >
        <Dialog.Content className="compare-dialog">
          <Dialog.Title className="ui-dialog-title">丢弃全部候选</Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            将停止所有运行中的候选会话并清理全部关联 Worktree
            与分支，不会合入任何代码改动。
          </Dialog.Description>
          <div className="compare-dialog-checks">
            <label className="compare-dialog-check">
              <input
                type="checkbox"
                checked={archiveOnDiscard}
                disabled={discarding}
                onChange={(event) => setArchiveOnDiscard(event.target.checked)}
              />
              <span>同时归档全部 {comparison.entries.length} 个候选会话</span>
            </label>
          </div>
          <div className="compare-dialog-actions">
            <Button
              variant="ghost"
              disabled={discarding}
              onClick={() => setDiscardOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              disabled={discarding}
              onClick={() => void handleConfirmDiscard()}
            >
              {discarding ? "正在清理…" : "确认丢弃全部"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
