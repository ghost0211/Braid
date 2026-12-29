import type {
  SkinAssetData,
  SkinBackgroundFit,
  SkinBackgroundLayer,
  SkinBackgroundMotion,
  SkinComposerEffect,
  SkinComposerStyle,
  SkinDetail,
  SkinDockStyle,
  SkinFolderStyle,
  SkinIconSlot,
  SkinProjectRunningEffect,
  SkinRunningEffect,
  SkinSceneEffect,
  SkinSceneEffectKind,
} from "@braid/protocol-ts";
import { api } from "../../lib/ipc";
import {
  subscribeSystemTheme,
  systemTheme,
  useSettingsStore,
} from "../../stores/settings";
import {
  getSkinDisplayOverride,
  subscribeSkinDisplayOverrides,
} from "../../stores/skin-overrides";
import {
  ALLOWED_SHIKI_THEMES,
  extractAssetUrlsFromCss,
  filterSafeTokens,
  isStrictHexColor,
  isVideoAssetPath,
  MAX_SCENE_EFFECTS,
  normalizeSafeAssetPath,
  sanitizeAndRewriteCustomCss,
  sanitizeAndRewriteEffectsCss,
} from "./contrast";
import { type ResolvedSceneLayer, resolveSceneLayers } from "./scene-layers";
import {
  type ResolvedSceneSandbox,
  resolveSceneSandbox,
} from "./scene-sandbox";

export const ACTIVE_SKIN_STYLE_ID = "braid-active-skin";

export type ResolvedSkinIcon =
  | { kind: "svg"; markup: string; url: string }
  | { kind: "image"; url: string };

export interface ResolvedSceneBackdrop {
  effects: SkinSceneEffect[];
  layers: ResolvedSceneLayer[];
  aspectRatio: number | null;
  fit: SkinBackgroundFit;
  position: string;
  imageUrl: string | null;
}

export interface ResolvedVideoBackdrop {
  srcUrl: string;
  mimeType: string;
  posterUrl: string | null;
  fit: SkinBackgroundFit;
  position: string;
}

export interface AppliedSkinRuntimeState {
  skinId: string;
  styleRevision: number;
  effectiveTheme: "dark" | "light";
  lockedPolarity: "dark" | "light" | null;
  codeTheme: string | null;
  iconAssets: Partial<Record<SkinIconSlot, ResolvedSkinIcon>>;
  iconStrokeWidth: number | null;
  runningEffect: SkinRunningEffect;
  dockStyle: SkinDockStyle;
  folderStyle: SkinFolderStyle;
  projectRunningEffect: SkinProjectRunningEffect;
  composerStyle: SkinComposerStyle;
  composerEffect: SkinComposerEffect;
  backgroundMotion: SkinBackgroundMotion | null;
  sceneBackdrop: ResolvedSceneBackdrop | null;
  sceneSandbox: ResolvedSceneSandbox | null;
  videoBackdrop: ResolvedVideoBackdrop | null;
}

const DEFAULT_RUNTIME_EFFECTS: Pick<
  AppliedSkinRuntimeState,
  | "runningEffect"
  | "dockStyle"
  | "folderStyle"
  | "projectRunningEffect"
  | "composerStyle"
  | "composerEffect"
> = {
  runningEffect: "spinner",
  dockStyle: "default",
  folderStyle: "default",
  projectRunningEffect: "pulse",
  composerStyle: "default",
  composerEffect: "none",
};

