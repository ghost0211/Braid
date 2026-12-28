import { useEffect, useRef } from "react";

/** Scene coordinates are CSS-independent and measured from the top left. */
export interface ScenePointer {
  x: number;
  y: number;
  still: boolean;
}

export type LiveScene = (
  context: CanvasRenderingContext2D,
) => (seconds: number, width: number, pointer: ScenePointer | null) => void;

const frameInterval = 1000 / 30;
export const sceneHeight = 900;

/** A bounded, non-interactive canvas for client-owned procedural presets. */
export function LiveBackdrop({
  create,
  paused,
  speed,
}: {
  create: LiveScene;
  paused: boolean;
  speed: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const scene = useRef<{
    create: LiveScene;
    draw: ReturnType<LiveScene>;
  } | null>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if (scene.current?.create !== create)
      scene.current = { create, draw: create(ctx) };
    const { draw } = scene.current;
    let pointer: ScenePointer | null = null;
    let movedAt = 0;
    let width = 0;
    let rect: DOMRect;
    let request = 0;
    const resize = () => {
      rect = canvas.getBoundingClientRect();
      if (!rect.height || !rect.width) return;
      width = (sceneHeight * rect.width) / rect.height;
      const scale = Math.min(
        window.devicePixelRatio || 1,
        1920 / rect.width,
        1080 / rect.height,
      );
      canvas.width = Math.max(1, Math.round(rect.width * scale));
      canvas.height = Math.max(1, Math.round(rect.height * scale));
      ctx.setTransform(
        canvas.width / width,
        0,
        0,
        canvas.height / sceneHeight,
        0,
        0,
      );
      pointer = null;
      draw(0, width, null);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    if (paused) return () => observer.disconnect();

    const onMove = (event: PointerEvent) => {
      if (!width || event.pointerType === "touch") return;
      movedAt = performance.now();
      pointer = {
        x: ((event.clientX - rect.left) * width) / rect.width,
        y: ((event.clientY - rect.top) * sceneHeight) / rect.height,
        still: false,
      };
    };
    const onExit = (event: PointerEvent) => {
      if (!event.relatedTarget) pointer = null;
    };
    let last = performance.now();
    let next = last + frameInterval;
    const tick = (now: number) => {
      if (now + 0.5 >= next && width) {
        if (pointer) pointer.still = now - movedAt > 1150;
        draw(Math.min(0.08, (now - last) / 1000) * speed, width, pointer);
        last = now;
        next = Math.max(next + frameInterval, now + frameInterval / 2);
      }
      request = requestAnimationFrame(tick);
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerout", onExit);
    request = requestAnimationFrame(tick);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(request);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerout", onExit);
    };
  }, [paused, speed, create]);

  return (
    <canvas
      ref={ref}
      className="skin-motion-layer skin-live-canvas"
      data-testid="skin-live-canvas"
    />
  );
}
