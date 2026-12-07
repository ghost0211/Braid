# WP-58：会话过程步骤默认折叠与「会话信息密度」设置

| 字段 | 值 |
|---|---|
| 编号 | WP-58 |
| 波次 | W6-D（与 WP-54 / WP-55 / WP-56 / WP-57 并行） |
| 依赖 | WP-16、WP-21、WP-36、WP-53（已合并） |
| 目标分支 | `wp/58-conversation-activity-density` |
| 协议变更 | 兼容追加 `ConversationDensity` 枚举与 `Settings.conversation_density`（缺省 `Compact`），无破坏性变更 |

## 1. 背景与目标
真机运行长研发任务时，单轮对话往往产生几十条中间过程记录（思考过程、读取/搜索文件、修改文件、执行命令、MCP 工具调用等）。目前 `rows.ts` 仅合并连续 3 条以上的只读/搜索工具，其余每次工具调用、修改文件、执行命令与思考都作为独立行全部铺开在聊天流里，导致主对话被过程流水账淹没，查看 Agent 正式结论需要大幅滚动。

本工作包目标：
1. 默认将对话流中的中间过程步骤（调用工具、读取/搜索、修改文件、执行命令、思考过程等）**聚合折叠为精炼的 1 行过程摘要**，点击原地展开/收起，待审批与报错始终直接露出。
2. 在「设置 → 外观」中新增**会话信息密度**三档设置（**精简（默认）** / **标准** / **详细**），持久化至 SQLite `Settings` 并实时生效。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 协议与绑定：
  - `crates/braid-protocol/src/ipc.rs`（仅新增 `ConversationDensity` 枚举并在 `Settings` 末尾追加 `conversation_density`；严禁改动 `ProviderConfig`、`ExternalSessionInfo`、`ImportExternalSessionInput`）
  - `crates/braid-protocol/src/bin/export-types.rs`（导出 `ConversationDensity`）
  - `crates/braid-protocol/src/lib.rs`（re-export `ConversationDensity`）
  - `packages/protocol-ts/src/generated/{ConversationDensity.ts, Settings.ts, index.ts}`（通过 `pnpm gen:types` 同步）
  - `docs/contracts/CHANGELOG.md`（追加兼容变更说明）
- 存储默认值：
  - `crates/braid-store/src/settings.rs`（`Settings` 默认 `conversation_density: ConversationDensity::Compact` 及旧库缺省字段兼容单测）
- 前端设置、状态与会话流：
  - `apps/desktop/src/lib/ipc/mock/seed.ts`（`seed.settings` 补齐 `conversationDensity: "compact"`）
  - `apps/desktop/src/stores/settings.ts`（默认 `conversationDensity: "compact"`，如需要可提供便捷 setter）
  - `apps/desktop/src/features/settings/AppearanceSection.tsx`（新增「会话信息密度」三档单选卡）
  - `apps/desktop/src/features/settings/SettingsNav.tsx`（仅为「外观」分类关键词追加「信息密度」「折叠」「工具」，不改布局结构）
  - `apps/desktop/src/features/conversation/rows.ts`（按 `ConversationDensity` 生成过程折叠组与行结构）
  - `apps/desktop/src/features/conversation/ConversationView.tsx`（新增可折叠过程摘要组 `ActivityGroupRow`，并在 `detailed` 模式下支持默认展开思考/工具/命令详情；确保虚拟滚动展开/收起动态测高精准）
  - `apps/desktop/src/features/conversation/conversation.css`（过程摘要组折叠/展开视觉样式，浅/深双主题严格使用 `tokens.css` 变量）
  - `apps/desktop/src/features/conversation/ConversationView.test.ts`（可补充组件级 `.test.tsx` 验证三档密度切换、默认折叠、点击展开与审批/报错永不折叠）