function clampNumber(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function resolveBackgroundMotion(
  motion: SkinBackgroundMotion | null | undefined,
): SkinBackgroundMotion | null {
  if (!motion || motion.kind === "none") return null;
  return {
    kind: motion.kind,
    intensity: clampNumber(motion.intensity, 0.1, 1, 0.5),
    speed: clampNumber(motion.speed, 0.25, 2, 1),
  };
}

const VALID_SCENE_EFFECT_KINDS: ReadonlySet<SkinSceneEffectKind> = new Set([
  "flicker",
  "smoke",
  "twinkle",
  "glow",
  "beam",
  "shimmer",
]);

function resolveSceneBackdrop(
  detail: SkinDetail | null,
  urlMap?: ReadonlyMap<string, string>,
): ResolvedSceneBackdrop | null {
  const bg = detail?.manifest.background;
  const raw = bg?.sceneEffects;
  const effects: SkinSceneEffect[] = [];
  if (raw && raw.length > 0) {
    for (const item of raw) {
      if (effects.length >= MAX_SCENE_EFFECTS) break;
      if (!item || !VALID_SCENE_EFFECT_KINDS.has(item.kind)) continue;
      if (
        typeof item.x !== "number" ||
        !Number.isFinite(item.x) ||
        typeof item.y !== "number" ||
        !Number.isFinite(item.y)
      ) {
        continue;
      }
      effects.push({
        kind: item.kind,
        x: clampNumber(item.x, 0, 1, 0.5),
        y: clampNumber(item.y, 0, 1, 0.5),
        size:
          typeof item.size === "number" && Number.isFinite(item.size)
            ? clampNumber(item.size, 0.01, 0.5, 0.06)
            : null,
        color:
          item.color && isStrictHexColor(item.color) ? item.color.trim() : null,
        intensity:
          typeof item.intensity === "number" && Number.isFinite(item.intensity)
            ? clampNumber(item.intensity, 0.1, 1, 0.65)
            : null,
        speed:
          typeof item.speed === "number" && Number.isFinite(item.speed)
            ? clampNumber(item.speed, 0.25, 2, 1)
            : null,
        angleDeg:
          typeof item.angleDeg === "number" && Number.isFinite(item.angleDeg)
            ? clampNumber(item.angleDeg, -180, 180, 0)
            : null,
      });
    }
  }
  const layers = resolveSceneLayers(bg?.sceneLayers, urlMap);
  if (effects.length === 0 && layers.length === 0) return null;

  const aspectRatio =
    typeof bg?.sceneAspectRatio === "number" &&
    Number.isFinite(bg.sceneAspectRatio) &&
    bg.sceneAspectRatio >= 0.25 &&
    bg.sceneAspectRatio <= 8
      ? bg.sceneAspectRatio
      : null;

  const appLayer = bg?.app;
  let imageUrl: string | null = null;
  if (appLayer && urlMap) {
    if (!isVideoAssetPath(appLayer.asset)) {
      imageUrl = urlMap.get(appLayer.asset) ?? null;
    } else if (appLayer.posterAsset) {
      imageUrl = urlMap.get(appLayer.posterAsset) ?? null;
    }
  }

  return {
    effects,
    layers,
    aspectRatio,
    fit: appLayer?.fit ?? "cover",
    position: appLayer?.position?.trim() || "center",
    imageUrl,
  };
}

function resolveVideoBackdrop(
  detail: SkinDetail | null,
  urlMap?: ReadonlyMap<string, string>,
): ResolvedVideoBackdrop | null {
  const appLayer = detail?.manifest.background?.app;
  if (!appLayer || !isVideoAssetPath(appLayer.asset)) return null;
  const srcUrl = urlMap?.get(appLayer.asset);
  if (!srcUrl) return null;
  const posterUrl = appLayer.posterAsset
    ? (urlMap?.get(appLayer.posterAsset) ?? null)
    : null;
  const mimeType = appLayer.asset.toLowerCase().endsWith(".mp4")
    ? "video/mp4"
    : "video/webm";
  return {
    srcUrl,
    mimeType,
    posterUrl,
    fit: appLayer.fit,
    position: appLayer.position?.trim() || "center",
  };
}

function buildAppliedState(
  detail: SkinDetail | null,
  base: Omit<
    AppliedSkinRuntimeState,
    | "runningEffect"
    | "dockStyle"
    | "folderStyle"
    | "projectRunningEffect"
    | "composerStyle"
    | "composerEffect"
    | "backgroundMotion"
    | "sceneBackdrop"
    | "sceneSandbox"
    | "videoBackdrop"
  >,
  urlMap?: ReadonlyMap<string, string>,
): AppliedSkinRuntimeState {
  const effects = detail?.manifest.effects;
  const bg = detail?.manifest.background;
  return {
    ...base,
    runningEffect:
      effects?.runningEffect ?? DEFAULT_RUNTIME_EFFECTS.runningEffect,
    dockStyle: effects?.dockStyle ?? DEFAULT_RUNTIME_EFFECTS.dockStyle,
    folderStyle: effects?.folderStyle ?? DEFAULT_RUNTIME_EFFECTS.folderStyle,
    projectRunningEffect:
      effects?.projectRunningEffect ??
      DEFAULT_RUNTIME_EFFECTS.projectRunningEffect,
    composerStyle:
      effects?.composerStyle ?? DEFAULT_RUNTIME_EFFECTS.composerStyle,
    composerEffect:
      effects?.composerEffect ?? DEFAULT_RUNTIME_EFFECTS.composerEffect,
    backgroundMotion: resolveBackgroundMotion(bg?.motion),
    sceneBackdrop: resolveSceneBackdrop(detail, urlMap),
    sceneSandbox: resolveSceneSandbox(
      bg?.sceneSandbox,
      detail?.sceneHtml,
      activeSafeMode,
    ),
    videoBackdrop: resolveVideoBackdrop(detail, urlMap),
  };
}

interface LoadedSkinAssets {
  cacheKey: string;
  blobUrls: Set<string>;
  assetUrlByPath: Map<string, string>;
  svgMarkupByPath: Map<string, string>;
}

let activeAssets: LoadedSkinAssets | null = null;
let activeSkinDetail: SkinDetail | null = null;
let activeAllowCustomCss = false;
let activeSafeMode = false;
let isPreviewMode = false;
let previewForcedTheme: "dark" | "light" | null = null;
let unsubscribeDisplayOverrides: (() => void) | null = null;
let applySequence = 0;
let styleRevision = 0;

function ensureDisplayOverrideSubscription() {
  if (unsubscribeDisplayOverrides) return;
  unsubscribeDisplayOverrides = subscribeSkinDisplayOverrides(() => {
    if (!activeSkinDetail || isPreviewMode || activeSafeMode) return;
    renderActiveSkinToDom();
  });
}

function resolveUserTheme(): "dark" | "light" {
  const theme = useSettingsStore.getState().settings.theme;
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  return systemTheme();
}

function revokeBlobUrls(urls: Iterable<string>) {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") {
    return;
  }
  for (const url of urls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* Ignore already-revoked or invalid URLs. */
    }
  }
}

