# WP-121：自定义皮肤包引擎、本地安装/导出与全链路渲染

- **分支**：`wp/121-skin-engine`
- **工作区**：`/home/chentao/projects/Braid-wp121`
- **契约版本**：兼容追加 **`v1.44`**（零 SQLite 迁移；新增独立协议模块 `crates/braid-protocol/src/skins.rs`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **依赖说明**：允许在 `Cargo.toml` `[workspace.dependencies]` 声明复用 `Cargo.lock` 中已存在的 `zip = { version = "=9.9.0", default-features = false, features = ["deflate-flate2"] }`（或最小纯 deflate 特性，确保 `Cargo.lock` 零无谓新增大树），并在 `crates/braid-core/Cargo.toml` 接入 `zip`、`base64`、`sha2`（均已在 `Cargo.lock` 中），需在 handoff 明确列出；前端零新增 npm 依赖。
- **执行节奏**：本工作包是 `WP-122`（可视化皮肤工坊 + 在线皮肤商店）的底层引擎，完成后先合入 `main`，再开启 `WP-122`。

---

## 1. 背景与目标

Braid 全站界面已经 100% 收敛至 `apps/desktop/src/styles/tokens.css` 的语义 CSS 变量（含 `xterm.ts`、`CodeViewer`、`DiffViewer` 与 `Markdown` 代码高亮联动）。本工作包在此基础上建立一套**声明式、便携可安装、高安全性的自定义皮肤系统**，完整支持自定义配色、背景图与毛玻璃质感、自定义字体、自定义图标插槽以及受控 `custom.css`：

1. **统一便携皮肤包格式（`.braid-skin` / `.zip` + 兼容单文件 `.braid-theme.json`）**：
   - 支持标准 ZIP 归档（扩展名 `.braid-skin` 或 `.zip`）、本地目录或单文件 `.braid-theme.json`；
   - 安装目录统一落在 `$BRAID_DATA_DIR/themes/<skin-id>/`（与 `braid.db` 同级，应用升级与卸载均保留，路径处理兼容 Windows、空格与中文）；
   - `manifest.json`（`schemaVersion: 1`）包含：
     - 元信息：`id`（严格 `[a-z0-9][a-z0-9_-]{0,63}`）、`name`、`author`、`version`、`description`、`tags`、`previewSwatches`
     - 明暗配色：`variants.dark` 与/或 `variants.light`（仅允许 `tokens.css` 白名单内的语义 token 键，值经严格语法校验；单极性皮肤自动锁定 `data-theme`，双极性皮肤与现有 `dark / light / system` 正交跟随！）
     - 代码高亮主题：`codeTheme?: { dark?: string, light?: string }`（映射 Shiki 内置安全主题名）
     - 背景与质感：`background?: { app?, sidebar?, conversation? }`，每层支持 `asset`（指向 `assets/...` 相对路径）、`fit`（`cover | contain | tile`）、`position`、`opacity`（`0..=1`）、`blurPx`（`0..=24`）、`scrimOpacity`（`0..=0.9` 可读性遮罩），外加 `panelOpacity`（`0.55..=1.0`）与 `panelBlurPx`（`0..=24` 毛玻璃）
     - 自定义字体：`fonts: [{ family, src, weight?, style? }]`（支持 `.woff2` / `.ttf` / `.otf` 资产文件）及 `--font-sans` / `--font-mono` 覆写
     - 自定义图标插槽：`icons: Record<SkinIconSlot, string>`（映射至 `assets/icons/...` 清洗后 `.svg` 或 `.png` / `.webp`）+ 可选 `iconStrokeWidth`（`1.2..=2.4`），覆盖插槽：
       - `appLogo`
       - 左侧导轨导航：`navNewChat`、`navCompare`、`navWorkflows`、`navSchedules`、`navBoard`、`navUsage`、`navApprovals`、`navSettings`
       - 内置 Agent 标识：`providerAgy`、`providerCodex`、`providerClaude`、`providerOpencode`、`providerPi`、`providerKimi`、`providerMinimax`、`providerAcp`
       - 高频交互点：`composerSend`、`emptyStateEmblem`
     - 可选受控样式：`customCssPath?: string`（默认指向包内 `custom.css`，**默认关闭**，需用户在外观页显式开启「允许加载皮肤自定义 CSS」才生效）
