# WP-67 Provider 模型列表主动刷新、缓存穿透与 Pi 作用域模型对齐

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-C（与 WP-66 完全文件隔离，可并行开发） |
| 类型 | Rust + 前端 |
| 依赖 | WP-44、WP-55、WP-64、WP-65 |
| 契约变更 | 无（完全复用既有 `provider_models(providerId, refresh?: boolean)` IPC 命令） |
| 新增依赖 | 无 |
| 分支 | `wp/67-provider-models-refresh-and-pi-scope` |
| Worktree | `d:\proj\Braid-wp67` |

## 背景与已核实根因

1. **设置页缺少「更新模型列表」入口**：`ProvidersSection.tsx` 与 `SshHostsSection.tsx` 虽然已有 `fetchModels(providerId, refresh)` 回调，但 `ProviderCard` 的「可用模型」区域没有暴露主动刷新按钮，用户在外部增删或更新 CLI 模型配置后无法一键刷新。
2. **后端 `refresh=true` 未穿透 Provider 内部缓存**：`crates/braid-core/src/registry.rs` 的 `ProviderRegistry::list_models(id, true)` 只跳过了 registry 自身的 10 分钟缓存，随后仍调用 `provider.list_models().await`，导致各 Provider 内部的缓存（如 `PiProvider::cached_models` 60 秒 TTL、`AgyFlavor` / `CodexProvider` 内部模型缓存）仍返回旧列表。
3. **前端模型缓存未联动**：`apps/desktop/src/features/composer/options.ts` 的 `useProviderModels` 与 `rawModelsCache` 和设置页互相独立；即使设置页刷新了模型列表，已挂载的新建任务页和会话底部模型选择器不会即时更新。
4. **已启用数量统计未剔除失效模型 ID**：若某模型从列表消失但 ID 仍留在 `disabledModels` 中，`ProviderCard` 的「已启用 X / 共 Y」统计需要只按当前列表存在的模型计算。
5. **Pi Agent 模型列表与终端 `/model` 口径不一致**（本机 `pi 1.8.0` 实测核实）：
   - `pi --mode rpc --no-session` 的 `get_available_models` 返回全部已配置 provider 目录（`getAvailableSnapshot()`，如 11 个模型），忽略了用户在 Pi 中配置的 `enabledModels` 作用域过滤；而终端 `/model` 在配置了 `enabledModels` 时默认只显示作用域内的模型；
   - 此外 `pi --mode rpc` 启动时把 `modelRuntime.refresh()` 放在后台异步执行（未 `await`），若启动后瞬间调用 `get_available_models`，动态扩展目录（如 `agy-router-models`）可能尚未刷新完成；
   - 通过官方 RPC `cycle_model`（在 `--no-session` 临时进程上、不落盘且绝不读取 `~/.pi` 凭据文件）返回的 `isScoped` 字段可准确判断 Pi 是否启用了作用域模型并枚举作用域集合。

## 负责范围

### Rust（零契约变更、零新增依赖）
- `crates/braid-core/src/{provider.rs, registry.rs}`（在 `Provider` trait 新增默认方法 `list_models_fresh(&self)`，并在 `ProviderRegistry::list_models(..., true)` 调用它）
- `crates/braid-acp/src/provider.rs`（在 `AcpFlavor` 新增默认方法 `list_models_fresh(&self)`，由 `AcpProvider::list_models_fresh` 委托）
- `crates/braid-provider-agy/src/**`（覆写 `list_models_fresh` 清理/绕过内部模型缓存重新探测）
- `crates/braid-provider-codex/src/**`（覆写 `list_models_fresh` 绕过内部模型缓存重新拉取 `model/list`）
- `crates/braid-provider-pi/src/**`（覆写 `list_models_fresh` 清空 `cached_models` 重新探测，并在探测模型时适配后台目录刷新与 `enabledModels` / `isScoped` 作用域对齐）

### 前端
- `apps/desktop/src/stores/providers.ts`（统一管理响应式 `models`、`modelsLoading` 与 `loadModels(providerId, refresh?)`，`probe` 后联动失效或更新模型缓存）
- `apps/desktop/src/features/composer/options.ts`（`useProviderModels` 与 `getCachedProviderModels` 改为订阅 `useProvidersStore` 中的共享模型列表，保证设置页点击刷新后新建任务与会话选择器立刻同步）
- `apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, settings.css, SettingsView.test.tsx}`（在 `ProviderCard` 的「可用模型」头部新增「更新模型列表」按钮，同时覆盖本机与 SSH 远端 Provider）

