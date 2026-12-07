# WP-44 额度入口重设计、Codex Credits 展示、并发上限 0 修复与 Provider 开关

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-A（与 WP-45 并行，文件边界已隔离） |
| 类型 | 全栈（Rust 配置/用量 + React UI） |
| 依赖 | v0.1.0-alpha.1（WP-39 已合并） |
| 预估 | 0.5 会话·天 |
| 分支 | `wp/44-quota-settings-polish` |

## 背景与目标
根据 `v0.1.0-alpha.1` 首个实机测试版的真实使用反馈，集中解决四项体验与设置问题：
1. **左下角额度入口重设计为固定中性样式**：当前额度环会按所有 Provider 所有分组的最大占用率变色，导致只要一个不常用分组（如 Claude/GPT 每周 96.3%）偏高，左下角常驻图标就会持续显示刺眼红环。改为固定克制的中性样式（与左侧 48px 图标轨其余单色图标统一，不再按额度阈值变色），各分组进度条阈值色保留在点击弹出的浮层内部。
2. **补齐 Codex `Credits` 右侧数值展示**：Codex 自身额度浮层（参考 `docs/ui/ref-codex-usage.png`）会展示 `Credits` 及其余额（如 `0 credits` / `无限制`）。后端 `crates/braid-provider-codex/src/usage.rs` 已产出 `UsageItem.detail`，但前端 `ProviderUsageIndicator.tsx` 仅在 `usedPercent !== null` 时渲染右侧数值，导致 `Credits` 右侧空白。补全后端格式化与前端 `detail` 渲染。
3. **修复设置页「并发任务上限」`0` 与前端 1–20 校验冲突**：后端 `braid-store/src/settings.rs` 默认 `max_concurrent_tasks = 0` 且 `braid-core/src/scheduler.rs` 明确将 `0` 解释为「不限制并发」，但前端 `GeneralSection.tsx` 写成 `（1–20）` 并强制 clamp 到 `1..=20`，导致首次打开显示 `0` 且减号置灰、改大后再也调不回 `0`。统一开放 `0–20` 并清晰注明 `0` 为不限制。
4. **设置页 Providers 增加启用/停用开关**：允许用户手动开启或停用任意本地 Provider（默认开启）；停用后跳过自动探测与额度查询、关闭该 Provider 空闲进程池、拒绝新建任务并在额度面板隐藏（保持在设置页可见以便重新开启）。

## 负责范围
- `crates/braid-protocol/src/ipc.rs`（**仅**在 `ProviderConfig` 追加 `enabled: bool` 字段与显式 `Default` 实现；严禁改动其他结构体）
- `packages/protocol-ts/src/generated/ProviderConfig.ts`（通过 `pnpm gen:types` 生成）
- `crates/braid-provider-codex/src/usage.rs`（**仅此文件**，严禁改 `braid-provider-codex` 其他文件）
- `crates/braid-core/src/registry.rs`、`crates/braid-core/src/core.rs`（Provider 停用态管理：`set_provider_enabled` / `is_provider_enabled`，停用时跳过 probe / usage、阻止 `task_create`）
- `apps/desktop/src-tauri/src/state.rs`（启动加载与 `provider_config_set` 实时应用 `enabled`，停用时清理对应空闲进程池、启用时触发重新探测）
- `apps/desktop/src/features/usage/**`（左下角额度入口重设计、Codex `Credits` detail 展示、过滤停用 Provider）
- `apps/desktop/src/features/settings/**`（`GeneralSection.tsx` 并发上限 `0–20`、`ProvidersSection.tsx` 启用/停用开关与停用视觉态、`provider-meta.ts`、`settings.css`、`SettingsView.test.tsx`）
- `apps/desktop/src/app/bootstrap.ts` 或 `apps/desktop/src/stores/providers.ts`（启动时加载各 Provider 的 config 以同步 `enabled` 状态）
- `apps/desktop/src/lib/ipc/mock.ts`（仅给 mock 的 `providerConfigGet/Set` 补默认 `enabled: true`，严禁增删方法签名）
- `docs/handoff/WP-44.md` 与界面验收截图 `docs/handoff/assets/wp44-*.png`

