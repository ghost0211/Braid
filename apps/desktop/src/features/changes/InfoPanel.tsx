import type {
  ProviderCapabilities,
  TaskEventEnvelope,
  TokenUsage,
} from "@braid/protocol-ts";
import { Copy, FolderSearch } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  ProviderDot,
  ScrollArea,
  toast,
} from "../../components/ui";
import { t, useI18n } from "../../i18n";
import {
  type ControlErrorNotice,
  type EffortResetDeferredNotice,
  type FieldFailureNotice,
  formatConfigWarning,
  formatEffortMapping,
  type ParsedEffortMapping,
  parseConfigWarning,
  parseEffortMapping,
} from "../../i18n/configNotice";
import { api, isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSelectedTask } from "../../stores/ui";
import { TaskLineage } from "../handoff";
import {
  contextOccupancyLevel,
  formatTokens,
  normalizeContextWindow,
} from "../usage/ContextWindowRing";
import { AgentInventorySection } from "./AgentInventorySection";
import "./changes.css";

interface LiveContextSnapshot {
  usedTokens: number;
  contextWindow: number;
  instructionsTokens: number | null;
}

const capabilityKeys = [
  "loadSession",
  "setModel",
  "setMode",
  "images",
  "slashCommands",
  "plan",
  "usage",
] as const satisfies readonly (keyof ProviderCapabilities)[];

interface SessionWarnings {
  model: FieldFailureNotice | null;
  mode: FieldFailureNotice | null;
  effort: FieldFailureNotice | EffortResetDeferredNotice | null;
  general: ControlErrorNotice | null;
}

interface SessionSnapshot {
  id: string;
  model: string | null;
  mode: string | null;
  effortMapping: ParsedEffortMapping | null;
  warnings: SessionWarnings;
}

function emptyWarnings(): SessionWarnings {
  return {
    model: null,
    mode: null,
    effort: null,
    general: null,
  };
}

interface InfoState {
  session: SessionSnapshot | null;
  completedInput: number;
  completedOutput: number;
  completedCached: number;
  completedReasoning: number;
  completedTurns: number;
  turnActive: boolean;
  completedTurnIds: ReadonlySet<string>;
  liveUsage: TokenUsage | null;
  liveContextUsed: number | null;
  context: LiveContextSnapshot | null;
}

const approvalLabels: Record<string, string> = {
  get ask() {
    return t("approval.policy.askTag");
  },
  get autoEdit() {
    return t("approval.policy.autoEditShort");
  },
  get fullAuto() {
    return t("approval.policy.fullAuto");
  },
};

const EVENT_PAGE_SIZE = 1000;

function emptyInfo(): InfoState {
  return {
    session: null,
    completedInput: 0,
    completedOutput: 0,
    completedCached: 0,
    completedReasoning: 0,
    completedTurns: 0,
    turnActive: false,
    completedTurnIds: new Set<string>(),
    liveUsage: null,
    liveContextUsed: null,
    context: null,
  };
}

function formatPercentInteger(percent: number): string {
  if (percent > 0 && percent < 1) return "<1";
  return String(Math.round(percent));
}

