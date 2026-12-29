import type {
  BotProfile,
  BotSaveInput,
  BotSummary,
  ProviderInfo,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Archive,
  Pencil,
  Power,
  RotateCcw,
  Shield,
} from "lucide-react";
import { useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  ProviderDot,
  ScrollArea,
  toast,
} from "../../components/ui";
import { formatDateTime, formatNumber, useI18n } from "../../i18n";
import {
  isBotRunActiveStatus,
  parseBotError,
  useBotsStore,
} from "../../stores/bots";
import {
  formatBotActionError,
  formatBotTarget,
  formatHostLabel,
  usageCompletenessLabelKey,
} from "./helpers";

export interface BotSettingsTabProps {
  profile: BotProfile;
  summary?: BotSummary;
  providers?: readonly ProviderInfo[];
  onEditClick: () => void;
}

/** Settings tab displaying profile config, whitelist, limits, risk boundary, and lifecycle controls. */
export function BotSettingsTab({
  profile,
  summary,
  providers,
  onEditClick,
}: BotSettingsTabProps) {
  const { locale, t } = useI18n();
  const saveBot = useBotsStore((state) => state.saveBot);
  const [busy, setBusy] = useState(false);
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const archiveTriggerRef = useRef<HTMLButtonElement | null>(null);

  const hasActiveRun = Boolean(
    summary?.currentRun && isBotRunActiveStatus(summary.currentRun.status),
  );
  const hostLabel = formatHostLabel(profile.sshHostId, t);

  function buildLifecycleInput(patch: {
    enabled?: boolean;
    archived?: boolean;
  }): BotSaveInput {
    const nextArchived = patch.archived ?? profile.archived;
    const nextEnabled = nextArchived
      ? false
      : (patch.enabled ?? profile.enabled);
    return {
      id: profile.id,
      expectedRevision: profile.revision,
      name: profile.name,
      avatar: profile.avatar,
      purpose: profile.purpose,
      rules: profile.rules,
      workspaceId: profile.workspaceId,
      coordinator: profile.coordinator,
      workers: profile.workers,
      limits: profile.limits,
      enabled: nextEnabled,
      archived: nextArchived,
    };
  }

  async function handleToggleEnabled() {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    const nextEnabled = !profile.enabled;
    try {
      await saveBot(buildLifecycleInput({ enabled: nextEnabled }));
      toast(
        nextEnabled
          ? t("bots.settings.enabledToast")
          : t("bots.settings.disabledToast"),
      );
    } catch (error) {
      setErrorText(formatBotActionError(parseBotError(error), t));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmArchive() {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await saveBot(buildLifecycleInput({ enabled: false, archived: true }));
      setArchiveDialogOpen(false);
      toast(t("bots.settings.archivedToast"));
    } catch (error) {
      setErrorText(formatBotActionError(parseBotError(error), t));
      setArchiveDialogOpen(false);
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore() {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await saveBot(buildLifecycleInput({ enabled: true, archived: false }));
      toast(t("bots.settings.restoredToast"));
    } catch (error) {
      setErrorText(formatBotActionError(parseBotError(error), t));
    } finally {
      setBusy(false);
    }
  }

  const daily = summary?.dailyUsage;

  return (
    <ScrollArea className="bots-tab-scroll">
      <section
        className="bots-settings-tab"
        aria-label={t("bots.settings.aria")}
      >
        {profile.workspaceMissing && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("bots.settings.missingWorkspaceBanner")}</span>
          </div>
        )}

        {errorText && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{errorText}</span>
          </div>
        )}

        <div className="bots-settings-grid">
          {/* Project & Host */}
          <section className="bots-detail-card">
            <h3>{t("bots.settings.projectCard")}</h3>
            <dl className="bots-kv-grid">
              <div>
                <dt>{t("bots.editor.workspaceLabel")}</dt>
                <dd>{profile.workspaceName ?? profile.workspaceId}</dd>
              </div>
              <div>
                <dt>{t("bots.settings.workspaceIdLabel")}</dt>
                <dd className="bots-mono">{profile.workspaceId}</dd>
              </div>
              <div>
                <dt>{t("bots.settings.hostLabel")}</dt>
                <dd>{hostLabel}</dd>
              </div>
            </dl>
            <p className="bots-field-hint">
              {t("bots.settings.immutableNotice")}
            </p>
          </section>

          {/* Identity & Rules */}
          <section className="bots-detail-card">
            <div className="bots-card-head-row">
              <h3>{t("bots.settings.identityCard")}</h3>
              <span className="bots-mono bots-muted">
                {t("bots.chat.revisionTag", { revision: profile.revision })}
              </span>
            </div>
            <p className="bots-settings-purpose">{profile.purpose}</p>
            {profile.rules && (
              <pre className="bots-settings-rules" data-selection-zone="true">
                {profile.rules}
              </pre>
            )}
          </section>

          {/* Targets Whitelist */}
          <section className="bots-detail-card">
            <h3>{t("bots.settings.targetsCard")}</h3>
            <ul className="bots-targets-list">
              <li className="bots-target-item">
                <span className="bots-mini-tag" data-tone="neutral">
                  {t("bots.settings.coordinatorRole")}
                </span>
                <ProviderDot provider={profile.coordinator.provider} />
                <span>{formatBotTarget(profile.coordinator, providers)}</span>
              </li>
              {profile.workers.length === 0 ? (
                <li className="bots-field-hint">
                  {t("bots.settings.noWorkersConfigured")}
                </li>
              ) : (
                profile.workers.map((worker) => (
                  <li key={worker.key} className="bots-target-item">
                    <span className="bots-mini-tag" data-tone="neutral">
                      {t("bots.settings.workerRole", { key: worker.key })}
                    </span>
                    <ProviderDot provider={worker.provider} />
                    <span>{formatBotTarget(worker, providers)}</span>
                  </li>
                ))
              )}
            </ul>
          </section>

          {/* Limits & Quota */}
          <section className="bots-detail-card">
            <h3>{t("bots.settings.limitsCard")}</h3>
            <dl className="bots-kv-grid">
              <div>
                <dt>{t("bots.editor.maxWorkersLabel", { max: 4 })}</dt>
                <dd>{profile.limits.maxWorkers}</dd>
              </div>
              <div>
                <dt>
                  {t("bots.editor.maxParallelLabel", {
                    max: profile.limits.maxWorkers,
                  })}
                </dt>
                <dd>{profile.limits.maxParallel}</dd>
              </div>
              <div>
                <dt>
                  {t("bots.editor.timeoutMinutesLabel", { min: 1, max: 240 })}
                </dt>
                <dd>{profile.limits.timeoutMinutes}</dd>
              </div>
              <div>
                <dt>
                  {t("bots.editor.dailyStepsLabel", { min: 1, max: 200 })}
                </dt>
                <dd>{profile.limits.dailySteps}</dd>
              </div>
            </dl>
            {daily && (
              <div className="bots-quota-box">
                <span>
                  {t("bots.settings.dailyStepsUsed", {
                    used: daily.stepsUsed,
                    limit: daily.stepsLimit,
                  })}
                </span>
                <span>
                  {daily.tokensLimit != null
                    ? t("bots.settings.dailyTokensUsed", {
                        used: formatNumber(daily.tokensUsed, undefined, locale),
                        limit: formatNumber(
                          daily.tokensLimit,
                          undefined,
                          locale,
                        ),
                      })
                    : t("bots.settings.dailyTokensUnlimited", {
                        used: formatNumber(daily.tokensUsed, undefined, locale),
                      })}{" "}
                  · {t(usageCompletenessLabelKey(daily.tokenCompleteness))}
                </span>
                <span className="bots-muted">
                  {t("bots.settings.quotaResetsAt", {
                    time: formatDateTime(
                      daily.resetsAt,
                      {
                        month: "short",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        timeZone: "UTC",
                        hourCycle: "h23",
                      },
                      locale,
                    ),
                  })}
                </span>
              </div>
            )}
          </section>

          {/* Risk & Isolation */}
          <section className="bots-detail-card bots-detail-card--full">
            <div className="bots-privacy-head">
              <Shield size={14} aria-hidden="true" />
              <h3>{t("bots.settings.riskCard")}</h3>
            </div>
            <p className="bots-field-hint">{t("bots.editor.riskNotice")}</p>
          </section>

          {/* Lifecycle Actions */}
          <section className="bots-detail-card bots-detail-card--full">
            <h3>{t("bots.settings.lifecycleCard")}</h3>
            {hasActiveRun && (
              <p className="bots-field-hint">
                {t("bots.settings.editBlockedActive")}{" "}
                {t("bots.settings.archiveBlockedActive")}
              </p>
            )}
            <div className="bots-settings-actions">
              <Button
                type="button"
                variant="primary"
                disabled={
                  busy ||
                  profile.workspaceMissing ||
                  profile.archived ||
                  hasActiveRun
                }
                onClick={onEditClick}
              >
                <Pencil size={13} aria-hidden="true" />
                <span>{t("bots.settings.editButton")}</span>
              </Button>

              {!profile.archived && (
                <Button
                  type="button"
                  variant={profile.enabled ? "danger" : "default"}
                  disabled={
                    busy ||
                    profile.workspaceMissing ||
                    (!profile.enabled && hasActiveRun)
                  }
                  onClick={() => void handleToggleEnabled()}
                >
                  <Power size={13} aria-hidden="true" />
                  <span>
                    {profile.enabled
                      ? t("bots.settings.disableButton")
                      : t("bots.settings.enableButton")}
                  </span>
                </Button>
              )}

              {profile.archived ? (
                <Button
                  type="button"
                  variant="default"
                  disabled={busy || profile.workspaceMissing}
                  onClick={() => void handleRestore()}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{t("bots.settings.restoreButton")}</span>
                </Button>
              ) : (
                <Button
                  ref={archiveTriggerRef}
                  type="button"
                  variant="danger"
                  disabled={busy || hasActiveRun}
                  onClick={() => setArchiveDialogOpen(true)}
                >
                  <Archive size={13} aria-hidden="true" />
                  <span>{t("bots.settings.archiveButton")}</span>
                </Button>
              )}
            </div>
          </section>
        </div>

        <Dialog.Root
          open={archiveDialogOpen}
          onOpenChange={setArchiveDialogOpen}
        >
          <Dialog.Content
            size="sm"
            onCloseAutoFocus={(event) => {
              if (archiveTriggerRef.current?.isConnected) {
                event.preventDefault();
                archiveTriggerRef.current.focus();
              }
            }}
          >
            <Dialog.Title>
              {t("bots.settings.archiveDialogTitle", { name: profile.name })}
            </Dialog.Title>
            <Dialog.Description>
              {t("bots.settings.archiveDialogDesc")}
            </Dialog.Description>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setArchiveDialogOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                onClick={() => void handleConfirmArchive()}
              >
                {busy
                  ? t("common.saving")
                  : t("bots.settings.archiveDialogConfirm")}
              </Button>
            </DialogFooter>
          </Dialog.Content>
        </Dialog.Root>
      </section>
    </ScrollArea>
  );
}
