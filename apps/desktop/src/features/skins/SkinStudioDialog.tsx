import type {
  SaveCustomSkinInput,
  SkinAssetData,
  SkinAssetInput,
  SkinBackgroundConfig,
  SkinBackgroundFit,
  SkinBackgroundLayer,
  SkinBackgroundMotionKind,
  SkinComposerEffect,
  SkinComposerStyle,
  SkinDetail,
  SkinDockStyle,
  SkinFolderStyle,
  SkinFontFace,
  SkinIconSlot,
  SkinManifest,
  SkinPolarity,
  SkinProjectRunningEffect,
  SkinRunningEffect,
  SkinSceneEffect,
  SkinSceneLayer,
  SkinSceneSandbox,
  SkinSettings,
  SkinSummary,
} from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Image as ImageIcon,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Type as TypeIcon,
  Upload,
} from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  Select,
  Switch,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
import { useSkinsStore } from "../../stores/skins";
import {
  ALLOWED_SHIKI_THEMES,
  computeSkinContrastWarnings,
  DEFAULT_DARK_TOKENS,
  DEFAULT_LIGHT_TOKENS,
  extractAssetUrlsFromCss,
  hasMp4Signature,
  hasWebmSignature,
  inspectCustomCssIssues,
  inspectEffectsCssIssues,
  isValidSkinId,
  isVideoAssetPath,
  MAX_FONT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_SCENE_LAYERS,
  MAX_SVG_CSS_BYTES,
  MAX_TOTAL_SKIN_BYTES,
  MAX_VIDEO_BYTES,
  parseHexRgb,
} from "./contrast";
import { buildSkinSummary, isBuiltinSkinId } from "./presets";
import { applySkinPreview, applySkinRuntime } from "./runtime";
import { validateSceneLayersJson } from "./scene-layers";
import {
  DEFAULT_SCENE_HTML_PATH,
  inspectSceneHtmlIssues,
  MAX_SCENE_HTML_BYTES,
  normalizeSafeSceneHtmlPath,
} from "./scene-sandbox";

export type SkinStudioMode = "create" | "duplicate" | "edit";

export interface SkinStudioDialogProps {
  open: boolean;
  mode: SkinStudioMode;
  baseDetail: SkinDetail | null;
  onOpenChange: (open: boolean) => void;
  onSaved?: (summary: SkinSummary) => void;
}

type StudioTab =
  | "basic"
  | "colors"
  | "background"
  | "effects"
  | "fonts"
  | "icons"
  | "css";
const STUDIO_TABS: readonly StudioTab[] = [
  "basic",
  "colors",
  "background",
  "effects",
  "fonts",
  "icons",
  "css",
] as const;
type BgLayerKey = "app" | "sidebar" | "conversation";

const DEFAULT_SHIKI_SENTINEL = "__default__";
const SWATCH_SLOT_NAMES = ["bg", "panel", "text", "accent", "status"] as const;

const SHIKI_OPTIONS = [
  ...Array.from(ALLOWED_SHIKI_THEMES).sort(),
] as readonly string[];

const PROVIDER_DEFAULTS_DARK: Readonly<Record<string, string>> = {
  "--p-agy": "#4f8bff",
  "--p-codex": "#10a37f",
  "--p-claude": "#d97757",
  "--p-opencode": "#22c1dc",
  "--p-pi": "#e0a82e",
  "--p-kimi": "#6366f1",
  "--p-minimax": "#f43f5e",
  "--p-acp": "#a78bfa",
};

const PROVIDER_DEFAULTS_LIGHT: Readonly<Record<string, string>> = {
  "--p-agy": "#4f8bff",
  "--p-codex": "#10a37f",
  "--p-claude": "#d97757",
  "--p-opencode": "#0891b2",
  "--p-pi": "#c78b12",
  "--p-kimi": "#4f46e5",
  "--p-minimax": "#e11d48",
  "--p-acp": "#a78bfa",
};

const COLOR_GROUPS: ReadonlyArray<{
  id: string;
  labelKey: MessageKey;
  tokens: readonly string[];
}> = [
  {
    id: "appBg",
    labelKey: "skins.studio.colorGroup.appBg",
    tokens: ["--bg-app", "--bg-rail", "--bg-sidebar"],
  },
  {
    id: "surfaces",
    labelKey: "skins.studio.colorGroup.surfaces",
    tokens: [
      "--bg-panel",
      "--bg-elevated",
      "--bg-subtle",
      "--bg-hover",
      "--bg-selected",
      "--border",
      "--border-strong",
    ],
  },
  {
    id: "text",
    labelKey: "skins.studio.colorGroup.text",
    tokens: [
      "--text-primary",
      "--text-secondary",
      "--text-tertiary",
      "--bg-code",
      "--text-code",
    ],
  },
  {
    id: "accent",
    labelKey: "skins.studio.colorGroup.accent",
    tokens: ["--accent", "--text-on-accent", "--bg-send", "--text-on-send"],
  },
  {
    id: "status",
    labelKey: "skins.studio.colorGroup.status",
    tokens: [
      "--status-running",
      "--status-approval",
      "--status-approval-text",
      "--status-done",
      "--status-error",
      "--text-on-error",
      "--diff-add-bg",
      "--diff-del-bg",
    ],
  },
  {
    id: "providers",
    labelKey: "skins.studio.colorGroup.providers",
    tokens: [
      "--p-agy",
      "--p-codex",
      "--p-claude",
      "--p-opencode",
      "--p-pi",
      "--p-kimi",
      "--p-minimax",
      "--p-acp",
    ],
  },
];

export const ALL_SKIN_ICON_SLOTS: readonly SkinIconSlot[] = [
  "appLogo",
  "navNewChat",
  "navCompare",
  "navWorkflows",
  "navSchedules",
  "navBoard",
  "navUsage",
  "navApprovals",
  "navSettings",
  "providerAgy",
  "providerCodex",
  "providerClaude",
  "providerOpencode",
  "providerPi",
  "providerKimi",
  "providerMinimax",
  "providerAcp",
  "composerSend",
  "emptyStateEmblem",
  "statusRunning",
  "statusIdle",
  "statusStarting",
  "statusApproval",
  "statusFailed",
  "statusUnread",
  "navThemeToggle",
  "navQuota",
  "folderClosed",
  "folderOpen",
  "folderRemote",
  "folderScheduled",
  "folderRunning",
] as const;

const BG_LAYERS: ReadonlyArray<{ key: BgLayerKey; labelKey: MessageKey }> = [
  { key: "app", labelKey: "skins.studio.bg.app" },
  { key: "sidebar", labelKey: "skins.studio.bg.sidebar" },
  { key: "conversation", labelKey: "skins.studio.bg.conversation" },
];

interface StudioDraft {
  id: string;
  name: string;
  author: string;
  version: string;
  description: string;
  tagsText: string;
  polarity: SkinPolarity;
  darkTokens: Record<string, string>;
  lightTokens: Record<string, string>;
  codeThemeDark: string;
  codeThemeLight: string;
  radiusFramePx: number;
  radiusControlPx: number;
  panelOpacity: number;
  panelBlurPx: number;
  composerOpacity: number;
  composerBlurPx: number;
  bgApp: SkinBackgroundLayer | null;
  bgSidebar: SkinBackgroundLayer | null;
  bgConversation: SkinBackgroundLayer | null;
  fontSans: string;
  fontMono: string;
  fonts: SkinFontFace[];
  icons: Partial<Record<SkinIconSlot, string>>;
  iconStrokeWidth: number | null;
  runningEffect: SkinRunningEffect;
  dockStyle: SkinDockStyle;
  folderStyle: SkinFolderStyle;
  projectRunningEffect: SkinProjectRunningEffect;
  composerStyle: SkinComposerStyle;
  composerEffect: SkinComposerEffect;
  motionKind: SkinBackgroundMotionKind;
  motionIntensity: number;
  motionSpeed: number;
  sceneEffects: SkinSceneEffect[];
  sceneLayers: SkinSceneLayer[];
  sceneLayersJson: string;
  sceneSandbox: SkinSceneSandbox | null;
  sceneHtml: string;
  sceneAspectRatio: number | null;
  effectsCss: string;
  customCss: string;
}

function defaultTokensFor(variant: "dark" | "light"): Record<string, string> {
  return variant === "dark"
    ? { ...DEFAULT_DARK_TOKENS, ...PROVIDER_DEFAULTS_DARK }
    : { ...DEFAULT_LIGHT_TOKENS, ...PROVIDER_DEFAULTS_LIGHT };
}

function parsePxToken(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const num = Number.parseFloat(value);
  return Number.isFinite(num) ? Math.round(num) : fallback;
}

