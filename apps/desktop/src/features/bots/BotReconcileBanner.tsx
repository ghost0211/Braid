import type { BotReconcileAction, BotRun, TaskId } from "@braid/protocol-ts";
import {
  AlertTriangle,
  ExternalLink,
  OctagonX,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, DialogFooter, toast } from "../../components/ui";
import { useT } from "../../i18n";
import {
  isBotRunActiveStatus,
  isBotStepActiveStatus,
  useBotsStore,
} from "../../stores/bots";

export interface BotReconcileBannerProps {
  run: BotRun;
  onOpenTask: (taskId: TaskId) => void;
}

/**
 * Interactive recovery banner & risk confirmation dialog for `reconciling` Bot runs.
 * Offers Re-check Status (`reprobe`), Open Session, and Confirm Stopped & Release Slot
 * (`confirmStopped`) with explicit disclosure of orphan remote processes & worktrees.
 */
export function BotReconcileBanner({
  run,
  onOpenTask,
}: BotReconcileBannerProps) {
  const t = useT();
  const reconcileRun = useBotsStore((state) => state.reconcileRun);
  const reconciling = useBotsStore((state) =>
    Boolean(state.reconcilingRunIds[run.id]),
  );

  const [activeAction, setActiveAction] = useState<BotReconcileAction | null>(
    null,
  );
  const [reprobeStillPending, setReprobeStillPending] = useState(false);
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const prevRunIdRef = useRef(run.id);

  useEffect(() => {
    if (prevRunIdRef.current === run.id) return;
    prevRunIdRef.current = run.id;
    setReprobeStillPending(false);
    setConfirmDialogOpen(false);
    setActiveAction(null);
  }, [run.id]);

  const linkedTasks = useMemo(() => {
    const reconcilingSteps = run.steps.filter(
      (step) =>
        step.status === "reconciling" && step.taskId && !step.taskMissing,
    );
    const activeSteps =
      reconcilingSteps.length > 0
        ? reconcilingSteps
        : run.steps.filter(
            (step) =>
              isBotStepActiveStatus(step.status) &&
              step.taskId &&
              !step.taskMissing,
          );
    const candidateSteps =
      activeSteps.length > 0
        ? activeSteps
        : run.steps.filter((step) => step.taskId && !step.taskMissing);

    const seen = new Set<TaskId>();
    const list: Array<{ taskId: TaskId; title: string }> = [];
    for (const step of candidateSteps) {
      if (!step.taskId || seen.has(step.taskId)) continue;
      seen.add(step.taskId);
      list.push({ taskId: step.taskId, title: step.title });
    }
    return list;
  }, [run.steps]);

  const worktreePaths = useMemo(() => {
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const step of run.steps) {
      if (!step.worktreePath) continue;
      if (step.status !== "reconciling" && !isBotStepActiveStatus(step.status))
        continue;
      if (seen.has(step.worktreePath)) continue;
      seen.add(step.worktreePath);
      paths.push(step.worktreePath);
    }
    return paths;
  }, [run.steps]);

  if (run.status !== "reconciling") {
    return null;
  }

  const primaryTask = linkedTasks[0] ?? null;

  function notifyReconcileResult(action: BotReconcileAction, updated: BotRun) {
    if (updated.status === "reconciling") {
      setReprobeStillPending(true);
      toast(t("bots.reconcile.reprobeStillPendingToast"), "info");
      return;
    }

    setReprobeStillPending(false);

    if (updated.status === "awaitingPlan") {
      toast(t("bots.reconcile.planRecoveredToast"), "info");
      return;
    }

    if (isBotRunActiveStatus(updated.status)) {
      toast(t("bots.reconcile.stillActiveToast"), "info");
      return;
    }

    if (action === "reprobe") {
      toast(t("bots.reconcile.reprobeSettledToast"));
      return;
    }

    if (
      updated.status === "review" ||
      updated.status === "accepted" ||
      updated.status === "failed"
    ) {
      toast(t("bots.reconcile.confirmedSettledToast"));
      return;
    }

    toast(t("bots.reconcile.confirmedStoppedToast"));
  }

  async function handleReprobe() {
    if (reconciling) return;
    setActiveAction("reprobe");
    try {
      const updated = await reconcileRun(run.id, run.revision, "reprobe");
      notifyReconcileResult("reprobe", updated);
    } catch {
      // Displayed inline via runActionErrorById
    } finally {
      setActiveAction(null);
    }
  }

  async function handleConfirmStopped() {
    if (reconciling) return;
    setActiveAction("confirmStopped");
    try {
      const updated = await reconcileRun(
        run.id,
        run.revision,
        "confirmStopped",
      );
      setConfirmDialogOpen(false);
      notifyReconcileResult("confirmStopped", updated);
    } catch {
      setConfirmDialogOpen(false);
      // Displayed inline via runActionErrorById
    } finally {
      setActiveAction(null);
    }
  }

  return (
    <div
      className="bots-banner bots-reconcile-banner"
      data-tone="danger"
      role="alert"
      data-testid="bot-reconcile-banner"
    >
      <ShieldAlert size={15} aria-hidden="true" />
      <div className="bots-banner-body">
        <strong>{t("bots.chat.reconcilingTitle")}</strong>
        <span>{t("bots.chat.reconcilingDesc")}</span>

        {reprobeStillPending && (
          <p
            className="bots-reconcile-feedback"
            role="status"
            data-testid="bot-reconcile-reprobe-feedback"
          >
            {t("bots.reconcile.reprobeStillPending")}
          </p>
        )}

        <div className="bots-reconcile-actions">
          <Button
            type="button"
            variant="default"
            disabled={reconciling}
            onClick={() => void handleReprobe()}
          >
            <RefreshCw
              size={12}
              className={
                reconciling && activeAction === "reprobe"
                  ? "bots-spin-icon"
                  : undefined
              }
              aria-hidden="true"
            />
            <span>
              {reconciling && activeAction === "reprobe"
                ? t("bots.reconcile.reprobing")
                : t("bots.reconcile.reprobeButton")}
            </span>
          </Button>

          {primaryTask ? (
            <Button
              type="button"
              variant="default"
              onClick={() => onOpenTask(primaryTask.taskId)}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t("bots.reconcile.openSessionButton")}</span>
            </Button>
          ) : (
            <span className="bots-field-hint">
              {t("bots.reconcile.noLinkedSession")}
            </span>
          )}

          <Button
            ref={confirmTriggerRef}
            type="button"
            variant="danger"
            disabled={reconciling}
            onClick={() => setConfirmDialogOpen(true)}
          >
            <OctagonX size={12} aria-hidden="true" />
            <span>{t("bots.reconcile.confirmStoppedButton")}</span>
          </Button>
        </div>
      </div>

      <Dialog.Root open={confirmDialogOpen} onOpenChange={setConfirmDialogOpen}>
        <Dialog.Content
          size="sm"
          onCloseAutoFocus={(event) => {
            if (confirmTriggerRef.current?.isConnected) {
              event.preventDefault();
              confirmTriggerRef.current.focus();
            }
          }}
        >
          <Dialog.Title>{t("bots.reconcile.confirmDialogTitle")}</Dialog.Title>
          <Dialog.Description>
            {t("bots.reconcile.confirmDialogDesc")}
          </Dialog.Description>

          <div className="bots-reconcile-dialog-body">
            <div className="bots-banner" data-tone="warning" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t("bots.reconcile.confirmDialogWarning")}</span>
            </div>

            {worktreePaths.length > 0 && (
              <div className="bots-reconcile-worktrees">
                <p className="bots-field-hint">
                  {t("bots.reconcile.confirmDialogWorktreesLabel")}
                </p>
                <ul className="bots-reconcile-worktree-list">
                  {worktreePaths.map((wtPath) => (
                    <li key={wtPath} className="bots-mono">
                      {wtPath}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={reconciling}
              onClick={() => setConfirmDialogOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={reconciling}
              onClick={() => void handleConfirmStopped()}
            >
              {reconciling && activeAction === "confirmStopped"
                ? t("bots.reconcile.confirmingStopped")
                : t("bots.reconcile.confirmDialogAction")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
