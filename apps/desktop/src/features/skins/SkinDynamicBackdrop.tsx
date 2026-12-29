import type {
  SkinBackgroundFit,
  SkinSceneEffect,
  SkinSceneEffectKind,
} from "@braid/protocol-ts";
import type { CSSProperties } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSkinsStore } from "../../stores/skins";
import { useTasksStore } from "../../stores/tasks";
import { createAquarium } from "./aquarium";
import { LiveBackdrop } from "./LiveBackdrop";
import { SceneLayersStage } from "./SceneLayersStage";
import { SkinSandboxBackdrop } from "./SkinSandboxBackdrop";
import { SkinVideoBackdrop } from "./SkinVideoBackdrop";
import { WindmillSails } from "./WindmillSails";

function readReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(readReducedMotion);
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    let query: MediaQueryList;
    try {
      query = window.matchMedia("(prefers-reduced-motion: reduce)");
    } catch {
      return undefined;
    }
    const onChange = () => setReduced(query.matches);
    onChange();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    }
    const legacy = query as MediaQueryList & {
      addListener?: (listener: () => void) => void;
      removeListener?: (listener: () => void) => void;
    };
    legacy.addListener?.(onChange);
    return () => legacy.removeListener?.(onChange);
  }, []);
  return reduced;
}

function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => {
    if (typeof document === "undefined") return true;
    return typeof document.hasFocus === "function" ? document.hasFocus() : true;
  });
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") setFocused(false);
      else if (typeof document.hasFocus !== "function" || document.hasFocus()) {
        setFocused(true);
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return focused;
}

function clamp(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export interface ParsedBackgroundPosition {
  xFrac: number;
  yFrac: number;
  xPx: number;
  yPx: number;
}

export interface CoverLayoutRect {
  width: number;
  height: number;
  left: number;
  top: number;
}

function parseLengthOrPercent(
  token: string,
): { kind: "frac" | "px"; value: number } | null {
  if (token === "0") return { kind: "px", value: 0 };
  if (token.endsWith("%")) {
    const num = Number.parseFloat(token.slice(0, -1));
    if (Number.isFinite(num)) return { kind: "frac", value: num / 100 };
  }
  if (token.endsWith("px")) {
    const num = Number.parseFloat(token.slice(0, -2));
    if (Number.isFinite(num)) return { kind: "px", value: num };
  }
  return null;
}

/**
 * Parses safe CSS `background-position` strings (keywords, percentages, or px offsets)
 * into fractional and pixel alignment components matching CSS Backgrounds Level 3.
 */
export function parseBackgroundPosition(
  position: string | null | undefined,
): ParsedBackgroundPosition {
  const result: ParsedBackgroundPosition = {
    xFrac: 0.5,
    yFrac: 0.5,
    xPx: 0,
    yPx: 0,
  };
  const trimmed = position?.trim().toLowerCase();
  if (!trimmed) return result;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 0) return result;

  const isHorizontalKw = (t: string) => t === "left" || t === "right";
  const isVerticalKw = (t: string) => t === "top" || t === "bottom";

  if (parts.length === 1) {
    const t = parts[0];
    if (t === "left") result.xFrac = 0;
    else if (t === "right") result.xFrac = 1;
    else if (t === "top") result.yFrac = 0;
    else if (t === "bottom") result.yFrac = 1;
    else if (t !== "center") {
      const parsed = parseLengthOrPercent(t);
      if (parsed?.kind === "frac") result.xFrac = parsed.value;
      else if (parsed?.kind === "px") {
        result.xFrac = 0;
        result.xPx = parsed.value;
      }
    }
    return result;
  }

  if (parts.length === 2) {
    let [first, second] = parts;
    // Handle reversed keyword order like "top left" or "bottom center".
    if (
      (isVerticalKw(first) &&
        (isHorizontalKw(second) || second === "center")) ||
      (first === "center" && isHorizontalKw(second))
    ) {
      [first, second] = [second, first];
    }

    if (first === "left") result.xFrac = 0;
    else if (first === "right") result.xFrac = 1;
    else if (first === "center") result.xFrac = 0.5;
    else {
      const parsed = parseLengthOrPercent(first);
      if (parsed?.kind === "frac") result.xFrac = parsed.value;
      else if (parsed?.kind === "px") {
        result.xFrac = 0;
        result.xPx = parsed.value;
      }
    }

    if (second === "top") result.yFrac = 0;
    else if (second === "bottom") result.yFrac = 1;
    else if (second === "center") result.yFrac = 0.5;
    else {
      const parsed = parseLengthOrPercent(second);
      if (parsed?.kind === "frac") result.yFrac = parsed.value;
      else if (parsed?.kind === "px") {
        result.yFrac = 0;
        result.yPx = parsed.value;
      }
    }
    return result;
  }

  // 3 or 4 token edge-offset syntax (e.g. "right 12px bottom 24px").
  let idx = 0;
  while (idx < parts.length) {
    const token = parts[idx];
    const next = parts[idx + 1];
    const nextParsed = next ? parseLengthOrPercent(next) : null;
    if (token === "left" || token === "right") {
      result.xFrac = token === "left" ? 0 : 1;
      if (nextParsed) {
        const sign = token === "right" ? -1 : 1;
        if (nextParsed.kind === "px") result.xPx = sign * nextParsed.value;
        else
          result.xFrac =
            token === "right" ? 1 - nextParsed.value : nextParsed.value;
        idx += 2;
        continue;
      }
    } else if (token === "top" || token === "bottom") {
      result.yFrac = token === "top" ? 0 : 1;
      if (nextParsed) {
        const sign = token === "bottom" ? -1 : 1;
        if (nextParsed.kind === "px") result.yPx = sign * nextParsed.value;
        else
          result.yFrac =
            token === "bottom" ? 1 - nextParsed.value : nextParsed.value;
        idx += 2;
        continue;
      }
    }
    idx += 1;
  }
  return result;
}

