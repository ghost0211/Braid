import { Check, MoreHorizontal, X } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DropdownMenu, IconButton, Tabs } from "../components/ui";
import { type Locale, type MessageKey, t, useI18n } from "../i18n";
import { useSettingsStore } from "../stores/settings";
import type { RightTab } from "../stores/ui";

export const RIGHT_PANEL_TABS = [
  "changes",
  "artifacts",
  "plan",
  "files",
  "preview",
  "terminal",
  "info",
] as const satisfies readonly RightTab[];

export const SCRATCH_RIGHT_PANEL_TABS = [
  "artifacts",
  "plan",
  "files",
  "preview",
  "terminal",
  "info",
] as const satisfies readonly RightTab[];

const RIGHT_TAB_LABEL_KEYS: Record<RightTab, MessageKey> = {
  changes: "rightPanel.tab.changes",
  artifacts: "rightPanel.tab.artifacts",
  plan: "rightPanel.tab.plan",
  files: "rightPanel.tab.files",
  preview: "rightPanel.tab.preview",
  terminal: "rightPanel.tab.terminal",
  info: "rightPanel.tab.info",
};

const DEFAULT_TABS_GAP = 2;
const DEFAULT_TOOLBAR_GAP = 4;
const DEFAULT_ACTION_BUTTON_WIDTH = 28;

export interface VisibleRightTabsResult<T extends string = RightTab> {
  visibleTabs: T[];
  overflowTabs: T[];
}

/** Formats a right-panel tab id into its localized display label (zh-CN / en). */
export function formatRightTabLabel(tab: RightTab, locale?: Locale): string {
  return t(RIGHT_TAB_LABEL_KEYS[tab], undefined, locale);
}

function measureTabsWidth<T extends string>(
  tabs: readonly T[],
  widths: Readonly<Record<string, number>>,
  gap: number,
): number {
  if (tabs.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < tabs.length; i += 1) {
    if (i > 0) total += gap;
    total += widths[tabs[i]] ?? 0;
  }
  return total;
}

/**
 * Splits right-panel tabs into inline visible tabs and overflow dropdown tabs
 * based on measured widths and available toolbar space.
 *
 * - Falls back to showing all tabs when measurements or available width are 0
 *   (e.g. first frame before layout or jsdom tests).
 * - Shows all tabs with an empty overflow list whenever every tab fits.
 * - Reserves space for the overflow button when collapsing, and keeps activeTab
 *   visible at the end of the inline list by moving trailing inactive tabs to
 *   the overflow menu in their original order.
 */
export function computeVisibleRightTabs<T extends string = RightTab>(
  allTabs: readonly T[],
  widths: Readonly<Record<string, number>>,
  availableWidth: number,
  overflowButtonWidth: number,
  activeTab: T,
  gap = DEFAULT_TABS_GAP,
): VisibleRightTabsResult<T> {
  if (allTabs.length === 0) {
    return { visibleTabs: [], overflowTabs: [] };
  }

  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { visibleTabs: [...allTabs], overflowTabs: [] };
  }

  for (const tab of allTabs) {
    const width = widths[tab];
    if (!Number.isFinite(width) || width <= 0) {
      return { visibleTabs: [...allTabs], overflowTabs: [] };
    }
  }

  const safeGap = Math.max(0, gap);
  const safeOverflowWidth = Math.max(0, overflowButtonWidth);

  if (measureTabsWidth(allTabs, widths, safeGap) <= availableWidth) {
    return { visibleTabs: [...allTabs], overflowTabs: [] };
  }

  const budget = Math.max(0, availableWidth - safeOverflowWidth - safeGap);
  const visible: T[] = [];
  let used = 0;

  for (const tab of allTabs) {
    const tabWidth = widths[tab];
    const addition = visible.length === 0 ? tabWidth : safeGap + tabWidth;
    if (used + addition <= budget) {
      visible.push(tab);
      used += addition;
    } else {
      break;
    }
  }

  const hasActive = allTabs.includes(activeTab);
  if (hasActive && !visible.includes(activeTab)) {
    const activeWidth = widths[activeTab];
    while (visible.length > 0) {
      const candidateWidth =
        measureTabsWidth(visible, widths, safeGap) + safeGap + activeWidth;
      if (candidateWidth <= budget) break;
      visible.pop();
    }
    visible.push(activeTab);
  } else if (visible.length === 0) {
    visible.push(allTabs[0]);
  }

  const visibleSet = new Set<T>(visible);
  const overflowTabs = allTabs.filter((tab) => !visibleSet.has(tab));
  return { visibleTabs: visible, overflowTabs };
}

function parsePx(value: string | null | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readElementWidth(element: HTMLElement | null): number {
  if (!element) return 0;
  const rectWidth = element.getBoundingClientRect().width;
  if (rectWidth > 0) return rectWidth;
  return element.offsetWidth || element.clientWidth || 0;
}

interface ToolbarMetrics {
  availableWidth: number;
  overflowButtonWidth: number;
  gap: number;
  widths: Record<string, number>;
}

function sameMetrics(a: ToolbarMetrics, b: ToolbarMetrics): boolean {
  if (
    a.availableWidth !== b.availableWidth ||
    a.overflowButtonWidth !== b.overflowButtonWidth ||
    a.gap !== b.gap
  ) {
    return false;
  }
  const aKeys = Object.keys(a.widths);
  const bKeys = Object.keys(b.widths);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a.widths[key] !== b.widths[key]) return false;
  }
  return true;
}

const EMPTY_METRICS: ToolbarMetrics = {
  availableWidth: 0,
  overflowButtonWidth: DEFAULT_ACTION_BUTTON_WIDTH,
  gap: DEFAULT_TABS_GAP,
  widths: {},
};

