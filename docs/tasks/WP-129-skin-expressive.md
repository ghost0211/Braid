# WP-129：皮肤引擎进阶表达力（执行动效、文件夹/Dock 样式、动态背景、已装缩略图与商店大图预览）

- **分支**：`wp/129-skin-expressive`
- **工作区**：`/home/chentao/projects/Braid-wp129`
- **契约版本**：兼容追加 **`v1.48`**（仅修改独立模块 `crates/braid-protocol/src/skins.rs` + `bin/export-types.rs`，零 SQLite 迁移、零新增 npm / Cargo 依赖，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-130`、`WP-131`、`WP-132` 全部业务源码零交集（不触碰 `compare/**`、`workflows/**`、`session.rs`、`SideQuestion.tsx`、`Composer.tsx`、`ConversationHeader.tsx`、`TaskRow.tsx`）。

---

## 1. 背景与目标

Braid 已具备声明式便携皮肤包引擎（WP-121）、可视化皮肤工坊与社区皮肤市场（WP-122/WP-127/WP-128，共 15 套精选皮肤）以及毛玻璃透底与单极性主题锁定。为进一步丰富皮肤的可玩性与辨识度，本工作包在严守**零皮肤 JS 执行**与 **`prefers-reduced-motion` 无障碍**红线的前提下，将自定义表达力扩展到以下 5 个维度：

1. **会话执行中动效（`SkinRunningEffect`）**：
   - 在 `SkinManifest` 兼容追加可选字段 `effects?: SkinEffectsConfig | null`，包含：
     - `runningEffect?: SkinRunningEffect`：`spinner`（默认圆环）、`pulse`（柔光呼吸）、`orbit`（双星环绕）、`wave`（律动声波）、`beam`（顶栏/输入框流光扫光条）、`sparkle`（星芒闪烁）；
   - 同时支持自定义图标插槽 `statusRunning`（清洗后 SVG/PNG/GIF 替换默认运行指示器）；
   - 通过 `document.documentElement.dataset.skinRunningEffect` 联动侧栏任务行 `StatusIcon[data-status="running"]`、对话运行态视觉提示，并在 `prefers-reduced-motion: reduce` 下自动退化为温和静态/慢速呼吸态。
2. **项目文件夹样式与自定义图标（`SkinFolderStyle` + 文件夹插槽）**：
   - `SkinIconSlot` 兼容追加 4 个文件夹插槽：`folderClosed`、`folderOpen`、`folderRemote`、`folderScheduled`；
   - `SkinEffectsConfig` 新增 `folderStyle?: SkinFolderStyle`：`default`（经典）、`tinted`（主色柔光图标与轻底）、`badge`（圆角胶囊项目头）、`minimal`（极简无框）；
   - `apps/desktop/src/features/sidebar/FolderIcons.tsx` 接入 `<SkinIcon>`，优先渲染皮肤自定义的文件夹插槽图标，缺省平滑回退既有 Lucide / `FolderOpenClock` 图标。
3. **左侧 Dock 栏图标与样式（`SkinDockStyle` + 全量 Dock 插槽）**：
   - `SkinIconSlot` 兼容追加 `navThemeToggle`、`navQuota`（补齐左侧 Dock 栏底部 2 个图标，使左侧 10 个 Dock 槽位 100% 支持自定义图标！）；
   - `SkinEffectsConfig` 新增 `dockStyle?: SkinDockStyle`：`default`（圆角底块）、`pill`（柔和胶囊高亮）、`indicator`（左侧主色竖条指示器）、`glow`（微光描边高亮）、`floating`（悬浮圆角岛样式）；
   - `AppShell.tsx` 中底部快捷主题切换与账号额度按钮接入 `<SkinIcon>`（锁定态与 Tooltip 保持既有逻辑），通过 `data-skin-dock-style` 驱动 `skins.css` 呈现不同 Dock 质感。
4. **安全动态背景（`SkinBackgroundMotion` + 受控动图 `.gif` / animated `.webp`）**：
   - `SkinBackgroundConfig` 兼容追加可选 `motion?: SkinBackgroundMotion | null`：
     - `kind`: `"none" | "aurora" | "particles" | "petals" | "grid" | "ripples"`（全部采用纯 GPU 合成 CSS Keyframes / 零皮肤脚本的内置轻量背景层组件 `<SkinDynamicBackdrop />`，页面失焦或 `prefers-reduced-motion: reduce` 时自动暂停节省 CPU/电量）；
     - `intensity?: number`（`0.1..=1.0`，默认 `0.5`）与 `speed?: number`（`0.25..=2.0`，默认 `1.0`），可与静态壁纸叠层共存；
   - Rust 皮肤包引擎（`crates/braid-core/src/skins.rs`）与前端 MIME 映射安全放行 `image/gif`（校验 `GIF87a`/`GIF89a` 文件头，单图仍严守 `<= 8 MiB`、总包体 `<= 25 MiB`），允许用户直接上传动态 `.gif` 或动画 `.webp` 作为背景图或图标插槽。
5. **已安装皮肤卡片视觉缩略图（对齐「发现皮肤」市场卡片体验）**：
   - 在 `SkinSummary` 兼容追加可选字段 `preview_asset: Option<String>`（`crates/braid-core/src/skins.rs` 按优先级自动填充：`background.app.asset` → `background.conversation.asset` → `background.sidebar.asset` → 包内 `preview.{webp,png,jpg,jpeg,gif,svg}`）；
   - `SkinsSection.tsx` 的「已安装」皮肤卡片顶部升级为与「发现皮肤」一致的宽幅视觉预览横幅：
     - 带背景图/预览图的皮肤：按需异步调用既有 `api.skinReadAsset(skin.id, skin.previewAsset)` 渲染真实壁纸缩略图（带按 `${skin.id}:${skin.sha256 ?? skin.version}:${skin.previewAsset}` 隔离的内存 ObjectURL 缓存，并在卸载/更新/重置时回收释放，绝不阻塞 `skin_list` 首屏）；
     - 纯配色/内置无图皮肤（如 Catppuccin、Tokyo Night、Nord、Rosé Pine 等）：使用 `previewSwatches` 渲染同高度的迷你窗口配色预览图（底色、侧栏、面板与强调色条），让有图/无图卡片排布高度统一；
     - 在预览横幅下方或底边叠加保留 5 色调色条（`.skin-swatches`），切换皮肤时无需点进详情或反复试用即可一眼认出壁纸与整体配色风格。
6. **可视化皮肤工坊 & 社区商店大图预览升级**：
   - `SkinStudioDialog` 新增/扩展「动效与样式」编辑区块（执行动效、Dock 栏风格、文件夹风格、动态背景预设及强度/速度滑条、全部新增 7 个图标插槽上传与 `.gif` 选择），全程支持实时预览到当前窗口且取消时 100% 无损还原；
   - 社区皮肤商店「发现皮肤」卡片点击支持打开**效果大图预览弹窗**（展示 `previewImageUrl` 或色板+能力徽标+动效特性摘要，含一键安装/更新按钮，零后台轮询）；
   - 更新 2–3 套代表性社区皮肤源码（如 `midnight-sakura` 配 `petals`、`neon-arcade` 配 `grid` + `glow`、`ocean-abyss` 配 `ripples`）作为展示样例并运行 `node scripts/build-skin-marketplace.mjs` 同步打包（保持 `v1.48` 向前兼容旧版客户端）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{skins.rs, bin/export-types.rs}`
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.48`）
- **Rust 后端**：
  - `crates/braid-core/src/skins.rs`（校验 `effects`、`motion` 范围与 `.gif` magic bytes/MIME）
- **前端**：
  - `apps/desktop/src/lib/ipc/mock.ts`（可选，仅在 `skinList`/`skinReadAsset` 桩方法中补充 `previewAsset` 示例图，绝不改动其他方法）
  - `apps/desktop/src/stores/skins.ts`
  - `apps/desktop/src/features/skins/**`（含 `runtime.ts`、`contrast.ts`、`SkinIcon.tsx`、`SkinDynamicBackdrop.tsx`（新建）、`SkinsSection.tsx`、`SkinStudioDialog.tsx`、`skins.css`、`skins.test.tsx`、`skin-studio-store.test.tsx`）
  - `apps/desktop/src/features/sidebar/FolderIcons.tsx`（接入文件夹插槽）
  - `apps/desktop/src/components/ui/status.tsx`（接入 `statusRunning` 与执行动效属性）
  - `apps/desktop/src/app/AppShell.tsx`（仅挂载 `<SkinDynamicBackdrop />` 与 Dock 底部 `navThemeToggle`/`navQuota` `<SkinIcon>`，**绝不改动其他视图逻辑**）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `skins.*` 分区词条）
- **社区示例皮肤（可选 2–3 套升级样例）**：`marketplace/**`（若调整则必须运行 `node scripts/build-skin-marketplace.mjs` 并确保 `cargo test -p braid-core --lib skin_store` 全绿）
- **交接**：`docs/handoff/WP-129.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, workflow.rs, compare_verify.rs}`、`crates/braid-store/**`
- `crates/braid-core/src/{session.rs, compare.rs, workflow.rs}`
- `apps/desktop/src/features/{compare,workflows,conversation,composer}/**`、`apps/desktop/src/features/sidebar/TaskRow.tsx`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core/src/skins.rs`、`skin_store.rs`）**：
   - 覆盖 `effects`（`runningEffect`、`dockStyle`、`folderStyle`）与 `background.motion`（`kind`、`intensity`、`speed` 越界拒绝）序列化与安全校验；
   - 覆盖 `.gif` 合法 magic bytes 放行与伪造 `.gif` 拦截；
   - 覆盖新增 7 个 `SkinIconSlot` 安装、读取、`SkinSummary.preview_asset` 自动提取（`app` → `conversation` → `sidebar` 优先级与无图 `None`）及向后兼容旧版无 `effects`/`motion` 的皮肤 manifest；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`skins.test.tsx`、`skin-studio-store.test.tsx`）**：
   - 覆盖 `data-skin-running-effect`、`data-skin-dock-style`、`data-skin-folder-style` 与 `<SkinDynamicBackdrop />` 渲染及 `prefers-reduced-motion` / `default` 回退清理；
   - 覆盖已安装皮肤卡片带 `previewAsset` 时通过 `skinReadAsset` 展示背景缩略图、无图皮肤降级迷你配色预览图、文件夹自定义图标插槽回退、`StatusIcon` 运行态自定义动效、皮肤工坊编辑预览与取消无损还原、社区商店大图预览弹窗；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿（CSS 100% 仅用 `styles/tokens.css` 变量，零硬编码颜色）。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-129.md`，在本分支提交，不推送、不合并 `main`。
