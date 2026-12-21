import {
  isValidPngBase64,
  MAX_OUTER_HTML_LENGTH,
  MAX_TEXT_SUMMARY_LENGTH,
  PICKED_STYLE_KEYS,
  type PickedElementInfo,
  type PickedElementPreviewImage,
  type PickedElementStyles,
  redactSensitiveText,
  sanitizeRawHtmlString,
} from "./element-picker";
import { normalizePreviewUrl } from "./url";

export const PREVIEW_INSPECTOR_PROTOCOL = "braid:preview-inspector/v1" as const;

export type InspectorChannelStatus =
  | "idle"
  | "disabled-external"
  | "same-origin"
  | "bridge-connected"
  | "cross-origin";

export type HostToBridgeMessage =
  | { protocol: typeof PREVIEW_INSPECTOR_PROTOCOL; type: "ping" }
  | { protocol: typeof PREVIEW_INSPECTOR_PROTOCOL; type: "start" }
  | { protocol: typeof PREVIEW_INSPECTOR_PROTOCOL; type: "stop" };

export type BridgeToHostMessage =
  | {
      protocol: typeof PREVIEW_INSPECTOR_PROTOCOL;
      type: "ready";
      pageUrl?: string;
    }
  | {
      protocol: typeof PREVIEW_INSPECTOR_PROTOCOL;
      type: "cancelled";
    }
  | {
      protocol: typeof PREVIEW_INSPECTOR_PROTOCOL;
      type: "picked";
      payload: PickedElementInfo;
    };

export interface BridgeValidationContext {
  expectedSource: MessageEventSource | null;
  expectedUrl: string | null;
}

export type BridgeValidationFailureReason =
  | "no-expected-url"
  | "non-local-url"
  | "invalid-origin"
  | "non-local-origin"
  | "origin-mismatch"
  | "source-mismatch"
  | "invalid-protocol"
  | "invalid-message";

export type BridgeValidationResult =
  | { ok: true; message: BridgeToHostMessage; origin: string }
  | { ok: false; reason: BridgeValidationFailureReason };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeFiniteInt(value: unknown, nonNegative = false): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  return nonNegative ? Math.max(0, rounded) : rounded;
}

function sanitizeBridgeStyles(raw: unknown): PickedElementStyles {
  const result: PickedElementStyles = {};
  if (!isPlainRecord(raw)) return result;
  for (const key of PICKED_STYLE_KEYS) {
    const val = raw[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) {
        result[key] = redactSensitiveText(trimmed).slice(0, 120);
      }
    }
  }
  return result;
}

function sanitizeBridgePreviewImage(
  raw: unknown,
): PickedElementPreviewImage | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.mimeType !== "image/png") return null;
  if (typeof raw.dataBase64 !== "string") return null;
  const cleanBase64 = raw.dataBase64.trim();
  if (!isValidPngBase64(cleanBase64)) return null;
  return {
    mimeType: "image/png",
    dataBase64: cleanBase64,
    width: safeFiniteInt(raw.width, true),
    height: safeFiniteInt(raw.height, true),
  };
}

