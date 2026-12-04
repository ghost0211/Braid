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

const themeLoaders = {
  dark: () => import("shiki/themes/github-dark.mjs"),
  light: () => import("shiki/themes/github-light.mjs"),
} satisfies Record<MarkdownTheme, () => Promise<unknown>>;

interface HighlighterEntry {
  highlighter: HighlighterCore;
  loadedLanguages: Set<string>;
}

const highlighters = new Map<MarkdownTheme, Promise<HighlighterEntry>>();
const htmlCache = new Map<string, string>();
const MAX_HTML_CACHE = 200;

export function normalizeLanguage(language: string | null | undefined) {
  if (!language) return null;
  const normalized = language.toLowerCase();
  return languageAliases[normalized] ?? normalized;
}

async function createHighlighter(theme: MarkdownTheme) {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] =
    await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
  const themeModule = (await themeLoaders[theme]()) as {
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

function getHighlighter(theme: MarkdownTheme) {
  let entry = highlighters.get(theme);
  if (!entry) {
    entry = createHighlighter(theme);
    highlighters.set(theme, entry);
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
): Promise<string | null> {
  const normalized = normalizeLanguage(language);
  if (!normalized || !languageLoaders[normalized]) return null;

  const cacheKey = `${theme}\u0000${normalized}\u0000${code}`;
  const cached = htmlCache.get(cacheKey);
  if (cached) return cached;

  const { highlighter, loadedLanguages } = await getHighlighter(theme);
  if (!loadedLanguages.has(normalized)) {
    const registration = await languageLoaders[normalized]();
    await highlighter.loadLanguage(registration.default);
    loadedLanguages.add(normalized);
  }

  const html = highlighter.codeToHtml(code, {
    lang: normalized,
    theme,
  });
  cacheHtml(cacheKey, html);
  return html;
}
