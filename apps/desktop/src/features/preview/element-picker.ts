import { ulid } from "ulid";
import type { ImageAttachment, PromptDraft } from "../composer/prompt";

export const REDACTED_VALUE = "[REDACTED]";
export const INSPECTOR_UI_ATTR = "data-braid-inspector-ui";
export const MAX_OUTER_HTML_LENGTH = 1200;
export const MAX_TEXT_SUMMARY_LENGTH = 240;
export const MAX_ATTR_VALUE_LENGTH = 160;
export const MAX_DOM_CLONE_DEPTH = 4;
export const MAX_DOM_CLONE_CHILDREN = 12;
export const MAX_PREVIEW_IMAGE_BASE64_LENGTH = 260_000;
export const MAX_PREVIEW_IMAGE_WIDTH = 320;
export const MAX_PREVIEW_IMAGE_HEIGHT = 200;
export const MAX_PICKER_DRAFT_IMAGES = 6;

const PNG_BASE64_MAGIC = "iVBORw0KGgo";
const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;
const REACT_AUTO_ID_RE = /^:[rR][a-zA-Z0-9_-]+:$/;
const SEMANTIC_CLASS_RE = /^[a-zA-Z][a-zA-Z0-9_-]{1,48}$/;
const HASHED_CLASS_RE = /^(?:css|sc|jsx|styled|emotion)-[a-z0-9]{5,}$/i;

const SKIPPED_HTML_TAGS = new Set(["script", "style", "noscript", "template"]);

const SENSITIVE_DATA_KEY_RE =
  /(?:token|secret|auth|password|passwd|pwd|credential|cred|cookie|session|jwt|bearer|apikey|csrf|private|nonce|signing|(?:^|[-_.])key(?:$|[-_.]))/i;

const SENSITIVE_DIRECT_ATTRS = new Set([
  "authorization",
  "x-api-key",
  "x-auth-token",
  "secret",
  "token",
  "password",
  "passwd",
  "credential",
  "cookie",
  "nonce",
]);

