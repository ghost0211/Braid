import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  formatTurnTime,
  groupTurnTimeline,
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
  const [now, setNow] = useState(Date.now);
  const nodes = useMemo(() => groupTurnTimeline(turns, now), [turns, now]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const panelId = useId();
  const openNode = nodes.find(({ key }) => key === openKey);
  const activeNode = nodes.find((node) =>
    node.kind === "dot"
      ? node.turn.turnNumber === activeTurnNumber
      : node.turns.some((turn) => turn.turnNumber === activeTurnNumber),
  );
  const activeKey = activeNode?.key;
  const rail = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const closeTimer = useRef<number | undefined>(undefined);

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
    setOpenKey(key);
  }

  function close() {
    cancelClose();
    setOpenKey(null);
  }

  function scheduleClose() {
    cancelClose();
    closeTimer.current = window.setTimeout(close, CLOSE_DELAY_MS);
  }

  function jump(turn: TurnAnchor) {
    close();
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
    const strip = track.current;
    const button = activeKey ? buttons.current.get(activeKey) : undefined;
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
  }, [activeKey]);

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
      aria-label="对话轮次快速跳转"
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
        {nodes.map((node) => (
          <button
            key={node.key}
            ref={(element) => {
              if (element) buttons.current.set(node.key, element);
              else buttons.current.delete(node.key);
            }}
            type="button"
            className="turn-timeline-node"
            data-kind={node.kind}
            aria-current={node.key === activeKey ? "location" : undefined}
            aria-expanded={
              node.kind === "dayPill" ? node.key === openKey : undefined
            }
            aria-describedby={
              node.kind === "dot" && node.key === openKey ? panelId : undefined
            }
            aria-controls={
              node.kind === "dayPill" && node.key === openKey
                ? panelId
                : undefined
            }
            aria-label={
              node.kind === "dot"
                ? `跳转到第 ${node.turn.turnNumber} 轮`
                : `${node.title} · ${node.turns.length} 轮`
            }
            onMouseEnter={() => show(node.key)}
            onMouseLeave={scheduleClose}
            onFocus={() => show(node.key)}
            onClick={(event) => {
              if (node.kind === "dot") jump(node.turn);
              else if (event.detail === 0 && openKey === node.key) {
                panel.current?.querySelector("button")?.focus();
              } else show(node.key);
            }}
          >
            <span aria-hidden="true" />
          </button>
        ))}
      </div>
      {openNode && (
        <section
          ref={panel}
          id={openNode.kind === "dayPill" ? panelId : undefined}
          className="turn-timeline-panel"
          aria-label={
            openNode.kind === "dayPill"
              ? `${openNode.title}的对话轮次`
              : "轮次预览"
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
                  第 {openNode.turn.turnNumber} / {turns.length} 轮
                </span>
                <span>{formatTurnTime(openNode.turn.ts)}</span>
              </div>
            </div>
          ) : (
            <>
              <div className="turn-timeline-day-heading">
                <strong>{openNode.title}</strong>
                <span>
                  {openNode.timeRange} · {openNode.turns.length} 轮
                </span>
              </div>
              <div className="turn-timeline-day-list">
                {openNode.turns.map((turn) => (
                  <button
                    key={turn.itemId}
                    type="button"
                    aria-label={`${formatTurnTime(turn.ts)} ${turn.userText}`}
                    aria-current={
                      turn.turnNumber === activeTurnNumber
                        ? "location"
                        : undefined
                    }
                    onClick={() => jump(turn)}
                  >
                    <span>{formatTurnTime(turn.ts)}</span>
                    <span title={turn.userText}>{turn.userText}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </section>
      )}
    </nav>
  );
}
