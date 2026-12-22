import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  FileText,
  ImageOff,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import {
  Children,
  isValidElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown, {
  type Components,
  defaultUrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import { openWebLink } from "../../features/preview/url";
import { t, useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { Button, Dialog, IconButton, Skeleton, toast } from "../ui";
import { highlightCode, type MarkdownTheme } from "./highlight";
import {
  formatMarkdownImageBytes,
  getCachedMarkdownImage,
  isSafeImageDataUrl,
  type LoadedMarkdownImage,
  loadMarkdownImage,
  type MarkdownImageContext,
  resolveMarkdownImageTarget,
} from "./markdown-images";
import "./markdown.css";

const plugins = [remarkGfm];
const COLLAPSE_AFTER_LINES = 25;

function readDocumentThemeState(): {
  theme: MarkdownTheme;
  codeTheme: string | null;
} {
  return {
    theme:
      document.documentElement.dataset.theme === "light" ? "light" : "dark",
    codeTheme: document.documentElement.dataset.skinCodeTheme || null,
  };
}

function useDocumentTheme(): {
  theme: MarkdownTheme;
  codeTheme: string | null;
} {
  const [state, setState] = useState(readDocumentThemeState);

  useEffect(() => {
    const update = () => {
      const next = readDocumentThemeState();
      setState((prev) =>
        prev.theme === next.theme && prev.codeTheme === next.codeTheme
          ? prev
          : next,
      );
    };
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "data-theme",
        "data-skin",
        "data-skin-rev",
        "data-skin-code-theme",
      ],
    });
    return () => observer.disconnect();
  }, []);

  return state;
}

function nodeText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number")
        return String(child);
      if (isValidElement<{ children?: unknown }>(child) && child.props.children)
        return nodeText(child.props.children as ReactNode);
      return "";
    })
    .join("");
}

async function copyText(text: string, label = t("common.copied")) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast(t("common.copyFailed"), "error");
  }
}

function CodeBlock({
  code,
  language,
}: {
  code: string;
  language: string | null;
}) {
  const tr = useT();
  const { theme, codeTheme } = useDocumentTheme();
  const [expanded, setExpanded] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const highlightedRef = useRef<HTMLDivElement>(null);
  const lineCount = code.split("\n").length;
  const collapsible = lineCount > COLLAPSE_AFTER_LINES;

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    void highlightCode(code, language, theme, codeTheme)
      .then((result) => {
        if (!cancelled) setHtml(result);
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [code, codeTheme, language, theme]);

  useLayoutEffect(() => {
    const root = highlightedRef.current;
    if (!root) return;
    if (!html) {
      root.replaceChildren();
      return;
    }
    const template = document.createElement("template");
    template.innerHTML = html;
    for (const element of Array.from(template.content.querySelectorAll("*"))) {
      if (!["PRE", "CODE", "SPAN"].includes(element.tagName)) {
        element.replaceWith(document.createTextNode(element.textContent ?? ""));
        continue;
      }
      for (const attribute of Array.from(element.attributes)) {
        const allowed =
          attribute.name === "class" ||
          (attribute.name === "style" && element.tagName === "SPAN");
        if (!allowed) element.removeAttribute(attribute.name);
      }
    }
    root.replaceChildren(...template.content.childNodes);
  }, [html]);

  if (language === "mermaid") {
    return <MermaidBlock code={code} theme={theme} />;
  }

  return (
    <div className="md-code" data-language={language ?? "text"}>
      <div className="md-code-header">
        <span>{language ?? "text"}</span>
        <span className="md-code-actions">
          <IconButton
            label={tr("md.copyCode")}
            onClick={() => {
              setCopying(true);
              void copyText(code).finally(() => {
                window.setTimeout(() => setCopying(false), 900);
              });
            }}
          >
            {copying ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )}
          </IconButton>
        </span>
      </div>
      <div
        className="md-code-scroll"
        data-collapsed={collapsible && !expanded ? "true" : "false"}
      >
        {html ? (
          <div ref={highlightedRef} className="md-code-highlight" />
        ) : (
          <pre className="md-code-plain">
            <code>{code}</code>
          </pre>
        )}
      </div>
      {collapsible && (
        <button
          type="button"
          className="md-code-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDown size={14} aria-hidden="true" />
          {expanded
            ? tr("md.collapseCode")
            : tr("md.expandAllLines", { count: lineCount })}
        </button>
      )}
    </div>
  );
}

