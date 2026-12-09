# WP-74 侧栏无项目会话专区、快捷主题切换与新建会话默认配置

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.3 体验打磨 |
| 类型 | 契约 + Rust（轻量持久化）+ 前端 |
| 依赖 | `main`（含 WP-59 多选、WP-60 折叠态记忆、WP-62 空项目展示、WP-73 Providers 更新管理） |
| 契约变更 | 兼容追加 `v1.16`（`Settings` 末尾追加可缺省字段 `defaultModel`、`defaultEffort`，零 SQLite 迁移；同步更新 `docs/contracts/CHANGELOG.md`、`crates/braid-protocol`、`packages/protocol-ts`、`crates/braid-store`、`apps/desktop/src/lib/ipc/mock*`） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/74-sidebar-scratch-section` |
| Worktree | `d:\proj\Braid-wp74` |

## 背景与目标

本工作包一并收口 `v0.1.3` 发版前 3 项高频桌面端体验优化：

1. **侧栏无项目会话专区下沉与折叠展开**：
   - 移除「新建任务」下方、「项目」上方的无项目会话区块，让「项目」列表紧跟顶部「新聊天 / 新建任务」。
   - 在**所有项目最下方**设立独立的「无项目会话」专区，支持**整体折叠/展开**（持久化折叠态）。
   - 展开时**默认仅显示最近的 5 个会话**（按 `updatedAt` 倒序），超出部分折叠，点击底部按钮可完全展开全部（并支持再次收起）。
2. **左侧图标栏主题快捷切换按钮**：
   - 在最左侧 48px 图标栏底部「账号额度」图标正上方新增主题切换快捷按钮，一键在深色/浅色主题间切换并实时持久化。
3. **设置页新建会话默认 Agent / 模型 / 思考档位**：
   - 在 `设置 → 通用` 补齐新建会话默认使用的 Agent、模型与思考档位三级配置，持久化到 `Settings`，并在新建会话页（`NewTaskView`）自动套用。

## 负责范围

- **契约与设置持久化（兼容追加 v1.16，零 SQLite 迁移）**：
  - `docs/contracts/CHANGELOG.md`（追加 `v1.16` 兼容条目）
  - `crates/braid-protocol/src/ipc.rs`（`Settings` 末尾追加 `default_model`、`default_effort`）及对应单测
  - `packages/protocol-ts/src/generated/Settings.ts`（运行生成脚本同步输出）
  - `crates/braid-store/src/settings.rs`（`defaults()` 补齐新字段及旧库向后兼容单测）
  - `crates/braid-core/src/lifecycle.rs`（测试构造补齐新字段）
  - `apps/desktop/src/lib/ipc/mock.ts` / `apps/desktop/src/lib/ipc/mock/seed.ts`（默认 `Settings` 补齐 `defaultModel: null, defaultEffort: null`）
- **左侧栏无项目会话专区**：
  - `apps/desktop/src/features/sidebar/task-groups.ts`
  - `apps/desktop/src/features/sidebar/Sidebar.tsx`
  - `apps/desktop/src/features/sidebar/SidebarMultiSelect.test.tsx`（或新增 `SidebarScratchSection.test.tsx`）
  - `apps/desktop/src/styles/shell.css`
- **左侧图标栏主题快捷切换**：
  - `apps/desktop/src/app/AppShell.tsx`
  - `apps/desktop/src/App.test.tsx`（或新增对应单测）
- **设置页默认 Agent / 模型 / 思考档位与新建会话自动套用**：
  - `apps/desktop/src/stores/settings.ts`
  - `apps/desktop/src/features/settings/GeneralSection.tsx`
  - `apps/desktop/src/features/settings/SettingsNav.tsx`（补充搜索关键词：默认模型、思考档位）
  - `apps/desktop/src/features/settings/SettingsView.test.tsx`
  - `apps/desktop/src/features/composer/NewTaskView.tsx`
  - `apps/desktop/src/features/composer/composer.test.tsx`

### 红线（不得修改）
- 不得破坏性改动既有 `Settings` 字段或任何既有 IPC 命令签名；
- 不得新增 SQLite migration（`SettingsRepository` 为按 key-value 读写 JSON，旧库缺键自动回填默认值）；
- 不得修改 `apps/desktop/src-tauri/capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色与圆角只使用 `apps/desktop/src/styles/tokens.css` 已有 token；零新增 npm / Cargo 依赖；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 侧栏无项目会话专区下沉与折叠展开

1. **分组顺序同步（`apps/desktop/src/features/sidebar/task-groups.ts`）**：
   - 将 `scratch` 分组的 `label` 更新为 `"无项目会话"`。
   - 将 `scratch` 分组移至 `groupTasks` 返回数组的最后（位于 `byWorkspace` 与 `unassigned` 之后）：
     ```ts
     return [
       ...(pinned.tasks.length > 0 ? [pinned] : []),
       ...byWorkspace.values(),
       ...(unassigned.tasks.length > 0 ? [unassigned] : []),
       ...(scratch.tasks.length > 0 ? [scratch] : []),
     ];
     ```
     确保侧栏渲染顺序、多选顺序以及 `apps/desktop/src/app/shortcuts.ts` 的 `Alt+Up/Down` 切换顺序保持一致；任务保持按 `b.updatedAt - a.updatedAt` 倒序排列。
