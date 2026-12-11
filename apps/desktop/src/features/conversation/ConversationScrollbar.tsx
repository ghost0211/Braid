import {
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const OVERFLOW_EPSILON_PX = 1;
const MIN_THUMB_HEIGHT_PX = 28;
const TRACK_INSET_Y_PX = 4;
const SCROLL_IDLE_HIDE_MS = 900;

interface ScrollbarMetrics {
  overflow: boolean;
  thumbHeight: number;
  thumbTop: number;
  trackHeight: number;
  maxScrollTop: number;
}

const EMPTY_METRICS: ScrollbarMetrics = {
  overflow: false,
  thumbHeight: 0,
  thumbTop: 0,
  trackHeight: 0,
  maxScrollTop: 0,
};

interface DragState {
  pointerId: number;
  startY: number;
  startScrollTop: number;
  maxThumbTop: number;
  maxScrollTop: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function measureScrollbar(
  scrollEl: HTMLDivElement | null,
  trackEl: HTMLDivElement | null,
): ScrollbarMetrics {
  if (!scrollEl) return EMPTY_METRICS;
  const clientHeight = scrollEl.clientHeight;
  const scrollHeight = scrollEl.scrollHeight;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (clientHeight <= 0 || maxScrollTop <= OVERFLOW_EPSILON_PX) {
    return EMPTY_METRICS;
  }
  const rectHeight = trackEl ? trackEl.getBoundingClientRect().height : 0;
  const trackHeight =
    rectHeight > 0
      ? rectHeight
      : Math.max(0, clientHeight - TRACK_INSET_Y_PX * 2);
  if (trackHeight <= 0) return EMPTY_METRICS;

  const rawThumbHeight = Math.round(
    (clientHeight / scrollHeight) * trackHeight,
  );
  const thumbHeight = clamp(
    rawThumbHeight,
    Math.min(MIN_THUMB_HEIGHT_PX, trackHeight),
    trackHeight,
  );
  const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
  const ratio = clamp(scrollEl.scrollTop / maxScrollTop, 0, 1);
  const thumbTop = ratio * maxThumbTop;
  return {
    overflow: true,
    thumbHeight,
    thumbTop,
    trackHeight,
    maxScrollTop,
  };
}

export interface ConversationScrollbarProps {
  /** Scrollable `.conversation-scroll` element ref. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Virtualizer total height so geometry updates when rows expand or stream in. */
  contentHeight: number;
  /** Task identifier; resets transient visibility cleanly when switching conversations. */
  resetKey?: string;
  /** Optional ref populated with a sync callback so parent ResizeObservers can notify geometry changes. */
  syncRef?: MutableRefObject<(() => void) | null>;
  /** Called whenever the user scrolls by dragging the thumb or clicking the track. */
  onUserScroll?: (nextScrollTop: number) => void;
}

/**
 * Overlay auto-hiding slim scrollbar for the conversation transcript.
 * Hidden at rest; fades in on real scrolling or pointer hover over the right edge hotzone,
 * with pointer-captured thumb dragging and track-click jump.
 */
export function ConversationScrollbar({
  scrollRef,
  contentHeight,
  resetKey,
  syncRef,
  onUserScroll,
}: ConversationScrollbarProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const onUserScrollRef = useRef(onUserScroll);
  onUserScrollRef.current = onUserScroll;

  const [metrics, setMetrics] = useState<ScrollbarMetrics>(EMPTY_METRICS);
  const [scrolling, setScrolling] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const syncMetrics = useCallback(() => {
    const next = measureScrollbar(scrollRef.current, trackRef.current);
    setMetrics((prev) => {
      if (
        prev.overflow === next.overflow &&
        prev.thumbHeight === next.thumbHeight &&
        Math.abs(prev.thumbTop - next.thumbTop) < 0.5 &&
        Math.abs(prev.trackHeight - next.trackHeight) < 0.5 &&
        Math.abs(prev.maxScrollTop - next.maxScrollTop) < 0.5
      ) {
        return prev;
      }
      return next;
    });
    if (!next.overflow) {
      clearHideTimer();
      setScrolling(false);
      setHovered(false);
    }
    return next;
  }, [clearHideTimer, scrollRef]);

  useEffect(() => {
    if (!syncRef) return;
    syncRef.current = () => {
      syncMetrics();
    };
    return () => {
      if (syncRef.current) syncRef.current = null;
    };
  }, [syncMetrics, syncRef]);

  const applyUserScroll = useCallback(
    (nextScrollTop: number) => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const maxScrollTop = Math.max(
        0,
        scrollEl.scrollHeight - scrollEl.clientHeight,
      );
      const clamped = clamp(nextScrollTop, 0, maxScrollTop);
      if (onUserScrollRef.current) {
        onUserScrollRef.current(clamped);
      } else {
        scrollEl.scrollTop = clamped;
      }
      syncMetrics();
    },
    [scrollRef, syncMetrics],
  );

  // Reset transient visibility on conversation switch.
  useEffect(() => {
    void resetKey;
    clearHideTimer();
    dragRef.current = null;
    setScrolling(false);
    setHovered(false);
    setDragging(false);
    syncMetrics();
  }, [clearHideTimer, resetKey, syncMetrics]);

  // Re-measure whenever virtualized content height changes or track mounts.
  useLayoutEffect(() => {
    void contentHeight;
    void metrics.overflow;
    syncMetrics();
  }, [contentHeight, metrics.overflow, syncMetrics]);

  // Listen to native scroll events on the container + window resize.
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    const handleScroll = () => {
      const next = syncMetrics();
      if (!next.overflow) return;
      setScrolling(true);
      clearHideTimer();
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        setScrolling(false);
      }, SCROLL_IDLE_HIDE_MS);
    };

    const handleResize = () => {
      syncMetrics();
    };

    scrollEl.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleResize);

    // Observe the outer wrapper (never scrollEl itself, to avoid colliding with
    // ConversationView's own ResizeObserver in single-observer test stubs).
    let wrapperObserver: ResizeObserver | undefined;
    const wrapper = scrollEl.parentElement;
    if (wrapper && typeof ResizeObserver !== "undefined") {
      wrapperObserver = new ResizeObserver(() => {
        syncMetrics();
      });
      wrapperObserver.observe(wrapper);
    }

    return () => {
      scrollEl.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleResize);
      wrapperObserver?.disconnect();
      clearHideTimer();
    };
  }, [clearHideTimer, scrollRef, syncMetrics]);

  // Global window pointer listeners while dragging the thumb.
  useEffect(() => {
    if (!dragging) return;
    const handlePointerMove = (event: PointerEvent) => {
      const state = dragRef.current;
      if (!state) return;
      if (
        event.pointerId !== undefined &&
        event.pointerId !== state.pointerId
      ) {
        return;
      }
      const deltaY = event.clientY - state.startY;
      const ratioDelta = deltaY / Math.max(1, state.maxThumbTop);
      applyUserScroll(state.startScrollTop + ratioDelta * state.maxScrollTop);
    };

    const finishDrag = (event: PointerEvent) => {
      const state = dragRef.current;
      if (!state) return;
      if (
        event.pointerId !== undefined &&
        event.pointerId !== state.pointerId
      ) {
        return;
      }
      dragRef.current = null;
      setDragging(false);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
    };
  }, [applyUserScroll, dragging]);

  const handleThumbPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const current = syncMetrics();
    if (!current.overflow) return;
    const maxThumbTop = Math.max(1, current.trackHeight - current.thumbHeight);
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startScrollTop: clamp(scrollEl.scrollTop, 0, current.maxScrollTop),
      maxThumbTop,
      maxScrollTop: current.maxScrollTop,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };

  const handleTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const trackEl = trackRef.current;
    if (!trackEl) return;
    const current = syncMetrics();
    if (!current.overflow) return;
    const maxThumbTop = current.trackHeight - current.thumbHeight;
    if (maxThumbTop <= 0) return;
    event.preventDefault();
    const rect = trackEl.getBoundingClientRect();
    const clickY = event.clientY - rect.top;
    const targetThumbTop = clamp(
      clickY - current.thumbHeight / 2,
      0,
      maxThumbTop,
    );
    const nextScrollTop = (targetThumbTop / maxThumbTop) * current.maxScrollTop;
    applyUserScroll(nextScrollTop);
  };

  if (!metrics.overflow) return null;

  const visible = scrolling || hovered || dragging;

  return (
    <div
      ref={trackRef}
      className="conversation-scrollbar"
      aria-hidden="true"
      data-testid="conversation-scrollbar"
      data-visible={visible ? "true" : "false"}
      data-hovered={hovered ? "true" : "false"}
      data-dragging={dragging ? "true" : "false"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={handleTrackPointerDown}
    >
      <div
        className="conversation-scrollbar-thumb"
        data-testid="conversation-scrollbar-thumb"
        style={{
          height: `${metrics.thumbHeight}px`,
          transform: `translateY(${metrics.thumbTop}px)`,
        }}
        onPointerDown={handleThumbPointerDown}
      />
    </div>
  );
}
