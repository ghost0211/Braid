import { Popover, Tooltip } from "../../components/ui";
import { useT } from "../../i18n";
import { useTasksStore } from "../../stores/tasks";
import { useTaskContext } from "../../stores/transcript";
import "./usage.css";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Effective context window ceiling for Antigravity (`agy` and `ssh:*:agy`) sessions. */
export const AGY_EFFECTIVE_CONTEXT_WINDOW = 512_000;

/** Returns true for local `agy` and SSH remote `ssh:<host>:agy` providers. */
export function isAgyProvider(provider: string | null | undefined): boolean {
  return (
    typeof provider === "string" &&
    (provider === "agy" || provider.endsWith(":agy"))
  );
}

/** Caps historical `agy` context window sizes above 512K to match effective capacity. */
export function normalizeContextWindow(
  contextWindow: number,
  provider: string | null | undefined,
): number {
  if (isAgyProvider(provider) && contextWindow > AGY_EFFECTIVE_CONTEXT_WINDOW) {
    return AGY_EFFECTIVE_CONTEXT_WINDOW;
  }
  return contextWindow;
}

export type ContextOccupancyLevel = "empty" | "normal" | "warning" | "danger";

/** Maps context window occupancy percentage into normal / warning (60-80%) / danger (>=80%). */
export function contextOccupancyLevel(
  percent: number | null,
): ContextOccupancyLevel {
  if (percent === null) return "empty";
  if (percent >= 80) return "danger";
  if (percent >= 60) return "warning";
  return "normal";
}

/** Formats token counts cleanly (e.g. `417.7K`, `512K`, `1M`, `842`). */
export function formatTokens(count: number): string {
  const safe = Math.max(0, Math.round(count));
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    const text = m >= 100 ? Math.round(m).toString() : m.toFixed(1);
    return `${text.replace(/\.0$/, "")}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    return `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(safe);
}

/** Computes clamped cache hit rate percentage in `[0, 100]`, or `null` when input is 0. */
export function computeCacheHitRate(
  input: number,
  cached: number | null | undefined,
): number | null {
  if (!Number.isFinite(input) || input <= 0) return null;
  const hit = Math.max(0, cached ?? 0);
  return Math.min(100, Math.max(0, (hit / input) * 100));
}

function formatPercentInteger(percent: number): string {
  if (percent > 0 && percent < 1) return "<1";
  return String(Math.round(percent));
}

