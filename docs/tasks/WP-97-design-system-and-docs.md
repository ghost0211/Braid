# WP-97：设计系统 Token、对比度修正、公共组件收敛与架构/设计文档同步

- **分支**：`wp/97-design-system-and-docs`
- **工作区**：`d:\proj\Braid-wp97`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯样式系统、基础 UI 组件、Compare/Schedules/Terminal 收敛与文档同步）
- **并行隔离**：与 `WP-95`（Rust/`changes`/`artifacts`/`usage`/`settings`）和 `WP-96`（`app/**`、`approvals`/`sidebar`/`conversation`/`composer`/`board`）在全部业务代码文件 100% 零交集；双语文件仅改/追加 `compare.*`/`schedules.*`/`terminal.*` 分区（如有需要）。

---

## 1. 背景与目标

针对审阅报告中指出的设计系统碎片化、浅色模式可读性偏低、组件复制粘贴、自绘列表无障碍缺失以及设计文档长期失同步的问题，一次性完成系统性收敛：

1. **设计 Token 补全与对比度达标（`apps/desktop/src/styles/tokens.css`）**：
   - 建立统一字号阶梯 token（`--text-xs` 11px、`--text-sm` 12px、`--text-base` 13px、`--text-md` 14px、`--text-lg` 16px、`--text-xl` 18px、`--text-2xl` 22px）、控件高度 token（`--control-h-sm: 26px`、`--control-h-md: 32px`、`--control-h-lg: 36px`）与胶囊圆角 token（`--radius-pill: 999px`）。
   - **修正对比度不足**：调优深浅双主题的 `--text-tertiary` 以及浅色主题审批胶囊文字对比度，确保在深/浅主背景上均达到 WCAG AA >= 4.5:1 可读性红线（不再出现浅色主题 2.85 / 2.87 灰字偏淡问题）。
   - **完善 `prefers-reduced-motion`**：在 `global.css` / `tokens.css` / `shell.css` 中收拢动画时长到 `--duration-*` token，确保开启减弱动画偏好时 spinner 与过渡动画均正确降级。
   - **清理 `shell.css` 无效 `<720px` 死断点**，按桌面窗口最小宽度 `720px` 对齐合理断点阶梯（如 `960px` / `1180px` / `1440px`），并逐步在 `shell.css`、`global.css` 及本包负责的样式中消费新 token。
2. **共享基础组件收敛（`apps/desktop/src/components/ui/**`）**：
   - 抽出共享 `<SecondarySidebar />` 组件（含头部标题区、搜索框、空状态与滚动列表骨架及配套样式），替换 `CompareSidebar` 与 `ScheduleSidebar` 中逐字重复的二级侧栏结构与 CSS。
   - 增强 `<Dialog />`（保持 100% 向后兼容既有调用方）：增加 `size?: "sm" | "md" | "lg"` 档位支持与 `<DialogFooter />` 统一底栏间距，并在 `ScheduleFormDialog` 等本包弹窗中率先落地。
3. **Compare / Schedules / Terminal 组件质量与无障碍补全**：
   - `ScheduleFormDialog.tsx` 与 `CompareLauncher.tsx` / `CompareView.tsx`：将原生 `<select>` 替换为组件库 `<Select />`（确保键盘操作、样式与单测一致）。
   - `TerminalPanel.tsx` 与 `CompareColumn.tsx`：为自绘 tab 与列表补齐方向键导航（Left/Right 或 Up/Down + Home/End）以及 `aria-controls`、`aria-selected` 无障碍属性，补充单测覆盖。
4. **同步过时的权威文档（不碰 `docs/STATUS.md`！）**：
   - 重写/更新 [docs/03-ui-design.md](file:///D:/proj/Braid/docs/03-ui-design.md)：同步当前真实页面清单（含看板、对比、定时任务、用量周期台账、远控与移动端、导入历史会话）、最新设计 token（颜色、字号、高度、圆角、对比度红线）、公共组件使用规范（Dialog Footer、SecondarySidebar、Select）与中文/英文术语对照表，作为后续 UI 迭代的可信基线。
   - 同步更新 [docs/02-architecture.md](file:///D:/proj/Braid/docs/02-architecture.md) 中的 `Settings` 结构说明，使其完整涵盖当前全部 23 个全局设置字段及真实类型/默认值（对齐 `crates/braid-protocol/src/ipc.rs`）。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **设计 Token 与全局样式（本包独占）**：
  - `apps/desktop/src/styles/{tokens.css, global.css, shell.css}`
- **基础 UI 组件库（本包独占）**：
  - `apps/desktop/src/components/ui/**`（`overlays.tsx`、`controls.tsx`、新增 `SecondarySidebar.tsx` + `SecondarySidebar.css`、`index.ts`、对应单测）
- **Compare / Schedules / Terminal 模块（本包独占）**：
  - `apps/desktop/src/features/compare/**`
  - `apps/desktop/src/features/schedules/**`
  - `apps/desktop/src/features/terminal/**`
- **双语词条（仅本包专属分区，按需最小改动）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅改 `compare.*`/`schedules.*`/`terminal.*` 分区）
- **规范文档与交接（本包独占）**：
  - `docs/03-ui-design.md`
  - `docs/02-architecture.md`（仅更新 Settings 字段清单等已失同步小节，不改契约变更流程）
  - `docs/handoff/WP-97.md`

### 严格禁止修改的文件
- `docs/STATUS.md`（由合并者统一更新）
- 任何 Rust 文件（`crates/**`、`apps/desktop/src-tauri/**`）、协议与依赖文件（`packages/protocol-ts/**`、`docs/contracts/**`、`Cargo.*`、`package.json`、`pnpm-lock.yaml`）、`apps/android/**`
- `apps/desktop/src/app/**`、`apps/desktop/src/App.test.tsx`、`apps/desktop/src/stores/**`、`apps/desktop/src/lib/ipc/**`
- `apps/desktop/src/features/{changes,artifacts,usage,settings,approvals,sidebar,conversation,composer,board}/**`
- `apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 验收标准

1. **Token 与对比度**：`tokens.css` 新增字号、控件高度与胶囊圆角 token；计算验证深浅双主题 `--text-tertiary` 及浅色审批胶囊对比度均 >= 4.5:1（在 `WP-97.md` 给出精确色值与对比度核算）；`prefers-reduced-motion` 覆盖 spinner 与过渡动画。
2. **组件收敛**：`<SecondarySidebar />` 抽离完成并被 `CompareSidebar` 与 `ScheduleSidebar` 复用（原重复侧栏 CSS 大幅消除）；`<Dialog />` 支持 `size` 与 `<DialogFooter />` 且不破坏任何既有测试；`ScheduleFormDialog` 与 `Compare` 原生 `<select>` 替换为组件库 `<Select />`。
3. **键盘无障碍**：`TerminalPanel` 与 `CompareColumn` 自绘 tab 支持方向键导航及 `aria-controls`，新增单测通过。
4. **文档同步**：`docs/03-ui-design.md` 与 `docs/02-architecture.md` 的 Settings 字段清单与当前代码 100% 对齐。
5. **全量门禁**：`pnpm check` 全部通过（含 `compare.test.tsx`、`schedules.test.tsx`、`terminal.test.tsx`、`overlays.test.tsx`、`i18n.test.ts`、`a11y.test.tsx`），并产出 `docs/handoff/WP-97.md`。
