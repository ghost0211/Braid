import type {
  BotId,
  BotProfile,
  BotRun,
  BotRunId,
  ModelInfo,
  ProviderId,
  ProviderInfo,
  SshHostConfig,
  TaskId,
  Workspace,
} from "@braid/protocol-ts";
import clsx from "clsx";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bot,
  OctagonX,
  Pencil,
  Plus,
  Server,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  EmptyState,
  IconButton,
  Tabs,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { useT } from "../../i18n";
import {
  BOT_ACTIVE_POLL_INTERVAL_MS,
  isBotRunActiveStatus,
  parseBotError,
  selectHasActiveBotRuns,
  selectIsRunDetailStaleRejected,
  useBotsStore,
} from "../../stores/bots";
import { BotAvatarIcon, BotRunStatusBadge } from "./BotAvatarIcon";
import { BotChatTab } from "./BotChatTab";
import { BotEditorDialog } from "./BotEditorDialog";
import { BotList } from "./BotList";
import { BotMemoryTab } from "./BotMemoryTab";
import { BotRunsTab } from "./BotRunsTab";
import { BotSettingsTab } from "./BotSettingsTab";
import { formatBotActionError, formatHostLabel } from "./helpers";
import "./bots.css";

export type BotWorkspaceTab = "chat" | "runs" | "memory" | "settings";

export interface BotsViewProps {
  /** Controlled selected Bot ID (from WP-160 shell navigation). */
  botId?: BotId | null;
  /** Controlled selected Run ID (for deep-linking from inbox or notifications). */
  runId?: BotRunId | null;
  /** Optional controlled workspace tab. */
  tab?: BotWorkspaceTab;
  /** Called whenever user selects or creates a Bot (or clears selection). */
  onSelectBot: (botId: BotId | null) => void;
  /** Called whenever user selects a Run inside the workspace. */
  onSelectRun?: (runId: BotRunId | null) => void;
  /** Called whenever user switches among chat / runs / memory / settings tabs. */
  onTabChange?: (tab: BotWorkspaceTab) => void;
  /** Required callback to navigate to an associated Braid Task (original session). */
  onOpenTask: (taskId: TaskId) => void;
  /** Optional override workspaces list (defaults to useWorkspacesStore). */
  workspaces?: readonly Workspace[];
  /** Optional override providers list (defaults to useProvidersStore). */
  providers?: readonly ProviderInfo[];
  /** Optional override SSH hosts list (defaults to useSshHostsStore). */
  sshHosts?: readonly SshHostConfig[];
  /** Optional override model catalog by provider (defaults to useProvidersStore.modelsByProvider). */
  modelsByProvider?: Record<ProviderId, readonly ModelInfo[] | undefined>;
  /** Render the embedded BotList pane inside BotsView (default `true`; set `false` when WP-160 mounts BotList in SecondarySidebar). */
  showListPane?: boolean;
  /** Enable 3-second active-run fallback polling while mounted (default `true`). */
  enableAutoPolling?: boolean;
  className?: string;
}

