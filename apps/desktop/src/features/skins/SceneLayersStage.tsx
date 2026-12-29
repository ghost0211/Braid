import type { CSSProperties } from "react";
import { memo, useEffect, useRef } from "react";
import type { CoverLayoutRect } from "./SkinDynamicBackdrop";
import {
  blendModeToCss,
  buildSceneLayerKeyframes,
  computeLayerPlaybackRate,
  formatClipPolygon,
  motionUsesStageSize,
  type ResolvedSceneLayer,
} from "./scene-layers";

export interface SceneLayersStageProps {
  layers: readonly ResolvedSceneLayer[];
  stage: CoverLayoutRect;
  paused: boolean;
  reducedMotion: boolean;
  runningTaskCount: number;
  effectiveTheme: "dark" | "light";
}

interface SceneLayerItemProps {
  layer: ResolvedSceneLayer;
  stageWidth: number;
  stageHeight: number;
  paused: boolean;
  reducedMotion: boolean;
  runningTaskCount: number;
  syncEpochs: Map<string, number>;
}

const SceneLayerItem = memo(function SceneLayerItem({
  layer,
  stageWidth,
  stageHeight,
  paused,
  reducedMotion,
  runningTaskCount,
  syncEpochs,
}: SceneLayerItemProps) {
  const moverRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<Animation | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  const lastMotionSigRef = useRef<string | null>(null);
  const motionRef = useRef(layer.motion);
  motionRef.current = layer.motion;
  const latestRef = useRef({ paused, runningTaskCount });
  latestRef.current = { paused, runningTaskCount };

  const usesStage = motionUsesStageSize(layer.motion.kind);
  const animStageW = usesStage ? Math.round(stageWidth) : 0;
  const animStageH = usesStage ? Math.round(stageHeight) : 0;

  // Value-based signature so theme switches or parent re-renders do not jump or
  // recreate running WAAPI timelines when the motion track itself is unchanged (I14).
  const motionSignature = [
    layer.motion.kind,
    layer.motion.periodMs,
    layer.motion.phase,
    layer.motion.restDeg,
    layer.motion.direction,
    layer.motion.amplitudeDeg,
    layer.motion.amplitudeX,
    layer.motion.amplitudeY,
    layer.motion.scaleMin,
    layer.motion.scaleMax,
    layer.motion.opacityMin,
    layer.motion.opacityMax,
    layer.motion.syncGroup ?? "",
  ].join(":");

  useEffect(() => {
    const el = moverRef.current;
    const motion = motionRef.current;
    const motionChanged = lastMotionSigRef.current !== motionSignature;
    if (motionChanged) {
      lastTimeRef.current = null;
      lastMotionSigRef.current = motionSignature;
    }

    if (
      !el ||
      reducedMotion ||
      motion.kind === "none" ||
      typeof el.animate !== "function"
    ) {
      return undefined;
    }

    const keyframes = buildSceneLayerKeyframes(
      motion,
      animStageW || 1280,
      animStageH || 720,
    );
    if (!keyframes) return undefined;

    const delayMs = motion.phase > 0 ? -(motion.phase * motion.periodMs) : 0;
    const animation = el.animate(keyframes, {
      duration: motion.periodMs,
      delay: delayMs,
      iterations: Number.POSITIVE_INFINITY,
      easing: "linear",
    });

    const syncGroup = motion.syncGroup;
    if (syncGroup) {
      const now = document.timeline?.currentTime;
      if (typeof now === "number") {
        let epoch = syncEpochs.get(syncGroup);
        if (epoch === undefined) {
          epoch = now;
          syncEpochs.set(syncGroup, epoch);
        }
        animation.startTime = epoch;
      }
    } else if (!motionChanged && lastTimeRef.current !== null) {
      // Inherit timeline position when recreating keyframes on stage resize.
      animation.currentTime = lastTimeRef.current;
    }

    const initialRate = computeLayerPlaybackRate(
      motion,
      latestRef.current.runningTaskCount,
    );
    animation.playbackRate = initialRate;
    if (latestRef.current.paused) {
      animation.pause();
    }
    animRef.current = animation;
    return () => {
      const currentTime = animation.currentTime;
      if (typeof currentTime === "number" && Number.isFinite(currentTime)) {
        lastTimeRef.current = currentTime;
      }
      animation.cancel();
      if (animRef.current === animation) {
        animRef.current = null;
      }
    };
  }, [motionSignature, animStageW, animStageH, reducedMotion, syncEpochs]);

  useEffect(() => {
    const animation = animRef.current;
    if (!animation) return;
    if (paused) animation.pause();
    else animation.play();
  }, [paused]);

  const speedMultiplier = layer.motion.runningSpeedMultiplier;
  const boostPerTask = layer.motion.runningBoostPerTask;
  useEffect(() => {
    const animation = animRef.current;
    if (!animation) return;
    const rate = computeLayerPlaybackRate(
      {
        runningSpeedMultiplier: speedMultiplier,
        runningBoostPerTask: boostPerTask,
      },
      runningTaskCount,
    );
    if (typeof animation.updatePlaybackRate === "function") {
      animation.updatePlaybackRate(rate);
    } else {
      animation.playbackRate = rate;
    }
  }, [speedMultiplier, boostPerTask, runningTaskCount]);

  const clipPath = formatClipPolygon(layer.clipPolygon);
  const blendMode = blendModeToCss(layer.blendMode);
  const restTransform =
    Math.abs(layer.motion.restDeg) > 0.001
      ? `rotate(${layer.motion.restDeg}deg)`
      : undefined;

  // Never emit inline `zIndex` here: `.skin-dynamic-backdrop` intentionally omits a
  // stacking context so `mix-blend-mode` composites against `.app-shell::before`, so
  // inline `zIndex` would penetrate `.shell-body` / `.titlebar` (B9). Stacking order
  // is enforced purely by DOM order (sorted ascending by `layer.zIndex` below).
  // Place base `layer.opacity` on the outer anchor so WAAPI `pulse`/`drift` opacity
  // keyframes on `.skin-scene-layer-mover` multiply cleanly instead of overwriting it (I14).
  const anchorStyle: CSSProperties = {
    left: `${layer.x * 100}%`,
    top: `${layer.y * 100}%`,
    width: `${layer.width * 100}%`,
    height: layer.height !== null ? `${layer.height * 100}%` : undefined,
    transform: `translate3d(${-layer.originX * 100}%, ${-layer.originY * 100}%, 0)`,
    opacity: layer.opacity < 0.999 ? layer.opacity : undefined,
    ...(clipPath
      ? {}
      : {
          mixBlendMode: blendMode !== "normal" ? blendMode : undefined,
        }),
  };

  const moverStyle: CSSProperties = {
    transformOrigin: `${layer.originX * 100}% ${layer.originY * 100}%`,
    transform: restTransform,
    filter: layer.blurPx > 0 ? `blur(${layer.blurPx}px)` : undefined,
  };

  const anchorNode = (
    <div
      className="skin-scene-layer skin-scene-layer-anchor"
      data-testid="skin-scene-layer"
      data-layer-id={layer.id ?? undefined}
      data-layer-motion={layer.motion.kind}
      data-layer-sync-group={layer.motion.syncGroup ?? undefined}
      data-fixed-height={layer.height !== null ? "true" : undefined}
      style={anchorStyle}
    >
      <div ref={moverRef} className="skin-scene-layer-mover" style={moverStyle}>
        <img
          src={layer.assetUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding="async"
          className="skin-scene-layer-media"
        />
      </div>
    </div>
  );

  if (clipPath) {
    return (
      <div
        className="skin-scene-layer-clip"
        data-testid="skin-scene-layer-clip"
        style={{
          clipPath,
          mixBlendMode: blendMode !== "normal" ? blendMode : undefined,
        }}
      >
        {anchorNode}
      </div>
    );
  }

  return anchorNode;
});

/**
 * Renders declarative GPU-composited `background.sceneLayers` inside the cover-locked
 * wallpaper stage, with zero script execution, shared `syncGroup` timelines, and live
 * running-session playback speed reactivity.
 */
export function SceneLayersStage({
  layers,
  stage,
  paused,
  reducedMotion,
  runningTaskCount,
  effectiveTheme,
}: SceneLayersStageProps) {
  const syncEpochsRef = useRef<Map<string, number>>(new Map());

  // Reset shared sync epochs whenever the layer list itself changes (e.g. skin switch).
  const layerSignature = layers.map((l) => `${l.key}:${l.assetUrl}`).join("|");
  const prevSigRef = useRef(layerSignature);
  if (prevSigRef.current !== layerSignature) {
    syncEpochsRef.current.clear();
    prevSigRef.current = layerSignature;
  }

  const visibleLayers = layers
    .filter((layer) => {
      if (layer.theme && layer.theme !== effectiveTheme) return false;
      if (reducedMotion && layer.motion.reducedMotion === "hide") return false;
      return true;
    })
    .sort((a, b) => a.zIndex - b.zIndex);

  if (visibleLayers.length === 0) return null;

  return (
    <>
      {visibleLayers.map((layer) => (
        <SceneLayerItem
          key={layer.key}
          layer={layer}
          stageWidth={stage.width}
          stageHeight={stage.height}
          paused={paused}
          reducedMotion={reducedMotion}
          runningTaskCount={runningTaskCount}
          syncEpochs={syncEpochsRef.current}
        />
      ))}
    </>
  );
}
