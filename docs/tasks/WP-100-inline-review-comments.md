# WP-100：Diff 与文件行内评论（汇总后一键发给 Agent 返工）

- **分支**：`wp/100-inline-review-comments`
- **工作区**：`d:\proj\Braid-wp100`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯前端审阅批注闭环）
- **并行隔离**：与 `WP-98`（`features/conversation`）、`WP-99`（`braid-server` / `RemoteGatewaySection`）、`WP-101`（`stores/ui` / `app` / `features/preview`）在全部源码文件 100% 零交集；双语文件仅在 `changes.*` / `composer.*` 分区追加本包词条。

---

## 1. 背景与目标

参考 `t3code`、`vibe-kanban` 等工具的核心审阅体验：当前 Braid 的 `ChangesPanel`、`ReviewView` 与 `FilesPanel` 仅支持只读浏览改动，发现多处代码问题时需手工记下文件路径和行号再回输入框拼长文。本工作包打通「阅读代码 → 行内留批注 → 汇总挂载到输入框 → 一键发给 Agent 返工」的轻量闭环：

1. **行内批注交互（`DiffViewer` & `CodeViewer`）**：
   - 在 `DiffViewer`（unified 与 split 双模式）与 `CodeViewer`（`FilesPanel` 只读代码视图）中支持点击行号槽或选中行范围触发「添加行内批注」；
   - 弹出轻量内联批注表单（显示目标文件与行号范围如 `src/auth.ts:L42-L48`，输入修改意见，支持 `Ctrl+Enter` 保存、`Esc` 取消）；
   - 已有批注在对应文件视图中展示清晰标记/数量，并支持编辑与删除。
2. **按任务持久化的批注 Store（`stores/review-comments.ts`）**：
   - 按 `taskId` 存储待发送的审阅批注列表（`id`、`taskId`、`filePath`、`startLine`、`endLine`、`side: "old" | "new" | "file"`、`snippet`、`body`、`createdAt`），支持刷新/切任务保留、按文件统计数量、单条编辑/删除与清空；
   - 提供纯函数 `formatReviewCommentsForPrompt(comments)`：按文件分组格式化为结构清晰、Agent 极易精准定位修改的 Markdown 审阅块（含文件路径、行号范围、截取的代码片段与批注正文）。
3. **输入框批注托盘与一键回传（`ReviewCommentsTray` + `Composer`）**：
   - 当当前任务存在待发送批注时，在 `Composer.tsx` 上方展示紧凑可折叠的批注托盘（如「3 条代码批注 · 涉及 2 个文件」），展开可预览/编辑/删除各条批注，或一键清空；
   - 用户可直接点击「发送批注给 Agent」（即使输入框未额外打字也允许提交！）或补充总体说明后按正常发送：自动把结构化批注拼入消息发送给当前任务，并在发送成功后自动清空该任务已发送的待处理批注；
   - 在 `ReviewView` 全屏审阅顶栏同样展示当前待发批注计数与「带着 N 条批注返回发送」快捷按钮。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **批注 Store（新增，本包独占）**：
  - `apps/desktop/src/stores/review-comments.ts`
  - `apps/desktop/src/stores/review-comments.test.ts`
- **代码与 Diff 查看器（本包独占）**：
  - `apps/desktop/src/components/code/{DiffViewer.tsx, CodeViewer.tsx, code.css, code.test.tsx, index.ts}`（保持原有 props 100% 向后兼容，行内批注回调均为可选 props）
- **Changes / Review / Files 面板（本包独占）**：
  - `apps/desktop/src/features/changes/{ChangesPanel.tsx, FilesPanel.tsx, ReviewView.tsx, changes.css, panels.test.tsx}`
  - `apps/desktop/src/features/changes/review/{ReviewFileTree.tsx, review.css, review.test.tsx}`
  - 可新增 `apps/desktop/src/features/changes/InlineCommentBar.tsx`（共享行内批注弹层/编辑器）
- **输入框批注托盘（本包独占）**：
  - `apps/desktop/src/features/composer/ReviewCommentsTray.tsx`（新增：待发代码批注紧凑托盘）
  - `apps/desktop/src/features/composer/{Composer.tsx, composer.css, composer.test.tsx}`（挂载 `ReviewCommentsTray` 并在提交时拼接格式化批注，发送后清空；严禁改动 `NewTaskView.tsx` 与 `BranchPicker.tsx`）
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅在 `changes.*` / `composer.*` 分区追加本包词条）
- **交接文档**：
  - `docs/handoff/WP-100.md`

### 严格禁止修改的文件
- `docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`、`docs/05-roadmap.md`
- 任何 Rust 文件、协议文件、依赖文件（`Cargo.*`、`package.json`、`pnpm-lock.yaml`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`）
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/{ui,settings,tasks,transcript,schedules,compare}.ts`、`apps/desktop/src/styles/**`、`apps/desktop/src/components/ui/**`
- `apps/desktop/src/features/{conversation,settings,preview,board,compare,schedules,terminal,usage,sidebar,approvals,artifacts}/**`
- `apps/desktop/src/features/composer/{NewTaskView.tsx, BranchPicker.tsx}`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 设计与实现注意

1. **CodeMirror 6 稳定性与大文件性能**：
   - `DiffViewer` 有 10,000 行大 Diff < 500ms 的既有性能测试（`code.test.tsx`），添加批注 gutter / 点击事件监听时不得降低大文件渲染性能；
   - 保持 `DiffViewer` / `CodeViewer` 对未传批注回调的调用方（如 `CompareView`）零视觉侵入、零回归。
2. **行号提取清晰**：
   - 支持单行点击（如点击行号或选区后点「批注 L42」）与多行框选（自动抓取选区起止行与代码片段，超过 20 行适度截断避免消息过长）。
   - 同时保留每个文件下的批注列表折叠展示，方便在窄右面板中快速核对和修改。
3. **无障碍与样式**：
   - 所有颜色、圆角、字号严格复用 `styles/tokens.css` 变量；所有图标按钮带清晰 `aria-label`。

---

## 4. 验收标准

1. `stores/review-comments.test.ts` 验证增删改、按任务隔离、按文件计数与 `formatReviewCommentsForPrompt` 格式化输出。
2. `code.test.tsx`、`panels.test.tsx` 与 `review.test.tsx` 覆盖在 `DiffViewer`（unified/split）、`FilesPanel`（`CodeViewer`）与 `ReviewView` 中添加、编辑、删除行内批注及文件树批注计数徽标，且万行 Diff 性能测试仍 < 500ms。
3. `composer.test.tsx` 覆盖有待发批注时 `ReviewCommentsTray` 展示、支持仅发送批注（无额外正文）与附带正文发送，发送时向 `taskPrompt` 提交含文件路径/行号/代码片段的结构化批注并在发送成功后清空托盘。
4. 全量 `pnpm check` 通过（含 `i18n.test.ts`、`a11y.test.tsx`），并产出 `docs/handoff/WP-100.md`。
