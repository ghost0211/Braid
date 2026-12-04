import {
  ArrowLeft,
  Blocks,
  Keyboard,
  Palette,
  SlidersHorizontal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui";
import { useUiStore } from "../../stores/ui";
import { AdvancedSection } from "./AdvancedSection";
import { AppearanceSection } from "./AppearanceSection";
import { GeneralSection } from "./GeneralSection";
import { ProvidersSection } from "./ProvidersSection";
import { ShortcutsSection } from "./ShortcutsSection";
import "./settings.css";

export type SettingsCategory =
  | "general"
  | "appearance"
  | "providers"
  | "shortcuts"
  | "advanced";

const categories: readonly {
  id: SettingsCategory;
  label: string;
  icon: typeof SlidersHorizontal;
}[] = [
  { id: "general", label: "通用", icon: SlidersHorizontal },
  { id: "appearance", label: "外观", icon: Palette },
  { id: "providers", label: "Providers", icon: Blocks },
  { id: "shortcuts", label: "快捷键", icon: Keyboard },
  { id: "advanced", label: "高级", icon: Wrench },
];

/** Settings page with left category navigation and instant-save forms. */
export function SettingsView({
  initialCategory = "general",
}: {
  initialCategory?: SettingsCategory;
}) {
  const [category, setCategory] = useState<SettingsCategory>(initialCategory);
  const selectedTaskId = useUiStore((state) => state.selectedTaskId);
  const setView = useUiStore((state) => state.setView);

  const handleBack = () => {
    setView(selectedTaskId ? "main" : "newTask");
  };

  return (
    <div className="settings-page" data-category={category}>
      <aside className="settings-nav" aria-label="设置分类">
        <div className="settings-nav-header">
          <Button
            variant="ghost"
            className="settings-back-btn"
            onClick={handleBack}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            返回
          </Button>
          <h1>设置</h1>
        </div>
        <nav className="settings-nav-list" aria-label="设置导航">
          {categories.map((item) => {
            const Icon = item.icon;
            const active = category === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="settings-nav-item"
                data-active={active}
                aria-current={active ? "page" : undefined}
                onClick={() => setCategory(item.id)}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="settings-content">
        <div className="settings-content-inner">
          {category === "general" && <GeneralSection />}
          {category === "appearance" && <AppearanceSection />}
          {category === "providers" && <ProvidersSection />}
          {category === "shortcuts" && <ShortcutsSection />}
          {category === "advanced" && <AdvancedSection />}
        </div>
      </div>
    </div>
  );
}
