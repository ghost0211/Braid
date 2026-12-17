/** Read the WebView host once. A desktop-style iPad user agent shouldn't change phone controls. */
export const isMac =
  typeof navigator !== "undefined" &&
  /^Mac/.test(navigator.platform) &&
  navigator.maxTouchPoints < 2;

/** Keep stored bindings in the same modifier order as normalizeKeyEventToShortcut. */
export function platformShortcut(binding: string): string {
  if (!isMac || !binding.startsWith("Ctrl+") || binding.endsWith("Tab"))
    return binding;
  const parts = binding.slice(5).split("+");
  parts.splice(parts.length - 1, 0, "Meta");
  return parts.join("+");
}

/** Labels only. Explicit Control key bindings are distinct from Command on macOS. */
export function shortcutLabel(binding: string): string {
  if (!isMac) return binding;
  return binding
    .replaceAll("Ctrl+", "⌃")
    .replaceAll("Shift+", "⇧")
    .replaceAll("Alt+", "⌥")
    .replaceAll("Meta+", "⌘");
}
