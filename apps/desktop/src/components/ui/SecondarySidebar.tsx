import clsx from "clsx";
import { Search, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { IconButton } from "./controls";
import { ScrollArea } from "./overlays";
import "./SecondarySidebar.css";

export interface SecondarySidebarSearchProps {
  query: string;
  onQueryChange: (query: string) => void;
  toggleLabel: string;
  inputLabel: string;
  placeholder: string;
  clearLabel: string;
}

export interface SecondarySidebarActionProps {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  variant?: "default" | "elevated";
  className?: string;
}

export interface SecondarySidebarProps {
  id: string;
  ariaLabel: string;
  title: string;
  onTitleClick?: () => void;
  headerActions?: ReactNode;
  search?: SecondarySidebarSearchProps;
  primaryAction?: SecondarySidebarActionProps;
  banner?: ReactNode;
  isEmpty?: boolean;
  emptyMessage?: ReactNode;
  footer?: ReactNode;
  className?: string;
  children?: ReactNode;
}

/**
 * Shared secondary sidebar frame used by feature views (Compare, Schedules, etc.):
 * header title + actions, collapsible search bar, primary action button,
 * scrollable list with empty state, and optional footer.
 */
export function SecondarySidebar({
  id,
  ariaLabel,
  title,
  onTitleClick,
  headerActions,
  search,
  primaryAction,
  banner,
  isEmpty = false,
  emptyMessage,
  footer,
  className,
  children,
}: SecondarySidebarProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  return (
    <aside
      id={id}
      className={clsx("sidebar ui-secondary-sidebar", className)}
      aria-label={ariaLabel}
    >
      <div className="ui-secondary-sidebar-head">
        {onTitleClick ? (
          <button
            type="button"
            className="ui-secondary-sidebar-title"
            onClick={onTitleClick}
          >
            {title}
          </button>
        ) : (
          <span className="ui-secondary-sidebar-title ui-secondary-sidebar-title--static">
            {title}
          </span>
        )}
        {(headerActions || search) && (
          <div className="ui-secondary-sidebar-head-actions">
            {headerActions}
            {search && (
              <IconButton
                label={search.toggleLabel}
                className="ui-secondary-sidebar-icon-btn"
                data-active={searchOpen || Boolean(search.query) || undefined}
                onClick={() => {
                  setSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      window.setTimeout(() => searchRef.current?.focus(), 0);
                    } else {
                      search.onQueryChange("");
                    }
                    return next;
                  });
                }}
              >
                <Search size={14} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        )}
      </div>

      {search && searchOpen && (
        <div className="ui-secondary-sidebar-search-wrap">
          <div className="ui-secondary-sidebar-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              className="ui-secondary-sidebar-search-input"
              aria-label={search.inputLabel}
              placeholder={search.placeholder}
              value={search.query}
              onChange={(event) => search.onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  if (search.query) search.onQueryChange("");
                  else setSearchOpen(false);
                }
              }}
            />
            {search.query && (
              <button
                type="button"
                className="ui-secondary-sidebar-search-clear"
                aria-label={search.clearLabel}
                title={search.clearLabel}
                onClick={() => {
                  search.onQueryChange("");
                  searchRef.current?.focus();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {primaryAction && (
        <button
          type="button"
          className={clsx(
            "ui-secondary-sidebar-create",
            primaryAction.variant === "elevated" &&
              "ui-secondary-sidebar-create--elevated",
            primaryAction.className,
          )}
          onClick={primaryAction.onClick}
        >
          {primaryAction.icon}
          <span>{primaryAction.label}</span>
        </button>
      )}

      {banner}

      <ScrollArea className="ui-secondary-sidebar-list">
        <div className="ui-secondary-sidebar-items">
          {isEmpty ? (
            <p className="ui-secondary-sidebar-empty">{emptyMessage}</p>
          ) : (
            children
          )}
        </div>
      </ScrollArea>

      {footer && <div className="ui-secondary-sidebar-footer">{footer}</div>}
    </aside>
  );
}
