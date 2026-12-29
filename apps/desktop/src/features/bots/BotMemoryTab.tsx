import {
  BOT_LIMITS,
  type BotProfile,
  type BotSummary,
  type ProviderInfo,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  BookmarkCheck,
  RefreshCw,
  Save,
  Shield,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  ScrollArea,
  Textarea,
  toast,
} from "../../components/ui";
import { formatDateTime, formatNumber, useI18n } from "../../i18n";
import {
  isBotRunActiveStatus,
  useBotsStore,
  utf8ByteLength,
} from "../../stores/bots";
import {
  collectRecipientClis,
  formatBotActionError,
  formatHostLabel,
} from "./helpers";

export interface BotMemoryTabProps {
  profile: BotProfile;
  summary?: BotSummary;
  providers?: readonly ProviderInfo[];
}

/** Lazy-loaded Markdown memory editor (`MEMORY.md`). Only calls `botMemoryGet` when mounted. */
export function BotMemoryTab({
  profile,
  summary,
  providers,
}: BotMemoryTabProps) {
  const { locale, t } = useI18n();
  const memory = useBotsStore((state) => state.memoryByBot[profile.id]);
  const loading = useBotsStore((state) =>
    Boolean(state.memoryLoadingByBot[profile.id]),
  );
  const saving = useBotsStore((state) =>
    Boolean(state.memorySavingByBot[profile.id]),
  );
  const error = useBotsStore(
    (state) => state.memoryErrorByBot[profile.id] ?? null,
  );
  const draft = useBotsStore((state) => state.memoryDraftByBot[profile.id]);
  const hasConflict = useBotsStore((state) =>
    Boolean(state.memoryConflictByBot[profile.id]),
  );
  const memoryConflictServerLoaded = useBotsStore((state) =>
    Boolean(state.memoryConflictServerLoadedByBot[profile.id]),
  );
  const memoryStale = useBotsStore((state) =>
    Boolean(state.memoryStaleByBot[profile.id]),
  );
  const fromResult = useBotsStore((state) =>
    Boolean(state.memoryDraftFromResultByBot[profile.id]),
  );

  const loadMemory = useBotsStore((state) => state.loadMemory);
  const setMemoryDraft = useBotsStore((state) => state.setMemoryDraft);
  const discardMemoryDraft = useBotsStore((state) => state.discardMemoryDraft);
  const saveMemory = useBotsStore((state) => state.saveMemory);

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [reloadedForConflict, setReloadedForConflict] = useState(false);
  const clearTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Lazy load MEMORY.md strictly when the Memory tab mounts or bot changes.
  useEffect(() => {
    setReloadedForConflict(false);
    void loadMemory(profile.id).catch(() => undefined);
  }, [profile.id, loadMemory]);

  // If the disk revision moves again or conflict preview is no longer loaded,
  // clear the local preview flag so the user must reload the newest revision first.
  useEffect(() => {
    if (memoryStale || !hasConflict || !memoryConflictServerLoaded) {
      setReloadedForConflict(false);
    }
  }, [memoryStale, hasConflict, memoryConflictServerLoaded]);

  const hasLatestServerPreview = Boolean(
    memory &&
      !memoryStale &&
      (reloadedForConflict || memoryConflictServerLoaded),
  );

  const hasActiveRun = Boolean(
    summary?.currentRun && isBotRunActiveStatus(summary.currentRun.status),
  );

  const lockReason = profile.workspaceMissing
    ? t("bots.memory.disabledMissingWorkspace")
    : profile.archived
      ? t("bots.memory.disabledArchived")
      : hasActiveRun
        ? t("bots.memory.disabledActiveRun")
        : null;

  const effectiveDraft = draft ?? memory?.markdown ?? "";
  const byteLen = utf8ByteLength(effectiveDraft);
  const overLimit = byteLen > BOT_LIMITS.maxMemoryBytes;
  const hasUnsavedChanges =
    memory !== undefined
      ? effectiveDraft !== memory.markdown
      : Boolean(draft && draft.length > 0);

  const recipients = useMemo(
    () => collectRecipientClis(profile, providers),
    [profile, providers],
  );
  const hostLabel = formatHostLabel(profile.sshHostId, t);

  async function handleSave() {
    if (!memory || lockReason || saving || overLimit || hasConflict) return;
    try {
      await saveMemory(profile.id, effectiveDraft);
      setReloadedForConflict(false);
      toast(t("bots.memory.savedToast"));
    } catch {
      // Preserved in memoryErrorByBot & memoryConflictByBot without losing draft
      if (
        !useBotsStore.getState().memoryConflictServerLoadedByBot[profile.id]
      ) {
        setReloadedForConflict(false);
      }
    }
  }

  async function handleOverwriteConflict() {
    if (
      lockReason ||
      saving ||
      overLimit ||
      !memory ||
      !hasLatestServerPreview
    ) {
      return;
    }
    try {
      await saveMemory(profile.id, effectiveDraft, memory.revision, {
        allowOverwriteConflict: true,
      });
      setReloadedForConflict(false);
      toast(t("bots.memory.savedToast"));
    } catch {
      if (
        !useBotsStore.getState().memoryConflictServerLoadedByBot[profile.id]
      ) {
        setReloadedForConflict(false);
      }
    }
  }

  async function handleConfirmClear() {
    if (!memory || lockReason || saving || hasConflict) return;
    try {
      await saveMemory(profile.id, "", undefined, { clear: true });
      setClearDialogOpen(false);
      setReloadedForConflict(false);
      toast(t("bots.memory.clearedToast"));
    } catch {
      setClearDialogOpen(false);
      if (
        !useBotsStore.getState().memoryConflictServerLoadedByBot[profile.id]
      ) {
        setReloadedForConflict(false);
      }
    }
  }

  async function handleReload() {
    try {
      const loaded = await loadMemory(profile.id, { preserveDraft: true });
      if (!loaded) return;
      const nextState = useBotsStore.getState();
      setReloadedForConflict(
        Boolean(
          nextState.memoryConflictByBot[profile.id] &&
            nextState.memoryConflictServerLoadedByBot[profile.id],
        ),
      );
    } catch {
      // Handled by store error state
    }
  }

  return (
    <ScrollArea className="bots-tab-scroll">
      <section className="bots-memory-tab" aria-label={t("bots.memory.aria")}>
        <header className="bots-memory-header">
          <div>
            <h2 className="bots-section-title">{t("bots.memory.title")}</h2>
            <div className="bots-memory-meta">
              <span className="bots-mono">
                {t("bots.memory.revisionLabel", {
                  revision: (memory?.revision ?? profile.memoryRevision).slice(
                    0,
                    12,
                  ),
                })}
              </span>
              <span>
                {memory?.updatedAt != null
                  ? t("bots.memory.updatedAtLabel", {
                      time: formatDateTime(
                        memory.updatedAt,
                        {
                          year: "numeric",
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                          hourCycle: "h23",
                        },
                        locale,
                      ),
                    })
                  : t("bots.memory.neverSaved")}
              </span>
              {hasUnsavedChanges && (
                <span className="bots-mini-tag" data-tone="warning">
                  {t("bots.memory.unsavedBadge")}
                </span>
              )}
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            disabled={loading || saving}
            onClick={() => void handleReload()}
          >
            <RefreshCw
              size={13}
              className={loading ? "bots-spin-icon" : undefined}
              aria-hidden="true"
            />
            <span>{t("bots.memory.reloadButton")}</span>
          </Button>
        </header>

        {/* Recipients & Privacy Boundary Disclosure */}
        <section
          className="bots-privacy-card"
          aria-label={t("bots.memory.recipientsTitle")}
        >
          <div className="bots-privacy-head">
            <Shield size={14} aria-hidden="true" />
            <h3>{t("bots.memory.recipientsTitle")}</h3>
          </div>
          <p className="bots-field-hint">
            {t("bots.memory.recipientsDesc", { host: hostLabel })}
          </p>
          <ul className="bots-recipient-chips">
            {recipients.map((label) => (
              <li key={label} className="bots-mini-tag" data-tone="neutral">
                {label}
              </li>
            ))}
          </ul>
          <p className="bots-field-hint">{t("bots.memory.privacyBoundary")}</p>
          <p className="bots-field-hint">{t("bots.memory.clearScopeNotice")}</p>
          <p className="bots-field-hint">
            {t("bots.memory.projectBindingNotice", {
              workspace: profile.workspaceName ?? profile.workspaceId,
            })}
          </p>
        </section>

        {fromResult && (
          <div className="bots-banner" data-tone="warning" role="status">
            <BookmarkCheck size={14} aria-hidden="true" />
            <span>{t("bots.memory.draftFromResultNotice")}</span>
          </div>
        )}

        {lockReason && (
          <div className="bots-banner" data-tone="warning" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{lockReason}</span>
          </div>
        )}

        {error?.reasonCode === "secretDetected" && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <ShieldAlert size={14} aria-hidden="true" />
            <div className="bots-banner-body">
              <strong>{t("bots.memory.secretWarningTitle")}</strong>
              <span>{t("bots.memory.secretWarningDesc")}</span>
            </div>
          </div>
        )}

        {memoryStale && !hasConflict && !loading && (
          <div
            className="bots-banner"
            data-tone="warning"
            data-testid="bot-memory-stale-banner"
            role="status"
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <div className="bots-banner-body">
              <span>{t("bots.memory.externalUpdateNotice")}</span>
              <div>
                <Button
                  type="button"
                  variant="default"
                  disabled={loading || saving}
                  onClick={() => void handleReload()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{t("bots.memory.reloadButton")}</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        {hasConflict && (
          <div
            className="bots-conflict-panel"
            data-testid="bot-memory-conflict-panel"
            role="alert"
          >
            <div className="bots-conflict-head">
              <AlertTriangle size={15} aria-hidden="true" />
              <strong>{t("bots.memory.conflictTitle")}</strong>
            </div>
            <p className="bots-field-hint">
              {hasLatestServerPreview
                ? t("bots.memory.conflictDescReady")
                : t("bots.memory.conflictDesc")}
            </p>
            <div className="bots-conflict-actions">
              <Button
                type="button"
                variant="default"
                disabled={loading || saving}
                onClick={() => void handleReload()}
              >
                <RefreshCw
                  size={12}
                  className={loading ? "bots-spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>{t("bots.memory.conflictReloadKeepDraft")}</span>
              </Button>
              {hasLatestServerPreview && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={loading || saving}
                    onClick={() => {
                      discardMemoryDraft(profile.id);
                      setReloadedForConflict(false);
                    }}
                  >
                    {t("bots.memory.conflictUseServer")}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={
                      loading || saving || overLimit || Boolean(lockReason)
                    }
                    onClick={() => void handleOverwriteConflict()}
                  >
                    {t("bots.memory.conflictKeepDraft")}
                  </Button>
                </>
              )}
            </div>
            {hasLatestServerPreview && memory && (
              <div
                className="bots-conflict-server-preview"
                data-testid="bot-memory-conflict-server-preview"
              >
                <p className="bots-field-label">
                  {t("bots.memory.conflictServerHeading", {
                    revision: memory.revision.slice(0, 12),
                  })}
                </p>
                <pre className="bots-raw-plan-pre" data-selection-zone="true">
                  {memory.markdown || t("common.none")}
                </pre>
              </div>
            )}
          </div>
        )}

        {error &&
          error.reasonCode !== "memoryConflict" &&
          error.reasonCode !== "secretDetected" && (
            <div
              className="bots-banner"
              data-tone="danger"
              data-testid={!memory ? "bot-memory-load-error-banner" : undefined}
              role="alert"
            >
              <AlertTriangle size={14} aria-hidden="true" />
              <div className="bots-banner-body">
                <span>{formatBotActionError(error, t)}</span>
                {!memory && !loading && (
                  <>
                    <span>{t("bots.memory.loadFailedNotice")}</span>
                    <div>
                      <Button
                        type="button"
                        variant="default"
                        disabled={loading || saving}
                        onClick={() => void handleReload()}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t("bots.memory.retryLoadButton")}</span>
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

        {/* Editor */}
        <div className="bots-field">
          <div className="bots-field-head">
            <label htmlFor={`bot-memory-editor-${profile.id}`}>
              {t("bots.memory.editorLabel")}
            </label>
            <span
              className="bots-byte-count"
              data-over={overLimit || undefined}
              aria-live="polite"
            >
              {t("bots.memory.bytesCounter", {
                used: formatNumber(byteLen, undefined, locale),
                max: formatNumber(BOT_LIMITS.maxMemoryBytes, undefined, locale),
              })}
            </span>
          </div>
          <Textarea
            id={`bot-memory-editor-${profile.id}`}
            rows={12}
            className="bots-memory-textarea"
            value={effectiveDraft}
            disabled={!memory || loading || saving || Boolean(lockReason)}
            placeholder={t("bots.memory.editorPlaceholder")}
            onChange={(e) => setMemoryDraft(profile.id, e.target.value)}
          />
          {overLimit && (
            <p className="bots-field-error" role="alert">
              {t("bots.memory.overLimitWarning")}
            </p>
          )}
        </div>

        <div className="bots-memory-actions">
          <div className="bots-memory-actions-left">
            <Button
              ref={clearTriggerRef}
              type="button"
              variant="danger"
              disabled={
                !memory ||
                loading ||
                saving ||
                hasConflict ||
                Boolean(lockReason) ||
                (memory.byteLen === 0 && effectiveDraft.length === 0)
              }
              onClick={() => setClearDialogOpen(true)}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t("bots.memory.clearButton")}</span>
            </Button>
          </div>
          <div className="bots-memory-actions-right">
            {hasUnsavedChanges && !hasConflict && (
              <Button
                type="button"
                variant="ghost"
                disabled={loading || saving}
                onClick={() => discardMemoryDraft(profile.id)}
              >
                {t("bots.memory.discardButton")}
              </Button>
            )}
            <Button
              type="button"
              variant="primary"
              disabled={
                !memory ||
                loading ||
                saving ||
                overLimit ||
                hasConflict ||
                Boolean(lockReason) ||
                !hasUnsavedChanges
              }
              onClick={() => void handleSave()}
            >
              <Save size={13} aria-hidden="true" />
              <span>
                {saving ? t("common.saving") : t("bots.memory.saveButton")}
              </span>
            </Button>
          </div>
        </div>

        {/* Explicit Clear Confirmation Dialog */}
        <Dialog.Root open={clearDialogOpen} onOpenChange={setClearDialogOpen}>
          <Dialog.Content
            size="sm"
            onCloseAutoFocus={(event) => {
              if (clearTriggerRef.current?.isConnected) {
                event.preventDefault();
                clearTriggerRef.current.focus();
              }
            }}
          >
            <Dialog.Title>{t("bots.memory.clearDialogTitle")}</Dialog.Title>
            <Dialog.Description>
              {t("bots.memory.clearDialogDesc")}
            </Dialog.Description>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => setClearDialogOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={!memory || saving || hasConflict}
                onClick={() => void handleConfirmClear()}
              >
                {saving
                  ? t("common.saving")
                  : t("bots.memory.clearDialogConfirm")}
              </Button>
            </DialogFooter>
          </Dialog.Content>
        </Dialog.Root>
      </section>
    </ScrollArea>
  );
}
