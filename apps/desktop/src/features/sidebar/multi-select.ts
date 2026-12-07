type SelectionKind = "task" | "workspace";

export interface SidebarSelection {
  kind: SelectionKind;
  ids: ReadonlySet<string>;
  anchor: string | null;
}

interface SelectionModifiers {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export interface BulkMenuAction {
  label: string;
  run: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export function hasSelectionModifier(event: SelectionModifiers): boolean {
  return event.ctrlKey || event.metaKey || event.shiftKey;
}

/** Changes selection in display order, retaining only one kind of selection. */
export function selectSidebarRow(
  previous: SidebarSelection | null,
  kind: SelectionKind,
  id: string,
  visibleIds: readonly string[],
  event: SelectionModifiers,
): SidebarSelection {
  if (!hasSelectionModifier(event)) return { kind, ids: new Set(), anchor: id };
  const sameKind = previous?.kind === kind ? previous : null;
  const anchor = sameKind?.anchor ?? id;
  const ids = new Set(sameKind?.ids);
  if (event.shiftKey) {
    const start = visibleIds.indexOf(anchor);
    const end = visibleIds.indexOf(id);
    if (start < 0 || end < 0) {
      ids.add(id);
      return { kind, ids, anchor: id };
    }
    for (const rowId of visibleIds.slice(
      Math.min(start, end),
      Math.max(start, end) + 1,
    )) {
      ids.add(rowId);
    }
    return { kind, ids, anchor };
  }
  if (!ids.delete(id)) ids.add(id);
  return { kind, ids, anchor: id };
}

/** Drops hidden or removed rows so the count always matches what the sidebar shows. */
export function pruneSidebarSelection(
  selection: SidebarSelection | null,
  visibleIds: ReadonlySet<string>,
): SidebarSelection | null {
  if (!selection) return null;
  const ids = new Set([...selection.ids].filter((id) => visibleIds.has(id)));
  const anchor =
    selection.anchor && visibleIds.has(selection.anchor)
      ? selection.anchor
      : null;
  return ids.size === selection.ids.size && anchor === selection.anchor
    ? selection
    : { ...selection, ids, anchor };
}
