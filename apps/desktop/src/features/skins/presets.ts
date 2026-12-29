import type {
  SkinDetail,
  SkinManifest,
  SkinPolarity,
  SkinSummary,
} from "@braid/protocol-ts";
import {
  computeSkinContrastWarnings,
  DEFAULT_DARK_TOKENS,
  DEFAULT_LIGHT_TOKENS,
  isVideoAssetPath,
  parseHexRgb,
} from "./contrast";

export const BUILTIN_SKIN_IDS = [
  "default",
  "catppuccin",
  "tokyo-night",
  "nord",
  "rose-pine",
] as const;

export type BuiltinSkinId = (typeof BUILTIN_SKIN_IDS)[number];

export function isBuiltinSkinId(id: string): id is BuiltinSkinId {
  return (BUILTIN_SKIN_IDS as readonly string[]).includes(id);
}

export function derivePolarity(manifest: SkinManifest): SkinPolarity {
  const hasDark = Boolean(manifest.variants.dark);
  const hasLight = Boolean(manifest.variants.light);
  if (hasDark && hasLight) return "dual";
  if (hasDark) return "dark";
  if (hasLight) return "light";
  return "dual";
}

export function derivePreviewSwatches(manifest: SkinManifest): string[] {
  const existing = manifest.previewSwatches.filter(
    (swatch) => parseHexRgb(swatch) !== null,
  );
  if (existing.length > 0) return existing.slice(0, 5);
  const source = manifest.variants.dark ?? manifest.variants.light ?? {};
  const base = manifest.variants.dark
    ? DEFAULT_DARK_TOKENS
    : DEFAULT_LIGHT_TOKENS;
  return [
    "--bg-app",
    "--bg-panel",
    "--text-primary",
    "--accent",
    "--status-done",
  ]
    .map((key) => source[key] ?? base[key])
    .filter((value): value is string => Boolean(value && parseHexRgb(value)));
}

const PREVIEW_ASSET_EXTENSIONS = [
  "webp",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
] as const;

export function derivePreviewAsset(
  manifest: SkinManifest,
  assetFiles?: readonly string[],
): string | null {
  const bg = manifest.background;
  for (const layer of [bg?.app, bg?.conversation, bg?.sidebar]) {
    if (!layer) continue;
    if (layer.posterAsset?.trim()) return layer.posterAsset.trim();
    if (layer.asset && !isVideoAssetPath(layer.asset)) return layer.asset;
  }
  if (!assetFiles || assetFiles.length === 0) return null;
  const available = new Set(assetFiles);
  for (const ext of PREVIEW_ASSET_EXTENSIONS) {
    const root = `preview.${ext}`;
    if (available.has(root)) return root;
    const nested = `assets/preview.${ext}`;
    if (available.has(nested)) return nested;
  }
  return null;
}

export function buildSkinSummary(
  manifest: SkinManifest,
  options: {
    builtin: boolean;
    hasCustomCss: boolean;
    hasEffectsCss?: boolean;
    hasSceneSandbox?: boolean;
    installedAt?: number | null;
    sha256?: string | null;
    assetFiles?: readonly string[];
  },
): SkinSummary {
  const warnings = computeSkinContrastWarnings(manifest.variants);
  const bg = manifest.background;
  const hasMotion = Boolean(bg?.motion && bg.motion.kind !== "none");
  const hasSceneEffects = Boolean(
    bg?.sceneEffects && bg.sceneEffects.length > 0,
  );
  const hasSceneLayers = Boolean(bg?.sceneLayers && bg.sceneLayers.length > 0);
  const hasSceneSandbox = Boolean(options.hasSceneSandbox ?? bg?.sceneSandbox);
  const hasBackground = Boolean(
    bg &&
      (bg.app ||
        bg.sidebar ||
        bg.conversation ||
        hasMotion ||
        hasSceneEffects ||
        hasSceneLayers ||
        hasSceneSandbox ||
        (typeof bg.panelOpacity === "number" && bg.panelOpacity < 0.999) ||
        (typeof bg.panelBlurPx === "number" && bg.panelBlurPx > 0)),
  );
  return {
    id: manifest.id,
    name: manifest.name,
    author: manifest.author ?? null,
    version: manifest.version,
    description: manifest.description ?? null,
    tags: manifest.tags,
    previewSwatches: derivePreviewSwatches(manifest),
    builtin: options.builtin,
    polarity: derivePolarity(manifest),
    hasBackground,
    hasFonts: manifest.fonts.length > 0,
    hasIcons:
      Object.keys(manifest.icons).length > 0 ||
      typeof manifest.iconStrokeWidth === "number",
    hasCustomCss: options.hasCustomCss,
    hasEffectsCss: Boolean(options.hasEffectsCss),
    hasSceneSandbox,
    contrastWarningCount: warnings.length,
    installedAt: options.installedAt ?? null,
    sha256: options.sha256 ?? null,
    previewAsset: derivePreviewAsset(manifest, options.assetFiles),
  };
}

