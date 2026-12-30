import type {
  SkinSceneLayer,
  SkinSceneLayerBlendMode,
  SkinSceneLayerMotion,
  SkinSceneLayerMotionKind,
  SkinSceneLayerReducedMotion,
  SkinSceneLayerTheme,
} from "@braid/protocol-ts";
import {
  MAX_SCENE_LAYER_CLIP_POINTS,
  MAX_SCENE_LAYERS,
  normalizeSafeAssetPath,
} from "./contrast";

const VALID_MOTION_KINDS: ReadonlySet<SkinSceneLayerMotionKind> = new Set([
  "none",
  "rotate",
  "sway",
  "bob",
  "drift",
  "orbit",
  "pulse",
]);

const VALID_BLEND_MODES: ReadonlySet<SkinSceneLayerBlendMode> = new Set([
  "normal",
  "screen",
  "multiply",
  "overlay",
  "softLight",
  "lighten",
  "darken",
]);

const VALID_REDUCED_MODES: ReadonlySet<SkinSceneLayerReducedMotion> = new Set([
  "freeze",
  "hide",
]);

const VALID_THEMES: ReadonlySet<SkinSceneLayerTheme> = new Set([
  "dark",
  "light",
]);

const SYNC_GROUP_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const SCENE_LAYER_ASSET_EXT_RE = /\.(png|jpe?g|webp|avif|gif|svg)$/i;

export interface ResolvedSceneLayerMotion {
  kind: SkinSceneLayerMotionKind;
  periodMs: number;
  phase: number;
  restDeg: number;
  direction: 1 | -1;
  amplitudeDeg: number;
  amplitudeX: number;
  amplitudeY: number;
  scaleMin: number;
  scaleMax: number;
  opacityMin: number;
  opacityMax: number;
  runningSpeedMultiplier: number;
  runningBoostPerTask: number;
  syncGroup: string | null;
  reducedMotion: SkinSceneLayerReducedMotion;
}

export interface ResolvedSceneLayer {
  key: string;
  id: string | null;
  asset: string;
  assetUrl: string;
  x: number;
  y: number;
  width: number;
  height: number | null;
  originX: number;
  originY: number;
  opacity: number;
  blendMode: SkinSceneLayerBlendMode;
  blurPx: number;
  zIndex: number;
  clipPolygon: ReadonlyArray<readonly [number, number]>;
  theme: SkinSceneLayerTheme | null;
  motion: ResolvedSceneLayerMotion;
}