const BEARER_AUTH_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/g;
const JWT_TOKEN_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const INLINE_SECRET_KV_RE =
  /\b(password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|token)\s*([:=])\s*(['"]?)([^\s'"&,;)}\]]{4,})\3/gi;
const QUERY_SECRET_PARAM_RE =
  /([?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|session|code)=)([^&#\s]+)/gi;

export const PICKED_STYLE_KEYS = [
  "display",
  "position",
  "width",
  "height",
  "margin",
  "padding",
  "color",
  "backgroundColor",
  "fontSize",
  "fontWeight",
  "borderRadius",
  "gap",
] as const;

export type PickedStyleKey = (typeof PICKED_STYLE_KEYS)[number];

export type PickedElementStyles = Partial<Record<PickedStyleKey, string>>;

export interface PickedElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PickedElementViewport {
  width: number;
  height: number;
}

export interface PickedElementPreviewImage {
  mimeType: "image/png";
  dataBase64: string;
  width: number;
  height: number;
}

export interface PickedElementInfo {
  selector: string;
  tagName: string;
  id?: string;
  classes: string[];
  textSummary: string;
  outerHtml: string;
  computedStyles: PickedElementStyles;
  boundingRect: PickedElementRect;
  pageUrl: string;
  viewport: PickedElementViewport;
  previewImage?: PickedElementPreviewImage | null;
  source: "same-origin" | "bridge";
}

export interface SameOriginPickerOptions {
  pageUrl: string;
  onPick: (picked: PickedElementInfo) => void;
  onPreviewImage?: (
    selector: string,
    previewImage: PickedElementPreviewImage,
  ) => void;
  onCancel: () => void;
}

export interface AppendPickedElementOptions {
  includeImage?: boolean;
  maxImages?: number;
}

export interface AppendPickedElementResult {
  draft: PromptDraft;
  markdown: string;
  imageAttached: boolean;
  imageSkippedByLimit: boolean;
}

function escapeCssIdentifier(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/([^\w-])/g, "\\$1");
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isUniqueSelector(
  doc: Document | null,
  selector: string,
  target: Element,
): boolean {
  if (!doc || !selector) return false;
  try {
    const matches = doc.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === target;
  } catch {
    return false;
  }
}

function isStableId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (REACT_AUTO_ID_RE.test(trimmed)) return false;
  return true;
}

function extractSemanticClasses(el: Element): string[] {
  const result: string[] = [];
  for (const token of Array.from(el.classList)) {
    if (!token || token.startsWith("braid-preview-inspector")) continue;
    if (!SEMANTIC_CLASS_RE.test(token)) continue;
    if (HASHED_CLASS_RE.test(token)) continue;
    result.push(token);
    if (result.length >= 2) break;
  }
  return result;
}

function getNthOfTypeIndex(el: Element): { index: number; total: number } {
  const parent = el.parentElement;
  if (!parent) return { index: 1, total: 1 };
  const tag = el.tagName.toLowerCase();
  let index = 0;
  let total = 0;
  for (const child of Array.from(parent.children)) {
    if (child.tagName.toLowerCase() === tag) {
      total += 1;
      if (child === el) index = total;
    }
  }
  return { index: Math.max(1, index), total: Math.max(1, total) };
}

function buildSegmentForElement(el: Element, includeTestId: boolean): string {
  const tag = el.tagName.toLowerCase();
  const testId = includeTestId ? el.getAttribute("data-testid")?.trim() : "";
  if (testId) {
    const base = `${tag}[data-testid="${escapeCssAttributeValue(testId)}"]`;
    const parent = el.parentElement;
    if (!parent) return base;
    const sameMatches = Array.from(parent.children).filter(
      (child) =>
        child.tagName.toLowerCase() === tag &&
        child.getAttribute("data-testid")?.trim() === testId,
    );
    if (sameMatches.length <= 1) return base;
    const { index } = getNthOfTypeIndex(el);
    return `${base}:nth-of-type(${index})`;
  }

  const classes = extractSemanticClasses(el);
  const classSuffix = classes.map((c) => `.${escapeCssIdentifier(c)}`).join("");
  const base = `${tag}${classSuffix}`;
  const parent = el.parentElement;
  if (!parent) return base;

  const { index, total } = getNthOfTypeIndex(el);
  if (total <= 1) return base;

  if (classes.length > 0) {
    const matchingSiblings = Array.from(parent.children).filter(
      (child) =>
        child.tagName.toLowerCase() === tag &&
        classes.every((c) => child.classList.contains(c)),
    );
    if (matchingSiblings.length === 1) {
      return base;
    }
  }

  return `${base}:nth-of-type(${index})`;
}

/**
 * Generates a stable, concise CSS selector uniquely identifying `el` inside its document.
 * Prefers `data-testid`, then stable `id`, then semantic classes, falling back to an
 * ancestor path with `:nth-of-type(...)` disambiguation.
 */
export function buildStableSelector(el: Element): string {
  const doc = el.ownerDocument;
  const tag = el.tagName.toLowerCase();

  // 1. Prefer unique data-testid attribute.
  const ownTestId = el.getAttribute("data-testid")?.trim();
  if (ownTestId) {
    const attrSel = `[data-testid="${escapeCssAttributeValue(ownTestId)}"]`;
    if (isUniqueSelector(doc, attrSel, el)) return attrSel;
    const tagAttrSel = `${tag}${attrSel}`;
    if (isUniqueSelector(doc, tagAttrSel, el)) return tagAttrSel;
  }

  // 2. Prefer unique stable id.
  const ownId = el.getAttribute("id")?.trim() ?? "";
  if (isStableId(ownId)) {
    const idSel = `#${escapeCssIdentifier(ownId)}`;
    if (isUniqueSelector(doc, idSel, el)) return idSel;
  }

  // 3. Try concise semantic class selector on the target itself.
  const ownClasses = extractSemanticClasses(el);
  if (ownClasses.length > 0) {
    const singleClassSel = `${tag}.${escapeCssIdentifier(ownClasses[0])}`;
    if (isUniqueSelector(doc, singleClassSel, el)) return singleClassSel;
    if (ownClasses.length > 1) {
      const multiClassSel = `${tag}.${ownClasses.map(escapeCssIdentifier).join(".")}`;
      if (isUniqueSelector(doc, multiClassSel, el)) return multiClassSel;
    }
  }

  // 4. Build ancestor path until unique (capped to keep selectors readable).
  const parts: string[] = [buildSegmentForElement(el, true)];
  let current: Element | null = el.parentElement;
  let depth = 0;
  const maxAncestorDepth = 8;

  while (current && depth < maxAncestorDepth) {
    const curTag = current.tagName.toLowerCase();
    if (curTag === "html") break;

    const ancTestId = current.getAttribute("data-testid")?.trim();
    if (ancTestId) {
      const anchor = `[data-testid="${escapeCssAttributeValue(ancTestId)}"]`;
      if (isUniqueSelector(doc, anchor, current)) {
        parts.unshift(anchor);
        if (isUniqueSelector(doc, parts.join(" > "), el)) {
          return parts.join(" > ");
        }
        break;
      }
    }

    const ancId = current.getAttribute("id")?.trim() ?? "";
    if (isStableId(ancId)) {
      const anchor = `#${escapeCssIdentifier(ancId)}`;
      if (isUniqueSelector(doc, anchor, current)) {
        parts.unshift(anchor);
        if (isUniqueSelector(doc, parts.join(" > "), el)) {
          return parts.join(" > ");
        }
        break;
      }
    }

    parts.unshift(buildSegmentForElement(current, false));
    if (isUniqueSelector(doc, parts.join(" > "), el)) {
      return parts.join(" > ");
    }

    if (curTag === "body") break;
    current = current.parentElement;
    depth += 1;
  }

  return parts.join(" > ") || tag;
}

/** Returns true when `el` is a password or sensitive credential `<input>`. */
export function isPasswordLikeInput(el: Element): boolean {
  if (el.tagName.toLowerCase() !== "input") return false;
  const type = (el.getAttribute("type") ?? "").trim().toLowerCase();
  if (type === "password") return true;
  const autocomplete = (el.getAttribute("autocomplete") ?? "")
    .trim()
    .toLowerCase();
  if (
    autocomplete.includes("password") ||
    autocomplete.includes("cc-number") ||
    autocomplete.includes("cc-csc")
  ) {
    return true;
  }
  return false;
}

/** Returns true when an HTML attribute name may carry secrets or auth credentials. */
export function isSensitiveAttributeName(attrName: string): boolean {
  const lower = attrName.trim().toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_DIRECT_ATTRS.has(lower)) return true;
  if (lower.startsWith("data-")) {
    const key = lower.slice("data-".length);
    return SENSITIVE_DATA_KEY_RE.test(key);
  }
  return false;
}

/** Redacts inline credentials, bearer tokens, JWTs, API keys, and sensitive query parameters. */
export function redactSensitiveText(input: string): string {
  if (!input) return "";
  return input
    .replace(BEARER_AUTH_RE, `$1 ${REDACTED_VALUE}`)
    .replace(JWT_TOKEN_RE, REDACTED_VALUE)
    .replace(API_KEY_TOKEN_RE, REDACTED_VALUE)
    .replace(INLINE_SECRET_KV_RE, `$1$2$3${REDACTED_VALUE}$3`)
    .replace(QUERY_SECRET_PARAM_RE, `$1${REDACTED_VALUE}`);
}

function truncateWithSuffix(
  text: string,
  maxLength: number,
  suffix = "…",
): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength <= suffix.length) return suffix.slice(0, maxLength);
  return `${text.slice(0, maxLength - suffix.length)}${suffix}`;
}