function sanitizeBridgePickedPayload(
  raw: unknown,
  fallbackPageUrl: string,
  expectedOrigin: string,
): PickedElementInfo | null {
  if (!isPlainRecord(raw)) return null;

  const selector =
    typeof raw.selector === "string" ? raw.selector.trim().slice(0, 400) : "";
  const rawTag =
    typeof raw.tagName === "string"
      ? raw.tagName.trim().toLowerCase().slice(0, 64)
      : "";
  if (!selector || !rawTag || !/^[a-z][a-z0-9:-]*$/.test(rawTag)) {
    return null;
  }

  const rawId =
    typeof raw.id === "string" ? raw.id.trim().slice(0, 120) : undefined;
  const classes = Array.isArray(raw.classes)
    ? raw.classes
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 24)
    : [];

  const rawText =
    typeof raw.textSummary === "string" ? raw.textSummary.trim() : "";
  const textSummary = redactSensitiveText(rawText)
    .replace(/\s+/g, " ")
    .slice(0, MAX_TEXT_SUMMARY_LENGTH);

  const rawHtml = typeof raw.outerHtml === "string" ? raw.outerHtml : "";
  const outerHtml = sanitizeRawHtmlString(rawHtml, MAX_OUTER_HTML_LENGTH);

  const rectRaw = isPlainRecord(raw.boundingRect) ? raw.boundingRect : {};
  const viewportRaw = isPlainRecord(raw.viewport) ? raw.viewport : {};

  let pageUrl = fallbackPageUrl;
  if (typeof raw.pageUrl === "string") {
    const checkedUrl = normalizePreviewUrl(raw.pageUrl);
    if (
      checkedUrl.ok &&
      checkedUrl.isLocal &&
      checkedUrl.parsed.origin === expectedOrigin
    ) {
      pageUrl = checkedUrl.url;
    }
  }

  return {
    selector,
    tagName: rawTag,
    id: rawId || undefined,
    classes,
    textSummary,
    outerHtml,
    computedStyles: sanitizeBridgeStyles(raw.computedStyles),
    boundingRect: {
      x: safeFiniteInt(rectRaw.x, false),
      y: safeFiniteInt(rectRaw.y, false),
      width: safeFiniteInt(rectRaw.width, true),
      height: safeFiniteInt(rectRaw.height, true),
    },
    pageUrl,
    viewport: {
      width: safeFiniteInt(viewportRaw.width, true),
      height: safeFiniteInt(viewportRaw.height, true),
    },
    previewImage: sanitizeBridgePreviewImage(raw.previewImage),
    source: "bridge",
  };
}

/**
 * Validates an incoming `window` `MessageEvent` against the strict `braid:preview-inspector/v1`
 * security invariants:
 * 1. The active preview URL must be a valid local URL (`isLocal === true`).
 * 2. `event.origin` must be a valid local origin strictly matching the active preview URL's origin.
 * 3. `event.source` must strictly match `iframe.contentWindow`.
 * 4. `event.data.protocol` must equal `braid:preview-inspector/v1`.
 * 5. Payloads are validated and re-sanitized on the host side.
 */
export function validateBridgeMessageEvent(
  event: Pick<MessageEvent, "origin" | "source" | "data">,
  ctx: BridgeValidationContext,
): BridgeValidationResult {
  if (!ctx.expectedUrl) {
    return { ok: false, reason: "no-expected-url" };
  }
  const expected = normalizePreviewUrl(ctx.expectedUrl);
  if (!expected.ok) {
    return { ok: false, reason: "no-expected-url" };
  }
  if (!expected.isLocal) {
    return { ok: false, reason: "non-local-url" };
  }

  if (
    typeof event.origin !== "string" ||
    !event.origin ||
    event.origin === "null" ||
    event.origin === "*"
  ) {
    return { ok: false, reason: "invalid-origin" };
  }
  const parsedOrigin = normalizePreviewUrl(event.origin);
  if (!parsedOrigin.ok) {
    return { ok: false, reason: "invalid-origin" };
  }
  if (!parsedOrigin.isLocal) {
    return { ok: false, reason: "non-local-origin" };
  }
  if (parsedOrigin.parsed.origin !== expected.parsed.origin) {
    return { ok: false, reason: "origin-mismatch" };
  }

  if (!ctx.expectedSource || event.source !== ctx.expectedSource) {
    return { ok: false, reason: "source-mismatch" };
  }

  if (!isPlainRecord(event.data)) {
    return { ok: false, reason: "invalid-protocol" };
  }
  if (event.data.protocol !== PREVIEW_INSPECTOR_PROTOCOL) {
    return { ok: false, reason: "invalid-protocol" };
  }

  const type = event.data.type;
  if (type === "ready" || type === "pong") {
    let pageUrl: string | undefined;
    if (typeof event.data.pageUrl === "string") {
      const checked = normalizePreviewUrl(event.data.pageUrl);
      if (
        checked.ok &&
        checked.isLocal &&
        checked.parsed.origin === expected.parsed.origin
      ) {
        pageUrl = checked.url;
      }
    }
    return {
      ok: true,
      origin: expected.parsed.origin,
      message: {
        protocol: PREVIEW_INSPECTOR_PROTOCOL,
        type: "ready",
        pageUrl,
      },
    };
  }

  if (type === "cancelled") {
    return {
      ok: true,
      origin: expected.parsed.origin,
      message: {
        protocol: PREVIEW_INSPECTOR_PROTOCOL,
        type: "cancelled",
      },
    };
  }

  if (type === "picked") {
    const payload = sanitizeBridgePickedPayload(
      event.data.payload,
      expected.url,
      expected.parsed.origin,
    );
    if (!payload) {
      return { ok: false, reason: "invalid-message" };
    }
    return {
      ok: true,
      origin: expected.parsed.origin,
      message: {
        protocol: PREVIEW_INSPECTOR_PROTOCOL,
        type: "picked",
        payload,
      },
    };
  }

  return { ok: false, reason: "invalid-message" };
}