function MermaidBlock({ code, theme }: { code: string; theme: MarkdownTheme }) {
  const tr = useT();
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setError(null);
    void import("mermaid")
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: theme === "dark" ? "dark" : "default",
          fontFamily: "var(--font-sans)",
        });
        return mermaid.render(`braid-md-${reactId}`, code);
      })
      .then((result) => {
        if (!cancelled) setSvg(result.svg);
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [code, reactId, theme]);

  if (error) {
    return (
      <div className="md-mermaid-error">
        <span>{tr("md.mermaidFailed")}</span>
        <details>
          <summary>{tr("md.viewSource")}</summary>
          <pre>{code}</pre>
          <p>{error}</p>
        </details>
      </div>
    );
  }

  return (
    <>
      {svg ? (
        <img
          className="md-mermaid"
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
          alt={tr("md.mermaidAlt")}
        />
      ) : (
        <div className="md-mermaid-loading">
          <Skeleton />
          <Skeleton />
          <Skeleton />
          <span>
            <LoaderCircle size={14} aria-hidden="true" />{" "}
            {tr("md.renderingDiagram")}
          </span>
        </div>
      )}
    </>
  );
}

function extractFence(node: ReactNode): {
  code: string;
  language: string | null;
} {
  const child = Children.toArray(node)[0];
  if (!isValidElement<{ className?: string; children?: unknown }>(child)) {
    return { code: "", language: null };
  }
  const match = /language-([^\s]+)/.exec(child.props.className ?? "");
  return {
    code: nodeText(child.props.children as ReactNode).replace(/\n$/, ""),
    language: match?.[1] ?? null,
  };
}

const BRAID_FILE_SCHEME = "braid-file:";
const CODEX_FILE_CITATION_RE =
  /:{1,2}codex-file-citation(?:\[([^\]]*)\])?\{([^{}\r\n]+)\}/g;
const DIRECTIVE_ATTR_RE =
  /([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s}]+))/g;