### 严禁修改（与 WP-45 并行隔离边界）
- 严禁修改 `apps/desktop/src/features/composer/**`（特别是 `NewTaskView.tsx`、`Composer.tsx`、`PromptEditor.tsx`、`suggestions.ts`）和 `apps/desktop/src/features/conversation/**`（由 WP-45 负责）。
  - 请在 `docs/handoff/WP-44.md` 中给出 `NewTaskView.tsx` 过滤停用 Provider 的 2 行接入说明，由主控合并 WP-44 与 WP-45 时统一接入（同时后端已强制跳过停用 Provider 的探测且返回非 `ready` 状态，天然也不会被选作默认就绪 Provider）。
- 严禁修改 `crates/braid-protocol/src/entities.rs`（不要改 `ProviderInfo` 字段）、`crates/braid-git/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/src/{lib,pool,types}.rs`、`apps/desktop/src-tauri/src/commands/**`、`docs/contracts/CHANGELOG.md`（由主控随 WP-45 一并汇总进 v1.4）、`docs/STATUS.md`。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 交付物与设计细则

### 1. 左下角额度入口重设计 + Codex `Credits` 展示
- **固定样式入口图标（`ProviderUsageIndicator.tsx` + `usage.css`）**：
  - 放弃「按全厂商最大占用动态变红/变黄并画满红圈」的触发按钮逻辑。
  - 重新设计一枚克制、极简、与 48px 图标轨其余按钮（新聊天、看板、设置）风格完全统一的固定中性样式图标（例如极简仪表盘/环形刻度图标，描边默认使用 `--text-secondary`，hover 使用 `--text-primary`，浮层打开 `data-active="true"` 时与其他激活态图标一致），**绝不因单分组 ≥80%/≥95% 变红或变黄**。
  - 保持点击弹出、手动点击「刷新」才查额度、零后台轮询的既有规则不变。
- **Codex `Credits` 与 `item.detail` 渲染（参考 `docs/ui/ref-codex-usage.png`）**：
  - `crates/braid-provider-codex/src/usage.rs`：
    - 当 `snapshot.credits` 存在时：
      - `credits.unlimited == true` → `detail = Some("无限制")`；
      - `credits.balance` 存在且非空 → 若为纯数字（如 `"0"`、`"12"`、`"12.5"`）格式化为 `"<balance> credits"`（如 `"0 credits"`），若已含单位/非纯数字则原样展示；
      - 若 `balance` 为空且 `!credits.unlimited` 且 `!credits.has_credits` → `detail = Some("0 credits")`（仅在有其他窗口或 `credits` 节点存在且有意义时展示，避免无数值空白行）。
    - 补齐/更新 `crates/braid-provider-codex/src/usage.rs` 单元测试覆盖 `"0"` → `"0 credits"`、`"12.5"` → `"12.5 credits"`、`unlimited: true` → `"无限制"`、`has_credits: false, balance: None` 场景。
  - `apps/desktop/src/features/usage/ProviderUsageIndicator.tsx`：
    - 在 `QuotaCard` 的行头部：当 `percent !== null` 时保持右侧显示 `已用 X%` + 下方 `<progress>`；当 `percent === null && item.detail` 时，右侧以清晰对齐的弱化文字（`tabular-nums`）显示 `item.detail`（如 `0 credits` / `无限制`），不再留白。
  - 过滤停用的 Provider：浮层列表与手动刷新按钮均跳过已在设置中停用的 Provider；若所有 Provider 均已停用，展示清晰空态提示。

### 2. 并发任务上限 `0` 修复（`GeneralSection.tsx`）
- 将 `并发任务上限` 描述改为：`同时处于运行状态的任务最大数量（0–20），设为 0 表示不限制并发，超出后新任务自动排队。`
- 输入框 `min={0}`、`max={20}`；`clampInt(..., 0, 20)`；减号按钮在 `settings.maxConcurrentTasks <= 0` 时禁用；当值为 `0` 时在右侧或输入框旁给出轻提示（如 `不限` 标签或保持数字 `0` + 清晰文案）。
- 在 `SettingsView.test.tsx` 补单测验证：默认值 `0` 可正常展示、点 `+` 增至 `1` 后点 `−` 可平滑退回 `0`、手动输入 `0` 与 `25`（钳制为 `20`）均正确保存。

