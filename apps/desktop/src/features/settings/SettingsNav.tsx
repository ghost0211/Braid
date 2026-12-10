import {
  ArrowLeft,
  Blocks,
  Keyboard,
  Palette,
  Search,
  SlidersHorizontal,
  Wrench,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { type SettingsSection, useUiStore } from "../../stores/ui";
import "./settings.css";

export type SettingsCategory = SettingsSection;

export interface SettingsSearchEntry {
  label: string;
  keywords: readonly string[];
}

export interface SettingsCategoryMeta {
  id: SettingsCategory;
  label: string;
  icon: typeof SlidersHorizontal;
  group: "app" | "agents" | "system";
  keywords: readonly string[];
  entries: readonly SettingsSearchEntry[];
}

export interface SettingsNavGroup {
  id: SettingsCategoryMeta["group"];
  label: string;
}

export const settingsNavGroups: readonly SettingsNavGroup[] = [
  { id: "app", label: "应用" },
  { id: "agents", label: "Agent 与连接" },
  { id: "system", label: "数据与系统" },
];

export const settingsCategories: readonly SettingsCategoryMeta[] = [
  {
    id: "general",
    label: "通用",
    icon: SlidersHorizontal,
    group: "app",
    keywords: ["general", "基础", "默认", "偏好"],
    entries: [
      {
        label: "默认 Agent",
        keywords: ["默认", "provider", "agent", "后端"],
      },
      {
        label: "默认模型",
        keywords: ["默认模型", "default model"],
      },
      {
        label: "默认思考档位",
        keywords: ["思考档位", "推理", "effort"],
      },
      {
        label: "默认审批策略",
        keywords: [
          "审批",
          "权限",
          "每次询问",
          "自动接受编辑",
          "全自动",
          "approval",
          "fullauto",
          "autoedit",
        ],
      },
      {
        label: "按 Enter 发送消息",
        keywords: ["enter", "发送", "换行", "ctrl+enter", "shift+enter"],
      },
      {
        label: "关闭主窗口时",
        keywords: [
          "关闭主窗口时",
          "关闭窗口",
          "系统托盘",
          "托盘",
          "最小化",
          "退出",
          "tray",
          "close",
        ],
      },
      {
        label: "新建 Git 任务默认启用 Worktree",
        keywords: ["worktree", "隔离", "默认启用", "新建任务", "git", "分支"],
      },
      {
        label: "Worktree 默认合并策略",
        keywords: [
          "worktree",
          "合并策略",
          "合并",
          "保留分支历史",
          "压缩合并",
          "no-ff",
          "noff",
          "squash",
          "merge",
        ],
      },
      {
        label: "外部编辑器命令",
        keywords: [
          "外部编辑器",
          "编辑器",
          "editor",
          "vscode",
          "vs code",
          "code",
          "cursor",
          "antigravity",
        ],
      },
      {
        label: "并发任务上限",
        keywords: ["并发", "上限", "排队", "concurrent", "任务数"],
      },
      {
        label: "空闲回收时间",
        keywords: ["空闲", "回收", "内存", "进程回收", "idle", "reclaim"],
      },
      {
        label: "界面语言",
        keywords: ["语言", "中文", "简体中文", "locale", "language"],
      },
      {
        label: "桌面通知",
        keywords: ["通知", "提醒", "系统通知", "桌面通知", "notification"],
      },
    ],
  },
  {
    id: "appearance",
    label: "外观",
    icon: Palette,
    group: "app",
    keywords: [
      "appearance",
      "视觉",
      "界面",
      "样式",
      "信息密度",
      "折叠",
      "工具",
      "看板",
      "diff",
    ],
    entries: [
      {
        label: "主题配色",
        keywords: [
          "主题",
          "深色",
          "浅色",
          "跟随系统",
          "暗色",
          "亮色",
          "theme",
          "dark",
          "light",
          "system",
        ],
      },
      {
        label: "界面密度",
        keywords: ["密度", "紧凑", "舒适", "行高", "间距", "density"],
      },
      {
        label: "会话信息密度",
        keywords: [
          "会话信息密度",
          "信息密度",
          "折叠",
          "工具",
          "精简",
          "标准",
          "详细",
          "compact",
          "balanced",
          "detailed",
        ],
      },
      {
        label: "看板默认视图",
        keywords: [
          "看板默认视图",
          "看板",
          "列视图",
          "紧凑表格",
          "表格",
          "board",
          "columns",
          "table",
        ],
      },
      {
        label: "Diff 默认展示模式",
        keywords: [
          "diff",
          "默认展示模式",
          "差异",
          "统一视图",
          "并排视图",
          "统一",
          "并排",
          "unified",
          "split",
          "审阅",
        ],
      },
      {
        label: "基础字号与排版预览",
        keywords: ["字号", "字体", "排版", "font", "fontsize"],
      },
    ],
  },
  {
    id: "shortcuts",
    label: "快捷键",
    icon: Keyboard,
    group: "app",
    keywords: [
      "shortcuts",
      "keyboard",
      "键盘",
      "热键",
      "键位",
      "自定义",
      "录制",
    ],
    entries: [
      {
        label: "导航与视图快捷键",
        keywords: [
          "命令面板",
          "ctrl+k",
          "ctrl+n",
          "ctrl+b",
          "看板",
          "侧栏",
          "自定义",
          "录制",
        ],
      },
      {
        label: "会话、审批与审阅快捷键",
        keywords: ["快速审批", "全屏审阅", "停止", "esc", "聚焦输入框"],
      },
    ],
  },
  {
    id: "providers",
    label: "Providers",
    icon: Blocks,
    group: "agents",
    keywords: [
      "providers",
      "provider",
      "agent",
      "cli",
      "agy",
      "antigravity",
      "codex",
      "claude",
      "acp",
      "自定义 ACP",
      "模型",
      "登录",
      "检测",
    ],
    entries: [
      {
        label: "本地 Providers 与进程模式",
        keywords: [
          "进程模式",
          "共享进程池",
          "每任务独立",
          "可执行路径",
          "登录命令",
          "重新检测",
          "模型数",
          "antigravity",
          "agy",
          "codex",
          "claude",
        ],
      },
      {
        label: "启动参数与环境变量 / 代理",
        keywords: [
          "代理",
          "proxy",
          "http_proxy",
          "https_proxy",
          "环境变量",
          "env",
          "启动参数",
          "额外参数",
          "可执行路径",
        ],
      },
      {
        label: "自定义 ACP Agent",
        keywords: ["自定义 ACP", "ACP", "添加自定义 Agent", "slug"],
      },
      {
        label: "SSH 远程主机与 Agent",
        keywords: [
          "ssh",
          "远程",
          "主机",
          "开发机",
          "openssh",
          "私钥",
          "端口",
          "别名",
          "linux",
          "macos",
          "remote",
        ],
      },
    ],
  },
  {
    id: "advanced",
    label: "高级",
    icon: Wrench,
    group: "system",
    keywords: ["advanced", "系统", "维护", "存储", "更新", "版本"],
    entries: [
      {
        label: "应用更新",
        keywords: [
          "应用更新",
          "更新",
          "启动自动检查更新",
          "启动时自动检查更新",
          "自动检查更新",
          "检查更新",
          "版本号",
          "版本",
          "update",
          "version",
        ],
      },
      {
        label: "数据目录",
        keywords: ["数据目录", "数据", "数据库", "sqlite", "braid.db", "存储"],
      },
      {
        label: "Worktree 根目录",
        keywords: [
          "worktree",
          "根目录",
          "worktree根目录",
          "工作树",
          "存储",
          "路径",
          "目录",
        ],
      },
      {
        label: "原始协议日志保留天数",
        keywords: ["日志", "日志目录", "协议日志", "保留天数", "清理", "logs"],
      },
      {
        label: "导出脱敏诊断包",
        keywords: ["诊断", "诊断包", "脱敏", "导出", "diagnostics"],
      },
      {
        label: "清理孤立 Worktree",
        keywords: ["worktree", "清理", "孤立", "git", "prune"],
      },
      {
        label: "首次启动引导",
        keywords: ["引导", "onboarding", "重置引导", "向导"],
      },
    ],
  },
];

export interface FilteredSettingsItem {
  category: SettingsCategoryMeta;
  matchedHint: string | null;
  labelMatch: boolean;
}

/** Filters settings categories by category label, group label, or nested setting keywords. */
export function filterSettingsCategories(
  query: string,
): FilteredSettingsItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return settingsCategories.map((category) => ({
      category,
      matchedHint: null,
      labelMatch: false,
    }));
  }

  const groupLabels = new Map(
    settingsNavGroups.map((group) => [group.id, group.label] as const),
  );
  const results: FilteredSettingsItem[] = [];

  for (const category of settingsCategories) {
    const labelText = category.label.toLocaleLowerCase();
    const labelMatch = terms.every((term) => labelText.includes(term));

    const matchedEntry = category.entries.find((entry) => {
      const entryText = [entry.label, ...entry.keywords]
        .join(" ")
        .toLocaleLowerCase();
      return terms.every((term) => entryText.includes(term));
    });

    if (labelMatch || matchedEntry) {
      results.push({
        category,
        matchedHint: labelMatch ? null : (matchedEntry?.label ?? null),
        labelMatch,
      });
      continue;
    }

    const fullText = [
      category.label,
      groupLabels.get(category.group) ?? "",
      ...category.keywords,
      ...category.entries.flatMap((entry) => [entry.label, ...entry.keywords]),
    ]
      .join(" ")
      .toLocaleLowerCase();

    if (terms.every((term) => fullText.includes(term))) {
      results.push({
        category,
        matchedHint: null,
        labelMatch: false,
      });
    }
  }

  return results;
}