/** Standalone mountable Bot workspace with BotList, 4-tab view (Chat / Tasks / Memory / Settings), and BotEditorDialog. */
export function BotsView({
  botId,
  runId,
  tab,
  onSelectBot,
  onSelectRun,
  onTabChange,
  onOpenTask,
  workspaces,
  providers,
  sshHosts,
  modelsByProvider,
  showListPane = true,
  enableAutoPolling = true,
  className,
}: BotsViewProps) {
  const t = useT();

  const summaries = useBotsStore((state) => state.summaries);
  const includeArchived = useBotsStore((state) => state.includeArchived);
  const summariesLoading = useBotsStore((state) => state.summariesLoading);
  const summariesReady = useBotsStore((state) => state.summariesReady);
  const summariesError = useBotsStore((state) => state.summariesError);
  const storeSelectedBotId = useBotsStore((state) => state.selectedBotId);
  const storeSelectedRunId = useBotsStore((state) => state.selectedRunId);
  const profilesById = useBotsStore((state) => state.profilesById);
  const profileLoadingById = useBotsStore((state) => state.profileLoadingById);
  const profileErrorById = useBotsStore((state) => state.profileErrorById);
  const stoppingAll = useBotsStore((state) => state.stoppingAll);
  const hasActiveRuns = useBotsStore(selectHasActiveBotRuns);

  const loadSummaries = useBotsStore((state) => state.loadSummaries);
  const refreshSummaries = useBotsStore((state) => state.refreshSummaries);
  const selectBotInStore = useBotsStore((state) => state.selectBot);
  const selectRunInStore = useBotsStore((state) => state.selectRun);
  const loadBotDetail = useBotsStore((state) => state.loadBotDetail);
  const loadRuns = useBotsStore((state) => state.loadRuns);
  const loadRunDetail = useBotsStore((state) => state.loadRunDetail);
  const stopAll = useBotsStore((state) => state.stopAll);
  const appendToMemoryDraft = useBotsStore(
    (state) => state.appendToMemoryDraft,
  );
  const setDraft = useBotsStore((state) => state.setDraft);

  const [internalTab, setInternalTab] = useState<BotWorkspaceTab>("chat");
  const activeTab = tab ?? internalTab;
  const setActiveTab = useCallback(
    (next: BotWorkspaceTab) => {
      if (tab === undefined) {
        setInternalTab(next);
      }
      onTabChange?.(next);
    },
    [tab, onTabChange],
  );

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorProfile, setEditorProfile] = useState<BotProfile | null>(null);
  const [editorTemplate, setEditorTemplate] = useState<
    "handoffInspector" | null
  >(null);
  const [narrowListOpen, setNarrowListOpen] = useState(false);

  const effectiveBotId = botId !== undefined ? botId : storeSelectedBotId;
  const effectiveRunId = runId !== undefined ? runId : storeSelectedRunId;

  // Initial summaries fetch (strictly excludes botMemoryGet).
  useEffect(() => {
    if (!summariesReady && !summariesLoading) {
      void loadSummaries().catch(() => undefined);
    }
  }, [summariesReady, summariesLoading, loadSummaries]);

  // Keep store selection aligned with controlled props.
  useEffect(() => {
    if (botId !== undefined && botId !== storeSelectedBotId) {
      selectBotInStore(botId);
    }
  }, [botId, storeSelectedBotId, selectBotInStore]);

  useEffect(() => {
    if (runId !== undefined && runId !== storeSelectedRunId) {
      selectRunInStore(runId);
    }
  }, [runId, storeSelectedRunId, selectRunInStore]);

  // Load selected Bot profile & first page of Runs (never calls botMemoryGet!).
  useEffect(() => {
    if (!effectiveBotId) return;
    void loadBotDetail(effectiveBotId).catch(() => undefined);
    void loadRuns(effectiveBotId, true).catch(() => undefined);
  }, [effectiveBotId, loadBotDetail, loadRuns]);

  // Load deep-linked Run detail when provided (background mode so automatic
  // hydration never bumps manualDetailRefreshSeq or restarts exhausted retries).
  useEffect(() => {
    if (!effectiveRunId) return;
    const state = useBotsStore.getState();
    if (
      state.runsById[effectiveRunId] ||
      state.runLoadingById[effectiveRunId] ||
      state.runErrorById[effectiveRunId] ||
      state.runDetailRetryExhaustedById[effectiveRunId] ||
      selectIsRunDetailStaleRejected(state, effectiveRunId)
    ) {
      return;
    }
    void loadRunDetail(effectiveRunId, { background: true }).catch(
      () => undefined,
    );
  }, [effectiveRunId, loadRunDetail]);

  // 3-second active-run polling fallback; stops completely when idle.
  // `refreshSummaries` automatically reconciles stale/active/selected run details.
  useEffect(() => {
    if (!enableAutoPolling || !hasActiveRuns) return;
    const timer = window.setInterval(() => {
      void refreshSummaries().catch(() => undefined);
    }, BOT_ACTIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [enableAutoPolling, hasActiveRuns, refreshSummaries]);

  // Deduplicated refresh when window regains focus or visibility (when standalone).
  useEffect(() => {
    if (!enableAutoPolling) return;
    const handleResume = () => {
      if (document.visibilityState === "hidden") return;
      void refreshSummaries().catch(() => undefined);
    };
    window.addEventListener("focus", handleResume);
    document.addEventListener("visibilitychange", handleResume);
    return () => {
      window.removeEventListener("focus", handleResume);
      document.removeEventListener("visibilitychange", handleResume);
    };
  }, [enableAutoPolling, refreshSummaries]);

  const selectedSummary = useMemo(
    () => summaries.find((item) => item.id === effectiveBotId),
    [summaries, effectiveBotId],
  );
  const selectedProfile = effectiveBotId
    ? profilesById[effectiveBotId]
    : undefined;
  const profileLoading = effectiveBotId
    ? Boolean(profileLoadingById[effectiveBotId])
    : false;
  const profileError = effectiveBotId
    ? (profileErrorById[effectiveBotId] ?? null)
    : null;

  const selectedBotHasActiveRun = Boolean(
    selectedSummary?.currentRun &&
      isBotRunActiveStatus(selectedSummary.currentRun.status),
  );

  function handleSelectBot(nextId: BotId | null) {
    selectBotInStore(nextId);
    onSelectBot(nextId);
    setNarrowListOpen(false);
  }

  function handleSelectRun(nextRunId: BotRunId | null) {
    selectRunInStore(nextRunId);
    onSelectRun?.(nextRunId);
  }

  function openCreateDialog(template: "handoffInspector" | null = null) {
    setEditorProfile(null);
    setEditorTemplate(template);
    setEditorOpen(true);
  }

  function openEditDialog(profile: BotProfile) {
    setEditorProfile(profile);
    setEditorTemplate(null);
    setEditorOpen(true);
  }

  async function handleStopAll() {
    try {
      const report = await stopAll();
      if (report.unverifiedCount > 0) {
        toast(
          t("bots.stopAllUnverified", {
            requested: report.requestedCount,
            unverified: report.unverifiedCount,
          }),
          "error",
        );
      } else if (report.requestedCount > 0) {
        toast(t("bots.stopAllDone", { count: report.requestedCount }));
      } else {
        toast(t("bots.stopAllNone"));
      }
    } catch (error) {
      toast(formatBotActionError(parseBotError(error), t), "error");
    }
  }

  function handleSendExcerptToMemory(excerpt: string) {
    if (!effectiveBotId) return;
    appendToMemoryDraft(effectiveBotId, excerpt);
    setActiveTab("memory");
    toast(t("bots.chat.sentToMemoryDraftToast"));
  }

  function handleReopenInChat(run: BotRun) {
    if (!effectiveBotId) return;
    setDraft(effectiveBotId, { goal: run.goal, mode: run.mode });
    setActiveTab("chat");
    toast(t("bots.chat.reopenedToast"));
  }

  return (
    <section
      className={clsx(
        "bots-workspace",
        showListPane ? "bots-layout" : "bots-layout bots-layout--solo",
        className,
      )}
      data-list-open={narrowListOpen || undefined}
      aria-label={t("bots.workspaceAria")}
    >
      {showListPane && (
        <BotList
          summaries={summaries}
          selectedBotId={effectiveBotId}
          onSelectBot={handleSelectBot}
          onCreateBot={() => openCreateDialog(null)}
          onCreateTemplate={() => openCreateDialog("handoffInspector")}
          includeArchived={includeArchived}
          onToggleIncludeArchived={(include) => {
            void loadSummaries(include).catch(() => undefined);
          }}
          loading={summariesLoading}
          onRefresh={() => void refreshSummaries().catch(() => undefined)}
          onStopAll={() => void handleStopAll()}
          hasActiveRuns={hasActiveRuns}
          stoppingAll={stoppingAll}
          variant="panel"
        />
      )}

      <div className="bots-main-pane">
        {summariesError && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{formatBotActionError(summariesError, t)}</span>
          </div>
        )}

        {!effectiveBotId ? (
          summariesReady && summaries.length === 0 ? (
            <EmptyState
              icon={<Bot size={30} aria-hidden="true" />}
              title={t("bots.emptyTitle")}
            >
              <p className="bots-empty-desc">{t("bots.emptyDesc")}</p>
              <div className="bots-empty-actions">
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => openCreateDialog("handoffInspector")}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>{t("bots.createFromTemplate")}</span>
                </Button>
                <Button
                  type="button"
                  variant="default"
                  onClick={() => openCreateDialog(null)}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>{t("bots.newBot")}</span>
                </Button>
              </div>
            </EmptyState>
          ) : (
            <EmptyState
              icon={<Bot size={28} aria-hidden="true" />}
              title={t("bots.selectPromptTitle")}
            >
              <p className="bots-empty-desc">{t("bots.selectPromptDesc")}</p>
              <div className="bots-empty-actions">
                {showListPane && (
                  <Button
                    type="button"
                    className="bots-narrow-only-btn"
                    onClick={() => setNarrowListOpen(true)}
                  >
                    <span>{t("bots.backToList")}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => openCreateDialog(null)}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>{t("bots.newBot")}</span>
                </Button>
              </div>
            </EmptyState>
          )
        ) : !selectedProfile ? (
          <EmptyState
            icon={<Bot size={26} aria-hidden="true" />}
            title={
              profileLoading
                ? t("common.loadingEllipsis")
                : profileError
                  ? formatBotActionError(profileError, t)
                  : t("common.loadingEllipsis")
            }
          >
            {profileError && (
              <Button
                type="button"
                onClick={() =>
                  void loadBotDetail(effectiveBotId).catch(() => undefined)
                }
              >
                {t("common.retry")}
              </Button>
            )}
          </EmptyState>
        ) : (
          <div className="bots-detail-shell">
            <WorkspaceHeader
              leading={
                showListPane ? (
                  <IconButton
                    label={t("bots.toggleListAria")}
                    className="bots-narrow-only-btn"
                    onClick={() => setNarrowListOpen((prev) => !prev)}
                  >
                    <ArrowLeft size={15} aria-hidden="true" />
                  </IconButton>
                ) : undefined
              }
              icon={<BotAvatarIcon avatar={selectedProfile.avatar} size={16} />}
              title={selectedProfile.name}
              meta={
                <div className="bots-header-meta">
                  <span className="bots-mini-tag" data-tone="neutral">
                    {selectedProfile.workspaceName ??
                      selectedProfile.workspaceId}
                  </span>
                  <span className="bots-mini-tag" data-tone="neutral">
                    {selectedProfile.sshHostId && (
                      <Server size={11} aria-hidden="true" />
                    )}
                    {formatHostLabel(selectedProfile.sshHostId, t)}
                  </span>
                  {selectedSummary?.currentRun && (
                    <BotRunStatusBadge
                      status={selectedSummary.currentRun.status}
                    />
                  )}
                  {!selectedProfile.enabled && !selectedProfile.archived && (
                    <span className="bots-mini-tag" data-tone="muted">
                      {t("bots.badge.disabled")}
                    </span>
                  )}
                  {selectedProfile.archived && (
                    <span className="bots-mini-tag" data-tone="muted">
                      <Archive size={11} aria-hidden="true" />
                      {t("bots.badge.archived")}
                    </span>
                  )}
                  {selectedProfile.workspaceMissing && (
                    <span className="bots-mini-tag" data-tone="danger">
                      <AlertTriangle size={11} aria-hidden="true" />
                      {t("bots.badge.workspaceMissing")}
                    </span>
                  )}
                </div>
              }
              actions={
                <>
                  {hasActiveRuns && (
                    <Button
                      type="button"
                      variant="danger"
                      disabled={stoppingAll}
                      onClick={() => void handleStopAll()}
                    >
                      <OctagonX size={13} aria-hidden="true" />
                      <span>
                        {stoppingAll
                          ? t("bots.stopAllRunning")
                          : t("bots.stopAll")}
                      </span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    disabled={
                      selectedProfile.workspaceMissing ||
                      selectedProfile.archived ||
                      selectedBotHasActiveRun
                    }
                    onClick={() => openEditDialog(selectedProfile)}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    <span>{t("bots.editBot")}</span>
                  </Button>
                </>
              }
            />

            <Tabs.Root
              value={activeTab}
              onValueChange={(val) => setActiveTab(val as BotWorkspaceTab)}
              className="bots-tabs-root"
            >
              <div className="bots-tabs-bar">
                <Tabs.List
                  className="bots-tabs-list"
                  aria-label={t("bots.tabs.aria")}
                >
                  <Tabs.Trigger value="chat">
                    {t("bots.tabs.chat")}
                  </Tabs.Trigger>
                  <Tabs.Trigger value="runs">
                    {t("bots.tabs.runs")}
                  </Tabs.Trigger>
                  <Tabs.Trigger value="memory">
                    {t("bots.tabs.memory")}
                  </Tabs.Trigger>
                  <Tabs.Trigger value="settings">
                    {t("bots.tabs.settings")}
                  </Tabs.Trigger>
                </Tabs.List>

                {selectedSummary && (
                  <span className="bots-quota-pill">
                    {t("bots.list.dailyQuota", {
                      used: selectedSummary.dailyUsage.stepsUsed,
                      limit: selectedSummary.dailyUsage.stepsLimit,
                    })}
                  </span>
                )}
              </div>

              <Tabs.Content value="chat" className="bots-tab-panel">
                {activeTab === "chat" && (
                  <BotChatTab
                    profile={selectedProfile}
                    summary={selectedSummary}
                    selectedRunId={effectiveRunId}
                    onSelectRun={handleSelectRun}
                    providers={providers}
                    onOpenTask={onOpenTask}
                    onSendExcerptToMemory={handleSendExcerptToMemory}
                  />
                )}
              </Tabs.Content>

              <Tabs.Content value="runs" className="bots-tab-panel">
                {activeTab === "runs" && (
                  <BotRunsTab
                    profile={selectedProfile}
                    summary={selectedSummary}
                    selectedRunId={effectiveRunId}
                    onSelectRun={handleSelectRun}
                    providers={providers}
                    onOpenTask={onOpenTask}
                    onSendExcerptToMemory={handleSendExcerptToMemory}
                    onReopenInChat={handleReopenInChat}
                  />
                )}
              </Tabs.Content>

              <Tabs.Content value="memory" className="bots-tab-panel">
                {activeTab === "memory" && (
                  <BotMemoryTab
                    profile={selectedProfile}
                    summary={selectedSummary}
                    providers={providers}
                  />
                )}
              </Tabs.Content>

              <Tabs.Content value="settings" className="bots-tab-panel">
                {activeTab === "settings" && (
                  <BotSettingsTab
                    profile={selectedProfile}
                    summary={selectedSummary}
                    providers={providers}
                    onEditClick={() => openEditDialog(selectedProfile)}
                  />
                )}
              </Tabs.Content>
            </Tabs.Root>
          </div>
        )}
      </div>

      <BotEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        profile={editorProfile}
        hasActiveRun={
          editorProfile?.id === selectedProfile?.id
            ? selectedBotHasActiveRun
            : false
        }
        initialTemplate={editorTemplate}
        workspaces={workspaces}
        providers={providers}
        sshHosts={sshHosts}
        modelsByProvider={modelsByProvider}
        onSaved={(saved) => {
          handleSelectBot(saved.id);
        }}
      />
    </section>
  );
}
