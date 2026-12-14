# WP-101：右侧面板内置轻量浏览器预览（Preview）

- **分支**：`wp/101-embedded-browser-preview`
- **工作区**：`d:\proj\Braid-wp101`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯前端右侧预览面板与壳层集成）
- **并行隔离**：与 `WP-98`（`features/conversation`）、`WP-99`（`braid-server` / `RemoteGatewaySection`）、`WP-100`（`components/code` / `changes` / `Composer`）在全部源码文件 100% 零交集；双语文件仅在 `rightPanel.*` / `preview.*` 分区追加本包词条。

---

## 1. 背景与目标

参考 `t3code`、`paseo`、`Paradev` 与 `vibe-kanban` 的开发闭环体验：当 Agent 在终端或任务中启动了本地 dev server（如 `http://localhost:3000`、`http://127.0.0.1:5173`）后，开发者往往希望直接在右侧面板预览页面效果、切桌面/平板/手机视口检查响应式布局，而不必反复在桌面窗口和外部浏览器之间来回切换。

本工作包在右侧面板新增轻量 **「预览 / Preview」** 标签页：
1. **接入右面板导航（`stores/ui.ts`、`RightPanelTabs.tsx`、`AppShell.tsx`）**：
   - `RightTab` 扩展支持 `"preview"`，`RIGHT_PANEL_TABS` 收录 `"preview"`（中文「预览」、英文 `Preview`），完美复用既有窄宽 `···` 溢出收拢机制；
   - `rightPanelPayload` 支持可选 `url?: string`，便于后续（如 WP-102 `braid.json` `dev.previewUrl`）或命令面板一键打开指定预览地址。
2. **轻量浏览器工具栏与视口切换（`features/preview/**`）**：
   - **安全地址栏**：支持输入 `localhost:3000`（自动补全 `http://`）、`http://localhost:*`、`http://127.0.0.1:*`、`http://[::1]:*` 以及 `https://*`；**严格拒绝** `javascript:`、`file:`、`data:`、`vbscript:` 等危险协议并给出明确提示；
   - **导航控制**：后退、前进（基于面板内历史栈）、刷新（强制重挂载/刷新 iframe）、复制当前 URL、在外部默认浏览器打开（复用 `opener` / `window.open` 安全外开）；
   - **视口预设**：支持「自适应（100%）」「桌面（1280px）」「平板（768px）」「手机（390px）」四档切换（超出面板宽时自动等比缩放或优雅横向滚动，展示当前逻辑宽度标尺）；
   - **自动发现本任务本地服务地址**：从当前任务的 `transcript`（命令工具输出与 Agent 回复文本）中纯前端扫描提取本地开发地址（`http://localhost:<port>` / `http://127.0.0.1:<port>`，自动去重、排除非服务链接），在空态与地址栏旁以快捷芯片展示，点击一键预览；
   - **每任务/项目 URL 记忆**：按 `taskId` / `workspaceId` 轻量记忆上次预览地址（内存 + `localStorage`），切回任务不丢预览上下文；
   - **防嵌入站点清晰降级提示**：针对设置了 `X-Frame-Options: DENY` 或 `CSP frame-ancestors` 的外部网站，在工具栏下方提供轻提示条与「在外部浏览器打开」按钮，避免用户误以为卡白屏。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **预览面板模块（新增，本包独占）**：
  - `apps/desktop/src/features/preview/url.ts`（新增：安全 URL 规范化与协议白名单校验、从 transcript 提取本地 `localhost`/`127.0.0.1` 服务 URL 的纯函数）
  - `apps/desktop/src/features/preview/PreviewPanel.tsx`（新增：工具栏、视口切换、历史栈、`iframe` 沙箱与空态/快捷本地地址芯片）
  - `apps/desktop/src/features/preview/preview.css`（严格使用 `tokens.css` token）
  - `apps/desktop/src/features/preview/index.ts`
  - `apps/desktop/src/features/preview/preview.test.tsx`（新增：URL 协议安全校验、自动补全 `http://localhost:...`、transcript 本地端口提取去重、历史栈前进后退、视口切换、外部打开与空态全覆盖测试）
- **壳层与右面板路由（本包独占）**：
  - `apps/desktop/src/stores/ui.ts`（扩展 `RightTab` 含 `"preview"` 与 `RightPanelPayload` 含可选 `url?: string`）
  - `apps/desktop/src/app/RightPanelTabs.tsx` & `apps/desktop/src/app/RightPanelTabs.test.tsx`（注册 `"preview"` 标签与测试宽度表）
  - `apps/desktop/src/app/AppShell.tsx`（懒加载挂载 `PreviewPanel`）
  - `apps/desktop/src/app/commands.ts`（如适切可增加命令面板「打开浏览器预览」快捷命令）
  - `apps/desktop/src/App.test.tsx`（如有右面板 tab 列表断言同步更新）
- **双语与无障碍测试（本包独占）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`（仅改/追加 `rightPanel.tab.preview` 与 `preview.*` 分区）
  - `apps/desktop/src/i18n/a11y.test.tsx`（同步验证预览面板中英文无障碍）
- **交接文档**：
  - `docs/handoff/WP-101.md`

### 严格禁止修改的文件
- `docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`、`docs/05-roadmap.md`
- 任何 Rust 文件、协议文件、依赖文件（`Cargo.*`、`package.json`、`pnpm-lock.yaml`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`、`apps/desktop/src-tauri/**`）
- `apps/desktop/src/styles/**`、`apps/desktop/src/components/**`、`apps/desktop/src/stores/{settings,tasks,transcript,schedules,compare}.ts`
- `apps/desktop/src/features/{conversation,changes,artifacts,composer,settings,board,compare,schedules,terminal,usage,sidebar,approvals}/**`

---

## 3. 安全与兼容性要求

1. **严格协议白名单与 `iframe` 沙箱**：
   - `normalizePreviewUrl(raw)` 仅允许 `http:`（建议允许 `localhost` / `127.0.0.1` / `[::1]` 及常规局域网/公网 `http`/`https`，优先对无协议的 `localhost:xxxx` / `127.0.0.1:xxxx` 自动补 `http://`，其他域名补 `https://`），**绝对拒绝** `javascript:`、`file:`、`data:`、`blob:`、`vbscript:`、`tauri:`、`asset:` 等协议。
   - `<iframe>` 设置合理的 `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"` 与 `referrerPolicy="no-referrer"`，确保不提升父窗口权限。
2. **外部打开复用安全通道**：
   - 在 Tauri 环境下复用已授权的 `opener`（`capabilities/main.json` 已放行 `http://*` 与 `https://*`），浏览器 Mock 环境下回落至 `window.open(url, "_blank", "noopener,noreferrer")`。
3. **不破坏既有右面板溢出逻辑**：
   - `RIGHT_PANEL_TABS` 增加 `"preview"` 后，确保 `RightPanelTabs.test.tsx` 溢出计算与中英文渲染全绿。

---

## 4. 验收标准

1. `preview.test.tsx` 全面覆盖：安全 URL 校验（放行 `localhost`/`127.0.0.1`/`https`，拒绝 `javascript:`/`file:`/`data:`）、自动补全、transcript 本地地址提取去重、历史栈前进/后退/刷新、四档视口切换、按任务记忆 URL 与外部浏览器打开。
2. 在 `AppShell` 右面板中可切换至「预览 / Preview」标签（含窄宽 `···` 溢出收拢与双语切换），`RightPanelTabs.test.tsx`、`App.test.tsx` 与 `a11y.test.tsx` 全绿。
3. 全量 `pnpm check` 通过，并产出 `docs/handoff/WP-101.md`。
