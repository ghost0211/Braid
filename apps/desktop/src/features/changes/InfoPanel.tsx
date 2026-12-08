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
  ask: "询问",
  autoEdit: "自动编辑",
  fullAuto: "全自动",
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
      throw new Error("当前环境不支持剪贴板写入");
    }
    toast(`已复制${label}`);
  } catch (err) {
    toast(`复制失败：${errorMessage(err)}`, "error");
  }
}

/** Right-panel Info tab: task metadata, live context & token totals, and raw log access. */
export function InfoPanel() {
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
        <EmptyState title="未选择任务" />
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
  const createdText = new Date(task.createdAt).toLocaleString("zh-CN");

  const revealLogInExplorer = async () => {
    if (!rawLogPath) return;
    try {
      await api.diagnosticsOpenDir("logs");
      if (isMockApi) {
        toast(`模拟环境已定位到日志目录：${rawLogPath}`);
      }
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  return (
    <section className="info-panel" aria-label="任务信息">
      <ScrollArea className="info-panel-scroll">
        <dl className="info-list">
          <TaskLineage task={task} inInfo />
          <div className="info-row">
            <dt className="info-label">Provider</dt>
            <dd className="info-value">
              <ProviderDot provider={task.provider} />
              <span>{providerInfo?.displayName ?? task.provider}</span>
              <Chip>
                {task.mode ?? "默认"} ·{" "}
                {approvalLabels[task.approvalPolicy] ?? task.approvalPolicy}
              </Chip>
              {task.approvalPolicy === "fullAuto" && (
                <Chip className="info-badge-danger">全自动</Chip>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">模型</dt>
            <dd className="info-value">
              <code>{task.model ?? "默认"}</code>
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">会话 ID</dt>
            <dd className="info-value">
              <code>{task.providerSessionId ?? "尚未建立"}</code>
              {task.providerSessionId && (
                <IconButton
                  label="复制会话 ID"
                  onClick={() =>
                    void copyToClipboard(
                      task.providerSessionId ?? "",
                      "会话 ID",
                    )
                  }
                >
                  <Copy size={12} />
                </IconButton>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">工作目录 (cwd)</dt>
            <dd className="info-value">
              <code>{task.cwd}</code>
              <IconButton
                label="复制工作目录"
                onClick={() => void copyToClipboard(task.cwd, "工作目录")}
              >
                <Copy size={12} />
              </IconButton>
            </dd>
          </div>

          {task.worktree && (
            <div className="info-row">
              <dt className="info-label">Worktree 分支</dt>
              <dd className="info-value">
                <code>{task.worktree.branch}</code>
                <span>← {task.worktree.baseBranch}</span>
              </dd>
            </div>
          )}

          <div className="info-row">
            <dt className="info-label">创建时间</dt>
            <dd className="info-value">{createdText}</dd>
          </div>

          {hasContext && (
            <div className="info-row">
              <dt className="info-label">当前上下文</dt>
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
                  aria-label="当前上下文占用"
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
              <span>累计 Token</span>
              {hasLiveTokens && <span className="info-live-badge">实时</span>}
            </dt>
            <dd className="info-token-grid">
              <div>
                <span>{liveOnlyContext ? "输入 (上下文)" : "输入"}</span>
                <strong>{displayInput.toLocaleString()}</strong>
              </div>
              <div>
                <span>输出</span>
                <strong>{displayOutput.toLocaleString()}</strong>
              </div>
              <div>
                <span>缓存</span>
                <strong>{displayCached.toLocaleString()}</strong>
              </div>
              <div>
                <span>推理</span>
                <strong>{displayReasoning.toLocaleString()}</strong>
              </div>
              <div>
                <span>合计</span>
                <strong>{totalTokens.toLocaleString()}</strong>
              </div>
              <div>
                <span>完成轮次</span>
                <strong>{metrics.completedTurns}</strong>
              </div>
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">原始日志路径</dt>
            <dd className="info-value">
              <code>{rawLogPath ?? "加载中…"}</code>
            </dd>
            {rawLogPath && (
              <div className="info-actions">
                <Button
                  onClick={() =>
                    void copyToClipboard(rawLogPath, "原始日志路径")
                  }
                >
                  <Copy size={12} aria-hidden="true" />
                  复制路径
                </Button>
                <Button onClick={() => void revealLogInExplorer()}>
                  <FolderSearch size={12} aria-hidden="true" />
                  在资源管理器中定位
                </Button>
              </div>
            )}
          </div>
        </dl>
      </ScrollArea>
    </section>
  );
}
