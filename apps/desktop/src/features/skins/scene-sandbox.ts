import type {
  SkinSceneLayerReducedMotion,
  SkinSceneSandbox,
} from "@braid/protocol-ts";

export const MAX_SCENE_HTML_BYTES = 256 * 1024;
export const DEFAULT_SCENE_HTML_PATH = "scene/index.html";

/**
 * Un-bypassable Content Security Policy injected at the very top of every Layer 3
 * sandboxed procedural scene `<iframe sandbox="allow-scripts" srcdoc="...">`.
 *
 * - Blocks all network egress (`connect-src 'none'`, `default-src 'none'`, no remote images/fonts/media).
 * - Blocks `eval()` / `new Function()` (omits `'unsafe-eval'`).
 * - Blocks Web Workers (`worker-src 'none'`), nested frames (`frame-src 'none'`), plugins, forms, and `<base>`.
 * - Permits inline `<script>` / `<style>` and local `data:` / `blob:` images (e.g. procedural canvas patterns).
 */
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; media-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none';";

export interface ResolvedSceneSandbox {
  entry: string;
  html: string;
  fpsCap: number;
  speed: number;
  intensity: number;
  pointer: boolean;
  reducedMotion: SkinSceneLayerReducedMotion;
}

export interface SkinSandboxTokens {
  bgApp: string;
  bgPanel: string;
  textPrimary: string;
  accent: string;
  statusRunning: string;
  statusDone: string;
  statusApproval: string;
  statusError: string;
}

export interface SkinSandboxPointer {
  /** Normalized horizontal coordinate in `[0, 1]` relative to backdrop left edge. */
  x: number;
  /** Normalized vertical coordinate in `[0, 1]` relative to backdrop top edge. */
  y: number;
  /** `true` once the pointer has rested still for >1.15s (e.g. attracting curious fish). */
  still: boolean;
}

export interface SkinSandboxStateMessage {
  type: "braid:scene:state";
  theme: "dark" | "light";
  tokens: SkinSandboxTokens;
  speed: number;
  intensity: number;
  fpsCap: number;
  paused: boolean;
  reducedMotion: boolean;
  focused: boolean;
  runningCount: number;
  pointer: SkinSandboxPointer | null;
  viewport: { width: number; height: number; dpr: number };
}

export interface SkinSandboxPointerMessage {
  type: "braid:scene:pointer";
  pointer: SkinSandboxPointer | null;
}

const VALID_SCENE_PATH_RE = /^scene\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,58}\.html$/i;

const WINDOWS_RESERVED_FILENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const FORBIDDEN_TAGS = new Set([
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "form",
]);

const FORBIDDEN_RESOURCE_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "poster",
  "action",
  "formaction",
  "data",
  "srcset",
]);

const FORBIDDEN_SCHEMES = [
  "http://",
  "https://",
  "//",
  "ws://",
  "wss://",
  "ftp://",
  "file://",
  "tauri://",
  "ipc://",
  "asset://",
] as const;

const FORBIDDEN_HOST_PROBES = [
  "__tauri__",
  "__tauri_internals__",
  "parent.document",
  "top.document",
  "parent.location",
  "top.location",
] as const;

function clamp(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Validates that a sandbox scene entry path is strictly a direct `.html` file under `scene/`. */
export function normalizeSafeSceneHtmlPath(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) return null;
  if (!VALID_SCENE_PATH_RE.test(trimmed)) return null;
  if (trimmed.includes("..")) return null;
  const filename = trimmed.slice("scene/".length);
  const stem = filename.split(".")[0]?.toLowerCase() ?? "";
  if (WINDOWS_RESERVED_FILENAMES.has(stem)) return null;
  return trimmed;
}

