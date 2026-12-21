import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import { isMac } from "../../lib/platform";
import "@xterm/xterm/css/xterm.css";
import { useUiStore } from "../../stores/ui";
import { openWebLink } from "../preview/url";

export interface XtermCallbacks {
  onData(data: string): void;
  onResize(cols: number, rows: number): void;
}

/** A single xterm.js instance and its host element. */
export interface XtermHandle {
  readonly element: HTMLDivElement;
  write(data: string): void;
  clear(): void;
  fit(): void;
  focus(): void;
  applyTheme(): void;
  dispose(): void;
}

const FALLBACK_THEME = {
  background: "#121418",
  foreground: "#eceef1",
  cursor: "#6e8cff",
  selection: "#2c313c",
  tertiary: "#919aa8",
  secondary: "#aeb6c4",
  error: "#f04b4b",
  success: "#3fb950",
  warning: "#f5a524",
  accent: "#6e8cff",
  claude: "#d97757",
  cyan: "#22c1dc",
};

const FALLBACK_FONT = '"Cascadia Code", "JetBrains Mono", Consolas, monospace';

/**
 * Opens a terminal HTTP(S) link using the user's configured link-opening preference
 * (built-in Preview panel or system browser via the Tauri opener plugin).
 */
function openTerminalLink(event: MouseEvent, uri: string) {
  event.preventDefault();
  const openInPreview = useUiStore.getState().selectedTaskId
    ? (url: string) => useUiStore.getState().openRightPanel("preview", { url })
    : undefined;
  void openWebLink(uri, { openInPreview }).catch((error) => {
    console.error("Could not open terminal link", error);
  });
}

function token(
  style: CSSStyleDeclaration,
  name: string,
  fallback: string,
): string {
  return style.getPropertyValue(name).trim() || fallback;
}

/** Reads the terminal palette exclusively from `styles/tokens.css`. */
export function readTerminalTheme(): { theme: ITheme; fontFamily: string } {
  if (typeof document === "undefined") {
    return { theme: FALLBACK_THEME, fontFamily: FALLBACK_FONT };
  }
  const style = window.getComputedStyle(document.documentElement);
  const background = token(
    style,
    "--bg-code",
    token(style, "--bg-panel", FALLBACK_THEME.background),
  );
  const foreground = token(
    style,
    "--text-primary",
    token(style, "--text-code", FALLBACK_THEME.foreground),
  );
  const accent = token(style, "--accent", FALLBACK_THEME.accent);
  const tertiary = token(style, "--text-tertiary", FALLBACK_THEME.tertiary);
  const secondary = token(style, "--text-secondary", FALLBACK_THEME.secondary);
  const error = token(style, "--status-error", FALLBACK_THEME.error);
  const success = token(style, "--status-done", FALLBACK_THEME.success);
  const warning = token(style, "--status-approval", FALLBACK_THEME.warning);
  const claude = token(style, "--p-claude", FALLBACK_THEME.claude);
  const cyan = token(style, "--p-opencode", FALLBACK_THEME.cyan);

  return {
    fontFamily: token(style, "--font-mono", FALLBACK_FONT),
    theme: {
      background,
      foreground,
      cursor: accent,
      cursorAccent: background,
      selectionBackground: token(
        style,
        "--bg-selected",
        FALLBACK_THEME.selection,
      ),
      selectionInactiveBackground: token(
        style,
        "--bg-selected",
        FALLBACK_THEME.selection,
      ),
      black: tertiary,
      red: error,
      green: success,
      yellow: warning,
      blue: accent,
      magenta: claude,
      cyan,
      white: foreground,
      brightBlack: secondary,
      brightRed: error,
      brightGreen: success,
      brightYellow: warning,
      brightBlue: accent,
      brightMagenta: claude,
      brightCyan: cyan,
      brightWhite: foreground,
    },
  };
}

/**
 * Creates an xterm.js terminal. The host element is intentionally owned by
 * this handle rather than React so buffers survive panel/tab unmounts.
 */
export function createXterm(callbacks: XtermCallbacks): XtermHandle {
  const element = document.createElement("div");
  element.className = "terminal-xterm";

  const initial = readTerminalTheme();
  const terminal = new Terminal({
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: true,
    fontFamily: initial.fontFamily,
    fontSize: 13,
    lineHeight: 1.2,
    scrollback: 5000,
    theme: initial.theme,
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new WebLinksAddon(openTerminalLink));

  terminal.onData((data) => callbacks.onData(data));
  terminal.onResize(({ cols, rows }) => {
    if (cols > 0 && rows > 0) callbacks.onResize(cols, rows);
  });

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const key = event.key.toLowerCase();
    const copyShortcut = isMac
      ? event.metaKey && !event.altKey && key === "c"
      : (event.ctrlKey && !event.altKey && !event.metaKey && key === "c") ||
        (event.ctrlKey && event.shiftKey && key === "c");
    if (copyShortcut && terminal.hasSelection()) {
      void navigator.clipboard?.writeText(terminal.getSelection()).catch(() => {
        /* Clipboard access can be blocked by the host. */
      });
      return false;
    }
    return true;
  });

  terminal.open(element);

  const applyViewportBackground = () => {
    const viewport = element.querySelector<HTMLElement>(".xterm-viewport");
    if (viewport) {
      viewport.style.backgroundColor =
        terminal.options.theme?.background ?? "transparent";
    }
  };
  applyViewportBackground();

  const applyTheme = () => {
    const next = readTerminalTheme();
    terminal.options.theme = next.theme;
    terminal.options.fontFamily = next.fontFamily;
    applyViewportBackground();
  };

  const observer =
    typeof MutationObserver === "undefined"
      ? undefined
      : new MutationObserver(() => {
          applyTheme();
          void document.fonts?.ready?.then(applyTheme).catch(() => undefined);
        });
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-skin", "data-skin-rev"],
  });

  return {
    element,
    write: (data) => terminal.write(data),
    clear: () => terminal.clear(),
    fit: () => {
      const dimensions = fitAddon.proposeDimensions();
      if (
        dimensions &&
        Number.isFinite(dimensions.cols) &&
        Number.isFinite(dimensions.rows)
      ) {
        fitAddon.fit();
      }
    },
    focus: () => terminal.focus(),
    applyTheme,
    dispose: () => {
      observer?.disconnect();
      terminal.dispose();
      element.remove();
    },
  };
}
