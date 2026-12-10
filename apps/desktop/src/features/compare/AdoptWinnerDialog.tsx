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
import { type MessageKey, useI18n } from "../../i18n";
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

const mergeStrategyOptions: readonly {
  value: MergeStrategy;
  labelKey: MessageKey;
}[] = [
  { value: "noFf", labelKey: "compare.adopt.strategyNoFf" },
  { value: "squash", labelKey: "compare.adopt.strategySquash" },
];

/** Confirmation dialog for safely merging and adopting a winning comparison candidate. */
export function AdoptWinnerDialog({
  open,
  onOpenChange,
  comparison,
  winnerEntry,
  winnerTask,
}: AdoptWinnerDialogProps) {
  const { locale, t } = useI18n();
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
      toast(t("compare.adopt.adoptedToast", { label: winnerEntry.label }));
      if (result.warnings.length > 0) {
        toast(
          t("compare.adopt.partialWarnings", {
            warnings: result.warnings.join(locale === "zh-CN" ? "；" : "; "),
          }),
          "info",
        );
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
        <Dialog.Title className="ui-dialog-title">
          {t("compare.adopt.title")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {hasWorktree
            ? t("compare.adopt.descWorktree")
            : t("compare.adopt.descTextOnly")}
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
              <span>
                {t("board.filesCount", { count: winnerTask.diffStats.files })}
              </span>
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
            <span className="compare-dialog-field-label">
              {t("compare.adopt.mergeStrategy")}
            </span>
            <Select
              label={t("compare.adopt.mergeStrategyAria")}
              value={mergeStrategy}
              onValueChange={(value) =>
                setMergeStrategy(value as MergeStrategy)
              }
              options={mergeStrategyOptions.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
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
                <span>{t("compare.adopt.cleanupWinner")}</span>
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
                    {t("compare.adopt.discardLosers", { count: loserCount })}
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
              <span>
                {t("compare.adopt.archiveLosers", { count: loserCount })}
              </span>
            </label>
          )}
        </div>

        {errorText && (
          <div className="compare-conflict-box" role="alert">
            <div className="compare-conflict-head">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {conflictFiles.length > 0
                  ? t("compare.adopt.conflictHead")
                  : t("compare.adopt.failedHead")}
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
            {t("common.cancel")}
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
                ? t("compare.adopt.adopting")
                : hasWorktree
                  ? t("compare.adopt.confirmMerge")
                  : t("compare.adopt.confirm")}
            </span>
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
