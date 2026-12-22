import type { FileReadResult } from "@braid/protocol-ts";
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  FileWarning,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CodeViewer } from "../../components/code";
import { Markdown } from "../../components/markdown";
import { Button, Input, ScrollArea } from "../../components/ui";
import { useT } from "../../i18n";
import { formatArtifactBytes } from "./artifacts";

export const XLSX_PREVIEW_MIME = "application/vnd.braid.xlsx-preview+json";
export const DOCX_PREVIEW_MIME = "application/vnd.braid.docx-preview+markdown";
export const MAX_DOCUMENT_PREVIEW_BYTES = 15 * 1024 * 1024;
const MAX_DISPLAY_TABLE_ROWS = 500;

export interface ParsedSheetTable {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncated: boolean;
}

export interface ParsedWorkbookPreview {
  sheets: ParsedSheetTable[];
  truncatedSheets: boolean;
}

/**
 * Pure RFC-4180-compatible delimited text parser for `.csv` and `.tsv` files.
 * Preserves quoted separators/newlines, strips leading UTF-8 BOM, and bounds display rows.
 */
export function parseDelimitedTable(
  rawText: string,
  delimiter: "," | "\t",
  maxRows = MAX_DISPLAY_TABLE_ROWS,
): ParsedSheetTable {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalRows = 0;
  let totalCols = 0;
  let truncated = false;

  const commitRow = () => {
    row.push(field);
    field = "";
    const hasContent = row.some((cell) => cell.length > 0);
    if (hasContent || row.length > 1) {
      totalRows += 1;
      totalCols = Math.max(totalCols, row.length);
      if (rows.length < maxRows) {
        rows.push(row);
      } else {
        truncated = true;
      }
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      commitRow();
    } else if (ch === "\n") {
      commitRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    commitRow();
  }

  for (const entry of rows) {
    while (entry.length < totalCols) {
      entry.push("");
    }
  }

  return {
    name: delimiter === "\t" ? "TSV" : "CSV",
    rows,
    totalRows,
    totalCols,
    truncated,
  };
}

/** Parses structured workbook JSON produced by `braid-core::office_preview`. */
export function parseXlsxPreviewPayload(
  rawText: string,
): ParsedWorkbookPreview | null {
  try {
    const parsed = JSON.parse(rawText) as {
      sheets?: Array<{
        name?: unknown;
        rows?: unknown;
        totalRows?: unknown;
        totalCols?: unknown;
        truncated?: unknown;
      }>;
      truncatedSheets?: unknown;
    };
    if (!parsed || !Array.isArray(parsed.sheets)) return null;
    const sheets: ParsedSheetTable[] = [];
    for (const entry of parsed.sheets) {
      if (!entry || !Array.isArray(entry.rows)) continue;
      const rows = entry.rows
        .filter((r): r is unknown[] => Array.isArray(r))
        .map((r) => r.map((cell) => (cell == null ? "" : String(cell))));
      const totalCols =
        typeof entry.totalCols === "number"
          ? entry.totalCols
          : rows.reduce((max, r) => Math.max(max, r.length), 0);
      const totalRows =
        typeof entry.totalRows === "number" ? entry.totalRows : rows.length;
      sheets.push({
        name:
          typeof entry.name === "string"
            ? entry.name
            : `Sheet${sheets.length + 1}`,
        rows,
        totalRows,
        totalCols,
        truncated: Boolean(entry.truncated),
      });
    }
    return {
      sheets,
      truncatedSheets: Boolean(parsed.truncatedSheets),
    };
  } catch {
    return null;
  }
}

/** Formats JSON text with 2-space indentation when valid, falling back to raw text. */
export function formatJsonPreview(rawText: string): {
  text: string;
  valid: boolean;
} {
  try {
    return {
      text: JSON.stringify(JSON.parse(rawText), null, 2),
      valid: true,
    };
  } catch {
    return { text: rawText, valid: false };
  }
}

function compareCellValues(a: string, b: string): number {
  const numA = Number(a.replaceAll(",", ""));
  const numB = Number(b.replaceAll(",", ""));
  if (
    a.trim() !== "" &&
    b.trim() !== "" &&
    Number.isFinite(numA) &&
    Number.isFinite(numB)
  ) {
    return numA - numB;
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

interface TableArtifactViewerProps {
  path: string;
  result: FileReadResult;
  mode: "rendered" | "source";
  onOpenExternal?: () => void;
}

/** Interactive table viewer for `.csv`, `.tsv`, and `.xlsx` artifacts. */
export function TableArtifactViewer({
  path,
  result,
  mode,
  onOpenExternal,
}: TableArtifactViewerProps) {
  const tr = useT();
  const lower = path.toLowerCase();
  const isXlsx = lower.endsWith(".xlsx");
  const isTsv = lower.endsWith(".tsv");

  const workbook = useMemo<ParsedWorkbookPreview | null>(() => {
    if (result.text == null) return null;
    if (isXlsx) {
      if (result.mimeType !== XLSX_PREVIEW_MIME) return null;
      return parseXlsxPreviewPayload(result.text);
    }
    return {
      sheets: [parseDelimitedTable(result.text, isTsv ? "\t" : ",")],
      truncatedSheets: false,
    };
  }, [isTsv, isXlsx, result.mimeType, result.text]);

  const [sheetIdx, setSheetIdx] = useState(0);
  const [query, setQuery] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const sheetsWithKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return (workbook?.sheets ?? []).map((sheet) => {
      const count = (seen.get(sheet.name) ?? 0) + 1;
      seen.set(sheet.name, count);
      return {
        key: count === 1 ? sheet.name : `${sheet.name}#${count}`,
        sheet,
      };
    });
  }, [workbook]);

  const activeSheet =
    sheetsWithKeys[Math.min(sheetIdx, Math.max(0, sheetsWithKeys.length - 1))]
      ?.sheet ?? null;

  const columns = useMemo(() => {
    const rawHeader = activeSheet?.rows[0] ?? [];
    return rawHeader.map((label, colIdx) => ({
      colIdx,
      key: `col-${colIdx + 1}-${label}`,
      label,
    }));
  }, [activeSheet]);

  const filteredRows = useMemo(() => {
    const bodyRows = (activeSheet?.rows.slice(1) ?? []).map((cells, idx) => ({
      id: `row-${idx + 1}`,
      cells,
    }));
    const q = query.trim().toLowerCase();
    const matched = q
      ? bodyRows.filter((row) =>
          row.cells.some((cell) => cell.toLowerCase().includes(q)),
        )
      : bodyRows;
    if (sortCol === null) return matched;
    return [...matched].sort((left, right) => {
      const cmp = compareCellValues(
        left.cells[sortCol] ?? "",
        right.cells[sortCol] ?? "",
      );
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [activeSheet, query, sortCol, sortDir]);

  if (!isXlsx && mode === "source" && result.text != null) {
    return (
      <CodeViewer
        text={result.text}
        path={path}
        className="artifacts-code-viewer"
      />
    );
  }

  if (!workbook || !activeSheet || sheetsWithKeys.length === 0) {
    return (
      <div className="artifacts-degraded">
        <FileWarning size={20} aria-hidden="true" />
        <span>
          {result.size > MAX_DOCUMENT_PREVIEW_BYTES
            ? tr("artifacts.oversizedDoc", {
                size: formatArtifactBytes(result.size),
              })
            : tr("artifacts.tableParseFailed")}
        </span>
        <code>{path}</code>
        {onOpenExternal && (
          <Button onClick={onOpenExternal}>
            <ExternalLink size={12} aria-hidden="true" />
            {tr("artifacts.openExternal")}
          </Button>
        )}
      </div>
    );
  }

  const toggleSort = (colIdx: number) => {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
      setSortDir("asc");
    }
  };

  return (
    <div className="artifacts-table-wrap" data-testid="artifact-table-viewer">
      {sheetsWithKeys.length > 1 && (
        <div
          className="artifacts-sheet-tabs"
          role="tablist"
          aria-label={tr("artifacts.table.sheetsAria")}
        >
          {sheetsWithKeys.map(({ key, sheet }, idx) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="artifacts-sheet-tab"
              aria-selected={idx === sheetIdx}
              data-active={idx === sheetIdx || undefined}
              onClick={() => {
                setSheetIdx(idx);
                setSortCol(null);
              }}
            >
              {sheet.name}
            </button>
          ))}
        </div>
      )}

      <div className="artifacts-table-toolbar">
        <div className="artifacts-table-search">
          <Search size={13} aria-hidden="true" />
          <Input
            aria-label={tr("artifacts.table.searchAria")}
            placeholder={tr("artifacts.table.searchPlaceholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <span className="artifacts-table-stats">
          {tr("artifacts.table.stats", {
            rows: filteredRows.length,
            totalRows: Math.max(0, activeSheet.totalRows - 1),
            cols: activeSheet.totalCols,
          })}
        </span>
      </div>

      {(activeSheet.truncated || workbook.truncatedSheets) && (
        <div className="artifacts-table-notice" role="status">
          {tr("artifacts.table.truncatedNotice", {
            maxRows: MAX_DISPLAY_TABLE_ROWS,
          })}
        </div>
      )}

      <div className="artifacts-table-scroll">
        {columns.length === 0 ? (
          <div className="artifacts-table-empty">
            {tr("artifacts.table.empty")}
          </div>
        ) : (
          <table className="artifacts-data-table">
            <thead>
              <tr>
                <th scope="col" className="artifacts-data-table-idx">
                  #
                </th>
                {columns.map((col) => {
                  const sorted = sortCol === col.colIdx;
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={
                        sorted
                          ? sortDir === "asc"
                            ? "ascending"
                            : "descending"
                          : "none"
                      }
                    >
                      <button
                        type="button"
                        className="artifacts-table-sort-btn"
                        onClick={() => toggleSort(col.colIdx)}
                      >
                        <span>
                          {col.label ||
                            tr("artifacts.table.unnamedCol", {
                              index: col.colIdx + 1,
                            })}
                        </span>
                        {sorted &&
                          (sortDir === "asc" ? (
                            <ArrowUp size={11} aria-hidden="true" />
                          ) : (
                            <ArrowDown size={11} aria-hidden="true" />
                          ))}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={columns.length + 1}
                    className="artifacts-table-empty"
                  >
                    {tr("artifacts.table.noMatch")}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row, rowIdx) => (
                  <tr key={row.id}>
                    <td className="artifacts-data-table-idx">{rowIdx + 1}</td>
                    {columns.map((col) => (
                      <td key={`${row.id}-${col.key}`}>
                        {row.cells[col.colIdx] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

interface HtmlArtifactViewerProps {
  name: string;
  path: string;
  result: FileReadResult;
  mode: "rendered" | "source";
}

/** Sandboxed HTML report/chart preview (`allow-scripts` only, strictly opaque origin). */
export function HtmlArtifactViewer({
  name,
  path,
  result,
  mode,
}: HtmlArtifactViewerProps) {
  const tr = useT();
  if (result.binary || result.text == null) {
    return (
      <div className="artifacts-degraded">
        <FileWarning size={20} aria-hidden="true" />
        <span>
          {tr("artifacts.nonTextDoc", {
            size: formatArtifactBytes(result.size),
          })}
        </span>
        <code>{path}</code>
      </div>
    );
  }
  if (mode === "source") {
    return (
      <CodeViewer
        text={result.text}
        path={path}
        className="artifacts-code-viewer"
      />
    );
  }
  return (
    <div className="artifacts-html-wrap" data-testid="artifact-html-viewer">
      <div className="artifacts-html-banner" role="note">
        {tr("artifacts.html.sandboxNote")}
      </div>
      <iframe
        title={name}
        className="artifacts-html-frame"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={result.text}
      />
    </div>
  );
}

interface PdfArtifactViewerProps {
  name: string;
  path: string;
  result: FileReadResult;
  onOpenExternal?: () => void;
}

function base64ToBlobUrl(dataBase64: string, mimeType: string): string | null {
  try {
    const binary = atob(dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/** Embedded native PDF preview backed by a scoped Blob URL (auto-revoked on unmount). */
export function PdfArtifactViewer({
  name,
  path,
  result,
  onOpenExternal,
}: PdfArtifactViewerProps) {
  const tr = useT();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!result.dataBase64) {
      setBlobUrl(null);
      return;
    }
    const url = base64ToBlobUrl(
      result.dataBase64,
      result.mimeType ?? "application/pdf",
    );
    setBlobUrl(url);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [result.dataBase64, result.mimeType]);

  if (!blobUrl) {
    return (
      <div className="artifacts-degraded">
        <FileWarning size={20} aria-hidden="true" />
        <span>
          {result.size > MAX_DOCUMENT_PREVIEW_BYTES
            ? tr("artifacts.oversizedDoc", {
                size: formatArtifactBytes(result.size),
              })
            : tr("artifacts.pdfUnavailable")}
        </span>
        <code>{path}</code>
        {onOpenExternal && (
          <Button onClick={onOpenExternal}>
            <ExternalLink size={12} aria-hidden="true" />
            {tr("artifacts.openExternal")}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="artifacts-pdf-wrap" data-testid="artifact-pdf-viewer">
      <iframe title={name} src={blobUrl} className="artifacts-pdf-frame" />
    </div>
  );
}

interface DocxArtifactViewerProps {
  path: string;
  result: FileReadResult;
  mode: "rendered" | "source";
  onOpenExternal?: () => void;
}

/** Read-only Word (`.docx`) preview rendered from extracted structured Markdown. */
export function DocxArtifactViewer({
  path,
  result,
  mode,
  onOpenExternal,
}: DocxArtifactViewerProps) {
  const tr = useT();
  if (
    result.binary ||
    result.text == null ||
    (result.mimeType && result.mimeType !== DOCX_PREVIEW_MIME)
  ) {
    return (
      <div className="artifacts-degraded">
        <FileWarning size={20} aria-hidden="true" />
        <span>
          {result.size > MAX_DOCUMENT_PREVIEW_BYTES
            ? tr("artifacts.oversizedDoc", {
                size: formatArtifactBytes(result.size),
              })
            : tr("artifacts.docxUnavailable")}
        </span>
        <code>{path}</code>
        {onOpenExternal && (
          <Button onClick={onOpenExternal}>
            <ExternalLink size={12} aria-hidden="true" />
            {tr("artifacts.openExternal")}
          </Button>
        )}
      </div>
    );
  }

  if (mode === "source") {
    return (
      <pre className="artifacts-source" data-testid="artifact-docx-source">
        <code>{result.text}</code>
      </pre>
    );
  }

  return (
    <ScrollArea className="artifacts-md-scroll">
      <div className="artifacts-md-content" data-testid="artifact-docx-viewer">
        {result.text.trim() ? (
          <Markdown>{result.text}</Markdown>
        ) : (
          <p className="artifacts-table-empty">{tr("artifacts.docxEmpty")}</p>
        )}
      </div>
    </ScrollArea>
  );
}

interface DataArtifactViewerProps {
  path: string;
  result: FileReadResult;
  mode: "rendered" | "source";
}

/** Formatted / syntax-highlighted viewer for `.json`, `.sql`, `.yaml`, `.toml`, `.xml`, and `.txt` artifacts. */
export function DataArtifactViewer({
  path,
  result,
  mode,
}: DataArtifactViewerProps) {
  const tr = useT();
  const isJson = path.toLowerCase().endsWith(".json");
  const formatted = useMemo(() => {
    if (!isJson || result.text == null) return null;
    return formatJsonPreview(result.text);
  }, [isJson, result.text]);

  if (result.binary || result.text == null) {
    return (
      <div className="artifacts-degraded">
        <FileWarning size={20} aria-hidden="true" />
        <span>
          {tr("artifacts.nonTextDoc", {
            size: formatArtifactBytes(result.size),
          })}
        </span>
        <code>{path}</code>
      </div>
    );
  }

  const displayText =
    isJson && mode === "rendered" && formatted ? formatted.text : result.text;

  return (
    <div className="artifacts-data-wrap" data-testid="artifact-data-viewer">
      {isJson && mode === "rendered" && formatted && !formatted.valid && (
        <div className="artifacts-table-notice" role="status">
          {tr("artifacts.jsonInvalidNotice")}
        </div>
      )}
      <CodeViewer
        text={displayText}
        path={path}
        className="artifacts-code-viewer"
      />
    </div>
  );
}