function clamp(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function defaultPeriodMs(kind: SkinSceneLayerMotionKind): number {
  switch (kind) {
    case "rotate":
      return 20_000;
    case "sway":
      return 4_800;
    case "bob":
      return 4_200;
    case "drift":
      return 32_000;
    case "orbit":
      return 12_000;
    case "pulse":
      return 3_600;
    default:
      return 8_000;
  }
}

export function resolveSceneLayerMotion(
  raw: SkinSceneLayerMotion | null | undefined,
): ResolvedSceneLayerMotion {
  const kind: SkinSceneLayerMotionKind =
    raw && VALID_MOTION_KINDS.has(raw.kind) ? raw.kind : "none";
  const maxAmpDeg = kind === "rotate" ? 30 : 180;
  const defaultAmpDeg = kind === "sway" ? 6 : 0;
  const scaleMin = clamp(raw?.scaleMin, 0.2, 3, 0.96);
  const scaleMax = Math.max(scaleMin, clamp(raw?.scaleMax, 0.2, 3, 1.04));
  const opacityMin = clamp(raw?.opacityMin, 0, 1, kind === "pulse" ? 0.65 : 1);
  const opacityMax = Math.max(opacityMin, clamp(raw?.opacityMax, 0, 1, 1));
  const syncRaw = raw?.syncGroup?.trim() ?? "";
  const syncGroup = SYNC_GROUP_RE.test(syncRaw) ? syncRaw : null;
  const reducedMotion: SkinSceneLayerReducedMotion =
    raw?.reducedMotion && VALID_REDUCED_MODES.has(raw.reducedMotion)
      ? raw.reducedMotion
      : "freeze";

  return {
    kind,
    periodMs: Math.round(
      clamp(raw?.periodMs, 500, 120_000, defaultPeriodMs(kind)),
    ),
    phase: clamp(raw?.phase, 0, 1, 0),
    restDeg: clamp(raw?.restDeg, -360, 360, 0),
    direction: raw?.direction === -1 ? -1 : 1,
    amplitudeDeg: clamp(raw?.amplitudeDeg, 0, maxAmpDeg, defaultAmpDeg),
    amplitudeX: clamp(raw?.amplitudeX, -1.5, 1.5, kind === "drift" ? 0.25 : 0),
    amplitudeY: clamp(raw?.amplitudeY, -1.5, 1.5, kind === "bob" ? 0.015 : 0),
    scaleMin,
    scaleMax,
    opacityMin,
    opacityMax,
    runningSpeedMultiplier: clamp(raw?.runningSpeedMultiplier, 0.25, 6, 1),
    runningBoostPerTask: clamp(raw?.runningBoostPerTask, 0, 2, 0),
    syncGroup,
    reducedMotion,
  };
}

/** Resolves raw manifest `sceneLayers` into clamped runtime layers backed by loaded Blob URLs. */
export function resolveSceneLayers(
  rawLayers: readonly SkinSceneLayer[] | null | undefined,
  urlMap?: ReadonlyMap<string, string>,
): ResolvedSceneLayer[] {
  if (!rawLayers || rawLayers.length === 0 || !urlMap) return [];
  const resolved: ResolvedSceneLayer[] = [];
  for (let i = 0; i < rawLayers.length; i += 1) {
    if (resolved.length >= MAX_SCENE_LAYERS) break;
    const item = rawLayers[i];
    if (!item || typeof item.asset !== "string") continue;
    const normalizedPath = normalizeSafeAssetPath(item.asset);
    if (!normalizedPath || !SCENE_LAYER_ASSET_EXT_RE.test(normalizedPath)) {
      continue;
    }
    const assetUrl = urlMap.get(normalizedPath);
    if (!assetUrl) continue;
    if (
      typeof item.x !== "number" ||
      !Number.isFinite(item.x) ||
      typeof item.y !== "number" ||
      !Number.isFinite(item.y) ||
      typeof item.width !== "number" ||
      !Number.isFinite(item.width)
    ) {
      continue;
    }
    if (
      item.blendMode !== undefined &&
      !VALID_BLEND_MODES.has(item.blendMode)
    ) {
      continue;
    }
    if (
      item.theme !== undefined &&
      item.theme !== null &&
      !VALID_THEMES.has(item.theme)
    ) {
      continue;
    }
    if (
      item.motion &&
      item.motion.kind !== undefined &&
      !VALID_MOTION_KINDS.has(item.motion.kind)
    ) {
      continue;
    }
    if (
      item.motion &&
      item.motion.reducedMotion !== undefined &&
      !VALID_REDUCED_MODES.has(item.motion.reducedMotion)
    ) {
      continue;
    }

    const rawClip = Array.isArray(item.clipPolygon) ? item.clipPolygon : [];
    const clipPolygon: Array<readonly [number, number]> = [];
    if (rawClip.length >= 3 && rawClip.length <= MAX_SCENE_LAYER_CLIP_POINTS) {
      let clipValid = true;
      for (const pt of rawClip) {
        if (
          !Array.isArray(pt) ||
          pt.length !== 2 ||
          typeof pt[0] !== "number" ||
          typeof pt[1] !== "number" ||
          !Number.isFinite(pt[0]) ||
          !Number.isFinite(pt[1])
        ) {
          clipValid = false;
          break;
        }
        clipPolygon.push([
          clamp(pt[0], -0.2, 1.2, 0),
          clamp(pt[1], -0.2, 1.2, 0),
        ]);
      }
      if (!clipValid) clipPolygon.length = 0;
    }

    const cleanId =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id.trim().slice(0, 48)
        : null;

    resolved.push({
      key: cleanId ? `${cleanId}-${i}` : `layer-${i}`,
      id: cleanId,
      asset: normalizedPath,
      assetUrl,
      x: clamp(item.x, -0.5, 1.5, 0.5),
      y: clamp(item.y, -0.5, 1.5, 0.5),
      width: clamp(item.width, 0.005, 2.5, 0.2),
      height:
        typeof item.height === "number" && Number.isFinite(item.height)
          ? clamp(item.height, 0.005, 2.5, 0.2)
          : null,
      originX: clamp(item.originX, 0, 1, 0.5),
      originY: clamp(item.originY, 0, 1, 0.5),
      opacity: clamp(item.opacity, 0, 1, 1),
      blendMode: item.blendMode ?? "normal",
      blurPx: clamp(item.blurPx, 0, 24, 0),
      zIndex: Math.round(clamp(item.zIndex, -5, 20, 0)),
      clipPolygon,
      theme: item.theme ?? null,
      motion: resolveSceneLayerMotion(item.motion),
    });
  }
  return resolved;
}

/** Converts a protocol blend mode enum to its standard CSS `mix-blend-mode` value. */
export function blendModeToCss(
  mode: SkinSceneLayerBlendMode,
):
  | "normal"
  | "screen"
  | "multiply"
  | "overlay"
  | "soft-light"
  | "lighten"
  | "darken" {
  return mode === "softLight" ? "soft-light" : mode;
}

/** Formats normalized stage-space vertices (`0..1`) into a CSS `polygon(...)` clip-path. */
export function formatClipPolygon(
  points: ReadonlyArray<readonly [number, number]>,
): string | undefined {
  if (points.length < 3) return undefined;
  return `polygon(${points
    .map(
      ([px, py]) =>
        `${(px * 100).toFixed(3).replace(/\.?0+$/, "")}% ${(py * 100).toFixed(3).replace(/\.?0+$/, "")}%`,
    )
    .join(", ")})`;
}

/** Computes live WAAPI `playbackRate` given the number of currently running/starting tasks. */
export function computeLayerPlaybackRate(
  motion: Pick<
    ResolvedSceneLayerMotion,
    "runningSpeedMultiplier" | "runningBoostPerTask"
  >,
  runningTaskCount: number,
): number {
  if (runningTaskCount <= 0) return 1;
  const raw =
    motion.runningSpeedMultiplier +
    Math.max(0, runningTaskCount - 1) * motion.runningBoostPerTask;
  return clamp(raw, 0.25, 6, 1);
}

/** Returns `true` when this layer's animation keyframes depend on stage pixel dimensions. */
export function motionUsesStageSize(kind: SkinSceneLayerMotionKind): boolean {
  return kind === "bob" || kind === "drift" || kind === "orbit";
}

function fmt(num: number): string {
  return Number.isFinite(num) ? num.toFixed(3).replace(/\.?0+$/, "") : "0";
}

/**
 * Generates GPU-compositable Web Animations API keyframes for a declarative [`ResolvedSceneLayerMotion`].
 * Returns `null` for static (`none`) layers.
 */
export function buildSceneLayerKeyframes(
  motion: ResolvedSceneLayerMotion,
  stageWidth: number,
  stageHeight: number,
  steps = 24,
): Keyframe[] | null {
  const { kind, restDeg, direction, amplitudeDeg, amplitudeX, amplitudeY } =
    motion;
  if (kind === "none") return null;

  const safeW = Math.max(1, stageWidth);
  const safeH = Math.max(1, stageHeight);

  if (kind === "rotate") {
    if (amplitudeDeg <= 0.001) {
      return [
        { offset: 0, transform: `rotate(${fmt(restDeg)}deg)` },
        {
          offset: 1,
          transform: `rotate(${fmt(restDeg + direction * 360)}deg)`,
        },
      ];
    }
    return Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps;
      const deg =
        restDeg +
        direction * 360 * t -
        amplitudeDeg * Math.sin(2 * Math.PI * t);
      return {
        offset: t,
        transform: `rotate(${fmt(deg)}deg)`,
      };
    });
  }

  if (kind === "sway") {
    return Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps;
      const deg =
        restDeg + direction * amplitudeDeg * Math.sin(2 * Math.PI * t);
      return {
        offset: t,
        transform: `rotate(${fmt(deg)}deg)`,
      };
    });
  }

  if (kind === "bob") {
    const dxPx = amplitudeX * safeW * direction;
    const dyPx = amplitudeY * safeH;
    return Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps;
      const angle = 2 * Math.PI * t;
      const tx = dxPx * Math.sin(angle);
      const ty = dyPx * Math.sin(angle);
      const deg =
        restDeg + direction * amplitudeDeg * Math.sin(angle + Math.PI / 2);
      const rot = Math.abs(deg) > 0.001 ? ` rotate(${fmt(deg)}deg)` : "";
      return {
        offset: t,
        transform: `translate3d(${fmt(tx)}px, ${fmt(ty)}px, 0)${rot}`,
      };
    });
  }

  if (kind === "drift") {
    const dxPx = amplitudeX * safeW * direction;
    const dyPx = amplitudeY * safeH * direction;
    const rot = Math.abs(restDeg) > 0.001 ? ` rotate(${fmt(restDeg)}deg)` : "";
    const fadeEdges = motion.opacityMin < motion.opacityMax - 0.001;
    if (!fadeEdges) {
      return [
        {
          offset: 0,
          transform: `translate3d(${fmt(-dxPx)}px, ${fmt(-dyPx)}px, 0)${rot}`,
        },
        {
          offset: 1,
          transform: `translate3d(${fmt(dxPx)}px, ${fmt(dyPx)}px, 0)${rot}`,
        },
      ];
    }
    const lerp = (t: number) => -1 + 2 * t;
    return [
      {
        offset: 0,
        opacity: motion.opacityMin,
        transform: `translate3d(${fmt(dxPx * lerp(0))}px, ${fmt(dyPx * lerp(0))}px, 0)${rot}`,
      },
      {
        offset: 0.12,
        opacity: motion.opacityMax,
        transform: `translate3d(${fmt(dxPx * lerp(0.12))}px, ${fmt(dyPx * lerp(0.12))}px, 0)${rot}`,
      },
      {
        offset: 0.88,
        opacity: motion.opacityMax,
        transform: `translate3d(${fmt(dxPx * lerp(0.88))}px, ${fmt(dyPx * lerp(0.88))}px, 0)${rot}`,
      },
      {
        offset: 1,
        opacity: motion.opacityMin,
        transform: `translate3d(${fmt(dxPx * lerp(1))}px, ${fmt(dyPx * lerp(1))}px, 0)${rot}`,
      },
    ];
  }

  if (kind === "orbit") {
    const rxPx = amplitudeX * safeW;
    const ryPx = amplitudeY * safeH;
    const rot = Math.abs(restDeg) > 0.001 ? ` rotate(${fmt(restDeg)}deg)` : "";
    return Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps;
      const theta = 2 * Math.PI * t * direction;
      const tx = rxPx * Math.cos(theta);
      const ty = ryPx * Math.sin(theta);
      return {
        offset: t,
        transform: `translate3d(${fmt(tx)}px, ${fmt(ty)}px, 0)${rot}`,
      };
    });
  }

  // pulse
  const pulseSteps = 16;
  const rot = Math.abs(restDeg) > 0.001 ? ` rotate(${fmt(restDeg)}deg)` : "";
  return Array.from({ length: pulseSteps + 1 }, (_, i) => {
    const t = i / pulseSteps;
    const wave = (1 - Math.cos(2 * Math.PI * t)) / 2;
    const scale = motion.scaleMin + (motion.scaleMax - motion.scaleMin) * wave;
    const opacity =
      motion.opacityMin + (motion.opacityMax - motion.opacityMin) * wave;
    return {
      offset: t,
      opacity: Number(opacity.toFixed(3)),
      transform: `scale(${fmt(scale)})${rot}`,
    };
  });
}

