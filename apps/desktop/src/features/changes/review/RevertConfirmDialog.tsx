import type { FileDiffSummary, Task } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { Button, Dialog, toast } from "../../../components/ui";
import { t, useT } from "../../../i18n";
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
    return t("review.revert.descAdded");
  }
  if (target.change === "deleted") {
    return t("review.revert.descDeleted");
  }
  if (target.change === "modified") {
    return t("review.revert.descModified");
  }
  return t("review.revert.descRenamed", { from: target.change.renamed.from });
}

/** Confirmation dialog for reverting one file back to the task's initial baseline snapshot. */
export function RevertConfirmDialog({
  task,
  target,
  scope = "task",
  onClose,
  onReverted,
}: RevertConfirmDialogProps) {
  const tr = useT();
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
      toast(tr("review.revert.succeeded", { path: target.path }));
      onReverted(target.path);
      onClose();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      toast(tr("review.revert.failed", { error: msg }), "error");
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
        <Dialog.Title>{tr("review.revert.title")}</Dialog.Title>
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
              <div className="revert-dialog-from">
                {tr("review.revert.originalPath", { path: kind.from })}
              </div>
            )}

            <div className="revert-dialog-stats">
              {target.binary ? (
                <span>{tr("review.revert.binaryLoss")}</span>
              ) : (
                <>
                  <span>{tr("review.revert.lostChanges")}</span>
                  <span className="revert-dialog-stats-numbers">
                    <span className="diff-add">+{target.additions}</span>
                    <span className="diff-del">−{target.deletions}</span>
                  </span>
                  <span>
                    {tr("review.revert.totalLines", { count: totalLines })}
                  </span>
                </>
              )}
            </div>
          </div>
        )}

        {scope !== "task" && target && (
          <div className="revert-dialog-scope-note">
            {tr("review.revert.scopeNote")}
          </div>
        )}

        {activeBlocked && blockedReason && (
          <div className="revert-dialog-warning" role="alert">
            {blockedReason}
          </div>
        )}

        {error && (
          <div className="revert-dialog-error" role="alert">
            {tr("review.revert.failed", { error })}
          </div>
        )}

        <div className="dialog-actions">
          <Dialog.Close asChild>
            <Button disabled={busy}>{tr("common.cancel")}</Button>
          </Dialog.Close>
          <Button
            variant="danger"
            disabled={busy || activeBlocked || !target}
            onClick={() => void handleConfirm()}
          >
            {busy ? tr("review.revert.reverting") : tr("review.revert.confirm")}
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