/** Exits settings view using navigation history when valid, falling back to the active task or new chat. */
export function exitSettingsView() {
  const { canGoBack, navHistory, navIndex, selectedTaskId, goBack, setView } =
    useUiStore.getState();
  const prev = navIndex > 0 ? navHistory[navIndex - 1] : undefined;
  if (
    canGoBack &&
    prev &&
    prev.view !== "settings" &&
    prev.view !== "onboarding"
  ) {
    goBack();
    return;
  }
  setView(selectedTaskId ? "main" : "newTask");
}

/** Codex-style settings sidebar rendered inside the shell sidebar slot when view === "settings". */
export function SettingsNav() {
  const settingsCategory = useUiStore((state) => state.settingsCategory);
  const openSettings = useUiStore((state) => state.openSettings);
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const filteredItems = useMemo(() => filterSettingsCategories(query), [query]);

  const groupedSections = useMemo(
    () =>
      settingsNavGroups
        .map((group) => ({
          ...group,
          items: filteredItems.filter(
            (item) => item.category.group === group.id,
          ),
        }))
        .filter((section) => section.items.length > 0),
    [filteredItems],
  );

  const handleQuickJump = () => {
    if (filteredItems.length === 0) return;
    const target =
      filteredItems.find((item) => item.labelMatch) ?? filteredItems[0];
    openSettings(target.category.id);
  };

  return (
    <aside
      id="braid-settings-nav"
      className="sidebar settings-nav"
      aria-label="设置导航"
    >
      <div className="settings-nav-head">
        <h1 className="settings-nav-title">设置</h1>
        <button
          type="button"
          className="settings-nav-back"
          onClick={exitSettingsView}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回</span>
        </button>
      </div>

      <div className="settings-nav-search-wrap">
        <div className="settings-nav-search">
          <Search
            size={14}
            className="settings-nav-search-icon"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            className="settings-nav-search-input"
            aria-label="搜索设置"
            placeholder="搜索设置…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleQuickJump();
              } else if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="settings-nav-search-clear"
              aria-label="清空设置搜索"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <nav className="settings-nav-scroll" aria-label="设置分类">
        {groupedSections.length === 0 ? (
          <div className="settings-nav-empty" role="status">
            <p>未找到匹配的设置项</p>
            <button
              type="button"
              className="settings-nav-empty-clear"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              清空搜索
            </button>
          </div>
        ) : (
          groupedSections.map((group) => (
            <section
              key={group.id}
              className="settings-nav-group"
              aria-labelledby={`settings-nav-group-${group.id}`}
            >
              <div
                id={`settings-nav-group-${group.id}`}
                className="settings-nav-group-label"
              >
                {group.label}
              </div>
              <div className="settings-nav-list">
                {group.items.map(({ category, matchedHint }) => {
                  const Icon = category.icon;
                  const active = settingsCategory === category.id;
                  return (
                    <button
                      key={category.id}
                      type="button"
                      className="settings-nav-item"
                      data-active={active}
                      data-category-id={category.id}
                      aria-current={active ? "page" : undefined}
                      onClick={() => openSettings(category.id)}
                    >
                      <Icon
                        size={15}
                        className="settings-nav-item-icon"
                        aria-hidden="true"
                      />
                      <span className="settings-nav-item-body">
                        <span className="settings-nav-item-label">
                          {category.label}
                        </span>
                        {matchedHint && (
                          <span className="settings-nav-item-hint">
                            匹配：{matchedHint}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </nav>
    </aside>
  );
}