/** Click-to-open context window occupancy ring shown inside the composer toolbar. */
export function ContextWindowRing({ taskId }: { taskId?: string | null }) {
  const t = useT();
  const {
    contextWindow,
    totalInput,
    totalCached,
    totalOutput,
    totalReasoning,
  } = useTaskContext(taskId);
  const taskProvider = useTasksStore((state) =>
    taskId ? state.tasks.find((item) => item.id === taskId)?.provider : null,
  );

  const hasWindow = contextWindow !== null && contextWindow.contextWindow > 0;
  const used = Math.max(0, contextWindow?.usedTokens ?? 0);
  const windowSize = hasWindow
    ? normalizeContextWindow(contextWindow.contextWindow, taskProvider)
    : 0;
  const rawPct = hasWindow ? Math.min(100, (used / windowSize) * 100) : null;
  const level = contextOccupancyLevel(rawPct);

  const progressArc =
    rawPct === null ? 0 : rawPct > 0 ? Math.max(rawPct, 4) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - progressArc / 100);

  const instructions =
    hasWindow &&
    contextWindow.instructionsTokens !== null &&
    contextWindow.instructionsTokens > 0
      ? Math.min(contextWindow.instructionsTokens, used)
      : null;
  const conversationTokens =
    instructions !== null ? Math.max(0, used - instructions) : used;
  const freeTokens = hasWindow ? Math.max(0, windowSize - used) : 0;
  const instructionsPct =
    hasWindow && instructions !== null
      ? Math.min(100, (instructions / windowSize) * 100)
      : 0;
  const conversationPct =
    hasWindow && rawPct !== null ? Math.max(0, rawPct - instructionsPct) : 0;

  const lastUsage = contextWindow?.lastUsage ?? null;
  const primaryInput =
    lastUsage && lastUsage.input > 0 ? lastUsage.input : totalInput;
  const primaryCached =
    lastUsage && lastUsage.input > 0 ? (lastUsage.cached ?? 0) : totalCached;
  const primaryHitRate = computeCacheHitRate(primaryInput, primaryCached);

  const showCumulativeHitRate =
    totalInput > 0 &&
    lastUsage !== null &&
    lastUsage.input > 0 &&
    totalInput > lastUsage.input;
  const cumulativeHitRate = showCumulativeHitRate
    ? computeCacheHitRate(totalInput, totalCached)
    : null;

  const displayInput = totalInput > 0 ? totalInput : (lastUsage?.input ?? 0);
  const displayOutput =
    totalOutput > 0 ? totalOutput : (lastUsage?.output ?? 0);
  const displayReasoning =
    totalReasoning > 0 ? totalReasoning : (lastUsage?.reasoning ?? 0);
  const hasSessionTotals =
    displayInput > 0 || displayOutput > 0 || displayReasoning > 0;
  const hasUsage = used > 0 || hasSessionTotals;

  const ariaLabel =
    rawPct === null
      ? hasUsage
        ? t("usage.context.ariaStats")
        : t("usage.context.ariaEmpty")
      : t("usage.context.ariaUsed", { percent: formatPercentInteger(rawPct) });

  const high = rawPct !== null && rawPct >= 75;
  const precise = rawPct?.toFixed(2);
  const tooltip =
    rawPct === null
      ? ariaLabel
      : [
          t("usage.context.ariaUsed", { percent: precise ?? "" }),
          `${used} / ${windowSize} tokens`,
          t("usage.context.compact"),
        ].join(" · ");
  return (
    <Popover.Root>
      <Tooltip content={tooltip} side="top">
        <Popover.Trigger asChild>
          <button
            type="button"
            className="composer-context-ring"
            aria-label={ariaLabel}
            data-context-level={level}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <circle
                className="composer-context-track"
                cx="8"
                cy="8"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="1.7"
              />
              <circle
                className="composer-context-fill"
                cx="8"
                cy="8"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 8 8)"
              />
            </svg>
            {high && <span aria-hidden="true">{Math.round(rawPct)}%</span>}
          </button>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Content
        side="top"
        align="end"
        sideOffset={8}
        className="context-window-popover"
      >
        <div className="context-window-title">{t("usage.context.title")}</div>
        {high && <p>{t("usage.context.compact")}</p>}
        {!hasWindow && !hasUsage ? (
          <p className="context-window-empty">{t("usage.context.empty")}</p>
        ) : hasWindow ? (
          <>
            <div className="context-window-summary">
              <strong className="context-window-pct" data-context-level={level}>
                {t("usage.context.percentUsed", {
                  percent: formatPercentInteger(rawPct ?? 0),
                })}
              </strong>
              <span className="context-window-tokens">
                {formatTokens(used)} / {formatTokens(windowSize)} tokens
              </span>
            </div>

            <div
              className="context-window-bar"
              role="progressbar"
              aria-label={t("usage.context.barAria")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(rawPct ?? 0)}
              data-context-level={level}
            >
              {instructions !== null && instructionsPct > 0 && (
                <span
                  className="context-window-bar-seg context-window-bar-seg--instructions"
                  style={{ width: `${instructionsPct}%` }}
                />
              )}
              <span
                className="context-window-bar-seg context-window-bar-seg--conversation"
                style={{ width: `${conversationPct}%` }}
              />
            </div>

            <div className="context-window-rows">
              {instructions !== null ? (
                <>
                  <div className="context-window-row">
                    <span className="context-window-row-label">
                      <span
                        className="context-window-dot context-window-dot--instructions"
                        aria-hidden="true"
                      />
                      {t("usage.context.instructionsTools")}
                    </span>
                    <span className="context-window-row-value">
                      {formatTokens(instructions)}
                    </span>
                  </div>
                  <div className="context-window-row">
                    <span className="context-window-row-label">
                      <span
                        className="context-window-dot context-window-dot--used"
                        data-context-level={level}
                        aria-hidden="true"
                      />
                      {t("usage.context.conversation")}
                    </span>
                    <span className="context-window-row-value">
                      {formatTokens(conversationTokens)}
                    </span>
                  </div>
                </>
              ) : (
                <div className="context-window-row">
                  <span className="context-window-row-label">
                    <span
                      className="context-window-dot context-window-dot--used"
                      data-context-level={level}
                      aria-hidden="true"
                    />
                    {t("usage.context.currentUsage")}
                  </span>
                  <span className="context-window-row-value">
                    {formatTokens(used)}
                  </span>
                </div>
              )}

              <div className="context-window-row">
                <span className="context-window-row-label">
                  <span
                    className="context-window-dot context-window-dot--free"
                    aria-hidden="true"
                  />
                  {t("usage.context.remaining")}
                </span>
                <span className="context-window-row-value">
                  {formatTokens(freeTokens)}
                </span>
              </div>
            </div>
          </>
        ) : (
          <div className="context-window-summary">
            {used > 0 && (
              <strong>
                {t("usage.context.usedTokens", { tokens: formatTokens(used) })}
              </strong>
            )}
            <span className="context-window-tokens">
              {t("usage.context.unknownLimit")}
            </span>
          </div>
        )}
        {(hasWindow || hasUsage) && (
          <>
            <div className="context-window-divider" />
            <div className="context-window-meta">
              <div className="context-window-row">
                <span className="context-window-meta-label">
                  {t("usage.context.cacheHitRate")}
                </span>
                <span className="context-window-row-value">
                  {primaryHitRate === null
                    ? "—"
                    : `${primaryHitRate.toFixed(1)}% · ${formatTokens(primaryCached)} / ${formatTokens(primaryInput)}`}
                </span>
              </div>
              {cumulativeHitRate !== null && (
                <div className="context-window-row">
                  <span className="context-window-meta-label">
                    {t("usage.context.sessionHitRate")}
                  </span>
                  <span className="context-window-row-value">
                    {cumulativeHitRate.toFixed(1)}% ·{" "}
                    {formatTokens(totalCached)} / {formatTokens(totalInput)}
                  </span>
                </div>
              )}
              {hasSessionTotals && (
                <div className="context-window-row">
                  <span className="context-window-meta-label">
                    {t("usage.context.sessionTotals")}
                  </span>
                  <span className="context-window-row-value">
                    {t("usage.context.totalsSummary", {
                      input: formatTokens(displayInput),
                      output: formatTokens(displayOutput),
                    })}
                    {displayReasoning > 0 &&
                      t("usage.context.totalsReasoning", {
                        reasoning: formatTokens(displayReasoning),
                      })}
                  </span>
                </div>
              )}
            </div>
          </>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
