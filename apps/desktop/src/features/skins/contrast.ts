import type { SkinContrastWarning, SkinVariants } from "@braid/protocol-ts";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 15 * 1024 * 1024;
export const MAX_FONT_BYTES = 10 * 1024 * 1024;
export const MAX_SVG_CSS_BYTES = 512 * 1024;
const MAX_EFFECTS_CSS_BYTES = 64 * 1024;

/** Public semantic skin hook classes permitted inside auto-applied `effects.css` (contract v1.63). */
export const ALLOWED_EFFECTS_CSS_HOOKS: readonly string[] = [
  ".ui-status",
  ".task-row-status-dot",
  ".task-row",
  ".task-row-title",
  ".task-row-agent",
  ".ui-provider-dot",
  ".skin-icon",
  ".skin-icon-svg",
  ".sidebar-project-row",
  ".sidebar-project-toggle",
  ".sidebar-scratch-header",
  ".sidebar-scratch-toggle",
  ".project-folder-icon",
  ".sidebar-running-badge",
  ".app-rail",
  ".app-rail-item",
  ".app-rail-badge",
  ".app-rail-logo",
  ".prompt-editor",
  ".prompt-editor-fx",
  ".prompt-send-btn",
  ".task-composer",
  ".skin-bg-layer",
  ".skin-motion-layer",
  ".skin-scene-layer",
  ".skin-scene-effect",
  ".msg-streaming",
  ".turn-running",
  ".conv-empty-emblem",
  ".new-task-emblem",
];

const FORBIDDEN_EFFECTS_SELECTOR_SUBSTRINGS = [
  ".ui-dialog",
  ".ui-menu",
  ".ui-popover",
  ".ui-overlay",
  ".ui-toast",
  ".settings-page",
  ".approval-",
];

const FORBIDDEN_EFFECTS_ELEMENTS = new Set([
  "html",
  "body",
  "head",
  "script",
  "style",
  "iframe",
  "dialog",
  "input",
  "textarea",
  "select",
]);

const ALLOWED_EFFECTS_SELECTOR_ATTRS = new Set([
  "data-status",
  "data-kind",
  "data-running",
  "data-active",
  "data-selected",
  "data-state",
  "data-theme",
  "data-custom-icon",
  "data-provider",
  "data-skin-icon",
  "data-focused",
  "data-disabled",
  "data-open",
  "data-expanded",
  "data-collapsed",
  "aria-selected",
  "aria-current",
  "aria-expanded",
  "aria-busy",
  "aria-pressed",
]);

const ALLOWED_SVG_STYLE_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "defs",
  "use",
  "symbol",
  "text",
  "tspan",
  "clippath",
  "mask",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
]);

const FORBIDDEN_EFFECTS_FUNCTIONAL_PSEUDOS = [
  ":not(",
  ":has(",
  ":is(",
  ":matches(",
  ":-webkit-any(",
  ":-moz-any(",
  ":global(",
  ":host(",
  ":host-context(",
] as const;

const FORBIDDEN_CSS_RESOURCE_FNS = [
  "image-set(",
  "-webkit-image-set(",
  "src(",
  "cross-fade(",
] as const;

const FORBIDDEN_CSS_PROTOCOLS = [
  "http://",
  "https://",
  "ws://",
  "wss://",
  "ftp://",
  "file://",
  "tauri://",
  "ipc://",
  "data:",
  "//",
] as const;

const ALLOWED_EFFECTS_PROPERTIES = new Set([
  "animation",
  "animation-name",
  "animation-duration",
  "animation-timing-function",
  "animation-delay",
  "animation-iteration-count",
  "animation-direction",
  "animation-fill-mode",
  "animation-play-state",
  "transition",
  "transition-property",
  "transition-duration",
  "transition-timing-function",
  "transition-delay",
  "transform",
  "transform-origin",
  "transform-style",
  "perspective",
  "will-change",
  "opacity",
  "color",
  "background",
  "background-color",
  "background-image",
  "background-position",
  "background-size",
  "background-repeat",
  "background-clip",
  "-webkit-background-clip",
  "background-origin",
  "background-blend-mode",
  "border",
  "border-width",
  "border-style",
  "border-color",
  "border-radius",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "outline",
  "outline-color",
  "outline-offset",
  "outline-style",
  "outline-width",
  "box-shadow",
  "text-shadow",
  "filter",
  "backdrop-filter",
  "-webkit-backdrop-filter",
  "mix-blend-mode",
  "clip-path",
  "mask",
  "mask-image",
  "mask-size",
  "mask-position",
  "mask-repeat",
  "mask-composite",
  "-webkit-mask",
  "-webkit-mask-image",
  "-webkit-mask-size",
  "-webkit-mask-position",
  "-webkit-mask-repeat",
  "-webkit-mask-composite",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "display",
  "content",
  "overflow",
  "pointer-events",
  "isolation",
  "z-index",
]);

const ALLOWED_SVG_STYLE_PROPERTIES = new Set([
  "animation",
  "animation-name",
  "animation-duration",
  "animation-timing-function",
  "animation-delay",
  "animation-iteration-count",
  "animation-direction",
  "animation-fill-mode",
  "animation-play-state",
  "transform",
  "transform-origin",
  "opacity",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "filter",
  "mix-blend-mode",
  "will-change",
]);

const ALLOWED_SVG_ANIMATE_ATTRS = new Set([
  "transform",
  "opacity",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dashoffset",
  "stroke-dasharray",
  "r",
  "rx",
  "ry",
  "cx",
  "cy",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "width",
  "height",
  "d",
  "points",
  "offset",
  "stop-color",
  "stop-opacity",
  "stddeviation",
  "scale",
  "viewbox",
]);
export const MAX_TOTAL_SKIN_BYTES = 25 * 1024 * 1024;
export const MAX_SCENE_EFFECTS = 24;
export const MAX_SCENE_LAYERS = 24;
export const MAX_SCENE_LAYER_CLIP_POINTS = 24;

/** Returns `true` when `path` points to a supported local looping video wallpaper (`.webm` / `.mp4`). */
export function isVideoAssetPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return /\.(webm|mp4)$/i.test(path.trim());
}

/** Validates the EBML header (`0x1A 0x45 0xDF 0xA3`) required for `.webm` video files. */
export function hasWebmSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

/** Validates the ISO BMFF `ftyp` box signature (`bytes[4..8] == "ftyp"`) required for `.mp4` video files. */
export function hasMp4Signature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

/** Returns `true` for strict 3/4/6/8-digit ASCII hex colors (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`). */
export function isStrictHexColor(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(
    raw.trim(),
  );
}

/** Checks whether `id` matches the skin identifier contract `^[a-z0-9][a-z0-9_-]{0,63}$`. */
export function isValidSkinId(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
}

