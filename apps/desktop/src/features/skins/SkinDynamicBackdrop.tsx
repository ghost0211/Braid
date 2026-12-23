import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { useSkinsStore } from "../../stores/skins";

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
                "--skin-motion-delay": `${(index % 7) * -0.9}s`,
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
                "--skin-motion-delay": `${(index % 5) * -1.15}s`,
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
 * Zero-script GPU-composited dynamic skin backdrop layer.
 * Automatically pauses on window blur and degrades under `prefers-reduced-motion: reduce`.
 */
export function SkinDynamicBackdrop() {
  const motion = useSkinsStore((state) => state.backgroundMotion);
  const reducedMotion = usePrefersReducedMotion();
  const focused = useWindowFocused();
  if (!motion || motion.kind === "none") return null;
  const intensity = clamp(motion.intensity, 0.1, 1, 0.5);
  const speed = clamp(motion.speed, 0.25, 2, 1);
  const paused = reducedMotion || !focused;
  const style = {
    "--skin-motion-intensity": intensity,
    "--skin-motion-opacity": Math.max(0.08, intensity * 0.52),
    "--skin-motion-fast": `${Math.round(9000 / speed)}ms`,
    "--skin-motion-medium": `${Math.round(14000 / speed)}ms`,
    "--skin-motion-slow": `${Math.round(20000 / speed)}ms`,
  } as CSSProperties;
  return (
    <div
      className="skin-dynamic-backdrop"
      data-skin-motion={motion.kind}
      data-paused={paused ? "true" : undefined}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      data-focused={focused ? "true" : "false"}
      data-testid="skin-dynamic-backdrop"
      aria-hidden="true"
      style={style}
    >
      {renderMotionLayers(motion.kind, intensity)}
    </div>
  );
}
