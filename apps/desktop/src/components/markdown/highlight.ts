import type { HighlighterCore, LanguageRegistration } from "shiki/core";

export type MarkdownTheme = "dark" | "light";

type LanguageLoader = () => Promise<{
  default: LanguageRegistration[];
}>;

const languageAliases: Record<string, string> = {
  cjs: "javascript",
  js: "javascript",
  jsx: "jsx",
  md: "markdown",
  mjs: "javascript",
  py: "python",
  sh: "bash",
  shell: "bash",
  ts: "typescript",
  yml: "yaml",
};

const languageLoaders: Record<string, LanguageLoader> = {
  bash: () => import("shiki/langs/bash.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonl: () => import("shiki/langs/jsonl.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

type ShikiThemeLoader = () => Promise<unknown>;

const namedThemeLoaders: Record<string, ShikiThemeLoader> = {
  "ayu-dark": () => import("shiki/themes/ayu-dark.mjs"),
  "ayu-light": () => import("shiki/themes/ayu-light.mjs"),
  "catppuccin-frappe": () => import("shiki/themes/catppuccin-frappe.mjs"),
  "catppuccin-latte": () => import("shiki/themes/catppuccin-latte.mjs"),
  "catppuccin-macchiato": () => import("shiki/themes/catppuccin-macchiato.mjs"),
  "catppuccin-mocha": () => import("shiki/themes/catppuccin-mocha.mjs"),
  dracula: () => import("shiki/themes/dracula.mjs"),
  "everforest-dark": () => import("shiki/themes/everforest-dark.mjs"),
  "everforest-light": () => import("shiki/themes/everforest-light.mjs"),
  "github-dark": () => import("shiki/themes/github-dark.mjs"),
  "github-dark-dimmed": () => import("shiki/themes/github-dark-dimmed.mjs"),
  "github-light": () => import("shiki/themes/github-light.mjs"),
  "gruvbox-dark-medium": () => import("shiki/themes/gruvbox-dark-medium.mjs"),
  "gruvbox-light-medium": () => import("shiki/themes/gruvbox-light-medium.mjs"),
  "kanagawa-lotus": () => import("shiki/themes/kanagawa-lotus.mjs"),
  "kanagawa-wave": () => import("shiki/themes/kanagawa-wave.mjs"),
  monokai: () => import("shiki/themes/monokai.mjs"),
  "night-owl": () => import("shiki/themes/night-owl.mjs"),
  "night-owl-light": () => import("shiki/themes/night-owl-light.mjs"),
  nord: () => import("shiki/themes/nord.mjs"),
  "one-dark-pro": () => import("shiki/themes/one-dark-pro.mjs"),
  "one-light": () => import("shiki/themes/one-light.mjs"),
  poimandres: () => import("shiki/themes/poimandres.mjs"),
  "rose-pine": () => import("shiki/themes/rose-pine.mjs"),
  "rose-pine-dawn": () => import("shiki/themes/rose-pine-dawn.mjs"),
  "rose-pine-moon": () => import("shiki/themes/rose-pine-moon.mjs"),
  "solarized-dark": () => import("shiki/themes/solarized-dark.mjs"),
  "solarized-light": () => import("shiki/themes/solarized-light.mjs"),
  "tokyo-night": () => import("shiki/themes/tokyo-night.mjs"),
  vesper: () => import("shiki/themes/vesper.mjs"),
  "vitesse-dark": () => import("shiki/themes/vitesse-dark.mjs"),
  "vitesse-light": () => import("shiki/themes/vitesse-light.mjs"),
};

interface HighlighterEntry {
  highlighter: HighlighterCore;
  loadedLanguages: Set<string>;
}

const highlighters = new Map<string, Promise<HighlighterEntry>>();
const htmlCache = new Map<string, string>();
const MAX_HTML_CACHE = 200;

export function normalizeLanguage(language: string | null | undefined) {
  if (!language) return null;
  const normalized = language.toLowerCase();
  return languageAliases[normalized] ?? normalized;
}

/** Resolves an optional skin Shiki theme name against the safe built-in allowlist. */
export function resolveShikiThemeId(
  theme: MarkdownTheme,
  skinCodeTheme?: string | null,
): string {
  const candidate = skinCodeTheme?.trim().toLowerCase();
  if (candidate && candidate in namedThemeLoaders) {
    return candidate;
  }
  return theme === "light" ? "github-light" : "github-dark";
}

async function createHighlighter(shikiThemeId: string) {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] =
    await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
  const loader =
    namedThemeLoaders[shikiThemeId] ?? namedThemeLoaders["github-dark"];
  const themeModule = (await loader()) as {
    default: Parameters<typeof createHighlighterCore>[0]["themes"] extends
      | (infer T)[]
      | undefined
      ? T
      : never;
  };
  const highlighter = await createHighlighterCore({
    themes: [themeModule.default],
    langs: [],
    engine: createJavaScriptRegexEngine(),
    warnings: false,
  });
  return { highlighter, loadedLanguages: new Set<string>() };
}

function getHighlighter(shikiThemeId: string) {
  let entry = highlighters.get(shikiThemeId);
  if (!entry) {
    entry = createHighlighter(shikiThemeId);
    highlighters.set(shikiThemeId, entry);
  }
  return entry;
}

function cacheHtml(key: string, html: string) {
  if (htmlCache.size >= MAX_HTML_CACHE) {
    const oldest = htmlCache.keys().next().value;
    if (oldest) htmlCache.delete(oldest);
  }
  htmlCache.set(key, html);
}

export async function highlightCode(
  code: string,
  language: string | null | undefined,
  theme: MarkdownTheme,
  skinCodeTheme?: string | null,
): Promise<string | null> {
  const normalized = normalizeLanguage(language);
  if (!normalized || !languageLoaders[normalized]) return null;

  const shikiThemeId = resolveShikiThemeId(theme, skinCodeTheme);
  const cacheKey = `${shikiThemeId}\u0000${normalized}\u0000${code}`;
  const cached = htmlCache.get(cacheKey);
  if (cached) return cached;

  const { highlighter, loadedLanguages } = await getHighlighter(shikiThemeId);
  if (!loadedLanguages.has(normalized)) {
    const registration = await languageLoaders[normalized]();
    await highlighter.loadLanguage(registration.default);
    loadedLanguages.add(normalized);
  }

  const html = highlighter.codeToHtml(code, {
    lang: normalized,
    theme: shikiThemeId,
  });
  cacheHtml(cacheKey, html);
  return html;
}