/**
 * Sends a typed `braid:preview-inspector/v1` control message to a local preview iframe,
 * targeting strictly the validated local origin (never `"*"`).
 */
export function postBridgeCommand(
  iframe: HTMLIFrameElement | null,
  currentUrl: string | null,
  type: HostToBridgeMessage["type"],
): boolean {
  if (!iframe || !currentUrl) return false;
  const normalized = normalizePreviewUrl(currentUrl);
  if (!normalized.ok || !normalized.isLocal) return false;
  const targetWindow = iframe.contentWindow;
  if (!targetWindow) return false;

  const message: HostToBridgeMessage = {
    protocol: PREVIEW_INSPECTOR_PROTOCOL,
    type,
  };
  try {
    targetWindow.postMessage(message, normalized.parsed.origin);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether `iframe` exposes an accessible same-origin `Document` for direct picking.
 * Avoids mistaking an unloaded cross-origin iframe's initial empty `about:blank` frame
 * for a same-origin page.
 */
export function getAccessibleSameOriginDocument(
  iframe: HTMLIFrameElement | null,
  currentUrl: string | null,
): Document | null {
  if (!iframe) return null;

  let doc: Document | null = null;
  let docHref = "";
  try {
    doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win || !doc.documentElement) return null;
    docHref = win.location.href;
  } catch {
    return null;
  }

  if (iframe.hasAttribute("srcdoc")) {
    return doc;
  }

  if (!currentUrl) return null;
  const normalized = normalizePreviewUrl(currentUrl);
  if (!normalized.ok || !normalized.isLocal) return null;

  const hostOrigin =
    typeof window !== "undefined" ? window.location.origin : "";
  if (hostOrigin && normalized.parsed.origin === hostOrigin) {
    return doc;
  }

  try {
    if (docHref && docHref !== "about:blank") {
      const parsedDoc = new URL(docHref);
      if (parsedDoc.origin === normalized.parsed.origin) {
        return doc;
      }
    }
  } catch {
    return null;
  }

  // Allow explicitly populated same-origin test/srcDoc documents whose location remains about:blank.
  if (docHref === "about:blank" && (doc.body?.childElementCount ?? 0) > 0) {
    return doc;
  }

  return null;
}

/** Builds the lightweight JavaScript body used by both `<script>` and Vite serve-only bridge snippets. */
export function buildBridgeScriptSource(): string {
  return `(() => {
  if (window.parent === window || window.__BRAID_PREVIEW_INSPECTOR__) return;
  const host = location.hostname.toLowerCase();
  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    /^10\\./.test(host) ||
    /^192\\.168\\./.test(host) ||
    /^172\\.(1[6-9]|2\\d|3[01])\\./.test(host);
  if (!isLocal) return;
  window.__BRAID_PREVIEW_INSPECTOR__ = true;

  const PROTOCOL = "${PREVIEW_INSPECTOR_PROTOCOL}";
  const REDACTED = "[REDACTED]";
  const UI_ATTR = "data-braid-inspector-ui";
  const STYLE_KEYS = ["display","position","width","height","margin","padding","color","backgroundColor","fontSize","fontWeight","borderRadius","gap"];
  const SENSITIVE_DATA_RE = /(?:token|secret|auth|password|passwd|pwd|credential|cred|cookie|session|jwt|bearer|apikey|csrf|private|nonce|(?:^|[-_.])key(?:$|[-_.]))/i;
  let active = false;
  let hostOrigin = "*";
  let overlay = null;
  let label = null;
  let prevCursor = "";

  const post = (msg) => {
    try { window.parent.postMessage({ protocol: PROTOCOL, ...msg }, hostOrigin || "*"); } catch {}
  };

  const redact = (text) =>
    String(text || "")
      .replace(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{8,}\\b/g, "$1 " + REDACTED)
      .replace(/\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g, REDACTED)
      .replace(/\\b(password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token)\\s*([:=])\\s*(['"]?)([^\\s'"&,;)}\\]]{4,})\\3/gi, "$1$2$3" + REDACTED + "$3");

  const esc = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/([^\\w-])/g, "\\\\$1"));
  const unique = (sel, el) => { try { const m = document.querySelectorAll(sel); return m.length === 1 && m[0] === el; } catch { return false; } };

  const buildSelector = (el) => {
    const tid = el.getAttribute("data-testid")?.trim();
    if (tid) {
      const s = '[data-testid="' + tid.replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"') + '"]';
      if (unique(s, el)) return s;
    }
    const id = el.getAttribute("id")?.trim();
    if (id && !/^:[rR][a-zA-Z0-9_-]+:$/.test(id)) {
      const s = "#" + esc(id);
      if (unique(s, el)) return s;
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && depth < 8 && cur.tagName !== "HTML"; depth++) {
      const tag = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).filter((c) => /^[a-zA-Z][a-zA-Z0-9_-]{1,40}$/.test(c)).slice(0, 2);
      let seg = tag + cls.map((c) => "." + esc(c)).join("");
      const p = cur.parentElement;
      if (p) {
        const same = Array.from(p.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      if (unique(parts.join(" > "), el)) return parts.join(" > ");
      if (tag === "body") break;
      cur = p;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  };

  const sanitizeClone = (el, depth) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || el.getAttribute(UI_ATTR) === "true") return null;
    const clone = document.createElement(tag);
    const isPwd = tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "password";
    for (const attr of Array.from(el.attributes)) {
      const n = attr.name.toLowerCase();
      if (n.startsWith("on") || n === UI_ATTR) continue;
      if (isPwd && n === "value") { clone.setAttribute("value", REDACTED); continue; }
      if ((n.startsWith("data-") && SENSITIVE_DATA_RE.test(n.slice(5))) || n === "authorization" || n === "secret" || n === "token" || n === "password") {
        clone.setAttribute(attr.name, REDACTED);
      } else {
        clone.setAttribute(attr.name, redact(attr.value).slice(0, 160));
      }
    }
    if (depth >= 4) { if (el.childNodes.length) clone.textContent = "…"; return clone; }
    let count = 0;
    for (const child of Array.from(el.childNodes)) {
      if (count >= 12) break;
      if (child.nodeType === 3) {
        const t = (child.textContent || "").replace(/\\s+/g, " ").trim();
        if (t) { clone.appendChild(document.createTextNode(redact(t).slice(0, 240))); count++; }
      } else if (child.nodeType === 1) {
        const c = sanitizeClone(child, depth + 1);
        if (c) { clone.appendChild(c); count++; }
      }
    }
    return clone;
  };

  const ensureOverlay = () => {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.setAttribute(UI_ATTR, "true");
    overlay.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;box-sizing:border-box;border:2px solid #6e8cff;background:rgba(110,140,255,0.14);border-radius:3px;display:none;";
    label = document.createElement("div");
    label.setAttribute(UI_ATTR, "true");
    label.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;padding:2px 6px;border-radius:4px;background:#1a1c20;color:#eceef1;font:11px/1.35 monospace;white-space:nowrap;max-width:300px;overflow:hidden;text-overflow:ellipsis;display:none;";
    document.body.append(overlay, label);
  };

  const setActive = (next) => {
    if (active === next) return;
    active = next;
    if (active) {
      ensureOverlay();
      prevCursor = document.documentElement.style.cursor;
      document.documentElement.style.cursor = "crosshair";
    } else {
      document.documentElement.style.cursor = prevCursor;
      if (overlay) overlay.style.display = "none";
      if (label) label.style.display = "none";
    }
  };

  const isOwn = (el) => el && typeof el.closest === "function" && Boolean(el.closest("[" + UI_ATTR + '="true"]'));

  document.addEventListener("mousemove", (e) => {
    if (!active || !(e.target instanceof Element) || isOwn(e.target)) return;
    const r = e.target.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = Math.round(r.left) + "px";
    overlay.style.top = Math.round(r.top) + "px";
    overlay.style.width = Math.round(r.width) + "px";
    overlay.style.height = Math.round(r.height) + "px";
    label.textContent = buildSelector(e.target) + " · " + Math.round(r.width) + "×" + Math.round(r.height);
    label.style.display = "block";
    label.style.left = Math.max(4, Math.round(r.left)) + "px";
    label.style.top = Math.max(4, Math.round(r.top >= 24 ? r.top - 22 : r.bottom + 4)) + "px";
  }, true);

  document.addEventListener("click", (e) => {
    if (!active || !(e.target instanceof Element) || isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const el = e.target;
    const cs = getComputedStyle(el);
    const computedStyles = {};
    for (const k of STYLE_KEYS) { if (cs[k]) computedStyles[k] = cs[k]; }
    const rect = el.getBoundingClientRect();
    const clone = sanitizeClone(el, 0);
    const isPwd = el.tagName.toLowerCase() === "input" && (el.getAttribute("type") || "").toLowerCase() === "password";
    setActive(false);
    post({
      type: "picked",
      payload: {
        selector: buildSelector(el),
        tagName: el.tagName.toLowerCase(),
        id: el.id || undefined,
        classes: Array.from(el.classList),
        textSummary: isPwd ? "" : redact((el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 240),
        outerHtml: clone ? clone.outerHTML.slice(0, 1200) : "",
        computedStyles,
        boundingRect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        pageUrl: location.href,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      },
    });
  }, true);

  document.addEventListener("keydown", (e) => {
    if (active && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setActive(false);
      post({ type: "cancelled" });
    }
  }, true);

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || !e.data || e.data.protocol !== PROTOCOL) return;
    if (e.origin && e.origin !== "null") hostOrigin = e.origin;
    if (e.data.type === "ping") post({ type: "ready", pageUrl: location.href });
    else if (e.data.type === "start") setActive(true);
    else if (e.data.type === "stop") setActive(false);
  });

  post({ type: "ready", pageUrl: location.href });
})();`;
}

/** Returns a paste-ready HTML `<script>` snippet for local dev pages. */
export function getBridgeScriptSnippet(): string {
  return `<script>\n${buildBridgeScriptSource()}\n</script>`;
}

/** Returns a Vite `serve`-only plugin snippet (`transformIndexHtml`) that injects the bridge only in development. */
export function getViteBridgePluginSnippet(): string {
  const sourceJson = JSON.stringify(buildBridgeScriptSource());
  return `// Add to plugins in vite.config.ts (dev-only: apply: "serve")
function braidPreviewInspectorPlugin() {
  return {
    name: "braid-preview-inspector",
    apply: "serve",
    transformIndexHtml() {
      return [
        {
          tag: "script",
          injectTo: "body",
          children: ${sourceJson},
        },
      ];
    },
  };
}`;
}