### 与 WP-66 的并行隔离红线（严禁触碰）
- **严禁修改**：
  - `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src-tauri/**`
  - `crates/braid-core/src/{core.rs, session.rs, workspace.rs, support.rs}`
  - `crates/braid-provider-opencode/**`（WP-66 正在修改，待合并后由协调会话顺手补 4 行 `list_models_fresh` 转发即可）
  - `apps/desktop/src/features/composer/{prompt.ts, attachments.ts, PromptEditor.tsx, Composer.tsx, NewTaskView.tsx, queue.ts, composer.css}`
  - `apps/desktop/src/features/{onboarding/**, conversation/**, changes/**, usage/**, terminal/**, handoff/**, artifacts/**}`
  - `docs/STATUS.md`

## 详细设计

### 1. Rust：`Provider::list_models_fresh` 穿透全链路缓存
1. `crates/braid-core/src/provider.rs`：
   - 在 `Provider` trait 增加带默认实现的方法（保持所有现有实现与测试零破坏）：
     ```rust
     /// Lists available models bypassing any provider-internal TTL cache.
     async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
         self.list_models().await
     }
     ```
2. `crates/braid-core/src/registry.rs`：
   - `ProviderRegistry::list_models(&self, provider_id: &str, refresh: bool)` 在 `refresh == true` 时调用 `provider.list_models_fresh().await`，`refresh == false` 且未命中 registry 缓存时调用 `provider.list_models().await`；
   - 刷新成功后覆盖写回 registry 缓存（失败时不抹掉旧缓存或按现有错误处理返回错误，同时在单元测试中验证 `refresh=true` 确实触发了 `list_models_fresh`）。
3. 各 Provider 覆写 `list_models_fresh`：
   - `crates/braid-acp/src/provider.rs`：`AcpFlavor` 增加默认方法 `async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> { self.list_models().await }`，`AcpProvider::list_models_fresh` 委托给 `self.flavor.list_models_fresh().await`；
   - `crates/braid-provider-agy`：覆写 `AcpFlavor::list_models_fresh`，清空内部模型缓存后重新探测最新模型列表；
   - `crates/braid-provider-codex`：覆写 `Provider::list_models_fresh`，清空/绕过内部模型缓存，通过活动连接或新探测重新执行 `model/list`；
   - `crates/braid-provider-pi`：覆写 `Provider::list_models_fresh`，清空 `self.cached_models` 后以 `refresh = true` 重新调用 `fetch_pi_models`。

### 2. Pi Agent 模型刷新与作用域模型（`enabledModels`）对齐
- 在 `crates/braid-provider-pi/src/probe.rs` 中（严格遵守不读取任何 `~/.pi` 凭据文件的红线，全部通过官方 `--mode rpc --no-session` RPC 通信）：
  1. **等待动态目录稳定（仅刷新时轻量兜底）**：在 `refresh = true` 路径下，首次 `get_available_models` 后，若进程刚启动且仍在后台执行目录刷新，可短暂等待（如 600ms～1200ms 区间重试一次 `get_available_models` 并与首帧比对，直至稳定或到达上限 1.5s），兼顾速度与动态扩展目录（如 `agy-router-models`）同步；离线假 RPC 测试在首帧即稳定不产生额外慢等待；
  2. **识别 Pi 作用域模型（`isScoped`）**：
     - 获取 `get_state`（含 `current_model`）与 `get_available_models`（全量 `raw_models`）后，在同一个临时 `--no-session` 进程上调用一次 `cycle_model`：
       - 若响应为 `success: true` 且 `data.isScoped == true`：继续循环调用 `cycle_model`（最多 `raw_models.len()` 次，回到首模型或重复即停）收集完整的 scoped 模型集合，并用该集合过滤返回给 Braid 的 `ModelInfo` 列表（保留原 `raw_models` 里的完整 `efforts`、显示名与默认标记）；
       - 若响应为 `success: true` 且 `data == null`（Pi 文档明确：作用域或可用列表中仅 1 个模型时 `cycle_model` 返回 `null`），且 `raw_models.len() > 1` 且 `current_model` 有效：仅返回 `current_model` 对应的单条 `ModelInfo`；
       - 若响应 `data.isScoped == false`，或 `cycle_model` 不被支持/报错：安全回退为完整的 `raw_models`（兼容旧版或未设置 `enabledModels` 的 Pi 环境）；
     - 保留完整 `raw_models` 到缓存中（或合并作用域外的当前任务模型查找），确保历史任务仍可解析其既有模型元信息；
  3. 补充离线假 RPC 集成测试覆盖：
     - 未设置作用域（`isScoped: false`）返回全部模型；
     - 设置作用域（`isScoped: true`，如 11 个全量模型中仅 3 个在作用域）时只返回这 3 个模型且保留各自 `efforts` 与默认标记；
     - 单模型作用域（`cycle_model` 返回 `null` 且全量 > 1）仅返回当前模型；
     - `list_models_fresh()` 确实绕过 60 秒缓存重新拉取变更后的模型列表。

