import type { MergeStrategy, Task } from "@braid/protocol-ts";
import {
  AlertTriangle,
  ExternalLink,
  GitBranch,
  LoaderCircle,
} from "lucide-react";
import { useState } from "react";
import {
  Button,
  Dialog,
  Switch,
  Textarea,
  Tooltip,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import "./worktree.css";

export interface WorktreeBarProps {
  task: Task;
  /** Optional callback triggered after a successful merge, commit, or discard. */
  onAfterAction?: () => void;
}

interface MergeConflictState {
  message: string;
  files: string[];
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

function errorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

/** Extracts conflicted file paths from a backend merge-conflict error message. */
export function parseMergeConflictFiles(error: unknown): string[] {
  const text = errorMessage(error);
  const files: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      files.push(trimmed);
    }
  };

  let inConflictList = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    // Matches backend conflict-list heading (protocol text from Rust core).
    if (
      trimmed.includes("\u51b2\u7a81\u6587\u4ef6\uff1a") ||
      trimmed.includes("\u51b2\u7a81\u6587\u4ef6:")
    ) {
      inConflictList = true;
      continue;
    }
    if (inConflictList && trimmed.startsWith("- ")) {
      pushUnique(trimmed.slice(2));
      continue;
    }
    const gitMatch = /^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+)$/i.exec(
      trimmed,
    );
    if (gitMatch?.[1]) {
      pushUnique(gitMatch[1]);
    }
  }

  return files;
}

/** Returns whether an IPC error represents a Git merge conflict. */
export function isMergeConflictError(error: unknown): boolean {
  const text = errorMessage(error);
  const code = errorCode(error);
  if (parseMergeConflictFiles(error).length > 0) return true;
  // Matches backend conflict error message (protocol text from Rust core).
  const hasZhConflict = text.includes("\u5408\u5e76\u5b58\u5728\u51b2\u7a81");
  if (code === "conflict" && (hasZhConflict || /merge conflict/i.test(text))) {
    return true;
  }
  return hasZhConflict || /merge conflict/i.test(text);
}

async function refreshTaskInStore(taskId: string): Promise<void> {
  try {
    const updated = await api.taskGet(taskId);
    useTasksStore.getState().upsert(updated);
  } catch {
    // Task may already have been updated via event stream or deleted.
  }
}