function applyInfoEvent(
  acc: InfoState,
  envelope: TaskEventEnvelope,
): InfoState {
  const { event } = envelope;
  if (event.type === "sessionStarted") {
    return {
      ...acc,
      session: {
        id: event.providerSessionId,
        model: event.currentModel,
        mode: event.currentMode,
        effortMapping: null,
        warnings: emptyWarnings(),
      },
    };
  }

  const session = acc.session;
  if (session && event.type === "modelChanged") {
    return {
      ...acc,
      session: {
        ...session,
        model: event.model,
        effortMapping: null,
        warnings: { ...session.warnings, model: null, effort: null },
      },
    };
  }
  if (session && event.type === "modeChanged") {
    return {
      ...acc,
      session: {
        ...session,
        mode: event.mode,
        warnings: { ...session.warnings, mode: null },
      },
    };
  }
  if (session && event.type === "notice") {
    if (event.level === "warning") {
      const warning = parseConfigWarning(event.message);
      if (warning) {
        if (warning.kind === "fieldFailure") {
          return {
            ...acc,
            session: {
              ...session,
              warnings: { ...session.warnings, [warning.field]: warning },
            },
          };
        }
        if (warning.kind === "effortResetDeferred") {
          return {
            ...acc,
            session: {
              ...session,
              effortMapping: null,
              warnings: { ...session.warnings, effort: warning },
            },
          };
        }
        return {
          ...acc,
          session: {
            ...session,
            warnings: { ...session.warnings, general: warning },
          },
        };
      }
    }
    const mapping = parseEffortMapping(event.message);
    if (mapping) {
      return {
        ...acc,
        session: {
          ...session,
          effortMapping: mapping,
          warnings: { ...session.warnings, effort: null },
        },
      };
    }
  }

  if (event.type === "turnStarted") {
    return {
      ...acc,
      turnActive: true,
      liveUsage: null,
      liveContextUsed: null,
    };
  }

  if (event.type === "contextUpdated") {
    const context: LiveContextSnapshot = {
      usedTokens: Math.max(0, event.usedTokens),
      contextWindow: Math.max(0, event.contextWindow),
      instructionsTokens: event.instructionsTokens ?? null,
    };
    const isCompletedTurn =
      envelope.turnId !== null && acc.completedTurnIds.has(envelope.turnId);
    const isLiveTurn =
      acc.turnActive ||
      (!isCompletedTurn &&
        (envelope.turnId !== null || acc.completedTurns === 0));

    if (!isLiveTurn) {
      return { ...acc, context };
    }
    if (event.lastUsage) {
      return {
        ...acc,
        context,
        liveUsage: event.lastUsage,
        liveContextUsed: null,
      };
    }
    if (event.usedTokens > 0 && acc.liveUsage === null) {
      return {
        ...acc,
        context,
        liveContextUsed: Math.max(0, event.usedTokens),
      };
    }
    return { ...acc, context };
  }

  if (event.type === "turnCompleted") {
    const nextCompletedTurnIds = new Set(acc.completedTurnIds);
    nextCompletedTurnIds.add(event.turnId);
    const usage = event.usage;
    return {
      ...acc,
      completedInput: acc.completedInput + (usage?.input ?? 0),
      completedOutput: acc.completedOutput + (usage?.output ?? 0),
      completedCached: acc.completedCached + (usage?.cached ?? 0),
      completedReasoning: acc.completedReasoning + (usage?.reasoning ?? 0),
      completedTurns: acc.completedTurns + 1,
      turnActive: false,
      completedTurnIds: nextCompletedTurnIds,
      liveUsage: null,
      liveContextUsed: null,
    };
  }

  return acc;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

async function copyToClipboard(text: string, label: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error(t("info.clipboardUnsupported"));
    }
    toast(t("info.copiedItem", { label }));
  } catch (err) {
    toast(t("info.copyFailedDetail", { error: errorMessage(err) }), "error");
  }
}

