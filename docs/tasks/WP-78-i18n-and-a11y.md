# WP-78 中英文双语界面（i18n）与无障碍完善（a11y）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.0 Wave 3（对应 PRD `FR-SET-07` 与 [03-ui-design.md 第 9 节](../03-ui-design.md)，原 WP-52 非 macOS 收口） |
| 类型 | 前端（i18n 架构 + 全量 UI 文案双语化 + 无障碍审计与修复） |
| 依赖 | `main`（已合入 WP-75 多 Agent 对比、WP-76 高频工作流收口、WP-77 通用自定义 ACP Provider） |
| 契约变更 | **无**（零契约变更，复用既有 `Settings.locale` 字段；零 SQLite 迁移） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖，自研类型安全的轻量 `src/i18n/` 模块） |
| 分支 | `wp/78-i18n-and-a11y` |
| Worktree | `d:\proj\Braid-wp78` |

## 背景与目标

完成 `v0.2.0` 面向对外发布与国际化的最后一块拼图（不含 macOS 适配，macOS 继续按用户约定留待后续在 MacBook 上单独补齐）：

1. **中英文双语切换（`FR-SET-07`）**：
   - 将当前仅作占位的 `设置 → 通用 → 界面语言` 升级为实时生效的「简体中文 / English」语言选择器，持久化到既有 `Settings.locale`（`"zh-CN"` / `"en"`），无需重启即时切换整套桌面界面与 `document.documentElement.lang`。
   - 建立零依赖、编译期强类型的 `apps/desktop/src/i18n/` 字典架构，完整覆盖应用壳、标题栏、菜单、侧栏、会话视图、输入框、审批卡片与收件箱、看板、多 Agent 对比、定时任务、Changes / Plan / Files / Artifacts / Terminal / Info 右面板、全屏审阅、命令面板、导入历史会话、转交、引导页、更新弹窗与设置全部分区。
   - 提供自动化静态检测与单测门禁，确保 `zh-CN` 与 `en` 词条键名、插值占位符 100% 一致，且渲染层 UI 组件不存在遗漏翻译的中文硬编码。
2. **无障碍全面达标（`docs/03-ui-design.md` 第 9 节）**：
   - **图标按钮语义完整**：排查全部纯图标 `<button>` 与 `<IconButton>`，确保均有随当前语言切换的 `aria-label` 与 `Tooltip`，装饰性图标均标注 `aria-hidden="true"`。
   - **键盘焦点环与导航可达性**：核验全应用焦点环统一采用 `--accent` 2px 外描边（`:focus-visible`），确认弹窗、下拉菜单、侧栏与对比列均具备清晰焦点顺序且可纯键盘操作。
   - **状态非纯色表达**：核验任务状态点、审批状态、Provider 状态、对比胜出/进行中状态均同时具备图标形状或文字/ARIA 语义区分，不仅依赖颜色。
   - **对比度校验报告**：计算并验证深浅双主题下正文与次级正文 token 的 WCAG AA 对比度（正文 ≥ 4.5:1），将完整数值对照表写入 `docs/handoff/WP-78.md`；如确有正文 token 低于 4.5:1，可最小化微调对应正文色值并记录调整前后对比度。

## 负责范围

- **i18n 核心基础设施（新增）**：
  - `apps/desktop/src/i18n/types.ts`（`Locale = "zh-CN" | "en"`、`MessageKey`、`MessageParams`）
  - `apps/desktop/src/i18n/zh-CN.ts`（简体中文完整词典）
  - `apps/desktop/src/i18n/en.ts`（英文完整词典，TypeScript 强约束 `Record<MessageKey, string>`）
  - `apps/desktop/src/i18n/index.ts`（`normalizeLocale`、`t(key, params?)`、`useI18n()` / `useT()`、`formatDateTime` / `formatRelativeTime` 本地化格式化工具）
  - `apps/desktop/src/i18n/i18n.test.ts`（词典键与 `{var}` 插值一致性检查 + 源码扫描未翻译 UI 硬编码检查 + 运行时切换与回退测试）
  - `apps/desktop/src/i18n/a11y.test.tsx`（关键页面渲染态无障碍检查：图标按钮 `aria-label`、landmark、中英文切换下 `document.documentElement.lang` 与按钮可访问名称验证）
- **设置页语言切换与持久化**：
  - `apps/desktop/src/stores/settings.ts`（同步 `document.documentElement.lang`、Mock 模式持久化 `locale`）
  - `apps/desktop/src/features/settings/GeneralSection.tsx`（启用「界面语言」下拉/分段切换 `简体中文` / `English`）
  - `apps/desktop/src/features/settings/SettingsNav.tsx`（双语搜索关键词与标签）
