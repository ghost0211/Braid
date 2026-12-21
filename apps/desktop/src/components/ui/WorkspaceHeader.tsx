import clsx from "clsx";
import type { ReactNode } from "react";
import "./WorkspaceHeader.css";

export interface WorkspaceHeaderProps {
  /** Semantic 16px workspace icon rendered before the heading. */
  icon?: ReactNode;
  /** Optional leading control rendered before the icon/title (e.g. a back button). */
  leading?: ReactNode;
  /** Primary workspace or item title rendered inside an <h1>. */
  title: ReactNode;
  /** Optional HTML id applied to the <h1> (for parent aria-labelledby links). */
  titleId?: string;
  /** Optional tooltip shown when hovering a truncated title. */
  titleTooltip?: string;
  /** Optional inline status badges, chips, or toggles displayed alongside the title. */
  meta?: ReactNode;
  /** Optional compact right-side action cluster. */
  actions?: ReactNode;
  /** Optional secondary bar attached below the primary 44px row (e.g. prompt preview or banner). */
  subbar?: ReactNode;
  className?: string;
}

/**
 * Shared 44px non-scrolling workspace top bar aligned with ConversationHeader.
 * Keeps icon, heading hierarchy, inline metadata, and compact right actions uniform across views.
 */
export function WorkspaceHeader({
  icon,
  leading,
  title,
  titleId,
  titleTooltip,
  meta,
  actions,
  subbar,
  className,
}: WorkspaceHeaderProps) {
  const resolvedTooltip =
    titleTooltip ?? (typeof title === "string" ? title : undefined);

  return (
    <header className={clsx("ui-workspace-header", className)}>
      <div className="ui-workspace-header-bar">
        <div className="ui-workspace-header-left">
          {leading && (
            <div className="ui-workspace-header-leading">{leading}</div>
          )}
          {icon && (
            <span className="ui-workspace-header-icon" aria-hidden="true">
              {icon}
            </span>
          )}
          <h1
            id={titleId}
            className="ui-workspace-header-title"
            title={resolvedTooltip}
          >
            {title}
          </h1>
          {meta && <div className="ui-workspace-header-meta">{meta}</div>}
        </div>
        {actions && (
          <div className="ui-workspace-header-actions">{actions}</div>
        )}
      </div>
      {subbar && <div className="ui-workspace-header-subbar">{subbar}</div>}
    </header>
  );
}
