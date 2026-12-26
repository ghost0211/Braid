import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { reportError } from "./actions";

/** Fill the native traffic-light inset only while macOS hides the title bar. */
export function MacFullscreenControls() {
  const tr = useT();
  const [fullscreen, setFullscreen] = useState(false);
  const minimizeUntil = useRef(0);

  useEffect(() => {
    const win = getCurrentWindow();
    let disposed = false;
    let revision = 0;
    const sync = async () => {
      if (disposed) return;
      const current = ++revision;
      const next = await win.isFullscreen().catch(() => undefined);
      if (disposed || current !== revision || next === undefined) return;
      setFullscreen(next);
      // AppKit cannot miniaturize a fullscreen window. Wait for the native
      // exit notification, even when the restored window is the same width.
      if (!next && minimizeUntil.current) {
        const deadline = minimizeUntil.current;
        minimizeUntil.current = 0;
        if (performance.now() < deadline)
          await win.minimize().catch(reportError);
      }
    };

    let unlisten: (() => void) | undefined;
    void win
      .onResized(sync)
      .then((stop) => {
        if (disposed) stop();
        else {
          unlisten = stop;
          void sync();
        }
      })
      .catch(reportError);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  if (!fullscreen) return null;

  function exitFullscreen(minimize: boolean) {
    // An interrupted transition must not minimize a later, unrelated resize.
    minimizeUntil.current = minimize ? performance.now() + 5000 : 0;
    void getCurrentWindow()
      .setFullscreen(false)
      .catch((error) => {
        minimizeUntil.current = 0;
        reportError(error);
      });
  }

  return (
    <fieldset
      className="mac-fullscreen-controls"
      aria-label={tr("titlebar.windowControls")}
      data-tauri-drag-region="false"
    >
      <button
        type="button"
        aria-label={tr("titlebar.close")}
        onClick={() => {
          minimizeUntil.current = 0;
          void getCurrentWindow().close().catch(reportError);
        }}
      >
        <svg className="mac-close" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M4 4l6 6M4 10l6-6" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={tr("titlebar.minimize")}
        onClick={() => exitFullscreen(true)}
      >
        <svg className="mac-minimize" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M3 7h8" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={tr("titlebar.exitFullscreen")}
        onClick={() => exitFullscreen(false)}
      >
        <svg className="mac-zoom" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M6.5 6.5h-4l4-4zM7.5 7.5h4l-4 4z" fill="currentColor" />
        </svg>
      </button>
    </fieldset>
  );
}
