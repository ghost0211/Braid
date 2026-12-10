import type {
  Comparison,
  ComparisonEntry,
  MergeStrategy,
  Task,
} from "@braid/protocol-ts";
import { AlertTriangle, CheckCircle2, GitBranch, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Button,
  Dialog,
  ProviderDot,
  Select,
  toast,
} from "../../components/ui";
import { useCompareStore } from "../../stores/compare";
import { useSettingsStore } from "../../stores/settings";
import {
  isMergeConflictError,
  parseMergeConflictFiles,
} from "../changes/WorktreeBar";
import "./compare.css";

export interface AdoptWinnerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  comparison: Comparison;
  winnerEntry: ComparisonEntry | null;
  winnerTask: Task | undefined;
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

const mergeStrategyOptions: readonly { value: MergeStrategy; label: string }[] =
  [
    { value: "noFf", label: "保留合并提交（no-ff）" },
    { value: "squash", label: "压缩为单个提交（squash）" },
  ];

/** Confirmation dialog for safely merging and adopting a winning comparison candidate. */
export function AdoptWinnerDialog({
  open,
  onOpenChange,
  comparison,
  winnerEntry,
  winnerTask,
}: AdoptWinnerDialogProps) {
  const defaultMergeStrategy = useSettingsStore(
    (state) => state.settings.defaultMergeStrategy,
  );
  const adopt = useCompareStore((state) => state.adopt);

  const [mergeStrategy, setMergeStrategy] =
    useState<MergeStrategy>(defaultMergeStrategy);
  const [cleanupWinnerWorktree, setCleanupWinnerWorktree] = useState(true);
  const [discardLosers, setDiscardLosers] = useState(true);
  const [archiveLosers, setArchiveLosers] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [conflictFiles, setConflictFiles] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setMergeStrategy(defaultMergeStrategy);
    setCleanupWinnerWorktree(true);
    setDiscardLosers(true);
    setArchiveLosers(true);
    setErrorText(null);
    setConflictFiles([]);
  }, [open, defaultMergeStrategy]);

  if (!winnerEntry || !winnerTask) return null;

  const hasWorktree = Boolean(winnerTask.worktree);
  const loserCount = Math.max(0, comparison.entries.length - 1);

  async function handleConfirm() {
    if (!winnerEntry || !winnerTask || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    setConflictFiles([]);
    try {
      const result = await adopt({
        comparisonId: comparison.id,
        winnerTaskId: winnerTask.id,
        mergeStrategy: hasWorktree ? mergeStrategy : null,
        cleanupWinnerWorktree: hasWorktree ? cleanupWinnerWorktree : false,
        discardLosers: hasWorktree ? discardLosers : false,
        archiveLosers,
      });
      toast(`已采纳「${winnerEntry.label}」作为胜出方案`);
      if (result.warnings.length > 0) {
        toast(`部分清理提示：${result.warnings.join("；")}`, "info");
      }
      onOpenChange(false);
    } catch (error) {
      const message = errorMessage(error);
      setErrorText(message);
      if (isMergeConflictError(error)) {
        setConflictFiles(parseMergeConflictFiles(error));
      }
      toast(message, "error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <Dialog.Content className="compare-dialog">
        <Dialog.Title className="ui-dialog-title">采纳此方案</Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {hasWorktree
            ? "将先安全合并胜出分支回源分支；若合并发生冲突，会立刻中止且保留所有候选分支完好无损。"
            : "纯文本对比模式无需 Git 合并，确认后将标记此方案为胜出方案。"}
        </Dialog.Description>

        <div className="compare-dialog-summary">
          <div className="compare-dialog-winner-row">
            <ProviderDot provider={winnerTask.provider} />
            <span>{winnerEntry.label}</span>
            {winnerTask.model && (
              <span className="compare-column-model">{winnerTask.model}</span>
            )}
          </div>
          <div className="compare-dialog-submeta">
            {winnerTask.worktree && (
              <span className="compare-meta-chip compare-meta-chip--mono">
                <GitBranch size={12} aria-hidden="true" />
                {winnerTask.worktree.branch} → {winnerTask.worktree.baseBranch}
              </span>
            )}
            <span className="compare-column-stats">
              <span>{winnerTask.diffStats.files} 文件</span>
              <span className="compare-stat-add">
                +{winnerTask.diffStats.additions}
              </span>
              <span className="compare-stat-del">
                −{winnerTask.diffStats.deletions}
              </span>
            </span>
          </div>
        </div>

        {hasWorktree && (
          <div className="compare-dialog-field">
            <span className="compare-dialog-field-label">合并策略</span>
            <Select
              label="选择合并策略"
              value={mergeStrategy}
              onValueChange={(value) =>
                setMergeStrategy(value as MergeStrategy)
              }
              options={mergeStrategyOptions}
              disabled={submitting}
            />
          </div>
        )}

        <div className="compare-dialog-checks">
          {hasWorktree && (
            <>
              <label className="compare-dialog-check">
                <input
                  type="checkbox"
                  checked={cleanupWinnerWorktree}
                  disabled={submitting}
                  onChange={(event) =>
                    setCleanupWinnerWorktree(event.target.checked)
                  }
                />
                <span>合并后清理胜出者 worktree</span>
              </label>

              {loserCount > 0 && (
                <label className="compare-dialog-check">
                  <input
                    type="checkbox"
                    checked={discardLosers}
                    disabled={submitting}
                    onChange={(event) => setDiscardLosers(event.target.checked)}
                  />
                  <span>
                    自动停止并丢弃其余 {loserCount} 个候选的 worktree 与分支
                  </span>
                </label>
              )}
            </>
          )}

          {loserCount > 0 && (
            <label className="compare-dialog-check">
              <input
                type="checkbox"
                checked={archiveLosers}
                disabled={submitting}
                onChange={(event) => setArchiveLosers(event.target.checked)}
              />
              <span>归档其余 {loserCount} 个候选会话</span>
            </label>
          )}
        </div>

        {errorText && (
          <div className="compare-conflict-box" role="alert">
            <div className="compare-conflict-head">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {conflictFiles.length > 0
                  ? "合并冲突，已中止采纳（所有候选分支均已保留）"
                  : "采纳失败（对比状态保持未变更）"}
              </span>
            </div>
            <div>{errorText}</div>
            {conflictFiles.length > 0 && (
              <ul className="compare-conflict-files">
                {conflictFiles.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="compare-dialog-actions">
          <Button
            variant="ghost"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            variant="primary"
            disabled={submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? (
              <Loader2 size={14} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={14} aria-hidden="true" />
            )}
            <span>
              {submitting
                ? "正在采纳…"
                : hasWorktree
                  ? "确认合并并采纳"
                  : "确认采纳"}
            </span>
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
