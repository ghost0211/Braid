import type { TaskEventEnvelope, TokenUsage } from "@braid/protocol-ts";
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
import { api, isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSelectedTask } from "../../stores/ui";
import { TaskLineage } from "../handoff";
import {
  contextOccupancyLevel,
  formatTokens,
  normalizeContextWindow,
} from "../usage/ContextWindowRing";
import "./changes.css";

interface LiveContextSnapshot {
  usedTokens: number;
  contextWindow: number;
  instructionsTokens: number | null;
}

interface TokenMetricsState {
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

function createEmptyMetrics(): TokenMetricsState {
  return {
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
  acc: TokenMetricsState,
  envelope: TaskEventEnvelope,
): TokenMetricsState {
  const { event } = envelope;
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
  const [metrics, setMetrics] = useState<TokenMetricsState>(createEmptyMetrics);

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
    setMetrics(createEmptyMetrics());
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
        env.event.type === "turnStarted" ||
        env.event.type === "contextUpdated" ||
        env.event.type === "turnCompleted"
      ) {
        setMetrics((prev) => applyInfoEvent(prev, env));
      }
    });

    void (async () => {
      let acc = createEmptyMetrics();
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
            <dd className="info-value">
              <ProviderDot provider={task.provider} />
              <span>{providerInfo?.displayName ?? task.provider}</span>
              <Chip>
                {task.mode ?? tr("common.default")} ·{" "}
                {approvalLabels[task.approvalPolicy] ?? task.approvalPolicy}
              </Chip>
              {task.approvalPolicy === "fullAuto" && (
                <Chip className="info-badge-danger">
                  {tr("approval.policy.fullAuto")}
                </Chip>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">{tr("info.model")}</dt>
            <dd className="info-value">
              <code>{task.model ?? tr("common.default")}</code>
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
      </ScrollArea>
    </section>
  );
}
