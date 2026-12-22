import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from "lucide-react";
import { IconButton } from "../../components/ui";
import { useT } from "../../i18n";

/** Default grid page size (3x3 full rows on desktop). */
export const SKIN_PAGE_SIZE = 9;

export interface SkinPaginationSlice<T> {
  page: number;
  pages: number;
  total: number;
  from: number;
  to: number;
  items: T[];
}

/** Pure helper returning one clamped 1-based page slice plus range metadata. */
export function paginateSkins<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize = SKIN_PAGE_SIZE,
): SkinPaginationSlice<T> {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / safeSize));
  const page = Math.min(Math.max(1, Math.floor(requestedPage)), pages);
  if (total === 0) {
    return { page: 1, pages: 1, total: 0, from: 0, to: 0, items: [] };
  }
  const start = (page - 1) * safeSize;
  const end = Math.min(start + safeSize, total);
  return {
    page,
    pages,
    total,
    from: start + 1,
    to: end,
    items: items.slice(start, end),
  };
}

export interface SkinPaginationProps {
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
  ariaLabel: string;
  testId?: string;
  onPageChange: (nextPage: number) => void;
}

function visiblePageNumbers(page: number, pages: number): number[] {
  if (pages <= 5) {
    return Array.from({ length: pages }, (_, idx) => idx + 1);
  }
  const start = Math.max(1, Math.min(page - 2, pages - 4));
  return Array.from({ length: 5 }, (_, idx) => start + idx);
}

/** Compact accessible pagination footer shared by Installed and Discover skin grids. */
export function SkinPagination({
  page,
  pages,
  from,
  to,
  total,
  ariaLabel,
  testId,
  onPageChange,
}: SkinPaginationProps) {
  const t = useT();
  if (pages <= 1 || total <= 0) {
    return null;
  }

  const pageNumbers = visiblePageNumbers(page, pages);

  return (
    <nav
      className="skins-pagination"
      aria-label={ariaLabel}
      data-testid={testId}
    >
      <span className="skins-pagination-summary">
        {t("skins.pagination.summary", {
          page,
          pages,
          from,
          to,
          total,
        })}
      </span>
      <div className="skins-pagination-controls">
        <IconButton
          label={t("skins.pagination.first")}
          disabled={page <= 1}
          onClick={() => onPageChange(1)}
        >
          <ChevronsLeft size={14} aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t("skins.pagination.prev")}
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </IconButton>
        <div className="skins-pagination-pages">
          {pageNumbers.map((num) => (
            <button
              key={num}
              type="button"
              className="skins-pagination-page"
              aria-label={t("skins.pagination.pageAria", { page: num })}
              aria-current={num === page ? "page" : undefined}
              data-active={num === page || undefined}
              onClick={() => onPageChange(num)}
            >
              {num}
            </button>
          ))}
        </div>
        <IconButton
          label={t("skins.pagination.next")}
          disabled={page >= pages}
          onClick={() => onPageChange(page + 1)}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t("skins.pagination.last")}
          disabled={page >= pages}
          onClick={() => onPageChange(pages)}
        >
          <ChevronsRight size={14} aria-hidden="true" />
        </IconButton>
      </div>
    </nav>
  );
}
