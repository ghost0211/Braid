# WP-112：Pi Agent & OpenCode 原生能力增强 + 模型选择器升级

- **分支**：`wp/112-pi-opencode-picker`
- **工作区**：`/home/chentao/projects/Braid-wp112`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（复用既有 `ModelInfo`、`SlashCommand`、`TaskEvent::Notice` 与前端 `localStorage` 偏好）
- **并行隔离**：与 `WP-109`、`WP-110`、`WP-111` 在全部业务源码文件 100% 零交集。

---

## 1. 背景与目标

Pi Agent 与 OpenCode 均具备高度灵活的多供应商、多模型、可扩展命令和自定义 Agent 体系。随着模型数量增长（OpenCode / Pi 经常超过 15~50 个模型），当前扁平的模型下拉列表效率偏低，同时 Pi 的重试/扩展命令元信息与 OpenCode 的自定义 Agent 模式和模型联动思考档位也有明显提升空间。

本工作包一并完成三块高复用打磨：

1. **Pi Agent 原生 RPC 细节增强（`crates/braid-provider-pi/**`）**：
   - **重试与压缩可观测性**：增强 `mapper.rs` 对 `auto_retry_start` / `auto_retry_end` 与 `compaction_start` / `compaction_end` 的事件映射，清晰展示重试原因、当前尝试次数（如 `第 2/3 次`）与退避等待秒数（如 `3s 后重试`），以及上下文压缩原因与结果摘要；
   - **扩展命令元信息与参数提示**：优化 `get_commands` 映射（`models.rs`），保留命令来源标识（如扩展/模板/内置）与参数提示 `hint`，在热会话和冷探测中保持一致且不重复注入 `/reload`、`/compact`；
   - **审批弹窗语义区分**：在 `mapper.rs` 为扩展确认弹窗（`extension_ui_request` confirm）添加清晰来源标识，方便用户区分扩展确认与普通工具审批，并补充离线假 `pi` 回归测试。
2. **OpenCode 自定义 Agent 模式与模型联动档位（`crates/braid-provider-opencode/**`）**：
   - **完整透传项目自定义 Agent / Mode**：`opencode acp` 在 `session/new` 返回的 `configOptions`（`category == "mode"` 或 `id == "mode"` / `"agent"`）及 `modes` 列表中可能包含项目自定义 Agent（不止 `build` / `plan`），确保完整缓存并透传到 `ProviderInfo.modes` 与运行时 `set_mode`，不裁剪自定义模式名；
   - **模型切换动态刷新思考档位（`variant` / `effort`）**：当 `set_model` 收到新版 `configOptions` 时，及时同步该模型实际支持的 `efforts` 列表到缓存模型目录，并在模型不支持当前思考强度时发出结构化降级提示（兼容 WP-106 `configNotice.ts` 格式）；
   - **上下文压缩提示**：识别 OpenCode ACP 流中的压缩状态通知/更新并映射为清晰的 `TaskEvent::Notice`，补充离线假 ACP 测试。
3. **多模型选择器全面升级（`stores/model-prefs.ts` + `features/composer/ModelEffortPicker.tsx`）**：
   - **按 Provider 持久化模型偏好（`stores/model-prefs.ts`）**：
     - 收藏模型列表（`favorites`）；
     - 最近使用模型（`recent`，最多保留 5 个，按最近使用排序）；
     - 按 `providerId + modelId` 记忆上次选择的思考强度 `effort`（切换回曾用过的模型自动恢复记忆的 `effort`，前提是该模型支持该档位；调用方显式指定时仍以最新选择为准）；
     - 容错处理 `localStorage` 不可用或损坏数据。
   - **升级 `ModelEffortPicker.tsx` 列表视图（保持原有滑条视图与所有既有测试 100% 兼容）**：
     - **模型搜索**：当模型数量 ≥ 8 时在模型列表顶部自动显示搜索输入框（支持按模型名、模型 ID 或供应商关键字即时过滤，清零无结果时给出空态提示）；
     - **收藏（★）与最近使用分组**：支持点击星标收藏/取消收藏任意模型，有收藏或最近使用时在列表顶部展示「已收藏」与「最近使用」分组；
     - **按供应商分组**：当模型的 `displayName` 含 `" / "`（如 OpenCode `OpenAI / GPT-5`、`Anthropic / Claude`）或 `id` 含 `"/"` 且存在 ≥ 2 个供应商时，自动按供应商分组展示；
     - **一键切回上一模型**：存在上一个使用过的不同模型时，在面板顶部提供紧凑的「切换回 `<上一模型>`」快捷按钮；
     - **模型能力微标签**：在不拥挤的前提下展示紧凑能力标识（如推理档位支持 / 上下文长度提示，若 `ModelInfo` 已有字段则复用，不虚构数据）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust Provider 与测试**：
  - `crates/braid-provider-pi/**`
  - `crates/braid-provider-opencode/**`
- **桌面前端与测试**：
  - `apps/desktop/src/stores/model-prefs.ts`、`apps/desktop/src/stores/model-prefs.test.ts`（新增）
  - `apps/desktop/src/features/composer/{ModelEffortPicker.tsx, model-picker.css, ModelEffortPicker.test.tsx}`（新增独立样式与专项测试；严禁修改 `Composer.tsx`、`PromptEditor.tsx`、`NewTaskView.tsx` 或破坏既有 `composer.test.tsx`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `composer.modelPicker.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-112-pi-opencode-picker.md`、`docs/handoff/WP-112.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/**`
- `crates/braid-core/**`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-{agy,codex,claude}/**`
- `apps/desktop/src-tauri/**`、`apps/desktop/src/lib/ipc/**`
- `apps/desktop/src/features/{changes,artifacts,settings,import-sessions,conversation}/**`、`apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, NewTaskView.tsx}`

---

## 3. 验收标准

1. **Pi & OpenCode 离线协议测试**：
   - `cargo test -p braid-provider-pi` 覆盖重试次数/等待倒计时、压缩提示、扩展命令来源与参数 hint、扩展确认审批区分；
   - `cargo test -p braid-provider-opencode` 覆盖项目自定义 Agent 模式透传、切换模型后 `configOptions` 动态刷新可用思考档位、压缩通知映射。
2. **模型偏好与选择器前端测试**：
   - `model-prefs.test.ts` 覆盖收藏/取消收藏、最近 5 个去重排序、按模型记忆 `effort`、存储损坏兜底；
   - `ModelEffortPicker.test.tsx` 覆盖模型搜索过滤（≥8 个模型出现）、收藏置顶、最近使用、按供应商分组、一键切回上一模型、切模型自动恢复记忆 `effort`；
   - 既有 `composer.test.tsx` 全部零回归；`model-picker.css` 严守 `tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-112.md`，在本分支提交，不推送、不合并 `main`。
