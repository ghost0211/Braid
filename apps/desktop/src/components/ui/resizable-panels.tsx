import type { KeyboardEvent, PointerEvent } from "react";

type ResizeHandle = {
  label: string;
  side: "left" | "right";
  value: number;
  min: number;
  max: number;
  onResize: (value: number) => void;
  controls: string;
};

/** Keyboard and pointer separator for a resizable side panel. */
export function ResizablePanels({
  label,
  side,
  value,
  min,
  max,
  onResize,
  controls,
}: ResizeHandle) {
  const direction = side === "left" ? 1 : -1;
  const resize = (next: number) =>
    onResize(Math.round(Math.min(max, Math.max(min, next))));
  function onKeyDown(event: KeyboardEvent) {
    const step = event.shiftKey ? 32 : 8;
    if (event.key === "Home") resize(min);
    else if (event.key === "End") resize(max);
    else if (event.key === "ArrowLeft") resize(value - step * direction);
    else if (event.key === "ArrowRight") resize(value + step * direction);
    else return;
    event.preventDefault();
  }
  function onPointerDown(event: PointerEvent<HTMLHRElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function onPointerMove(event: PointerEvent<HTMLHRElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const handle = event.currentTarget.getBoundingClientRect();
    resize(
      value + (event.clientX - (handle.left + handle.width / 2)) * direction,
    );
  }
  return (
    <hr
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      className="ui-resize-handle"
      data-side={side}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
    />
  );
}
