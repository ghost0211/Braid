import {
  BOT_LIMITS,
  type BotPlanConfirmItem,
  type BotProfile,
  type BotRun,
  type BotSummary,
  type ProviderInfo,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Check,
  GitCommitHorizontal,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  IconButton,
  Input,
  Select,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import {
  selectIsRunPlanActionBlocked,
  useBotsStore,
  utf8ByteLength,
} from "../../stores/bots";
import {
  computePlanDiff,
  type EditablePlanItem,
  formatBotActionError,
  formatBotTarget,
  shortCommit,
} from "./helpers";

export interface BotPlanConfirmCardProps {
  profile: BotProfile;
  summary?: BotSummary;
  run: BotRun;
  providers?: readonly ProviderInfo[];
}

/** Interactive plan review & confirmation card shown while a Run is in `awaitingPlan`. */
export function BotPlanConfirmCard({
  profile,
  summary,
  run,
  providers,
}: BotPlanConfirmCardProps) {
  const t = useT();
  const confirmPlan = useBotsStore((state) => state.confirmPlan);
  const cancelRun = useBotsStore((state) => state.cancelRun);
  const loadRunDetail = useBotsStore((state) => state.loadRunDetail);
  const clearRunActionError = useBotsStore(
    (state) => state.clearRunActionError,
  );
  const confirming = useBotsStore((state) =>
    Boolean(state.confirmingRunIds[run.id]),
  );
  const cancelling = useBotsStore((state) =>
    Boolean(state.cancellingRunIds[run.id]),
  );
  const actionError = useBotsStore(
    (state) => state.runActionErrorById[run.id] ?? null,
  );
  const isPlanActionBlocked = useBotsStore((state) =>
    selectIsRunPlanActionBlocked(state, run.id),
  );

  const originalItems = useMemo(() => run.plan?.items ?? [], [run.plan]);
  const [draftItems, setDraftItems] = useState<EditablePlanItem[]>(() =>
    originalItems.map((item) => ({
      id: item.id,
      title: item.title,
      targetKey: item.targetKey,
      prompt: item.prompt,
    })),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const confirmLockRef = useRef(false);
  const syncedRevisionRef = useRef(`${run.id}:${run.revision}`);

  // Re-initialize draft when plan revision changes (e.g. after reloading stale plan).
  useEffect(() => {
    const key = `${run.id}:${run.revision}`;
    if (syncedRevisionRef.current === key) return;
    syncedRevisionRef.current = key;
    setDraftItems(
      originalItems.map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    );
    setValidationError(null);
  }, [run.id, run.revision, originalItems]);

  const diff = useMemo(
    () => computePlanDiff(originalItems, draftItems),
    [originalItems, draftItems],
  );

  const workerOptions = useMemo(
    () =>
      profile.workers.map((worker) => ({
        value: worker.key,
        label: formatBotTarget(worker, providers),
      })),
    [profile.workers, providers],
  );

  function handleResetEdits() {
    setDraftItems(
      originalItems.map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    );
    setValidationError(null);
  }

  function handleDeleteItem(itemId: string) {
    if (draftItems.length <= 1) return;
    setDraftItems((prev) => prev.filter((item) => item.id !== itemId));
    setValidationError(null);
  }

  async function handleConfirm() {
    if (
      confirmLockRef.current ||
      confirming ||
      cancelling ||
      isPlanActionBlocked ||
      selectIsRunPlanActionBlocked(useBotsStore.getState(), run.id)
    ) {
      return;
    }
    setValidationError(null);

    if (draftItems.length === 0) {
      setValidationError(t("bots.reason.planEmpty"));
      return;
    }

    const itemsPayload: BotPlanConfirmItem[] = [];
    for (const item of draftItems) {
      const title = item.title.trim();
      const prompt = item.prompt.trim();
      const targetKey = item.targetKey.trim();
      if (
        !title ||
        !prompt ||
        !targetKey ||
        utf8ByteLength(title) > BOT_LIMITS.maxPlanItemTitleBytes ||
        utf8ByteLength(prompt) > BOT_LIMITS.maxPlanItemPromptBytes
      ) {
        setValidationError(t("bots.plan.validationEmptyFields"));
        return;
      }
      itemsPayload.push({
        id: item.id,
        title,
        targetKey,
        prompt,
      });
    }

    confirmLockRef.current = true;
    try {
      await confirmPlan(run.id, run.revision, itemsPayload);
      toast(t("bots.plan.confirmedToast"));
    } catch {
      // Error is persisted in store `runActionErrorById[run.id]` and displayed inline.
    } finally {
      confirmLockRef.current = false;
    }
  }

  async function handleAbandon() {
    if (cancelling || confirming) return;
    try {
      await cancelRun(run.id);
      toast(t("bots.chat.cancelledToast"));
    } catch {
      // Displayed inline via runActionErrorById
    }
  }

  async function handleReloadStale() {
    clearRunActionError(run.id);
    try {
      await loadRunDetail(run.id);
    } catch {
      // Error surfaced cleanly by store
    }
  }

  const dailyStepsUsed = summary?.dailyUsage.stepsUsed ?? 0;
  const dailyStepsLimit =
    summary?.dailyUsage.stepsLimit ?? profile.limits.dailySteps;

  return (
    <section
      className="bots-plan-card"
      aria-label={t("bots.plan.title")}
      data-run-id={run.id}
    >
      <div className="bots-plan-header">
        <div className="bots-plan-title-row">
          <h3 className="bots-plan-title">{t("bots.plan.title")}</h3>
          <span className="bots-mono bots-muted">
            {t("bots.chat.revisionTag", { revision: run.revision })}
          </span>
        </div>
        <p className="bots-plan-zero-workers" role="status">
          <Shield size={13} aria-hidden="true" />
          <span>{t("bots.plan.zeroWorkersNotice")}</span>
        </p>
      </div>

      {/* Pre-confirmation baseline, permissions & resource disclosure */}
      <ul className="bots-plan-preview-list">
        <li>
          <GitCommitHorizontal size={13} aria-hidden="true" />
          <span>
            {t("bots.plan.previewBaseline", {
              branch: run.baseBranch ?? "HEAD",
              commit: shortCommit(run.baseCommit),
            })}
          </span>
        </li>
        <li>
          <Shield size={13} aria-hidden="true" />
          <span>{t("bots.plan.previewPolicy")}</span>
        </li>
        <li>
          <span>
            {t("bots.plan.previewScale", {
              count: draftItems.length,
              maxWorkers: profile.limits.maxWorkers,
              maxParallel: profile.limits.maxParallel,
              timeout: profile.limits.timeoutMinutes,
            })}
          </span>
        </li>
        <li>
          <span>
            {t("bots.plan.previewQuota", {
              used: dailyStepsUsed,
              limit: dailyStepsLimit,
            })}
          </span>
        </li>
      </ul>

      {/* Before/after confirmation diff summary */}
      <div className="bots-plan-diff-bar" role="status">
        <span>
          {diff.hasChanges
            ? t("bots.plan.diffSummary", {
                edited: diff.editedIds.size,
                removed: diff.removedItems.length,
                current: draftItems.length,
                original: originalItems.length,
              })
            : t("bots.plan.diffUnchanged")}
        </span>
        {diff.hasChanges && (
          <Button
            type="button"
            variant="ghost"
            disabled={confirming || cancelling}
            onClick={handleResetEdits}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>{t("bots.plan.resetEdits")}</span>
          </Button>
        )}
      </div>

      {diff.removedItems.length > 0 && (
        <p className="bots-plan-removed-note">
          {t("bots.plan.diffRemovedList", {
            titles: diff.removedItems.map((i) => i.title).join(", "),
          })}
        </p>
      )}

      {validationError && (
        <div className="bots-banner" data-tone="danger" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{validationError}</span>
        </div>
      )}

      {actionError && (
        <div className="bots-banner" data-tone="danger" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="bots-banner-body">
            <span>{formatBotActionError(actionError, t)}</span>
            {actionError.reasonCode === "revisionMismatch" && (
              <Button
                type="button"
                variant="default"
                onClick={() => void handleReloadStale()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t("bots.plan.staleReloadButton")}</span>
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Editable plan items */}
      <div className="bots-plan-items">
        {draftItems.map((item, idx) => {
          const isEdited = diff.editedIds.has(item.id);
          const targetDiff = diff.targetChangedById.get(item.id);
          const titleBytes = utf8ByteLength(item.title);
          const promptBytes = utf8ByteLength(item.prompt);
          return (
            <div
              key={item.id}
              className="bots-plan-item-card"
              data-edited={isEdited || undefined}
            >
              <div className="bots-plan-item-head">
                <div className="bots-plan-item-head-left">
                  <span className="bots-plan-item-index">
                    {t("bots.plan.itemIndex", { index: idx + 1 })}
                  </span>
                  {isEdited && (
                    <span className="bots-mini-tag" data-tone="warning">
                      {t("bots.plan.diffModifiedBadge")}
                    </span>
                  )}
                  {targetDiff && (
                    <span className="bots-plan-target-diff">
                      {t("bots.plan.diffTargetChanged", targetDiff)}
                    </span>
                  )}
                </div>
                <IconButton
                  label={t("bots.plan.deleteItemAria", {
                    title: item.title || `#${idx + 1}`,
                  })}
                  disabled={draftItems.length <= 1 || confirming || cancelling}
                  onClick={() => handleDeleteItem(item.id)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </IconButton>
              </div>

              <div className="bots-plan-item-fields">
                <div className="bots-field">
                  <div className="bots-field-head">
                    <label htmlFor={`plan-title-${item.id}`}>
                      {t("bots.plan.itemTitleLabel")}
                    </label>
                    <span
                      className="bots-byte-count"
                      data-over={
                        titleBytes > BOT_LIMITS.maxPlanItemTitleBytes ||
                        undefined
                      }
                    >
                      {t("bots.editor.bytesCount", {
                        used: titleBytes,
                        max: BOT_LIMITS.maxPlanItemTitleBytes,
                      })}
                    </span>
                  </div>
                  <Input
                    id={`plan-title-${item.id}`}
                    value={item.title}
                    disabled={confirming || cancelling}
                    onChange={(e) =>
                      setDraftItems((prev) =>
                        prev.map((row) =>
                          row.id === item.id
                            ? { ...row, title: e.target.value }
                            : row,
                        ),
                      )
                    }
                  />
                </div>

                <div className="bots-field">
                  <label htmlFor={`plan-target-${item.id}`}>
                    {t("bots.plan.itemTargetLabel")}
                  </label>
                  <Select
                    id={`plan-target-${item.id}`}
                    label={t("bots.plan.itemTargetLabel")}
                    value={item.targetKey}
                    onValueChange={(value) =>
                      setDraftItems((prev) =>
                        prev.map((row) =>
                          row.id === item.id
                            ? { ...row, targetKey: value }
                            : row,
                        ),
                      )
                    }
                    options={workerOptions}
                    disabled={
                      confirming || cancelling || workerOptions.length === 0
                    }
                  />
                </div>

                <div className="bots-field bots-field--full">
                  <div className="bots-field-head">
                    <label htmlFor={`plan-prompt-${item.id}`}>
                      {t("bots.plan.itemPromptLabel")}
                    </label>
                    <span
                      className="bots-byte-count"
                      data-over={
                        promptBytes > BOT_LIMITS.maxPlanItemPromptBytes ||
                        undefined
                      }
                    >
                      {t("bots.editor.bytesCount", {
                        used: promptBytes,
                        max: BOT_LIMITS.maxPlanItemPromptBytes,
                      })}
                    </span>
                  </div>
                  <Textarea
                    id={`plan-prompt-${item.id}`}
                    rows={2}
                    value={item.prompt}
                    disabled={confirming || cancelling}
                    onChange={(e) =>
                      setDraftItems((prev) =>
                        prev.map((row) =>
                          row.id === item.id
                            ? { ...row, prompt: e.target.value }
                            : row,
                        ),
                      )
                    }
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {draftItems.length <= 1 && (
        <p className="bots-field-hint">{t("bots.plan.minOneItemHint")}</p>
      )}

      <div className="bots-plan-footer">
        <Button
          type="button"
          variant="danger"
          disabled={confirming || cancelling}
          onClick={() => void handleAbandon()}
        >
          <XCircle size={13} aria-hidden="true" />
          <span>{t("bots.plan.abandonButton")}</span>
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={
            confirming ||
            cancelling ||
            isPlanActionBlocked ||
            draftItems.length === 0
          }
          onClick={() => void handleConfirm()}
        >
          <Check size={13} aria-hidden="true" />
          <span>
            {confirming
              ? t("bots.plan.confirmingButton")
              : t("bots.plan.confirmButton", { count: draftItems.length })}
          </span>
        </Button>
      </div>
    </section>
  );
}
