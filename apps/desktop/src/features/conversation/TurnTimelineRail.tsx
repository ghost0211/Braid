import { ChevronRight } from "lucide-react";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "../../i18n";
import {
  buildTurnTimelineGroups,
  flattenTurnTimeline,
  formatTurnDateTime,
  formatTurnTime,
  type TurnAnchor,
} from "./turn-timeline";

const CLOSE_DELAY_MS = 150;

/** Offers a preview or a choice of turns without moving the conversation until selected. */
export function TurnTimelineRail({
  turns,
  activeTurnNumber,
  onJump,
}: {
  turns: readonly TurnAnchor[];
  activeTurnNumber: number | undefined;
  onJump: (turn: TurnAnchor) => void;
}) {
  const { locale, t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const groups = useMemo(
    () => buildTurnTimelineGroups(turns, now, locale),
    [turns, now, locale],
  );
  const [selection, setSelection] = useState<{
    turnNumber: number;
    previousActiveTurnNumber: number | undefined;
  } | null>(null);
  // Show the destination immediately, then let the conversation drive the rail again.
  const pendingSelection =
    selection?.previousActiveTurnNumber === activeTurnNumber;
  if (selection && !pendingSelection) setSelection(null);
  const currentTurnNumber =
    (pendingSelection ? selection?.turnNumber : undefined) ?? activeTurnNumber;
  const expandedGroupKey = groups.find(({ turns }) =>
    turns.some(({ turnNumber }) => turnNumber === currentTurnNumber),
  )?.key;
  const nodes = useMemo(
    () => flattenTurnTimeline(groups, expandedGroupKey, now, locale),
    [groups, expandedGroupKey, now, locale],
  );
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [selectedClusterGroupKey, setSelectedClusterGroupKey] = useState<
    string | null
  >(null);
  const panelId = useId();
  const openNode = nodes.find(({ key }) => key === openKey);
  if (openKey && !openNode) setOpenKey(null);
  const activeClusterGroup =
    openNode?.kind === "clusterPill"
      ? (openNode.groups.find(({ key }) => key === selectedClusterGroupKey) ??
        openNode.groups[0])
      : undefined;
  const activeNode = nodes.find(
    (node) => node.kind === "dot" && node.turn.turnNumber === currentTurnNumber,
  );
  const rail = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const clusterGroupsList = useRef<HTMLElement>(null);
  const clusterTurnsList = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const closeTimer = useRef<number | undefined>(undefined);
  const focusAfterJump = useRef<string | null>(null);
  const jumpPointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, midnight.getTime() - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [now]);

  const cancelClose = useCallback(
    () => window.clearTimeout(closeTimer.current),
    [],
  );
  useEffect(() => cancelClose, [cancelClose]);

  function show(key: string) {
    cancelClose();
    if (key !== openKey) {
      setSelectedClusterGroupKey(null);
    }
    setOpenKey(key);
  }

  function hover(event: MouseEvent<HTMLButtonElement>, key: string) {
    const pointer = jumpPointer.current;
    // Replacing a pill can put a dot under an unmoved pointer.
    if (pointer?.x === event.clientX && pointer.y === event.clientY) return;
    jumpPointer.current = null;
    show(key);
  }

  function close() {
    cancelClose();
    setOpenKey(null);
    setSelectedClusterGroupKey(null);
  }

  function scheduleClose() {
    cancelClose();
    closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS);
  }

  function jump(
    turn: TurnAnchor,
    event: MouseEvent<HTMLButtonElement>,
    moveFocus = false,
  ) {
    close();
    if (event.detail > 0) {
      jumpPointer.current = { x: event.clientX, y: event.clientY };
    } else if (moveFocus) {
      focusAfterJump.current = turn.itemId;
    }
    setSelection({
      turnNumber: turn.turnNumber,
      previousActiveTurnNumber: activeTurnNumber,
    });
    onJump(turn);
  }

  const placePanel = useCallback(() => {
    const nav = rail.current;
    const view = nav?.parentElement;
    const card = panel.current;
    const anchor = openKey ? buttons.current.get(openKey) : undefined;
    if (!nav || !view || !card || !anchor) return;
    const frame = view.getBoundingClientRect();
    const railBounds = nav.getBoundingClientRect();
    const anchorBounds = anchor.getBoundingClientRect();
    const inset = 8;
    card.style.maxHeight = `${Math.max(0, frame.height - 2 * inset)}px`;
    const middle =
      (anchorBounds.top + anchorBounds.bottom - card.offsetHeight) / 2;
    const top = Math.max(
      frame.top + inset,
      Math.min(middle, frame.bottom - inset - card.offsetHeight),
    );
    card.style.top = `${top - railBounds.top}px`;
  }, [openKey]);

  useLayoutEffect(() => {
    const focusKey = focusAfterJump.current;
    if (focusKey) {
      buttons.current.get(focusKey)?.focus({ preventScroll: true });
      focusAfterJump.current = null;
    }
    const strip = track.current;
    const button = activeNode && buttons.current.get(activeNode.key);
    if (!strip || !button) return;
    if (button.offsetTop < strip.scrollTop) {
      strip.scrollTop = button.offsetTop;
    } else if (
      button.offsetTop + button.offsetHeight >
      strip.scrollTop + strip.clientHeight
    ) {
      strip.scrollTop =
        button.offsetTop + button.offsetHeight - strip.clientHeight;
    }
  }, [activeNode]);

  useLayoutEffect(() => {
    if (!openNode) return;
    placePanel();
    const view = rail.current?.parentElement;
    if (!view || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(placePanel);
    observer.observe(view);
    return () => observer.disconnect();
  }, [openNode, placePanel]);

  if (!nodes.length) return null;

  return (
    <nav
      ref={rail}
      className="turn-timeline-rail"
      aria-label={t("conversation.timeline.aria")}
      onMouseLeave={() => {
        jumpPointer.current = null;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !openKey) return;
        event.preventDefault();
        event.stopPropagation();
        buttons.current.get(openKey)?.focus({ preventScroll: true });
        close();
      }}
    >
      <div className="turn-timeline-track" ref={track} onScroll={placePanel}>
        {nodes.map((node) => {
          const isMenuNode =
            node.kind === "dayPill" || node.kind === "clusterPill";
          return (
            <button
              key={node.key}
              ref={(element) => {
                if (element) buttons.current.set(node.key, element);
                else buttons.current.delete(node.key);
              }}
              type="button"
              className="turn-timeline-node"
              data-kind={node.kind}
              aria-current={node === activeNode ? "location" : undefined}
              aria-expanded={isMenuNode ? node.key === openKey : undefined}
              aria-describedby={
                node.kind === "dot" && node.key === openKey
                  ? panelId
                  : undefined
              }
              aria-controls={
                isMenuNode && node.key === openKey ? panelId : undefined
              }
              aria-keyshortcuts={isMenuNode ? "ArrowRight" : undefined}
              aria-label={
                node.kind === "dot"
                  ? t("conversation.timeline.jumpToTurn", {
                      turn: node.turn.turnNumber,
                    })
                  : node.kind === "dayPill"
                    ? t("conversation.timeline.dayTurns", {
                        title: node.title,
                        count: node.turns.length,
                      })
                    : t("conversation.timeline.clusterTurns", {
                        title: node.title,
                        groups: node.groups.length,
                        count: node.turnCount,
                      })
              }
              onMouseEnter={(event) => hover(event, node.key)}
              onMouseLeave={scheduleClose}
              onMouseMove={(event) => {
                if (jumpPointer.current) hover(event, node.key);
              }}
              onFocus={() => {
                if (focusAfterJump.current !== node.key) show(node.key);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "ArrowRight" ||
                  !isMenuNode ||
                  openKey !== node.key
                )
                  return;
                event.preventDefault();
                panel.current?.querySelector("button")?.focus();
              }}
              onClick={(event) => {
                if (node.kind === "dot") jump(node.turn, event);
                else if (node.kind === "dayPill")
                  jump(node.turns[0], event, true);
                else if (node.groups[0]?.turns[0]) {
                  jump(node.groups[0].turns[0], event, true);
                }
              }}
            >
              <span aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {openNode && (
        <section
          ref={panel}
          id={
            openNode.kind === "dayPill" || openNode.kind === "clusterPill"
              ? panelId
              : undefined
          }
          className="turn-timeline-panel"
          aria-label={
            openNode.kind === "dayPill"
              ? t("conversation.timeline.dayRegionAria", {
                  title: openNode.title,
                })
              : openNode.kind === "clusterPill"
                ? t("conversation.timeline.clusterRegionAria", {
                    title: openNode.title,
                  })
                : t("conversation.timeline.previewAria")
          }
          data-kind={openNode.kind}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          {openNode.kind === "dot" ? (
            <div id={panelId} role="tooltip" className="turn-timeline-preview">
              <div className="turn-timeline-question">
                {openNode.turn.userText}
              </div>
              {openNode.turn.agentPreview && (
                <div className="turn-timeline-answer">
                  {openNode.turn.agentPreview}
                </div>
              )}
              <div className="turn-timeline-meta">
                <span>
                  {t("conversation.timeline.turnOf", {
                    current: openNode.turn.turnNumber,
                    total: turns.length,
                  })}
                </span>
                <span>{formatTurnDateTime(openNode.turn.ts, now, locale)}</span>
              </div>
            </div>
          ) : openNode.kind === "dayPill" ? (
            <>
              <div className="turn-timeline-day-heading">
                <strong>{openNode.title}</strong>
                <span>
                  {t("conversation.timeline.rangeTurns", {
                    range: openNode.timeRange,
                    count: openNode.turns.length,
                  })}
                </span>
              </div>
              <div className="turn-timeline-day-list">
                {openNode.turns.map((turn) => (
                  <button
                    key={turn.itemId}
                    type="button"
                    aria-label={`${formatTurnTime(turn.ts, locale)} ${turn.userText}`}
                    onClick={(event) => jump(turn, event, true)}
                  >
                    <span>{formatTurnTime(turn.ts, locale)}</span>
                    <span title={turn.userText}>{turn.userText}</span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="turn-timeline-day-heading">
                <strong>{openNode.title}</strong>
                <span>
                  {t("conversation.timeline.clusterSummary", {
                    groups: openNode.groups.length,
                    count: openNode.turnCount,
                  })}
                </span>
              </div>
              <div className="turn-timeline-cluster-body">
                <section
                  ref={clusterGroupsList}
                  className="turn-timeline-cluster-groups"
                  aria-label={t("conversation.timeline.clusterGroupsAria")}
                >
                  {openNode.groups.map((group) => {
                    const isSelected = activeClusterGroup?.key === group.key;
                    return (
                      <button
                        key={group.key}
                        type="button"
                        data-active={isSelected ? "true" : undefined}
                        aria-pressed={isSelected}
                        aria-label={t("conversation.timeline.dayTurns", {
                          title: group.title,
                          count: group.turns.length,
                        })}
                        onMouseEnter={() =>
                          setSelectedClusterGroupKey(group.key)
                        }
                        onFocus={() => setSelectedClusterGroupKey(group.key)}
                        onKeyDown={(event) => {
                          if (event.key !== "ArrowRight") return;
                          event.preventDefault();
                          setSelectedClusterGroupKey(group.key);
                          clusterTurnsList.current
                            ?.querySelector("button")
                            ?.focus();
                        }}
                        onClick={(event) => {
                          if (group.turns[0]) {
                            jump(group.turns[0], event, true);
                          }
                        }}
                      >
                        <span
                          className="turn-timeline-cluster-group-title"
                          title={group.title}
                        >
                          {group.title}
                        </span>
                        <span className="turn-timeline-cluster-group-meta">
                          <span>
                            {t("conversation.timeline.groupCountBadge", {
                              count: group.turns.length,
                            })}
                          </span>
                          <ChevronRight size={11} aria-hidden="true" />
                        </span>
                      </button>
                    );
                  })}
                </section>
                {activeClusterGroup && (
                  <div className="turn-timeline-cluster-turns">
                    <div className="turn-timeline-cluster-subhead">
                      <strong>{activeClusterGroup.title}</strong>
                      <span>
                        {t("conversation.timeline.rangeTurns", {
                          range: activeClusterGroup.timeRange,
                          count: activeClusterGroup.turns.length,
                        })}
                      </span>
                    </div>
                    <div
                      ref={clusterTurnsList}
                      className="turn-timeline-day-list"
                    >
                      {activeClusterGroup.turns.map((turn) => (
                        <button
                          key={turn.itemId}
                          type="button"
                          aria-label={`${formatTurnTime(turn.ts, locale)} ${turn.userText}`}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowLeft") return;
                            event.preventDefault();
                            clusterGroupsList.current
                              ?.querySelector<HTMLButtonElement>(
                                'button[data-active="true"]',
                              )
                              ?.focus();
                          }}
                          onClick={(event) => jump(turn, event, true)}
                        >
                          <span>{formatTurnTime(turn.ts, locale)}</span>
                          <span title={turn.userText}>{turn.userText}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </nav>
  );
}