function toColorInputHex(
  value: string | undefined,
  fallback = "#1a1c20",
): string {
  const rgb = value ? parseHexRgb(value) : null;
  if (!rgb) {
    const fb = parseHexRgb(fallback) ?? [26, 28, 32];
    return `#${fb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  }
  return `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

function slugifyId(raw: string, fallback = "my-custom-skin"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 48);
  if (!cleaned) return fallback;
  return isBuiltinSkinId(cleaned) ? `${cleaned}-custom` : cleaned;
}

function createInitialDraft(
  mode: SkinStudioMode,
  baseDetail: SkinDetail | null,
): StudioDraft {
  const baseDark = defaultTokensFor("dark");
  const baseLight = defaultTokensFor("light");

  if (!baseDetail || mode === "create") {
    return {
      id: "my-custom-skin",
      name: "My Custom Skin",
      author: "",
      version: "1.0.0",
      description: "",
      tagsText: "custom",
      polarity: "dual",
      darkTokens: { ...baseDark },
      lightTokens: { ...baseLight },
      codeThemeDark: "",
      codeThemeLight: "",
      radiusFramePx: 12,
      radiusControlPx: 8,
      panelOpacity: 1,
      panelBlurPx: 0,
      composerOpacity: 1,
      composerBlurPx: 0,
      bgApp: null,
      bgSidebar: null,
      bgConversation: null,
      fontSans: "",
      fontMono: "",
      fonts: [],
      icons: {},
      iconStrokeWidth: null,
      runningEffect: "spinner",
      dockStyle: "default",
      folderStyle: "default",
      projectRunningEffect: "pulse",
      composerStyle: "default",
      composerEffect: "none",
      motionKind: "none",
      motionIntensity: 0.5,
      motionSpeed: 1,
      sceneEffects: [],
      sceneLayers: [],
      sceneLayersJson: "",
      sceneSandbox: null,
      sceneHtml: "",
      sceneAspectRatio: null,
      effectsCss: "",
      customCss: "",
    };
  }

  const m = baseDetail.manifest;
  const hasDark = Boolean(m.variants.dark);
  const hasLight = Boolean(m.variants.light);
  const polarity: SkinPolarity =
    hasDark && hasLight ? "dual" : hasDark ? "dark" : "light";

  const darkTokens = { ...baseDark, ...(m.variants.dark ?? {}) };
  const lightTokens = { ...baseLight, ...(m.variants.light ?? {}) };
  const sampleTokens = m.variants.dark ?? m.variants.light ?? {};

  const draftId =
    mode === "duplicate" ? slugifyId(`${m.id}-custom`, "custom-copy") : m.id;
  const draftName = mode === "duplicate" ? `${m.name} Copy` : m.name;

  return {
    id: draftId,
    name: draftName,
    author: m.author ?? "",
    version: m.version || "1.0.0",
    description: m.description ?? "",
    tagsText: m.tags.join(", "),
    polarity,
    darkTokens,
    lightTokens,
    codeThemeDark: m.codeTheme?.dark ?? "",
    codeThemeLight: m.codeTheme?.light ?? "",
    radiusFramePx: parsePxToken(sampleTokens["--radius-frame"], 12),
    radiusControlPx: parsePxToken(sampleTokens["--radius-control"], 8),
    panelOpacity: m.background?.panelOpacity ?? 1,
    panelBlurPx: m.background?.panelBlurPx ?? 0,
    composerOpacity: m.background?.composerOpacity ?? 1,
    composerBlurPx: m.background?.composerBlurPx ?? 0,
    bgApp: m.background?.app ? { ...m.background.app } : null,
    bgSidebar: m.background?.sidebar ? { ...m.background.sidebar } : null,
    bgConversation: m.background?.conversation
      ? { ...m.background.conversation }
      : null,
    fontSans: sampleTokens["--font-sans"] ?? "",
    fontMono: sampleTokens["--font-mono"] ?? "",
    fonts: m.fonts.map((f) => ({ ...f })),
    icons: { ...m.icons },
    iconStrokeWidth: m.iconStrokeWidth ?? null,
    runningEffect: m.effects?.runningEffect ?? "spinner",
    dockStyle: m.effects?.dockStyle ?? "default",
    folderStyle: m.effects?.folderStyle ?? "default",
    projectRunningEffect: m.effects?.projectRunningEffect ?? "pulse",
    composerStyle: m.effects?.composerStyle ?? "default",
    composerEffect: m.effects?.composerEffect ?? "none",
    motionKind: m.background?.motion?.kind ?? "none",
    motionIntensity: m.background?.motion?.intensity ?? 0.5,
    motionSpeed: m.background?.motion?.speed ?? 1,
    sceneEffects: (m.background?.sceneEffects ?? []).map((item) => ({
      ...item,
    })),
    sceneLayers: (m.background?.sceneLayers ?? []).map((item) => ({
      ...item,
      clipPolygon: item.clipPolygon
        ? item.clipPolygon.map((pt) => [pt[0], pt[1]] as [number, number])
        : undefined,
      motion: item.motion ? { ...item.motion } : item.motion,
    })),
    sceneLayersJson:
      m.background?.sceneLayers && m.background.sceneLayers.length > 0
        ? JSON.stringify(m.background.sceneLayers, null, 2)
        : "",
    sceneSandbox: m.background?.sceneSandbox
      ? { ...m.background.sceneSandbox }
      : null,
    sceneHtml: baseDetail.sceneHtml ?? "",
    sceneAspectRatio: m.background?.sceneAspectRatio ?? null,
    effectsCss: baseDetail.effectsCss ?? "",
    customCss: baseDetail.customCss ?? "",
  };
}

function buildManifestFromDraft(draft: StudioDraft): SkinManifest {
  const applySharedTokens = (tokens: Record<string, string>) => {
    const out: Record<string, string> = { ...tokens };
    out["--radius-frame"] = `${draft.radiusFramePx}px`;
    out["--radius-control"] = `${draft.radiusControlPx}px`;
    if (draft.fontSans.trim()) {
      out["--font-sans"] = draft.fontSans.trim();
    } else {
      delete out["--font-sans"];
    }
    if (draft.fontMono.trim()) {
      out["--font-mono"] = draft.fontMono.trim();
    } else {
      delete out["--font-mono"];
    }
    return out;
  };

  const dark =
    draft.polarity === "dual" || draft.polarity === "dark"
      ? applySharedTokens(draft.darkTokens)
      : null;
  const light =
    draft.polarity === "dual" || draft.polarity === "light"
      ? applySharedTokens(draft.lightTokens)
      : null;

  const palette = dark ?? light ?? DEFAULT_DARK_TOKENS;
  const previewSwatches = [
    "--bg-app",
    "--bg-panel",
    "--text-primary",
    "--accent",
    "--status-done",
  ]
    .map((key) => palette[key])
    .filter((v): v is string => Boolean(v && parseHexRgb(v)));

  const hasGlass = draft.panelOpacity < 0.999 || draft.panelBlurPx > 0;
  const hasComposerGlass =
    draft.composerOpacity < 0.999 || draft.composerBlurPx > 0;
  const motion =
    draft.motionKind !== "none"
      ? {
          kind: draft.motionKind,
          intensity: draft.motionIntensity,
          speed: draft.motionSpeed,
        }
      : null;
  const hasSceneEffects = draft.sceneEffects.length > 0;
  const hasSceneLayers = draft.sceneLayers.length > 0;
  const hasSceneSandbox = draft.sceneHtml.trim().length > 0;
  const sceneSandbox: SkinSceneSandbox | null = hasSceneSandbox
    ? {
        entry:
          normalizeSafeSceneHtmlPath(draft.sceneSandbox?.entry) ??
          DEFAULT_SCENE_HTML_PATH,
        fpsCap: draft.sceneSandbox?.fpsCap ?? 30,
        speed: draft.sceneSandbox?.speed ?? 1,
        intensity: draft.sceneSandbox?.intensity ?? 1,
        pointer: draft.sceneSandbox?.pointer ?? true,
        reducedMotion: draft.sceneSandbox?.reducedMotion ?? "freeze",
      }
    : null;
  const background: SkinBackgroundConfig | null =
    draft.bgApp ||
    draft.bgSidebar ||
    draft.bgConversation ||
    hasGlass ||
    hasComposerGlass ||
    motion ||
    hasSceneEffects ||
    hasSceneLayers ||
    hasSceneSandbox
      ? {
          app: draft.bgApp,
          sidebar: draft.bgSidebar,
          conversation: draft.bgConversation,
          panelOpacity: hasGlass ? draft.panelOpacity : null,
          panelBlurPx: hasGlass ? draft.panelBlurPx : null,
          composerOpacity: hasComposerGlass ? draft.composerOpacity : null,
          composerBlurPx: hasComposerGlass ? draft.composerBlurPx : null,
          motion,
          sceneEffects: hasSceneEffects ? draft.sceneEffects : undefined,
          sceneLayers: hasSceneLayers ? draft.sceneLayers : undefined,
          sceneSandbox,
          sceneAspectRatio:
            (hasSceneEffects || hasSceneLayers) &&
            draft.sceneAspectRatio !== null
              ? draft.sceneAspectRatio
              : null,
        }
      : null;

  const hasEffects =
    draft.runningEffect !== "spinner" ||
    draft.dockStyle !== "default" ||
    draft.folderStyle !== "default" ||
    draft.projectRunningEffect !== "pulse" ||
    draft.composerStyle !== "default" ||
    draft.composerEffect !== "none";
  const effects = hasEffects
    ? {
        runningEffect: draft.runningEffect,
        dockStyle: draft.dockStyle,
        folderStyle: draft.folderStyle,
        projectRunningEffect: draft.projectRunningEffect,
        composerStyle: draft.composerStyle,
        composerEffect: draft.composerEffect,
      }
    : null;

  const codeTheme =
    draft.codeThemeDark || draft.codeThemeLight
      ? {
          dark: draft.codeThemeDark || null,
          light: draft.codeThemeLight || null,
        }
      : null;

  const tags = draft.tagsText
    .split(/[,，]/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  const cleanIcons: Partial<Record<SkinIconSlot, string>> = {};
  for (const slot of ALL_SKIN_ICON_SLOTS) {
    const val = draft.icons[slot];
    if (val) cleanIcons[slot] = val;
  }

  return {
    schemaVersion: 1,
    id: draft.id.trim(),
    name: draft.name.trim() || draft.id.trim() || "Untitled Skin",
    author: draft.author.trim() || null,
    version: draft.version.trim() || "1.0.0",
    description: draft.description.trim() || null,
    tags,
    previewSwatches,
    variants: { dark, light },
    codeTheme,
    background,
    fonts: draft.fonts,
    icons: cleanIcons,
    iconStrokeWidth: draft.iconStrokeWidth,
    customCssPath: draft.customCss.trim() ? "custom.css" : null,
    effectsCssPath: draft.effectsCss.trim() ? "effects.css" : null,
    effects,
  };
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () =>
      reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsArrayBuffer(file);
  });
  return new Uint8Array(buf);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readFileAsBase64(file: File): Promise<string> {
  return bytesToBase64(await readFileBytes(file));
}

function hasGifSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 6) return false;
  const header = String.fromCharCode(
    bytes[0],
    bytes[1],
    bytes[2],
    bytes[3],
    bytes[4],
    bytes[5],
  );
  return header === "GIF87a" || header === "GIF89a";
}