/** Complete semantic CSS token whitelist aligned 1:1 with `styles/tokens.css` and Rust `skins.rs`. */
export const ALLOWED_CSS_TOKENS: ReadonlySet<string> = new Set([
  "--bg-app",
  "--bg-rail",
  "--bg-sidebar",
  "--bg-panel",
  "--bg-elevated",
  "--bg-subtle",
  "--bg-hover",
  "--bg-selected",
  "--border",
  "--border-subtle",
  "--border-strong",
  "--text-primary",
  "--text-secondary",
  "--text-tertiary",
  "--accent",
  "--bg-send",
  "--text-on-send",
  "--text-on-error",
  "--status-running",
  "--status-approval",
  "--status-approval-text",
  "--status-approval-bg",
  "--status-approval-bg-hover",
  "--status-done",
  "--status-error",
  "--diff-add-bg",
  "--diff-del-bg",
  "--bg-code",
  "--text-code",
  "--text-on-accent",
  "--p-agy",
  "--p-codex",
  "--p-claude",
  "--p-opencode",
  "--p-pi",
  "--p-kimi",
  "--p-minimax",
  "--p-acp",
  "--overlay",
  "--shadow-frame",
  "--shadow-composer",
  "--shadow-floating",
  "--font-sans",
  "--font-mono",
  "--radius-chip",
  "--radius-control",
  "--radius-panel",
  "--radius-frame",
  "--radius-composer",
  "--radius-pill",
]);

/** Safe built-in Shiki theme allowlist supported by `components/markdown/highlight.ts`. */
export const ALLOWED_SHIKI_THEMES: ReadonlySet<string> = new Set([
  "ayu-dark",
  "ayu-light",
  "catppuccin-frappe",
  "catppuccin-latte",
  "catppuccin-macchiato",
  "catppuccin-mocha",
  "dracula",
  "everforest-dark",
  "everforest-light",
  "github-dark",
  "github-dark-dimmed",
  "github-light",
  "gruvbox-dark-medium",
  "gruvbox-light-medium",
  "kanagawa-lotus",
  "kanagawa-wave",
  "monokai",
  "night-owl",
  "night-owl-light",
  "nord",
  "one-dark-pro",
  "one-light",
  "poimandres",
  "rose-pine",
  "rose-pine-dawn",
  "rose-pine-moon",
  "solarized-dark",
  "solarized-light",
  "tokyo-night",
  "vesper",
  "vitesse-dark",
  "vitesse-light",
]);

export const DEFAULT_DARK_TOKENS: Readonly<Record<string, string>> = {
  "--bg-app": "#111316",
  "--bg-rail": "#111316",
  "--bg-sidebar": "#111316",
  "--bg-panel": "#1a1c20",
  "--bg-elevated": "#21242a",
  "--bg-subtle": "#242830",
  "--bg-hover": "#262a33",
  "--bg-selected": "#2c313c",
  "--border": "#272b33",
  "--border-subtle": "rgba(255, 255, 255, 0.05)",
  "--border-strong": "#373d48",
  "--text-primary": "#eceef1",
  "--text-secondary": "#aeb6c4",
  "--text-tertiary": "#919aa8",
  "--accent": "#6e8cff",
  "--bg-send": "#eceef1",
  "--text-on-send": "#111316",
  "--text-on-error": "#ffffff",
  "--status-running": "#6e8cff",
  "--status-approval": "#f5a524",
  "--status-approval-text": "#f5a524",
  "--status-approval-bg": "rgba(245, 165, 36, 0.14)",
  "--status-approval-bg-hover": "rgba(245, 165, 36, 0.22)",
  "--status-done": "#3fb950",
  "--status-error": "#f04b4b",
  "--diff-add-bg": "rgba(63, 185, 80, 0.15)",
  "--diff-del-bg": "rgba(240, 75, 75, 0.15)",
  "--bg-code": "#121418",
  "--text-code": "#d0d7de",
  "--text-on-accent": "#0f1115",
};

export const DEFAULT_LIGHT_TOKENS: Readonly<Record<string, string>> = {
  "--bg-app": "#f6f8f7",
  "--bg-rail": "#f6f8f7",
  "--bg-sidebar": "#f6f8f7",
  "--bg-panel": "#ffffff",
  "--bg-elevated": "#ffffff",
  "--bg-subtle": "#f3f5f4",
  "--bg-hover": "#eef1ef",
  "--bg-selected": "#e5ebe8",
  "--border": "#e5eae7",
  "--border-subtle": "rgba(15, 23, 20, 0.06)",
  "--border-strong": "#d3dbd7",
  "--text-primary": "#1a1d1c",
  "--text-secondary": "#4a524f",
  "--text-tertiary": "#606965",
  "--accent": "#315efb",
  "--bg-send": "#262928",
  "--text-on-send": "#ffffff",
  "--text-on-error": "#ffffff",
  "--status-running": "#315efb",
  "--status-approval": "#824900",
  "--status-approval-text": "#824900",
  "--status-approval-bg": "rgba(212, 136, 6, 0.14)",
  "--status-approval-bg-hover": "rgba(212, 136, 6, 0.22)",
  "--status-done": "#1f883d",
  "--status-error": "#cf222e",
  "--diff-add-bg": "#e6ffec",
  "--diff-del-bg": "#ffebe9",
  "--bg-code": "#f6f8f7",
  "--text-code": "#1a1d1c",
  "--text-on-accent": "#ffffff",
};

const CONTRAST_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["--text-primary", "--bg-app"],
  ["--text-primary", "--bg-panel"],
  ["--text-primary", "--bg-elevated"],
  ["--text-secondary", "--bg-app"],
  ["--text-secondary", "--bg-panel"],
  ["--text-tertiary", "--bg-panel"],
  ["--text-code", "--bg-code"],
  ["--text-on-accent", "--accent"],
  ["--text-on-send", "--bg-send"],
];

