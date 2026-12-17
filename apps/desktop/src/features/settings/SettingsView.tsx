import { ArrowLeft, PanelLeft } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { AdvancedSection } from "./AdvancedSection";
import { AppearanceSection } from "./AppearanceSection";
import { GeneralSection } from "./GeneralSection";
import { ProvidersSection } from "./ProvidersSection";
import { RemoteGatewaySection } from "./RemoteGatewaySection";
import {
  exitSettingsView,
  type SettingsCategory,
  settingsCategories,
} from "./SettingsNav";
import { ShortcutsSection } from "./ShortcutsSection";
import "./settings.css";

export type { SettingsCategory } from "./SettingsNav";

function subscribeViewportWidth(notify: () => void) {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

function getViewportWidth() {
  return typeof window === "undefined" ? 1280 : window.innerWidth;
}

/** Pure settings content view rendered inside the rounded main frame, with compact nav fallback when sidebar is hidden. */
export function SettingsView({
  initialCategory,
  navHidden,
}: {
  initialCategory?: SettingsCategory;
  navHidden?: boolean;
}) {
  const t = useT();
  const storeCategory = useUiStore((state) => state.settingsCategory);
  const settingsOpenNonce = useUiStore((state) => state.settingsOpenNonce);
  const openSettings = useUiStore((state) => state.openSettings);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);

  const viewportWidth = useSyncExternalStore(
    subscribeViewportWidth,
    getViewportWidth,
  );
  const showCompactNav = navHidden ?? viewportWidth < 860;

  const [initialOverride] = useState(() =>
    initialCategory
      ? {
          category: initialCategory,
          storeCategory,
          nonce: settingsOpenNonce,
        }
      : null,
  );

  const category =
    initialOverride &&
    initialOverride.storeCategory === storeCategory &&
    initialOverride.nonce === settingsOpenNonce
      ? initialOverride.category
      : storeCategory;

  const contentRef = useRef<HTMLDivElement>(null);

  const pendingEntry = useRef<{ key: string | null; nonce: number } | null>(
    null,
  );
  useEffect(() => {
    const remember = (event: Event) => {
      pendingEntry.current = {
        key: (event as CustomEvent<string | null>).detail,
        nonce: useUiStore.getState().settingsOpenNonce + 1,
      };
    };
    window.addEventListener("braid:settings-jump", remember);
    return () => window.removeEventListener("braid:settings-jump", remember);
  }, []);

  // Navigation is in the shell sidebar. Wait for the requested category to mount.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || !category) return;
    const entry =
      pendingEntry.current?.nonce === settingsOpenNonce
        ? pendingEntry.current.key
        : null;
    pendingEntry.current = null;
    const target =
      entry === "notifications"
        ? content
            .querySelector("#desktop-notifications")
            ?.closest(".settings-group")
        : entry &&
          Array.from(
            content.querySelectorAll<HTMLElement>("[data-setting]"),
          ).find((el) => el.dataset.setting === entry);
    if (!target) {
      content.scrollTop = 0;
      return;
    }
    target.scrollIntoView?.({ block: "center" });
    target.classList.add("settings-search-hit");
    const timer = window.setTimeout(
      () => target.classList.remove("settings-search-hit"),
      1800,
    );
    return () => {
      window.clearTimeout(timer);
      target.classList.remove("settings-search-hit");
    };
  }, [category, settingsOpenNonce]);

  return (
    <div className="settings-page" data-category={category}>
      {showCompactNav && (
        <div className="settings-compact-bar">
          <div className="settings-compact-actions">
            <button
              type="button"
              className="settings-compact-action-btn"
              aria-label={t("settings.nav.expand")}
              onClick={toggleSidebar}
            >
              <PanelLeft size={14} aria-hidden="true" />
              <span>{t("settings.nav.aria")}</span>
            </button>
            <button
              type="button"
              className="settings-compact-action-btn"
              onClick={exitSettingsView}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{t("common.back")}</span>
            </button>
          </div>
          <nav
            className="settings-compact-tabs"
            aria-label={t("settings.nav.compactTabsAria")}
          >
            {settingsCategories.map((item) => {
              const Icon = item.icon;
              const active = category === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="settings-compact-tab"
                  data-active={active}
                  aria-current={active ? "page" : undefined}
                  onClick={() => openSettings(item.id)}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}

      <div ref={contentRef} className="settings-content">
        <div className="settings-content-inner">
          {category === "general" && <GeneralSection />}
          {category === "appearance" && <AppearanceSection />}
          {category === "providers" && <ProvidersSection />}
          {category === "shortcuts" && <ShortcutsSection />}
          {category === "remote" && <RemoteGatewaySection />}
          {category === "advanced" && <AdvancedSection />}
        </div>
      </div>
    </div>
  );
}
