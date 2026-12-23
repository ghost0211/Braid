import type { SkinContrastWarning, SkinVariants } from "@braid/protocol-ts";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 15 * 1024 * 1024;
export const MAX_FONT_BYTES = 10 * 1024 * 1024;
export const MAX_SVG_CSS_BYTES = 512 * 1024;
export const MAX_TOTAL_SKIN_BYTES = 25 * 1024 * 1024;
export const MAX_SCENE_EFFECTS = 24;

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

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

function decodeCssEscapes(css: string): string {
  return css.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_, hex, ch) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    }
    return ch ?? "";
  });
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
    if (lower.includes("file://")) {
      push("forbiddenProtocol", "file://");
    }
    if (lower.includes("data:")) {
      push("forbiddenProtocol", "data:");
    }
    if (lower.includes("http://")) {
      push("forbiddenExternalUrl", "http://");
    }
    if (lower.includes("https://")) {
      push("forbiddenExternalUrl", "https://");
    }
  }

  for (const match of stripped.matchAll(/url\(\s*([^)]*?)\s*\)/gi)) {
    const rawArg = String(match[1] ?? "").trim();
    const unquoted =
      (rawArg.startsWith('"') && rawArg.endsWith('"')) ||
      (rawArg.startsWith("'") && rawArg.endsWith("'"))
        ? rawArg.slice(1, -1).trim()
        : rawArg;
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
  const stripped = stripCssComments(css);
  const unescaped = decodeCssEscapes(stripped);

  for (const candidate of [stripped, unescaped]) {
    const lower = candidate.toLowerCase();
    if (FORBIDDEN_CSS_PATTERNS.some((pat) => lower.includes(pat))) {
      return null;
    }
    if (
      lower.includes("http://") ||
      lower.includes("https://") ||
      lower.includes("file://") ||
      lower.includes("data:")
    ) {
      return null;
    }
  }

  // Rewrite every url(...) strictly from asset:// -> resolved blob URL.
  let unsafe = false;
  const rewritten = stripped.replace(/url\(\s*([^)]*?)\s*\)/gi, (_, rawArg) => {
    const arg = String(rawArg).trim();
    const unquoted =
      (arg.startsWith('"') && arg.endsWith('"')) ||
      (arg.startsWith("'") && arg.endsWith("'"))
        ? arg.slice(1, -1).trim()
        : arg;
    if (!/^asset:\/\//i.test(unquoted)) {
      unsafe = true;
      return "none";
    }
    const rel = normalizeSafeAssetPath(unquoted.slice("asset://".length));
    if (!rel) {
      unsafe = true;
      return "none";
    }
    const blobUrl = resolveAssetUrl(rel);
    if (!blobUrl) {
      unsafe = true;
      return "none";
    }
    return `url("${blobUrl}")`;
  });

  if (unsafe) return null;
  return rewritten;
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
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "handler",
  "discard",
  "style",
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

export function parseSafeSvgElement(rawSvg: string): SVGSVGElement | null {
  if (typeof DOMParser === "undefined") return null;
  if (!rawSvg || rawSvg.includes("\0")) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (root?.tagName.toLowerCase() !== "svg") return null;

  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      const local = (child.localName || child.tagName).toLowerCase();
      if (FORBIDDEN_SVG_ELEMENTS.has(local)) {
        child.remove();
        continue;
      }
      walk(child);
    }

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
      if (
        localName === "style" &&
        (compactVal.includes("url(") ||
          compactVal.includes("expression(") ||
          compactVal.includes("@import") ||
          compactVal.includes("behavior:") ||
          compactVal.includes("-moz-binding"))
      ) {
        node.removeAttribute(attr.name);
      }
    }
  };

  walk(root);
  // Rust-sanitized SVG assets intentionally omit the external `xmlns` URL attribute;
  // restore the SVG namespace before mounting into the HTML DOM so shapes actually render.
  if (root.namespaceURI !== SVG_NAMESPACE) {
    return cloneElementInSvgNamespace(root, doc) as unknown as SVGSVGElement;
  }
  return root as unknown as SVGSVGElement;
}