/**
 * Computes the exact rendered wallpaper box `(width, height, left, top)` inside a container
 * of `(containerWidth, containerHeight)` so anchored scene effects stay pixel-locked to
 * `.app-shell::before` (`background-size: cover | contain` + `background-position`) at any window ratio.
 */
export function computeCoverLayout(
  containerWidth: number,
  containerHeight: number,
  imageAspectRatio: number,
  fit: SkinBackgroundFit,
  position?: string | null,
): CoverLayoutRect {
  const safeW = Math.max(1, containerWidth);
  const safeH = Math.max(1, containerHeight);
  const safeRatio =
    Number.isFinite(imageAspectRatio) && imageAspectRatio > 0
      ? imageAspectRatio
      : 16 / 9;

  if (fit === "tile") {
    return { width: safeW, height: safeH, left: 0, top: 0 };
  }

  const containerRatio = safeW / safeH;
  let width: number;
  let height: number;
  if (fit === "contain") {
    if (containerRatio > safeRatio) {
      height = safeH;
      width = safeH * safeRatio;
    } else {
      width = safeW;
      height = safeW / safeRatio;
    }
  } else {
    // cover (default)
    if (containerRatio > safeRatio) {
      width = safeW;
      height = safeW / safeRatio;
    } else {
      height = safeH;
      width = safeH * safeRatio;
    }
  }

  const pos = parseBackgroundPosition(position);
  const left = (safeW - width) * pos.xFrac + pos.xPx;
  const top = (safeH - height) * pos.yFrac + pos.yPx;

  return {
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
    left: Math.round(left * 100) / 100,
    top: Math.round(top * 100) / 100,
  };
}

function readFallbackViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 720 };
  return {
    width: window.innerWidth > 0 ? window.innerWidth : 1280,
    height: window.innerHeight > 0 ? window.innerHeight : 720,
  };
}