function decodeBase64ToBytes(dataBase64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(dataBase64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function inferAssetMimeType(asset: SkinAssetData): string {
  if (asset.mimeType && asset.mimeType !== "application/octet-stream") {
    return asset.mimeType;
  }
  const ext = asset.relativePath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "webm":
      return "video/webm";
    case "mp4":
      return "video/mp4";
    case "gif":
      return "image/gif";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "svg":
      return "image/svg+xml";
    case "woff2":
      return "font/woff2";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
    default:
      return asset.mimeType || "application/octet-stream";
  }
}

const SVG_XMLNS = "http://www.w3.org/2000/svg";
const SVG_XMLNS_ATTR = `xmlns="${SVG_XMLNS}"`;

function isXmlWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function findXmlDeclarationEnd(markup: string, start: number): number {
  let i = start + 2;
  let bracketDepth = 0;
  while (i < markup.length) {
    const ch = markup[i];
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === ">" && bracketDepth === 0) {
      return i + 1;
    }
    i += 1;
  }
  return markup.length;
}

function findXmlTagEnd(markup: string, start: number): number {
  let i = start + 1;
  let quote: string | null = null;
  while (i < markup.length) {
    const ch = markup[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
    i += 1;
  }
  return -1;
}

function tagHasDefaultXmlnsAttr(attrsSlice: string): boolean {
  let i = 0;
  while (i < attrsSlice.length) {
    while (i < attrsSlice.length && isXmlWhitespace(attrsSlice[i])) {
      i += 1;
    }
    if (i >= attrsSlice.length || attrsSlice[i] === "/") break;
    const nameStart = i;
    while (
      i < attrsSlice.length &&
      !isXmlWhitespace(attrsSlice[i]) &&
      attrsSlice[i] !== "=" &&
      attrsSlice[i] !== "/"
    ) {
      i += 1;
    }
    const name = attrsSlice.slice(nameStart, i);
    while (i < attrsSlice.length && isXmlWhitespace(attrsSlice[i])) {
      i += 1;
    }
    if (i < attrsSlice.length && attrsSlice[i] === "=") {
      i += 1;
      while (i < attrsSlice.length && isXmlWhitespace(attrsSlice[i])) {
        i += 1;
      }
      if (
        i < attrsSlice.length &&
        (attrsSlice[i] === '"' || attrsSlice[i] === "'")
      ) {
        const quote = attrsSlice[i];
        i += 1;
        while (i < attrsSlice.length && attrsSlice[i] !== quote) {
          i += 1;
        }
        if (i < attrsSlice.length) i += 1;
      } else {
        while (i < attrsSlice.length && !isXmlWhitespace(attrsSlice[i])) {
          i += 1;
        }
      }
    }
    if (name === "xmlns") {
      return true;
    }
    if (nameStart === i) {
      i += 1;
    }
  }
  return false;
}

/**
 * Ensures the root `<svg>` element declares `xmlns="http://www.w3.org/2000/svg"` so
 * standalone `image/svg+xml` Blob URLs render reliably inside `<img src={blobUrl} />`
 * (covering both newly installed and legacy already-installed sanitized SVG assets).
 */
function ensureSvgRootXmlns(markup: string): string {
  let i = markup.startsWith("\uFEFF") ? 1 : 0;
  while (i < markup.length) {
    while (i < markup.length && isXmlWhitespace(markup[i])) {
      i += 1;
    }
    if (i >= markup.length || markup[i] !== "<") {
      return markup;
    }
    if (markup.startsWith("<!--", i)) {
      const end = markup.indexOf("-->", i + 4);
      if (end === -1) return markup;
      i = end + 3;
      continue;
    }
    if (markup.startsWith("<?", i)) {
      const end = markup.indexOf("?>", i + 2);
      if (end === -1) return markup;
      i = end + 2;
      continue;
    }
    if (markup.startsWith("<!", i)) {
      i = findXmlDeclarationEnd(markup, i);
      continue;
    }
    if (!markup.startsWith("<svg", i)) {
      return markup;
    }
    const afterName = i + 4;
    if (afterName >= markup.length) {
      return markup;
    }
    const nextCh = markup[afterName];
    if (!isXmlWhitespace(nextCh) && nextCh !== ">" && nextCh !== "/") {
      return markup;
    }
    const tagEnd = findXmlTagEnd(markup, i);
    if (tagEnd === -1) {
      return markup;
    }
    const attrsSlice = markup.slice(afterName, tagEnd);
    if (tagHasDefaultXmlnsAttr(attrsSlice)) {
      return markup;
    }
    return `${markup.slice(0, afterName)} ${SVG_XMLNS_ATTR}${markup.slice(afterName)}`;
  }
  return markup;
}

function createAssetBlobUrl(asset: SkinAssetData): {
  url: string;
  svgMarkup?: string;
} {
  const bytes = decodeBase64ToBytes(asset.dataBase64);
  const mimeType = inferAssetMimeType(asset);
  if (mimeType === "image/svg+xml") {
    const svgMarkup = ensureSvgRootXmlns(
      new TextDecoder("utf-8").decode(bytes),
    );
    const blob = new Blob([svgMarkup], { type: mimeType });
    return { url: URL.createObjectURL(blob), svgMarkup };
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  return { url };
}

/** Converts a validated skin asset payload into a temporary Blob URL for previews/icons. */
export function skinAssetToObjectUrl(asset: SkinAssetData): string {
  return createAssetBlobUrl(asset).url;
}

function collectReferencedAssetPaths(detail: SkinDetail): string[] {
  const paths = new Set<string>();
  const bg = detail.manifest.background;
  if (bg?.app?.asset) paths.add(bg.app.asset);
  if (bg?.app?.posterAsset) paths.add(bg.app.posterAsset);
  if (bg?.sidebar?.asset) paths.add(bg.sidebar.asset);
  if (bg?.sidebar?.posterAsset) paths.add(bg.sidebar.posterAsset);
  if (bg?.conversation?.asset) paths.add(bg.conversation.asset);
  if (bg?.conversation?.posterAsset) paths.add(bg.conversation.posterAsset);
  for (const sceneLayer of bg?.sceneLayers ?? []) {
    if (sceneLayer?.asset) paths.add(sceneLayer.asset);
  }
  for (const font of detail.manifest.fonts) {
    if (font.src) paths.add(font.src);
  }
  for (const iconPath of Object.values(detail.manifest.icons)) {
    if (iconPath) paths.add(iconPath);
  }
  if (detail.customCss) {
    for (const rel of extractAssetUrlsFromCss(detail.customCss)) {
      paths.add(rel);
    }
  }
  if (detail.effectsCss) {
    for (const rel of extractAssetUrlsFromCss(detail.effectsCss)) {
      paths.add(rel);
    }
  }
  return [...paths].filter((p) => normalizeSafeAssetPath(p) !== null);
}

function fontFormatHint(relativePath: string): string {
  const ext = relativePath.split(".").pop()?.toLowerCase();
  if (ext === "woff2") return "woff2";
  if (ext === "otf") return "opentype";
  return "truetype";
}

function sanitizeFontFamilyForCss(family: string): string {
  return family.replace(/["'\\;{}<>@]/g, "").trim();
}

function buildBackgroundLayerVars(
  prefix: "app" | "sidebar" | "conversation",
  layer: SkinBackgroundLayer | null | undefined,
  urlMap: Map<string, string>,
  scrimOverride?: number,
): { active: boolean; isVideo: boolean; declarations: string[] } {
  if (!layer) return { active: false, isVideo: false, declarations: [] };
  const blobUrl = urlMap.get(layer.asset);
  if (!blobUrl) return { active: false, isVideo: false, declarations: [] };

  const isVideo = isVideoAssetPath(layer.asset);
  const posterUrl =
    isVideo && layer.posterAsset ? urlMap.get(layer.posterAsset) : undefined;
  if (isVideo && prefix !== "app" && !posterUrl) {
    return { active: false, isVideo: true, declarations: [] };
  }

  const size =
    layer.fit === "contain"
      ? "contain"
      : layer.fit === "tile"
        ? "auto"
        : "cover";
  const repeat = layer.fit === "tile" ? "repeat" : "no-repeat";
  const position = layer.position?.trim() || "center";
  const opacity = Math.min(1, Math.max(0, layer.opacity));
  const blur = Math.min(24, Math.max(0, layer.blurPx));
  const rawScrim =
    typeof scrimOverride === "number" ? scrimOverride : layer.scrimOpacity;
  const scrim = Math.min(0.9, Math.max(0, rawScrim));
  const imageDecl =
    isVideo && prefix === "app"
      ? "none"
      : `url("${isVideo && posterUrl ? posterUrl : blobUrl}")`;

  return {
    active: true,
    isVideo,
    declarations: [
      `  --skin-bg-${prefix}-image: ${imageDecl};`,
      `  --skin-bg-${prefix}-size: ${size};`,
      `  --skin-bg-${prefix}-position: ${position};`,
      `  --skin-bg-${prefix}-repeat: ${repeat};`,
      `  --skin-bg-${prefix}-opacity: ${opacity};`,
      `  --skin-bg-${prefix}-blur: ${blur}px;`,
      `  --skin-bg-${prefix}-scrim-opacity: ${scrim};`,
    ],
  };
}

function ensureStyleElement(): HTMLStyleElement | null {
  if (typeof document === "undefined") return null;
  let el = document.getElementById(
    ACTIVE_SKIN_STYLE_ID,
  ) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = ACTIVE_SKIN_STYLE_ID;
    document.head.appendChild(el);
  }
  return el;
}

function clearSkinDomAttributes(root: HTMLElement) {
  delete root.dataset.skinLockedTheme;
  delete root.dataset.skinCodeTheme;
  delete root.dataset.skinBgApp;
  delete root.dataset.skinBgAppVideo;
  delete root.dataset.skinBgSidebar;
  delete root.dataset.skinBgConversation;
  delete root.dataset.skinGlass;
  delete root.dataset.skinComposerGlass;
  delete root.dataset.skinRunningEffect;
  delete root.dataset.skinDockStyle;
  delete root.dataset.skinFolderStyle;
  delete root.dataset.skinProjectRunningEffect;
  delete root.dataset.skinComposerStyle;
  delete root.dataset.skinComposerEffect;
  delete root.dataset.skinBgMotion;
  delete root.dataset.skinSceneEffects;
}

function buildResolvedIcons(
  detail: SkinDetail,
  assets: LoadedSkinAssets | null,
): Partial<Record<SkinIconSlot, ResolvedSkinIcon>> {
  const icons: Partial<Record<SkinIconSlot, ResolvedSkinIcon>> = {};
  if (!assets) return icons;
  for (const [slot, relPath] of Object.entries(detail.manifest.icons)) {
    if (!relPath) continue;
    const url = assets.assetUrlByPath.get(relPath);
    if (!url) continue;
    const markup = assets.svgMarkupByPath.get(relPath);
    if (markup) {
      icons[slot as SkinIconSlot] = { kind: "svg", markup, url };
    } else {
      icons[slot as SkinIconSlot] = { kind: "image", url };
    }
  }
  return icons;
}

function renderActiveSkinToDom(): AppliedSkinRuntimeState {
  const userTheme = resolveUserTheme();
  if (typeof document === "undefined") {
    return buildAppliedState(activeSkinDetail, {
      skinId: activeSkinDetail?.summary.id ?? "default",
      styleRevision,
      effectiveTheme: userTheme,
      lockedPolarity: null,
      codeTheme: null,
      iconAssets: {},
      iconStrokeWidth: null,
    });
  }

  const root = document.documentElement;
  const detail = activeSkinDetail;

  // Built-in default skin: remove custom overrides and restore pure default tokens.css behavior.
  if (!detail || detail.summary.id === "default" || activeSafeMode) {
    const existing = document.getElementById(ACTIVE_SKIN_STYLE_ID);
    if (existing) existing.textContent = "";
    clearSkinDomAttributes(root);
    root.dataset.theme = userTheme;
    root.dataset.skin = "default";
    styleRevision += 1;
    root.dataset.skinRev = String(styleRevision);
    return buildAppliedState(null, {
      skinId: "default",
      styleRevision,
      effectiveTheme: userTheme,
      lockedPolarity: null,
      codeTheme: null,
      iconAssets: {},
      iconStrokeWidth: null,
    });
  }

  const hasDark = Boolean(detail.manifest.variants.dark);
  const hasLight = Boolean(detail.manifest.variants.light);
  let lockedPolarity: "dark" | "light" | null = null;
  let effectiveTheme: "dark" | "light" = previewForcedTheme ?? userTheme;

  if (hasDark && !hasLight) {
    lockedPolarity = "dark";
    effectiveTheme = "dark";
  } else if (!hasDark && hasLight) {
    lockedPolarity = "light";
    effectiveTheme = "light";
  }

  const rawTokens =
    effectiveTheme === "light"
      ? detail.manifest.variants.light
      : detail.manifest.variants.dark;
  const safeTokens = filterSafeTokens(rawTokens);
  const urlMap = activeAssets?.assetUrlByPath ?? new Map<string, string>();

  const cssBlocks: string[] = [];

  // 1. Custom @font-face declarations
  for (const font of detail.manifest.fonts) {
    const blobUrl = urlMap.get(font.src);
    const family = sanitizeFontFamilyForCss(font.family);
    if (!blobUrl || !family) continue;
    const weightRule = font.weight ? `  font-weight: ${font.weight};\n` : "";
    const styleRule = font.style ? `  font-style: ${font.style};\n` : "";
    cssBlocks.push(
      `@font-face {\n  font-family: "${family}";\n  src: url("${blobUrl}") format("${fontFormatHint(font.src)}");\n${weightRule}${styleRule}  font-display: swap;\n}`,
    );
  }

  // 2. Semantic CSS variables & background/glass/icon vars on :root[data-theme="..."]
  const rootDecls: string[] = [];
  for (const [tokenKey, tokenVal] of Object.entries(safeTokens)) {
    rootDecls.push(`  ${tokenKey}: ${tokenVal};`);
  }

  const bg = detail.manifest.background;
  const displayOverride = isPreviewMode
    ? null
    : getSkinDisplayOverride(detail.summary.id);
  const appBg = buildBackgroundLayerVars(
    "app",
    bg?.app,
    urlMap,
    displayOverride?.bgScrimOpacity,
  );
  const sidebarBg = buildBackgroundLayerVars("sidebar", bg?.sidebar, urlMap);
  const convBg = buildBackgroundLayerVars(
    "conversation",
    bg?.conversation,
    urlMap,
  );
  rootDecls.push(
    ...appBg.declarations,
    ...sidebarBg.declarations,
    ...convBg.declarations,
  );

  const effectivePanelOpacity =
    typeof displayOverride?.panelOpacity === "number"
      ? Math.min(1, Math.max(0.45, displayOverride.panelOpacity))
      : typeof bg?.panelOpacity === "number"
        ? Math.min(1, Math.max(0.55, bg.panelOpacity))
        : null;
  const effectivePanelBlurPx =
    typeof displayOverride?.panelBlurPx === "number"
      ? Math.min(24, Math.max(0, displayOverride.panelBlurPx))
      : typeof bg?.panelBlurPx === "number"
        ? Math.min(24, Math.max(0, bg.panelBlurPx))
        : null;

  const hasGlass = Boolean(
    bg &&
      ((effectivePanelOpacity !== null && effectivePanelOpacity < 0.999) ||
        (effectivePanelBlurPx !== null && effectivePanelBlurPx > 0)),
  );
  const defaultComposerOpacityFromGlass = hasGlass
    ? Math.round(
        Math.min(0.9, Math.max(0.5, (effectivePanelOpacity ?? 0.72) + 0.06)) *
          100,
      ) / 100
    : null;
  const defaultComposerBlurFromGlass = hasGlass
    ? Math.max(8, Math.round(effectivePanelBlurPx ?? 0))
    : null;

  const effectiveComposerOpacity =
    typeof displayOverride?.composerOpacity === "number"
      ? Math.min(1, Math.max(0.25, displayOverride.composerOpacity))
      : typeof bg?.composerOpacity === "number"
        ? Math.min(1, Math.max(0.25, bg.composerOpacity))
        : defaultComposerOpacityFromGlass;
  const effectiveComposerBlurPx =
    typeof displayOverride?.composerBlurPx === "number"
      ? Math.min(24, Math.max(0, displayOverride.composerBlurPx))
      : typeof bg?.composerBlurPx === "number"
        ? Math.min(24, Math.max(0, bg.composerBlurPx))
        : defaultComposerBlurFromGlass;
  const hasComposerGlass = Boolean(
    (effectiveComposerOpacity !== null && effectiveComposerOpacity < 0.999) ||
      (effectiveComposerBlurPx !== null && effectiveComposerBlurPx > 0),
  );

  if (effectivePanelOpacity !== null) {
    rootDecls.push(`  --skin-panel-opacity: ${effectivePanelOpacity};`);
  }
  if (effectivePanelBlurPx !== null) {
    rootDecls.push(`  --skin-panel-blur: ${effectivePanelBlurPx}px;`);
  }
  if (effectiveComposerOpacity !== null) {
    rootDecls.push(`  --skin-composer-opacity: ${effectiveComposerOpacity};`);
  }
  if (effectiveComposerBlurPx !== null) {
    rootDecls.push(`  --skin-composer-blur: ${effectiveComposerBlurPx}px;`);
  }
  if (typeof detail.manifest.iconStrokeWidth === "number") {
    const clamped = Math.min(
      2.4,
      Math.max(1.2, detail.manifest.iconStrokeWidth),
    );
    rootDecls.push(`  --icon-stroke-width: ${clamped};`);
  }

  if (rootDecls.length > 0) {
    cssBlocks.push(
      `:root, :root[data-theme="${effectiveTheme}"] {\n${rootDecls.join("\n")}\n}`,
    );
  }

  // 3. Safe allowlist-validated effects.css (auto-applied by default unless safe mode is active; v1.63)
  if (!activeSafeMode && detail.effectsCss) {
    const rewrittenEffects = sanitizeAndRewriteEffectsCss(
      detail.effectsCss,
      (rel) => urlMap.get(rel),
    );
    if (rewrittenEffects) {
      cssBlocks.push(rewrittenEffects);
    }
  }

  // 4. Optional controlled custom.css (disabled by default; requires explicit opt-in)
  if (activeAllowCustomCss && !activeSafeMode && detail.customCss) {
    const rewritten = sanitizeAndRewriteCustomCss(detail.customCss, (rel) =>
      urlMap.get(rel),
    );
    if (rewritten) {
      cssBlocks.push(rewritten);
    }
  }

  const styleEl = ensureStyleElement();
  if (styleEl) {
    styleEl.textContent = cssBlocks.join("\n\n");
  }

  // Update root dataset attributes for full-chain consumers (xterm, Shiki, CodeMirror, skins.css).
  clearSkinDomAttributes(root);
  root.dataset.theme = effectiveTheme;
  if (lockedPolarity) {
    root.dataset.skinLockedTheme = lockedPolarity;
  }
  if (appBg.active) root.dataset.skinBgApp = "true";
  if (appBg.active && appBg.isVideo) root.dataset.skinBgAppVideo = "true";
  if (sidebarBg.active) root.dataset.skinBgSidebar = "true";
  if (convBg.active) root.dataset.skinBgConversation = "true";
  if (hasGlass) root.dataset.skinGlass = "true";
  if (hasComposerGlass) root.dataset.skinComposerGlass = "true";

  const candidateCodeTheme =
    effectiveTheme === "light"
      ? detail.manifest.codeTheme?.light
      : detail.manifest.codeTheme?.dark;
  const resolvedCodeTheme =
    candidateCodeTheme && ALLOWED_SHIKI_THEMES.has(candidateCodeTheme)
      ? candidateCodeTheme
      : null;
  if (resolvedCodeTheme) {
    root.dataset.skinCodeTheme = resolvedCodeTheme;
  }

  const effects = detail.manifest.effects;
  if (effects?.runningEffect) {
    root.dataset.skinRunningEffect = effects.runningEffect;
  }
  if (effects?.dockStyle) {
    root.dataset.skinDockStyle = effects.dockStyle;
  }
  if (effects?.folderStyle) {
    root.dataset.skinFolderStyle = effects.folderStyle;
  }
  if (effects?.projectRunningEffect) {
    root.dataset.skinProjectRunningEffect = effects.projectRunningEffect;
  }
  if (effects?.composerStyle) {
    root.dataset.skinComposerStyle = effects.composerStyle;
  }
  if (effects?.composerEffect) {
    root.dataset.skinComposerEffect = effects.composerEffect;
  }
  const resolvedMotion = resolveBackgroundMotion(bg?.motion);
  if (resolvedMotion) {
    root.dataset.skinBgMotion = resolvedMotion.kind;
  }
  const resolvedScene = resolveSceneBackdrop(detail, urlMap);
  if (resolvedScene) {
    root.dataset.skinSceneEffects = String(resolvedScene.effects.length);
  }

  root.dataset.skin = detail.summary.id;
  styleRevision += 1;
  root.dataset.skinRev = String(styleRevision);

  return buildAppliedState(
    detail,
    {
      skinId: detail.summary.id,
      styleRevision,
      effectiveTheme,
      lockedPolarity,
      codeTheme: resolvedCodeTheme,
      iconAssets: buildResolvedIcons(detail, activeAssets),
      iconStrokeWidth: detail.manifest.iconStrokeWidth ?? null,
    },
    urlMap,
  );
}

/**
 * Loads assets for `detail` into Blob URLs (revoking old Blob URLs cleanly) and applies
 * the skin to `document.documentElement` and `<style id="braid-active-skin">`.
 */
export async function applySkinRuntime(
  detail: SkinDetail | null,
  options: { allowCustomCss: boolean; safeMode: boolean },
): Promise<AppliedSkinRuntimeState | null> {
  const seq = ++applySequence;
  isPreviewMode = false;
  previewForcedTheme = null;

  // Built-in default or safe mode: drop all custom assets and restore pure default tokens.
  if (!detail || detail.summary.id === "default" || options.safeMode) {
    const previous = activeAssets;
    activeAssets = null;
    activeSkinDetail = detail;
    activeAllowCustomCss = false;
    activeSafeMode = options.safeMode;
    const state = renderActiveSkinToDom();
    if (previous) revokeBlobUrls(previous.blobUrls);
    return state;
  }

  const cacheKey = `${detail.summary.id}:${detail.summary.sha256 ?? "builtin"}:${detail.manifest.version}`;
  let nextAssets: LoadedSkinAssets | null = activeAssets;
  let newlyCreatedAssets: LoadedSkinAssets | null = null;

  if (!activeAssets || activeAssets.cacheKey !== cacheKey) {
    const referenced = detail.summary.builtin
      ? []
      : collectReferencedAssetPaths(detail);
    const blobUrls = new Set<string>();
    const assetUrlByPath = new Map<string, string>();
    const svgMarkupByPath = new Map<string, string>();

    if (referenced.length > 0) {
      const loaded = await Promise.allSettled(
        referenced.map((relPath) =>
          api.skinReadAsset(detail.summary.id, relPath),
        ),
      );
      for (const result of loaded) {
        if (result.status !== "fulfilled") continue;
        try {
          const created = createAssetBlobUrl(result.value);
          blobUrls.add(created.url);
          assetUrlByPath.set(result.value.relativePath, created.url);
          if (created.svgMarkup !== undefined) {
            svgMarkupByPath.set(result.value.relativePath, created.svgMarkup);
          }
        } catch {
          /* Skip malformed asset cleanly without blocking skin activation. */
        }
      }
    }

    // Abort if another skin switch superseded this async load; free leaked Blob URLs immediately.
    if (seq !== applySequence) {
      revokeBlobUrls(blobUrls);
      return null;
    }

    newlyCreatedAssets = {
      cacheKey,
      blobUrls,
      assetUrlByPath,
      svgMarkupByPath,
    };
    nextAssets = newlyCreatedAssets;
  }

  const previousAssets =
    newlyCreatedAssets && activeAssets !== newlyCreatedAssets
      ? activeAssets
      : null;

  activeAssets = nextAssets;
  activeSkinDetail = detail;
  activeAllowCustomCss = options.allowCustomCss;
  activeSafeMode = options.safeMode;
  isPreviewMode = false;
  ensureDisplayOverrideSubscription();

  const applied = renderActiveSkinToDom();

  // Revoke previous Blob URLs AFTER the new stylesheet and icon state are active.
  if (previousAssets) {
    revokeBlobUrls(previousAssets.blobUrls);
  }

  return applied;
}

/**
 * Applies an unsaved draft skin from Theme Studio to the current window as a live preview.
 * Temporary Blob URLs are tracked in `activeAssets` and cleanly revoked on subsequent previews
 * or when restoring the persisted skin via `applySkinRuntime`.
 */
export async function applySkinPreview(
  detail: SkinDetail,
  options: {
    inlineAssets?: ReadonlyMap<string, SkinAssetData>;
    fallbackSkinId?: string | null;
    allowCustomCss: boolean;
    safeMode?: boolean;
    forceTheme?: "dark" | "light" | null;
  },
): Promise<AppliedSkinRuntimeState | null> {
  const seq = ++applySequence;
  const referenced = collectReferencedAssetPaths(detail);
  const blobUrls = new Set<string>();
  const assetUrlByPath = new Map<string, string>();
  const svgMarkupByPath = new Map<string, string>();

  const toFetch: string[] = [];
  for (const relPath of referenced) {
    const inline = options.inlineAssets?.get(relPath);
    if (inline) {
      try {
        const created = createAssetBlobUrl(inline);
        blobUrls.add(created.url);
        assetUrlByPath.set(relPath, created.url);
        if (created.svgMarkup !== undefined) {
          svgMarkupByPath.set(relPath, created.svgMarkup);
        }
      } catch {
        /* Skip malformed preview asset cleanly. */
      }
    } else if (options.fallbackSkinId) {
      toFetch.push(relPath);
    }
  }

  if (toFetch.length > 0 && options.fallbackSkinId) {
    const fallbackId = options.fallbackSkinId;
    const loaded = await Promise.allSettled(
      toFetch.map((relPath) => api.skinReadAsset(fallbackId, relPath)),
    );
    for (const result of loaded) {
      if (result.status !== "fulfilled") continue;
      try {
        const created = createAssetBlobUrl(result.value);
        blobUrls.add(created.url);
        assetUrlByPath.set(result.value.relativePath, created.url);
        if (created.svgMarkup !== undefined) {
          svgMarkupByPath.set(result.value.relativePath, created.svgMarkup);
        }
      } catch {
        /* Skip malformed persisted asset cleanly. */
      }
    }
  }

  if (seq !== applySequence) {
    revokeBlobUrls(blobUrls);
    return null;
  }

  const previousAssets = activeAssets;
  activeAssets = {
    cacheKey: `preview:${detail.summary.id}:${seq}`,
    blobUrls,
    assetUrlByPath,
    svgMarkupByPath,
  };
  activeSkinDetail = detail;
  activeAllowCustomCss = options.allowCustomCss && !options.safeMode;
  activeSafeMode = Boolean(options.safeMode);
  isPreviewMode = true;
  previewForcedTheme = options.forceTheme ?? null;

  const applied = renderActiveSkinToDom();

  if (previousAssets) {
    revokeBlobUrls(previousAssets.blobUrls);
  }

  return applied;
}

/** Re-renders the currently active skin when Braid's dark/light/system preference changes. */
export function reapplyActiveSkinForThemeChange(): AppliedSkinRuntimeState {
  return renderActiveSkinToDom();
}

/** Re-renders the active skin immediately when per-skin display tuning overrides change. */
export function reapplyActiveSkinForDisplayOverride(): AppliedSkinRuntimeState | null {
  if (!activeSkinDetail || isPreviewMode || activeSafeMode) return null;
  return renderActiveSkinToDom();
}

/** Tears down injected `<style>`, attributes, and all Blob URLs (used on unmount/test reset). */
export function teardownSkinRuntime() {
  applySequence += 1;
  unsubscribeDisplayOverrides?.();
  unsubscribeDisplayOverrides = null;
  const previous = activeAssets;
  activeAssets = null;
  activeSkinDetail = null;
  activeAllowCustomCss = false;
  activeSafeMode = false;
  isPreviewMode = false;
  previewForcedTheme = null;
  if (typeof document !== "undefined") {
    document.getElementById(ACTIVE_SKIN_STYLE_ID)?.remove();
    const root = document.documentElement;
    clearSkinDomAttributes(root);
    delete root.dataset.skin;
    delete root.dataset.skinRev;
    root.dataset.theme = resolveUserTheme();
  }
  if (previous) revokeBlobUrls(previous.blobUrls);
}

/** Subscribes to Settings theme changes and OS `prefers-color-scheme` so dual/single polarity stays in sync. */
export function bindSkinThemeSync(
  onApplied?: (state: AppliedSkinRuntimeState) => void,
): () => void {
  const sync = () => {
    if (!activeSkinDetail && !activeSafeMode) return;
    const applied = reapplyActiveSkinForThemeChange();
    onApplied?.(applied);
  };
  const unsubSettings = useSettingsStore.subscribe((state, prev) => {
    if (state.settings.theme !== prev.settings.theme) {
      sync();
    }
  });
  const unsubSystem = subscribeSystemTheme(sync);
  return () => {
    unsubSettings();
    unsubSystem();
  };
}

/** Returns count of currently retained Blob URLs (exposed for leak-prevention testing). */
export function getActiveSkinBlobCount(): number {
  return activeAssets?.blobUrls.size ?? 0;
}