export interface SceneLayersJsonValidation {
  layers: SkinSceneLayer[];
  error: string | null;
}

/**
 * Validates a JSON array of [`SkinSceneLayer`] definitions in Skin Studio so authors
 * get immediate syntax & schema feedback before saving.
 */
export function validateSceneLayersJson(
  rawJson: string,
  availableAssets?: ReadonlySet<string>,
): SceneLayersJsonValidation {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { layers: [], error: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      layers: [],
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
  if (!Array.isArray(parsed)) {
    return { layers: [], error: "sceneLayers must be a JSON array." };
  }
  if (parsed.length > MAX_SCENE_LAYERS) {
    return {
      layers: [],
      error: `At most ${MAX_SCENE_LAYERS} sceneLayers are allowed.`,
    };
  }
  const out: SkinSceneLayer[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { layers: [], error: `sceneLayers[${i}] must be an object.` };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.asset !== "string") {
      return {
        layers: [],
        error: `sceneLayers[${i}].asset must be a string path under assets/.`,
      };
    }
    const norm = normalizeSafeAssetPath(rec.asset);
    if (!norm || !SCENE_LAYER_ASSET_EXT_RE.test(norm)) {
      return {
        layers: [],
        error: `sceneLayers[${i}].asset must be a raster image or .svg under assets/.`,
      };
    }
    if (availableAssets && !availableAssets.has(norm)) {
      return {
        layers: [],
        error: `sceneLayers[${i}].asset '${norm}' is not present in skin assets.`,
      };
    }
    for (const [key, min, max] of [
      ["x", -0.5, 1.5],
      ["y", -0.5, 1.5],
      ["width", 0.005, 2.5],
    ] as const) {
      const val = rec[key];
      if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        val < min ||
        val > max
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].${key} must be a number in [${min}, ${max}].`,
        };
      }
    }
    if (rec.id !== undefined && rec.id !== null) {
      if (
        typeof rec.id !== "string" ||
        rec.id.includes("\0") ||
        rec.id.trim().length > 48
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].id must be a string up to 48 characters.`,
        };
      }
    }
    for (const [key, min, max] of [
      ["height", 0.005, 2.5],
      ["originX", 0, 1],
      ["originY", 0, 1],
      ["opacity", 0, 1],
      ["blurPx", 0, 24],
    ] as const) {
      const val = rec[key];
      if (val !== undefined && val !== null) {
        if (
          typeof val !== "number" ||
          !Number.isFinite(val) ||
          val < min ||
          val > max
        ) {
          return {
            layers: [],
            error: `sceneLayers[${i}].${key} must be a number in [${min}, ${max}].`,
          };
        }
      }
    }
    if (rec.zIndex !== undefined && rec.zIndex !== null) {
      if (
        typeof rec.zIndex !== "number" ||
        !Number.isInteger(rec.zIndex) ||
        rec.zIndex < -5 ||
        rec.zIndex > 20
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].zIndex must be an integer in [-5, 20].`,
        };
      }
    }
    if (rec.clipPolygon !== undefined) {
      if (!Array.isArray(rec.clipPolygon)) {
        return {
          layers: [],
          error: `sceneLayers[${i}].clipPolygon must be an array of [x, y] points (omit instead of null).`,
        };
      }
      if (
        rec.clipPolygon.length > 0 &&
        (rec.clipPolygon.length < 3 ||
          rec.clipPolygon.length > MAX_SCENE_LAYER_CLIP_POINTS)
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].clipPolygon must have 3..=${MAX_SCENE_LAYER_CLIP_POINTS} [x, y] points.`,
        };
      }
      for (let ptIdx = 0; ptIdx < rec.clipPolygon.length; ptIdx += 1) {
        const pt = rec.clipPolygon[ptIdx];
        if (
          !Array.isArray(pt) ||
          pt.length !== 2 ||
          typeof pt[0] !== "number" ||
          typeof pt[1] !== "number" ||
          !Number.isFinite(pt[0]) ||
          !Number.isFinite(pt[1]) ||
          pt[0] < -0.2 ||
          pt[0] > 1.2 ||
          pt[1] < -0.2 ||
          pt[1] > 1.2
        ) {
          return {
            layers: [],
            error: `sceneLayers[${i}].clipPolygon[${ptIdx}] must be [x, y] numbers in [-0.2, 1.2].`,
          };
        }
      }
    }
    if (rec.blendMode !== undefined) {
      if (
        typeof rec.blendMode !== "string" ||
        !VALID_BLEND_MODES.has(rec.blendMode as SkinSceneLayerBlendMode)
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].blendMode is unsupported (omit instead of null).`,
        };
      }
    }
    if (rec.theme !== undefined && rec.theme !== null) {
      if (
        typeof rec.theme !== "string" ||
        !VALID_THEMES.has(rec.theme as SkinSceneLayerTheme)
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].theme must be "dark" or "light".`,
        };
      }
    }
    if (rec.motion !== undefined && rec.motion !== null) {
      if (typeof rec.motion !== "object" || Array.isArray(rec.motion)) {
        return {
          layers: [],
          error: `sceneLayers[${i}].motion must be an object.`,
        };
      }
      const motionRec = rec.motion as Record<string, unknown>;
      let motionKind: SkinSceneLayerMotionKind = "none";
      if (motionRec.kind !== undefined) {
        if (
          typeof motionRec.kind !== "string" ||
          !VALID_MOTION_KINDS.has(motionRec.kind as SkinSceneLayerMotionKind)
        ) {
          return {
            layers: [],
            error: `sceneLayers[${i}].motion.kind is unsupported (omit instead of null).`,
          };
        }
        motionKind = motionRec.kind as SkinSceneLayerMotionKind;
      }
      if (motionRec.periodMs !== undefined && motionRec.periodMs !== null) {
        if (
          typeof motionRec.periodMs !== "number" ||
          !Number.isInteger(motionRec.periodMs) ||
          motionRec.periodMs < 500 ||
          motionRec.periodMs > 120_000
        ) {
          return {
            layers: [],
            error: `sceneLayers[${i}].motion.periodMs must be an integer in [500, 120000].`,
          };
        }
      }
      if (
        motionRec.direction !== undefined &&
        motionRec.direction !== null &&
        motionRec.direction !== 1 &&
        motionRec.direction !== -1
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].motion.direction must be 1 or -1.`,
        };
      }
      const maxAmpDeg = motionKind === "rotate" ? 30 : 180;
      for (const [mKey, min, max] of [
        ["phase", 0, 1],
        ["restDeg", -360, 360],
        ["amplitudeDeg", 0, maxAmpDeg],
        ["amplitudeX", -1.5, 1.5],
        ["amplitudeY", -1.5, 1.5],
        ["scaleMin", 0.2, 3],
        ["scaleMax", 0.2, 3],
        ["opacityMin", 0, 1],
        ["opacityMax", 0, 1],
        ["runningSpeedMultiplier", 0.25, 6],
        ["runningBoostPerTask", 0, 2],
      ] as const) {
        const val = motionRec[mKey];
        if (val !== undefined && val !== null) {
          if (
            typeof val !== "number" ||
            !Number.isFinite(val) ||
            val < min ||
            val > max
          ) {
            return {
              layers: [],
              error: `sceneLayers[${i}].motion.${mKey} must be a number in [${min}, ${max}].`,
            };
          }
        }
      }
      if (
        typeof motionRec.scaleMin === "number" &&
        typeof motionRec.scaleMax === "number" &&
        motionRec.scaleMin > motionRec.scaleMax
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].motion.scaleMin must not exceed scaleMax.`,
        };
      }
      if (
        typeof motionRec.opacityMin === "number" &&
        typeof motionRec.opacityMax === "number" &&
        motionRec.opacityMin > motionRec.opacityMax
      ) {
        return {
          layers: [],
          error: `sceneLayers[${i}].motion.opacityMin must not exceed opacityMax.`,
        };
      }
      if (motionRec.syncGroup !== undefined && motionRec.syncGroup !== null) {
        if (typeof motionRec.syncGroup !== "string") {
          return {
            layers: [],
            error: `sceneLayers[${i}].motion.syncGroup must be a string.`,
          };
        }
        const trimmedGroup = motionRec.syncGroup.trim();
        if (trimmedGroup && !SYNC_GROUP_RE.test(trimmedGroup)) {
          return {
            layers: [],
            error: `sceneLayers[${i}].motion.syncGroup must match [a-zA-Z0-9_-]{1,40}.`,
          };
        }
      }
      if (motionRec.reducedMotion !== undefined) {
        if (
          typeof motionRec.reducedMotion !== "string" ||
          !VALID_REDUCED_MODES.has(
            motionRec.reducedMotion as SkinSceneLayerReducedMotion,
          )
        ) {
          return {
            layers: [],
            error: `sceneLayers[${i}].motion.reducedMotion must be "freeze" or "hide" (omit instead of null).`,
          };
        }
      }
    }
    out.push({
      ...(rec as unknown as SkinSceneLayer),
      asset: norm,
    });
  }
  return { layers: out, error: null };
}
