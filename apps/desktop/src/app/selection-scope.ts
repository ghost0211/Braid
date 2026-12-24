/**
 * Desktop text-selection containment for Braid.
 *
 * Guarantees three native-app behaviors in WebView2 / WKWebView:
 * 1. Dragging text inside one selectable pane (`[data-selection-zone]`, such as the
 *    conversation transcript or right panel body) can never bleed across into another pane.
 * 2. Dragging starting on non-selectable app chrome (sidebar, titlebar, headers, tabs)
 *    can never accidentally sweep into adjacent content panes.
 * 3. `Ctrl+A` / `Cmd+A` (and Titlebar Edit -> Select All) selects only within the focused
 *    editable control / editor or the active `[data-selection-zone]`, never the whole shell.
 */

const NATIVE_EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], .cm-editor, .xterm';

const SELECTION_ZONE_SELECTOR = "[data-selection-zone]";
const PRESERVE_ZONE_CHROME_SELECTOR =
  '.titlebar, [role="menu"], [role="menuitem"]';

let activePointerZone: HTMLElement | null = null;
let lastInteractedZone: HTMLElement | null = null;
let hasPointerInteraction = false;

function isElement(
  node: EventTarget | Node | null | undefined,
): node is Element {
  return Boolean(
    node &&
      typeof node === "object" &&
      "nodeType" in node &&
      node.nodeType === 1,
  );
}

function closestElement(
  node: EventTarget | Node | null | undefined,
): Element | null {
  if (!node) return null;
  if (isElement(node)) return node;
  if (typeof node === "object" && "parentElement" in node) {
    return (node as Node).parentElement;
  }
  return null;
}

/** Returns `true` when `node` belongs to a native text input, textarea, contenteditable, CodeMirror, or xterm surface. */
export function isNativeEditableTarget(
  node: EventTarget | Node | null | undefined,
): boolean {
  const el = closestElement(node);
  if (!el) return false;
  if (el.closest(NATIVE_EDITABLE_SELECTOR)) return true;
  return el instanceof HTMLElement && el.isContentEditable;
}

function findSelectionZone(
  node: EventTarget | Node | null | undefined,
): HTMLElement | null {
  const el = closestElement(node);
  if (!el) return null;
  return el.closest<HTMLElement>(SELECTION_ZONE_SELECTOR);
}

function clearPointerScope(): void {
  if (activePointerZone) {
    delete activePointerZone.dataset.selectionActive;
    activePointerZone = null;
  }
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.selectionScoped;
  }
}

function resolveActiveZone(
  fallbackTarget?: EventTarget | Node | null,
): HTMLElement | null {
  const fromFallback = findSelectionZone(fallbackTarget);
  if (fromFallback?.isConnected) return fromFallback;

  if (typeof document !== "undefined") {
    const fromActive = findSelectionZone(document.activeElement);
    if (fromActive?.isConnected) return fromActive;
  }

  if (lastInteractedZone?.isConnected) return lastInteractedZone;
  if (hasPointerInteraction) return null;

  if (typeof window !== "undefined") {
    const selection = window.getSelection?.();
    const fromSelection = findSelectionZone(selection?.anchorNode);
    if (fromSelection?.isConnected) return fromSelection;
  }

  return null;
}

/**
 * Returns `true` when there is a connected active `[data-selection-zone]` containing
 * selectable text (used by Titlebar Edit -> Select All to compute enabled state).
 */
export function hasSelectableActiveZone(
  fallbackTarget?: EventTarget | Node | null,
): boolean {
  const zone = resolveActiveZone(fallbackTarget);
  return Boolean(zone?.textContent?.trim());
}

/**
 * Selects all text strictly inside the active `[data-selection-zone]`.
 *
 * Returns `false` when focus is inside a native editable control/editor (so the caller
 * lets native Select All proceed), and `true` when the selection was handled (either
 * selecting the active zone or intentionally suppressing full-window selection on chrome).
 */
export function selectActiveSelectionZone(
  fallbackTarget?: EventTarget | Node | null,
): boolean {
  if (
    isNativeEditableTarget(fallbackTarget) ||
    (typeof document !== "undefined" &&
      isNativeEditableTarget(document.activeElement))
  ) {
    return false;
  }

  const zone = resolveActiveZone(fallbackTarget);
  if (
    !zone ||
    typeof document === "undefined" ||
    typeof window === "undefined"
  ) {
    return true;
  }

  const selection = window.getSelection?.();
  if (!selection) return true;
  const range = document.createRange();
  range.selectNodeContents(zone);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/**
 * Attaches global capture listeners to isolate mouse drag selection per `[data-selection-zone]`
 * and scope `Ctrl+A` / `Cmd+A` away from non-selectable desktop chrome.
 */
export function bindSelectionScope(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    clearPointerScope();

    // Clicking titlebar/menu triggers must preserve the user's last active zone
    // so Edit -> Select All / Copy keep targeting the pane the user came from.
    const targetEl = closestElement(event.target);
    if (targetEl?.closest(PRESERVE_ZONE_CHROME_SELECTOR)) {
      return;
    }

    hasPointerInteraction = true;

    if (isNativeEditableTarget(event.target)) {
      lastInteractedZone = findSelectionZone(event.target);
      return;
    }

    const zone = findSelectionZone(event.target);
    lastInteractedZone = zone;
    document.documentElement.dataset.selectionScoped = "true";
    if (zone) {
      zone.dataset.selectionActive = "true";
      activePointerZone = zone;
    }
  };

  const onPointerEnd = () => {
    clearPointerScope();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() !== "a"
    ) {
      return;
    }
    if (selectActiveSelectionZone(event.target)) {
      event.preventDefault();
    }
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", onPointerEnd, true);
  window.addEventListener("pointercancel", onPointerEnd, true);
  window.addEventListener("blur", onPointerEnd);
  document.addEventListener("keydown", onKeyDown);

  return () => {
    clearPointerScope();
    lastInteractedZone = null;
    hasPointerInteraction = false;
    document.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("blur", onPointerEnd);
    document.removeEventListener("keydown", onKeyDown);
  };
}