### 3. Provider 启用/停用开关（前后端闭环）
- **协议（`crates/braid-protocol/src/ipc.rs`）**：
  - 在 `ProviderConfig` 中兼容追加：
    ```rust
    #[serde(default = "default_provider_enabled")]
    pub enabled: bool,
    ```
  - 移除 `#[derive(Default)]` 改为显式 `impl Default for ProviderConfig`（确保 `enabled: true`），保持老数据库 JSON 缺省 `enabled` 字段反序列化为 `true`。
  - 运行 `pnpm gen:types` 更新 `packages/protocol-ts/src/generated/ProviderConfig.ts`。
- **Core 与桌面端状态（`registry.rs`、`core.rs`、`state.rs`）**：
  - `ProviderRegistry` 维护 `disabled: RwLock<HashSet<ProviderId>>`，提供 `set_enabled(&self, provider_id: &str, enabled: bool)` 与 `is_enabled(&self, provider_id: &str) -> bool`：
    - 当 Provider 处于停用态时：`list()` 与 `probe()` **不拉起底层 CLI 子进程**，直接返回轻量 `ProviderInfo`（`status: ProviderStatus::NotInstalled` 或保留基础元信息 + `status_detail: Some("已停用".into())` 且 `capabilities` 置默认全 false，并清除旧缓存）；`usage()` 直接返回 `Ok(None)`；`BraidCore::task_create` 若目标 Provider 已停用返回 `BraidError::CONFLICT`（`"该 Provider 已在设置中停用，请先在设置 → Providers 中启用。"`）。
    - 当重新启用时：移除 `disabled` 标记并清除缓存，下一次 `probe()` 立即真实探测。
  - `AppState::initialize`：读取已持久化的 `agy` / `codex` 配置并调用 `core.set_provider_enabled(id, config.enabled)`（放在 `recover_interrupted_tasks` / 首次 `provider_list` 前）。
  - `AppState::provider_config_set`：应用新配置时同步更新 `core.set_provider_enabled(id, config.enabled)`；若从启用变为停用，异步关闭该 Provider 的空闲进程池；若从停用变为启用，清除缓存便于前端立刻刷新探测。
  - 补齐 `braid-core` 与 `src-tauri` 单元测试（停用跳过 probe/usage、拒绝 `task_create`、重新启用恢复探测、`ProviderConfig` 缺省反序列化 `enabled == true`）。
- **前端设置页（`ProvidersSection.tsx`、`provider-meta.ts`、`settings.css`）**：
  - 每张 Provider 卡片头部右侧增加「启用」`<Switch>` 开关（位于「重新检测」左侧或卡片标题右侧，样式克制协调）。
  - 开关关闭时：调用 `updateConfig(provider.id, { enabled: false })` 持久化到 SQLite，同时刷新 `useProvidersStore`；卡片徽标显示柔和中性的「已停用」（不误导成红色的「未安装/异常」），「重新检测」与「复制登录命令」按钮适当弱化或禁用；卡片仍可展开查看路径配置，随时可重新打开开关。
  - 开关开启时：保存 `enabled: true` 后立即触发 `useProvidersStore.getState().probe(provider.id)` 刷新真实可用状态。
  - 补齐 `SettingsView.test.tsx` 单测覆盖开关关闭/开启持久化与 UI 状态切换。

## 验收标准
- [ ] 左下角额度图标已重设计为固定中性单色样式，即使存在 96%+ 高占用分组也不会变红/变黄；点击弹出浮层内各分组进度条阈值色正常，Codex `Credits` 右侧正确展示 `0 credits` / `无限制` 等 `detail` 文案。
- [ ] 设置页「并发任务上限」支持 `0–20`，文案明确说明 `0` 为不限制，且 `0 ↔ 1` 可双向调节并持久化。
- [ ] 设置页 Providers 每张卡片具备启用/停用开关，停用后持久化到 SQLite、后端跳过 CLI 探测并拦截新建任务、额度浮层隐藏停用 Provider，重新开启后立刻恢复探测。
- [ ] 保存至少 2 张验收截图到 `docs/handoff/assets/wp44-*.png`（如额度浮层含 `Credits` + 新图标、设置页 Providers 开关与并发 0）。
- [ ] `pnpm check` 全绿（含 `protocol-ts check:types`、`cargo clippy -D warnings`、`cargo test --workspace`、`vitest`）。
- [ ] `git diff --stat main` 仅含负责范围内文件，未触碰 WP-45 独占文件与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-44.md`。