### 并行隔离红线（WP-54 / WP-55 / WP-56 / WP-57 正在并行开发）
- 严禁修改 `Cargo.toml`、`apps/desktop/src-tauri/**`、`crates/braid-core/**`、`crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`apps/desktop/src/components/ui/**`、`apps/desktop/src/styles/ui.css`、`apps/desktop/src/features/{sidebar/**, composer/**, changes/**, usage/**, import-sessions/**}`、`apps/desktop/src/features/settings/{GeneralSection.tsx, ProvidersSection.tsx, SshHostsSection.tsx, provider-meta.ts, settings.css}`、`apps/desktop/src/stores/providers.ts`、`apps/desktop/src/app/**` 与 `docs/STATUS.md`。
- 注意：WP-54 也在编辑 `Settings`（`close_to_tray`）、`crates/braid-store/src/settings.rs`、`stores/settings.ts` 与 `mock/seed.ts`，本任务请仅做最小字段追加，不重排原有字段，以便后续零摩擦合并。

## 3. 详细需求

### 3.1 协议与持久化：`ConversationDensity`
- `crates/braid-protocol/src/ipc.rs` 新增枚举：
  ```rust
  /// Controls default collapsing and verbosity of intermediate agent steps in conversation view.
  #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
  #[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
  pub enum ConversationDensity {
      /// Collapse consecutive thinking, tool, file-edit, and command steps into one summary row (default).
      #[default]
      Compact,
      /// Show each step as a single-line summary row with details collapsed until clicked.
      Balanced,
      /// Show every step individually and expand thinking, tool inputs, and command outputs by default.
      Detailed,
  }
  ```
- `Settings` 追加：
  ```rust
  #[serde(default)]
  pub conversation_density: ConversationDensity,
  ```
- 存量 SQLite 配置缺失 `conversationDensity` 时自动反序列化为 `"compact"`（默认折叠）。

### 3.2 三档「会话信息密度」在 `rows.ts` 与 `ConversationView.tsx` 的精确行为

| 项目类型 | `compact` 精简（默认） | `balanced` 标准 | `detailed` 详细 |
|---|---|---|---|
| 用户消息 (`user`) / Agent 正式回复 (`agent`) | 直接展开展示 | 直接展开展示 | 直接展开展示 |
| **待审批卡片** (`permission` 未处理) / 错误卡片 (`error`) / 系统提示 (`notice`) / 轮次分隔 (`turnSeparator`) | **始终直接展示，绝不折叠** | 始终直接展示 | 始终直接展示 |
| 思考 (`reasoning`)、工具调用 (`tool`: 读/搜/编辑/删除/移动/执行命令/获取/MCP/其他)、文件改动 (`file`)、计划 (`plan`)、已处理审批 (`permission` 已解决) | **连续项自动聚合成 1 个默认折叠的「过程步骤组」(`activityGroup`)**，点击整行原地展开内部全部步骤（展开后单条工具/思考仍可再点开看输入输出或跳 Diff） | 逐条展示单行紧凑摘要（保留连续 3+ 同类已完成只读/搜索工具合并），单条详情默认折叠，点击单条展开 | 不做合并分组，逐条展示全部步骤，且思考正文、工具输入与终端输出/Diff **默认展开**（仍允许用户手动点击某条收起） |

- **过程步骤组（`ActivityGroupRow`）的视觉与交互要求**：
  - **折叠态摘要文案清晰有信息量**（不模糊写成干巴巴的「已折叠」）：
    - 统计组内分类计数并按优先级展示非零项：例如 `已执行 14 步 · 思考 2 · 读取 7 · 编辑 2 · 命令 3`（单条项时如仅 1 条命令或 1 次编辑，简洁呈现 `执行命令 · git status` / `修改文件 · src/app.ts` 或 `已执行 1 步 · 命令 1`，同样默认折叠详情，点击展开）。
    - **进行中态**：若组内存在正在流式输出的 `reasoning`（`streaming === true`）或 `inProgress`/`pending` 的 `tool`，头部图标改为轻柔旋转指示器，摘要显示当前正在进行的最新步骤（如 `正在执行（共 6 步）· 运行 cargo test...` 或 `思考中…（共 4 步）`），点击即可实时展开查看所有进行中与已完成步骤，展开状态在流式追加新步骤时**必须稳定保持**（key 基于该组首个 item 的稳定 `id`，不随组尾新增 item 而重置展开态！）。
  - **展开态**：
    - 展开后在清爽的左竖线/浅缩进容器内按顺序渲染组内每一步（复既有的 `ReasoningRow`、`ToolRow`、`FileChangeRow`、`PlanRow`、`PermissionRow`），每条文件链接点击仍可打开右侧 Files/Changes 面板或 Ctrl+点击外部编辑器。
    - 展开态头部支持再次点击一键收起整组。
  - **虚拟滚动测高**：展开/收起过程组或切换 `conversationDensity` 时，`useVirtualizer` 正确重新测量元素高度（注意不要出现卡片重叠或底部跳动）。
  - **单条状态保持**：在 `detailed` 模式下，`ReasoningRow` 与 `ToolRow`（含终端输出）初始展开态为 `true`，但用户仍可点击单条收起；当全局设置从 `compact` / `balanced` / `detailed` 切换时，当前会话页面立即响应更新。

### 3.3 「设置 → 外观」新增「会话信息密度」设置项（`AppearanceSection.tsx`）
- 在 `AppearanceSection.tsx` 中，保留现有「界面密度」（改称或副标题清晰标注「调整侧栏任务行高与列表项间距」），紧邻其下新增「会话信息密度」三档分段单选卡（复用现有 `.settings-segmented` 风格）：
  - **精简（默认）**：默认折叠工具调用、文件改动、命令执行与思考过程为单行摘要，点击展开。
  - **标准**：逐条展示每步单行摘要，点击单条展开输入输出详情。
  - **详细**：逐条展示全部步骤并默认展开思考与命令输出，适合排错审查。
- 切换后立即持久化到 SQLite，切回会话页立刻按新密度渲染。

### 3.4 顺手清理会话流两处视觉瑕疵（`ConversationView.tsx` + `conversation.css`）
- **移除突兀的蓝色块状流式光标（`.conversation-stream-caret`）**：原先放在 `<Markdown>` 外部的 `6×14px` 闪烁蓝色竖块会被块级段落挤到下一行最左侧，视觉突兀且易误解为渲染故障。移除该可见蓝色方块光标（可仅保留 `<span className="sr-only" role="status">正在输出</span>` 供无障碍播报），使流式文字干净平滑输出。
- **修复悬浮复制工具栏遮挡正文**：原先 `.conversation-message-actions` 使用 `position: absolute; top: -2px; right: 0;` 会直接盖住 Agent 回复第一行右侧文字。将其改为消息底部的轻量工具条（或放在消息下方左对齐行，不覆盖正文区域，流式输出中隐藏、输出完成或悬浮时轻量呈现）。

## 4. 验收标准
1. 契约 `ConversationDensity` 与 `Settings.conversation_density`（缺省 `Compact`）兼容追加并通过 `pnpm gen:types` 同步；`braid-store` 单测覆盖旧配置缺失该字段反序列化为 `Compact`。
2. `rows.ts` 与会话组件单测覆盖：
   - `compact` 模式下，连续的思考、读/搜/编辑/命令工具、文件改动、已处理审批自动折叠为 1 个默认收起的 `activityGroup`，且流式追加新步骤时不丢失用户已点击的展开状态；
   - 未处理的待审批卡片（`permission`）与错误卡片（`error`）在三档模式下均直接展示、绝不折叠；
   - `balanced` 模式保持逐条单行摘要 + 连续 3+ 同类只读/搜索合并；
   - `detailed` 模式不合并且默认展开思考与工具详情。
3. 设置页「外观」可切换「会话信息密度」三档并持久化，切换后会话视图即时响应。
4. `pnpm check` 全绿，保存至少 3 张验收截图到 `docs/handoff/assets/wp58-*.png`（默认精简折叠态会话流、点击展开过程步骤组后的效果、设置页「外观」会话信息密度选项）。
5. 写交接文档 `docs/handoff/WP-58.md`，列出完整验收证据与遗留问题。