function cloneSanitizedElement(
  el: Element,
  targetDoc: Document,
  depth: number,
): Element | null {
  const tag = el.tagName.toLowerCase();
  if (SKIPPED_HTML_TAGS.has(tag)) return null;
  if (el.getAttribute(INSPECTOR_UI_ATTR) === "true") return null;

  const clone = targetDoc.createElement(tag);
  const passwordInput = isPasswordLikeInput(el);

  for (const attr of Array.from(el.attributes)) {
    const lowerName = attr.name.toLowerCase();
    // Strip inline JS handlers and inspector markers.
    if (lowerName.startsWith("on") || lowerName === INSPECTOR_UI_ATTR) continue;

    if (passwordInput && lowerName === "value") {
      clone.setAttribute("value", REDACTED_VALUE);
      continue;
    }

    if (isSensitiveAttributeName(attr.name)) {
      clone.setAttribute(attr.name, REDACTED_VALUE);
      continue;
    }

    const sanitizedVal = truncateWithSuffix(
      redactSensitiveText(attr.value),
      MAX_ATTR_VALUE_LENGTH,
    );
    clone.setAttribute(attr.name, sanitizedVal);
  }

  // Ensure password inputs never leak runtime .value and always redact when non-empty.
  if (passwordInput && !clone.hasAttribute("value")) {
    const runtimeValue = (el as HTMLInputElement).value;
    if (typeof runtimeValue === "string" && runtimeValue.length > 0) {
      clone.setAttribute("value", REDACTED_VALUE);
    }
  }

  if (depth >= MAX_DOM_CLONE_DEPTH) {
    if (el.childNodes.length > 0) {
      clone.appendChild(targetDoc.createTextNode("…"));
    }
    return clone;
  }

  let keptChildren = 0;
  let truncatedChildren = false;

  for (const child of Array.from(el.childNodes)) {
    if (keptChildren >= MAX_DOM_CLONE_CHILDREN) {
      truncatedChildren = true;
      break;
    }

    if (child.nodeType === 3) {
      // Text node
      const rawText = child.textContent ?? "";
      const normalized = rawText.replace(/\s+/g, " ");
      if (!normalized.trim()) continue;
      clone.appendChild(
        targetDoc.createTextNode(
          truncateWithSuffix(
            redactSensitiveText(normalized.trim()),
            MAX_TEXT_SUMMARY_LENGTH,
          ),
        ),
      );
      keptChildren += 1;
    } else if (child.nodeType === 1) {
      // Element node
      const childEl = child as Element;
      const clonedChild = cloneSanitizedElement(childEl, targetDoc, depth + 1);
      if (clonedChild) {
        clone.appendChild(clonedChild);
        keptChildren += 1;
      }
    }
  }

  if (truncatedChildren) {
    clone.appendChild(targetDoc.createTextNode("…"));
  }

  return clone;
}