- **全前端 UI 文案国际化与无障碍修补**（跨 `apps/desktop/src/{app,components,features,stores}` 目录，在 `docs/handoff/WP-78.md` 中完整列出改动文件清单）：
  - `apps/desktop/src/app/*`（`AppShell.tsx`、`Titlebar.tsx`、`actions.ts`、`shortcuts.ts`、`bootstrap.ts`）
  - `apps/desktop/src/components/*`（`ui/*`、`code/*`、`markdown/*`）
  - `apps/desktop/src/features/{approvals,artifacts,board,changes,compare,composer,conversation,handoff,import-sessions,notifications,onboarding,palette,plan,schedules,settings,sidebar,terminal,updater,usage}/*`
  - `apps/desktop/src/styles/{ui.css, shell.css}`（仅在焦点环或英文文案防溢出/截断需要时做最小样式修补；`tokens.css` 仅在 WCAG AA 正文对比度实测 < 4.5:1 时允许最小化微调该文字 token 并附前后实测值）
- **既有前端测试适配**：
  - 保持默认 `locale: "zh-CN"`，确保既有全部前端 Vitest 用例零回归；同步必要的断言并补充英文态切换测试。

### 红线（不得修改）
- 不得修改任何 Rust 后端代码、契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）或 SQLite 迁移；
- 不得修改 `apps/desktop/src-tauri/capabilities/main.json` 与 `docs/STATUS.md`；
- 不得新增任何 npm / Cargo 依赖；
- 不得涉及任何 macOS 平台改动（macOS 单独留待后续在 MacBook 实施）；
- 不得破坏 `zh-CN` 默认语言下的任何现有交互与测试；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 类型安全、零依赖的 `src/i18n/` 引擎

1. **语言标识与规范化**：
   - 支持 `"zh-CN"` 与 `"en"` 两种语言（`normalizeLocale` 将 `"en"` / `"en-US"` / `"en-GB"` 等归为 `"en"`，其余回落为 `"zh-CN"`）。
   - `useSettingsStore` 在加载设置、初始化与保存 `locale` 时自动同步 `document.documentElement.lang = normalizeLocale(settings.locale)`。
2. **字典与插值设计**：
   - `zh-CN.ts` 按清晰命名空间组织扁平 key（例如 `"nav.chat"`、`"titlebar.menu.file"`、`"compare.adopt.title"`、`"settings.general.locale.label"`），全文件 `as const`。
   - `en.ts` 使用 `Record<MessageKey, string>` 严格类型标注，缺失任何 key 直接编译报错。
   - `t(key, params?)` 支持 `{param}` 占位符替换（如 `"展开其余 {count} 个会话"` ↔ `"Show {count} more sessions"`），未传参时原样保留或清晰回退，绝不抛异常。
   - 提供 `useLocale()`、`useT()` 两个轻量 React hooks（订阅 `useSettingsStore((s) => normalizeLocale(s.settings.locale))`），保证切换语言时整树组件即时无闪烁重绘；非 React 上下文（如 `actions.ts`、`shortcuts.ts`、`commands.ts`、`desktop.ts`）直接调用 `t(...)` 读取当前 store 的 `locale`。
3. **日期与相对时间本地化**：
   - 梳理 `turn-timeline.ts`（非当天日期格式）、`TaskRow.tsx`（相对时间如「刚刚 / 5 分钟前」↔ `"Just now" / "5m ago"`）、`schedules/templates.ts`（重复周期与下次运行时间）与 `ProviderUsageIndicator.tsx`（配额重置时间），根据当前 `locale` 输出自然的中/英文格式。
4. **技术术语规范**：
   - 英文态文案地道简洁（贴近 Codex / VS Code / Linear 桌面工具习惯），保留标准产品与技术术语原名：`Braid`、`Provider`、`Workspace`、`Worktree`、`Diff`、`Plan`、`Artifacts`、`Terminal`、`SSH`、`ACP`、`Git`、`JSON`、`Markdown`。
   - 注意按钮、标签页与侧栏在英文态下可能比中文略长，排查窄容器（侧栏、工具栏、对比列头部、看板卡片、弹窗按钮）避免换行错位或溢出截断（合理使用 `text-overflow: ellipsis` 与 `white-space: nowrap`）。

### 2. 设置页语言切换（`FR-SET-07`）

1. 在 `apps/desktop/src/features/settings/GeneralSection.tsx` 将原「界面语言」静态只读项替换为可交互切换控件（分段按钮或 `Select`：`简体中文` / `English`），移除过时的「多语言切换计划于 M4 支持」提示，改为说明「切换后立即生效，无需重启」。
2. 在 `apps/desktop/src/stores/settings.ts` 中，浏览器 Mock 模式的本地持久化（`PersistedMockSettings`）同步持久化 `locale`，便于 `pnpm dev:web` 下刷新验证语言记忆。
3. `SettingsNav.tsx` 与 `CommandPalette.tsx` 支持中英文双语关键词检索（即使当前界面为中文，搜 `language` / `settings` / `compare` 仍可命中；当前为英文时，搜 `语言` / `设置` / `对比` 也兼容命中）。