function unescapeDirectiveAttr(value: string): string {
  return value.replace(/\\(["'\\])/g, "$1");
}

function normalizeCitationPath(raw: string): string {
  const trimmed = raw.trim();
  if (/^file:/i.test(trimmed)) {
    try {
      const parsed = decodeURIComponent(new URL(trimmed).pathname);
      return parsed.replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return trimmed.replace(/\\/g, "/");
    }
  }
  return trimmed.replace(/\\/g, "/");
}

function basenameFromPath(normalizedPath: string): string {
  const clean = normalizedPath.replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return slash >= 0 && slash + 1 < clean.length
    ? clean.slice(slash + 1)
    : clean;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]*_`~<>]/g, "\\$&");
}

function replaceCodexFileCitationsInPlainText(text: string): string {
  if (!text.includes("codex-file-citation")) return text;
  return text.replace(
    CODEX_FILE_CITATION_RE,
    (fullMatch, bracketLabel: string | undefined, rawAttrs: string) => {
      const attrs: Record<string, string> = {};
      DIRECTIVE_ATTR_RE.lastIndex = 0;
      for (const match of rawAttrs.matchAll(DIRECTIVE_ATTR_RE)) {
        const key = match[1].toLowerCase();
        const rawValue = match[2] ?? match[3] ?? match[4] ?? "";
        attrs[key] = unescapeDirectiveAttr(rawValue);
      }
      const rawPath = attrs.path?.trim();
      if (!rawPath) return fullMatch;

      const normalizedPath = normalizeCitationPath(rawPath);
      if (!normalizedPath) return fullMatch;

      const lineSuffix = (() => {
        const start = attrs.start_line ?? attrs.startline;
        const end = attrs.end_line ?? attrs.endline;
        if (start && end && end !== start) return `:${start}-${end}`;
        if (start) return `:${start}`;
        if (attrs.line) return `:${attrs.line}`;
        if (attrs.lines) return `:${attrs.lines}`;
        return "";
      })();

      const baseLabel =
        bracketLabel?.trim() ||
        attrs.label?.trim() ||
        attrs.title?.trim() ||
        basenameFromPath(normalizedPath);
      const displayLabel =
        lineSuffix && !baseLabel.endsWith(lineSuffix)
          ? `${baseLabel}${lineSuffix}`
          : baseLabel;

      return `[${escapeMarkdownLinkLabel(displayLabel)}](${BRAID_FILE_SCHEME}${encodeURIComponent(normalizedPath)})`;
    },
  );
}

function preprocessInlineOutsideCode(chunk: string): string {
  if (!chunk.includes("codex-file-citation")) return chunk;
  let out = "";
  let i = 0;
  let plainStart = 0;

  while (i < chunk.length) {
    if (chunk[i] !== "`") {
      i += 1;
      continue;
    }
    let tickLen = 1;
    while (i + tickLen < chunk.length && chunk[i + tickLen] === "`") {
      tickLen += 1;
    }
    let closeIndex = -1;
    let scan = i + tickLen;
    while (scan < chunk.length) {
      if (chunk[scan] !== "`") {
        scan += 1;
        continue;
      }
      let runLen = 1;
      while (scan + runLen < chunk.length && chunk[scan + runLen] === "`") {
        runLen += 1;
      }
      if (runLen === tickLen) {
        closeIndex = scan + runLen;
        break;
      }
      scan += runLen;
    }

    if (closeIndex !== -1) {
      if (i > plainStart) {
        out += replaceCodexFileCitationsInPlainText(chunk.slice(plainStart, i));
      }
      out += chunk.slice(i, closeIndex);
      i = closeIndex;
      plainStart = closeIndex;
    } else {
      i += tickLen;
    }
  }

  if (plainStart < chunk.length) {
    out += replaceCodexFileCitationsInPlainText(chunk.slice(plainStart));
  }
  return out;
}

/**
 * Rewrites Codex `:codex-file-citation{path="..."}` directives outside code fences
 * and inline code spans into clickable Markdown file-citation links.
 */