export interface RightPanelTabsProps {
  tabs?: readonly RightTab[];
  activeTab: RightTab;
  onSelectTab: (tab: RightTab) => void;
  onClosePanel: () => void;
}

/**
 * Right-panel tab toolbar with responsive overflow collapsing:
 * keeps the close button pinned at the trailing edge, collapses overflowing
 * tabs into a dropdown menu, and preserves visibility of the active tab.
 */
export function RightPanelTabs({
  tabs = RIGHT_PANEL_TABS,
  activeTab,
  onSelectTab,
  onClosePanel,
}: RightPanelTabsProps) {
  const { locale, t } = useI18n();
  const fontSize = useSettingsStore((state) => state.settings.fontSize);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const measureRowRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const selectedFromMenuRef = useRef(false);
  const measureItemRefs = useRef<Partial<Record<RightTab, HTMLSpanElement>>>(
    {},
  );

  const [metrics, setMetrics] = useState<ToolbarMetrics>(EMPTY_METRICS);

  const measure = useCallback(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;

    const rawToolbarWidth = readElementWidth(toolbar);
    if (rawToolbarWidth <= 0) {
      setMetrics((prev) =>
        sameMetrics(prev, EMPTY_METRICS) ? prev : EMPTY_METRICS,
      );
      return;
    }

    const toolbarStyle = window.getComputedStyle(toolbar);
    const paddingLeft = parsePx(toolbarStyle.paddingLeft, 0);
    const paddingRight = parsePx(toolbarStyle.paddingRight, 0);
    const toolbarGap = parsePx(
      toolbarStyle.columnGap || toolbarStyle.gap,
      DEFAULT_TOOLBAR_GAP,
    );

    const measureRow = measureRowRef.current;
    const measureStyle = measureRow
      ? window.getComputedStyle(measureRow)
      : null;
    const tabsGap = parsePx(
      measureStyle?.columnGap || measureStyle?.gap,
      DEFAULT_TABS_GAP,
    );

    const closeWidth =
      Math.ceil(readElementWidth(closeButtonRef.current)) ||
      DEFAULT_ACTION_BUTTON_WIDTH;

    const widths: Record<string, number> = {};
    for (const tab of tabs) {
      const itemWidth = Math.ceil(
        readElementWidth(measureItemRefs.current[tab] ?? null),
      );
      if (itemWidth > 0) {
        widths[tab] = itemWidth;
      }
    }

    const availableWidth = Math.max(
      0,
      Math.floor(
        rawToolbarWidth - paddingLeft - paddingRight - closeWidth - toolbarGap,
      ),
    );

    const next: ToolbarMetrics = {
      availableWidth,
      overflowButtonWidth: closeWidth,
      gap: tabsGap,
      widths,
    };

    setMetrics((prev) => (sameMetrics(prev, next) ? prev : next));
  }, [tabs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when fontSize or locale alters tab label widths.
  useLayoutEffect(() => {
    measure();

    const toolbar = toolbarRef.current;
    if (!toolbar) return;

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        measure();
      });
      observer.observe(toolbar);
    }

    let cancelled = false;
    const fonts = document.fonts;
    if (fonts?.ready) {
      void fonts.ready.then(() => {
        if (!cancelled) measure();
      });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [measure, fontSize, locale]);

  const { visibleTabs, overflowTabs } = useMemo(
    () =>
      computeVisibleRightTabs(
        tabs,
        metrics.widths,
        metrics.availableWidth,
        metrics.overflowButtonWidth,
        activeTab,
        metrics.gap,
      ),
    [tabs, metrics, activeTab],
  );

  return (
    <div ref={toolbarRef} className="right-toolbar">
      <div
        ref={measureRowRef}
        className="right-tabs-measure"
        aria-hidden="true"
      >
        {tabs.map((tab) => (
          <span
            key={tab}
            ref={(node) => {
              if (node) {
                measureItemRefs.current[tab] = node;
              } else {
                delete measureItemRefs.current[tab];
              }
            }}
            className="right-tabs-measure-item"
            data-measure-tab={tab}
          >
            {formatRightTabLabel(tab, locale)}
          </span>
        ))}
      </div>

      <div className="right-tabs-viewport">
        <Tabs.List
          className="right-tabs-list"
          aria-label={t("shell.rightPanelTabs")}
        >
          {visibleTabs.map((tab) => (
            <Tabs.Trigger key={tab} value={tab}>
              {formatRightTabLabel(tab, locale)}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
      </div>

      <div className="right-toolbar-actions">
        {overflowTabs.length > 0 && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <IconButton
                label={t("shell.moreRightTabs")}
                className="right-tabs-overflow-btn"
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content
              align="end"
              className="right-tabs-overflow-menu"
              onCloseAutoFocus={(event) => {
                if (selectedFromMenuRef.current) {
                  selectedFromMenuRef.current = false;
                  event.preventDefault();
                }
              }}
            >
              {overflowTabs.map((tab) => {
                const active = tab === activeTab;
                return (
                  <DropdownMenu.Item
                    key={tab}
                    className="right-tabs-overflow-item"
                    data-active={active || undefined}
                    onSelect={() => {
                      selectedFromMenuRef.current = true;
                      onSelectTab(tab);
                    }}
                  >
                    <span>{formatRightTabLabel(tab, locale)}</span>
                    {active && (
                      <Check
                        size={13}
                        className="right-tabs-overflow-check"
                        aria-hidden="true"
                      />
                    )}
                  </DropdownMenu.Item>
                );
              })}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        )}

        <IconButton
          ref={closeButtonRef}
          label={t("shell.closeRightPanel")}
          onClick={onClosePanel}
        >
          <X size={14} aria-hidden="true" />
        </IconButton>
      </div>
    </div>
  );
}
