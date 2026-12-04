import type { FileDiffSummary, Task } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { Button, Dialog, toast } from "../../../components/ui";
import { api } from "../../../lib/ipc";
import {
  errorMessage,
  formatChangeKind,
  isTaskActiveForRevert,
  revertDisabledReason,
} from "./utils";
import "./review.css";

export interface RevertConfirmDialogProps {
  task: Task;
  target: FileDiffSummary | null;
  scope?: string;
  onClose: () => void;
  onReverted: (path: string) => void;
}

function describeRevertImpact(target: FileDiffSummary): string {
  if (target.change === "added") {
    return "确定回滚此新增文件？该文件将被直接删除，此操作无法撤销。";
  }
  if (target.change === "deleted") {
    return "确定回滚此已删除文件？该文件将恢复到任务开始前的原始内容，此操作无法撤销。";
  }
  if (target.change === "modified") {
    return "确定回滚此文件的改动？该文件将恢复到任务开始前的原始内容，此操作无法撤销。";
  }
  return `确定回滚此重命名文件？将还原为 ${target.change.renamed.from} 并恢复任务开始前的原始内容，此操作无法撤销。`;
}

/** Confirmation dialog for reverting one file back to the task's initial baseline snapshot. */
export function RevertConfirmDialog({
  task,
  target,
  scope = "task",
  onClose,
  onReverted,
}: RevertConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target) {
      setError(null);
      setBusy(false);
    }
  }, [target]);

  const activeBlocked = isTaskActiveForRevert(task.status);
  const blockedReason = revertDisabledReason(task.status);

  const handleConfirm = async () => {
    if (!target || busy || activeBlocked) return;
    setBusy(true);
    setError(null);
    try {
      await api.fileRevert(task.id, target.path);
      toast(`已回滚 ${target.path}`);
      onReverted(target.path);
      onClose();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      toast(`回滚失败：${msg}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const kind = target ? formatChangeKind(target.change) : null;
  const totalLines = target ? target.additions + target.deletions : 0;

  return (
    <Dialog.Root
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose();
        }
      }}
    >
      <Dialog.Content>
        <Dialog.Title>回滚文件改动</Dialog.Title>
        <Dialog.Description>
          {target ? describeRevertImpact(target) : ""}
        </Dialog.Description>

        {target && kind && (
          <div className="revert-dialog-summary">
            <div className="revert-dialog-file">
              <span
                className="changes-kind"
                data-kind={kind.letter}
                aria-hidden="true"
              >
                {kind.letter}
              </span>
              <span className="sr-only">{kind.label}</span>
              <code>{target.path}</code>
            </div>

            {kind.from && (
              <div className="revert-dialog-from">原路径：{kind.from}</div>
            )}

            <div className="revert-dialog-stats">
              {target.binary ? (
                <span>二进制文件，将丢失对该文件的全部改动</span>
              ) : (
                <>
                  <span>将丢失的改动：</span>
                  <span className="revert-dialog-stats-numbers">
                    <span className="diff-add">+{target.additions}</span>
                    <span className="diff-del">−{target.deletions}</span>
                  </span>
                  <span>（共 {totalLines} 行）</span>
                </>
              )}
            </div>
          </div>
        )}

        {scope !== "task" && target && (
          <div className="revert-dialog-scope-note">
            注：按文件回滚会将该文件恢复至本任务开始前的初始状态。
          </div>
        )}

        {activeBlocked && blockedReason && (
          <div className="revert-dialog-warning" role="alert">
            {blockedReason}
          </div>
        )}

        {error && (
          <div className="revert-dialog-error" role="alert">
            回滚失败：{error}
          </div>
        )}

        <div className="dialog-actions">
          <Dialog.Close asChild>
            <Button disabled={busy}>取消</Button>
          </Dialog.Close>
          <Button
            variant="danger"
            disabled={busy || activeBlocked || !target}
            onClick={() => void handleConfirm()}
          >
            {busy ? "正在回滚…" : "确认回滚"}
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