/** Right-panel Info tab: task metadata, live context & token totals, and raw log access. */
export function InfoPanel() {
  const { locale, t: tr } = useI18n();
  const task = useSelectedTask();
  const providers = useProvidersStore((s) => s.providers);
  const [rawLogPath, setRawLogPath] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<InfoState>(emptyInfo);

  const taskId = task?.id ?? null;

  useEffect(() => {
    if (!taskId) {
      setRawLogPath(null);
      return;
    }
    let cancelled = false;
    void api
      .diagnosticsRawLog(taskId)
      .then((path) => {
        if (!cancelled) setRawLogPath(path);
      })
      .catch(() => {
        if (!cancelled) setRawLogPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  useEffect(() => {
    setMetrics(emptyInfo());
    if (!taskId) return;

    let cancelled = false;
    let maxSeq = 0;
    let hydrated = false;
    const buffered: TaskEventEnvelope[] = [];

    const unsubscribe = api.onTaskEvent((env) => {
      if (cancelled || env.taskId !== taskId) return;
      if (!hydrated) {
        buffered.push(env);
        return;
      }
      if (env.seq <= maxSeq) return;
      maxSeq = env.seq;
      if (
        env.event.type === "sessionStarted" ||
        env.event.type === "modelChanged" ||
        env.event.type === "modeChanged" ||
        env.event.type === "notice" ||
        env.event.type === "turnStarted" ||
        env.event.type === "contextUpdated" ||
        env.event.type === "turnCompleted"
      ) {
        setMetrics((prev) => applyInfoEvent(prev, env));
      }
    });

    void (async () => {
      let acc = emptyInfo();
      let afterSeq = 0;
      while (!cancelled) {
        const page = await api.taskEvents(taskId, afterSeq, EVENT_PAGE_SIZE);
        if (cancelled || page.length === 0) break;
        for (const env of page) {
          if (env.seq > maxSeq) maxSeq = env.seq;
          acc = applyInfoEvent(acc, env);
        }
        afterSeq = page[page.length - 1].seq;
        if (page.length < EVENT_PAGE_SIZE) break;
      }
      if (cancelled) return;
      for (const env of buffered) {
        if (env.seq > maxSeq) {
          maxSeq = env.seq;
          acc = applyInfoEvent(acc, env);
        }
      }
      hydrated = true;
      setMetrics(acc);
    })().catch(() => {
      hydrated = true;
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [taskId]);

  const providerInfo = useMemo(
    () => providers.find((item) => item.id === task?.provider),
    [providers, task?.provider],
  );

  if (!task) {
    return (
      <div className="info-panel">
        <EmptyState title={tr("common.noTaskSelected")} />
      </div>
    );
  }

  const session =
    metrics.session?.id === task.providerSessionId ? metrics.session : null;
  const isLiveSession =
    session !== null &&
    task.status !== "disconnected" &&
    task.status !== "failed";
  const confirmedModel = isLiveSession ? session.model : null;
  const confirmedMode = isLiveSession ? session.mode : null;
  const displayModel = confirmedModel ?? task.model ?? tr("common.default");
  const displayMode = confirmedMode ?? task.mode ?? tr("common.default");
  const modelPreferenceDiffers =
    confirmedModel !== null &&
    task.model !== null &&
    confirmedModel !== task.model;
  const modePreferenceDiffers =
    confirmedMode !== null && task.mode !== null && confirmedMode !== task.mode;
  const historicalModelReport =
    !isLiveSession && session?.model && session.model !== task.model
      ? session.model
      : null;
  const historicalModeReport =
    !isLiveSession && session?.mode && session.mode !== task.mode
      ? session.mode
      : null;

  const capabilities =
    providerInfo?.status === "ready"
      ? capabilityKeys.filter((key) => providerInfo.capabilities[key])
      : [];
  const effortKey = task.effort?.toLowerCase() ?? "default";
  const activeEffortMapping =
    isLiveSession && session?.effortMapping?.requested === effortKey
      ? session.effortMapping
      : null;
  const rawEffortWarning = session?.warnings.effort ?? null;
  const activeEffortWarning =
    rawEffortWarning?.kind === "effortResetDeferred"
      ? effortKey === "default"
        ? rawEffortWarning
        : null
      : rawEffortWarning;
  const effortStatusState = activeEffortWarning
    ? "warning"
    : activeEffortMapping
      ? "mapped"
      : "unverified";
  const effortStatusLabel = activeEffortWarning
    ? tr("info.status.degraded")
    : activeEffortMapping
      ? tr("info.status.mapped")
      : tr("info.status.unverified");
  const modelWarning = session?.warnings.model ?? null;
  const modeWarning = session?.warnings.mode ?? null;
  const generalWarning = session?.warnings.general ?? null;
  const modelStatusState = modelWarning
    ? "warning"
    : confirmedModel !== null
      ? "confirmed"
      : "unverified";
  const modelStatusLabel = modelWarning
    ? tr("info.status.degraded")
    : confirmedModel !== null
      ? tr("info.status.confirmed")
      : tr("info.status.unverified");
  const modeStatusState = modeWarning
    ? "warning"
    : confirmedMode !== null
      ? "confirmed"
      : "unverified";
  const modeStatusLabel = modeWarning
    ? tr("info.status.degraded")
    : confirmedMode !== null
      ? tr("info.status.confirmed")
      : tr("info.status.unverified");

  const contextSnapshot =
    metrics.context !== null && metrics.context.contextWindow > 0
      ? metrics.context
      : null;
  const hasContext = contextSnapshot !== null;
  const effectiveContextWindow = contextSnapshot
    ? normalizeContextWindow(contextSnapshot.contextWindow, task.provider)
    : 0;
  const contextUsed = contextSnapshot ? contextSnapshot.usedTokens : 0;
  const contextPct = hasContext
    ? Math.min(100, (contextUsed / effectiveContextWindow) * 100)
    : null;
  const contextLevel = contextOccupancyLevel(contextPct);

  const liveOnlyContext =
    metrics.liveUsage === null &&
    metrics.liveContextUsed !== null &&
    metrics.liveContextUsed > 0;
  const hasLiveTokens = metrics.liveUsage !== null || liveOnlyContext;
  const displayInput = metrics.liveUsage
    ? metrics.completedInput + metrics.liveUsage.input
    : liveOnlyContext
      ? Math.max(metrics.completedInput, metrics.liveContextUsed ?? 0)
      : metrics.completedInput;
  const displayOutput =
    metrics.completedOutput + (metrics.liveUsage?.output ?? 0);
  const displayCached =
    metrics.completedCached + (metrics.liveUsage?.cached ?? 0);
  const displayReasoning =
    metrics.completedReasoning + (metrics.liveUsage?.reasoning ?? 0);
  const totalTokens = displayInput + displayOutput;
  const createdText = new Date(task.createdAt).toLocaleString(locale);

  const revealLogInExplorer = async () => {
    if (!rawLogPath) return;
    try {
      await api.diagnosticsOpenDir("logs");
      if (isMockApi) {
        toast(tr("info.mockOpenLog", { path: rawLogPath }));
      }
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  return (
    <section className="info-panel" aria-label={tr("info.panelAria")}>
      <ScrollArea className="info-panel-scroll">
        <dl className="info-list">
          <TaskLineage task={task} inInfo />
          <div className="info-row">
            <dt className="info-label">Provider</dt>
            <dd className="info-value info-wrap">
              <ProviderDot provider={task.provider} />
              <span>{providerInfo?.displayName ?? task.provider}</span>
              {providerInfo?.version && <code>{providerInfo.version}</code>}
              <Chip
                className={
                  task.approvalPolicy === "fullAuto"
                    ? "info-badge-danger"
                    : undefined
                }
              >
                {approvalLabels[task.approvalPolicy] ?? task.approvalPolicy}
              </Chip>
            </dd>
            {capabilities.length > 0 && (
              <dd className="info-secondary">
                {tr("info.capabilities")} ·{" "}
                {capabilities
                  .map((key) => tr(`info.capability.${key}`))
                  .join(" / ")}
              </dd>
            )}
          </div>

          <div className="info-row">
            <dt className="info-label">{tr("info.runtimeConfig")}</dt>
            <dd className="info-config-list">
              <div className="info-config-item">
                <div className="info-config-header">
                  <span className="info-config-name">{tr("info.model")}</span>
                  <code>{displayModel}</code>
                  <span
                    className="info-status-badge"
                    data-state={modelStatusState}
                  >
                    {modelStatusLabel}
                  </span>
                </div>
                {modelPreferenceDiffers && (
                  <div className="info-secondary">
                    {tr("info.taskPreference")} · {task.model}
                  </div>
                )}
                {historicalModelReport && (
                  <div className="info-secondary">
                    {tr("info.lastSessionReport")} · {historicalModelReport}
                  </div>
                )}
                {modelWarning && (
                  <div className="info-config-warning" role="status">
                    <strong>{tr("info.configWarning")}</strong>
                    <span>{formatConfigWarning(modelWarning, tr)}</span>
                  </div>
                )}
              </div>

              <div className="info-config-item">
                <div className="info-config-header">
                  <span className="info-config-name">{tr("info.mode")}</span>
                  <Chip>{displayMode}</Chip>
                  <span
                    className="info-status-badge"
                    data-state={modeStatusState}
                  >
                    {modeStatusLabel}
                  </span>
                </div>
                {modePreferenceDiffers && (
                  <div className="info-secondary">
                    {tr("info.taskPreference")} · {task.mode}
                  </div>
                )}
                {historicalModeReport && (
                  <div className="info-secondary">
                    {tr("info.lastSessionReport")} · {historicalModeReport}
                  </div>
                )}
                {modeWarning && (
                  <div className="info-config-warning" role="status">
                    <strong>{tr("info.configWarning")}</strong>
                    <span>{formatConfigWarning(modeWarning, tr)}</span>
                  </div>
                )}
              </div>

              <div className="info-config-item">
                <div className="info-config-header">
                  <span className="info-config-name">{tr("info.effort")}</span>
                  <strong>
                    {task.effort
                      ? tr(`effort.${task.effort}`)
                      : tr("common.default")}
                  </strong>
                  <span
                    className="info-status-badge"
                    data-state={effortStatusState}
                  >
                    {effortStatusLabel}
                  </span>
                </div>
                {activeEffortMapping && (
                  <div className="info-secondary">
                    {formatEffortMapping(activeEffortMapping, tr)}
                  </div>
                )}
                {activeEffortWarning && (
                  <div className="info-config-warning" role="status">
                    <strong>{tr("info.configWarning")}</strong>
                    <span>{formatConfigWarning(activeEffortWarning, tr)}</span>
                  </div>
                )}
              </div>

              {generalWarning && (
                <div className="info-config-warning" role="status">
                  <strong>{tr("info.configWarning")}</strong>
                  <span>{formatConfigWarning(generalWarning, tr)}</span>
                </div>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">{tr("info.sessionId")}</dt>
            <dd className="info-value">
              <code>{task.providerSessionId ?? tr("info.notEstablished")}</code>
              {task.providerSessionId && (
                <IconButton
                  label={tr("info.copySessionId")}
                  onClick={() =>
                    void copyToClipboard(
                      task.providerSessionId ?? "",
                      tr("info.sessionId"),
                    )
                  }
                >
                  <Copy size={12} aria-hidden="true" />
                </IconButton>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">{tr("info.cwd")}</dt>
            <dd className="info-value">
              <code>{task.cwd}</code>
              <IconButton
                label={tr("info.copyCwd")}
                onClick={() =>
                  void copyToClipboard(task.cwd, tr("info.cwdShort"))
                }
              >
                <Copy size={12} aria-hidden="true" />
              </IconButton>
            </dd>
          </div>

          {task.worktree && (
            <div className="info-row">
              <dt className="info-label">{tr("info.worktreeBranch")}</dt>
              <dd className="info-value">
                <code>{task.worktree.branch}</code>
                <span>← {task.worktree.baseBranch}</span>
              </dd>
            </div>
          )}

          <div className="info-row">
            <dt className="info-label">{tr("info.createdAt")}</dt>
            <dd className="info-value">{createdText}</dd>
          </div>

          {hasContext && (
            <div className="info-row">
              <dt className="info-label">{tr("info.currentContext")}</dt>
              <dd className="info-context-box">
                <div className="info-context-summary">
                  <span className="info-context-tokens">
                    {formatTokens(contextUsed)} /{" "}
                    {formatTokens(effectiveContextWindow)}
                  </span>
                  <strong
                    className="info-context-pct"
                    data-context-level={contextLevel}
                  >
                    {formatPercentInteger(contextPct ?? 0)}%
                  </strong>
                </div>
                <div
                  className="info-context-bar"
                  role="progressbar"
                  aria-label={tr("info.contextProgressAria")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(contextPct ?? 0)}
                  data-context-level={contextLevel}
                >
                  <span
                    className="info-context-bar-fill"
                    style={{ width: `${contextPct ?? 0}%` }}
                  />
                </div>
              </dd>
            </div>
          )}

          <div className="info-row">
            <dt className="info-label info-label-row">
              <span>{tr("info.totalTokens")}</span>
              {hasLiveTokens && (
                <span className="info-live-badge">{tr("info.liveBadge")}</span>
              )}
            </dt>
            <dd className="info-token-grid">
              <div>
                <span>
                  {liveOnlyContext ? tr("info.inputContext") : tr("info.input")}
                </span>
                <strong>{displayInput.toLocaleString()}</strong>
              </div>
              <div>
                <span>{tr("info.output")}</span>
                <strong>{displayOutput.toLocaleString()}</strong>
              </div>
              <div>
                <span>{tr("info.cached")}</span>
                <strong>{displayCached.toLocaleString()}</strong>
              </div>
              <div>
                <span>{tr("info.reasoning")}</span>
                <strong>{displayReasoning.toLocaleString()}</strong>
              </div>
              <div>
                <span>{tr("info.total")}</span>
                <strong>{totalTokens.toLocaleString()}</strong>
              </div>
              <div>
                <span>{tr("info.completedTurns")}</span>
                <strong>{metrics.completedTurns}</strong>
              </div>
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">{tr("info.rawLogPath")}</dt>
            <dd className="info-value">
              <code>{rawLogPath ?? tr("common.loadingEllipsis")}</code>
            </dd>
            {rawLogPath && (
              <div className="info-actions">
                <Button
                  onClick={() =>
                    void copyToClipboard(rawLogPath, tr("info.rawLogPath"))
                  }
                >
                  <Copy size={12} aria-hidden="true" />
                  {tr("common.copyPath")}
                </Button>
                <Button onClick={() => void revealLogInExplorer()}>
                  <FolderSearch size={12} aria-hidden="true" />
                  {tr("info.locateInExplorer")}
                </Button>
              </div>
            )}
          </div>
        </dl>
        <AgentInventorySection task={task} />
      </ScrollArea>
    </section>
  );
}
