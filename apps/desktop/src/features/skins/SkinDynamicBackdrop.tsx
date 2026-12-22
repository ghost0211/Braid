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

function renderMotionLayers(kind: string) {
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
      {renderMotionLayers(motion.kind)}
    </div>
  );
}