function useContainerDimensions(
  ref: React.RefObject<HTMLDivElement | null>,
  active: boolean,
): { width: number; height: number } {
  const [size, setSize] = useState(readFallbackViewportSize);

  useEffect(() => {
    if (!active) return undefined;
    const measure = () => {
      const el = ref.current;
      const rect = el?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        setSize((prev) =>
          Math.abs(prev.width - rect.width) < 0.5 &&
          Math.abs(prev.height - rect.height) < 0.5
            ? prev
            : { width: rect.width, height: rect.height },
        );
      } else {
        const fb = readFallbackViewportSize();
        setSize((prev) =>
          prev.width === fb.width && prev.height === fb.height ? prev : fb,
        );
      }
    };

    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function" && ref.current) {
      observer = new ResizeObserver(measure);
      observer.observe(ref.current);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("resize", measure);
    }
    return () => {
      observer?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", measure);
      }
    };
  }, [ref, active]);

  return size;
}

const SCENE_EFFECT_DEFAULTS: Readonly<
  Record<
    SkinSceneEffectKind,
    {
      size: number;
      color: string;
      intensity: number;
      angleDeg: number;
      baseDurationMs: number;
      altDurationMs: number;
    }
  >
> = {
  flicker: {
    size: 0.026,
    color: "#ffcf7a",
    intensity: 0.78,
    angleDeg: 0,
    baseDurationMs: 2100,
    altDurationMs: 3600,
  },
  smoke: {
    size: 0.052,
    color: "#e6f1ff",
    intensity: 0.78,
    angleDeg: 20,
    baseDurationMs: 8200,
    altDurationMs: 8200,
  },
  twinkle: {
    size: 0.013,
    color: "#f2f8ff",
    intensity: 0.8,
    angleDeg: 0,
    baseDurationMs: 3800,
    altDurationMs: 5400,
  },
  glow: {
    size: 0.18,
    color: "#e2f2ff",
    intensity: 0.68,
    angleDeg: 0,
    baseDurationMs: 6000,
    altDurationMs: 8400,
  },
  beam: {
    size: 0.3,
    color: "#ffebb8",
    intensity: 0.68,
    angleDeg: -174,
    baseDurationMs: 7000,
    altDurationMs: 5000,
  },
  shimmer: {
    size: 0.2,
    color: "#b8e4ff",
    intensity: 0.68,
    angleDeg: 0,
    baseDurationMs: 4800,
    altDurationMs: 6400,
  },
};

function renderSceneEffectChildren(kind: SkinSceneEffectKind) {
  switch (kind) {
    case "flicker":
      return (
        <>
          <span className="skin-scene-flicker-halo" />
          <span className="skin-scene-flicker-core" />
        </>
      );
    case "smoke":
      return (
        <span className="skin-scene-smoke-plume">
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--0" />
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--1" />
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--2" />
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--3" />
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--4" />
          <span className="skin-scene-smoke-puff skin-scene-smoke-puff--5" />
        </span>
      );
    case "twinkle":
      return (
        <>
          <span className="skin-scene-twinkle-glow" />
          <span className="skin-scene-twinkle-spike skin-scene-twinkle-spike--h" />
          <span className="skin-scene-twinkle-spike skin-scene-twinkle-spike--v" />
          <span className="skin-scene-twinkle-core" />
        </>
      );
    case "glow":
      return (
        <>
          <span className="skin-scene-glow-outer" />
          <span className="skin-scene-glow-inner" />
        </>
      );
    case "beam":
      return (
        <span className="skin-scene-beam-pivot">
          <span className="skin-scene-beam-cone" />
          <span className="skin-scene-beam-source" />
        </span>
      );
    case "shimmer":
      return (
        <span className="skin-scene-shimmer-band">
          <span className="skin-scene-shimmer-streak skin-scene-shimmer-streak--0" />
          <span className="skin-scene-shimmer-streak skin-scene-shimmer-streak--1" />
          <span className="skin-scene-shimmer-streak skin-scene-shimmer-streak--2" />
        </span>
      );
  }
}

