import { Check, ChevronDown, Copy, LoaderCircle } from "lucide-react";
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
import { IconButton, Skeleton, toast } from "../ui";
import { highlightCode, type MarkdownTheme } from "./highlight";
import "./markdown.css";

const plugins = [remarkGfm];
const COLLAPSE_AFTER_LINES = 25;

function readDocumentTheme(): MarkdownTheme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function useDocumentTheme(): MarkdownTheme {
  const [theme, setTheme] = useState(readDocumentTheme);

  useEffect(() => {
    const update = () => setTheme(readDocumentTheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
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
  const theme = useDocumentTheme();
  const [expanded, setExpanded] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const highlightedRef = useRef<HTMLDivElement>(null);
  const lineCount = code.split("\n").length;
  const collapsible = lineCount > COLLAPSE_AFTER_LINES;

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    void highlightCode(code, language, theme)
      .then((result) => {
        if (!cancelled) setHtml(result);
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [code, language, theme]);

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

function transformMarkdownUrl(url: string, key: string): string {
  if (key === "href" && (/^file:/i.test(url) || /^[A-Za-z]:[\\/]/.test(url))) {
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

export interface MarkdownProps {
  children: string;
  className?: string;
  onOpenFile?: (path: string) => void;
  onOpenExternal?: (path: string) => void;
  /** Compact mode is used by reasoning and tool output previews. */
  compact?: boolean;
}

/** GFM Markdown renderer with lazy Shiki and Mermaid support. */
export function Markdown({
  children,
  className,
  onOpenFile,
  onOpenExternal,
  compact = false,
}: MarkdownProps) {
  const components = useMemo<Components>(() => {
    const open = (path: string) => onOpenFile?.(path);
    return {
      pre({ children: preChildren }) {
        const fence = extractFence(preChildren);
        return <CodeBlock code={fence.code} language={fence.language} />;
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
  }, [onOpenExternal, onOpenFile]);

  return (
    <div
      className={`markdown ${compact ? "markdown--compact" : ""} ${className ?? ""}`}
    >
      <ReactMarkdown
        remarkPlugins={plugins}
        components={components}
        urlTransform={transformMarkdownUrl}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

export { CodeBlock };