/** Bottom action bar for isolated Git worktree tasks (merge, commit, discard). */
export function WorktreeBar({ task, onAfterAction }: WorktreeBarProps) {
  const t = useT();
  const worktree = task.worktree;
  const [mergeOpen, setMergeOpen] = useState(false);
  const [strategy, setStrategy] = useState<MergeStrategy>(
    () => useSettingsStore.getState().settings.defaultMergeStrategy,
  );
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<MergeConflictState | null>(null);

  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);

  const [discardOpen, setDiscardOpen] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [discardBusy, setDiscardBusy] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  if (!worktree) return null;

  const isActive =
    task.status === "starting" ||
    task.status === "running" ||
    task.status === "awaitingApproval";
  const disabledHint = isActive ? t("worktree.activeDisabled") : undefined;
  const anyBusy = mergeBusy || commitBusy || discardBusy;

  const openMergeDialog = () => {
    setStrategy(useSettingsStore.getState().settings.defaultMergeStrategy);
    setMergeError(null);
    setConflict(null);
    setMergeOpen(true);
  };

  const openCommitDialog = () => {
    setCommitError(null);
    setCommitMessage(task.title.trim() ? `chore: ${task.title.trim()}` : "");
    setCommitOpen(true);
  };

  const openDiscardDialog = () => {
    setDiscardError(null);
    setDeleteBranch(true);
    setDiscardOpen(true);
  };

  const handleMerge = async () => {
    setMergeBusy(true);
    setMergeError(null);
    setConflict(null);
    try {
      await api.worktreeMerge(task.id, strategy);
      await refreshTaskInStore(task.id);
      setMergeOpen(false);
      toast(
        t("worktree.mergedToast", {
          branch: worktree.branch,
          base: worktree.baseBranch,
        }),
      );
      onAfterAction?.();
    } catch (error) {
      if (isMergeConflictError(error)) {
        setConflict({
          message: errorMessage(error),
          files: parseMergeConflictFiles(error),
        });
      } else {
        setMergeError(errorMessage(error));
      }
    } finally {
      setMergeBusy(false);
    }
  };

  const handleOpenEditor = async () => {
    try {
      await api.workspaceOpenExternal(task.workspaceId, "editor");
      toast(t("worktree.openedEditorToast"));
    } catch (error) {
      toast(
        t("conversation.header.openEditorFailed", {
          error: errorMessage(error),
        }),
        "error",
      );
    }
  };

  const handleCommit = async () => {
    const trimmed = commitMessage.trim();
    if (!trimmed) return;
    setCommitBusy(true);
    setCommitError(null);
    try {
      await api.worktreeCommit(task.id, trimmed);
      await refreshTaskInStore(task.id);
      setCommitOpen(false);
      toast(t("worktree.committedToast", { branch: worktree.branch }));
      onAfterAction?.();
    } catch (error) {
      setCommitError(errorMessage(error));
    } finally {
      setCommitBusy(false);
    }
  };

  const handleDiscard = async () => {
    setDiscardBusy(true);
    setDiscardError(null);
    try {
      await api.worktreeDiscard(task.id, deleteBranch);
      await refreshTaskInStore(task.id);
      setDiscardOpen(false);
      toast(
        deleteBranch
          ? t("worktree.discardedWithBranch", { branch: worktree.branch })
          : t("worktree.discardedKeepBranch", { branch: worktree.branch }),
      );
      onAfterAction?.();
    } catch (error) {
      setDiscardError(errorMessage(error));
    } finally {
      setDiscardBusy(false);
    }
  };

  return (
    <>
      <footer className="changes-worktree-bar worktree-bar">
        <Tooltip
          content={t("worktree.metaTooltip", {
            branch: worktree.branch,
            base: worktree.baseBranch,
            sha: worktree.baseCommit.slice(0, 8),
            path: worktree.path,
          })}
        >
          <span className="worktree-bar-meta" title={worktree.path}>
            <GitBranch size={12} aria-hidden="true" />
            <span className="changes-worktree-branch worktree-bar-branch">
              {worktree.branch}
            </span>
          </span>
        </Tooltip>

        <div className="worktree-bar-actions">
          <Button
            variant="primary"
            disabled={isActive || anyBusy}
            title={
              disabledHint ??
              t("worktree.mergeTooltip", {
                branch: worktree.branch,
                base: worktree.baseBranch,
              })
            }
            onClick={openMergeDialog}
          >
            {t("worktree.mergeTo", { branch: worktree.baseBranch })}
          </Button>
          <Button
            disabled={isActive || anyBusy}
            title={
              disabledHint ??
              t("worktree.commitTooltip", { branch: worktree.branch })
            }
            onClick={openCommitDialog}
          >
            {t("worktree.commit")}
          </Button>
          <Button
            variant="danger"
            disabled={isActive || anyBusy}
            title={disabledHint ?? t("worktree.discardTooltip")}
            onClick={openDiscardDialog}
          >
            {t("worktree.discard")}
          </Button>
        </div>
      </footer>

      {/* Merge confirm & conflict dialog */}
      <Dialog.Root
        open={mergeOpen}
        onOpenChange={(open) => {
          if (!mergeBusy) setMergeOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>
            {t("worktree.mergeTitle", { branch: worktree.baseBranch })}
          </Dialog.Title>
          <Dialog.Description>{t("worktree.mergeDesc")}</Dialog.Description>

          <div className="worktree-dialog-meta">
            <div className="worktree-dialog-meta-row">
              <span>{t("worktree.sourceBranch")}</span>
              <code>{worktree.branch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>{t("worktree.targetBranch")}</span>
              <code>{worktree.baseBranch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>{t("worktree.worktreeDir")}</span>
              <code>{worktree.path}</code>
            </div>
          </div>

          {!conflict ? (
            <>
              <fieldset
                className="worktree-strategy-group"
                aria-label={t("compare.adopt.mergeStrategy")}
              >
                <legend>{t("compare.adopt.mergeStrategy")}</legend>
                <label
                  className="worktree-strategy-option"
                  data-checked={strategy === "noFf" ? "true" : "false"}
                >
                  <input
                    type="radio"
                    name={`wt-merge-strategy-${task.id}`}
                    value="noFf"
                    checked={strategy === "noFf"}
                    disabled={mergeBusy}
                    onChange={() => setStrategy("noFf")}
                  />
                  <span>
                    <strong>{t("worktree.strategyNoFfTitle")}</strong>
                    <small>{t("worktree.strategyNoFfDesc")}</small>
                  </span>
                </label>
                <label
                  className="worktree-strategy-option"
                  data-checked={strategy === "squash" ? "true" : "false"}
                >
                  <input
                    type="radio"
                    name={`wt-merge-strategy-${task.id}`}
                    value="squash"
                    checked={strategy === "squash"}
                    disabled={mergeBusy}
                    onChange={() => setStrategy("squash")}
                  />
                  <span>
                    <strong>{t("worktree.strategySquashTitle")}</strong>
                    <small>{t("worktree.strategySquashDesc")}</small>
                  </span>
                </label>
              </fieldset>

              <p className="worktree-hint">
                {t("worktree.autoCommitHintBefore")}
                <code>{worktree.branch}</code>
                {t("worktree.autoCommitHintAfter")}
              </p>

              {mergeError && (
                <div className="worktree-error" role="alert">
                  {mergeError}
                </div>
              )}

              <div className="dialog-actions">
                <Button
                  disabled={mergeBusy}
                  onClick={() => setMergeOpen(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={mergeBusy}
                  onClick={() => void handleMerge()}
                >
                  {mergeBusy && (
                    <LoaderCircle
                      size={13}
                      className="spin"
                      aria-hidden="true"
                    />
                  )}
                  {t("worktree.confirmMerge")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="worktree-conflict-box" role="alert">
                <div className="worktree-conflict-head">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{t("worktree.conflictHead")}</span>
                </div>
                {conflict.files.length > 0 ? (
                  <ul
                    className="worktree-conflict-list"
                    aria-label={t("worktree.conflictListAria")}
                  >
                    {conflict.files.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="worktree-hint">{conflict.message}</p>
                )}
                <p className="worktree-hint">
                  {t("worktree.conflictResolveHint")}
                </p>
              </div>

              <div className="dialog-actions">
                <Button onClick={() => setMergeOpen(false)}>
                  {t("common.close")}
                </Button>
                <Button
                  variant="primary"
                  onClick={() => void handleOpenEditor()}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  {t("worktree.resolveInEditor")}
                </Button>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Root>

      {/* Commit dialog */}
      <Dialog.Root
        open={commitOpen}
        onOpenChange={(open) => {
          if (!commitBusy) setCommitOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>{t("worktree.commitTitle")}</Dialog.Title>
          <Dialog.Description>
            {t("worktree.commitDesc", { branch: worktree.branch })}
          </Dialog.Description>

          <div className="worktree-field">
            <label htmlFor={`wt-commit-msg-${task.id}`}>
              {t("worktree.commitMessage")}
            </label>
            <Textarea
              id={`wt-commit-msg-${task.id}`}
              aria-label={t("worktree.commitMessage")}
              className="worktree-commit-input"
              placeholder={t("worktree.commitPlaceholder")}
              value={commitMessage}
              disabled={commitBusy}
              onChange={(event) => setCommitMessage(event.target.value)}
            />
          </div>

          {commitError && (
            <div className="worktree-error" role="alert">
              {commitError}
            </div>
          )}

          <div className="dialog-actions">
            <Button disabled={commitBusy} onClick={() => setCommitOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={commitBusy || !commitMessage.trim()}
              onClick={() => void handleCommit()}
            >
              {commitBusy && (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              )}
              {t("worktree.confirmCommit")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Discard confirm dialog */}
      <Dialog.Root
        open={discardOpen}
        onOpenChange={(open) => {
          if (!discardBusy) setDiscardOpen(open);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>{t("worktree.discardTitle")}</Dialog.Title>
          <Dialog.Description>{t("worktree.discardDesc")}</Dialog.Description>

          <div className="worktree-dialog-meta">
            <div className="worktree-dialog-meta-row">
              <span>{t("conversation.header.branch")}</span>
              <code>{worktree.branch}</code>
            </div>
            <div className="worktree-dialog-meta-row">
              <span>{t("worktree.dirLabel")}</span>
              <code>{worktree.path}</code>
            </div>
          </div>

          <div className="worktree-toggle-row">
            <Switch
              aria-label={t("worktree.deleteBranchAria")}
              checked={deleteBranch}
              disabled={discardBusy}
              onCheckedChange={setDeleteBranch}
            />
            <span>
              {t("worktree.deleteBranchPrefix")}
              <code>{worktree.branch}</code>
            </span>
          </div>

          {discardError && (
            <div className="worktree-error" role="alert">
              {discardError}
            </div>
          )}

          <div className="dialog-actions">
            <Button
              disabled={discardBusy}
              onClick={() => setDiscardOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={discardBusy}
              onClick={() => void handleDiscard()}
            >
              {discardBusy && (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              )}
              {t("worktree.confirmDiscard")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
