# WP-98：会话内 `Ctrl+F` 搜索（替代原生 WebView2 页内查找）

- **分支**：`wp/98-conversation-find`
- **工作区**：`d:\proj\Braid-wp98`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯前端会话搜索能力）
- **并行隔离**：与 `WP-99`（`braid-server` / CLI / MCP / `RemoteGatewaySection`）、`WP-100`（`components/code` / `changes` / `Composer` 行内评论）、`WP-101`（`stores/ui` / `app` / `features/preview`）在全部源码文件 100% 零交集；双语文件仅在 `conversation.*` 分区追加本包词条。

---

## 1. 背景与目标

当前在会话中按 `Ctrl+F` 会落入 WebView2 浏览器自带的原生页内查找，有两个明显缺陷：
1. 会话视图采用 `@tanstack/react-virtual` 虚拟滚动，屏幕外轮次未挂载在 DOM 中，原生查找会漏掉绝大部分历史消息；
2. 折叠态的过程步骤组（思考、工具调用、命令输出）在原生查找下完全不可搜索，且原生查找浮条样式与 Braid 桌面端割裂。

本工作包在会话区落地自研悬浮页内查找条 `ConversationFindBar`，彻底接管会话场景下的 `Ctrl+F` / `Cmd+F`：
- **穿透虚拟列表搜索全量已加载消息**：搜索范围覆盖当前会话 `transcript` 中所有已加载条目（用户消息、Agent 回复、思考、工具调用标题/摘要/输出、错误、提示、计划条目等），不受虚拟列表可视区限制；
- **精确命中定位与自动展开**：选中第 `i / N` 条命中时，若命中位于折叠的过程步骤组（`ActivityGroupRow`）或折叠的子步骤内，自动展开对应组/步骤，再通过虚拟列表精确滚动定位到对应行并高亮命中关键词；
- **键盘优先与无冲突**：在会话视图中按 `Ctrl+F` / `Cmd+F` 阻止 WebView2 原生查找并聚焦搜索框（已打开时全选输入框内容）；`Enter` 下一条、`Shift+Enter` 上一条、`Esc` 关闭并清理高亮；提供大小写敏感切换（`Aa`）与清晰的 `i / N` / `0 / 0` 计数；切任务时优雅保留或重置状态不串任务。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/features/conversation/find.ts`（新增：纯函数全量匹配索引构建器 `buildConversationFindMatches`、文本片段高亮拆分辅助与跨行索引映射）
- `apps/desktop/src/features/conversation/ConversationFindBar.tsx`（新增：悬浮查找条组件，含输入框、大小写切换、`i / N` 计数、上/下一个按钮、关闭按钮与完整无障碍 ARIA）
- `apps/desktop/src/features/conversation/ConversationView.tsx`（挂载 `Ctrl+F` / `Cmd+F` 拦截与 `ConversationFindBar`；将当前 query/activeMatch 透传给渲染行与折叠活动组以自动展开与高亮；复用/联动既有虚拟列表跳转，严禁破坏 WP-81 滚动恢复与 WP-93 悬浮滚动条）
- `apps/desktop/src/features/conversation/conversation.css`（新增 `.conversation-find-bar*` 与 `.conversation-find-mark` / `[data-active="true"]` 样式，严格使用 `tokens.css` 变量）
- `apps/desktop/src/features/conversation/ConversationView.test.tsx`（补充完整单测：拦截 `Ctrl+F`、`Enter`/`Shift+Enter`/`Esc`、大小写开关、命中折叠活动组自动展开、离屏虚拟项滚动定位、切任务不串状态；确保既有 WP-81/WP-93/WP-96 全部测试零回归）
- `apps/desktop/src/features/conversation/find.test.ts`（新增：匹配算法与边界情况单测，覆盖中英文、正则特殊字符、多行/多命中与折叠组索引）
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅在 `conversation.*` 分区追加 `conversation.find.*` 双语词条）
- `docs/handoff/WP-98.md`

### 严格禁止修改的文件
- `docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`、`docs/05-roadmap.md`
- 任何 Rust 文件、协议文件、依赖文件（`Cargo.*`、`package.json`、`pnpm-lock.yaml`、`packages/protocol-ts/**`）
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/styles/**`、`apps/desktop/src/components/**`、`apps/desktop/src/lib/ipc/**`
- `apps/desktop/src/features/{changes,artifacts,composer,settings,preview,board,compare,schedules,terminal,usage,sidebar,approvals}/**`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 设计细节与注意事项

1. **快捷键作用域**：
   - 在 `ConversationView`（非 `compact` 模式）挂载 `window` `keydown` 监听：当 `(event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f"` 时调用 `event.preventDefault()` 打开并聚焦查找条（若用户正在 `ReviewView` / `CodeViewer` 或打开的模态 `Dialog` 内，避免误抢焦：检测 `document.querySelector('[role="dialog"]')` 时不拦截）。
   - 同时保留 `Ctrl+K` 全局搜索不受任何影响。
2. **安全高亮方案（不破坏 Markdown 渲染）**：
   - 对纯文本内容（用户气泡、工具标题/摘要、错误、提示、思考文本）可直接渲染 `<mark className="conversation-find-mark" data-active={...}>`；
   - 对已渲染的 Markdown 容器（Agent 回复），可在当前挂载行的 DOM 文本节点中执行轻量安全的只读高亮标记（或高亮命中的行边框 + 文本高亮），确保不破坏代码块、链接、Mermaid 图表与 React 虚拟 DOM 协调（推荐使用稳定的行级 `[data-find-hit]` / `[data-find-active]` 标识 + 文本高亮清理函数，在卸载或 query 变化时无痕还原 DOM）。
3. **与 WP-81 滚动状态机协作**：
   - 用户触发查找跳转定位到历史消息时，需正确退出底部自动跟随（避免被自动滚回底部），并调用 `virtualizer.scrollToIndex(rowIndex, { align: "center" })`。
   - 查找条悬浮定位在 `.conversation-scroll-wrap` 右上角（避开右侧 `ConversationScrollbar` 热区），不挤占布局高度，不引起消息区抖动。
4. **性能**：
   - 输入防抖约 120ms（或对短会话即时计算、长会话避免阻塞输入），使用非正则字面量匹配（`indexOf`），对 5000 条 item 的长会话保持流畅，绝不因用户输入 `[(` 等正则字符报错。

---

## 4. 验收标准

1. 在会话视图按 `Ctrl+F`（或 `Cmd+F`）打开自研查找条并阻止原生查找，输入框自动获焦；`Esc` 关闭并清除高亮。
2. 搜索覆盖全量已加载轮次（含屏幕外虚拟项与折叠的过程步骤组），`Enter` / `Shift+Enter` 与上下按钮循环跳转，计数 `i / N` 准确；命中折叠活动组时自动展开并滚动定位到该行。
3. 大小写敏感切换（`Aa`）生效；输入正则元字符（如 `.*+?[]()`）与中文关键词均正常匹配不崩溃；切换任务后查找状态正确同步到新任务。
4. 全量 `pnpm check` 通过（含 `find.test.ts`、`ConversationView.test.tsx`、`i18n.test.ts`、`a11y.test.tsx`），并产出 `docs/handoff/WP-98.md`。