function renderSceneEffectItem(
  effect: SkinSceneEffect,
  index: number,
  stageWidth: number,
) {
  const defaults = SCENE_EFFECT_DEFAULTS[effect.kind];
  const sizeFrac = clamp(effect.size, 0.01, 0.5, defaults.size);
  const intensity = clamp(effect.intensity, 0.1, 1, defaults.intensity);
  const speed = clamp(effect.speed, 0.25, 2, 1);
  const angleDeg = clamp(effect.angleDeg, -180, 180, defaults.angleDeg);
  const color = effect.color?.trim() || defaults.color;

  // Deterministic golden-ratio phase stagger so neighboring lanterns/stars never pulse in lockstep.
  const phase = fract((index + 1) * 0.6180339887);
  const durationJitter = 0.88 + fract((index + 1) * 0.4142135623) * 0.24;
  const durationMs = Math.round(
    (defaults.baseDurationMs * durationJitter) / speed,
  );
  const altDurationMs = Math.round(
    (defaults.altDurationMs * durationJitter) / speed,
  );
  const delayMs = -Math.round(phase * durationMs);
  const sizePx = Math.max(8, Math.round(sizeFrac * stageWidth * 10) / 10);

  const effectStyle = {
    left: `${Math.round(effect.x * 10000) / 100}%`,
    top: `${Math.round(effect.y * 10000) / 100}%`,
    "--skin-scene-size": `${sizePx}px`,
    "--skin-scene-color": color,
    "--skin-scene-intensity": intensity,
    "--skin-scene-duration": `${durationMs}ms`,
    "--skin-scene-duration-alt": `${altDurationMs}ms`,
    "--skin-scene-delay": `${delayMs}ms`,
    "--skin-scene-angle": `${angleDeg}deg`,
  } as CSSProperties;

  return (
    <span
      key={`${effect.kind}-${index}-${effect.x}-${effect.y}`}
      className={`skin-scene-effect skin-scene-effect--${effect.kind}`}
      data-scene-effect-kind={effect.kind}
      data-testid={`skin-scene-effect-${effect.kind}-${index}`}
      style={effectStyle}
    >
      {renderSceneEffectChildren(effect.kind)}
    </span>
  );
}

const PARTICLE_KEYS = [
  "p0",
  "p1",
  "p2",
  "p3",
  "p4",
  "p5",
  "p6",
  "p7",
  "p8",
  "p9",
  "p10",
  "p11",
  "p12",
  "p13",
] as const;
const PETAL_KEYS = [
  "f0",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
] as const;

type SnowDepth = "far" | "mid" | "near";

interface Snowflake {
  key: string;
  depth: SnowDepth;
  /** Horizontal start position in percent of the backdrop width. */
  x: number;
  /** Resting vertical position (percent) used when motion is reduced. */
  restY: number;
  /** Flake diameter in pixels. */
  size: number;
  /** Fall duration multiplier applied to `--skin-motion-medium`. */
  fall: number;
  /** Sway duration multiplier applied to `--skin-motion-fast`. */
  sway: number;
  /** Starting phase (`0..1`) of the fall cycle, converted to a negative delay. */
  phase: number;
  /** Horizontal sway amplitude in pixels. */
  drift: number;
  /** Peak flake opacity before intensity scaling. */
  opacity: number;
  /** Density rank (`0..1`); flakes with a rank above the intensity threshold are skipped. */
  rank: number;
}

const SNOW_DEPTHS: ReadonlyArray<{
  depth: SnowDepth;
  count: number;
  minSize: number;
  maxSize: number;
  fall: number;
  drift: number;
  opacity: number;
}> = [
  {
    depth: "far",
    count: 30,
    minSize: 1.6,
    maxSize: 2.6,
    fall: 1.15,
    drift: 10,
    opacity: 0.55,
  },
  {
    depth: "mid",
    count: 20,
    minSize: 2.8,
    maxSize: 4.4,
    fall: 0.82,
    drift: 22,
    opacity: 0.8,
  },
  {
    depth: "near",
    count: 9,
    minSize: 5.5,
    maxSize: 8,
    fall: 0.56,
    drift: 38,
    opacity: 0.92,
  },
];

/** Deterministic low-discrepancy sequence so the snowfall is identical across renders. */
function fract(value: number): number {
  return value - Math.floor(value);
}