### 3. 自动化零遗漏静态检测（`apps/desktop/src/i18n/i18n.test.ts`）

1. **词典完整性测试**：
   - 校验 `zh-CN` 与 `en` 键集合完全一致；
   - 校验所有词条值非空；
   - 校验每对词条中的 `{placeholder}` 集合完全一致；
   - 校验 `en` 词典中除明确语言自称（`"简体中文"`）外不包含中文字符。
2. **源码硬编码中文扫描测试**：
   - 用 Node `fs` 扫描 `apps/desktop/src/{app,components,features,stores}` 下全部非测试 `.ts` / `.tsx` 文件（排除 `src/i18n/**`、`src/lib/ipc/mock/**`、`*.test.*` 以及注释行和双语搜索关键词数组等显式白名单注释行），断言**不存在遗漏抽离的 UI 中文硬编码字符串**！
   - 如有少量极特殊白名单（例如 `languageName: "简体中文"` 或中英文正则匹配规则），须在测试中集中白名单声明并注明原因，确保新增代码一旦误写中文字符串立刻被单测捕获。

### 4. 无障碍审计与修补（`docs/03-ui-design.md` §9）

1. **图标按钮与 ARIA 审查**：
   - 审查所有 `<IconButton>` 与纯图标 `<button>`，确保均有本地化的 `aria-label`（且无空字符串），并配合 `Tooltip` 或 `title`；装饰性 Lucide 图标均带 `aria-hidden="true"`。
   - 检查关键交互区域具备合理语义角色与标签（`<nav aria-label=...>`、`<main>`、`<aside>`、`<section aria-labelledby=...>`、状态播报 `role="status"` / `aria-live="polite"`）。
2. **焦点环一致性**：
   - 检查 `apps/desktop/src/styles/` 中 `:focus-visible` 样式，确保全应用按钮、输入框、选项卡、复选框、侧栏任务行、图标栏按钮与对比列交互控件聚焦时均显示清晰可见的 `2px solid var(--accent)` 外描边，且不被父级 `overflow: hidden` 裁掉。
3. **对比度实测报告**：
   - 编写纯计算函数（或在单测/脚本中）依据 `apps/desktop/src/styles/tokens.css` 真实色值计算 WCAG 2.1 相对亮度对比度，核验 Dark 与 Light 两套主题下 `--text-primary` / `--text-secondary` 在 `--bg-base` / `--bg-surface` / `--bg-elevated` 上的对比度是否均 `≥ 4.5:1`，并将完整表格写入 `docs/handoff/WP-78.md`。若某项正文对比度实测不足 `4.5:1`，最小化调亮/调暗该文字色值至达标并在 handoff 写明调整前后对比度。

## 验收标准

1. **i18n 架构与零遗漏门禁（`apps/desktop/src/i18n/i18n.test.ts`）**：
   - `zh-CN` 与 `en` 词条键名、插值占位符 100% 匹配，`en` 词条无误留中文；
   - 静态源码扫描门禁通过，所有渲染层 UI 组件零遗漏硬编码中文；
   - 切换 `locale` 后 `document.documentElement.lang` 即时更新为 `"en"` / `"zh-CN"`，重启/刷新后保持记忆。
2. **无障碍验收（`apps/desktop/src/i18n/a11y.test.tsx` + 对比度报告）**：
   - 覆盖主界面、设置页、对比页、看板页的无障碍检查：所有可见图标按钮具备非空 `aria-label`、焦点环样式存在、状态不只靠颜色区分；
   - `docs/handoff/WP-78.md` 包含完整的深浅双主题 WCAG AA 正文对比度实测表（全部正文 ≥ 4.5:1）。
3. **零回归与双语实机视觉截图**：
   - 全部既有 Vitest 测试与新增测试 100% 通过；
   - 在 `pnpm dev:web` 下切换至 **English (`en`)** 模式，使用 Edge 抓取至少 4 张验收截图保存至 `docs/handoff/assets/wp78-*.png`（深色与浅色主题均有覆盖）：
     1. 英文态主界面（左侧栏、顶部菜单、对话视图、右侧面板、输入框完整英文，无残留中文或布局溢出）；
     2. 英文态多 Agent 并排对比页（CompareView + CompareSidebar 完整英文）；
     3. 英文态 `Settings → General`（展示实时语言选择器已选 `English`）与 `Settings → Providers`（含自定义 ACP 区块）；
     4. 英文态浅色主题看板页或定时任务页（确认浅色主题下英文排版与对比度清晰无溢出）。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-78.md`。
