# WP-95：核心缺陷修复、Agent 产物安全预览与设置/用量收口

- **分支**：`wp/95-core-fixes-artifacts-settings`
- **工作区**：`d:\proj\Braid-wp95`
- **契约版本**：如需向前端暴露 `BRAID_WORKTREE_DIR` 环境变量覆盖值，由本包独占兼容追加 `v1.28`（严禁破坏性变更；零 SQLite 迁移、零新增 Cargo/npm 依赖）
- **并行隔离**：与 `WP-96`（壳层/收件箱/侧栏/会话/输入框/看板）和 `WP-97`（`styles/**`、`components/ui/**`、`compare/**`、`schedules/**`、`terminal/**`、`docs/02-03`）在全部业务代码文件 100% 零交集；双语文件 `zh-CN.ts`/`en.ts`/`search-keywords.ts` 仅修改本包专属分区（`changes.*`/`files.*`/`artifacts.*`/`usage.*`/`settings.*`）。

---

## 1. 背景与目标

基于 `main@ac4be12` 审阅报告与日常使用反馈，集中收口后端健壮性、Agent 产物目录预览、非 Git 审阅回滚护栏、用量周期与设置项的实锤缺陷：

1. **右侧栏无法预览 Antigravity 等 Agent 产物文档（`Path escapes workspace`）**：
   - Antigravity（`agy`）默认将评审报告、计划等产物写入 `~/.gemini/antigravity-cli/brain/<conversation-id>/` 并以 `file:///` 链接展示；当前 `file_read` 与 `open_task_file` 仅放行 `task.cwd` 内路径，导致所有产物链接在右侧 `Files` 面板报错 `Path escapes workspace`。
   - 需在**不放松工作区写/回滚安全红线**且**绝不读取任何凭据文件**的前提下，为只读预览和显式外部打开引入受控的 Agent 产物目录白名单，并在 `FilesPanel` 对白名单外的工作区外路径提供友好降级提示与快捷操作，同时让 `ArtifactsPanel` 也能聚合展示消息中引用的白名单产物。
2. **审阅报告缺陷 B2、B3、B4**：
   - **B2**：非 Git 任务进入全屏审阅（`ReviewView.tsx`）后，回滚按钮仍可点击；需复用 `ChangesPanel` 的非 Git 禁用判断。
   - **B3**：`crates/braid-core/src/session.rs` 中多处直接 `let _ = ...` 静默丢弃 `Result`（`turns().finish` 落库、建任务失败清理、`publish_immediate` 等）；需改为记录 `tracing::warn!`，关键落盘失败向前端发送 `Notice`。
   - **B4**：历史额度周期删除缺少二次确认弹窗；同步使用率时未区分 5h 窗口与周窗口，可能匹配到错误周期；统一 `ProviderUsageIndicator`（rail 底部账号额度浮层）与 `UsageDashboardView`（用量页表格）的百分比语义方向；`ContextWindowRing` 悬停显示精确百分比，超阈值（>= 75%）直接显示百分比并提示 `/compact`。
3. **设置项后端校验、日志清理与前端收口**：
   - 原始日志保留天数默认值改为 `14` 天（替代 `0` 永久保留），并在运行期按天定时执行清理（不再仅启动时清理一次），修改后立即触发/生效，同步更新 UI 说明。
   - 对齐 `maxConcurrentTasks` 前后端默认值（统一为 `0` 不限，修复 `stores/settings.ts:19` 为 `1` 而 `crates/braid-store/src/settings.rs:20` 为 `0` 的不一致）；首次安装无本地主题偏好时默认跟随系统 `system`（绝不覆盖已有用户的本地偏好）。
   - 后端 `settings_set` 补齐数值范围校验（`fontSize` 11..=20、`maxConcurrentTasks` 0..=20、`idleReclaimMinutes` 0..=1440、`rawLogRetentionDays` 0..=3650），并消除后端硬编码中文错误文案（统一清晰英文错误语义，或按约定处理）。
   - 前端 `GeneralSection.tsx` 外部编辑器输入框改为失焦/防抖（如 400ms）保存，避免每敲一字写一次整份设置并触发 scheduler 重算；`BRAID_WORKTREE_DIR` 环境变量生效时在 UI 明确展示「已被环境变量覆盖」并将输入框置为只读。
   - 清理 `ProvidersSection.tsx` 重复的「添加 SSH 主机」按钮；移除已无人渲染的 `SshHostsSection` 组件死代码（保留仍被 `ProvidersSection` 复用的辅助函数与编辑器组件）；优化 `SettingsNav` / `SettingsView` 搜索跳转，能滚动定位并短时高亮命中的具体设置项。
   - 将 `features/usage/**` 中仍使用的原生 `<select>` 替换为组件库 `<Select />`。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **Rust 后端（本包独占）**：
  - `crates/braid-core/src/{support.rs, diff.rs, workspace.rs, session.rs, core.rs, lifecycle.rs}`
  - `crates/braid-core/tests/**`
  - `crates/braid-store/src/settings.rs` 及对应单测
  - `crates/braid-protocol/src/ipc.rs`、`crates/braid-protocol/src/bin/export-types.rs`、`crates/braid-protocol/tests/**`（仅在需要兼容追加 `v1.28` 时改动，同步执行 `pnpm gen:types` 更新 `packages/protocol-ts/**` 并登记 `docs/contracts/CHANGELOG.md`）
  - `apps/desktop/src-tauri/src/{state.rs, commands/settings.rs, commands/mod.rs}`（日志运行期定时清理与可选环境覆盖查询）
