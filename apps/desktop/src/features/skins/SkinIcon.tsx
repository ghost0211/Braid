import type { ProviderId, SkinIconSlot } from "@braid/protocol-ts";
import type { LucideIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { useSkinsStore } from "../../stores/skins";
import { parseSafeSvgElement } from "./contrast";

export interface SkinIconProps {
  /** Declarative skin icon slot to resolve against the currently active skin. */
  slot: SkinIconSlot;
  /** Default Lucide icon component rendered when the active skin does not override this slot. */
  fallbackIcon?: LucideIcon;
  /** Optional custom fallback element when `fallbackIcon` is not used. */
  fallback?: ReactNode;
  /** Icon bounding size in pixels. */
  size?: number;
  /** Explicit Lucide strokeWidth override (defaults to skin `iconStrokeWidth` or `1.75`). */
  strokeWidth?: number;
  className?: string;
}

/** Maps a Braid provider ID (including `ssh:<host>:<kind>` and `acp:*`) to its [`SkinIconSlot`]. */
export function providerToSkinIconSlot(provider: ProviderId): SkinIconSlot {
  const normalized = provider.trim().toLowerCase();
  const tail = normalized.startsWith("ssh:")
    ? normalized.split(":").slice(2).join(":") || normalized
    : normalized;
  if (tail === "agy") return "providerAgy";
  if (tail === "codex") return "providerCodex";
  if (tail === "claude") return "providerClaude";
  if (tail === "opencode") return "providerOpencode";
  if (tail === "pi") return "providerPi";
  if (tail === "kimi" || tail === "acp:kimi") return "providerKimi";
  if (tail === "minimax" || tail === "acp:minimax") return "providerMinimax";
  return "providerAcp";
}

let nextSvgScopeCounter = 0;

function SanitizedSvgIcon({
  markup,
  size,
  className,
}: {
  markup: string;
  size: number;
  className?: string;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const scopeIdRef = useRef<string | null>(null);
  if (!scopeIdRef.current) {
    nextSvgScopeCounter += 1;
    scopeIdRef.current = `braid-svg-${nextSvgScopeCounter}`;
  }

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const svg = parseSafeSvgElement(markup, scopeIdRef.current ?? undefined);
    if (!svg) {
      host.replaceChildren();
      return;
    }
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.classList.add("skin-icon-svg");
    host.replaceChildren(document.importNode(svg, true));
  }, [markup, size]);

  return (
    <span
      ref={hostRef}
      className={`skin-icon skin-icon--svg ${className ?? ""}`}
      data-skin-icon="svg"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}

/**
 * Renders a skin-overridable icon slot: sanitized inline SVG (supporting `currentColor`),
 * PNG/WebP/GIF bitmap asset via Blob URL, or the default fallback icon respecting `--icon-stroke-width`.
 */
export function SkinIcon({
  slot,
  fallbackIcon: FallbackIcon,
  fallback,
  size = 17,
  strokeWidth,
  className,
}: SkinIconProps) {
  const asset = useSkinsStore((state) => state.iconAssets[slot]);
  const skinStroke = useSkinsStore((state) => state.iconStrokeWidth);

  if (asset?.kind === "svg") {
    return (
      <SanitizedSvgIcon
        markup={asset.markup}
        size={size}
        className={className}
      />
    );
  }

  if (asset?.kind === "image") {
    return (
      <img
        src={asset.url}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        style={{ width: size, height: size }}
        data-skin-icon="image"
        className={`skin-icon skin-icon--img ${className ?? ""}`}
      />
    );
  }

  if (FallbackIcon) {
    const resolvedStroke = strokeWidth ?? skinStroke ?? 1.75;
    return (
      <FallbackIcon
        size={size}
        strokeWidth={resolvedStroke}
        className={className}
        aria-hidden="true"
      />
    );
  }

  return <>{fallback ?? null}</>;
}