2. **专区布局与交互（`apps/desktop/src/features/sidebar/Sidebar.tsx`）**：
   - 定义常量 `const SCRATCH_DEFAULT_VISIBLE = 5;`。
   - 删除原位于「新建任务」下方、「项目」上方的 `{scratchGroup && ...}` 块；改为在所有 `projectGroups` 最下方渲染「无项目会话」专区（无无项目会话时不渲染）。
   - **整体折叠**：复用 `useUiStore.collapsedGroups` 与 `toggleGroup(scratchGroupId)`（折叠态自动持久化）。专区标题行为完整可点击按钮（`aria-expanded={scratchExpanded}`），左侧带 `ChevronDown`/`ChevronRight`（13px）与 `无项目会话` 标题，右侧以柔和样式显示总数量 `{scratchGroup.tasks.length}`。点击时先清多选再切换折叠。
   - **默认 5 条 + 点击完全展开/收起**：维护本地状态 `scratchShowAll`（默认 `false`）。展开时若总数 `> 5` 且 `!scratchShowAll`，仅渲染前 5 条，并在底部显示 `展开其余 {hiddenScratchCount} 个会话` 按钮（配 `ChevronDown`）；点击后完全展开全部并切换为 `收起`（配 `ChevronUp`）；总数 `<= 5` 时不渲染该按钮。
   - **选中隐藏项自动展开**：当 `selectedTaskId` 变化且目标任务位于第 6 条及之后时，自动 `setScratchShowAll(true)`（若专区当时被整体折叠，可按需保持或自动展开使高亮可见），确保搜索/快捷键跳转后能在侧栏定位到当前会话。
   - **多选 `visibleIds` 同步**：专区折叠时排除全部无项目会话；未完全展开时仅包含前 5 条可见会话，确保 Shift 多选与批量操作不会误触隐藏会话。
3. **样式（`apps/desktop/src/styles/shell.css`）**：
   - 专区顶部加柔和分隔（`margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border)`），标题行与 `.sidebar-project-toggle` 风格统一，「展开其余 N 个会话 / 收起」按钮采用柔和次级色与左缩进对齐，深浅双主题均协调克制。

### 2. 左侧图标栏主题快捷切换按钮（`apps/desktop/src/app/AppShell.tsx`）

1. 在左侧 48px 图标栏 `.app-rail-footer` 中、`<AccountQuotaRing />` **正上方**新增主题快捷切换按钮（复用 `.app-rail-btn` 尺寸与悬停交互规范，保持单色克制）。
2. 解析当前生效外观主题：当 `settings.theme === "system"` 时依据 `window.matchMedia("(prefers-color-scheme: dark)")` 解析实际为 `"dark"` 或 `"light"`（并监听系统配色变更事件保持图标与提示准确）；否则直接使用 `settings.theme`。
3. 图标与提示：
   - 当前呈现深色时显示 `Sun`（17px），`aria-label="切换至浅色主题"`，Tooltip 提示 `切换至浅色主题`（若当前为跟随系统则提示 `切换至浅色主题（当前跟随系统）`）；
   - 当前呈现浅色时显示 `Moon`（17px），`aria-label="切换至深色主题"`，Tooltip 提示 `切换至深色主题`（若当前为跟随系统则提示 `切换至深色主题（当前跟随系统）`）。
4. 点击即调用 `useSettingsStore.getState().setTheme(resolved === "dark" ? "light" : "dark")`，立刻切换全局主题并持久化（与 `设置 → 外观` 实时双向同步），出错走 `reportError`。

### 3. 设置页新建会话默认 Agent / 模型 / 思考档位

1. **兼容契约 v1.16（`crates/braid-protocol/src/ipc.rs`）**：
   - 在 `docs/contracts/CHANGELOG.md` 追加 `v1.16` 说明。
   - 在 `Settings` 末尾追加两个带 `#[serde(default)]` 的可空字段（沿用 `default_provider: Option<ProviderId>` 同款风格，旧库反序列化自动为 `None`）：
     ```rust
     #[serde(default)]
     pub default_model: Option<String>,
     #[serde(default)]
     pub default_effort: Option<Effort>,
     ```
   - 运行协议生成命令同步 `packages/protocol-ts/src/generated/Settings.ts`，更新 `crates/braid-store/src/settings.rs`、`crates/braid-core/src/lifecycle.rs`、`apps/desktop/src/lib/ipc/mock*` 与 `apps/desktop/src/stores/settings.ts`（mock 模式的 `PersistedMockSettings` 同步持久化 `defaultProvider`、`defaultModel`、`defaultEffort` 便于 `pnpm dev:web` 验收）。
