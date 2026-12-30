import { type ReactNode, useEffect, useRef } from "react";
import type { ResolvedVideoBackdrop } from "./runtime";

export interface SkinVideoBackdropProps {
  video: ResolvedVideoBackdrop;
  focused: boolean;
  reducedMotion: boolean;
  onAspectRatioDetected?: (ratio: number) => void;
  /** Layers that belong to the wallpaper, such as live windmill sails. They share its opacity, blur and scrim. */
  children?: ReactNode;
}

/**
 * Controlled muted looping local video wallpaper layer.
 *
 * Power & accessibility guardrails:
 * - Always renders muted, looped, inline, Picture-in-Picture disabled.
 * - Immediately calls `video.pause()` on window blur / document hidden / `prefers-reduced-motion: reduce`.
 * - Displays `posterAsset` (or static first frame) under `prefers-reduced-motion: reduce`.
 * - Inherits `--skin-bg-app-opacity`, `--skin-bg-app-blur`, and `.app-shell::after` scrim tuning live.
 */
export function SkinVideoBackdrop({
  video,
  focused,
  reducedMotion,
  onAspectRatioDetected,
  children,
}: SkinVideoBackdropProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shouldPause = reducedMotion || !focused;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    el.muted = true;
    el.defaultMuted = true;
    el.loop = true;
    el.playsInline = true;

    if (shouldPause) {
      try {
        el.pause();
        if (reducedMotion && el.readyState >= 1 && el.currentTime > 0) {
          el.currentTime = 0;
        }
      } catch {
        /* Ignore media element pause errors in headless/jsdom environments. */
      }
    } else {
      try {
        const result = el.play();
        if (result && typeof result.catch === "function") {
          result.catch(() => undefined);
        }
      } catch {
        /* Ignore autoplay rejection cleanly without unhandled promise rejections. */
      }
    }
    return undefined;
  }, [shouldPause, reducedMotion]);

  useEffect(() => {
    return () => {
      const el = videoRef.current;
      if (!el) return;
      try {
        el.pause();
      } catch {
        /* Ignore teardown pause errors. */
      }
    };
  }, []);

  const objectFit = video.fit === "contain" ? "contain" : "cover";

  return (
    <div
      className="skin-video-backdrop"
      data-testid="skin-video-backdrop"
      data-fit={video.fit}
      data-paused={shouldPause ? "true" : undefined}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      aria-hidden="true"
    >
      <div className="skin-video-media">
        <video
          ref={videoRef}
          className="skin-video-element"
          data-testid="skin-video-element"
          src={video.srcUrl}
          poster={video.posterUrl ?? undefined}
          autoPlay={!shouldPause}
          loop
          muted
          playsInline
          disablePictureInPicture
          preload="auto"
          aria-hidden="true"
          tabIndex={-1}
          style={{
            objectFit,
            objectPosition: video.position,
          }}
          onLoadedMetadata={(event) => {
            const el = event.currentTarget;
            if (el.videoWidth > 0 && el.videoHeight > 0) {
              onAspectRatioDetected?.(el.videoWidth / el.videoHeight);
            }
          }}
        />
        {reducedMotion && video.posterUrl && (
          <img
            src={video.posterUrl}
            alt=""
            aria-hidden="true"
            className="skin-video-poster"
            data-testid="skin-video-poster"
            style={{
              objectFit,
              objectPosition: video.position,
            }}
          />
        )}
        {children}
      </div>
    </div>
  );
}