/** Parses a 3/4/6/8-digit hex string into RGB channels (`0..255`). */
export function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  if (clean.length === 3 || clean.length === 4) {
    return [
      Number.parseInt(clean[0], 16) * 17,
      Number.parseInt(clean[1], 16) * 17,
      Number.parseInt(clean[2], 16) * 17,
    ];
  }
  if (clean.length === 6 || clean.length === 8) {
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  const lin = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/** Computes WCAG 2.1 contrast ratio between two hex colors. */
export function contrastRatioHex(fgHex: string, bgHex: string): number | null {
  const fg = parseHexRgb(fgHex);
  const bg = parseHexRgb(bgHex);
  if (!fg || !bg) return null;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Computes non-blocking WCAG AA (< 4.5:1) warnings across all variants of a skin. */
export function computeSkinContrastWarnings(
  variants: SkinVariants,
): SkinContrastWarning[] {
  const warnings: SkinContrastWarning[] = [];
  const entries: ReadonlyArray<
    readonly [
      "dark" | "light",
      Record<string, string> | null | undefined,
      Readonly<Record<string, string>>,
    ]
  > = [
    ["dark", variants.dark, DEFAULT_DARK_TOKENS],
    ["light", variants.light, DEFAULT_LIGHT_TOKENS],
  ];

  for (const [variant, overrides, base] of entries) {
    if (!overrides) continue;
    const effective = { ...base, ...overrides };
    for (const [fgKey, bgKey] of CONTRAST_PAIRS) {
      const fg = effective[fgKey];
      const bg = effective[bgKey];
      if (!fg || !bg) continue;
      const ratio = contrastRatioHex(fg, bg);
      if (ratio !== null && ratio < 4.5) {
        warnings.push({
          variant,
          foregroundToken: fgKey,
          backgroundToken: bgKey,
          ratio: Math.round(ratio * 100) / 100,
          minimum: 4.5,
        });
      }
    }
  }
  return warnings;
}

const FORBIDDEN_TOKEN_PATTERNS = [
  "@import",
  "@charset",
  "@namespace",
  "expression(",
  "url(",
  "javascript:",
  "vbscript:",
  "behavior:",
  "-moz-binding",
  "</style",
] as const;

const FORBIDDEN_CSS_PATTERNS = [
  "</style",
  "@import",
  "@charset",
  "@namespace",
  "expression(",
  "behavior:",
  "-moz-binding",
  "javascript:",
  "vbscript:",
] as const;

/** Validates a single CSS token value on the client (defense-in-depth mirror of Rust). */
export function isSafeTokenValue(key: string, rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value || value.length > 512) return false;
  if (/[\p{Cc}]/u.test(value)) return false;
  if (/[;{}<>\\]/.test(value) || value.includes("/*") || value.includes("*/")) {
    return false;
  }
  const lower = value.toLowerCase();
  if (FORBIDDEN_TOKEN_PATTERNS.some((pat) => lower.includes(pat))) {
    return false;
  }
  if (key === "--font-sans" || key === "--font-mono") {
    return /^[\p{L}\p{N} ,\-_"'.]+$/u.test(value);
  }
  if (key.startsWith("--radius-")) {
    return /^(0|-?\d+(\.\d+)?(px|rem|em|%))$/.test(lower);
  }
  if (key.startsWith("--shadow-")) {
    return /^[a-zA-Z0-9 ,.\-#()%]+$/.test(value);
  }
  if (lower === "transparent" || lower === "currentcolor") return true;
  if (parseHexRgb(lower) !== null) return true;
  return /^(rgb|rgba|hsl|hsla|oklch|color-mix)\([a-zA-Z0-9 ,.%/()#-]+\)$/.test(
    lower,
  );
}

/** Filters a token override map strictly to whitelisted keys and safe values. */
export function filterSafeTokens(
  tokens: Record<string, string> | null | undefined,
): Record<string, string> {
  if (!tokens) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(tokens)) {
    if (!ALLOWED_CSS_TOKENS.has(key)) continue;
    if (typeof value !== "string" || !isSafeTokenValue(key, value)) continue;
    result[key] = value.trim();
  }
  return result;
}

function normalizeCssLineEndings(css: string): string {
  return css.replace(/\r\n?/g, "\n");
}

function stripCssComments(css: string): string {
  const normalized = normalizeCssLineEndings(css);
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < normalized.length; ) {
    const ch = normalized[i];
    if (quote) {
      if (ch === "\\" && i + 1 < normalized.length) {
        out += ch + normalized[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && normalized[i + 1] === "*") {
      const end = normalized.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasUnclosedQuoteOrComment(css: string): boolean {
  const normalized = normalizeCssLineEndings(css);
  let quote: string | null = null;
  for (let i = 0; i < normalized.length; ) {
    const ch = normalized[i];
    if (quote) {
      if (ch === "\\" && i + 1 < normalized.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "/" && normalized[i + 1] === "*") {
      const end = normalized.indexOf("*/", i + 2);
      if (end === -1) return true;
      i = end + 2;
      continue;
    }
    i += 1;
  }
  return quote !== null;
}

function decodeCssEscapes(css: string): string {
  const normalized = normalizeCssLineEndings(css);
  let out = "";
  for (let i = 0; i < normalized.length; ) {
    if (normalized[i] !== "\\" || i + 1 >= normalized.length) {
      out += normalized[i];
      i += 1;
      continue;
    }
    // CSS Syntax Level 3: backslash + newline is a string line continuation.
    if (normalized[i + 1] === "\n") {
      i += 2;
      continue;
    }
    let hexEnd = i + 1;
    while (
      hexEnd < normalized.length &&
      hexEnd - (i + 1) < 6 &&
      /[0-9a-fA-F]/.test(normalized[hexEnd])
    ) {
      hexEnd += 1;
    }
    if (hexEnd > i + 1) {
      const code = Number.parseInt(normalized.slice(i + 1, hexEnd), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        out += String.fromCodePoint(code);
      }
      i = hexEnd;
      // Consume optional single CSS whitespace char after hex escape (CRLF already normalized to \n).
      if (i < normalized.length && /[ \t\n\f]/.test(normalized[i])) {
        i += 1;
      }
    } else {
      out += normalized[i + 1];
      i += 2;
    }
  }
  return out;
}

interface CssUrlSpan {
  start: number;
  end: number;
  rawArg: string;
}

function scanCssUrlSpans(css: string): CssUrlSpan[] | null {
  const spans: CssUrlSpan[] = [];
  let quote: string | null = null;
  for (let i = 0; i < css.length; ) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\" && i + 1 < css.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    const prev = i > 0 ? css[i - 1] : "";
    if (
      (ch === "u" || ch === "U") &&
      css.slice(i, i + 4).toLowerCase() === "url(" &&
      !/[a-z0-9_-]/i.test(prev)
    ) {
      const argStart = i + 4;
      let j = argStart;
      let innerQuote: string | null = null;
      while (j < css.length) {
        const c = css[j];
        if (innerQuote) {
          if (c === "\\" && j + 1 < css.length) {
            j += 2;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
        } else if (c === '"' || c === "'") {
          innerQuote = c;
        } else if (c === ")") {
          break;
        }
        j += 1;
      }
      if (j >= css.length || innerQuote !== null) {
        return null;
      }
      spans.push({ start: i, end: j + 1, rawArg: css.slice(argStart, j) });
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return spans;
}

function unquoteCssUrlArg(rawArg: string): string {
  const trimmed = rawArg.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Extracts normalized safe `assets/...` paths from `url("asset://...")` references (handles spaces/CJK). */
export function extractAssetUrlsFromCss(css: string): string[] {
  if (!css) return [];
  const stripped = stripCssComments(css);
  const spans = scanCssUrlSpans(stripped);
  if (!spans) return [];
  const out: string[] = [];
  for (const span of spans) {
    const unquoted = unquoteCssUrlArg(span.rawArg);
    if (!/^asset:\/\//i.test(unquoted)) continue;
    const normalized = normalizeSafeAssetPath(
      unquoted.slice("asset://".length),
    );
    if (normalized) out.push(normalized);
  }
  return out;
}

/** Validates a relative skin asset path under `assets/` with no traversal or protocol injection. */
export function normalizeSafeAssetPath(raw: string): string | null {
  const replaced = raw.trim().replace(/\\/g, "/");
  if (!replaced || replaced.startsWith("/") || replaced.includes(":")) {
    return null;
  }
  const parts = replaced.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  const joined = parts.join("/");
  if (!joined.startsWith("assets/")) return null;
  if (
    !/\.(png|jpe?g|webp|avif|gif|webm|mp4|svg|woff2|ttf|otf)$/i.test(joined)
  ) {
    return null;
  }
  return joined;
}

export type CustomCssIssueCode =
  | "forbiddenImport"
  | "forbiddenAtRule"
  | "forbiddenSelector"
  | "forbiddenProperty"
  | "forbiddenExternalUrl"
  | "forbiddenExpression"
  | "forbiddenProtocol"
  | "forbiddenStyleClose"
  | "invalidAssetUrl"
  | "missingAssetRef"
  | "sizeExceeded";

export interface CustomCssValidationIssue {
  code: CustomCssIssueCode;
  detail: string;
}

/**
 * Inspects `custom.css` statically and returns structured security warnings for live editor feedback.
 * Mirrors the exact red-line checks enforced by Rust `skins.rs` and `sanitizeAndRewriteCustomCss`.
 */
export function inspectCustomCssIssues(
  css: string,
  availableAssets?: ReadonlySet<string>,
): CustomCssValidationIssue[] {
  if (!css.trim()) return [];
  const issues: CustomCssValidationIssue[] = [];
  const seen = new Set<string>();
  const push = (code: CustomCssIssueCode, detail: string) => {
    const key = `${code}:${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ code, detail });
  };

  if (new TextEncoder().encode(css).byteLength > MAX_SVG_CSS_BYTES) {
    push("sizeExceeded", "512 KiB");
  }
  if (css.includes("\0")) {
    push("forbiddenProtocol", "\\0");
  }

  const stripped = stripCssComments(css);
  const unescaped = decodeCssEscapes(stripped);

  for (const candidate of [stripped, unescaped]) {
    const lower = candidate.toLowerCase();
    if (lower.includes("@import")) {
      push("forbiddenImport", "@import");
    }
    if (lower.includes("@charset")) {
      push("forbiddenAtRule", "@charset");
    }
    if (lower.includes("@namespace")) {
      push("forbiddenAtRule", "@namespace");
    }
    if (lower.includes("</style")) {
      push("forbiddenStyleClose", "</style");
    }
    if (lower.includes("expression(")) {
      push("forbiddenExpression", "expression(");
    }
    if (lower.includes("behavior:")) {
      push("forbiddenExpression", "behavior:");
    }
    if (lower.includes("-moz-binding")) {
      push("forbiddenExpression", "-moz-binding");
    }
    if (lower.includes("javascript:")) {
      push("forbiddenProtocol", "javascript:");
    }
    if (lower.includes("vbscript:")) {
      push("forbiddenProtocol", "vbscript:");
    }
    for (const fn of FORBIDDEN_CSS_RESOURCE_FNS) {
      if (lower.includes(fn)) {
        push("forbiddenExternalUrl", fn);
      }
    }
    const withoutAssetScheme = lower.replace(/asset:\/\//g, "asset_local:");
    for (const proto of FORBIDDEN_CSS_PROTOCOLS) {
      if (withoutAssetScheme.includes(proto)) {
        push(
          proto === "file://" ||
            proto === "data:" ||
            proto === "tauri://" ||
            proto === "ipc://"
            ? "forbiddenProtocol"
            : "forbiddenExternalUrl",
          proto,
        );
      }
    }
  }

  const urlSpans = scanCssUrlSpans(unescaped);
  if (urlSpans === null) {
    push("invalidAssetUrl", "unclosed url()");
  } else {
    for (const span of urlSpans) {
      const unquoted = unquoteCssUrlArg(span.rawArg);
      if (!/^asset:\/\//i.test(unquoted)) {
        push("forbiddenExternalUrl", unquoted || "url()");
        continue;
      }
      const rel = normalizeSafeAssetPath(unquoted.slice("asset://".length));
      if (!rel) {
        push("invalidAssetUrl", unquoted);
        continue;
      }
      if (availableAssets && !availableAssets.has(rel)) {
        push("missingAssetRef", rel);
      }
    }
  }

  return issues;
}

/**
 * Validates `custom.css` on the frontend and rewrites safe `url("asset://...")` references
 * using `resolveAssetUrl`. Returns `null` if any forbidden directive or external URL is found.
 */
export function sanitizeAndRewriteCustomCss(
  css: string,
  resolveAssetUrl: (relativePath: string) => string | undefined,
): string | null {
  if (!css || css.includes("\0")) return null;
  if (new TextEncoder().encode(css).byteLength > MAX_SVG_CSS_BYTES) return null;
  const stripped = stripCssComments(css);
  const unescaped = decodeCssEscapes(stripped);

  for (const candidate of [stripped, unescaped]) {
    const lower = candidate.toLowerCase();
    if (FORBIDDEN_CSS_PATTERNS.some((pat) => lower.includes(pat))) {
      return null;
    }
    if (FORBIDDEN_CSS_RESOURCE_FNS.some((fn) => lower.includes(fn))) {
      return null;
    }
    const withoutAssetScheme = lower.replace(/asset:\/\//g, "asset_local:");
    if (
      FORBIDDEN_CSS_PROTOCOLS.some((proto) =>
        withoutAssetScheme.includes(proto),
      )
    ) {
      return null;
    }
  }

  const unescapedSpans = scanCssUrlSpans(unescaped);
  const strippedSpans = scanCssUrlSpans(stripped);
  if (!unescapedSpans || !strippedSpans) return null;
  // Block CSS-escaped `url(...)` smuggling such as `\75rl(...)`.
  if (unescapedSpans.length !== strippedSpans.length) return null;

  for (const span of unescapedSpans) {
    const unquoted = unquoteCssUrlArg(span.rawArg);
    if (!/^asset:\/\//i.test(unquoted)) return null;
    const rel = normalizeSafeAssetPath(unquoted.slice("asset://".length));
    if (!rel || !resolveAssetUrl(rel)) return null;
  }

  // Rewrite every url(...) span strictly from asset:// -> resolved blob URL (supports quoted spaces/CJK).
  let out = "";
  let cursor = 0;
  for (const span of strippedSpans) {
    out += stripped.slice(cursor, span.start);
    const unquoted = unquoteCssUrlArg(span.rawArg);
    if (!/^asset:\/\//i.test(unquoted)) return null;
    const rel = normalizeSafeAssetPath(unquoted.slice("asset://".length));
    if (!rel) return null;
    const blobUrl = resolveAssetUrl(rel);
    if (!blobUrl) return null;
    out += `url("${blobUrl}")`;
    cursor = span.end;
  }
  out += stripped.slice(cursor);
  return out;
}

function splitTopLevelCss(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findMatchingBraceCss(input: string, openIdx: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = openIdx + 1; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isSafeEffectsAttrName(attrLower: string): boolean {
  return (
    attrLower.startsWith("data-skin") ||
    ALLOWED_EFFECTS_SELECTOR_ATTRS.has(attrLower)
  );
}

function isSingleBracketAttr(inner: string): boolean {
  if (inner.length < 3 || !inner.startsWith("[") || !inner.endsWith("]")) {
    return false;
  }
  let quote: string | null = null;
  for (let i = 1; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "]") {
      return i === inner.length - 1;
    } else if (ch === "[") {
      return false;
    }
  }
  return false;
}

function validateEffectsSelectorAttrsAndWhere(
  lower: string,
  original: string,
  onError: (code: CustomCssIssueCode, detail: string) => void,
): boolean {
  let ok = true;
  for (let i = 0; i < lower.length; ) {
    if (lower[i] === "[") {
      const start = i + 1;
      let j = start;
      let quote: string | null = null;
      while (j < lower.length) {
        const ch = lower[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "]") {
          break;
        }
        j += 1;
      }
      if (j >= lower.length) {
        onError("forbiddenSelector", `${original} (unclosed [)`);
        return false;
      }
      const inner = lower.slice(start, j).trim();
      const attrName = inner.split(/[\s=~|^$*]/)[0]?.trim() ?? "";
      if (!isSafeEffectsAttrName(attrName)) {
        onError("forbiddenSelector", `[${attrName}]`);
        ok = false;
      }
      i = j + 1;
      continue;
    }
    if (lower.startsWith(":where(", i)) {
      const start = i + ":where(".length;
      let j = start;
      let depth = 1;
      while (j < lower.length && depth > 0) {
        if (lower[j] === "(") depth += 1;
        else if (lower[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth !== 0) {
        onError("forbiddenSelector", `${original} (unclosed :where)`);
        return false;
      }
      const inner = lower.slice(start, j - 1).trim();
      if (!isSingleBracketAttr(inner)) {
        onError("forbiddenSelector", `:where(${inner})`);
        ok = false;
      } else if (
        !validateEffectsSelectorAttrsAndWhere(inner, original, onError)
      ) {
        ok = false;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return ok;
}

function splitSelectorCombinators(
  lower: string,
): Array<[string | null, string]> {
  const out: Array<[string | null, string]> = [];
  let i = 0;
  let pendingComb: string | null = null;
  while (i < lower.length) {
    while (i < lower.length && /\s/.test(lower[i])) i += 1;
    if (i >= lower.length) break;
    const start = i;
    let paren = 0;
    let bracket = 0;
    let quote: string | null = null;
    while (i < lower.length) {
      const ch = lower[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        paren += 1;
      } else if (ch === ")") {
        paren = Math.max(0, paren - 1);
      } else if (ch === "[") {
        bracket += 1;
      } else if (ch === "]") {
        bracket = Math.max(0, bracket - 1);
      } else if (
        paren === 0 &&
        bracket === 0 &&
        (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")
      ) {
        break;
      }
      i += 1;
    }
    const seg = lower.slice(start, i).trim();
    if (seg) {
      out.push([pendingComb, seg]);
    }
    let comb: string | null = null;
    while (i < lower.length) {
      const ch = lower[i];
      if (/\s/.test(ch)) {
        if (comb === null) comb = " ";
        i += 1;
      } else if (ch === ">" || ch === "+" || ch === "~") {
        comb = ch;
        i += 1;
      } else {
        break;
      }
    }
    pendingComb = comb;
  }
  return out;
}

const ALLOWED_EFFECTS_HOOK_SET = new Set(ALLOWED_EFFECTS_CSS_HOOKS);

function compoundHasAllowedHook(lowerCompound: string): boolean {
  let bracket = 0;
  let paren = 0;
  let quote: string | null = null;
  for (let i = 0; i < lowerCompound.length; ) {
    const ch = lowerCompound[i];
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      i += 1;
      continue;
    }
    if (ch === "(") {
      paren += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      i += 1;
      continue;
    }
    if (bracket === 0 && paren === 0 && ch === ".") {
      const start = i;
      i += 1;
      while (i < lowerCompound.length && /[a-z0-9_-]/.test(lowerCompound[i])) {
        i += 1;
      }
      if (ALLOWED_EFFECTS_HOOK_SET.has(lowerCompound.slice(start, i))) {
        return true;
      }
      continue;
    }
    i += 1;
  }
  return false;
}

function selectorTargetsForbiddenElement(lowerSel: string): boolean {
  let bracketDepth = 0;
  for (let i = 0; i < lowerSel.length; ) {
    const ch = lowerSel[i];
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (bracketDepth > 0) {
      i += 1;
      continue;
    }
    if (ch === "." || ch === "#" || ch === ":") {
      i += 1;
      if (lowerSel[i] === ":") i += 1;
      while (i < lowerSel.length && /[a-z0-9_-]/.test(lowerSel[i])) i += 1;
      continue;
    }
    if (/[a-z]/.test(ch)) {
      const start = i;
      while (i < lowerSel.length && /[a-z0-9_-]/.test(lowerSel[i])) i += 1;
      if (FORBIDDEN_EFFECTS_ELEMENTS.has(lowerSel.slice(start, i))) {
        return true;
      }
      continue;
    }
    i += 1;
  }
  return false;
}

function validateSingleEffectsSelector(
  sel: string,
  onError: (code: CustomCssIssueCode, detail: string) => void,
): void {
  const lowerSel = sel.toLowerCase();
  if (!sel || sel.includes("*") || sel.includes("\\")) {
    onError("forbiddenSelector", sel || "empty selector");
    return;
  }
  if (
    FORBIDDEN_EFFECTS_SELECTOR_SUBSTRINGS.some((f) => lowerSel.includes(f)) ||
    selectorTargetsForbiddenElement(lowerSel)
  ) {
    onError("forbiddenSelector", sel);
    return;
  }
  const badPseudo = FORBIDDEN_EFFECTS_FUNCTIONAL_PSEUDOS.find((p) =>
    lowerSel.includes(p),
  );
  if (badPseudo) {
    onError("forbiddenSelector", `${sel} (${badPseudo})`);
    return;
  }
  if (!validateEffectsSelectorAttrsAndWhere(lowerSel, sel, onError)) {
    return;
  }

  const segments = splitSelectorCombinators(lowerSel);
  if (segments.length === 0) {
    onError("forbiddenSelector", sel);
    return;
  }
  let insideHookSubtree = false;
  for (const [comb, compound] of segments) {
    const hasHook = compoundHasAllowedHook(compound);
    if (comb === null) {
      insideHookSubtree = hasHook;
    } else if (comb === " " || comb === ">") {
      if (hasHook) insideHookSubtree = true;
    } else {
      // Sibling combinators (`~`, `+`) reset hook subtree tracking.
      insideHookSubtree = hasHook;
    }
  }
  const lastCompound = segments[segments.length - 1]?.[1] ?? "";
  if (lastCompound.includes(":root")) {
    onError("forbiddenSelector", sel);
    return;
  }
  if (!insideHookSubtree) {
    onError("forbiddenSelector", sel);
  }
}

function validateSvgCompoundSelector(compound: string): boolean {
  let i = 0;
  let sawPart = false;
  while (i < compound.length) {
    const ch = compound[i];
    if (ch === ".") {
      i += 1;
      const start = i;
      while (i < compound.length && /[a-z0-9_-]/.test(compound[i])) i += 1;
      if (i === start) return false;
      sawPart = true;
      continue;
    }
    if (/[a-z]/.test(ch)) {
      const start = i;
      while (i < compound.length && /[a-z0-9]/.test(compound[i])) i += 1;
      if (!ALLOWED_SVG_STYLE_ELEMENTS.has(compound.slice(start, i))) {
        return false;
      }
      sawPart = true;
      continue;
    }
    return false;
  }
  return sawPart;
}

function validateAndScopeSvgSelector(
  sel: string,
  scopePrefix?: string,
): string | null {
  if (
    !sel ||
    sel.includes("*") ||
    sel.includes("[") ||
    sel.includes("]") ||
    sel.includes("#") ||
    sel.includes("\\")
  ) {
    return null;
  }
  const lower = sel.toLowerCase();
  if (
    lower.includes(":root") ||
    lower.includes(":not(") ||
    lower.includes(":has(") ||
    lower.includes(":is(") ||
    lower.includes(":where(")
  ) {
    return null;
  }
  const segments = splitSelectorCombinators(lower);
  if (segments.length === 0) return null;
  for (const [, compound] of segments) {
    if (!validateSvgCompoundSelector(compound)) return null;
  }
  if (!scopePrefix) return sel;
  // Preserve case of `.className` while scoping to the unique `<svg data-svg-scope="...">` root.
  const firstSegment = segments[0]?.[1] ?? "";
  if (firstSegment === "svg" || firstSegment.startsWith("svg.")) {
    return sel.replace(/^svg(?=$|[\s.>+~])/i, scopePrefix);
  }
  return `${scopePrefix} ${sel}`;
}

interface EffectsBlockEmitter {
  chunks: string[];
  scopePrefix?: string;
  keyframeMap?: Map<string, string>;
  keyframeSuffix?: string;
}

function rewriteKeyframeRefsInValue(
  prop: string,
  val: string,
  keyframeMap?: ReadonlyMap<string, string>,
): string {
  if (
    !keyframeMap ||
    keyframeMap.size === 0 ||
    (prop !== "animation" && prop !== "animation-name")
  ) {
    return val;
  }
  return val.replace(
    /\b[a-zA-Z0-9_-]+\b/g,
    (tok) => keyframeMap.get(tok) ?? tok,
  );
}

function validateSafeEffectsBlocks(
  css: string,
  depth: number,
  svgMode: boolean,
  onError: (code: CustomCssIssueCode, detail: string) => void,
  emitter?: EffectsBlockEmitter,
): void {
  if (depth > 4) {
    onError("forbiddenAtRule", "nesting depth");
    return;
  }
  let i = 0;
  while (i < css.length) {
    while (i < css.length && /[\s;]/.test(css[i])) i += 1;
    if (i >= css.length) break;

    const preludeStart = i;
    let quote: string | null = null;
    let parenDepth = 0;
    let foundBrace = false;

    while (i < css.length) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\" && i + 1 < css.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === "{" && parenDepth === 0) {
        foundBrace = true;
        break;
      } else if ((ch === ";" || ch === "}") && parenDepth === 0) {
        onError("forbiddenAtRule", ch);
        return;
      }
      i += 1;
    }

    if (!foundBrace) {
      if (css.slice(preludeStart).trim()) {
        onError("forbiddenAtRule", "unclosed rule");
      }
      return;
    }
    const prelude = css.slice(preludeStart, i).trim();
    const closeIdx = findMatchingBraceCss(css, i);
    if (closeIdx === -1) {
      onError("forbiddenAtRule", "unclosed {");
      return;
    }
    const body = css.slice(i + 1, closeIdx);
    i = closeIdx + 1;

    if (prelude.startsWith("@")) {
      const rest = prelude.slice(1).trim();
      const match = /^([a-z-]+)\s*([\s\S]*)$/i.exec(rest);
      const name = match?.[1]?.toLowerCase() ?? "";
      const args = match?.[2]?.trim() ?? "";
      if (name === "keyframes" || name === "-webkit-keyframes") {
        if (!/^[a-z0-9_-]{1,80}$/i.test(args)) {
          onError("forbiddenAtRule", `@keyframes ${args}`);
          continue;
        }
        const emittedName = emitter?.keyframeSuffix
          ? `${args}-${emitter.keyframeSuffix}`
          : args;
        if (emitter?.keyframeMap && emitter.keyframeSuffix) {
          emitter.keyframeMap.set(args, emittedName);
        }
        const kfStops: string[] = [];
        let k = 0;
        while (k < body.length) {
          while (k < body.length && /\s/.test(body[k])) k += 1;
          if (k >= body.length) break;
          const open = body.indexOf("{", k);
          if (open === -1) {
            onError("forbiddenAtRule", "@keyframes stop");
            break;
          }
          const stopPrelude = body.slice(k, open).trim();
          const cleanStops: string[] = [];
          for (const stop of stopPrelude.split(",")) {
            const s = stop.trim().toLowerCase();
            const isPct =
              /^\d+(?:\.\d+)?%$/.test(s) &&
              Number.parseFloat(s) >= 0 &&
              Number.parseFloat(s) <= 100;
            if (s !== "from" && s !== "to" && !isPct) {
              onError("forbiddenAtRule", `@keyframes ${s}`);
            } else {
              cleanStops.push(s);
            }
          }
          const close = findMatchingBraceCss(body, open);
          if (close === -1) {
            onError("forbiddenAtRule", "unclosed keyframe");
            break;
          }
          const decls = validateSafeEffectsDeclarations(
            body.slice(open + 1, close),
            svgMode,
            onError,
            emitter?.keyframeMap,
          );
          if (emitter && cleanStops.length > 0) {
            kfStops.push(`${cleanStops.join(", ")} { ${decls} }`);
          }
          k = close + 1;
        }
        if (emitter) {
          emitter.chunks.push(
            `@${name} ${emittedName} { ${kfStops.join(" ")} }`,
          );
        }
      } else if (name === "media") {
        const lowerQ = args.toLowerCase();
        if (
          !lowerQ ||
          lowerQ.length > 200 ||
          !/^[a-z0-9\s():.,<>=-]+$/i.test(lowerQ)
        ) {
          onError("forbiddenAtRule", `@media ${args}`);
          continue;
        }
        for (const seg of lowerQ.split("(").slice(1)) {
          const inner = seg.split(")")[0] ?? "";
          const feat = inner.split(/[:<>=]/)[0]?.trim() ?? "";
          if (
            ![
              "prefers-reduced-motion",
              "prefers-color-scheme",
              "min-width",
              "max-width",
              "width",
              "hover",
              "pointer",
            ].includes(feat)
          ) {
            onError("forbiddenAtRule", `@media (${feat})`);
          }
        }
        const innerEmitter: EffectsBlockEmitter | undefined = emitter
          ? {
              chunks: [],
              scopePrefix: emitter.scopePrefix,
              keyframeMap: emitter.keyframeMap,
              keyframeSuffix: emitter.keyframeSuffix,
            }
          : undefined;
        validateSafeEffectsBlocks(
          body,
          depth + 1,
          svgMode,
          onError,
          innerEmitter,
        );
        if (emitter && innerEmitter && innerEmitter.chunks.length > 0) {
          emitter.chunks.push(
            `@media ${args} {\n${innerEmitter.chunks.join("\n")}\n}`,
          );
        }
      } else {
        onError("forbiddenAtRule", `@${name}`);
      }
      continue;
    }

    const selectors = splitTopLevelCss(prelude, ",");
    const cleanSelectors: string[] = [];
    for (const rawSel of selectors) {
      const sel = rawSel.trim();
      if (svgMode) {
        const scoped = validateAndScopeSvgSelector(sel, emitter?.scopePrefix);
        if (!scoped) {
          onError("forbiddenSelector", sel || "empty selector");
        } else {
          cleanSelectors.push(scoped);
        }
      } else {
        validateSingleEffectsSelector(sel, onError);
        cleanSelectors.push(sel);
      }
    }
    const decls = validateSafeEffectsDeclarations(
      body,
      svgMode,
      onError,
      emitter?.keyframeMap,
    );
    if (emitter && cleanSelectors.length > 0 && decls) {
      emitter.chunks.push(`${cleanSelectors.join(", ")} { ${decls} }`);
    }
  }
}

function validateSafeEffectsDeclarations(
  body: string,
  svgMode: boolean,
  onError: (code: CustomCssIssueCode, detail: string) => void,
  keyframeMap?: ReadonlyMap<string, string>,
): string {
  // Reject CSS Nesting (`{` or `}` inside a declaration block) outright.
  if (body.includes("{") || body.includes("}")) {
    onError("forbiddenProperty", "nested CSS block '{' / '}'");
    return "";
  }
  const allowedProps = svgMode
    ? ALLOWED_SVG_STYLE_PROPERTIES
    : ALLOWED_EFFECTS_PROPERTIES;
  const emitted: string[] = [];
  for (const rawDecl of splitTopLevelCss(body, ";")) {
    const decl = rawDecl.trim();
    if (!decl) continue;
    const colon = decl.indexOf(":");
    if (colon <= 0) {
      onError("forbiddenProperty", decl);
      continue;
    }
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!prop || !val) {
      onError("forbiddenProperty", decl);
      continue;
    }
    if (val.includes("\\")) {
      onError("forbiddenProperty", `${prop}: escape`);
      continue;
    }
    if (prop.startsWith("--")) {
      if (svgMode || !/^--skin-fx-[a-z0-9_-]{1,72}$/i.test(prop)) {
        onError("forbiddenProperty", prop);
      } else {
        emitted.push(`${prop}: ${val};`);
      }
      continue;
    }
    if (!allowedProps.has(prop)) {
      onError("forbiddenProperty", prop);
      continue;
    }
    const cleanVal = val
      .replace(/!important\s*$/i, "")
      .trim()
      .toLowerCase();
    if (prop === "position" && !["relative", "absolute"].includes(cleanVal)) {
      onError("forbiddenProperty", `position: ${val}`);
    } else if (
      prop === "display" &&
      !["block", "inline-block", "flex", "inline-flex"].includes(cleanVal)
    ) {
      onError("forbiddenProperty", `display: ${val}`);
    } else if (prop === "content" && cleanVal !== '""' && cleanVal !== "''") {
      onError("forbiddenProperty", `content: ${val}`);
    } else if (
      prop === "overflow" &&
      !["visible", "hidden", "clip"].includes(cleanVal)
    ) {
      onError("forbiddenProperty", `overflow: ${val}`);
    } else if (prop === "pointer-events" && cleanVal !== "none") {
      onError("forbiddenProperty", `pointer-events: ${val}`);
    } else if (prop === "z-index" && cleanVal !== "auto") {
      const n = Number(cleanVal);
      if (!Number.isInteger(n) || n < -1 || n > 5) {
        onError("forbiddenProperty", `z-index: ${val}`);
      } else {
        emitted.push(`${prop}: ${val};`);
      }
    } else {
      const rewrittenVal = rewriteKeyframeRefsInValue(prop, val, keyframeMap);
      emitted.push(`${prop}: ${rewrittenVal};`);
    }
  }
  return emitted.join(" ");
}

/**
 * Inspects a safe auto-applied `effects.css` stylesheet and returns structured issues
 * mirroring Rust `validate_effects_css` (contract v1.63).
 */
export function inspectEffectsCssIssues(
  css: string,
  availableAssets?: ReadonlySet<string>,
): CustomCssValidationIssue[] {
  if (!css.trim()) return [];
  const issues = inspectCustomCssIssues(css, availableAssets);
  const seen = new Set(issues.map((i) => `${i.code}:${i.detail}`));
  const push = (code: CustomCssIssueCode, detail: string) => {
    const key = `${code}:${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ code, detail });
  };
  if (new TextEncoder().encode(css).byteLength > MAX_EFFECTS_CSS_BYTES) {
    push("sizeExceeded", "64 KiB");
  }
  if (css.includes("\\")) {
    push("forbiddenProperty", "backslash escape");
  }
  if (hasUnclosedQuoteOrComment(css)) {
    push("forbiddenAtRule", "unclosed quote or comment");
  }
  const stripped = stripCssComments(css);
  validateSafeEffectsBlocks(stripped, 0, false, push);
  return issues;
}

/**
 * Validates and rewrites a safe auto-applied `effects.css` stylesheet (contract v1.63).
 * Returns `null` if any selector, at-rule, property, or asset URL violates the allowlist.
 */
export function sanitizeAndRewriteEffectsCss(
  css: string,
  resolveAssetUrl: (relativePath: string) => string | undefined,
): string | null {
  if (!css || css.includes("\0") || css.includes("\\")) return null;
  if (new TextEncoder().encode(css).byteLength > MAX_EFFECTS_CSS_BYTES) {
    return null;
  }
  if (hasUnclosedQuoteOrComment(css)) return null;
  const rewritten = sanitizeAndRewriteCustomCss(css, resolveAssetUrl);
  if (rewritten === null) return null;
  const stripped = stripCssComments(css);
  let rejected = false;
  validateSafeEffectsBlocks(stripped, 0, false, () => {
    rejected = true;
  });
  return rejected ? null : rewritten;
}

/**
 * Validates and reconstructs an inline SVG `<style>` block (zero raw pass-through).
 * When `scopePrefix` is supplied (e.g. `svg[data-svg-scope="braid-svg-1"]`), every selector is
 * scoped to that exact SVG instance and local `@keyframes` names are suffixed to avoid collisions.
 */
export function sanitizeAndScopeSvgStyle(
  css: string,
  scopePrefix?: string,
  keyframeSuffix?: string,
): string | null {
  if (!css.trim() || css.includes("\0") || css.includes("\\")) return null;
  if (new TextEncoder().encode(css).byteLength > MAX_EFFECTS_CSS_BYTES) {
    return null;
  }
  if (hasUnclosedQuoteOrComment(css)) return null;
  const stripped = stripCssComments(css);
  const lower = stripped.toLowerCase();
  if (
    FORBIDDEN_CSS_PATTERNS.some((pat) => lower.includes(pat)) ||
    FORBIDDEN_CSS_RESOURCE_FNS.some((fn) => lower.includes(fn)) ||
    lower.includes("url(") ||
    FORBIDDEN_CSS_PROTOCOLS.some((proto) => lower.includes(proto))
  ) {
    return null;
  }
  // Pre-scan declared `@keyframes` names when scoping so rules placed BEFORE `@keyframes`
  // still have their `animation` / `animation-name` references rewritten cleanly.
  const keyframeMap = new Map<string, string>();
  if (keyframeSuffix) {
    for (const m of stripped.matchAll(
      /@(?:-webkit-)?keyframes\s+([a-z0-9_-]{1,80})\s*\{/gi,
    )) {
      const kfName = m[1];
      if (kfName) keyframeMap.set(kfName, `${kfName}-${keyframeSuffix}`);
    }
  }
  const emitter: EffectsBlockEmitter = {
    chunks: [],
    scopePrefix,
    keyframeMap,
    keyframeSuffix,
  };
  let rejected = false;
  validateSafeEffectsBlocks(
    stripped,
    0,
    true,
    () => {
      rejected = true;
    },
    emitter,
  );
  if (rejected) return null;
  const result = emitter.chunks.join("\n").trim();
  return result.length > 0 ? result : null;
}

function sanitizeSvgInlineStyleAttr(rawDecls: string): string | null {
  const trimmed = rawDecls.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    hasUnclosedQuoteOrComment(trimmed)
  ) {
    return null;
  }
  const stripped = stripCssComments(trimmed);
  const lower = stripped.toLowerCase();
  if (
    FORBIDDEN_CSS_PATTERNS.some((pat) => lower.includes(pat)) ||
    FORBIDDEN_CSS_RESOURCE_FNS.some((fn) => lower.includes(fn)) ||
    lower.includes("url(") ||
    FORBIDDEN_CSS_PROTOCOLS.some((proto) => lower.includes(proto))
  ) {
    return null;
  }
  let rejected = false;
  const reconstructed = validateSafeEffectsDeclarations(stripped, true, () => {
    rejected = true;
  });
  if (rejected || !reconstructed.trim()) return null;
  return reconstructed.trim();
}

const FORBIDDEN_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "link",
  "meta",
  "base",
  "audio",
  "video",
  "canvas",
  "frame",
  "frameset",
  "form",
  "input",
  "button",
  "textarea",
  "set",
  "animatecolor",
  "handler",
  "discard",
]);

/**
 * Client-side defense-in-depth SVG sanitizer producing a clean DOM `<svg>` element
 * (never injecting untrusted raw markup directly).
 */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function cloneElementInSvgNamespace(el: Element, doc: Document): Element {
  const next = doc.createElementNS(SVG_NAMESPACE, el.localName || el.tagName);
  for (const attr of Array.from(el.attributes)) {
    next.setAttribute(attr.name, attr.value);
  }
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1) {
      next.appendChild(cloneElementInSvgNamespace(child as Element, doc));
    } else {
      next.appendChild(child.cloneNode(true));
    }
  }
  return next;
}

function rewriteScopedSvgIds(root: Element, scopeId: string): void {
  const idMap = new Map<string, string>();
  const allElements: Element[] = [root];
  const collect = (node: Element) => {
    for (const child of Array.from(node.children)) {
      allElements.push(child);
      collect(child);
    }
  };
  collect(root);

  for (const el of allElements) {
    const rawId = el.getAttribute("id")?.trim();
    if (rawId && /^[A-Za-z0-9_-]+$/.test(rawId)) {
      const scoped = `${scopeId}__${rawId}`;
      idMap.set(rawId, scoped);
      el.setAttribute("id", scoped);
    }
  }
  if (idMap.size === 0) return;

  for (const el of allElements) {
    for (const attr of Array.from(el.attributes)) {
      const nameLower = attr.name.toLowerCase();
      const localName = nameLower.includes(":")
        ? (nameLower.split(":").pop() ?? nameLower)
        : nameLower;
      if (localName === "href") {
        const match = /^#([A-Za-z0-9_-]+)$/.exec(attr.value.trim());
        const mapped = match ? idMap.get(match[1]) : undefined;
        if (mapped) el.setAttribute(attr.name, `#${mapped}`);
        continue;
      }
      if (attr.value.includes("url(#")) {
        const nextVal = attr.value.replace(
          /url\(\s*#([A-Za-z0-9_-]+)\s*\)/gi,
          (full, refId: string) => {
            const mapped = idMap.get(refId);
            return mapped ? `url(#${mapped})` : full;
          },
        );
        if (nextVal !== attr.value) {
          el.setAttribute(attr.name, nextVal);
        }
      }
    }
  }
}

export function parseSafeSvgElement(
  rawSvg: string,
  scopeId?: string,
): SVGSVGElement | null {
  if (typeof DOMParser === "undefined") return null;
  if (!rawSvg || rawSvg.includes("\0")) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (root?.tagName.toLowerCase() !== "svg") return null;

  const cleanScope =
    scopeId && /^[a-z0-9_-]{1,64}$/i.test(scopeId) ? scopeId : undefined;
  const styleScopePrefix = cleanScope
    ? `svg[data-svg-scope="${cleanScope}"]`
    : undefined;

  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      const local = (child.localName || child.tagName).toLowerCase();
      if (FORBIDDEN_SVG_ELEMENTS.has(local)) {
        child.remove();
        continue;
      }
      if (local === "style") {
        const cleanCss = sanitizeAndScopeSvgStyle(
          child.textContent ?? "",
          styleScopePrefix,
          cleanScope,
        );
        if (!cleanCss) {
          child.remove();
          continue;
        }
        child.textContent = cleanCss;
        continue;
      }
      if (local === "animate" || local === "animatetransform") {
        const targetAttr = child
          .getAttribute("attributeName")
          ?.trim()
          .toLowerCase();
        if (!targetAttr || !ALLOWED_SVG_ANIMATE_ATTRS.has(targetAttr)) {
          child.remove();
          continue;
        }
      }
      walk(child);
    }

    const nodeLocal = (node.localName || node.tagName).toLowerCase();
    const isAnimNode =
      nodeLocal === "animate" ||
      nodeLocal === "animatetransform" ||
      nodeLocal === "animatemotion";

    for (const attr of Array.from(node.attributes)) {
      const nameLower = attr.name.toLowerCase();
      const localName = nameLower.includes(":")
        ? (nameLower.split(":").pop() ?? nameLower)
        : nameLower;
      const compactVal = attr.value.replace(/[\s\p{Cc}]+/gu, "").toLowerCase();

      if (nameLower.startsWith("on") || localName.startsWith("on")) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (isAnimNode && localName === "href") {
        node.removeAttribute(attr.name);
        continue;
      }
      if (
        isAnimNode &&
        ["values", "from", "to", "by"].includes(localName) &&
        compactVal.includes("url(")
      ) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (
        compactVal.includes("javascript:") ||
        compactVal.includes("vbscript:") ||
        compactVal.includes("data:text/html") ||
        compactVal.includes("data:image/svg") ||
        compactVal.includes("http://") ||
        compactVal.includes("https://") ||
        compactVal.includes("file://")
      ) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (
        localName === "href" ||
        localName === "src" ||
        localName === "action" ||
        localName === "formaction"
      ) {
        if (!/^#[A-Za-z0-9_-]+$/.test(attr.value.trim())) {
          node.removeAttribute(attr.name);
          continue;
        }
      }
      if (localName === "style") {
        const cleanStyle = sanitizeSvgInlineStyleAttr(attr.value);
        if (!cleanStyle) {
          node.removeAttribute(attr.name);
        } else {
          node.setAttribute(attr.name, cleanStyle);
        }
      }
    }
  };

  walk(root);
  if (cleanScope) {
    root.setAttribute("data-svg-scope", cleanScope);
    rewriteScopedSvgIds(root, cleanScope);
  }
  // Rust-sanitized SVG assets intentionally omit the external `xmlns` URL attribute;
  // restore the SVG namespace before mounting into the HTML DOM so shapes actually render.
  if (root.namespaceURI !== SVG_NAMESPACE) {
    return cloneElementInSvgNamespace(root, doc) as unknown as SVGSVGElement;
  }
  return root as unknown as SVGSVGElement;
}