const BUILTIN_MANIFESTS: readonly SkinManifest[] = [
  {
    schemaVersion: 1,
    id: "default",
    name: "Braid Default",
    author: "Braid",
    version: "1.0.0",
    description:
      "Clean, high-contrast minimalist palette aligned 1:1 with Braid tokens.css.",
    tags: ["builtin", "minimal"],
    previewSwatches: ["#111316", "#1a1c20", "#eceef1", "#6e8cff", "#3fb950"],
    variants: {
      dark: { ...DEFAULT_DARK_TOKENS },
      light: { ...DEFAULT_LIGHT_TOKENS },
    },
    codeTheme: { dark: "github-dark", light: "github-light" },
    background: null,
    fonts: [],
    icons: {},
    iconStrokeWidth: null,
    customCssPath: null,
  },
  {
    schemaVersion: 1,
    id: "catppuccin",
    name: "Catppuccin",
    author: "Braid Curated",
    version: "1.0.0",
    description:
      "Soothing pastel palette pairing Mocha (dark) and Latte (light).",
    tags: ["builtin", "pastel"],
    previewSwatches: ["#11111b", "#1e1e2e", "#cdd6f4", "#cba6f7", "#a6e3a1"],
    variants: {
      dark: {
        "--bg-app": "#11111b",
        "--bg-rail": "#11111b",
        "--bg-sidebar": "#11111b",
        "--bg-panel": "#1e1e2e",
        "--bg-elevated": "#242538",
        "--bg-subtle": "#292a3d",
        "--bg-hover": "#313244",
        "--bg-selected": "#3b3d54",
        "--border": "#313244",
        "--border-subtle": "rgba(205, 214, 244, 0.06)",
        "--border-strong": "#45475a",
        "--text-primary": "#cdd6f4",
        "--text-secondary": "#bac2de",
        "--text-tertiary": "#a6adc8",
        "--accent": "#cba6f7",
        "--text-on-accent": "#11111b",
        "--bg-send": "#cdd6f4",
        "--text-on-send": "#11111b",
        "--status-running": "#89b4fa",
        "--status-approval": "#f9e2af",
        "--status-approval-text": "#f9e2af",
        "--status-approval-bg": "rgba(249, 226, 175, 0.14)",
        "--status-approval-bg-hover": "rgba(249, 226, 175, 0.22)",
        "--status-done": "#a6e3a1",
        "--status-error": "#f38ba8",
        "--diff-add-bg": "rgba(166, 227, 161, 0.15)",
        "--diff-del-bg": "rgba(243, 139, 168, 0.16)",
        "--bg-code": "#181825",
        "--text-code": "#cdd6f4",
      },
      light: {
        "--bg-app": "#eff1f5",
        "--bg-rail": "#eff1f5",
        "--bg-sidebar": "#eff1f5",
        "--bg-panel": "#ffffff",
        "--bg-elevated": "#ffffff",
        "--bg-subtle": "#e6e9ef",
        "--bg-hover": "#dce0e8",
        "--bg-selected": "#ccd0da",
        "--border": "#dce0e8",
        "--border-subtle": "rgba(76, 79, 105, 0.08)",
        "--border-strong": "#bcc0cc",
        "--text-primary": "#4c4f69",
        "--text-secondary": "#5c5f77",
        "--text-tertiary": "#6c6f85",
        "--accent": "#7c3aed",
        "--text-on-accent": "#ffffff",
        "--bg-send": "#4c4f69",
        "--text-on-send": "#ffffff",
        "--status-running": "#1e66f5",
        "--status-approval": "#9a5800",
        "--status-approval-text": "#9a5800",
        "--status-approval-bg": "rgba(223, 142, 29, 0.14)",
        "--status-approval-bg-hover": "rgba(223, 142, 29, 0.22)",
        "--status-done": "#2e8428",
        "--status-error": "#d20f39",
        "--diff-add-bg": "#e6f6e6",
        "--diff-del-bg": "#fce6ec",
        "--bg-code": "#eff1f5",
        "--text-code": "#4c4f69",
      },
    },
    codeTheme: { dark: "catppuccin-mocha", light: "catppuccin-latte" },
    background: null,
    fonts: [],
    icons: {},
    iconStrokeWidth: null,
    customCssPath: null,
  },
  {
    schemaVersion: 1,
    id: "tokyo-night",
    name: "Tokyo Night",
    author: "Braid Curated",
    version: "1.0.0",
    description:
      "Crisp indigo night tones paired with a clean Tokyo Day light palette.",
    tags: ["builtin", "indigo"],
    previewSwatches: ["#16161e", "#1f2335", "#c0caf5", "#7aa2f7", "#9ece6a"],
    variants: {
      dark: {
        "--bg-app": "#16161e",
        "--bg-rail": "#16161e",
        "--bg-sidebar": "#16161e",
        "--bg-panel": "#1f2335",
        "--bg-elevated": "#24283b",
        "--bg-subtle": "#292e42",
        "--bg-hover": "#2f3549",
        "--bg-selected": "#363d59",
        "--border": "#292e42",
        "--border-subtle": "rgba(192, 202, 245, 0.06)",
        "--border-strong": "#3b4261",
        "--text-primary": "#c0caf5",
        "--text-secondary": "#a9b1d6",
        "--text-tertiary": "#9aa5ce",
        "--accent": "#7aa2f7",
        "--text-on-accent": "#16161e",
        "--bg-send": "#c0caf5",
        "--text-on-send": "#16161e",
        "--status-running": "#7aa2f7",
        "--status-approval": "#e0af68",
        "--status-approval-text": "#e0af68",
        "--status-approval-bg": "rgba(224, 175, 104, 0.14)",
        "--status-approval-bg-hover": "rgba(224, 175, 104, 0.22)",
        "--status-done": "#9ece6a",
        "--status-error": "#f7768e",
        "--diff-add-bg": "rgba(158, 206, 106, 0.15)",
        "--diff-del-bg": "rgba(247, 118, 142, 0.15)",
        "--bg-code": "#1a1b26",
        "--text-code": "#c0caf5",
      },
      light: {
        "--bg-app": "#e6e7ed",
        "--bg-rail": "#e6e7ed",
        "--bg-sidebar": "#e6e7ed",
        "--bg-panel": "#f8f9fc",
        "--bg-elevated": "#ffffff",
        "--bg-subtle": "#eceef4",
        "--bg-hover": "#e1e3eb",
        "--bg-selected": "#d5d8e4",
        "--border": "#d5d8e4",
        "--border-subtle": "rgba(42, 48, 72, 0.07)",
        "--border-strong": "#b9bfd4",
        "--text-primary": "#2a3048",
        "--text-secondary": "#434a66",
        "--text-tertiary": "#59617d",
        "--accent": "#2e55c7",
        "--text-on-accent": "#ffffff",
        "--bg-send": "#2a3048",
        "--text-on-send": "#ffffff",
        "--status-running": "#2e55c7",
        "--status-approval": "#8c5a00",
        "--status-approval-text": "#8c5a00",
        "--status-approval-bg": "rgba(140, 90, 0, 0.12)",
        "--status-approval-bg-hover": "rgba(140, 90, 0, 0.2)",
        "--status-done": "#347a2a",
        "--status-error": "#c42847",
        "--diff-add-bg": "#e6f6e6",
        "--diff-del-bg": "#fde8ec",
        "--bg-code": "#eef0f6",
        "--text-code": "#2a3048",
      },
    },
    codeTheme: { dark: "tokyo-night", light: "github-light" },
    background: null,
    fonts: [],
    icons: {},
    iconStrokeWidth: null,
    customCssPath: null,
  },
  {
    schemaVersion: 1,
    id: "nord",
    name: "Nord",
    author: "Braid Curated",
    version: "1.0.0",
    description:
      "Arctic, north-bluish Polar Night (dark) and Snow Storm (light) palette.",
    tags: ["builtin", "arctic"],
    previewSwatches: ["#242933", "#2e3440", "#eceff4", "#88c0d0", "#a3be8c"],
    variants: {
      dark: {
        "--bg-app": "#242933",
        "--bg-rail": "#242933",
        "--bg-sidebar": "#242933",
        "--bg-panel": "#2e3440",
        "--bg-elevated": "#353c4a",
        "--bg-subtle": "#3b4252",
        "--bg-hover": "#434c5e",
        "--bg-selected": "#4c566a",
        "--border": "#3b4252",
        "--border-subtle": "rgba(236, 239, 244, 0.06)",
        "--border-strong": "#4c566a",
        "--text-primary": "#eceff4",
        "--text-secondary": "#d8dee9",
        "--text-tertiary": "#b4becf",
        "--accent": "#88c0d0",
        "--text-on-accent": "#1d222b",
        "--bg-send": "#eceff4",
        "--text-on-send": "#242933",
        "--status-running": "#88c0d0",
        "--status-approval": "#ebcb8b",
        "--status-approval-text": "#ebcb8b",
        "--status-approval-bg": "rgba(235, 203, 139, 0.14)",
        "--status-approval-bg-hover": "rgba(235, 203, 139, 0.22)",
        "--status-done": "#a3be8c",
        "--status-error": "#bf616a",
        "--diff-add-bg": "rgba(163, 190, 140, 0.16)",
        "--diff-del-bg": "rgba(191, 97, 106, 0.18)",
        "--bg-code": "#262b36",
        "--text-code": "#eceff4",
      },
      light: {
        "--bg-app": "#eceff4",
        "--bg-rail": "#eceff4",
        "--bg-sidebar": "#eceff4",
        "--bg-panel": "#f8fafc",
        "--bg-elevated": "#ffffff",
        "--bg-subtle": "#e5e9f0",
        "--bg-hover": "#dce2ec",
        "--bg-selected": "#d0d8e5",
        "--border": "#d8dee9",
        "--border-subtle": "rgba(46, 52, 64, 0.07)",
        "--border-strong": "#bcc6d6",
        "--text-primary": "#2e3440",
        "--text-secondary": "#434c5e",
        "--text-tertiary": "#556075",
        "--accent": "#3d6b99",
        "--text-on-accent": "#ffffff",
        "--bg-send": "#2e3440",
        "--text-on-send": "#ffffff",
        "--status-running": "#3d6b99",
        "--status-approval": "#8a5a12",
        "--status-approval-text": "#8a5a12",
        "--status-approval-bg": "rgba(138, 90, 18, 0.12)",
        "--status-approval-bg-hover": "rgba(138, 90, 18, 0.2)",
        "--status-done": "#407339",
        "--status-error": "#b33845",
        "--diff-add-bg": "#e7f3e5",
        "--diff-del-bg": "#fae7e9",
        "--bg-code": "#eef2f7",
        "--text-code": "#2e3440",
      },
    },
    codeTheme: { dark: "nord", light: "github-light" },
    background: null,
    fonts: [],
    icons: {},
    iconStrokeWidth: null,
    customCssPath: null,
  },
  {
    schemaVersion: 1,
    id: "rose-pine",
    name: "Rosé Pine",
    author: "Braid Curated",
    version: "1.0.0",
    description:
      "Warm natural pine, faux fur, and soho vibes in Main (dark) and Dawn (light).",
    tags: ["builtin", "warm"],
    previewSwatches: ["#191724", "#1f1d2e", "#e0def4", "#ebbcba", "#9ccfd8"],
    variants: {
      dark: {
        "--bg-app": "#191724",
        "--bg-rail": "#191724",
        "--bg-sidebar": "#191724",
        "--bg-panel": "#1f1d2e",
        "--bg-elevated": "#26233a",
        "--bg-subtle": "#2c2842",
        "--bg-hover": "#332e4d",
        "--bg-selected": "#3c3659",
        "--border": "#2c2842",
        "--border-subtle": "rgba(224, 222, 244, 0.06)",
        "--border-strong": "#403d52",
        "--text-primary": "#e0def4",
        "--text-secondary": "#c4bedd",
        "--text-tertiary": "#a6a0c2",
        "--accent": "#ebbcba",
        "--text-on-accent": "#191724",
        "--bg-send": "#e0def4",
        "--text-on-send": "#191724",
        "--status-running": "#9ccfd8",
        "--status-approval": "#f6c177",
        "--status-approval-text": "#f6c177",
        "--status-approval-bg": "rgba(246, 193, 119, 0.14)",
        "--status-approval-bg-hover": "rgba(246, 193, 119, 0.22)",
        "--status-done": "#9ccfd8",
        "--status-error": "#eb6f92",
        "--diff-add-bg": "rgba(156, 207, 216, 0.16)",
        "--diff-del-bg": "rgba(235, 111, 146, 0.16)",
        "--bg-code": "#161420",
        "--text-code": "#e0def4",
      },
      light: {
        "--bg-app": "#faf4ed",
        "--bg-rail": "#faf4ed",
        "--bg-sidebar": "#faf4ed",
        "--bg-panel": "#fffaf3",
        "--bg-elevated": "#ffffff",
        "--bg-subtle": "#f2e9e1",
        "--bg-hover": "#ebe0d6",
        "--bg-selected": "#e2d5c8",
        "--border": "#e6dbd0",
        "--border-subtle": "rgba(59, 53, 86, 0.07)",
        "--border-strong": "#cfc1b5",
        "--text-primary": "#3b3556",
        "--text-secondary": "#575279",
        "--text-tertiary": "#686285",
        "--accent": "#9a4543",
        "--text-on-accent": "#ffffff",
        "--bg-send": "#3b3556",
        "--text-on-send": "#ffffff",
        "--status-running": "#286983",
        "--status-approval": "#8c5308",
        "--status-approval-text": "#8c5308",
        "--status-approval-bg": "rgba(140, 83, 8, 0.12)",
        "--status-approval-bg-hover": "rgba(140, 83, 8, 0.2)",
        "--status-done": "#286983",
        "--status-error": "#b43c5e",
        "--diff-add-bg": "#e6f2f5",
        "--diff-del-bg": "#fbe8ee",
        "--bg-code": "#f4ede8",
        "--text-code": "#3b3556",
      },
    },
    codeTheme: { dark: "rose-pine", light: "rose-pine-dawn" },
    background: null,
    fonts: [],
    icons: {},
    iconStrokeWidth: null,
    customCssPath: null,
  },
];

/** Returns a fresh clone of all 5 built-in preset details. */
export function getBuiltinSkinDetails(): SkinDetail[] {
  return BUILTIN_MANIFESTS.map((manifest) => {
    const cloned = structuredClone(manifest);
    const contrastWarnings = computeSkinContrastWarnings(cloned.variants);
    return {
      summary: buildSkinSummary(cloned, {
        builtin: true,
        hasCustomCss: false,
        hasEffectsCss: false,
        hasSceneSandbox: false,
      }),
      manifest: cloned,
      customCss: null,
      effectsCss: null,
      sceneHtml: null,
      contrastWarnings,
      assetFiles: [],
    };
  });
}

/** Looks up one built-in preset detail by ID. */
export function getBuiltinSkinDetail(id: string): SkinDetail | null {
  return (
    getBuiltinSkinDetails().find((item) => item.manifest.id === id) ?? null
  );
}
