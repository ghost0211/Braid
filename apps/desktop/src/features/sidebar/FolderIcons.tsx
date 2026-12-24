import type { SkinIconSlot } from "@braid/protocol-ts";
import { Folder, FolderClock, FolderOpen } from "lucide-react";
import { type SVGProps, useLayoutEffect, useRef, useState } from "react";
import { useSkinsStore } from "../../stores/skins";
import { useWorkspacesStore } from "../../stores/workspaces";
import { SkinIcon } from "../skins/SkinIcon";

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
  remote?: boolean;
  running?: boolean;
  size?: number;
  className?: string;
}

function folderSlot(
  expanded: boolean,
  scheduled: boolean,
  remote: boolean,
  running: boolean,
  hasRunningSlotAsset: boolean,
): SkinIconSlot {
  // Use the closed-folder `folderRunning` badge icon only when collapsed;
  // expanded running projects keep the open-folder shape while retaining
  // `data-folder-running="true"` styling and the row's running badge/effect.
  if (!expanded && running && hasRunningSlotAsset) return "folderRunning";
  if (scheduled) return "folderScheduled";
  if (remote) return "folderRemote";
  return expanded ? "folderOpen" : "folderClosed";
}

/** Renders the sidebar folder icon with skin slot overrides and Lucide/clock fallbacks. */
export function ProjectFolderIcon({
  expanded,
  scheduled = false,
  remote = false,
  running = false,
  size = 14,
  className,
}: ProjectFolderIconProps) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [detectedRemote, setDetectedRemote] = useState(false);
  const hasRunningSlotAsset = useSkinsStore((state) =>
    Boolean(state.iconAssets.folderRunning),
  );

  useLayoutEffect(() => {
    if (remote) {
      setDetectedRemote(false);
      return;
    }
    const host = hostRef.current?.closest<HTMLElement>("[data-workspace-id]");
    const workspaceId = host?.dataset.workspaceId;
    if (!workspaceId) {
      setDetectedRemote(false);
      return;
    }
    const workspace = useWorkspacesStore
      .getState()
      .workspaces.find((item) => item.id === workspaceId);
    setDetectedRemote(Boolean(workspace?.sshHostId));
  }, [remote]);

  const isRemote = remote || detectedRemote;
  const slot = folderSlot(
    expanded,
    scheduled,
    isRemote,
    running,
    hasRunningSlotAsset,
  );

  const fallback = scheduled ? (
    expanded ? (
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
    )
  ) : (
    (() => {
      const Icon = expanded ? FolderOpen : Folder;
      return (
        <Icon
          size={size}
          className={className}
          aria-hidden="true"
          data-folder-icon={expanded ? "open" : "closed"}
        />
      );
    })()
  );

  return (
    <span
      ref={hostRef}
      className={`project-folder-icon ${className ?? ""}`.trim()}
      data-folder-slot={slot}
      data-folder-remote={isRemote || undefined}
      data-folder-running={running || undefined}
    >
      <SkinIcon slot={slot} fallback={fallback} size={size} />
    </span>
  );
}