function buildSnowflakes(): readonly Snowflake[] {
  const flakes: Snowflake[] = [];
  let serial = 0;
  for (const spec of SNOW_DEPTHS) {
    for (let i = 0; i < spec.count; i += 1) {
      serial += 1;
      const a = fract(serial * 0.6180339887);
      const b = fract(serial * 0.7548776662 + 0.31);
      const c = fract(serial * 0.569840291 + 0.17);
      const d = fract(serial * 0.4142135623 + 0.53);
      flakes.push({
        key: `${spec.depth}-${i}`,
        depth: spec.depth,
        x: Math.round(a * 1000) / 10,
        restY: Math.round(b * 960) / 10,
        size:
          Math.round((spec.minSize + (spec.maxSize - spec.minSize) * c) * 10) /
          10,
        fall: Math.round(spec.fall * (0.85 + d * 0.3) * 100) / 100,
        sway: Math.round((0.32 + c * 0.28) * 100) / 100,
        phase: b,
        drift: Math.round(spec.drift * (0.7 + a * 0.6)),
        opacity: spec.opacity,
        rank: d,
      });
    }
  }
  return flakes;
}

const SNOWFLAKES = buildSnowflakes();

function renderSnowLayer(intensity: number) {
  // Intensity scales both density (number of flakes) and brightness.
  const threshold = 0.3 + intensity * 0.7;
  const brightness = 0.5 + intensity * 0.5;
  return (
    <div className="skin-motion-layer skin-motion-layer--snow">
      {SNOWFLAKES.filter((flake) => flake.rank <= threshold).map((flake) => (
        <span
          key={flake.key}
          className={`skin-motion-snowflake skin-motion-snowflake--${flake.depth}`}
          style={
            {
              "--skin-snow-x": `${flake.x}%`,
              "--skin-snow-rest-y": `${flake.restY}%`,
              "--skin-snow-size": `${flake.size}px`,
              "--skin-snow-fall": flake.fall,
              "--skin-snow-sway": flake.sway,
              "--skin-snow-phase": flake.phase,
              "--skin-snow-drift": `${flake.drift}px`,
              "--skin-snow-opacity":
                Math.round(flake.opacity * brightness * 100) / 100,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

function renderMotionLayers(kind: string, intensity: number) {
  if (kind === "snow") {
    return renderSnowLayer(intensity);
  }
  if (kind === "aurora") {
    return (
      <div className="skin-motion-layer skin-motion-layer--aurora">
        <span className="skin-motion-aurora skin-motion-aurora--1" />
        <span className="skin-motion-aurora skin-motion-aurora--2" />
        <span className="skin-motion-aurora skin-motion-aurora--3" />
        <span className="skin-motion-aurora skin-motion-aurora--4" />
      </div>
    );
  }
  if (kind === "particles") {
    return (
      <div className="skin-motion-layer skin-motion-layer--particles">
        {PARTICLE_KEYS.map((particleKey, index) => (
          <span
            key={particleKey}
            className="skin-motion-particle"
            style={
              {
                "--skin-motion-x": `${(index * 37 + 9) % 100}%`,
                "--skin-motion-y": `${(index * 53 + 17) % 100}%`,
                "--skin-motion-phase": -(index / PARTICLE_KEYS.length),
                "--skin-motion-drift": `${index % 2 === 0 ? 40 : -40}px`,
                "--skin-motion-scale": 0.55 + (index % 4) * 0.22,
              } as CSSProperties
            }
          />
        ))}
      </div>
    );
  }
  if (kind === "petals") {
    return (
      <div className="skin-motion-layer skin-motion-layer--petals">
        {PETAL_KEYS.map((petalKey, index) => (
          <span
            key={petalKey}
            className="skin-motion-petal"
            style={
              {
                "--skin-motion-x": `${(index * 41 + 5) % 96}%`,
                "--skin-motion-phase": -(index / PETAL_KEYS.length),
                "--skin-motion-drift": `${(index % 2 === 0 ? 1 : -1) * (18 + index * 3)}px`,
                "--skin-motion-rotate": `${(index * 47) % 360}deg`,
                "--skin-motion-scale": 0.7 + (index % 3) * 0.2,
              } as CSSProperties
            }
          />
        ))}
      </div>
    );
  }
  if (kind === "grid") {
    return (
      <div className="skin-motion-layer skin-motion-layer--grid">
        <div className="skin-motion-grid-plane" />
        <div className="skin-motion-grid-scan" />
      </div>
    );
  }
  if (kind === "ripples") {
    return (
      <div className="skin-motion-layer skin-motion-layer--ripples">
        <span className="skin-motion-ripple skin-motion-ripple--1" />
        <span className="skin-motion-ripple skin-motion-ripple--2" />
        <span className="skin-motion-ripple skin-motion-ripple--3" />
      </div>
    );
  }
  return null;
}

/**
 * Zero-script GPU-composited dynamic skin backdrop layer:
 * 1. Controlled muted looping local video wallpaper (`SkinVideoBackdrop`)
 * 2. Pixel-locked cover-aligned scene anchor micro-effects (`sceneEffects`)
 * 3. Real-time aquarium, compositor-driven windmill sails, or full-screen atmospheric motion (`snow` / `petals` / `ripples` / `particles` / `aurora` / `grid`)
 *
 * Automatically pauses on window blur and degrades under `prefers-reduced-motion: reduce`.
 */
export function SkinDynamicBackdrop() {
  const motion = useSkinsStore((state) => state.backgroundMotion);
  const sceneBackdrop = useSkinsStore((state) => state.sceneBackdrop);
  const sceneSandbox = useSkinsStore((state) => state.sceneSandbox);
  const videoBackdrop = useSkinsStore((state) => state.videoBackdrop);
  const effectiveTheme = useSkinsStore((state) => state.effectiveTheme);
  const skinRev = useSkinsStore((state) => state.skinRev);
  const activeSkinId = useSkinsStore(
    (state) => state.activeDetail?.summary.id ?? state.settings.activeSkinId,
  );
  const runningTaskCount = useTasksStore((state) =>
    state.tasks.reduce(
      (count, task) =>
        count +
        (task.status === "running" || task.status === "starting" ? 1 : 0),
      0,
    ),
  );
  const reducedMotion = usePrefersReducedMotion();
  const focused = useWindowFocused();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [probedAspectRatio, setProbedAspectRatio] = useState<number | null>(
    null,
  );

  const hasMotion = Boolean(motion && motion.kind !== "none");
  const hasSceneEffects = Boolean(
    sceneBackdrop && sceneBackdrop.effects.length > 0,
  );
  const hasSceneLayers = Boolean(
    sceneBackdrop && sceneBackdrop.layers.length > 0,
  );
  const hasScene = hasSceneEffects || hasSceneLayers;
  const hasSandbox = Boolean(sceneSandbox);
  const hasVideo = Boolean(videoBackdrop);
  const hasWindmill = motion?.kind === "windmill";
  const containerSize = useContainerDimensions(
    containerRef,
    hasScene || hasWindmill || hasSandbox,
  );

  // Fallback natural aspect ratio probe when `sceneAspectRatio` is not declared in manifest.
  const sceneImageUrl = sceneBackdrop?.imageUrl ?? null;
  const declaredAspectRatio = sceneBackdrop?.aspectRatio ?? null;
  useEffect(() => {
    if (!hasScene || declaredAspectRatio !== null || !sceneImageUrl) {
      setProbedAspectRatio(null);
      return undefined;
    }
    if (typeof Image === "undefined") return undefined;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled && img.naturalWidth > 0 && img.naturalHeight > 0) {
        setProbedAspectRatio(img.naturalWidth / img.naturalHeight);
      }
    };
    img.src = sceneImageUrl;
    return () => {
      cancelled = true;
    };
  }, [hasScene, declaredAspectRatio, sceneImageUrl]);

  const handleVideoAspectRatioDetected = useCallback((ratio: number) => {
    if (Number.isFinite(ratio) && ratio >= 0.25 && ratio <= 8) {
      setProbedAspectRatio(ratio);
    }
  }, []);

  if (!hasMotion && !hasScene && !hasVideo && !hasSandbox) return null;

  const intensity = clamp(motion?.intensity, 0.1, 1, 0.5);
  const speed = clamp(motion?.speed, 0.25, 2, 1);
  const paused = reducedMotion || !focused;
  const style = hasMotion
    ? ({
        // Apply intensity once. Small details also pass through the blurred glass panels.
        "--skin-motion-opacity": Math.sqrt(intensity),
        "--skin-motion-fast": `${Math.round(9000 / speed)}ms`,
        "--skin-motion-medium": `${Math.round(14000 / speed)}ms`,
      } as CSSProperties)
    : undefined;

  const effectiveAspectRatio =
    declaredAspectRatio ?? probedAspectRatio ?? 16 / 9;
  const sceneLayout =
    hasScene && sceneBackdrop
      ? computeCoverLayout(
          containerSize.width,
          containerSize.height,
          effectiveAspectRatio,
          sceneBackdrop.fit,
          sceneBackdrop.position,
        )
      : null;
  const sails = hasWindmill ? (
    <WindmillSails
      stage={computeCoverLayout(
        containerSize.width,
        containerSize.height,
        effectiveAspectRatio,
        sceneBackdrop?.fit ?? videoBackdrop?.fit ?? "cover",
        sceneBackdrop?.position ?? videoBackdrop?.position,
      )}
      paused={paused}
      reducedMotion={reducedMotion}
      speed={speed}
    />
  ) : null;

  return (
    <div
      ref={containerRef}
      className="skin-dynamic-backdrop"
      data-skin-motion={hasMotion && motion ? motion.kind : undefined}
      data-skin-scene={hasScene ? "true" : undefined}
      data-skin-scene-layers={
        hasSceneLayers && sceneBackdrop
          ? String(sceneBackdrop.layers.length)
          : undefined
      }
      data-skin-sandbox={hasSandbox ? "true" : undefined}
      data-skin-video={hasVideo ? "true" : undefined}
      data-paused={paused ? "true" : undefined}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      data-focused={focused ? "true" : "false"}
      data-testid="skin-dynamic-backdrop"
      aria-hidden="true"
      style={style}
    >
      {hasVideo && videoBackdrop && (
        <SkinVideoBackdrop
          key={videoBackdrop.srcUrl}
          video={videoBackdrop}
          focused={focused}
          reducedMotion={reducedMotion}
          onAspectRatioDetected={handleVideoAspectRatioDetected}
        >
          {sails}
        </SkinVideoBackdrop>
      )}
      {hasSandbox && sceneSandbox && (
        <SkinSandboxBackdrop
          key={`${activeSkinId}:${sceneSandbox.entry}`}
          sandbox={sceneSandbox}
          skinId={activeSkinId}
          skinRev={skinRev}
          effectiveTheme={effectiveTheme}
          paused={paused}
          reducedMotion={reducedMotion}
          focused={focused}
          runningTaskCount={runningTaskCount}
          viewportWidth={containerSize.width}
          viewportHeight={containerSize.height}
        />
      )}
      {hasScene && sceneBackdrop && sceneLayout && (
        <div
          className="skin-scene-viewport"
          data-testid="skin-scene-viewport"
          aria-hidden="true"
        >
          <div
            className="skin-scene-stage"
            data-testid="skin-scene-stage"
            data-scene-fit={sceneBackdrop.fit}
            data-scene-position={sceneBackdrop.position}
            data-scene-ratio={String(
              Math.round(effectiveAspectRatio * 10000) / 10000,
            )}
            style={{
              left: `${sceneLayout.left}px`,
              top: `${sceneLayout.top}px`,
              width: `${sceneLayout.width}px`,
              height: `${sceneLayout.height}px`,
            }}
          >
            {sceneBackdrop.layers.length > 0 && (
              <SceneLayersStage
                layers={sceneBackdrop.layers}
                stage={sceneLayout}
                paused={paused}
                reducedMotion={reducedMotion}
                runningTaskCount={runningTaskCount}
                effectiveTheme={effectiveTheme}
              />
            )}
            {sceneBackdrop.effects.map((effect, index) =>
              renderSceneEffectItem(effect, index, sceneLayout.width),
            )}
          </div>
        </div>
      )}
      {motion?.kind === "aquarium" ? (
        <LiveBackdrop create={createAquarium} paused={paused} speed={speed} />
      ) : hasWindmill ? (
        !hasVideo && <div className="skin-windmill-still">{sails}</div>
      ) : (
        hasMotion && motion && renderMotionLayers(motion.kind, intensity)
      )}
    </div>
  );
}