2. **独立协议模块与 Rust 皮肤包引擎（`crates/braid-protocol/src/skins.rs` + `crates/braid-core/src/skins.rs`，契约 `v1.44`）**：
   - 安全验包红线（必须全覆盖单测）：
     - **零 JS 执行**：严禁解包或保留 `.js` / `.mjs` / `.cjs` / `.html` / `.htm` / `.exe` / `.sh` 等非资产文件；
     - **防 Zip-Slip / 压缩炸弹 / 符号链接**：拒绝 `..`、绝对路径、Windows 驱动器前缀、symlink 条目；总解压体积 `<= 25 MiB`、单图 `<= 8 MiB`、单字体 `<= 10 MiB`、单 SVG/CSS `<= 512 KiB`、文件数 `<= 128`；
     - **SVG 强清洗**：解析并剥离 `<script>`、`<foreignObject>`、`<iframe>`、`<object>`、`<embed>`、`on*` 事件属性、`javascript:`/`vbscript:`/`data:text/html` 与外部 `http(s)://` 引用；
     - **CSS 与 Token 强校验**：Token 键严守白名单，值拒绝 `;`、`{`、`}`、`@import`、`expression(`、`url(http`、`url(https`、`url(//`、`url(file:`；`custom.css` 同样拒绝 `@import`、外链 URL、`expression(`、`behavior:`、`-moz-binding`，仅允许 `url("asset://...")` 指向包内已校验资产；
   - 持久化状态写入既有 SQLite KV（零 SQLite 迁移，不改 `db.rs`；沿用现有独立 key `"skin_settings"` 存储 `{ activeSkinId, allowCustomCss, registryUrls }`）；
   - 暴露 10 个核心桌面 IPC 命令（同时预留 `skin_save_custom` 与 `skin_install_archive_bytes` 内部核心方法供 `WP-122` 直接复用！）：
     - `skin_list() -> Vec<SkinSummary>`（包含 5 套内置精选预设 + 已安装的本地皮肤，内置默认皮肤不可删除）
     - `skin_get(skinId: String) -> SkinDetail`（返回完整已校验 `manifest`、清洗后 `customCss`、WCAG 对比度警告列表与元数据）
     - `skin_settings_get() -> SkinSettings` / `skin_settings_set(settings: SkinSettings) -> SkinSettings`
     - `skin_install_from_path(path: String) -> SkinSummary`（自动识别 `.braid-skin` / `.zip` / `.braid-theme.json` / `.json` / 文件夹并安全安装到 `$DATA_DIR/themes/<id>/`）
     - `skin_install_from_json(json: String) -> SkinSummary`（支持粘贴 JSON 快速导入）
     - `skin_save_custom(input: SaveCustomSkinInput) -> SkinSummary`（将完整 `manifest` + 可选资产文件安全写入 `$DATA_DIR/themes/<id>/`，同时供 `WP-122` 皮肤工坊直接调用）
     - `skin_export(skinId: String, destPath: String) -> String`（将指定皮肤打包为便携 `.braid-skin` ZIP 归档导出）
     - `skin_delete(skinId: String) -> ()`（仅允许卸载用户安装的皮肤，若当前正在使用则自动回退默认皮肤）
     - `skin_read_asset(skinId: String, relativePath: String) -> SkinAssetData`（受控读取皮肤包内单资产并返 base64 + MIME，前端转 `Blob URL`，严禁路径逃逸）
     - `skin_open_dir() -> ()`（在系统资源管理器中打开 `$BRAID_DATA_DIR/themes/` 目录）
   - 内置 5 套开箱即用高质量预设皮肤（代码内声明，零外部网络请求）：
     - `default`（Braid 默认极简，明暗双套，100% 对齐 `tokens.css`）
     - `catppuccin`（Catppuccin Mocha 深色 + Latte 浅色，明暗双套）
     - `tokyo-night`（Tokyo Night Storm 深色 + Day 浅色，明暗双套）
     - `nord`（Nord Polar Night 深色 + Snow Storm 浅色，明暗双套）
     - `rose-pine`（Rosé Pine 深色 + Dawn 浅色，明暗双套）
3. **全链路皮肤运行时、图标插槽与外观页管理 UI**：
   - `apps/desktop/src/stores/skins.ts` + `apps/desktop/src/features/skins/runtime.ts`：
     - 启动时（含 `BRAID_SAFE_SKIN=1` 环境变量兜底检测）自动加载当前激活皮肤；
     - 维护 `<style id="braid-active-skin">` 注入当前极性 tokens、`@font-face`（`Blob URL`，切皮肤时及时 `URL.revokeObjectURL` 防内存泄漏）、背景图层/模糊/毛玻璃/scrim 变量、可选 `custom.css`（将 `url("asset://...")` 安全替换为对应 `Blob URL`），并在 `document.documentElement` 设置 `data-skin` 与 `data-skin-rev`；
     - **全组件联动**：
       - `xterm.ts`：`MutationObserver` 同时监听 `["data-theme", "data-skin", "data-skin-rev"]`，换肤瞬间实时更新终端配色与自定义等宽字体；
       - `components/markdown/{Markdown.tsx, highlight.ts}`：读取皮肤 `codeTheme`（若有且在安全内置白名单中）驱动 Shiki 代码高亮主题；
       - `features/skins/SkinIcon.tsx`：接入核心图标插槽（`AppShell.tsx` 导轨图标、`ProviderDot`、`Titlebar` / `Composer` 发送图标等），支持单色 SVG 跟随 `currentColor` 与彩色 PNG/WebP 图标，并响应 `--icon-stroke-width`；
   - **外观设置页升级（`AppearanceSection.tsx` 挂载 `<SkinsSection />`）**：
     - 展示内置 + 已安装皮肤卡片网格（4~5 色块预览、背景/字体/图标能力徽标、对比度低于 4.5:1 时的温和黄标提醒）；
     - 支持点击切换、文件导入（`.braid-skin`/`.zip`/`.json`）、粘贴 JSON 导入、导出 `.braid-skin`、卸载、打开皮肤目录、以及「允许加载皮肤自定义 CSS」高级开关（默认关闭）；
   - **防锁死自救**：在 `Titlebar.tsx`「视图」菜单增加「恢复默认皮肤」入口。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **依赖（最小化复用 `Cargo.lock` 已有 crate）**：`Cargo.toml`、`Cargo.lock`、`crates/braid-core/Cargo.toml`（仅接入 `zip`、`base64`、`sha2`，须在 handoff 写明）