export function preprocessMarkdownDirectives(source: string): string {
  if (!source.includes("codex-file-citation")) return source;
  const lines = source.split(/(\r?\n)/);
  let out = "";
  let plainBuffer = "";
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const flushPlain = () => {
    if (!plainBuffer) return;
    out += preprocessInlineOutsideCode(plainBuffer);
    plainBuffer = "";
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const eol = lines[i + 1] ?? "";
    if (fenceChar === null) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (
        openMatch &&
        (openMatch[1][0] === "~" || !openMatch[2].includes("`"))
      ) {
        flushPlain();
        fenceChar = openMatch[1][0] as "`" | "~";
        fenceLen = openMatch[1].length;
        out += line + eol;
      } else {
        plainBuffer += line + eol;
      }
    } else {
      out += line + eol;
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  flushPlain();
  return out;
}

function transformMarkdownUrl(url: string, key: string): string {
  if (
    key === "href" &&
    (/^braid-file:/i.test(url) ||
      /^file:/i.test(url) ||
      /^[A-Za-z]:[\\/]/.test(url))
  ) {
    return url;
  }
  if (
    key === "src" &&
    (/^file:/i.test(url) ||
      /^[A-Za-z]:[\\/]/.test(url) ||
      isSafeImageDataUrl(url))
  ) {
    return url;
  }
  return defaultUrlTransform(url);
}

function safeDecodeUriComponent(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pathFromHref(
  href: string | undefined,
  allowLineSuffix = false,
): string | null {
  if (!href) return null;
  if (href.startsWith("file:")) {
    try {
      const path = decodeURIComponent(new URL(href).pathname);
      return path.replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return null;
    }
  }
  const hasScheme =
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) && !/^[A-Za-z]:[\\/]/.test(href);
  if (
    !href.includes("://") &&
    !hasScheme &&
    !href.startsWith("#") &&
    !/\s/.test(href)
  ) {
    const stripped = href.replace(/[#?].*$/, "");
    const withoutLine = allowLineSuffix
      ? stripped.replace(/:\d+(?::\d+)?$/, "")
      : stripped;
    const extPattern =
      allowLineSuffix && withoutLine !== stripped
        ? /\.[A-Za-z][A-Za-z0-9]*$/
        : /\.[A-Za-z0-9]+$/;
    if (extPattern.test(withoutLine)) {
      return safeDecodeUriComponent(withoutLine);
    }
  }
  return null;
}

function PathButton({
  path,
  children,
  className,
  onOpen,
  onOpenExternal,
}: {
  path: string;
  children: ReactNode;
  className?: string;
  onOpen: (path: string) => void;
  onOpenExternal?: (path: string) => void;
}) {
  const tr = useT();
  return (
    <button
      type="button"
      className={className}
      title={tr("md.ctrlClickEditor", { path })}
      onClick={(event) => {
        if ((event.ctrlKey || event.metaKey) && onOpenExternal)
          onOpenExternal(path);
        else onOpen(path);
      }}
    >
      {children}
    </button>
  );
}

function MarkdownImage({
  src,
  alt,
  title,
  imageContext,
  onOpenFile,
  onImageLoad,
}: {
  src?: string;
  alt?: string;
  title?: string;
  imageContext?: MarkdownImageContext;
  onOpenFile?: (path: string) => void;
  onImageLoad?: () => void;
}) {
  const tr = useT();
  const target = useMemo(
    () => resolveMarkdownImageTarget(src, imageContext),
    [src, imageContext],
  );
  const taskId = imageContext?.taskId;
  const localPath = target.kind === "local" ? target.path : null;

  const [reloadTick, setReloadTick] = useState(0);
  const [failedDirectSrc, setFailedDirectSrc] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [localState, setLocalState] = useState<LoadedMarkdownImage | null>(
    () =>
      taskId && localPath ? getCachedMarkdownImage(taskId, localPath) : null,
  );
  const directFailed =
    target.kind === "direct" && failedDirectSrc === target.url;

  useEffect(() => {
    if (!taskId || !localPath || !imageContext) {
      setLocalState(null);
      return;
    }
    const force = reloadTick > 0;
    if (!force) {
      const cached = getCachedMarkdownImage(taskId, localPath);
      if (cached) {
        setLocalState(cached);
        return;
      }
    }
    let cancelled = false;
    setLocalState(null);
    void loadMarkdownImage(localPath, imageContext, force).then((loaded) => {
      if (!cancelled) setLocalState(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [imageContext, localPath, reloadTick, taskId]);

  const displayName =
    alt?.trim() ||
    (localPath ? basenameFromPath(localPath) : "") ||
    tr("md.imageFallbackAlt");

  const renderLightboxImage = (
    imgSrc: string,
    openPath: string | null,
    handleError?: () => void,
  ) => (
    <span className="md-image-wrap">
      <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
        <Dialog.Trigger asChild>
          <button
            type="button"
            className="md-image-trigger"
            aria-label={tr("md.imagePreviewAria", { name: displayName })}
            title={title || alt || openPath || undefined}
          >
            <img
              className="md-image"
              src={imgSrc}
              alt={alt ?? displayName}
              loading="lazy"
              onLoad={onImageLoad}
              onError={handleError}
            />
          </button>
        </Dialog.Trigger>
        <Dialog.Content
          className="md-image-lightbox"
          aria-describedby={undefined}
        >
          <Dialog.Title className="md-image-lightbox-title">
            {displayName}
          </Dialog.Title>
          <img
            className="md-image-lightbox-img"
            src={imgSrc}
            alt={alt ?? displayName}
          />
          {openPath && onOpenFile && (
            <div className="md-image-lightbox-actions">
              <Button
                variant="ghost"
                onClick={() => {
                  setLightboxOpen(false);
                  onOpenFile(openPath);
                }}
              >
                <ExternalLink size={13} aria-hidden="true" />
                {tr("md.imageOpenInPanel")}
              </Button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Root>
    </span>
  );

  if (target.kind === "direct" && !directFailed) {
    return renderLightboxImage(target.url, null, () =>
      setFailedDirectSrc(target.url),
    );
  }

  if (target.kind === "local" && taskId) {
    if (!localState) {
      return (
        <span className="md-image-status" role="status">
          <LoaderCircle
            size={13}
            className="md-image-spinner"
            aria-hidden="true"
          />
          <span className="md-image-status-label">
            {alt?.trim() || tr("md.imageLoading")}
          </span>
        </span>
      );
    }
    if (localState.status === "loaded") {
      return renderLightboxImage(localState.dataUrl, localState.resolvedPath);
    }

    const reason =
      localState.status === "oversized"
        ? tr("md.imageOversized", {
            size: formatMarkdownImageBytes(localState.size),
          })
        : tr("md.imageLoadFailed");

    return (
      <span className="md-image-fallback">
        <ImageOff size={14} aria-hidden="true" />
        {onOpenFile ? (
          <button
            type="button"
            className="md-image-fallback-link"
            onClick={() => onOpenFile(localState.resolvedPath)}
          >
            {displayName}
          </button>
        ) : (
          <span className="md-image-fallback-name">{displayName}</span>
        )}
        <span className="md-image-fallback-reason">{reason}</span>
        <button
          type="button"
          className="md-image-fallback-retry"
          aria-label={tr("md.imageRetry")}
          title={tr("md.imageRetry")}
          onClick={() => setReloadTick((value) => value + 1)}
        >
          <RefreshCw size={12} aria-hidden="true" />
        </button>
      </span>
    );
  }

  // Fallback when direct URL failed, src was sanitized/invalid, or no task imageContext is available.
  const openablePath = target.kind === "local" ? target.path : null;
  return (
    <span className="md-image-fallback">
      <ImageOff size={14} aria-hidden="true" />
      {openablePath && onOpenFile ? (
        <button
          type="button"
          className="md-image-fallback-link"
          onClick={() => onOpenFile(openablePath)}
        >
          {displayName}
        </button>
      ) : (
        <span className="md-image-fallback-name">{displayName}</span>
      )}
      <span className="md-image-fallback-reason">
        {tr("md.imageLoadFailed")}
      </span>
    </span>
  );
}

export interface MarkdownProps {
  children: string;
  className?: string;
  onOpenFile?: (path: string) => void;
  onOpenExternal?: (path: string) => void;
  /** Task context enabling controlled local/SSH workspace & artifact image rendering in `<img>`. */
  imageContext?: MarkdownImageContext;
  /** Invoked when an inline image finishes loading so virtualized containers can re-measure height. */
  onImageLoad?: () => void;
  /** Compact mode is used by reasoning and tool output previews. */
  compact?: boolean;
}

/** GFM Markdown renderer with lazy Shiki and Mermaid support. */
export function Markdown({
  children,
  className,
  onOpenFile,
  onOpenExternal,
  imageContext,
  onImageLoad,
  compact = false,
}: MarkdownProps) {
  const processedChildren = useMemo(
    () => preprocessMarkdownDirectives(children),
    [children],
  );
  const imgTaskId = imageContext?.taskId;
  const imgCwd = imageContext?.cwd;
  const imgWorkspaceId = imageContext?.workspaceId;
  const imgBasePath = imageContext?.basePath;
  const stableImageContext = useMemo<MarkdownImageContext | undefined>(
    () =>
      imgTaskId
        ? {
            taskId: imgTaskId,
            cwd: imgCwd,
            workspaceId: imgWorkspaceId,
            basePath: imgBasePath,
          }
        : undefined,
    [imgBasePath, imgCwd, imgTaskId, imgWorkspaceId],
  );
  const onImageLoadRef = useRef(onImageLoad);
  onImageLoadRef.current = onImageLoad;

  const components = useMemo<Components>(() => {
    const open = (path: string) => onOpenFile?.(path);
    const notifyImageLoad = () => onImageLoadRef.current?.();
    return {
      pre({ children: preChildren }) {
        const fence = extractFence(preChildren);
        return <CodeBlock code={fence.code} language={fence.language} />;
      },
      img({ src, alt, title }) {
        return (
          <MarkdownImage
            src={src}
            alt={alt}
            title={title}
            imageContext={stableImageContext}
            onOpenFile={onOpenFile}
            onImageLoad={notifyImageLoad}
          />
        );
      },
      code({ className: codeClassName, children: codeChildren, ...props }) {
        const text = nodeText(codeChildren);
        const path = onOpenFile ? pathFromHref(text) : null;
        if (path && onOpenFile) {
          return (
            <PathButton
              path={path}
              className="md-inline-code md-path"
              onOpen={open}
              onOpenExternal={onOpenExternal}
            >
              {text}
            </PathButton>
          );
        }
        return (
          <code className={`md-inline-code ${codeClassName ?? ""}`} {...props}>
            {codeChildren}
          </code>
        );
      },
      a({ href, children: linkChildren, node: _node, ...props }) {
        if (href && /^braid-file:/i.test(href)) {
          const citedPath = safeDecodeUriComponent(
            href.slice(BRAID_FILE_SCHEME.length),
          );
          if (citedPath && onOpenFile) {
            return (
              <PathButton
                path={citedPath}
                className="md-file-citation md-path"
                onOpen={open}
                onOpenExternal={onOpenExternal}
              >
                <FileText size={13} aria-hidden="true" />
                <span>{linkChildren}</span>
              </PathButton>
            );
          }
          return (
            <span className="md-file-citation" title={citedPath || undefined}>
              <FileText size={13} aria-hidden="true" />
              <span>{linkChildren}</span>
            </span>
          );
        }
        const path = pathFromHref(href, true);
        if (path && onOpenFile) {
          return (
            <PathButton
              path={path}
              className="md-link md-path"
              onOpen={open}
              onOpenExternal={onOpenExternal}
            >
              {linkChildren}
            </PathButton>
          );
        }
        if (!href || /^file:/i.test(href) || /^[A-Za-z]:[\\/]/.test(href)) {
          return <span>{linkChildren}</span>;
        }
        if (href && /^https?:\/\//i.test(href)) {
          return (
            <a
              {...props}
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => {
                props.onClick?.(event);
                if (event.defaultPrevented) return;
                event.preventDefault();
                const openInPreview = useUiStore.getState().selectedTaskId
                  ? (url: string) =>
                      useUiStore.getState().openRightPanel("preview", { url })
                  : undefined;
                void openWebLink(href, { openInPreview });
              }}
            >
              {linkChildren}
            </a>
          );
        }
        return (
          <a {...props} href={href} target="_blank" rel="noreferrer noopener">
            {linkChildren}
          </a>
        );
      },
    };
  }, [onOpenExternal, onOpenFile, stableImageContext]);

  return (
    <div
      className={`markdown ${compact ? "markdown--compact" : ""} ${className ?? ""}`}
    >
      <ReactMarkdown
        remarkPlugins={plugins}
        components={components}
        urlTransform={transformMarkdownUrl}
      >
        {processedChildren}
      </ReactMarkdown>
    </div>
  );
}

export { CodeBlock };
