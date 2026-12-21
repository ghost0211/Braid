# WP-122：可视化皮肤工坊（Theme Studio）与在线社区皮肤商店

- **分支**：`wp/122-skin-studio-store`
- **工作区**：`/home/chentao/projects/Braid-wp122`（**前置条件：待 `WP-121` 合并进 `main` 后再创建 worktree 开工**）
- **契约版本**：兼容追加 **`v1.45`**（零 SQLite 迁移、零新增外部依赖；在独立模块 `crates/braid-protocol/src/skin_store.rs` 定义在线商店 DTO，复用 `WP-121` 的 `skins.rs` 验包与落盘管线）

---

## 1. 背景与目标

在 `WP-121` 落地皮肤包引擎与全链路渲染后，本工作包补齐**「零门槛创作」**与**「一键发现安装」**两块拼图，让用户无需手写 JSON 即可制作完整皮肤包（含背景图、自定义字体、图标与毛玻璃效果），也能从静态社区仓库一键下载带完整性校验的皮肤包：

1. **可视化皮肤工坊（Theme Studio，`apps/desktop/src/features/skins/SkinStudioDialog.tsx` / 子视图）**：
   - 在外观页皮肤库提供「新建皮肤」与在任意皮肤卡片上提供「基于此复制并编辑 / 编辑」入口；
   - **分标签可视化编辑器（所有修改支持「实时预览」到当前界面，取消编辑可一键无损还原）**：
     - **基础信息**：皮肤名称、ID、作者、版本、描述、标签、Shiki 代码高亮主题选择；
     - **配色与质感**：深色 / 浅色双变体切换编辑（支持勾选「仅深色」或「仅浅色」单极性），分组调色器（应用背景、面板表面、文字层级、强调色、状态色、Diff 背景、Agent 品牌点色），同步调节圆角（`--radius-frame` / `--radius-control`）、面板透明度与毛玻璃模糊度，并实时显示 **WCAG 对比度健康指示**；
     - **背景图片**：分别上传整窗 / 侧栏 / 对话区本地图片（`.png` / `.jpg` / `.webp` / `.svg`，自动校验尺寸上限并实时预览），滑条调节 `fit`、`position`、不透明度、模糊度与可读性遮罩（scrim）；
     - **字体**：可视化填写系统字体栈，或直接上传本地 `.woff2` / `.ttf` / `.otf` 作为界面字体 / 等宽代码字体并立即预览渲染效果；
     - **图标插槽**：以直观的图标宫格列出全部支持插槽（应用 Logo、导轨导航、Agent 标识、发送按钮、空状态徽标），支持逐项上传 `.svg` / `.png` / `.webp` 替换、清除还原默认，以及调节全局图标线宽滑条；
     - **高级 CSS（可选）**：代码输入框编辑 `custom.css`，实时做静态安全校验提示（如检测到禁用 `@import` 或外链 URL 即刻行内告警）。
   - **保存与分享**：点击「保存并应用」调用 `WP-121` 的 `skin_save_custom` 持久化到 `$DATA_DIR/themes/<id>/`；点击「导出 `.braid-skin`」直接打包为便携归档分享给他人。
2. **在线社区皮肤商店（Static Registry + SHA-256 强制校验，契约 `v1.45`）**：
   - 协议模块 `crates/braid-protocol/src/skin_store.rs` 定义：
     - `SkinRegistrySource { id, name, url, enabled, builtin }`（内置官方 GitHub 静态仓库源，且支持用户增删自定义静态 JSON 源 URL）
     - `RemoteSkinEntry { id, name, author, version, description, tags, previewSwatches, previewImageUrl?, downloadUrl, sha256, sizeBytes?, minAppVersion?, registryId, installedVersion?, updateAvailable }`
     - `SkinRegistryCatalog { fetchedAt, sources, entries, errors }`
   - 新增 4 个桌面 IPC 命令（`crates/braid-core/src/skin_store.rs` + `commands/skin_store.rs`）：
     - `skin_registry_list_sources() -> Vec<SkinRegistrySource>`
     - `skin_registry_save_sources(sources: Vec<SkinRegistrySource>) -> Vec<SkinRegistrySource>`（严格校验 `https://` URL，本地单测可注入 mock HTTP 服务）
     - `skin_registry_fetch(sourceId?: Option<String>) -> SkinRegistryCatalog`（**严禁后台静默轮询**：仅用户点击「发现皮肤」或「刷新」时由 Rust 经既有 `reqwest` 发起超时受控 GET，限制索引体积 `<= 2 MiB`，按已安装版本自动标注 `installedVersion` 与 `updateAvailable`）
     - `skin_registry_install(registryId: String, skinId: String) -> SkinSummary`（按目录条目 `downloadUrl` 严格校验 `https://` 与体积上限 `<= 25 MiB` 流式下载，**强制计算并比对 `sha256` 校验和**——不匹配立即拒绝并清理临时文件；通过后无缝复用 `WP-121` 的 `skins.rs` 验包/SVG 清洗/CSS 校验安全落盘安装！）
   - 前端在 `SkinsSection.tsx` 提供双标签切换：「已安装」与「发现皮肤（在线商店）」：
     - 支持按关键词与标签（深色 / 浅色 / 带背景图 / 自定义图标 / 自定义字体）筛选；
     - 展示皮肤预览色卡/预览图、作者、版本、SHA-256 校验标识与一键「安装」/「更新」/「已安装」按钮；
     - 提供「管理皮肤源」弹窗允许添加/停用/删除自定义静态源 URL。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{skin_store.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（末尾追加 `v1.45`）
- **Rust 后端**：
  - `crates/braid-core/src/{skin_store.rs, lib.rs, core.rs}`（复用 `crates/braid-core/src/skins.rs` 公共验包/安装函数，不改动核心业务模块）
  - `apps/desktop/src-tauri/src/commands/{skin_store.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/skins/**`（新增 `SkinStudioDialog.tsx`、`SkinDiscoverPanel.tsx`、`SkinRegistryDialog.tsx`、`skin-studio-store.test.tsx`，扩展 `SkinsSection.tsx`、`skins.css`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `skins.studio.*` 与 `skins.store.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-122-skin-studio-store.md`、`docs/handoff/WP-122.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs}`、`crates/braid-store/**`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/features/{compare,workflows,preview,usage,changes,handoff,conversation,approvals,composer}/**`

---

## 3. 验收标准

1. **Rust 在线皮肤商店离线集成测试（`crates/braid-core/src/skin_store.rs`）**：
   - 使用本地 `tokio::net::TcpListener` 模拟静态 `registry.json` 与 `.braid-skin` 下载（零外网依赖）；
   - 覆盖正常下载 + `SHA-256` 校验通过 + 安全验包安装、版本比对标记 `updateAvailable`；
   - 覆盖 **`SHA-256` 不匹配强制拒绝**、超体积拦截、非法协议 URL 拦截与损坏索引优雅返回源级错误；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端皮肤工坊与商店单测（`apps/desktop/src/features/skins/skin-studio-store.test.tsx`）**：
   - 覆盖皮肤工坊调色 + 实时对比度警告 + 背景/字体/图标插槽上传 + 实时预览与取消无损还原 + 保存与导出；
   - 覆盖在线商店按需刷新（组件未切入「发现」标签时零网络请求）、关键词/标签筛选、一键安装/更新及自定义源管理；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-122.md`，在本分支提交，不推送、不合并 `main`。