/**
 * Produces a compact, redacted outerHTML representation of `el`, stripping scripts/styles,
 * redacting password inputs and sensitive attributes/text, and strictly enforcing `maxLength`.
 */
export function sanitizeElementHtml(
  el: Element,
  maxLength = MAX_OUTER_HTML_LENGTH,
): string {
  const targetDoc =
    el.ownerDocument ??
    (typeof document !== "undefined" ? document : undefined);
  if (!targetDoc) return "";

  const sanitized = cloneSanitizedElement(el, targetDoc, 0);
  if (!sanitized) return "";

  const html = redactSensitiveText(sanitized.outerHTML).trim();
  if (html.length <= maxLength) return html;
  return truncateWithSuffix(html, maxLength, "<!-- truncated -->");
}

/**
 * Sanitizes an untrusted raw HTML string (for example received across a postMessage bridge)
 * using an inert DOMParser document so scripts cannot run and sensitive values are redacted.
 */
export function sanitizeRawHtmlString(
  rawHtml: string,
  maxLength = MAX_OUTER_HTML_LENGTH,
): string {
  const trimmed = rawHtml.trim();
  if (!trimmed) return "";

  if (typeof DOMParser !== "undefined") {
    try {
      const parsed = new DOMParser().parseFromString(trimmed, "text/html");
      const firstEl = parsed.body.firstElementChild;
      if (firstEl) {
        return sanitizeElementHtml(firstEl, maxLength);
      }
    } catch {
      // Fall back to text redaction below.
    }
  }

  const fallback = redactSensitiveText(trimmed);
  if (fallback.length <= maxLength) return fallback;
  return truncateWithSuffix(fallback, maxLength, "<!-- truncated -->");
}

