# WP-111：Antigravity（`agy`）实施计划与产物审阅增强

- **分支**：`wp/111-agy-plan-review`
- **工作区**：`/home/chentao/projects/Braid-wp111`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（纯前端，直接复用 WP-95 已放行的 `~/.gemini/antigravity-cli/brain/` 与 `~/.claude/plans/` 只读 `fileRead` 预览通道及既有 `Markdown` / `CodeViewer` 组件）
- **并行隔离**：与 `WP-109`、`WP-110`、`WP-112` 在全部业务源码文件 100% 零交集。

---

## 1. 背景与目标

Antigravity（`agy`）和 Claude Code 在复杂任务中最有特色的工作流是围绕 `implementation_plan.md`（实施计划）、`task.md`（任务清单）和 `walkthrough.md`（验收演练报告）的产物驱动协作。目前 Braid 的 `ArtifactsPanel` 仅将它们当作普通 Markdown 文件平铺展示，缺少计划审阅、版本对比、批注回传和一键批准实施的闭环体验。

本工作包在纯前端层增强产物发现、计划审阅与会话定位联动：

1. **专项产物识别与置顶展示（`features/artifacts/plan-artifacts.ts` + `ArtifactsPanel.tsx`）**：
   - 自动识别并归类三类核心工作流产物（兼容任意目录与 Antigravity brain 目录、大小写不敏感）：
     - **`plan`**（`implementation_plan.md`、`plan.md`、匹配 `*/plans/*.md`）
     - **`tasks`**（`task.md`、`tasks.md`）
     - **`walkthrough`**（`walkthrough.md`、`summary.md`）
   - 在 `ArtifactsPanel` 顶部新增紧凑的「计划与演练」置顶卡片区：
     - 解析 `task.md` 中的 Markdown 复选框（`- [x]` / `- [ ]`）展示实时完成进度条（如 `已完成 3 / 5`）；
     - 展示每份产物的最新修订版本号（`v1`、`v2`…）与来源时间，支持一键「定位到对应轮次」（触发会话视图滚动至该产物对应的 `lastSeq`）；
     - 当存在 `walkthrough.md` 与截图产物时，在演练预览下方聚合展示关联截图缩略图快捷栏，方便一站式验收。
2. **计划版本历史与差异对比（`plan-diff.ts`）**：
   - 按 `taskId + path` 在前端持久化/缓存每次读取到的计划文本快照（自动去重、单文件最多保留最近 10 个版本，超限时淘汰最旧版本），当 Agent 修订 `implementation_plan.md` 后重新读取时自动递增版本号（`v1 → v2 → v3`）；
   - 当版本数 ≥ 2 时，在计划预览栏提供**「查看变更」**切换按钮，使用轻量纯 TS 行级 LCS Diff 高亮展示相对上一版的增删改统计（`+N / -M`）与行级差异（颜色严格使用 `tokens.css` 的 `--diff-add-bg` / `--diff-del-bg`）。
3. **计划段落批注 + 「批准实施 / 要求修改」审阅闭环**：
   - 在实施计划预览视图中提供按段落/章节添加审阅批注的能力（可添加、编辑、删除、清空多条批注，按 `taskId + path` 记忆）；
   - 预览栏底部提供清晰的操作栏：
     - **「批准实施」**：组装明确的执行指令发送给当前空闲会话（若会话正在运行或不可直接发送，则安全填入该任务输入框草稿并给出提示，绝不强行打断）；
     - **「按批注修改计划」**（有批注时高亮）：将所有批注按章节/引用结构化汇总回传给 Agent 要求先修订计划再实施，发送成功后自动清空已提交批注（失败时完整保留批注！）；
   - 同时在会话视图（`ConversationView.tsx`）提供极轻量的顶部/吸顶计划快捷条（`PlanArtifactBanner.tsx`）：当当前会话产出过实施计划且右面板未打开产物页时，以单行紧凑胶囊提示「实施计划 `vN` · 任务进度 `X/Y` · [打开审阅]」，不挤占主阅读空间。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/features/artifacts/**`（扩展 `artifacts.ts`、`ArtifactsPanel.tsx`、`artifacts.css`、`artifacts.test.tsx`，新增 `plan-artifacts.ts`、`plan-diff.ts`、`PlanReviewToolbar.tsx`、`plan-artifacts.test.ts`）
- `apps/desktop/src/features/conversation/{PlanArtifactBanner.tsx, plan-artifact.css, ConversationView.tsx}`（`ConversationView.tsx` 仅做最小化挂载 `PlanArtifactBanner` 与监听产物跳转 `seq` 事件，严禁改动滚动跟随核心状态机与 `Ctrl+F` 搜索逻辑）
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `artifacts.plan.*` 分区词条）
- `docs/tasks/WP-111-agy-plan-review.md`、`docs/handoff/WP-111.md`

### 禁止修改的文件
- `docs/STATUS.md`、`package.json`、`pnpm-lock.yaml`、任何 Rust / 协议 / Tauri 文件
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/**`
- `apps/desktop/src/features/{changes,composer,settings,import-sessions,usage,compare,schedules}/**`
- `apps/desktop/src/features/conversation/ConversationHeader.tsx`

---

## 3. 验收标准

1. **纯逻辑单测（`plan-artifacts.test.ts`）**：
   - 准确分类 `implementation_plan.md` / `task.md` / `walkthrough.md`（含 Antigravity brain 路径与 Windows/POSIX 路径）；
   - 正确统计 Markdown checklist 完成进度（忽略代码块内的伪 checklist）；
   - 版本快照去重与递增、行级 Diff 增删统计准确、批注结构化 Markdown 汇总格式清晰。
2. **组件交互测试（`artifacts.test.tsx`）**：
   - 置顶展示计划与任务进度，点击「查看变更」展示版本差异；
   - 添加/删除计划批注并点击「按批注修改计划」回传（成功清空批注，失败保留批注）；
   - 点击「批准实施」（空闲直接发送，运行中安全写入草稿不打断）；
   - 点击「定位到对应轮次」触发跳转，Walkthrough 聚合关联截图，紧凑 `PlanArtifactBanner` 在会话页可一键打开审阅。
3. **样式、双语与无障碍**：
   - 所有新增 CSS 严格使用 `styles/tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
4. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-111.md`，在本分支提交，不推送、不合并 `main`。