2. **设置 → 通用 UI（`apps/desktop/src/features/settings/GeneralSection.tsx`）**：
   - 在顶部「新建会话默认配置」设置组中依次提供三项联动配置：
     1. **默认 Agent**（`defaultProvider`）：`自动选择（首个可用）` + 全部 Provider 列表（状态清晰标注）。切换默认 Agent 时，若原 `defaultModel` 不再适用，一并重置 `defaultModel: null`（避免残留跨 Agent 的无效模型 ID）。
     2. **默认模型**（`defaultModel`）：
        - 当选中具体默认 Agent 时，复用 `useProviderModels(settings.defaultProvider)` 自动加载该 Agent 的已启用模型（自动过滤 `disabledModels`），提供 `跟随 Agent 默认` + 模型下拉列表（若已保存的 `defaultModel` 暂不在列表中则保留兜底展示以便用户识别并清除）；切换模型时若所选模型明确不支持当前 `defaultEffort`，自动按 `alignEffortForModel` 对齐或清空。
        - 当默认 Agent 为 `自动选择（首个可用）` 时，默认模型显示 `跟随 Agent 默认` 并置为禁用状态，说明文字提示「选择具体默认 Agent 后可指定默认模型」。
     3. **默认思考档位**（`defaultEffort`）：
        - 提供 `跟随模型默认`（`null`）+ 思考档位选项：若已指定具体默认模型且该模型存在 `efforts`，则精确展示该模型支持的档位（如 `低 / 中 / 高 / 极高 / 最高`）；若已指定具体默认模型且 `efforts` 为空，则置为禁用并提示「当前所选模型不支持调整思考档位」；若默认模型为 `跟随 Agent 默认`，则展示全部 5 档（`low` / `medium` / `high` / `xHigh` / `max`），并在新建会话时自动按目标模型支持的档位对齐。
   - 在 `SettingsNav.tsx` 通用页搜索关键词中补充 `默认 Agent`、`默认模型`、`思考档位`。
3. **新建会话页自动套用（`apps/desktop/src/features/composer/NewTaskView.tsx`）**：
   - Provider 选择继续沿用既有优先级：`用户本次手动选择 > 项目默认 Provider > settings.defaultProvider > 首个就绪 Provider`。
   - Model 选择升级为：`用户本次手动选择 > (当 settings.defaultModel 存在且 (!settings.defaultProvider || provider.id === settings.defaultProvider) 时匹配当前可用模型列表中的 settings.defaultModel) > models.find(isDefault) > models[0]`。
   - Effort 选择升级为：将本地手动状态改为 `Effort | null | undefined`（初始 `undefined` 表示遵循设置默认值，切换项目或切换 Provider 时重置回 `undefined`；用户手动调整后记录具体值含显式 `null`），最终 `activeEffort = alignEffortForModel(effort === undefined ? settings.defaultEffort : effort, model)`；发送 `api.taskCreate` 时直接使用该 `activeEffort`。

## 验收标准

1. **无项目会话专区**：
   - 位于侧栏所有项目最下方，不再出现在「新建任务」下方或「项目」上方；
   - 点击专区标题可整体折叠/展开并持久化到 `collapsedGroups`；
   - `<= 5` 条全部展示且无展开按钮；`> 5` 条默认展示按 `updatedAt` 倒序的最近 5 条，底部显示 `展开其余 N 个会话`，点击后完全展开并可点击 `收起` 恢复 5 条；选中第 6+ 条时自动展开；
   - `groupTasks` 将 `scratch` 置于末尾；折叠或收起时 `visibleIds.task` 同步排除隐藏项，多选与批量操作安全无误触。
2. **快捷主题切换**：
   - 位于左侧图标栏底部「账号额度」按钮正上方；
   - 深色下显示太阳图标、浅色下显示月亮图标；点击后立即切换主题、更新 `document.documentElement.dataset.theme` 并持久化到设置（`system` 态下也能按当前解析主题切到相反主题）。
3. **默认 Agent / 模型 / 思考档位**：
   - `docs/contracts/CHANGELOG.md` 追加 `v1.16`，`packages/protocol-ts` 一致性通过；`braid-store` 覆盖旧库缺字段回填 `None` 与新字段读写往返单测；
   - `SettingsView.test.tsx` 覆盖：切换默认 Agent 自动清空旧默认模型并加载新 Agent 模型列表、选择默认模型与默认思考档位持久化、未选具体 Agent 时默认模型禁用提示、模型不支持档位时对齐/禁用；
   - `composer.test.tsx` 覆盖：打开 `NewTaskView` 自动预选设置里的默认 Agent、默认模型与默认思考档位并在 `taskCreate` 正确传入；若设置的档位超出模型支持范围自动对齐；手动覆盖后优先使用手动选择。
4. **验收截图与全量门禁**：
   - 在 `pnpm dev:web` 下用 Edge 抓取至少 3 张验收截图保存至 `docs/handoff/assets/wp74-*.png`：
     1. 侧栏底部无项目会话专区（默认 5 条 + 「展开其余 N 个会话」+ 左下角主题切换按钮位于账号额度上方）；
     2. 点击切换浅色主题后无项目会话专区完全展开态（含「收起」按钮）；
     3. `设置 → 通用` 页面清晰展示默认 Agent、默认模型、默认思考档位三项配置。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-74.md`。
