import { useEffect, useRef } from "react";
import type { CoverLayoutRect } from "./SkinDynamicBackdrop";
import {
  canvasPixels,
  paintHub,
  paintRotor,
  paintShadow,
  placeWindmill,
  SAIL_PERIOD_MS,
  SAIL_REST_DEG,
  sailKeyframes,
} from "./windmill";

export interface WindmillSailsProps {
  /** Cover-fitted wallpaper rectangle in the backdrop's pixel space. */
  stage: CoverLayoutRect;
  paused: boolean;
  reducedMotion: boolean;
  speed: number;
}

const rest = `rotate(${SAIL_REST_DEG}deg)`;

/**
 * Windmill sails and their wall shadow, painted once and turned by the
 * compositor at the display refresh rate. Stops on blur and stays at rest
 * under reduced motion.
 */
export function WindmillSails({
  stage,
  paused,
  reducedMotion,
  speed,
}: WindmillSailsProps) {
  const rotorRef = useRef<HTMLCanvasElement>(null);
  const shadowRef = useRef<HTMLCanvasElement>(null);
  const hubRef = useRef<HTMLCanvasElement>(null);
  const animations = useRef<Animation[]>([]);
  const latest = useRef({ paused, speed });
  latest.current = { paused, speed };

  const place = placeWindmill(stage);
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const rotorPx = canvasPixels(place.rotor.size, dpr);
  const shadowPx = canvasPixels(place.shadow.size, dpr);
  const hubPx = canvasPixels(place.hub.size, dpr);

  useEffect(() => {
    if (rotorRef.current) paintRotor(rotorRef.current, rotorPx);
  }, [rotorPx]);
  useEffect(() => {
    if (shadowRef.current) paintShadow(shadowRef.current, shadowPx);
  }, [shadowPx]);
  useEffect(() => {
    if (hubRef.current) paintHub(hubRef.current, hubPx);
  }, [hubPx]);

  useEffect(() => {
    const targets = [rotorRef.current, shadowRef.current].filter(
      (el): el is HTMLCanvasElement => Boolean(el),
    );
    if (reducedMotion || targets.some((el) => typeof el.animate !== "function"))
      return undefined;
    const frames = sailKeyframes();
    const created = targets.map((el) =>
      el.animate(frames, {
        duration: SAIL_PERIOD_MS,
        iterations: Number.POSITIVE_INFINITY,
        easing: "linear",
      }),
    );
    // Share one start time so the shadow never drifts from the sails.
    const start = document.timeline?.currentTime;
    for (const animation of created) {
      if (typeof start === "number") animation.startTime = start;
      animation.playbackRate = latest.current.speed;
      if (latest.current.paused) animation.pause();
    }
    animations.current = created;
    return () => {
      for (const animation of created) animation.cancel();
      animations.current = [];
    };
  }, [reducedMotion]);

  useEffect(() => {
    for (const animation of animations.current) {
      if (paused) animation.pause();
      else animation.play();
    }
  }, [paused]);

  useEffect(() => {
    for (const animation of animations.current) {
      if (typeof animation.updatePlaybackRate === "function")
        animation.updatePlaybackRate(speed);
      else animation.playbackRate = speed;
    }
  }, [speed]);

  const box = ({ left, top, size }: typeof place.rotor) => ({
    left: `${left}px`,
    top: `${top}px`,
    width: `${size}px`,
    height: `${size}px`,
  });

  return (
    <div
      className="skin-windmill"
      data-testid="skin-windmill"
      aria-hidden="true"
    >
      <div
        className="skin-windmill-shadow-clip"
        style={{ clipPath: place.towerClip }}
      >
        <canvas
          ref={shadowRef}
          className="skin-windmill-shadow"
          data-testid="skin-windmill-shadow"
          style={{ ...box(place.shadow), transform: rest }}
        />
      </div>
      <canvas
        ref={rotorRef}
        className="skin-windmill-rotor"
        data-testid="skin-windmill-rotor"
        style={{ ...box(place.rotor), transform: rest }}
      />
      <canvas
        ref={hubRef}
        className="skin-windmill-hub"
        style={box(place.hub)}
      />
    </div>
  );
}