function decodeBasicHtmlEntities(raw: string): string {
  return raw.replace(
    /&(#x[0-9a-f]+|#\d+|colon|sol|quot|apos|amp|lt|gt|tab|newline);?/gi,
    (full, ent: string) => {
      const lower = ent.toLowerCase();
      if (lower.startsWith("#x")) {
        const cp = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full;
      }
      if (lower.startsWith("#")) {
        const cp = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full;
      }
      switch (lower) {
        case "colon":
          return ":";
        case "sol":
          return "/";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "tab":
          return "\t";
        case "newline":
          return "\n";
        default:
          return full;
      }
    },
  );
}

function matchForbiddenScheme(raw: string): string | null {
  const cleaned = raw.replace(/^[\s\p{Cc}]+|[\s\p{Cc}]+$/gu, "").toLowerCase();
  for (const scheme of FORBIDDEN_SCHEMES) {
    if (cleaned.startsWith(scheme)) return scheme;
  }
  return null;
}

function stripInlineCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

function inspectSceneCssIssues(css: string, issues: string[]): void {
  const lower = stripInlineCssComments(css).toLowerCase();
  if (/@import(?:\s|["']|url\()/i.test(lower)) {
    issues.push("Scene HTML must not contain CSS @import rules.");
  }
  if (
    lower.includes("image-set(") ||
    lower.includes("-webkit-image-set(") ||
    lower.includes("cross-fade(")
  ) {
    issues.push("Scene HTML CSS must not use image-set() or cross-fade().");
  }
  const cssUrlRe = /(?:^|[^a-z0-9])url\(\s*["']?\s*([^)"']+)/gi;
  for (const match of lower.matchAll(cssUrlRe)) {
    const scheme = matchForbiddenScheme(match[1] ?? "");
    if (scheme) {
      issues.push(
        `Scene HTML must not reference external or host protocol "${scheme}" in CSS url().`,
      );
      break;
    }
  }
}

function findRawtextClose(lowerRest: string, closeNeedle: string): number {
  let offset = 0;
  while (offset < lowerRest.length) {
    const pos = lowerRest.indexOf(closeNeedle, offset);
    if (pos === -1) return -1;
    const after = pos + closeNeedle.length;
    const ch = lowerRest[after];
    if (!ch || /[\s>/]/.test(ch)) return pos;
    offset = after;
  }
  return -1;
}

function parseTagAttributes(
  html: string,
  startIdx: number,
): { attrs: Array<[string, string]>; endIdx: number } {
  const attrs: Array<[string, string]> = [];
  let j = startIdx;
  while (j < html.length) {
    // HTML5 treats both whitespace and `/` as attribute separators (`<img/src="https://...">`).
    while (j < html.length && (/\s/.test(html[j]) || html[j] === "/")) j += 1;
    if (j >= html.length) break;
    if (html[j] === ">") {
      j += 1;
      break;
    }
    const nameStart = j;
    while (j < html.length && !/[\s=>/]/.test(html[j])) j += 1;
    const attrName = html.slice(nameStart, j).toLowerCase();
    while (j < html.length && /\s/.test(html[j])) j += 1;
    let attrVal = "";
    if (j < html.length && html[j] === "=") {
      j += 1;
      while (j < html.length && /\s/.test(html[j])) j += 1;
      if (j < html.length && (html[j] === '"' || html[j] === "'")) {
        const q = html[j];
        j += 1;
        const valStart = j;
        while (j < html.length && html[j] !== q) j += 1;
        attrVal = html.slice(valStart, j);
        if (j < html.length && html[j] === q) j += 1;
      } else {
        const valStart = j;
        while (j < html.length && !/[\s>]/.test(html[j])) j += 1;
        attrVal = html.slice(valStart, j);
      }
    }
    if (attrName) attrs.push([attrName, attrVal]);
  }
  return { attrs, endIdx: j };
}

/**
 * Symmetric frontend static validator mirroring Rust `skin_sandbox::validate_scene_html`.
 * Returns human-readable diagnostic messages (empty array when valid).
 */
export function inspectSceneHtmlIssues(html: string): string[] {
  const issues: string[] = [];
  if (!html.trim()) return issues;

  const byteLen = new TextEncoder().encode(html).length;
  if (byteLen > MAX_SCENE_HTML_BYTES) {
    issues.push(
      `Scene HTML exceeds maximum size (${byteLen} > ${MAX_SCENE_HTML_BYTES} bytes).`,
    );
  }
  if (html.includes("\0")) {
    issues.push("Scene HTML must not contain NUL bytes.");
  }

  const seen = new Set<string>(issues);
  const push = (msg: string) => {
    if (seen.has(msg)) return;
    seen.add(msg);
    issues.push(msg);
  };

  // Structural HTML tokenizer: skips `<script>` JS body (preventing false positives on
  // `if (i < frame )` or `// comments`), while catching `<img/src=...>` and quote/entity
  // obfuscated `<meta name=">" http-equiv="&#114;efresh">`.
  for (let i = 0; i < html.length; ) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (html[i + 1] === "/") {
      const end = html.indexOf(">", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    let j = i + 1;
    if (j >= html.length || !/[a-z]/i.test(html[j])) {
      i += 1;
      continue;
    }
    const nameStart = j;
    while (j < html.length && /[a-z0-9:-]/i.test(html[j])) j += 1;
    const tagName = html.slice(nameStart, j).toLowerCase();
    const { attrs, endIdx } = parseTagAttributes(html, j);

    if (FORBIDDEN_TAGS.has(tagName)) {
      push(`Scene HTML must not contain forbidden <${tagName}> element.`);
    }

    if (tagName === "meta") {
      if (attrs.some(([name]) => name === "http-equiv")) {
        push('Scene HTML must not declare <meta http-equiv="...">. ');
      }
    }

    for (const [attrName, attrVal] of attrs) {
      const decoded = decodeBasicHtmlEntities(attrVal);
      if (FORBIDDEN_RESOURCE_ATTRS.has(attrName)) {
        if (attrName === "srcset") {
          for (const candidate of decoded.split(",")) {
            const urlTok = candidate.trim().split(/\s+/)[0] ?? "";
            const scheme = matchForbiddenScheme(urlTok);
            if (scheme) {
              push(
                `Scene HTML must not reference external or host protocol "${scheme}" in srcset.`,
              );
              break;
            }
          }
        } else {
          const scheme = matchForbiddenScheme(decoded);
          if (scheme) {
            push(
              `Scene HTML must not reference external or host protocol "${scheme}" in resource attributes.`,
            );
          }
        }
      }
      if (attrName === "style") {
        const cssErrors: string[] = [];
        inspectSceneCssIssues(decoded, cssErrors);
        for (const err of cssErrors) push(err);
      }
    }

    i = endIdx;

    if (tagName === "script" || tagName === "style") {
      const restLower = html.slice(i).toLowerCase();
      const relClose = findRawtextClose(restLower, `</${tagName}`);
      const rawEnd = relClose === -1 ? html.length : i + relClose;
      if (tagName === "style") {
        const cssErrors: string[] = [];
        inspectSceneCssIssues(html.slice(i, rawEnd), cssErrors);
        for (const err of cssErrors) push(err);
      }
      i = rawEnd;
    }
  }

  const lower = html.toLowerCase();
  for (const probe of FORBIDDEN_HOST_PROBES) {
    if (lower.includes(probe)) {
      push(`Scene HTML must not reference host bridge/DOM symbol "${probe}".`);
    }
  }

  return issues;
}

const BRAID_SCENE_PRELUDE = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"><meta name="color-scheme" content="light"><style>html,body{color-scheme:light;margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent!important;}</style><script>(function(){try{["__TAURI__","__TAURI_INTERNALS__","__TAURI_IPC__","__TAURI_METADATA__","ipc"].forEach(function(k){try{delete window[k];}catch(_){}try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false});}catch(_){}});}catch(_){}var s=null,sl=new Set(),pl=new Set();window.addEventListener("message",function(e){var m=e.data;if(!m||typeof m!=="object")return;if(m.type==="braid:scene:state"){s=Object.freeze(Object.assign({},m));sl.forEach(function(fn){try{fn(s);}catch(_){}});}else if(m.type==="braid:scene:pointer"){if(s)s=Object.freeze(Object.assign({},s,{pointer:m.pointer||null}));pl.forEach(function(fn){try{fn(m.pointer||null);}catch(_){}});}});var api=Object.freeze({getState:function(){return s;},onState:function(fn){if(typeof fn!=="function")return function(){};sl.add(fn);if(s){try{fn(s);}catch(_){}}return function(){sl.delete(fn);};},onPointer:function(fn){if(typeof fn!=="function")return function(){};pl.add(fn);return function(){pl.delete(fn);};}});Object.defineProperty(window,"BraidScene",{value:api,writable:false,configurable:false});function ready(){try{window.parent.postMessage({type:"braid:scene:ready"},"*");}catch(_){}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",ready,{once:true});}else{ready();}})();</script>`;

/**
 * Outer containment wrapper CSP for the double-sandboxed backdrop frame (B11).
 * `frame-src 'self' about:` restricts the inner author iframe exclusively to `about:srcdoc`
 * so any self-navigation attempt (`location.href = "https://..."` or `http://127.0.0.1:...`)
 * is aborted by the browser CSP engine before DNS/TCP without affecting `PreviewPanel`.
 */
export const SANDBOX_WRAPPER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self' about:; child-src 'self' about:; connect-src 'none'; worker-src 'none'; object-src 'none'; media-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none';";

/**
 * Wraps validated author scene HTML with Braid's un-bypassable CSP `<meta>`, transparent
 * full-bleed reset CSS, and frozen read-only `window.BraidScene` message helper.
 *
 * Always strips any leading UTF-8 BOM and prepends `<!doctype html><html><head>${prelude}`
 * unconditionally at byte 0 (never regex-searching author markup for `<head>`/`<html>`) so
 * comments, RCDATA (`<title>`/`<textarea>`), or leading `<script>` tags can never bypass CSP (B10).
 */
export function buildHardenedSandboxSrcdoc(authorHtml: string): string | null {
  const withoutBom = authorHtml.replace(/^\uFEFF+/, "");
  if (!withoutBom.trim()) return null;
  if (inspectSceneHtmlIssues(withoutBom).length > 0) return null;
  return `<!doctype html><html><head>${BRAID_SCENE_PRELUDE}${withoutBom}`;
}

/**
 * Wraps [`buildHardenedSandboxSrcdoc`] inside a Braid-controlled zero-author-code outer
 * sandbox frame enforcing `frame-src 'self' about:` + single-load inner kill-switch (B11).
 */
export function buildHardenedSandboxWrapperSrcdoc(
  authorHtml: string,
): string | null {
  const innerSrcdoc = buildHardenedSandboxSrcdoc(authorHtml);
  if (!innerSrcdoc) return null;
  const serializedInner = JSON.stringify(innerSrcdoc)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_WRAPPER_CSP}"><meta name="color-scheme" content="light"><style>html,body,iframe{color-scheme:light;margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:transparent!important;pointer-events:none!important;display:block;}</style></head><body><script>(function(){var inner=document.createElement("iframe");inner.setAttribute("sandbox","allow-scripts");inner.setAttribute("referrerpolicy","no-referrer");inner.setAttribute("allow","");inner.setAttribute("tabindex","-1");inner.setAttribute("aria-hidden","true");var loads=0,readySent=false,lastState=null;inner.addEventListener("load",function(){loads+=1;if(loads>1){try{inner.remove();}catch(_){}inner=null;return;}if(lastState&&inner&&inner.contentWindow){try{inner.contentWindow.postMessage(lastState,"*");}catch(_){}}});window.addEventListener("message",function(e){if(!inner||!inner.contentWindow)return;if(e.source===window.parent){var d=e.data;if(!d||typeof d!=="object")return;if(d.type==="braid:scene:state")lastState=d;if(d.type==="braid:scene:state"||d.type==="braid:scene:pointer"){try{inner.contentWindow.postMessage(d,"*");}catch(_){}}return;}if(e.source===inner.contentWindow&&e.origin==="null"&&e.data&&e.data.type==="braid:scene:ready"&&!readySent){readySent=true;if(lastState){try{inner.contentWindow.postMessage(lastState,"*");}catch(_){}}try{window.parent.postMessage({type:"braid:scene:ready"},"*");}catch(_){}}});inner.srcdoc=${serializedInner};document.body.appendChild(inner);})();</script></body></html>`;
}

/** Resolves manifest `sceneSandbox` configuration + loaded HTML into clamped runtime parameters. */
export function resolveSceneSandbox(
  config: SkinSceneSandbox | null | undefined,
  sceneHtml: string | null | undefined,
  safeMode: boolean,
): ResolvedSceneSandbox | null {
  if (safeMode || !config || !sceneHtml || !sceneHtml.trim()) return null;
  const entry = normalizeSafeSceneHtmlPath(config.entry);
  if (!entry) return null;
  if (inspectSceneHtmlIssues(sceneHtml).length > 0) return null;
  return {
    entry,
    html: sceneHtml,
    fpsCap: Math.round(clamp(config.fpsCap, 10, 60, 30)),
    speed: clamp(config.speed, 0.25, 2, 1),
    intensity: clamp(config.intensity, 0.1, 1, 1),
    pointer: config.pointer !== false,
    reducedMotion: config.reducedMotion === "hide" ? "hide" : "freeze",
  };
}

/** Samples non-sensitive semantic palette tokens from `:root` for the sandbox bridge. */
export function sampleHostSandboxTokens(): SkinSandboxTokens {
  const fallback: SkinSandboxTokens = {
    bgApp: "#111316",
    bgPanel: "#1a1c20",
    textPrimary: "#eceef1",
    accent: "#38bdf8",
    statusRunning: "#38bdf8",
    statusDone: "#22c55e",
    statusApproval: "#f59e0b",
    statusError: "#ef4444",
  };
  if (
    typeof document === "undefined" ||
    typeof getComputedStyle !== "function"
  ) {
    return fallback;
  }
  const styles = getComputedStyle(document.documentElement);
  const read = (prop: string, fb: string) =>
    styles.getPropertyValue(prop).trim() || fb;
  return {
    bgApp: read("--bg-app", fallback.bgApp),
    bgPanel: read("--bg-panel", fallback.bgPanel),
    textPrimary: read("--text-primary", fallback.textPrimary),
    accent: read("--accent", fallback.accent),
    statusRunning: read("--status-running", fallback.statusRunning),
    statusDone: read("--status-done", fallback.statusDone),
    statusApproval: read("--status-approval", fallback.statusApproval),
    statusError: read("--status-error", fallback.statusError),
  };
}
