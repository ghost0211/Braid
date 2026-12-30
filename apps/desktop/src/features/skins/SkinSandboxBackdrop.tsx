import type { CSSProperties } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildHardenedSandboxWrapperSrcdoc,
  type ResolvedSceneSandbox,
  type SkinSandboxPointer,
  type SkinSandboxPointerMessage,
  type SkinSandboxStateMessage,
  sampleHostSandboxTokens,
} from "./scene-sandbox";

export interface SkinSandboxBackdropProps {
  sandbox: ResolvedSceneSandbox;
  skinId: string;
  skinRev?: number;
  effectiveTheme: "dark" | "light";
  paused: boolean;
  reducedMotion: boolean;
  focused: boolean;
  runningTaskCount: number;
  viewportWidth: number;
  viewportHeight: number;
}

const POINTER_INTERVAL_MS = 33;
const POINTER_STILL_MS = 1150;
const READY_THROTTLE_MS = 1000;
const MAX_READY_HANDSHAKES_PER_SRCDOC = 2;

/**
 * Zero-privilege sandboxed `<iframe>` procedural background renderer (contract v1.65).
 *
 * Isolation guarantees:
 * - Double-sandboxed `<iframe sandbox="allow-scripts">` containment: outer wrapper enforces
 *   `frame-src 'self' about:` so self-navigation (`location.href = "https://..."`) is blocked
 *   natively by CSP; inner frame enforces `default-src 'none'; connect-src 'none'; ...`.
 * - Non-interactive (`pointer-events: none` inlined, `tabIndex={-1}`, `aria-hidden="true"`).
 * - Host verifies `event.origin === "null"` + exact `contentWindow` source, rate-limits
 *   readiness handshakes, and tears down the frame immediately if a second `load` fires.
 */
export function SkinSandboxBackdrop(props: SkinSandboxBackdropProps) {
  // A hidden scene gets a fresh iframe when motion resumes. Keep the single-load
  // guard and message listeners tied to that iframe's lifetime.
  if (props.reducedMotion && props.sandbox.reducedMotion === "hide")
    return null;
  return <MountedSandboxBackdrop {...props} />;
}