- **协议与文档**：`crates/braid-protocol/src/{skins.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（末尾追加 `v1.44`）
- **Rust 后端**：
  - `crates/braid-core/src/{skins.rs, lib.rs, core.rs}`（在 `core.rs` 新增皮肤代理方法，不改动 `session.rs`/`handoff.rs`/`compare.rs`/`workflow.rs`/`telemetry.rs`）
  - `apps/desktop/src-tauri/src/commands/{skins.rs, mod.rs}`
  - `apps/desktop/src-tauri/src/state.rs`（仅新增 `themes_dir()` 路径与 `BRAID_SAFE_SKIN` 安全模式读取辅助，绝不改动既有 Provider/Gateway 逻辑）
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/skins.ts`
  - `apps/desktop/src/features/skins/**`（全部新建：`index.ts`、`presets.ts`、`runtime.ts`、`contrast.ts`、`SkinIcon.tsx`、`SkinsSection.tsx`、`skins.css`、`skins.test.tsx`）
  - `apps/desktop/src/styles/tokens.css`（仅补充极少量可选背景图层/毛玻璃/图标线宽默认变量，**绝不破坏既有色值与 `tokens.test.ts`/`a11y.test.tsx` 断言**）
  - 最小化联动挂载：`apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx}`、`apps/desktop/src/features/settings/AppearanceSection.tsx`、`apps/desktop/src/features/terminal/xterm.ts`、`apps/desktop/src/components/markdown/{Markdown.tsx, highlight.ts}`、`apps/desktop/src/components/ui/ProviderDot.tsx`（或相应组件文件）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `skins.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-121-skin-engine.md`、`docs/handoff/WP-121.md`

### 禁止修改的文件
- `docs/STATUS.md`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs, cli_resume.rs, capabilities.rs, compare_verify.rs, workflow.rs, telemetry.rs}`、`crates/braid-store/**`
- `apps/desktop/src/features/{compare,workflows,preview,usage,changes,handoff,conversation,approvals}/**`

---

## 3. 验收标准

1. **Rust 皮肤包引擎与安全验包单测（`crates/braid-core/src/skins.rs`）**：
   - 覆盖 `.braid-skin` ZIP、`.braid-theme.json` 单文件与目录安装/导出/卸载/资产读取（含中文与空格路径）；
   - 覆盖全部安全红线：拒绝 Zip-Slip (`..` / 绝对路径)、symlink、超限包体/单文件、非法 `.js`/`.html` 文件、SVG `<script>`/`on*`/`<foreignObject>`/`javascript:` 清洗、CSS `@import`/外链 `url(http...)` 拦截、未知 token 键过滤；
   - 覆盖 5 套内置预设不可删除、卸载当前激活皮肤自动回退默认、`BRAID_SAFE_SKIN=1` 安全启动兜底；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端皮肤运行时、图标插槽与外观页 UI 单测（`apps/desktop/src/features/skins/skins.test.tsx`）**：
   - 覆盖切换内置预设与双极性/单极性 `data-theme` + `data-skin` 联动；
   - 覆盖背景图/毛玻璃/自定义字体 `@font-face` Blob URL 注入与切换释放（`revokeObjectURL`）、自定义 SVG/PNG 图标插槽替换与 fallback、受控 `custom.css` 默认关闭与开启后 `asset://` 重写；
   - 覆盖 WCAG 对比度低值黄标提醒、导入 JSON / 导出 / 卸载以及标题栏「恢复默认皮肤」；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx`、`App.test.tsx`、`Titlebar.test.tsx`、`SettingsView.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-121.md`，在本分支提交，不推送、不合并 `main`。