### 3. 前端统一模型 Store 与设置页「更新模型列表」按钮
1. **`apps/desktop/src/stores/providers.ts`**：
   - 新增状态与方法：
     - `modelsByProvider: Record<ProviderId, ModelInfo[] | undefined>`
     - `loadingModels: Record<ProviderId, boolean>`
     - `modelsFailed: Record<ProviderId, boolean>`
     - `loadModels(providerId: ProviderId, refresh?: boolean): Promise<ModelInfo[]>`（普通加载命中缓存直接返回，去重并发请求；`refresh = true` 强制调用 `api.providerModels(providerId, true)` 并写入最新列表，触发所有订阅组件即时重渲染；刷新失败时若已有旧列表则保留旧列表并向上抛错以便 toast 提示）；
   - `probe(id)` 成功返回 `ready` 后，如该 Provider 已有缓存模型列表，顺带触发或标记下次同步最新模型。
2. **`apps/desktop/src/features/composer/options.ts`**：
   - `useProviderModels(providerId)` 改为读取 `useProvidersStore` 的 `modelsByProvider[providerId]`，未加载时触发 `loadModels(providerId)`，并与 `useProviderConfigsStore` 的 `disabledModels` 做过滤；
   - `getCachedProviderModels(providerId)` 从 `useProvidersStore.getState().modelsByProvider[providerId]` 读取，`clearProviderModelsCache()` 同步清理 store 里的模型缓存（保持测试辅助 API 完全兼容）。
3. **`apps/desktop/src/features/settings/ProvidersSection.tsx` & `SshHostsSection.tsx`**：
   - 两个页面均复用 `useProvidersStore` 的 `modelsByProvider` / `loadingModels` / `loadModels`（消除组件内重复本地 state）；
   - 在 `ProviderCard` 的「可用模型」标题行右侧（`.provider-models-header`）为所有**已启用**的 Provider（本地与 SSH 远端）增加**「更新模型列表」**按钮（带 `RefreshCw` 图标，刷新中禁用并旋转动画，文字显示「更新中…」）；
   - 点击后调用 `loadModels(provider.id, true)`：
     - 成功时弹出轻量提示（如 `已更新 Pi 模型列表（共 3 个）`）；
     - 失败时通过 `reportError` / `toast` 给出错误提示，不清空已展示的旧列表；
   - 修正 `enabledModelsCount` 计算：只按当前 `models` 中存在的 ID 统计未停用数量（不再受 `disabledModels` 里已失效旧 ID 干扰），同时保留原有「全部启用」快捷按钮。

## 验收标准

- [ ] `Provider::list_models_fresh` 接入 `ProviderRegistry::list_models(..., true)`，Rust 单测验证 `refresh=true` 真正绕过 registry 与各 Provider 内部缓存重新拉取模型。
- [ ] `braid-provider-pi` 离线集成测试覆盖：`isScoped: false` 返回全量、`isScoped: true`（如 11 取 3）准确返回作用域模型、单模型作用域（`cycle_model` 返回 `null`）返回当前模型，以及 `list_models_fresh()` 绕过 60 秒缓存拉取变更后的列表。
- [ ] 设置页本地 Providers（agy / Codex / OpenCode / Pi）与 SSH 远端 Provider 卡片的「可用模型」区域均提供「更新模型列表」按钮，点击后展示加载态、强制刷新后端并给出反馈提示；错误时保留旧列表并报错。
- [ ] 在设置页点击「更新模型列表」后，新建任务页与会话底部的 `ModelEffortPicker` 无需重启或切换即可立刻显示最新模型列表（前端单测验证）。
- [ ] 模型列表缩减后，设置页「已启用 X / 共 Y」计数准确无偏差，不会因 `disabledModels` 残留旧 ID 出现错误统计。
- [ ] 严格遵守与 WP-66 的并行隔离红线（不触碰契约、`lib/ipc`、`src-tauri`、`braid-provider-opencode` 及 WP-66 负责的前端模块）。
- [ ] `pnpm check` 全绿，保存至少 2 张验收截图到 `docs/handoff/assets/wp67-*.png`（设置页「更新模型列表」按钮与刷新后状态、模型选择器同步结果），写 `docs/handoff/WP-67.md`。

## 交接

`docs/handoff/WP-67.md`。
