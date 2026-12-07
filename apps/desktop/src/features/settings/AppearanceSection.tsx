import type { ConversationDensity, Density, Theme } from "@braid/protocol-ts";
import { Monitor, Moon, Sun } from "lucide-react";
import { reportError } from "../../app/actions";
import { Button } from "../../components/ui";
import { useSettingsStore } from "../../stores/settings";

const themeOptions: readonly {
  value: Theme;
  label: string;
  description: string;
  icon: typeof Moon;
}[] = [
  {
    value: "dark",
    label: "深色",
    description: "低眩光深色界面（默认）",
    icon: Moon,
  },
  {
    value: "light",
    label: "浅色",
    description: "明亮高对比浅色界面",
    icon: Sun,
  },
  {
    value: "system",
    label: "跟随系统",
    description: "随操作系统主题自动切换",
    icon: Monitor,
  },
];

const densityOptions: readonly {
  value: Density;
  label: string;
  description: string;
}[] = [
  {
    value: "compact",
    label: "紧凑",
    description: "任务行高 32px，单屏容纳更多会话（默认）",
  },
  {
    value: "comfortable",
    label: "舒适",
    description: "任务行高 40px，留白更宽松",
  },
];

const conversationDensityOptions: readonly {
  value: ConversationDensity;
  label: string;
  description: string;
}[] = [
  {
    value: "compact",
    label: "精简（默认）",
    description:
      "默认折叠工具调用、文件改动、命令执行与思考过程为单行摘要，点击展开。",
  },
  {
    value: "balanced",
    label: "标准",
    description: "逐条展示每步单行摘要，点击单条展开输入输出详情。",
  },
  {
    value: "detailed",
    label: "详细",
    description: "逐条展示全部步骤并默认展开思考与命令输出，适合排错审查。",
  },
];

const fontSizePresets = [12, 13, 14, 15, 16] as const;

/** Appearance settings section: theme, density, conversation density, and base font size. */
export function AppearanceSection() {
  const settings = useSettingsStore((state) => state.settings);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setDensity = useSettingsStore((state) => state.setDensity);
  const setConversationDensity = useSettingsStore(
    (state) => state.setConversationDensity,
  );
  const save = useSettingsStore((state) => state.save);

  const updateFontSize = (next: number) => {
    const clamped = Math.min(18, Math.max(11, Math.round(next)));
    void save({ fontSize: clamped }).catch(reportError);
  };

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-appearance-h"
    >
      <header className="settings-section-header">
        <h2 id="settings-appearance-h">外观</h2>
        <p>修改后立即应用到当前窗口，无需重启。</p>
      </header>

      <div className="settings-group">
        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">主题</span>
            <span className="settings-row-desc">
              控制全局色板与代码块配色。
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label="主题"
          >
            {themeOptions.map((option) => {
              const Icon = option.icon;
              const active = settings.theme === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-theme"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void setTheme(option.value).catch(reportError);
                    }}
                  />
                  <span className="settings-segment-title">
                    <Icon size={14} aria-hidden="true" />
                    {option.label}
                  </span>
                  <span className="settings-segment-desc">
                    {option.description}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">界面密度</span>
            <span className="settings-row-desc">
              调整侧栏任务行高与列表项间距。
            </span>
          </div>
          <div
            className="settings-segmented settings-segmented--two"
            role="radiogroup"
            aria-label="界面密度"
          >
            {densityOptions.map((option) => {
              const active = settings.density === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-density"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void setDensity(option.value).catch(reportError);
                    }}
                  />
                  <span className="settings-segment-title">{option.label}</span>
                  <span className="settings-segment-desc">
                    {option.description}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">会话信息密度</span>
            <span className="settings-row-desc">
              控制对话流中思考过程、工具调用、文件改动与命令执行的默认折叠程度。
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label="会话信息密度"
          >
            {conversationDensityOptions.map((option) => {
              const active = settings.conversationDensity === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="appearance-conversation-density"
                    value={option.value}
                    checked={active}
                    onChange={() => {
                      void setConversationDensity(option.value).catch(
                        reportError,
                      );
                    }}
                  />
                  <span className="settings-segment-title">{option.label}</span>
                  <span className="settings-segment-desc">
                    {option.description}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="setting-font-size">
              基础字号
            </label>
            <span className="settings-row-desc">
              当前 {settings.fontSize}px（默认 13px，支持 11–18px）。
            </span>
          </div>
          <div className="settings-font-controls">
            <div className="settings-font-slider-row">
              <Button
                aria-label="减小字号"
                disabled={settings.fontSize <= 11}
                onClick={() => updateFontSize(settings.fontSize - 1)}
              >
                A−
              </Button>
              <input
                id="setting-font-size"
                type="range"
                min={11}
                max={18}
                step={1}
                aria-label="基础字号"
                className="settings-range"
                value={settings.fontSize}
                onChange={(event) => updateFontSize(Number(event.target.value))}
              />
              <Button
                aria-label="增大字号"
                disabled={settings.fontSize >= 18}
                onClick={() => updateFontSize(settings.fontSize + 1)}
              >
                A+
              </Button>
            </div>
            <div className="settings-preset-list">
              {fontSizePresets.map((size) => (
                <Button
                  key={size}
                  variant={settings.fontSize === size ? "primary" : "default"}
                  className="settings-preset-btn"
                  onClick={() => updateFontSize(size)}
                >
                  {size}px
                </Button>
              ))}
            </div>
          </div>

          <section className="settings-preview-card" aria-label="排版实时预览">
            <div className="settings-preview-row">
              <span>重构登录流程</span>
              <span className="settings-preview-diff">+42 −8</span>
            </div>
            <p className="settings-preview-body">
              已完成 <code>src/auth/otp.ts</code> 校验逻辑并补充单元测试。
            </p>
          </section>
        </div>
      </div>
    </section>
  );
}
