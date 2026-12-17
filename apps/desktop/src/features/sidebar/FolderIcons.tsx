import { Folder, FolderClock, FolderOpen } from "lucide-react";
import type { SVGProps } from "react";

interface FolderOpenClockProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

/**
 * Open-folder counterpart to Lucide's `FolderClock`.
 * Shares the 24x24 grid, 2px stroke, and clock badge coordinates `(17, 17, r=5)`
 * so toggling a scheduled project open/closed keeps the clock visually anchored.
 */
export function FolderOpenClock({
  size = 14,
  className,
  ...props
}: FolderOpenClockProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={
        className
          ? `lucide lucide-folder-open-clock ${className}`
          : "lucide lucide-folder-open-clock"
      }
      aria-hidden="true"
      {...props}
    >
      <path d="M8.512 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v1" />
      <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H12" />
      <path d="M17 15.5v1.7l1 .625" />
      <circle cx="17" cy="17" r="5" />
    </svg>
  );
}

interface ProjectFolderIconProps {
  expanded: boolean;
  scheduled?: boolean;
  size?: number;
  className?: string;
}

/** Renders the sidebar folder icon, switching to clock variants when active schedules exist. */
export function ProjectFolderIcon({
  expanded,
  scheduled = false,
  size = 14,
  className,
}: ProjectFolderIconProps) {
  if (scheduled) {
    return expanded ? (
      <FolderOpenClock
        size={size}
        className={className}
        aria-hidden="true"
        data-folder-icon="open-clock"
      />
    ) : (
      <FolderClock
        size={size}
        className={className}
        aria-hidden="true"
        data-folder-icon="clock"
      />
    );
  }
  const Icon = expanded ? FolderOpen : Folder;
  return (
    <Icon
      size={size}
      className={className}
      aria-hidden="true"
      data-folder-icon={expanded ? "open" : "closed"}
    />
  );
}