function collectVisibleTextParts(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) out.push(text);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (SKIPPED_HTML_TAGS.has(tag)) return;
  if (el.getAttribute(INSPECTOR_UI_ATTR) === "true") return;
  if (isPasswordLikeInput(el)) return;

  for (const child of Array.from(el.childNodes)) {
    collectVisibleTextParts(child, out);
  }
}

/** Extracts a single-line, redacted visible text summary for `el`. */
export function extractVisibleTextSummary(
  el: Element,
  maxLength = MAX_TEXT_SUMMARY_LENGTH,
): string {
  if (isPasswordLikeInput(el)) return "";
  const parts: string[] = [];
  collectVisibleTextParts(el, parts);
  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return "";
  return truncateWithSuffix(redactSensitiveText(joined), maxLength);
}

/** Reads the curated set of computed style properties from `el`. */
export function extractComputedStyles(
  el: Element,
  win?: Window | null,
): PickedElementStyles {
  const styles: PickedElementStyles = {};
  const view = win ?? el.ownerDocument?.defaultView;
  let computed: CSSStyleDeclaration | null = null;
  if (view && typeof view.getComputedStyle === "function") {
    try {
      computed = view.getComputedStyle(el);
    } catch {
      computed = null;
    }
  }

  const inlineStyle = "style" in el ? (el as HTMLElement).style : undefined;

  for (const key of PICKED_STYLE_KEYS) {
    const raw = computed?.[key] || inlineStyle?.[key];
    if (typeof raw === "string") {
      const value = raw.trim();
      if (value) {
        styles[key] = redactSensitiveText(value).slice(0, 120);
      }
    }
  }

  return styles;
}

function safeRound(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : 0;
}