function MountedSandboxBackdrop({
  sandbox,
  skinId,
  skinRev = 0,
  effectiveTheme,
  paused,
  reducedMotion,
  focused,
  runningTaskCount,
  viewportWidth,
  viewportHeight,
}: SkinSandboxBackdropProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pointerRef = useRef<SkinSandboxPointer | null>(null);
  const movedAtRef = useRef<number>(0);
  const loadCountRef = useRef<number>(0);
  const readyCountRef = useRef<number>(0);
  const lastReadyAtRef = useRef<number>(0);
  const [navEscaped, setNavEscaped] = useState(false);

  const srcDoc = useMemo(
    () => buildHardenedSandboxWrapperSrcdoc(sandbox.html),
    [sandbox.html],
  );

  // Reset per-srcDoc load/handshake counters when a new validated scene document is mounted.
  useEffect(() => {
    void srcDoc;
    loadCountRef.current = 0;
    readyCountRef.current = 0;
    lastReadyAtRef.current = 0;
    setNavEscaped(false);
  }, [srcDoc]);

  const buildStateMessage = useCallback((): SkinSandboxStateMessage => {
    void skinRev;
    const dpr =
      typeof window === "undefined"
        ? 1
        : Math.min(2, window.devicePixelRatio || 1);
    return {
      type: "braid:scene:state",
      theme: effectiveTheme,
      tokens: sampleHostSandboxTokens(),
      speed: sandbox.speed,
      intensity: sandbox.intensity,
      fpsCap: sandbox.fpsCap,
      paused,
      reducedMotion,
      focused,
      runningCount: runningTaskCount,
      pointer: sandbox.pointer ? pointerRef.current : null,
      viewport: {
        width: Math.max(1, Math.round(viewportWidth)),
        height: Math.max(1, Math.round(viewportHeight)),
        dpr,
      },
    };
  }, [
    skinRev,
    effectiveTheme,
    sandbox.speed,
    sandbox.intensity,
    sandbox.fpsCap,
    sandbox.pointer,
    paused,
    reducedMotion,
    focused,
    runningTaskCount,
    viewportWidth,
    viewportHeight,
  ]);

  const pushState = useCallback(() => {
    if (navEscaped) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(buildStateMessage(), "*");
    } catch {
      /* Ignore detached or closing iframe. */
    }
  }, [buildStateMessage, navEscaped]);

  const handleIframeLoad = useCallback(() => {
    loadCountRef.current += 1;
    if (loadCountRef.current > 1) {
      // A second `load` on the same `srcDoc` indicates an unexpected self-navigation attempt;
      // unmount immediately so the host never posts state to a navigated page (B11).
      setNavEscaped(true);
      return;
    }
    pushState();
  }, [pushState]);

  // Push updated visual state whenever theme, skin, color tokens (`skinRev`), pause/focus, running count, or viewport changes.
  useEffect(() => {
    void skinId;
    pushState();
  }, [skinId, pushState]);

  // Listen strictly for the opaque-origin (`"null"`) readiness handshake from our own sandbox iframe.
  useEffect(() => {
    if (typeof window === "undefined" || navEscaped) return undefined;
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === "null" &&
        event.source &&
        event.source === iframeRef.current?.contentWindow &&
        event.data &&
        typeof event.data === "object" &&
        (event.data as { type?: unknown }).type === "braid:scene:ready"
      ) {
        const now = performance.now();
        if (readyCountRef.current >= MAX_READY_HANDSHAKES_PER_SRCDOC) return;
        if (
          readyCountRef.current > 0 &&
          now - lastReadyAtRef.current < READY_THROTTLE_MS
        ) {
          return;
        }
        readyCountRef.current += 1;
        lastReadyAtRef.current = now;
        pushState();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [pushState, navEscaped]);

  // Throttled passive normalized pointer forwarding when enabled and active.
  useEffect(() => {
    if (typeof window === "undefined" || navEscaped) return undefined;
    const sendPointer = (pointer: SkinSandboxPointer | null) => {
      pointerRef.current = pointer;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const msg: SkinSandboxPointerMessage = {
        type: "braid:scene:pointer",
        pointer,
      };
      try {
        win.postMessage(msg, "*");
      } catch {
        /* Ignore detached iframe. */
      }
    };

    if (!sandbox.pointer || paused || !focused) {
      if (pointerRef.current !== null) sendPointer(null);
      return undefined;
    }

    let lastSent = 0;
    let stillTimer: number | null = null;

    const clearStillTimer = () => {
      if (stillTimer !== null) {
        window.clearTimeout(stillTimer);
        stillTimer = null;
      }
    };

    const onMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const iframe = iframeRef.current;
      if (!iframe) return;
      const rect = iframe.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.min(
        1,
        Math.max(0, (event.clientX - rect.left) / rect.width),
      );
      const y = Math.min(
        1,
        Math.max(0, (event.clientY - rect.top) / rect.height),
      );
      const now = performance.now();
      movedAtRef.current = now;
      const next: SkinSandboxPointer = { x, y, still: false };
      pointerRef.current = next;

      clearStillTimer();
      stillTimer = window.setTimeout(() => {
        if (
          pointerRef.current &&
          performance.now() - movedAtRef.current >= POINTER_STILL_MS - 20
        ) {
          sendPointer({ ...pointerRef.current, still: true });
        }
      }, POINTER_STILL_MS);

      if (now - lastSent >= POINTER_INTERVAL_MS) {
        lastSent = now;
        sendPointer(next);
      }
    };

    const onExit = (event: PointerEvent) => {
      if (!event.relatedTarget) {
        clearStillTimer();
        sendPointer(null);
      }
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerout", onExit);
    return () => {
      clearStillTimer();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerout", onExit);
    };
  }, [sandbox.pointer, paused, focused, navEscaped]);

  if (!srcDoc || navEscaped) return null;

  return (
    <iframe
      ref={iframeRef}
      className="skin-scene-sandbox"
      data-testid="skin-scene-sandbox"
      data-skin-sandbox-entry={sandbox.entry}
      title="Skin procedural background"
      aria-hidden="true"
      tabIndex={-1}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow=""
      srcDoc={srcDoc}
      onLoad={handleIframeLoad}
      style={
        {
          pointerEvents: "none",
          "--skin-sandbox-opacity": Math.sqrt(sandbox.intensity),
        } as CSSProperties
      }
    />
  );
}