- **前端 IPC 与设置 Store（本包独占）**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（如新增环境覆盖查询或调整 mock 默认设置）
  - `apps/desktop/src/stores/settings.ts`
- **前端业务域（本包独占）**：
  - `apps/desktop/src/features/changes/**`（`ReviewView.tsx`、`FilesPanel.tsx`、`ChangesPanel.tsx`、单测）
  - `apps/desktop/src/features/artifacts/**`（`artifacts.ts`、`ArtifactsPanel.tsx`、单测）
  - `apps/desktop/src/features/usage/**`（`UsageDashboardView.tsx`、`QuotaCycleSections.tsx`、`QuotaCycleDialog.tsx`、`SubscriptionDialog.tsx`、`ProviderUsageIndicator.tsx`、`ContextWindowRing.tsx`、`quota-cycle-utils.ts`、样式与单测）
  - `apps/desktop/src/features/settings/**`（`GeneralSection.tsx`、`ProvidersSection.tsx`、`SshHostsSection.tsx`、`SettingsNav.tsx`、`SettingsView.tsx`、`settings.css`、单测）
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`（仅改/追加 `changes.*`/`files.*`/`artifacts.*`/`usage.*`/`settings.*` 分区）
- **交接文档**：
  - `docs/handoff/WP-95.md`

### 严格禁止修改的文件
- `docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`apps/android/**`
- `apps/desktop/src/app/**`、`apps/desktop/src/App.test.tsx`、`apps/desktop/src/stores/ui.ts`
- `apps/desktop/src/features/{approvals,sidebar,conversation,composer,board,compare,schedules,terminal}/**`
- `apps/desktop/src/styles/**`（严格复用既有 token，不得修改 `tokens.css`/`global.css`/`shell.css`）
- `apps/desktop/src/components/ui/**`
- `apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 详细设计要点

### 3.1 受控 Agent 产物目录只读白名单（核心安全设计）
1. 在 `crates/braid-core/src/support.rs` 新增独立函数 `resolve_readonly_task_or_artifact_path(cwd, raw_path)`：
   - 优先调用现有 `resolve_task_path(cwd, raw_path)`；若在工作区内则按原逻辑返回。
   - 若为绝对路径且不在 `cwd` 内，且不包含 `..` 父目录遍历组件，经 `canonicalize` 解析真实路径后，校验是否严格位于受控只读产物根目录下：
     - `~/.gemini/antigravity-cli/brain/`（允许常规文档与图片，如 `.md`/`.txt`/`.json`/`.png`/`.jpg`/`.jpeg`/`.webp`/`.svg`；**显式拒绝**路径任一段以 `.` 开头的隐藏目录/文件如 `.system_generated`，以及任何命中凭据/密钥特征的文件名如 `*auth*`/`*token*`/`*cred*`/`*secret*`/`*key*`/`.env*`）。
     - `~/.claude/plans/`（同等校验规则）。
   - **安全红线**：`resolve_task_path`（用于 diff、revert、写操作）保持 100% 严格工作区隔离不变；白名单仅用于 `file_read` 只读预览与桌面端 `open_task_file`（Explorer/Editor/DefaultApp）。
   - 同步补足单测：验证白名单内 `brain/<id>/review.md` 可读、`.system_generated/logs/transcript.jsonl` 被拒、`../` 逃逸与 symlink 指向外部凭据文件被拒、普通盘符路径如 `C:/Windows/win.ini` 被拒。
2. `FilesPanel.tsx`：
   - 当 `file_read` 因工作区外路径失败（`invalid_path` / `Path escapes workspace`）时，展示清晰中文/英文说明（而非生硬报错）并提供「复制路径」按钮。
3. `artifacts.ts`：
   - `normalizeArtifactPath` 允许保留命中上述 Agent 产物目录格式的 Markdown/图片绝对路径，使 Antigravity 生成的报告同样出现在右侧 `Artifacts` 面板并支持 Markdown 渲染预览。

### 3.2 缺陷 B2 / B3 / B4
- **B2**：`ReviewView.tsx` 根据任务对应 workspace 的 `isGit`（以及 `diff.isGit` / 非 Git 降级状态）计算 `revertBlocked` 与 `disabledReason`，与 `ChangesPanel.tsx` 保持一致；补充非 Git 任务进入 `ReviewView` 时回滚按钮禁用的单测。
- **B3**：逐处排查 `crates/braid-core/src/session.rs` 中静默丢弃 `Result` 的调用（含原报告指出的 `turns().finish`、建任务失败清理、`publish_immediate` 等）；改为 `if let Err(err) = ... { tracing::warn!(...); }`，对关键事件/turn 落库失败额外发送 `Notice` 告知前端且不 panic。
- **B4**：
  - `QuotaCycleSections.tsx` / `UsageDashboardView.tsx`：点击删除历史额度周期时弹出确认 `Dialog`，确认后再删除；
  - `quota-cycle-utils.ts` & `UsageDashboardView.tsx`：同步账号额度使用率时，按周期时长/窗口类型匹配对应窗口（区分 5h 短期窗口与 7d/周窗口，不再盲目取首个窗口导致错配），补充覆盖 5h + 周双窗口同步的单元测试；
  - `ProviderUsageIndicator.tsx` 与 `UsageDashboardView.tsx` 百分比口径对齐：两处均清晰呈现「已用 XX%」（如浮层同时展示剩余可用则显式注明「已用 XX% · 剩余 YY%」），消除语义反转；
  - `ContextWindowRing.tsx`：悬停显示精确百分比与 token 数；超过阈值（>= 75%）直接在圆环旁展示百分比文字，并在悬停/高水位提示可使用 `/compact`。

### 3.3 设置项校验、运行期日志清理与 UI 收口
- 默认值对齐：
  - `crates/braid-store/src/settings.rs`、`crates/braid-core/src/lifecycle.rs`、`apps/desktop/src/stores/settings.ts`：`raw_log_retention_days` 默认 `14`，`max_concurrent_tasks` 默认 `0`；
  - 首次无本地持久化偏好时默认主题使用 `system`（已有持久化设置保持原值不变）；
- 运行期日志定时清理：在 `apps/desktop/src-tauri/src/state.rs` 中，除启动清理外，增加轻量后台定时清理任务（例如每 6 小时检查一次当前 `raw_log_retention_days` 并按需清理过期原始日志），且在 `settings_set` 调小保留天数时触发一次非阻塞清理；
- 后端范围校验与错误文案：在 `crates/braid-core/src/core.rs::settings_set` 对 `font_size`（11..=20）、`max_concurrent_tasks`（0..=20）、`idle_reclaim_minutes`（0..=1440）、`raw_log_retention_days`（0..=3650）做明确校验并返回清晰的英文错误描述；同步排查 `core.rs:1189` 等面向英文界面的硬编码中文错误文案；
- `BRAID_WORKTREE_DIR` 覆盖提示：兼容追加只读查询（或在 `v1.28` `Settings` / `settings_env_overrides` 返回当前生效的 `worktreeRootOverride`），生效时在 `GeneralSection.tsx` 显示「已被环境变量 BRAID_WORKTREE_DIR 覆盖」徽标并将输入框置为只读；
- `GeneralSection.tsx`：外部编辑器输入框改为 400ms 防抖 + `onBlur` 立即提交（预设按钮点击直接提交）；
- `ProvidersSection.tsx` & `SshHostsSection.tsx`：移除重复的「添加 SSH 主机」按钮（仅保留顶部环境栏的单一入口）；清理未渲染的 `SshHostsSection` 组件死代码（保留仍在复用的编辑弹窗与主机条组件）；
- `SettingsNav.tsx` / `SettingsView.tsx`：搜索结果点击不仅切换分区，还滚动定位并短暂高亮命中的设置项。

---

## 4. 验收标准

1. **安全产物预览**：Rust 单测证明 `~/.gemini/antigravity-cli/brain/<id>/report.md` 可经 `file_read` 读取，`.system_generated`、凭据文件、symlink 逃逸与普通工作区外路径全部被拒；`FilesPanel` 对工作区外路径展示友好提示与复制路径；`ArtifactsPanel` 支持展示与预览消息中的白名单 Markdown 产物。
2. **B2/B3/B4 全通过**：非 Git 任务在 `ReviewView` 禁用回滚；`session.rs` 关键 `Result` 不再静默丢弃；历史额度删除有二次确认；5h 与周窗口同步匹配准确；额度浮层与用量页百分比语义清晰一致；上下文圆环悬停与超阈值提示达标。
3. **设置项收口**：前后端默认值一致；后端越界参数校验单测通过；外部编辑器输入不再逐键调用 `settingsSet`；`BRAID_WORKTREE_DIR` 生效时 UI 只读提示清晰；`Providers` 页无重复添加主机按钮且无死组件；`Settings` 搜索可定位高亮设置项；`features/usage/**` 原生 `<select>` 已替换为组件库 `<Select />`。
4. **全量门禁**：`pnpm check` 全部通过（含 `i18n.test.ts`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），并产出 `docs/handoff/WP-95.md`。