function mimeFromExt(ext: string): string {
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "gif":
      return "image/gif";
    case "webm":
      return "video/webm";
    case "mp4":
      return "video/mp4";
    case "svg":
      return "image/svg+xml";
    case "woff2":
      return "font/woff2";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

function fileExtLower(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

function fontFamilyFromFileName(name: string): string {
  const stem = name
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  const clean = stem.replace(/["'\\;{}<>@]/g, "").trim();
  return clean || "Custom Skin Font";
}

function prependFontFamily(stack: string, family: string): string {
  const quoted = `"${family}"`;
  const trimmed = stack.trim();
  if (!trimmed) return quoted;
  if (trimmed.toLowerCase().includes(family.toLowerCase())) return trimmed;
  return `${quoted}, ${trimmed}`;
}

/** Visual Theme Studio dialog supporting live window preview, lossless cancel restore, save, and export. */
export function SkinStudioDialog({
  open,
  mode,
  baseDetail,
  onOpenChange,
  onSaved,
}: SkinStudioDialogProps) {
  const t = useT();
  const saveCustom = useSkinsStore((state) => state.saveCustom);
  const selectSkin = useSkinsStore((state) => state.selectSkin);
  const exportSkin = useSkinsStore((state) => state.exportSkin);
  const syncAppliedState = useSkinsStore((state) => state.syncAppliedState);

  const [tab, setTab] = useState<StudioTab>("basic");
  const [draft, setDraft] = useState<StudioDraft>(() =>
    createInitialDraft(mode, baseDetail),
  );
  const [editingVariant, setEditingVariant] = useState<"dark" | "light">(
    "dark",
  );
  const [livePreview, setLivePreview] = useState(true);
  const [inlineAssets, setInlineAssets] = useState<Map<string, SkinAssetData>>(
    () => new Map(),
  );
  const [preservedAssetPaths, setPreservedAssetPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [fpsInputText, setFpsInputText] = useState<string>(() =>
    String(createInitialDraft(mode, baseDetail).sceneSandbox?.fpsCap ?? 30),
  );
  const [debouncedSceneHtml, setDebouncedSceneHtml] = useState<string>(
    () => createInitialDraft(mode, baseDetail).sceneHtml,
  );

  const snapshotRef = useRef<{
    detail: SkinDetail | null;
    settings: SkinSettings;
  } | null>(null);
  const savedRef = useRef(false);
  const wasOpenRef = useRef(false);

  const restoreOriginalSkin = useCallback(async () => {
    const snap = snapshotRef.current;
    if (!snap) return;
    const applied = await applySkinRuntime(snap.detail, {
      allowCustomCss: snap.settings.allowCustomCss,
      safeMode: snap.settings.safeMode,
    });
    if (applied) {
      syncAppliedState(applied);
    }
  }, [syncAppliedState]);

  // Initialize studio draft and capture original active skin snapshot when opened.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      savedRef.current = false;
      const storeState = useSkinsStore.getState();
      snapshotRef.current = {
        detail: storeState.activeDetail,
        settings: { ...storeState.settings },
      };

      const initial = createInitialDraft(mode, baseDetail);
      setDraft(initial);
      setFpsInputText(String(initial.sceneSandbox?.fpsCap ?? 30));
      setDebouncedSceneHtml(initial.sceneHtml);
      setEditingVariant(initial.polarity === "light" ? "light" : "dark");
      setTab("basic");
      setLivePreview(true);
      setUploadError(null);
      setFormError(null);
      setInlineAssets(new Map());

      if (mode === "edit" && baseDetail && !baseDetail.summary.builtin) {
        setPreservedAssetPaths(new Set(baseDetail.assetFiles));
      } else {
        setPreservedAssetPaths(new Set());
      }

      // When duplicating a custom skin with bundled assets, preload those assets into the draft.
      if (
        mode === "duplicate" &&
        baseDetail &&
        !baseDetail.summary.builtin &&
        baseDetail.assetFiles.length > 0
      ) {
        let cancelled = false;
        void Promise.allSettled(
          baseDetail.assetFiles.map((relPath) =>
            api.skinReadAsset(baseDetail.summary.id, relPath),
          ),
        ).then((results) => {
          if (cancelled) return;
          const loaded = new Map<string, SkinAssetData>();
          for (const res of results) {
            if (res.status === "fulfilled") {
              loaded.set(res.value.relativePath, res.value);
            }
          }
          if (loaded.size > 0) {
            setInlineAssets(loaded);
          }
        });
        return () => {
          cancelled = true;
        };
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (!savedRef.current) {
        void restoreOriginalSkin();
      }
    }
    return undefined;
  }, [open, mode, baseDetail, restoreOriginalSkin]);

  // Safety guard: restore persisted skin if dialog unmounts while previewing unsaved edits.
  useEffect(() => {
    return () => {
      if (wasOpenRef.current && !savedRef.current) {
        void restoreOriginalSkin();
      }
    };
  }, [restoreOriginalSkin]);

  // Keep active editingVariant synced when polarity becomes single-polarity.
  useEffect(() => {
    if (draft.polarity === "dark" && editingVariant !== "dark") {
      setEditingVariant("dark");
    } else if (draft.polarity === "light" && editingVariant !== "light") {
      setEditingVariant("light");
    }
  }, [draft.polarity, editingVariant]);

  // Debounce live sandbox HTML preview edits (~300ms) so typing does not reload the iframe on every keystroke (I17).
  useEffect(() => {
    if (!draft.sceneHtml.trim()) {
      setDebouncedSceneHtml("");
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSceneHtml(draft.sceneHtml);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draft.sceneHtml]);

  const availableAssets = useMemo(() => {
    const all = new Set<string>(preservedAssetPaths);
    for (const rel of inlineAssets.keys()) all.add(rel);
    return all;
  }, [preservedAssetPaths, inlineAssets]);

  const sceneLayersValidation = useMemo(
    () => validateSceneLayersJson(draft.sceneLayersJson, availableAssets),
    [draft.sceneLayersJson, availableAssets],
  );

  const effectiveSceneLayers =
    sceneLayersValidation.error === null
      ? sceneLayersValidation.layers
      : draft.sceneLayers;

  const manifest = useMemo(
    () =>
      buildManifestFromDraft({
        ...draft,
        sceneLayers: effectiveSceneLayers,
      }),
    [draft, effectiveSceneLayers],
  );

  const contrastWarnings = useMemo(
    () => computeSkinContrastWarnings(manifest.variants),
    [manifest.variants],
  );

  const cssIssues = useMemo(
    () => inspectCustomCssIssues(draft.customCss, availableAssets),
    [draft.customCss, availableAssets],
  );

  const effectsCssIssues = useMemo(
    () => inspectEffectsCssIssues(draft.effectsCss, availableAssets),
    [draft.effectsCss, availableAssets],
  );

  const sceneHtmlIssues = useMemo(
    () => inspectSceneHtmlIssues(draft.sceneHtml),
    [draft.sceneHtml],
  );

  const previewSceneHtmlIssues = useMemo(
    () => inspectSceneHtmlIssues(debouncedSceneHtml),
    [debouncedSceneHtml],
  );

  const previewDetail = useMemo<SkinDetail>(() => {
    const previewId =
      manifest.id && manifest.id !== "default" ? manifest.id : "studio-preview";
    const previewManifest: SkinManifest = { ...manifest, id: previewId };
    const safeCss =
      draft.customCss.trim() && cssIssues.length === 0 ? draft.customCss : null;
    const safeEffectsCss =
      draft.effectsCss.trim() && effectsCssIssues.length === 0
        ? draft.effectsCss
        : null;
    const safeSceneHtml =
      debouncedSceneHtml.trim() && previewSceneHtmlIssues.length === 0
        ? debouncedSceneHtml
        : null;
    return {
      summary: buildSkinSummary(previewManifest, {
        builtin: false,
        hasCustomCss: Boolean(safeCss),
        hasEffectsCss: Boolean(safeEffectsCss),
        hasSceneSandbox: Boolean(safeSceneHtml),
        assetFiles: [...availableAssets],
      }),
      manifest: previewManifest,
      customCss: safeCss,
      effectsCss: safeEffectsCss,
      sceneHtml: safeSceneHtml,
      contrastWarnings,
      assetFiles: [...availableAssets],
    };
  }, [
    manifest,
    draft.customCss,
    draft.effectsCss,
    debouncedSceneHtml,
    cssIssues.length,
    effectsCssIssues.length,
    previewSceneHtmlIssues.length,
    contrastWarnings,
    availableAssets,
  ]);

  // Push live preview to current window whenever draft or preview toggle changes.
  useEffect(() => {
    if (!open) return;
    if (!livePreview) {
      void restoreOriginalSkin();
      return;
    }
    let cancelled = false;
    const fallbackSkinId =
      mode === "edit" && baseDetail && !baseDetail.summary.builtin
        ? baseDetail.summary.id
        : null;
    const inSafeMode = useSkinsStore.getState().settings.safeMode;
    void applySkinPreview(previewDetail, {
      inlineAssets,
      fallbackSkinId,
      allowCustomCss: Boolean(previewDetail.customCss),
      safeMode: inSafeMode,
      forceTheme: draft.polarity === "dual" ? editingVariant : draft.polarity,
    }).then((applied) => {
      if (!cancelled && applied) {
        syncAppliedState(applied);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    livePreview,
    previewDetail,
    inlineAssets,
    mode,
    baseDetail,
    draft.polarity,
    editingVariant,
    restoreOriginalSkin,
    syncAppliedState,
  ]);

  const handleCloseCancel = () => {
    if (!savedRef.current) {
      void restoreOriginalSkin();
    }
    onOpenChange(false);
  };

  const updateToken = (
    variant: "dark" | "light",
    token: string,
    value: string,
  ) => {
    setDraft((prev) => ({
      ...prev,
      darkTokens:
        variant === "dark"
          ? { ...prev.darkTokens, [token]: value }
          : prev.darkTokens,
      lightTokens:
        variant === "light"
          ? { ...prev.lightTokens, [token]: value }
          : prev.lightTokens,
    }));
  };

  const resetColorGroup = (
    variant: "dark" | "light",
    tokens: readonly string[],
  ) => {
    const defaults = defaultTokensFor(variant);
    setDraft((prev) => {
      const target =
        variant === "dark" ? { ...prev.darkTokens } : { ...prev.lightTokens };
      for (const key of tokens) {
        if (defaults[key]) target[key] = defaults[key];
      }
      return variant === "dark"
        ? { ...prev, darkTokens: target }
        : { ...prev, lightTokens: target };
    });
  };

  const handleBgUpload = async (
    layerKey: BgLayerKey,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);

    const ext = fileExtLower(file.name);
    const isVideo = ext === "webm" || ext === "mp4";
    if (
      ![
        "png",
        "jpg",
        "jpeg",
        "webp",
        "avif",
        "gif",
        "svg",
        "webm",
        "mp4",
      ].includes(ext)
    ) {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    const maxBytes = isVideo
      ? MAX_VIDEO_BYTES
      : ext === "svg"
        ? MAX_SVG_CSS_BYTES
        : MAX_IMAGE_BYTES;
    const limitLabel = isVideo ? "15 MiB" : ext === "svg" ? "512 KiB" : "8 MiB";
    if (file.size > maxBytes) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: limitLabel,
        }),
      );
      return;
    }

    try {
      const bytes = await readFileBytes(file);
      if (bytes.byteLength > maxBytes) {
        setUploadError(
          t("skins.studio.error.fileTooLarge", {
            name: file.name,
            limit: limitLabel,
          }),
        );
        return;
      }
      if (ext === "gif" && !hasGifSignature(bytes)) {
        setUploadError(t("skins.studio.error.invalidGif", { name: file.name }));
        return;
      }
      if (ext === "webm" && !hasWebmSignature(bytes)) {
        setUploadError(
          t("skins.studio.error.invalidVideo", { name: file.name }),
        );
        return;
      }
      if (ext === "mp4" && !hasMp4Signature(bytes)) {
        setUploadError(
          t("skins.studio.error.invalidVideo", { name: file.name }),
        );
        return;
      }
      const dataBase64 = bytesToBase64(bytes);
      const relativePath = `assets/bg/${layerKey}.${ext}`;
      const assetData: SkinAssetData = {
        relativePath,
        mimeType: mimeFromExt(ext),
        dataBase64,
        size: bytes.byteLength,
      };
      setInlineAssets((prev) => {
        const next = new Map(prev);
        next.set(relativePath, assetData);
        return next;
      });
      setDraft((prev) => {
        const current =
          layerKey === "app"
            ? prev.bgApp
            : layerKey === "sidebar"
              ? prev.bgSidebar
              : prev.bgConversation;
        const nextLayer: SkinBackgroundLayer = {
          asset: relativePath,
          fit: current?.fit ?? "cover",
          position: current?.position ?? "center",
          opacity: current?.opacity ?? 0.85,
          blurPx: current?.blurPx ?? 0,
          scrimOpacity: current?.scrimOpacity ?? 0.2,
          posterAsset: isVideo ? (current?.posterAsset ?? null) : null,
        };
        if (layerKey === "app") {
          return {
            ...prev,
            bgApp: nextLayer,
            panelOpacity: prev.panelOpacity >= 0.99 ? 0.72 : prev.panelOpacity,
            panelBlurPx:
              prev.panelOpacity >= 0.99 && prev.panelBlurPx === 0
                ? 8
                : prev.panelBlurPx,
            composerOpacity:
              prev.composerOpacity >= 0.99 ? 0.62 : prev.composerOpacity,
            composerBlurPx:
              prev.composerOpacity >= 0.99 && prev.composerBlurPx === 0
                ? 12
                : prev.composerBlurPx,
          };
        }
        if (layerKey === "sidebar") return { ...prev, bgSidebar: nextLayer };
        return { ...prev, bgConversation: nextLayer };
      });
    } catch (error) {
      reportError(error);
    }
  };

  const handleBgPosterUpload = async (
    layerKey: BgLayerKey,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);

    const ext = fileExtLower(file.name);
    if (!["png", "jpg", "jpeg", "webp", "avif", "gif"].includes(ext)) {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: "8 MiB",
        }),
      );
      return;
    }

    try {
      const bytes = await readFileBytes(file);
      if (ext === "gif" && !hasGifSignature(bytes)) {
        setUploadError(t("skins.studio.error.invalidGif", { name: file.name }));
        return;
      }
      const dataBase64 = bytesToBase64(bytes);
      const relativePath = `assets/bg/${layerKey}-poster.${ext}`;
      const assetData: SkinAssetData = {
        relativePath,
        mimeType: mimeFromExt(ext),
        dataBase64,
        size: bytes.byteLength,
      };
      setInlineAssets((prev) => {
        const next = new Map(prev);
        next.set(relativePath, assetData);
        return next;
      });
      updateBgLayer(layerKey, { posterAsset: relativePath });
    } catch (error) {
      reportError(error);
    }
  };

  const updateBgLayer = (
    layerKey: BgLayerKey,
    patch: Partial<SkinBackgroundLayer> | null,
  ) => {
    setDraft((prev) => {
      const current =
        layerKey === "app"
          ? prev.bgApp
          : layerKey === "sidebar"
            ? prev.bgSidebar
            : prev.bgConversation;
      const next =
        patch === null ? null : current ? { ...current, ...patch } : null;
      if (layerKey === "app") return { ...prev, bgApp: next };
      if (layerKey === "sidebar") return { ...prev, bgSidebar: next };
      return { ...prev, bgConversation: next };
    });
  };

  const handleFontUpload = async (
    target: "sans" | "mono",
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);

    const ext = fileExtLower(file.name);
    if (!["woff2", "ttf", "otf"].includes(ext)) {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    if (file.size > MAX_FONT_BYTES) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: "10 MiB",
        }),
      );
      return;
    }

    try {
      const dataBase64 = await readFileAsBase64(file);
      const family = fontFamilyFromFileName(file.name);
      const slug = slugifyId(`${target}-${family}`, `${target}-font`);
      const relativePath = `assets/fonts/${slug}.${ext}`;
      const assetData: SkinAssetData = {
        relativePath,
        mimeType: mimeFromExt(ext),
        dataBase64,
        size: file.size,
      };
      setInlineAssets((prev) => {
        const next = new Map(prev);
        next.set(relativePath, assetData);
        return next;
      });
      setDraft((prev) => {
        const nextFonts = [
          ...prev.fonts.filter((f) => f.src !== relativePath),
          {
            family,
            src: relativePath,
            weight: "400 700",
            style: "normal",
          },
        ];
        return {
          ...prev,
          fonts: nextFonts,
          fontSans:
            target === "sans"
              ? prependFontFamily(prev.fontSans, family)
              : prev.fontSans,
          fontMono:
            target === "mono"
              ? prependFontFamily(prev.fontMono, family)
              : prev.fontMono,
        };
      });
    } catch (error) {
      reportError(error);
    }
  };

  const handleIconUpload = async (
    slot: SkinIconSlot,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);

    const ext = fileExtLower(file.name);
    if (!["svg", "png", "webp", "gif"].includes(ext)) {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    const maxBytes = ext === "svg" ? MAX_SVG_CSS_BYTES : MAX_IMAGE_BYTES;
    if (file.size > maxBytes) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: ext === "svg" ? "512 KiB" : "8 MiB",
        }),
      );
      return;
    }

    try {
      const bytes = await readFileBytes(file);
      if (ext === "gif" && !hasGifSignature(bytes)) {
        setUploadError(t("skins.studio.error.invalidGif", { name: file.name }));
        return;
      }
      const dataBase64 = bytesToBase64(bytes);
      const relativePath = `assets/icons/${slot}.${ext}`;
      const assetData: SkinAssetData = {
        relativePath,
        mimeType: mimeFromExt(ext),
        dataBase64,
        size: file.size,
      };
      setInlineAssets((prev) => {
        const next = new Map(prev);
        next.set(relativePath, assetData);
        return next;
      });
      setDraft((prev) => ({
        ...prev,
        icons: { ...prev.icons, [slot]: relativePath },
      }));
    } catch (error) {
      reportError(error);
    }
  };

  const clearIconSlot = (slot: SkinIconSlot) => {
    setDraft((prev) => {
      const nextIcons = { ...prev.icons };
      delete nextIcons[slot];
      return { ...prev, icons: nextIcons };
    });
  };

  const handleSceneLayerAssetUpload = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);

    if (effectiveSceneLayers.length >= MAX_SCENE_LAYERS) {
      setUploadError(
        t("skins.studio.error.tooManySceneLayers", {
          limit: MAX_SCENE_LAYERS,
        }),
      );
      return;
    }

    const ext = fileExtLower(file.name);
    if (!["png", "jpg", "jpeg", "webp", "avif", "gif", "svg"].includes(ext)) {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    const maxBytes = ext === "svg" ? MAX_SVG_CSS_BYTES : MAX_IMAGE_BYTES;
    if (file.size > maxBytes) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: ext === "svg" ? "512 KiB" : "8 MiB",
        }),
      );
      return;
    }

    try {
      const bytes = await readFileBytes(file);
      if (ext === "gif" && !hasGifSignature(bytes)) {
        setUploadError(t("skins.studio.error.invalidGif", { name: file.name }));
        return;
      }
      const dataBase64 = bytesToBase64(bytes);
      const rawSlug = slugifyId(
        file.name.replace(/\.[^.]+$/, ""),
        "scene-layer",
      );
      const existingLayerIds = new Set(
        effectiveSceneLayers.map((l) => l.id).filter(Boolean),
      );
      let uniqueSlug = rawSlug;
      let relativePath = `assets/scene/${uniqueSlug}.${ext}`;
      let suffix = 2;
      while (
        availableAssets.has(relativePath) ||
        existingLayerIds.has(uniqueSlug)
      ) {
        uniqueSlug = `${rawSlug}-${suffix}`;
        relativePath = `assets/scene/${uniqueSlug}.${ext}`;
        suffix += 1;
      }
      const assetData: SkinAssetData = {
        relativePath,
        mimeType: mimeFromExt(ext),
        dataBase64,
        size: file.size,
      };
      setInlineAssets((prev) => {
        const next = new Map(prev);
        next.set(relativePath, assetData);
        return next;
      });
      setDraft((prev) => {
        const baseLayers =
          sceneLayersValidation.error === null
            ? sceneLayersValidation.layers
            : prev.sceneLayers;
        if (baseLayers.length >= MAX_SCENE_LAYERS) return prev;
        const newLayer: SkinSceneLayer = {
          id: uniqueSlug,
          asset: relativePath,
          x: 0.5,
          y: 0.5,
          width: 0.25,
          originX: 0.5,
          originY: 0.5,
          motion: {
            kind: "rotate",
            periodMs: 20_000,
            runningSpeedMultiplier: 1.5,
          },
        };
        const nextLayers = [...baseLayers, newLayer];
        return {
          ...prev,
          sceneLayers: nextLayers,
          sceneLayersJson: JSON.stringify(nextLayers, null, 2),
        };
      });
    } catch (error) {
      reportError(error);
    }
  };

  const handleSceneLayersJsonChange = (raw: string) => {
    const check = validateSceneLayersJson(raw, availableAssets);
    setDraft((prev) => ({
      ...prev,
      sceneLayersJson: raw,
      sceneLayers: check.error === null ? check.layers : prev.sceneLayers,
    }));
  };

  const handleSceneHtmlUpload = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadError(null);
    if (fileExtLower(file.name) !== "html") {
      setUploadError(
        t("skins.studio.error.unsupportedFile", { name: file.name }),
      );
      return;
    }
    if (file.size > MAX_SCENE_HTML_BYTES) {
      setUploadError(
        t("skins.studio.error.fileTooLarge", {
          name: file.name,
          limit: "256 KiB",
        }),
      );
      return;
    }
    try {
      const text = await file.text();
      setDebouncedSceneHtml(text);
      setDraft((prev) => ({
        ...prev,
        sceneHtml: text,
        sceneSandbox: prev.sceneSandbox ?? {
          entry: DEFAULT_SCENE_HTML_PATH,
          fpsCap: 30,
          speed: 1,
          intensity: 1,
          pointer: true,
          reducedMotion: "freeze",
        },
      }));
    } catch (error) {
      reportError(error);
    }
  };

  const validateAndBuildSaveInput = (): SaveCustomSkinInput | null => {
    const id = draft.id.trim();
    if (!isValidSkinId(id)) {
      setFormError(t("skins.studio.error.invalidId"));
      setTab("basic");
      return null;
    }
    if (isBuiltinSkinId(id)) {
      setFormError(t("skins.studio.error.builtinId", { id }));
      setTab("basic");
      return null;
    }
    if (!draft.name.trim()) {
      setFormError(t("skins.studio.error.emptyName"));
      setTab("basic");
      return null;
    }
    if (cssIssues.length > 0 || effectsCssIssues.length > 0) {
      setFormError(t("skins.studio.error.cssUnsafe"));
      setTab("css");
      return null;
    }
    if (sceneLayersValidation.error) {
      setFormError(sceneLayersValidation.error);
      setTab("effects");
      return null;
    }
    if (sceneHtmlIssues.length > 0) {
      setFormError(sceneHtmlIssues[0]);
      setTab("effects");
      return null;
    }

    // Prune unreferenced newly uploaded assets (e.g. deleted scene layers before save; I15).
    const referencedAssets = new Set<string>();
    const bg = manifest.background;
    if (bg?.app?.asset) referencedAssets.add(bg.app.asset);
    if (bg?.app?.posterAsset) referencedAssets.add(bg.app.posterAsset);
    if (bg?.sidebar?.asset) referencedAssets.add(bg.sidebar.asset);
    if (bg?.sidebar?.posterAsset) referencedAssets.add(bg.sidebar.posterAsset);
    if (bg?.conversation?.asset) referencedAssets.add(bg.conversation.asset);
    if (bg?.conversation?.posterAsset)
      referencedAssets.add(bg.conversation.posterAsset);
    for (const layer of sceneLayersValidation.layers) {
      if (layer.asset) referencedAssets.add(layer.asset);
    }
    for (const font of manifest.fonts) {
      if (font.src) referencedAssets.add(font.src);
    }
    for (const iconPath of Object.values(manifest.icons)) {
      if (iconPath) referencedAssets.add(iconPath);
    }
    for (const rel of extractAssetUrlsFromCss(draft.customCss)) {
      referencedAssets.add(rel);
    }
    for (const rel of extractAssetUrlsFromCss(draft.effectsCss)) {
      referencedAssets.add(rel);
    }

    let inlineTotalBytes = 0;
    const assets: SkinAssetInput[] = [];
    for (const [relativePath, data] of inlineAssets.entries()) {
      if (!referencedAssets.has(relativePath)) continue;
      inlineTotalBytes += data.size;
      assets.push({ relativePath, dataBase64: data.dataBase64 });
    }
    if (inlineTotalBytes > MAX_TOTAL_SKIN_BYTES) {
      setFormError(t("skins.studio.error.packageTooLarge"));
      setTab("background");
      return null;
    }

    const parsedFps = Number(fpsInputText);
    const clampedFps = Number.isFinite(parsedFps)
      ? Math.min(60, Math.max(10, Math.round(parsedFps)))
      : (draft.sceneSandbox?.fpsCap ?? 30);
    const finalManifest: SkinManifest = {
      ...manifest,
      id,
      background: manifest.background
        ? {
            ...manifest.background,
            sceneLayers:
              sceneLayersValidation.layers.length > 0
                ? sceneLayersValidation.layers
                : undefined,
            sceneSandbox: manifest.background.sceneSandbox
              ? { ...manifest.background.sceneSandbox, fpsCap: clampedFps }
              : null,
          }
        : null,
    };

    const preserveExistingAssets =
      mode === "edit" &&
      Boolean(
        baseDetail &&
          !baseDetail.summary.builtin &&
          baseDetail.summary.id === id,
      );

    return {
      manifest: finalManifest,
      customCss: draft.customCss.trim() ? draft.customCss : "",
      effectsCss: draft.effectsCss.trim() ? draft.effectsCss : "",
      sceneHtml: draft.sceneHtml.trim() ? draft.sceneHtml : "",
      assets,
      preserveExistingAssets,
    };
  };

  const handleSaveAndApply = async () => {
    setFormError(null);
    const input = validateAndBuildSaveInput();
    if (!input) return;

    setSaving(true);
    try {
      const summary = await saveCustom(input);
      savedRef.current = true;
      await selectSkin(summary.id);
      toast(t("skins.studio.toast.saved", { name: summary.name }));
      onSaved?.(summary);
      onOpenChange(false);
    } catch (error) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : String(error);
      setFormError(message);
    } finally {
      setSaving(false);
    }
  };

  const handleExportFromStudio = async () => {
    setFormError(null);
    const input = validateAndBuildSaveInput();
    if (!input) return;

    setSaving(true);
    try {
      const summary = await saveCustom(input);
      savedRef.current = true;
      await selectSkin(summary.id);
      const dest = isMockApi
        ? window.prompt(
            t("skins.prompt.exportPath"),
            `${summary.id}.braid-skin`,
          )
        : await invoke<string | null>("plugin:dialog|open", {
            options: {
              directory: true,
              multiple: false,
              title: t("skins.dialog.exportDirTitle"),
            },
          });
      if (dest?.trim()) {
        const exportedPath = await exportSkin(summary.id, dest.trim());
        toast(t("skins.toast.exported", { path: exportedPath }));
      }
      onSaved?.(summary);
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };

  const activeVariantTokens =
    editingVariant === "light" ? draft.lightTokens : draft.darkTokens;

  const dialogTitle =
    mode === "edit"
      ? t("skins.studio.title.edit")
      : mode === "duplicate"
        ? t("skins.studio.title.duplicate")
        : t("skins.studio.title.create");

  const shikiSelectOptions = useMemo(
    () => [
      {
        value: DEFAULT_SHIKI_SENTINEL,
        label: t("skins.studio.field.codeThemeDefault"),
      },
      ...SHIKI_OPTIONS.map((id) => ({ value: id, label: id })),
    ],
    [t],
  );

  const fitOptions = useMemo(
    () => [
      { value: "cover", label: t("skins.studio.bg.fitCover") },
      { value: "contain", label: t("skins.studio.bg.fitContain") },
      { value: "tile", label: t("skins.studio.bg.fitTile") },
    ],
    [t],
  );

  const runningEffectOptions = useMemo(
    () =>
      ["spinner", "pulse", "orbit", "wave", "beam", "sparkle"].map((value) => ({
        value,
        label: t(`skins.studio.effects.running.${value}` as MessageKey),
      })),
    [t],
  );

  const dockStyleOptions = useMemo(
    () =>
      ["default", "pill", "indicator", "glow", "floating"].map((value) => ({
        value,
        label: t(`skins.studio.effects.dock.${value}` as MessageKey),
      })),
    [t],
  );

  const folderStyleOptions = useMemo(
    () =>
      ["default", "tinted", "badge", "minimal"].map((value) => ({
        value,
        label: t(`skins.studio.effects.folder.${value}` as MessageKey),
      })),
    [t],
  );

  const projectRunningEffectOptions = useMemo(
    () =>
      ["pulse", "bar", "shimmer", "border", "aurora", "minimal"].map(
        (value) => ({
          value,
          label: t(
            `skins.studio.effects.projectRunning.${value}` as MessageKey,
          ),
        }),
      ),
    [t],
  );

  const composerStyleOptions = useMemo(
    () =>
      ["default", "glass", "pill", "minimal", "bordered", "floating"].map(
        (value) => ({
          value,
          label: t(`skins.studio.effects.composerStyle.${value}` as MessageKey),
        }),
      ),
    [t],
  );

  const composerEffectOptions = useMemo(
    () =>
      ["none", "glow", "borderFlow", "shimmer", "aurora", "pulse"].map(
        (value) => ({
          value,
          label: t(
            `skins.studio.effects.composerEffect.${value}` as MessageKey,
          ),
        }),
      ),
    [t],
  );

  const motionKindOptions = useMemo(
    () =>
      [
        "none",
        "aurora",
        "particles",
        "petals",
        "grid",
        "ripples",
        "snow",
        "aquarium",
        "windmill",
      ].map((value) => ({
        value,
        label: t(`skins.studio.effects.motion.${value}` as MessageKey),
      })),
    [t],
  );

  const handleStudioTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: StudioTab,
  ) => {
    const idx = STUDIO_TABS.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % STUDIO_TABS.length;
    else if (event.key === "ArrowLeft")
      nextIdx = (idx - 1 + STUDIO_TABS.length) % STUDIO_TABS.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = STUDIO_TABS.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = STUDIO_TABS[nextIdx];
    setTab(nextTab);
    document.getElementById(`skin-studio-tab-${nextTab}`)?.focus();
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleCloseCancel();
        } else {
          onOpenChange(true);
        }
      }}
    >
      <Dialog.Content size="lg" className="skin-studio-dialog">
        <div className="skin-studio-header">
          <div className="skin-studio-header-info">
            <Dialog.Title className="ui-dialog-title">
              {dialogTitle}
            </Dialog.Title>
            <Dialog.Description className="ui-dialog-description">
              {t("skins.studio.desc")}
            </Dialog.Description>
          </div>
          <div className="skin-studio-header-controls">
            <span
              className={
                contrastWarnings.length > 0
                  ? "skin-badge skin-badge--warn"
                  : "skin-badge skin-badge--ok"
              }
              data-testid="studio-contrast-summary"
            >
              {contrastWarnings.length > 0 ? (
                <>
                  <AlertTriangle size={12} aria-hidden="true" />
                  {t("skins.studio.contrastWarn", {
                    count: contrastWarnings.length,
                  })}
                </>
              ) : (
                <>
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {t("skins.studio.contrastPass")}
                </>
              )}
            </span>
            <div className="skin-studio-preview-toggle">
              <label htmlFor="skin-studio-live-preview">
                {t("skins.studio.livePreview")}
              </label>
              <Switch
                id="skin-studio-live-preview"
                aria-label={t("skins.studio.livePreviewAria")}
                checked={livePreview}
                onCheckedChange={setLivePreview}
              />
            </div>
          </div>
        </div>

        <div className="skin-studio-tabs">
          <div
            className="ui-tabs-list skin-studio-tablist"
            role="tablist"
            aria-label={dialogTitle}
          >
            {STUDIO_TABS.map((tabKey) => {
              const selected = tab === tabKey;
              return (
                <button
                  key={tabKey}
                  id={`skin-studio-tab-${tabKey}`}
                  type="button"
                  role="tab"
                  className="ui-tabs-trigger"
                  aria-selected={selected}
                  aria-controls={`skin-studio-panel-${tabKey}`}
                  data-state={selected ? "active" : "inactive"}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setTab(tabKey)}
                  onKeyDown={(event) => handleStudioTabKeyDown(event, tabKey)}
                >
                  {t(`skins.studio.tab.${tabKey}` as MessageKey)}
                </button>
              );
            })}
          </div>

          <div
            id={`skin-studio-panel-${tab}`}
            role="tabpanel"
            aria-labelledby={`skin-studio-tab-${tab}`}
            className="skin-studio-body"
          >
            {uploadError && (
              <p className="skin-import-error" role="alert">
                {uploadError}
              </p>
            )}

            {/* Tab 1: Basic Info */}
            {tab === "basic" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-form-grid">
                  <div className="skin-studio-field">
                    <label
                      htmlFor="skin-studio-name-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.name")}
                    </label>
                    <Input
                      id="skin-studio-name-input"
                      value={draft.name}
                      placeholder={t("skins.studio.field.namePlaceholder")}
                      onChange={(event) => {
                        const nextName = event.target.value;
                        setDraft((prev) => ({
                          ...prev,
                          name: nextName,
                          id:
                            mode === "create" &&
                            (prev.id === "my-custom-skin" ||
                              prev.id ===
                                slugifyId(prev.name, "my-custom-skin"))
                              ? slugifyId(nextName, "my-custom-skin")
                              : prev.id,
                        }));
                      }}
                    />
                  </div>

                  <div className="skin-studio-field">
                    <label
                      htmlFor="skin-studio-id-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.id")}
                    </label>
                    <Input
                      id="skin-studio-id-input"
                      aria-describedby="skin-studio-id-hint"
                      value={draft.id}
                      placeholder={t("skins.studio.field.idPlaceholder")}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          id: event.target.value,
                        }))
                      }
                    />
                    <span id="skin-studio-id-hint" className="skin-studio-hint">
                      {t("skins.studio.field.idHint")}
                    </span>
                  </div>

                  <div className="skin-studio-field">
                    <label
                      htmlFor="skin-studio-author-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.author")}
                    </label>
                    <Input
                      id="skin-studio-author-input"
                      value={draft.author}
                      placeholder={t("skins.studio.field.authorPlaceholder")}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          author: event.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field">
                    <label
                      htmlFor="skin-studio-version-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.version")}
                    </label>
                    <Input
                      id="skin-studio-version-input"
                      value={draft.version}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          version: event.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field skin-studio-field--full">
                    <label
                      htmlFor="skin-studio-desc-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.description")}
                    </label>
                    <Input
                      id="skin-studio-desc-input"
                      value={draft.description}
                      placeholder={t(
                        "skins.studio.field.descriptionPlaceholder",
                      )}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          description: event.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field skin-studio-field--full">
                    <label
                      htmlFor="skin-studio-tags-input"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.field.tags")}
                    </label>
                    <Input
                      id="skin-studio-tags-input"
                      value={draft.tagsText}
                      placeholder={t("skins.studio.field.tagsPlaceholder")}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          tagsText: event.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field">
                    <span className="skin-studio-label">
                      {t("skins.studio.field.codeThemeDark")}
                    </span>
                    <Select
                      label={t("skins.studio.field.codeThemeDark")}
                      value={draft.codeThemeDark || DEFAULT_SHIKI_SENTINEL}
                      options={shikiSelectOptions}
                      onValueChange={(value) =>
                        setDraft((prev) => ({
                          ...prev,
                          codeThemeDark:
                            value === DEFAULT_SHIKI_SENTINEL ? "" : value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field">
                    <span className="skin-studio-label">
                      {t("skins.studio.field.codeThemeLight")}
                    </span>
                    <Select
                      label={t("skins.studio.field.codeThemeLight")}
                      value={draft.codeThemeLight || DEFAULT_SHIKI_SENTINEL}
                      options={shikiSelectOptions}
                      onValueChange={(value) =>
                        setDraft((prev) => ({
                          ...prev,
                          codeThemeLight:
                            value === DEFAULT_SHIKI_SENTINEL ? "" : value,
                        }))
                      }
                    />
                  </div>

                  <div className="skin-studio-field skin-studio-field--full">
                    <span className="skin-studio-label">
                      {t("skins.studio.field.previewSwatches")}
                    </span>
                    <div className="skin-swatches" aria-hidden="true">
                      {manifest.previewSwatches.slice(0, 5).map((hex, pos) => (
                        <span
                          key={`${SWATCH_SLOT_NAMES[pos]}-${hex}`}
                          className="skin-swatch"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 2: Colors & Surface */}
            {tab === "colors" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-polarity-bar">
                  <fieldset
                    className="skin-studio-segmented skin-fieldset-reset"
                    aria-label={t("skins.studio.polarity.label")}
                  >
                    {(["dual", "dark", "light"] as const).map((pol) => (
                      <Button
                        key={pol}
                        variant={draft.polarity === pol ? "primary" : "default"}
                        onClick={() =>
                          setDraft((prev) => ({ ...prev, polarity: pol }))
                        }
                      >
                        {pol === "dual"
                          ? t("skins.studio.polarity.dual")
                          : pol === "dark"
                            ? t("skins.studio.polarity.dark")
                            : t("skins.studio.polarity.light")}
                      </Button>
                    ))}
                  </fieldset>

                  {draft.polarity === "dual" && (
                    <fieldset
                      className="skin-studio-segmented skin-fieldset-reset"
                      aria-label={t("skins.studio.variant.editing")}
                    >
                      <Button
                        variant={
                          editingVariant === "dark" ? "primary" : "default"
                        }
                        onClick={() => setEditingVariant("dark")}
                      >
                        {t("skins.studio.variant.dark")}
                      </Button>
                      <Button
                        variant={
                          editingVariant === "light" ? "primary" : "default"
                        }
                        onClick={() => setEditingVariant("light")}
                      >
                        {t("skins.studio.variant.light")}
                      </Button>
                    </fieldset>
                  )}
                </div>

                {contrastWarnings.length > 0 && (
                  <div
                    className="skin-studio-contrast-box"
                    role="status"
                    data-testid="studio-contrast-warnings"
                  >
                    <div className="skin-studio-contrast-head">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{t("skins.studio.contrastTitle")}</span>
                    </div>
                    <ul className="skin-studio-contrast-list">
                      {contrastWarnings.map((warn) => (
                        <li
                          key={`${warn.variant}-${warn.foregroundToken}-${warn.backgroundToken}`}
                        >
                          {t("skins.studio.contrastItem", {
                            variant:
                              warn.variant === "dark"
                                ? t("skins.polarity.dark")
                                : t("skins.polarity.light"),
                            fg: warn.foregroundToken,
                            bg: warn.backgroundToken,
                            ratio: warn.ratio.toFixed(2),
                            min: warn.minimum.toFixed(1),
                          })}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="skin-studio-surface-box">
                  <h4 className="skin-studio-group-title">
                    {t("skins.studio.surface.title")}
                  </h4>
                  <div className="skin-studio-sliders-grid">
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.radiusFrame")}:{" "}
                        <strong>{draft.radiusFramePx}px</strong>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={24}
                        step={1}
                        value={draft.radiusFramePx}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            radiusFramePx: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.radiusControl")}:{" "}
                        <strong>{draft.radiusControlPx}px</strong>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={16}
                        step={1}
                        value={draft.radiusControlPx}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            radiusControlPx: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.panelOpacity")}:{" "}
                        <strong>{Math.round(draft.panelOpacity * 100)}%</strong>
                      </span>
                      <input
                        type="range"
                        min={0.55}
                        max={1}
                        step={0.01}
                        value={draft.panelOpacity}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            panelOpacity: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.panelBlur")}:{" "}
                        <strong>{draft.panelBlurPx}px</strong>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={24}
                        step={1}
                        value={draft.panelBlurPx}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            panelBlurPx: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.composerOpacity")}:{" "}
                        <strong>
                          {Math.round(draft.composerOpacity * 100)}%
                        </strong>
                      </span>
                      <input
                        type="range"
                        min={0.25}
                        max={1}
                        step={0.01}
                        value={draft.composerOpacity}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            composerOpacity: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.surface.composerBlur")}:{" "}
                        <strong>{draft.composerBlurPx}px</strong>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={24}
                        step={1}
                        value={draft.composerBlurPx}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            composerBlurPx: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                  </div>
                </div>

                <div className="skin-studio-color-groups">
                  {COLOR_GROUPS.map((group) => (
                    <section key={group.id} className="skin-studio-color-group">
                      <div className="skin-studio-group-head">
                        <h4 className="skin-studio-group-title">
                          {t(group.labelKey)}
                        </h4>
                        <Button
                          variant="ghost"
                          onClick={() =>
                            resetColorGroup(editingVariant, group.tokens)
                          }
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          {t("skins.studio.color.resetGroup")}
                        </Button>
                      </div>
                      <div className="skin-studio-token-grid">
                        {group.tokens.map((token) => {
                          const value = activeVariantTokens[token] ?? "";
                          const pickerHex = toColorInputHex(
                            value,
                            defaultTokensFor(editingVariant)[token],
                          );
                          return (
                            <div key={token} className="skin-studio-token-row">
                              <span className="skin-studio-token-name">
                                {token}
                              </span>
                              <div className="skin-studio-token-inputs">
                                <input
                                  type="color"
                                  className="skin-studio-color-picker"
                                  aria-label={t(
                                    "skins.studio.color.pickerAria",
                                    {
                                      token,
                                    },
                                  )}
                                  value={pickerHex}
                                  onChange={(event) =>
                                    updateToken(
                                      editingVariant,
                                      token,
                                      event.target.value,
                                    )
                                  }
                                />
                                <Input
                                  aria-label={t(
                                    "skins.studio.color.valueAria",
                                    {
                                      token,
                                    },
                                  )}
                                  className="skin-studio-color-text"
                                  value={value}
                                  onChange={(event) =>
                                    updateToken(
                                      editingVariant,
                                      token,
                                      event.target.value,
                                    )
                                  }
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              </div>
            )}

            {/* Tab 3: Background Images */}
            {tab === "background" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-bg-list">
                  {BG_LAYERS.map(({ key, labelKey }) => {
                    const layer =
                      key === "app"
                        ? draft.bgApp
                        : key === "sidebar"
                          ? draft.bgSidebar
                          : draft.bgConversation;
                    const inputId = `skin-bg-upload-${key}`;
                    return (
                      <section key={key} className="skin-studio-bg-card">
                        <div className="skin-studio-group-head">
                          <h4 className="skin-studio-group-title">
                            <ImageIcon size={14} aria-hidden="true" />
                            {t(labelKey)}
                          </h4>
                          <div className="skin-studio-inline-actions">
                            <input
                              id={inputId}
                              type="file"
                              accept=".png,.jpg,.jpeg,.webp,.avif,.gif,.svg,.webm,.mp4"
                              className="skin-hidden-file-input"
                              data-testid={`bg-upload-input-${key}`}
                              onChange={(event) =>
                                void handleBgUpload(key, event)
                              }
                            />
                            <Button
                              onClick={() =>
                                document.getElementById(inputId)?.click()
                              }
                            >
                              <Upload size={13} aria-hidden="true" />
                              {layer
                                ? t("skins.studio.bg.replace")
                                : t("skins.studio.bg.upload")}
                            </Button>
                            {layer && (
                              <Button
                                variant="ghost"
                                onClick={() => updateBgLayer(key, null)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                {t("skins.studio.bg.clear")}
                              </Button>
                            )}
                          </div>
                        </div>

                        {!layer ? (
                          <p className="skin-studio-hint">
                            {t("skins.studio.bg.empty")}
                          </p>
                        ) : (
                          <div className="skin-studio-bg-controls">
                            <div className="skin-studio-inline-actions">
                              <span className="skin-studio-asset-path">
                                {layer.asset}
                              </span>
                              {isVideoAssetPath(layer.asset) && (
                                <span
                                  className="skin-badge skin-badge--active"
                                  data-testid={`bg-video-badge-${key}`}
                                >
                                  {t("skins.studio.bg.videoBadge")}
                                </span>
                              )}
                            </div>
                            {isVideoAssetPath(layer.asset) && (
                              <div className="skin-studio-field">
                                <div className="skin-studio-inline-actions">
                                  <input
                                    id={`skin-bg-poster-${key}`}
                                    type="file"
                                    accept=".png,.jpg,.jpeg,.webp,.avif,.gif"
                                    className="skin-hidden-file-input"
                                    data-testid={`bg-poster-input-${key}`}
                                    onChange={(event) =>
                                      void handleBgPosterUpload(key, event)
                                    }
                                  />
                                  <Button
                                    variant="ghost"
                                    onClick={() =>
                                      document
                                        .getElementById(`skin-bg-poster-${key}`)
                                        ?.click()
                                    }
                                  >
                                    <Upload size={12} aria-hidden="true" />
                                    {layer.posterAsset
                                      ? t("skins.studio.bg.posterReplace")
                                      : t("skins.studio.bg.posterUpload")}
                                  </Button>
                                  {layer.posterAsset && (
                                    <>
                                      <span className="skin-studio-asset-path">
                                        {layer.posterAsset}
                                      </span>
                                      <Button
                                        variant="ghost"
                                        onClick={() =>
                                          updateBgLayer(key, {
                                            posterAsset: null,
                                          })
                                        }
                                      >
                                        <Trash2 size={12} aria-hidden="true" />
                                        {t("skins.studio.bg.posterClear")}
                                      </Button>
                                    </>
                                  )}
                                </div>
                                <span className="skin-studio-hint">
                                  {t("skins.studio.bg.posterHint")}
                                </span>
                              </div>
                            )}
                            <div className="skin-studio-form-grid">
                              <div className="skin-studio-field">
                                <span className="skin-studio-label">
                                  {t("skins.studio.bg.fit")}
                                </span>
                                <Select
                                  label={`${t(labelKey)} - ${t("skins.studio.bg.fit")}`}
                                  value={layer.fit}
                                  options={fitOptions}
                                  onValueChange={(val) =>
                                    updateBgLayer(key, {
                                      fit: val as SkinBackgroundFit,
                                    })
                                  }
                                />
                              </div>
                              <div className="skin-studio-field">
                                <label
                                  htmlFor={`skin-bg-position-${key}`}
                                  className="skin-studio-label"
                                >
                                  {t("skins.studio.bg.position")}
                                </label>
                                <Input
                                  id={`skin-bg-position-${key}`}
                                  value={layer.position ?? "center"}
                                  onChange={(event) =>
                                    updateBgLayer(key, {
                                      position: event.target.value,
                                    })
                                  }
                                />
                              </div>
                            </div>

                            <div className="skin-studio-sliders-grid">
                              <label className="skin-studio-slider-row">
                                <span>
                                  {t("skins.studio.bg.opacity")}:{" "}
                                  <strong>
                                    {Math.round(layer.opacity * 100)}%
                                  </strong>
                                </span>
                                <input
                                  type="range"
                                  min={0}
                                  max={1}
                                  step={0.05}
                                  value={layer.opacity}
                                  onChange={(event) =>
                                    updateBgLayer(key, {
                                      opacity: Number(event.target.value),
                                    })
                                  }
                                />
                              </label>
                              <label className="skin-studio-slider-row">
                                <span>
                                  {t("skins.studio.bg.blur")}:{" "}
                                  <strong>{layer.blurPx}px</strong>
                                </span>
                                <input
                                  type="range"
                                  min={0}
                                  max={24}
                                  step={1}
                                  value={layer.blurPx}
                                  onChange={(event) =>
                                    updateBgLayer(key, {
                                      blurPx: Number(event.target.value),
                                    })
                                  }
                                />
                              </label>
                              <label className="skin-studio-slider-row">
                                <span>
                                  {t("skins.studio.bg.scrim")}:{" "}
                                  <strong>
                                    {Math.round(layer.scrimOpacity * 100)}%
                                  </strong>
                                </span>
                                <input
                                  type="range"
                                  min={0}
                                  max={0.9}
                                  step={0.05}
                                  value={layer.scrimOpacity}
                                  onChange={(event) =>
                                    updateBgLayer(key, {
                                      scrimOpacity: Number(event.target.value),
                                    })
                                  }
                                />
                              </label>
                            </div>
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab: Effects & Style */}
            {tab === "effects" && (
              <div className="skin-studio-panel">
                <section className="skin-studio-surface-box">
                  <h4 className="skin-studio-group-title">
                    <Sparkles size={14} aria-hidden="true" />
                    {t("skins.studio.effects.runtimeTitle")}
                  </h4>
                  <p className="skin-studio-hint">
                    {t("skins.studio.effects.runtimeHint")}
                  </p>
                  <div className="skin-studio-form-grid">
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.runningLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.runningLabel")}
                        value={draft.runningEffect}
                        options={runningEffectOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            runningEffect: value as SkinRunningEffect,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.dockLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.dockLabel")}
                        value={draft.dockStyle}
                        options={dockStyleOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            dockStyle: value as SkinDockStyle,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.folderLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.folderLabel")}
                        value={draft.folderStyle}
                        options={folderStyleOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            folderStyle: value as SkinFolderStyle,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.projectRunningLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.projectRunningLabel")}
                        value={draft.projectRunningEffect}
                        options={projectRunningEffectOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            projectRunningEffect:
                              value as SkinProjectRunningEffect,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.composerStyleLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.composerStyleLabel")}
                        value={draft.composerStyle}
                        options={composerStyleOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            composerStyle: value as SkinComposerStyle,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.composerEffectLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.composerEffectLabel")}
                        value={draft.composerEffect}
                        options={composerEffectOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            composerEffect: value as SkinComposerEffect,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field">
                      <span className="skin-studio-label">
                        {t("skins.studio.effects.motionLabel")}
                      </span>
                      <Select
                        label={t("skins.studio.effects.motionLabel")}
                        value={draft.motionKind}
                        options={motionKindOptions}
                        onValueChange={(value) =>
                          setDraft((prev) => ({
                            ...prev,
                            motionKind: value as SkinBackgroundMotionKind,
                          }))
                        }
                      />
                    </div>
                  </div>
                </section>

                <section className="skin-studio-surface-box">
                  <h4 className="skin-studio-group-title">
                    {t("skins.studio.effects.motionTitle")}
                  </h4>
                  <p className="skin-studio-hint">
                    {t("skins.studio.effects.motionHint")}
                  </p>
                  <div className="skin-studio-sliders-grid">
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.effects.motionIntensity")}:{" "}
                        <strong>
                          {Math.round(draft.motionIntensity * 100)}%
                        </strong>
                      </span>
                      <input
                        type="range"
                        min={0.1}
                        max={1}
                        step={0.05}
                        value={draft.motionIntensity}
                        aria-label={t("skins.studio.effects.motionIntensity")}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            motionIntensity: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    <label className="skin-studio-slider-row">
                      <span>
                        {t("skins.studio.effects.motionSpeed")}:{" "}
                        <strong>{draft.motionSpeed.toFixed(2)}x</strong>
                      </span>
                      <input
                        type="range"
                        min={0.25}
                        max={2}
                        step={0.05}
                        value={draft.motionSpeed}
                        aria-label={t("skins.studio.effects.motionSpeed")}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            motionSpeed: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                  </div>
                </section>

                <section className="skin-studio-surface-box">
                  <div className="skin-studio-group-head">
                    <h4 className="skin-studio-group-title">
                      {t("skins.studio.sceneLayers.title")}
                    </h4>
                    <div className="skin-studio-inline-actions">
                      <input
                        id="skin-scene-layer-upload"
                        type="file"
                        accept=".png,.jpg,.jpeg,.webp,.avif,.gif,.svg"
                        className="skin-hidden-file-input"
                        data-testid="scene-layer-upload-input"
                        onChange={(event) =>
                          void handleSceneLayerAssetUpload(event)
                        }
                      />
                      <Button
                        onClick={() =>
                          document
                            .getElementById("skin-scene-layer-upload")
                            ?.click()
                        }
                      >
                        <Upload size={13} aria-hidden="true" />
                        {t("skins.studio.sceneLayers.uploadAsset")}
                      </Button>
                    </div>
                  </div>
                  <p className="skin-studio-hint">
                    {t("skins.studio.sceneLayers.hint")}
                  </p>
                  <div className="skin-studio-form-grid">
                    <div className="skin-studio-field">
                      <label
                        htmlFor="skin-studio-scene-aspect"
                        className="skin-studio-label"
                      >
                        {t("skins.studio.sceneLayers.aspectRatioLabel")}
                      </label>
                      <Input
                        id="skin-studio-scene-aspect"
                        type="number"
                        step="0.0001"
                        min="0.25"
                        max="8"
                        placeholder="1.7778"
                        value={
                          draft.sceneAspectRatio === null
                            ? ""
                            : String(draft.sceneAspectRatio)
                        }
                        onChange={(event) => {
                          const raw = event.target.value.trim();
                          const num = raw ? Number(raw) : Number.NaN;
                          setDraft((prev) => ({
                            ...prev,
                            sceneAspectRatio:
                              Number.isFinite(num) && num >= 0.25 && num <= 8
                                ? num
                                : null,
                          }));
                        }}
                      />
                    </div>
                  </div>
                  <div className="skin-studio-field skin-studio-field--full">
                    <label
                      htmlFor="skin-studio-scene-layers-json"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.sceneLayers.label")}
                    </label>
                    <textarea
                      id="skin-studio-scene-layers-json"
                      className="skin-json-textarea"
                      aria-label={t("skins.studio.sceneLayers.label")}
                      placeholder={t("skins.studio.sceneLayers.placeholder")}
                      value={draft.sceneLayersJson}
                      onChange={(event) =>
                        handleSceneLayersJsonChange(event.target.value)
                      }
                    />
                  </div>
                  {sceneLayersValidation.error ? (
                    <div
                      className="skin-studio-css-alerts"
                      role="alert"
                      data-testid="studio-scene-layers-alert"
                    >
                      <div className="skin-studio-css-alert-item">
                        <AlertTriangle size={13} aria-hidden="true" />
                        <span>{sceneLayersValidation.error}</span>
                      </div>
                    </div>
                  ) : (
                    draft.sceneLayers.length > 0 && (
                      <div
                        className="skin-studio-css-valid"
                        data-testid="studio-scene-layers-valid"
                      >
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>
                          {t("skins.studio.sceneLayers.valid", {
                            count: draft.sceneLayers.length,
                          })}
                        </span>
                      </div>
                    )
                  )}
                </section>

                <section className="skin-studio-surface-box">
                  <div className="skin-studio-group-head">
                    <h4 className="skin-studio-group-title">
                      {t("skins.studio.sceneSandbox.title")}
                    </h4>
                    <div className="skin-studio-inline-actions">
                      <input
                        id="skin-scene-sandbox-upload"
                        type="file"
                        accept=".html"
                        className="skin-hidden-file-input"
                        data-testid="scene-sandbox-upload-input"
                        onChange={(event) => void handleSceneHtmlUpload(event)}
                      />
                      <Button
                        onClick={() =>
                          document
                            .getElementById("skin-scene-sandbox-upload")
                            ?.click()
                        }
                      >
                        <Upload size={13} aria-hidden="true" />
                        {t("skins.studio.sceneSandbox.uploadHtml")}
                      </Button>
                    </div>
                  </div>
                  <p className="skin-studio-hint">
                    {t("skins.studio.sceneSandbox.hint")}
                  </p>
                  <div className="skin-studio-form-grid">
                    <div className="skin-studio-field">
                      <label
                        htmlFor="skin-studio-sandbox-fps"
                        className="skin-studio-label"
                      >
                        {t("skins.studio.sceneSandbox.fpsCapLabel")}
                      </label>
                      <Input
                        id="skin-studio-sandbox-fps"
                        type="number"
                        min={10}
                        max={60}
                        step={5}
                        value={fpsInputText}
                        onChange={(event) => {
                          const raw = event.target.value;
                          setFpsInputText(raw);
                          if (!raw.trim()) return;
                          const num = Number(raw);
                          if (Number.isFinite(num) && num >= 10 && num <= 60) {
                            setDraft((prev) => ({
                              ...prev,
                              sceneSandbox: {
                                entry:
                                  prev.sceneSandbox?.entry ??
                                  DEFAULT_SCENE_HTML_PATH,
                                ...(prev.sceneSandbox ?? {}),
                                fpsCap: Math.round(num),
                              },
                            }));
                          }
                        }}
                        onBlur={() => {
                          const num = Number(fpsInputText);
                          const clamped =
                            fpsInputText.trim() && Number.isFinite(num)
                              ? Math.min(60, Math.max(10, Math.round(num)))
                              : (draft.sceneSandbox?.fpsCap ?? 30);
                          setFpsInputText(String(clamped));
                          setDraft((prev) => ({
                            ...prev,
                            sceneSandbox: {
                              entry:
                                prev.sceneSandbox?.entry ??
                                DEFAULT_SCENE_HTML_PATH,
                              ...(prev.sceneSandbox ?? {}),
                              fpsCap: clamped,
                            },
                          }));
                        }}
                      />
                    </div>
                    <div className="skin-studio-field">
                      <div className="skin-studio-preview-toggle">
                        <label
                          htmlFor="skin-studio-sandbox-pointer"
                          className="skin-studio-label"
                        >
                          {t("skins.studio.sceneSandbox.pointerLabel")}
                        </label>
                        <Switch
                          id="skin-studio-sandbox-pointer"
                          aria-label={t(
                            "skins.studio.sceneSandbox.pointerLabel",
                          )}
                          checked={draft.sceneSandbox?.pointer ?? true}
                          onCheckedChange={(checked) =>
                            setDraft((prev) => ({
                              ...prev,
                              sceneSandbox: {
                                entry:
                                  prev.sceneSandbox?.entry ??
                                  DEFAULT_SCENE_HTML_PATH,
                                ...(prev.sceneSandbox ?? {}),
                                pointer: checked,
                              },
                            }))
                          }
                        />
                      </div>
                    </div>
                  </div>
                  <div className="skin-studio-field skin-studio-field--full">
                    <label
                      htmlFor="skin-studio-scene-sandbox-html"
                      className="skin-studio-label"
                    >
                      {t("skins.studio.sceneSandbox.htmlLabel")}
                    </label>
                    <textarea
                      id="skin-studio-scene-sandbox-html"
                      className="skin-json-textarea"
                      aria-label={t("skins.studio.sceneSandbox.htmlLabel")}
                      placeholder={t("skins.studio.sceneSandbox.placeholder")}
                      value={draft.sceneHtml}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          sceneHtml: event.target.value,
                        }))
                      }
                    />
                  </div>
                  {sceneHtmlIssues.length > 0 ? (
                    <div
                      className="skin-studio-css-alerts"
                      role="alert"
                      data-testid="studio-scene-sandbox-alerts"
                    >
                      {sceneHtmlIssues.map((issue) => (
                        <div key={issue} className="skin-studio-css-alert-item">
                          <AlertTriangle size={13} aria-hidden="true" />
                          <span>{issue}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    draft.sceneHtml.trim().length > 0 && (
                      <div
                        className="skin-studio-css-valid"
                        data-testid="studio-scene-sandbox-valid"
                      >
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>{t("skins.studio.sceneSandbox.valid")}</span>
                      </div>
                    )
                  )}
                </section>
              </div>
            )}

            {/* Tab 4: Fonts */}
            {tab === "fonts" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-surface-box">
                  <h4 className="skin-studio-group-title">
                    <TypeIcon size={14} aria-hidden="true" />
                    {t("skins.studio.fonts.systemTitle")}
                  </h4>
                  <div className="skin-studio-form-grid">
                    <div className="skin-studio-field skin-studio-field--full">
                      <label
                        htmlFor="skin-studio-font-sans"
                        className="skin-studio-label"
                      >
                        {t("skins.studio.fonts.sans")}
                      </label>
                      <Input
                        id="skin-studio-font-sans"
                        value={draft.fontSans}
                        placeholder='"Inter", "Segoe UI", sans-serif'
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            fontSans: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="skin-studio-field skin-studio-field--full">
                      <label
                        htmlFor="skin-studio-font-mono"
                        className="skin-studio-label"
                      >
                        {t("skins.studio.fonts.mono")}
                      </label>
                      <Input
                        id="skin-studio-font-mono"
                        value={draft.fontMono}
                        placeholder='"JetBrains Mono", "Cascadia Code", monospace'
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            fontMono: event.target.value,
                          }))
                        }
                      />
                    </div>
                  </div>
                </div>

                <div className="skin-studio-surface-box">
                  <div className="skin-studio-group-head">
                    <h4 className="skin-studio-group-title">
                      {t("skins.studio.fonts.uploadTitle")}
                    </h4>
                    <div className="skin-studio-inline-actions">
                      <input
                        id="skin-font-upload-sans"
                        type="file"
                        accept=".woff2,.ttf,.otf"
                        className="skin-hidden-file-input"
                        data-testid="font-upload-input-sans"
                        onChange={(event) =>
                          void handleFontUpload("sans", event)
                        }
                      />
                      <input
                        id="skin-font-upload-mono"
                        type="file"
                        accept=".woff2,.ttf,.otf"
                        className="skin-hidden-file-input"
                        data-testid="font-upload-input-mono"
                        onChange={(event) =>
                          void handleFontUpload("mono", event)
                        }
                      />
                      <Button
                        onClick={() =>
                          document
                            .getElementById("skin-font-upload-sans")
                            ?.click()
                        }
                      >
                        <Upload size={13} aria-hidden="true" />
                        {t("skins.studio.fonts.uploadSans")}
                      </Button>
                      <Button
                        onClick={() =>
                          document
                            .getElementById("skin-font-upload-mono")
                            ?.click()
                        }
                      >
                        <Upload size={13} aria-hidden="true" />
                        {t("skins.studio.fonts.uploadMono")}
                      </Button>
                    </div>
                  </div>

                  {draft.fonts.length === 0 ? (
                    <p className="skin-studio-hint">
                      {t("skins.studio.fonts.bundledEmpty")}
                    </p>
                  ) : (
                    <ul className="skin-studio-font-list">
                      {draft.fonts.map((font) => (
                        <li key={font.src} className="skin-studio-font-item">
                          <div className="skin-studio-font-meta">
                            <strong>{font.family}</strong>
                            <span className="skin-studio-asset-path">
                              {font.src}
                            </span>
                          </div>
                          <IconButton
                            label={t("skins.studio.fonts.removeAria", {
                              family: font.family,
                            })}
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                fonts: prev.fonts.filter(
                                  (item) => item.src !== font.src,
                                ),
                              }))
                            }
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </IconButton>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}

            {/* Tab 5: Icon Slots */}
            {tab === "icons" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-surface-box">
                  <div className="skin-studio-group-head">
                    <label className="skin-studio-slider-row skin-studio-slider-row--inline">
                      <span>
                        {t("skins.studio.icons.strokeWidth")}:{" "}
                        <strong>
                          {(draft.iconStrokeWidth ?? 1.75).toFixed(2)}
                        </strong>
                      </span>
                      <input
                        type="range"
                        min={1.2}
                        max={2.4}
                        step={0.05}
                        value={draft.iconStrokeWidth ?? 1.75}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            iconStrokeWidth: Number(event.target.value),
                          }))
                        }
                      />
                    </label>
                    {draft.iconStrokeWidth !== null && (
                      <Button
                        variant="ghost"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            iconStrokeWidth: null,
                          }))
                        }
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        {t("skins.studio.icons.resetStroke")}
                      </Button>
                    )}
                  </div>
                  <p className="skin-studio-hint">
                    {t("skins.studio.icons.formatHint")}
                  </p>
                </div>

                <div className="skin-studio-icons-grid">
                  {ALL_SKIN_ICON_SLOTS.map((slot) => {
                    const assigned = draft.icons[slot];
                    const slotLabel = t(
                      `skins.studio.iconSlot.${slot}` as MessageKey,
                    );
                    const inputId = `skin-icon-upload-${slot}`;
                    return (
                      <div
                        key={slot}
                        className="skin-studio-icon-card"
                        data-slot={slot}
                        data-customized={Boolean(assigned) || undefined}
                      >
                        <div className="skin-studio-icon-head">
                          <span className="skin-studio-icon-name">
                            {slotLabel}
                          </span>
                          <span
                            className={
                              assigned
                                ? "skin-badge skin-badge--active"
                                : "skin-badge"
                            }
                          >
                            {assigned ? (
                              <>
                                <Sparkles size={10} aria-hidden="true" />
                                {t("skins.studio.icons.customBadge")}
                              </>
                            ) : (
                              t("skins.studio.icons.defaultBadge")
                            )}
                          </span>
                        </div>
                        {assigned && (
                          <span className="skin-studio-asset-path">
                            {assigned}
                          </span>
                        )}
                        <div className="skin-studio-inline-actions">
                          <input
                            id={inputId}
                            type="file"
                            accept=".svg,.png,.webp,.gif"
                            className="skin-hidden-file-input"
                            data-testid={`icon-upload-input-${slot}`}
                            onChange={(event) =>
                              void handleIconUpload(slot, event)
                            }
                          />
                          <Button
                            aria-label={t("skins.studio.icons.uploadAria", {
                              slot: slotLabel,
                            })}
                            onClick={() =>
                              document.getElementById(inputId)?.click()
                            }
                          >
                            <Upload size={12} aria-hidden="true" />
                            {t("skins.studio.icons.upload")}
                          </Button>
                          {assigned && (
                            <Button
                              variant="ghost"
                              aria-label={t("skins.studio.icons.clearAria", {
                                slot: slotLabel,
                              })}
                              onClick={() => clearIconSlot(slot)}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                              {t("skins.studio.icons.clear")}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab 6: Effects CSS & Advanced CSS */}
            {tab === "css" && (
              <div className="skin-studio-panel">
                <div className="skin-studio-field skin-studio-field--full">
                  <label
                    htmlFor="skin-studio-effects-css-input"
                    className="skin-studio-label"
                  >
                    {t("skins.studio.effectsCss.label")}
                  </label>
                  <span
                    id="skin-studio-effects-css-hint"
                    className="skin-studio-hint"
                  >
                    {t("skins.studio.effectsCss.hint")}
                  </span>
                  <textarea
                    id="skin-studio-effects-css-input"
                    aria-describedby="skin-studio-effects-css-hint"
                    className="skin-json-textarea"
                    aria-label={t("skins.studio.effectsCss.label")}
                    placeholder={t("skins.studio.effectsCss.placeholder")}
                    value={draft.effectsCss}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        effectsCss: event.target.value,
                      }))
                    }
                  />
                </div>

                {effectsCssIssues.length > 0 ? (
                  <div
                    className="skin-studio-css-alerts"
                    role="alert"
                    data-testid="studio-effects-css-alerts"
                  >
                    {effectsCssIssues.map((issue) => (
                      <div
                        key={`fx:${issue.code}:${issue.detail}`}
                        className="skin-studio-css-alert-item"
                      >
                        <AlertTriangle size={13} aria-hidden="true" />
                        <span>
                          {t(
                            `skins.studio.css.issue.${issue.code}` as MessageKey,
                            { detail: issue.detail },
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  draft.effectsCss.trim().length > 0 && (
                    <div
                      className="skin-studio-css-valid"
                      data-testid="studio-effects-css-valid"
                    >
                      <CheckCircle2 size={13} aria-hidden="true" />
                      <span>{t("skins.studio.effectsCss.valid")}</span>
                    </div>
                  )
                )}

                <div className="skin-studio-field skin-studio-field--full">
                  <label
                    htmlFor="skin-studio-css-input"
                    className="skin-studio-label"
                  >
                    {t("skins.studio.css.label")}
                  </label>
                  <span id="skin-studio-css-hint" className="skin-studio-hint">
                    {t("skins.studio.css.hint")}
                  </span>
                  <textarea
                    id="skin-studio-css-input"
                    aria-describedby="skin-studio-css-hint"
                    className="skin-json-textarea"
                    aria-label={t("skins.studio.css.label")}
                    placeholder={t("skins.studio.css.placeholder")}
                    value={draft.customCss}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        customCss: event.target.value,
                      }))
                    }
                  />
                </div>

                {cssIssues.length > 0 ? (
                  <div
                    className="skin-studio-css-alerts"
                    role="alert"
                    data-testid="studio-css-alerts"
                  >
                    {cssIssues.map((issue) => (
                      <div
                        key={`${issue.code}:${issue.detail}`}
                        className="skin-studio-css-alert-item"
                      >
                        <AlertTriangle size={13} aria-hidden="true" />
                        <span>
                          {t(
                            `skins.studio.css.issue.${issue.code}` as MessageKey,
                            { detail: issue.detail },
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  draft.customCss.trim().length > 0 && (
                    <div
                      className="skin-studio-css-valid"
                      data-testid="studio-css-valid"
                    >
                      <CheckCircle2 size={13} aria-hidden="true" />
                      <span>{t("skins.studio.css.valid")}</span>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        </div>

        {formError && (
          <p className="skin-import-error" role="alert">
            {formError}
          </p>
        )}

        <DialogFooter className="skin-studio-footer">
          <Button variant="ghost" disabled={saving} onClick={handleCloseCancel}>
            {t("skins.studio.action.cancel")}
          </Button>
          <Button
            disabled={
              saving || cssIssues.length > 0 || effectsCssIssues.length > 0
            }
            onClick={() => void handleExportFromStudio()}
          >
            <Download size={14} aria-hidden="true" />
            {t("skins.studio.action.export")}
          </Button>
          <Button
            variant="primary"
            disabled={
              saving || cssIssues.length > 0 || effectsCssIssues.length > 0
            }
            onClick={() => void handleSaveAndApply()}
          >
            <Save size={14} aria-hidden="true" />
            {saving
              ? t("skins.studio.action.saving")
              : t("skins.studio.action.saveApply")}
          </Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