/** Reads the element's bounding box rounded to integer CSS pixels. */
export function extractBoundingRect(el: Element): PickedElementRect {
  try {
    const rect = el.getBoundingClientRect();
    return {
      x: safeRound(rect.x),
      y: safeRound(rect.y),
      width: Math.max(0, safeRound(rect.width)),
      height: Math.max(0, safeRound(rect.height)),
    };
  } catch {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
}

/** Reads the inspected window's viewport dimensions. */
export function extractViewport(doc: Document | null): PickedElementViewport {
  const win = doc?.defaultView;
  const width =
    win && Number.isFinite(win.innerWidth) && win.innerWidth > 0
      ? win.innerWidth
      : (doc?.documentElement?.clientWidth ?? 0);
  const height =
    win && Number.isFinite(win.innerHeight) && win.innerHeight > 0
      ? win.innerHeight
      : (doc?.documentElement?.clientHeight ?? 0);
  return {
    width: Math.max(0, safeRound(width)),
    height: Math.max(0, safeRound(height)),
  };
}

/** Collects structured, sanitized metadata synchronously for a same-origin DOM element. */
export function collectElementInfo(
  el: Element,
  options: { pageUrl: string; source?: "same-origin" | "bridge" },
): PickedElementInfo {
  const doc = el.ownerDocument;
  const rawId = el.getAttribute("id")?.trim();
  return {
    selector: buildStableSelector(el),
    tagName: el.tagName.toLowerCase(),
    id: rawId || undefined,
    classes: Array.from(el.classList).filter(
      (token) => token && !token.startsWith("braid-preview-inspector"),
    ),
    textSummary: extractVisibleTextSummary(el),
    outerHtml: sanitizeElementHtml(el),
    computedStyles: extractComputedStyles(el, doc?.defaultView),
    boundingRect: extractBoundingRect(el),
    pageUrl: options.pageUrl,
    viewport: extractViewport(doc),
    previewImage: null,
    source: options.source ?? "same-origin",
  };
}

/** Validates that a base64 payload represents a bounded, genuine PNG image. */
export function isValidPngBase64(dataBase64: string): boolean {
  if (typeof dataBase64 !== "string") return false;
  const trimmed = dataBase64.trim();
  if (!trimmed || trimmed.length > MAX_PREVIEW_IMAGE_BASE64_LENGTH) {
    return false;
  }
  if (!trimmed.startsWith(PNG_BASE64_MAGIC)) return false;
  return BASE64_RE.test(trimmed);
}

/**
 * Best-effort PNG thumbnail capture via SVG `foreignObject` -> Canvas.
 * Uses only the already-sanitized outerHTML and silently degrades to `null`
 * in unsupported environments (jsdom, tainted canvas, zero-size elements, timeouts).
 */
export async function captureElementPreviewImage(
  rect: PickedElementRect,
  sanitizedHtml: string,
  styles: PickedElementStyles,
): Promise<PickedElementPreviewImage | null> {
  if (
    rect.width < 2 ||
    rect.height < 2 ||
    !sanitizedHtml.trim() ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return null;
  }

  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    canvas = document.createElement("canvas");
    ctx = canvas.getContext("2d");
  } catch {
    return null;
  }
  if (!ctx) return null;

  const scale = Math.min(
    1,
    MAX_PREVIEW_IMAGE_WIDTH / rect.width,
    MAX_PREVIEW_IMAGE_HEIGHT / rect.height,
  );
  const targetWidth = Math.max(1, Math.round(rect.width * scale));
  const targetHeight = Math.max(1, Math.round(rect.height * scale));
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  // Strip external resource references that could taint the canvas.
  const safeMarkup = sanitizedHtml
    .replace(/\bsrc\s*=\s*(['"])https?:\/\/[^'"]*\1/gi, 'src=""')
    .replace(/url\(\s*['"]?https?:\/\/[^)]+\)/gi, "none");

  const inlineStyle = [
    "margin:0",
    "box-sizing:border-box",
    "overflow:hidden",
    styles.color ? `color:${styles.color}` : "",
    styles.backgroundColor ? `background:${styles.backgroundColor}` : "",
    styles.fontSize ? `font-size:${styles.fontSize}` : "",
    styles.fontWeight ? `font-weight:${styles.fontWeight}` : "",
    styles.padding ? `padding:${styles.padding}` : "",
    styles.borderRadius ? `border-radius:${styles.borderRadius}` : "",
    `width:${rect.width}px`,
    `height:${rect.height}px`,
  ]
    .filter(Boolean)
    .join(";");

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.width}" height="${rect.height}">` +
    `<foreignObject width="100%" height="100%">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" style="${inlineStyle}">${safeMarkup}</div>` +
    `</foreignObject></svg>`;

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  return new Promise<PickedElementPreviewImage | null>((resolve) => {
    let settled = false;
    const finish = (value: PickedElementPreviewImage | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };

    const timer = window.setTimeout(() => finish(null), 500);
    const img = new Image();
    img.onload = () => {
      try {
        ctx.clearRect(0, 0, targetWidth, targetHeight);
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
        const pngUrl = canvas.toDataURL("image/png");
        const prefix = "data:image/png;base64,";
        if (!pngUrl.startsWith(prefix)) {
          finish(null);
          return;
        }
        const dataBase64 = pngUrl.slice(prefix.length);
        if (!isValidPngBase64(dataBase64)) {
          finish(null);
          return;
        }
        finish({
          mimeType: "image/png",
          dataBase64,
          width: targetWidth,
          height: targetHeight,
        });
      } catch {
        // Canvas tainted or blocked: silently degrade.
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = svgDataUrl;
  });
}

function readHostThemeVar(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallback;
  }
  try {
    const val = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    return val || fallback;
  } catch {
    return fallback;
  }
}

/**
 * Attaches a lightweight hover highlight overlay and click-capture listener
 * to a same-origin iframe document. Returns a cleanup function that restores
 * all DOM nodes, styles, and listeners.
 */
export function attachSameOriginPicker(
  doc: Document,
  options: SameOriginPickerOptions,
): () => void {
  const win = doc.defaultView;
  const root = doc.body ?? doc.documentElement;
  if (!root) {
    return () => {};
  }

  const accent = readHostThemeVar("--accent", "#6e8cff");
  const badgeBg = readHostThemeVar("--bg-elevated", "#21242a");
  const badgeFg = readHostThemeVar("--text-primary", "#eceef1");
  const badgeBorder = readHostThemeVar("--border-strong", "#373d48");

  const overlay = doc.createElement("div");
  overlay.setAttribute(INSPECTOR_UI_ATTR, "true");
  overlay.style.cssText = [
    "position:fixed",
    "top:0",
    "left:0",
    "width:0",
    "height:0",
    "pointer-events:none",
    "z-index:2147483646",
    "box-sizing:border-box",
    `border:2px solid ${accent}`,
    `background:color-mix(in srgb, ${accent} 14%, transparent)`,
    "border-radius:3px",
    "display:none",
  ].join(";");

  const label = doc.createElement("div");
  label.setAttribute(INSPECTOR_UI_ATTR, "true");
  label.style.cssText = [
    "position:fixed",
    "top:0",
    "left:0",
    "pointer-events:none",
    "z-index:2147483647",
    "padding:2px 6px",
    "border-radius:4px",
    `background:${badgeBg}`,
    `color:${badgeFg}`,
    `border:1px solid ${badgeBorder}`,
    "font-family:monospace",
    "font-size:11px",
    "line-height:1.35",
    "white-space:nowrap",
    "max-width:300px",
    "overflow:hidden",
    "text-overflow:ellipsis",
    "display:none",
  ].join(";");

  root.appendChild(overlay);
  root.appendChild(label);

  const prevCursor = doc.documentElement?.style.cursor ?? "";
  if (doc.documentElement) {
    doc.documentElement.style.cursor = "crosshair";
  }

  let hoveredElement: Element | null = null;
  let disposed = false;

  const isInspectorNode = (node: EventTarget | null): boolean => {
    if (!node || typeof node !== "object" || !("closest" in node)) return false;
    try {
      return Boolean(
        (node as Element).closest?.(`[${INSPECTOR_UI_ATTR}="true"]`),
      );
    } catch {
      return false;
    }
  };

  const updateHighlight = (el: Element | null) => {
    if (!el?.isConnected) {
      overlay.style.display = "none";
      label.style.display = "none";
      return;
    }
    const rect = el.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = `${Math.round(rect.left)}px`;
    overlay.style.top = `${Math.round(rect.top)}px`;
    overlay.style.width = `${Math.max(0, Math.round(rect.width))}px`;
    overlay.style.height = `${Math.max(0, Math.round(rect.height))}px`;

    const sel = buildStableSelector(el);
    const dims = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
    label.textContent = `${sel} · ${dims}`;
    label.style.display = "block";
    const labelTop = rect.top >= 24 ? rect.top - 22 : rect.bottom + 4;
    label.style.left = `${Math.max(4, Math.round(rect.left))}px`;
    label.style.top = `${Math.max(4, Math.round(labelTop))}px`;
  };

  const handleMove = (event: MouseEvent) => {
    const target = event.target;
    if (
      !target ||
      typeof target !== "object" ||
      typeof (target as Element).tagName !== "string"
    ) {
      return;
    }
    if (isInspectorNode(target)) return;
    hoveredElement = target as Element;
    updateHighlight(hoveredElement);
  };

  const handleClick = (event: MouseEvent) => {
    const target = event.target;
    if (!target || typeof (target as Element).tagName !== "string") return;
    if (isInspectorNode(target)) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const el = target as Element;
    const picked = collectElementInfo(el, {
      pageUrl: options.pageUrl,
      source: "same-origin",
    });
    options.onPick(picked);

    if (options.onPreviewImage) {
      void captureElementPreviewImage(
        picked.boundingRect,
        picked.outerHtml,
        picked.computedStyles,
      ).then((previewImage) => {
        if (!disposed && previewImage) {
          options.onPreviewImage?.(picked.selector, previewImage);
        }
      });
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      options.onCancel();
    }
  };

  const handleViewportChange = () => {
    if (hoveredElement) updateHighlight(hoveredElement);
  };

  doc.addEventListener("mousemove", handleMove, true);
  doc.addEventListener("click", handleClick, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  win?.addEventListener("scroll", handleViewportChange, true);
  win?.addEventListener("resize", handleViewportChange);

  return () => {
    disposed = true;
    doc.removeEventListener("mousemove", handleMove, true);
    doc.removeEventListener("click", handleClick, true);
    doc.removeEventListener("keydown", handleKeyDown, true);
    win?.removeEventListener("scroll", handleViewportChange, true);
    win?.removeEventListener("resize", handleViewportChange);
    if (doc.documentElement) {
      doc.documentElement.style.cursor = prevCursor;
    }
    overlay.remove();
    label.remove();
  };
}

function codeFenceFor(snippet: string): string {
  let longestRun = 0;
  const matches = snippet.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longestRun) longestRun = run.length;
    }
  }
  return "`".repeat(Math.max(3, longestRun + 1));
}

/** Formats a picked element (and optional user change request) into a structured Markdown context block. */
export function formatPickedElementContext(
  picked: PickedElementInfo,
  note?: string,
): string {
  const lines: string[] = [
    "## Selected Preview Element",
    "",
    `- **Page**: \`${picked.pageUrl}\` (viewport ${picked.viewport.width}×${picked.viewport.height})`,
    `- **Selector**: \`${picked.selector}\``,
    `- **Tag**: \`<${picked.tagName}>\``,
    `- **Bounds**: \`x=${picked.boundingRect.x}, y=${picked.boundingRect.y}, width=${picked.boundingRect.width}, height=${picked.boundingRect.height}\``,
  ];

  const cleanText = redactSensitiveText(picked.textSummary).trim();
  if (cleanText) {
    lines.push(`- **Text**: ${cleanText}`);
  }

  const styleEntries = PICKED_STYLE_KEYS.map((key) => {
    const val = picked.computedStyles[key]?.trim();
    return val ? `${key}: ${redactSensitiveText(val)}` : null;
  }).filter((item): item is string => item !== null);

  if (styleEntries.length > 0) {
    lines.push(`- **Computed Styles**: \`${styleEntries.join("; ")}\``);
  }

  const cleanHtml = redactSensitiveText(picked.outerHtml).trim();
  if (cleanHtml) {
    const fence = codeFenceFor(cleanHtml);
    lines.push("", `${fence}html`, cleanHtml, fence);
  }

  const cleanNote = note?.replace(/\r\n/g, "\n").trim();
  if (cleanNote) {
    lines.push("", `**Requested Change**: ${cleanNote}`);
  }

  return lines.join("\n");
}

function buildElementImageFilename(picked: PickedElementInfo): string {
  const safeTag =
    picked.tagName.replace(/[^a-z0-9_-]/gi, "").toLowerCase() || "element";
  return `preview-${safeTag}.png`;
}

/**
 * Pure draft updater that appends formatted picked-element context to `draft.text`
 * and optionally attaches its validated PNG thumbnail to `draft.images` within the cap.
 */
export function appendPickedElementToDraft(
  draft: PromptDraft,
  picked: PickedElementInfo,
  note?: string,
  options?: AppendPickedElementOptions,
): AppendPickedElementResult {
  const markdown = formatPickedElementContext(picked, note);
  const existingText = draft.text.replace(/\s+$/, "");
  const nextText = existingText
    ? `${existingText}\n\n${markdown}\n`
    : `${markdown}\n`;

  const includeImage = options?.includeImage ?? true;
  const maxImages = options?.maxImages ?? MAX_PICKER_DRAFT_IMAGES;
  let nextImages: readonly ImageAttachment[] = draft.images;
  let imageAttached = false;
  let imageSkippedByLimit = false;

  if (
    includeImage &&
    picked.previewImage &&
    picked.previewImage.mimeType === "image/png" &&
    isValidPngBase64(picked.previewImage.dataBase64)
  ) {
    if (draft.images.length < maxImages) {
      nextImages = [
        ...draft.images,
        {
          id: ulid(),
          name: buildElementImageFilename(picked),
          mimeType: "image/png",
          dataBase64: picked.previewImage.dataBase64.trim(),
        },
      ];
      imageAttached = true;
    } else {
      imageSkippedByLimit = true;
    }
  }

  return {
    draft: {
      ...draft,
      text: nextText,
      images: nextImages,
    },
    markdown,
    imageAttached,
    imageSkippedByLimit,
  };
}
