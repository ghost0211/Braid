# WP-47 顶部标题栏重构、内框圆角外观与 Tauri 应用内自动更新

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-A（与 WP-44、WP-45 三路并行，文件边界完全隔离） |
| 类型 | 桌面壳 UI + Tauri Updater + CI 发布流水线 |
| 依赖 | v0.1.0-alpha.1（WP-39 已合并） |
| 预估 | 1 会话·天 |
| 分支 | `wp/47-titlebar-shell-updater` |

## 背景与目标
结合 `v0.1.0-alpha.1` 实机截图反馈，完成三项桌面端品质与交付升级：
1. **顶部标题栏重构（参考 `docs/ui/ref-titlebar-menu.png` 与 `docs/ui/ref-antigravity-shell.jpg`）**：
   - 修复最大化/还原按钮始终显示同一个 `<Square />` 图标的 Bug，实时跟随 Tauri 原生窗口最大化状态切换为 Windows 标准的单框/双框图标；
   - 在标题栏左侧加入精简实用的导航（侧栏切换、后退 `<`、前进 `>`）与贴合 Braid 实际能力的 4 组菜单（文件、编辑、视图、帮助）。
2. **Antigravity 风格内框圆角设计（参考 `docs/ui/ref-antigravity-shell.jpg`）**：
   - 外层壳（标题栏、48px 左侧图标轨、任务侧栏）融为一体铺在柔和的壳层底色上；
   - 主工作区内容面板（与展开时的右侧详情面板）采用独立的圆角内框容器，赋予清晰优雅的层级与呼吸感，浅色与深色主题均精致统一。
3. **接入 Tauri 2 应用内自动更新 / 热更新（`tauri-plugin-updater` + `tauri-plugin-process`）**：
   - 从下一个测试版（`v0.1.0-alpha.2`）起具备应用内检测更新、签名校验、后台下载进度与一键重启覆写升级能力；
   - 解决 GitHub Pre-release 下 `/releases/latest` 404 问题（通过 `release.yml` 同步更新专用 `updater-manifest` 分支上的 `latest.json`）与 `alpha.x` 预发布 SemVer 递增比较。

## 负责范围
- 桌面端壳层与样式：
  - `apps/desktop/src/app/Titlebar.tsx`
  - `apps/desktop/src/app/AppShell.tsx`
  - `apps/desktop/src/stores/ui.ts`（维护视图/任务后退与前进历史栈 `canGoBack`、`canGoForward`、`goBack`、`goForward`）
  - `apps/desktop/src/styles/shell.css`、`apps/desktop/src/styles/tokens.css`
  - `apps/desktop/src/features/updater/**`（新增：更新状态 store、静默/手动检查逻辑、更新弹窗、关于 Braid 弹窗、单测）
  - `apps/desktop/src/App.test.tsx`（及新增 `Titlebar.test.tsx` / `updater.test.tsx`）
- Tauri 自动更新后端与发布流水线：
  - 根目录 `Cargo.toml`、`Cargo.lock`、`apps/desktop/src-tauri/Cargo.toml`（新增 `tauri-plugin-updater`、`tauri-plugin-process` 并锁定精确版本）
  - `apps/desktop/package.json`、`pnpm-lock.yaml`（新增 `@tauri-apps/plugin-updater`、`@tauri-apps/plugin-process`）
  - `apps/desktop/src-tauri/src/main.rs`（注册 `tauri_plugin_updater` 与 `tauri_plugin_process`）
  - `apps/desktop/src-tauri/capabilities/main.json`（追加 `updater:default`、`process:allow-restart`、`process:allow-exit`）
  - `apps/desktop/src-tauri/tauri.conf.json`（开启 `bundle.createUpdaterArtifacts: true` 与 `plugins.updater` 配置）
  - `.github/workflows/release.yml`、`docs/release.md`
- `docs/handoff/WP-47.md` 与界面验收截图 `docs/handoff/assets/wp47-*.png`

### 严禁修改（与 WP-44、WP-45 三路并行隔离边界）
- **严禁修改以下所有目录与文件**：
  - `crates/**`（不要改 `braid-protocol`、`braid-core`、`braid-git`、`braid-store`、`braid-provider-*`）
  - `packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`
  - `apps/desktop/src-tauri/src/{state.rs, commands/**}`（WP-44 改 `state.rs`，WP-45 改 `commands/**`）
  - `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/app/bootstrap.ts`
  - `apps/desktop/src/features/{usage/**, settings/**, composer/**, conversation/**}`
  - `docs/STATUS.md`
- **注意**：`apps/desktop/src-tauri/src/state.rs` 中已有单测校验 `tauri.conf.json` 的窗口/NSIS 配置与 `capabilities/main.json` 的最小权限（禁止 `shell:`、`fs:`、`opener:allow-open-path`、`dialog:allow-save`），改动配置时务必保持这些断言全绿，不要改 `state.rs`。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`；**严禁将任何私钥文件提交进仓库**。

## 交付物与设计细则

### 1. 顶部标题栏重构（`Titlebar.tsx` + `stores/ui.ts` + `shell.css`）
- **修复窗口最大化 / 还原图标**：
  - 在 Tauri 运行态下，挂载时查询 `getCurrentWindow().isMaximized()`，并监听 `getCurrentWindow().onResized(...)`（清理函数卸载取消监听）实时更新 `maximized` 状态；点击切换按钮后也同步状态。
  - 未最大化时渲染单方框图标（`aria-label="最大化窗口"`）；最大化时渲染 Windows 11 标准的重叠双方框还原图标（自定义清晰 12×12 SVG，描边粗细与最小化/关闭按钮统一，`aria-label="还原窗口"`）。
  - 空白拖动区（`titlebar-drag-space`）支持双击切换最大化/还原（Tauri 原生 `data-tauri-drag-region` 配合 `core:window:allow-internal-toggle-maximize`）。
- **后退 / 前进历史导航（`stores/ui.ts`）**：
  - 记录用户在主视图/任务/新建页/看板/设置间的切换快照（排除重复连续项，上限 50 步），暴露 `canGoBack`、`canGoForward`、`goBack()`、`goForward()`；删除任务时过滤无效历史项。
  - 标题栏左侧按 `docs/ui/ref-titlebar-menu.png` 排布：`侧栏切换` 图标按钮 + `<` 后退 + `>` 前进 + 4 组菜单。
- **精简实用的 4 组菜单**（使用现有 Radix `DropdownMenu`，菜单触发器设置 `data-tauri-drag-region="false"`，所有菜单项都有真实可用动作，不放占位假功能；宽度很窄 `< 640px` 时可优雅收起或折叠进紧凑菜单按钮防止遮挡窗口控制键）：
  1. **文件**：
     - 新建聊天（`Ctrl+N`）→ `openNewTask()`
     - 添加项目目录… → `addWorkspace()`
     - 设置（`Ctrl+,`）→ `setView("settings")`
     - 检查更新… → 触发更新检查并打开更新对话框
     - 导出诊断包 → `api.diagnosticsExport()` + toast
     - 退出（`Alt+F4`）→ Tauri 下调用窗口关闭（走优雅 shutdown）
  2. **编辑**：
     - 撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选（调用浏览器标准命令/剪贴板，带对应快捷键提示）
     - 全局搜索（`Ctrl+K`）→ 打开命令面板
  3. **视图**：
     - 显示/隐藏任务侧栏（`Ctrl+B`）
     - 显示/隐藏任务详情右面板（`Ctrl+J`）
     - 任务看板（`Ctrl+Shift+B`）
     - 全屏审阅（`Ctrl+Shift+R`，当前无任务或无改动时禁用或提示）
     - 命令面板（`Ctrl+K`）
     - 外观主题切换（跟随系统 / 浅色 / 深色，直接调 `useSettingsStore.getState().update({ theme })` 并带勾选状态）
  4. **帮助**：
     - 快捷键一览 → 打开设置页并跳快捷键（或打开设置页）
     - 打开数据目录 → `api.diagnosticsOpenDir("data")`
     - 打开日志目录 → `api.diagnosticsOpenDir("logs")`
     - 检查更新… → 触发更新检查弹窗
     - 关于 Braid → 打开「关于 Braid」轻量弹窗（展示 Braid 编织图标、当前版本号、GitHub 链接与「检查更新」按钮）
- **标题栏右侧状态胶囊**：
  - 发现新版本时展示克制的更新胶囊（如 `新版本 v0.1.0-alpha.x`，点击打开更新弹窗）；
  - 保留已有待审批胶囊（`N 待审批`）；
  - 最右侧最小化 / 最大化-还原 / 关闭三键保持 Windows 原生悬停质感。

### 2. Antigravity 风格内框圆角外观（`AppShell.tsx` + `shell.css` + `tokens.css`）
- 参照 `docs/ui/ref-antigravity-shell.jpg` 重塑壳层与内容框层级：
  - 外层壳（`.app-shell`、`.titlebar`、`.app-rail`、`.sidebar`）统一落在柔和壳层背景（浅色 `#f6f8f7`、深色 `#111316`–`#14161a`），去掉标题栏底部与侧栏之间多余的硬割裂边框，使标题栏、左侧图标轨与任务侧栏自然连成一体。
  - **圆角内框容器**：
    - `.shell-main` 作为独立的圆角卡片浮于壳层之上：`background: var(--bg-panel)`、`border: 1px solid var(--border)`、`border-radius: var(--radius-frame)`（约 `12px`，可在 `tokens.css` 新增 `--radius-frame: 12px`）、`overflow: hidden`、`box-shadow` 极微弱（仅浅色下增加极轻层次，不油腻），底部与右侧留出 `8px` 壳层呼吸边距（左侧紧贴侧栏或留 `4px–8px` 过渡）。
    - 当右面板（`.right-frame` / `.right-panel`）在桌面宽屏展开时，同样采用匹配圆角内框样式（与 `.shell-main` 留 `8px` 间距形成双圆角卡片，拖动调整宽度把手位于缝隙中；抽屉模式 `< 1200px` 下右侧圆角卡片悬浮带阴影）。
    - 在极窄屏（`< 640px`）适当收紧外边距（如 `4px`）兼顾空间利用率。
  - 确保浅色主题（白框配浅灰绿壳）与深色主题（深灰内容框配更深炭黑壳）均层级分明、边界干净，无圆角裁切异常或内部滚动条顶出圆角的问题。

### 3. Tauri 2 自动更新 / 热更新（`tauri-plugin-updater` + `release.yml` + `features/updater/**`）
- **依赖与插件接入**：
  - Rust：`Cargo.toml` `[workspace.dependencies]` 与 `apps/desktop/src-tauri/Cargo.toml` 加入 `tauri-plugin-updater`（与 `tauri = "=2.13.0"` 兼容的最新 `2.x` 精确锁定版本）和 `tauri-plugin-process`。
  - 前端：`apps/desktop/package.json` 加入对应版本的 `@tauri-apps/plugin-updater` 与 `@tauri-apps/plugin-process`。
  - `apps/desktop/src-tauri/src/main.rs`：注册 `.plugin(tauri_plugin_updater::Builder::new().build())` 与 `.plugin(tauri_plugin_process::init())`。
  - `apps/desktop/src-tauri/capabilities/main.json`：追加 `"updater:default"`、`"process:allow-restart"`、`"process:allow-exit"`。
- **配置与更新源（`tauri.conf.json`）**：
  - `bundle.createUpdaterArtifacts: true`
  - 新增 `plugins.updater`：
    ```json
    "plugins": {
      "updater": {
        "pubkey": "<BASE64_MINISIGN_PUBKEY>",
        "endpoints": [
          "https://raw.githubusercontent.com/ghost0211/Braid/updater-manifest/latest.json",
          "https://github.com/ghost0211/Braid/releases/latest/download/latest.json"
        ],
        "windows": {
          "installMode": "passive"
        }
      }
    }
    ```
  - **关于 `pubkey`**：
    - 如果合并前主控尚未注入正式公钥，请先用 `tauri signer generate` 在系统临时目录生成一对**仅供本地测试验证的临时密钥**验证本地打包与签名流程，提交前务必删除临时私钥（绝不入库）；对于 `tauri.conf.json` 中的 `pubkey`，如仓库中已存在正式公钥则保留之，若尚未注入则填入说明性合法格式占位公钥并在 `docs/handoff/WP-47.md` 中醒目标注待主控替换为正式公钥（注意：测试时保证 `tauri.conf.json` 能通过 `pnpm check` 与 `tauri build --no-bundle` 编译！）。
- **CI 发布流水线升级（`.github/workflows/release.yml` + `docs/release.md`）**：
  - 在 `Build Windows Release NSIS bundle` 步骤：
    - 从 `steps.meta.outputs.tag` 提取去掉 `v` 的完整 SemVer（例如 `v0.1.0-alpha.2` → `0.1.0-alpha.2`），通过 `--config '{"version":"<semver>"}'`（或临时合并配置文件传给 `tauri build --bundles nsis --config <path>`）注入完整预发布版本号，**必须在本机 Windows 实测验证 `tauri build --bundles nsis --config ...` 对 `0.1.0-alpha.2` 能正常编译 PE 资源、产出 NSIS 安装包且在提供临时 `TAURI_SIGNING_PRIVATE_KEY` 时生成 `.exe.sig` 签名文件**！
    - 传入环境变量 `TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}`（当 Secret 缺失时明确报错提示先配置 Secret，避免静默产出无法自动更新的包）。
  - 在 `Prepare release artifacts and SHA256SUMS` 步骤：
    - 定位生成的 `.exe.sig` 文件，生成符合 Tauri Updater v2 规范的 `latest.json`：
      ```json
      {
        "version": "<semver>",
        "notes": "<release notes summary>",
        "pub_date": "<RFC3339 UTC timestamp>",
        "platforms": {
          "windows-x86_64": {
            "signature": "<sig file content>",
            "url": "https://github.com/ghost0211/Braid/releases/download/<tag>/Braid-<tag>-windows-x64-setup.exe"
          }
        }
      }
      ```
    - 将 `Braid-<tag>-windows-x64-setup.exe`、`Braid-<tag>-windows-x64-setup.exe.sig`、`Braid-<tag>-windows-x64-portable.zip`、`SHA256SUMS.txt` 与 `latest.json` 一并随 GitHub Release 上传。
  - 新增步骤 `Publish rolling updater manifest`（在 `Publish GitHub Release` 之后）：
    - 使用 `GITHUB_TOKEN` 将本次生成的 `latest.json` 推送更新到专用孤立分支 `updater-manifest`（仅含 `latest.json` 单文件，覆盖提交保持轻量），确保 Pre-release 测试版也能通过 `https://raw.githubusercontent.com/ghost0211/Braid/updater-manifest/latest.json` 立即收到推送！
  - 更新 `docs/release.md`，写清密钥生成、GitHub Secrets 配置（`TAURI_SIGNING_PRIVATE_KEY` / 可选密码）、`updater-manifest` 滚动清单机制与本地冒烟测试命令。
- **前端更新 UI 与安全护栏（`apps/desktop/src/features/updater/**`）**：
  - 封装 `useUpdaterStore`（支持依赖注入 / Mock 适配器以便单测与 `pnpm dev:web` 预览，浏览器 Mock 模式下优雅返回「当前为浏览器预览模式」不崩溃）：
    - 启动后延迟 5 秒静默检查更新（仅在 Tauri 生产桌面端非 `dev` 模式下静默执行，网络失败静默不弹错误弹窗）；
    - 手动触发检查时展示明确反馈：检查中 → 已是最新版本 / 发现新版本 / 检查失败（带重试与打开 Releases 页面兜底链接）；
    - 发现新版本弹窗展示当前版本 → 目标版本、发布说明、下载进度条（`Started` / `Progress` / `Finished`）；
    - **运行中任务保护**：点击「下载并重启更新」前检查 `useTasksStore` 是否有正在运行/等待审批的任务，若有则在弹窗内醒目提示「当前有 N 个任务正在运行，重启安装将中断这些任务」并要求用户确认后再执行下载安装与 `relaunch()`。
  - 在 `AppShell.tsx` 挂载更新弹窗与关于弹窗（不触碰 `bootstrap.ts`）。

## 验收标准
- [ ] **标题栏修复与菜单可用**：最大化/还原图标随窗口真实状态切换（单框 ↔ 双重叠框），且左侧「侧栏切换 + 后退/前进 + 文件/编辑/视图/帮助」四组菜单全部真实可用、不阻挡标题栏拖动、键盘/窄屏表现正常。
- [ ] **内框圆角外观精致**：主工作区与右面板呈现 Antigravity 风格圆角内框容器，浅色与深色主题层次清晰、滚动条不溢出圆角、无布局错位。
- [ ] **Tauri 自动更新完整链路验证**：
  - `tauri-plugin-updater` 与 `tauri-plugin-process` 已注册，`capabilities/main.json` 最小权限单测全绿；
  - 本机实测用临时 minisign 密钥（测完即删，绝不入库）执行 `tauri build --bundles nsis` + `version: "0.1.0-alpha.2"` 覆盖，验证产出 NSIS 安装包、`.exe.sig` 签名文件与合法 `latest.json`（记录命令与产物证据）；
  - `.github/workflows/release.yml` 通过 YAML 校验，含签名打包、生成 `latest.json` 与推送 `updater-manifest` 分支步骤；
  - 前端更新状态机、进度展示、运行中任务保护与关于弹窗有完整 Vitest 单测覆盖。
- [ ] 保存至少 3 张界面验收截图到 `docs/handoff/assets/wp47-*.png`（浅色圆角内框+菜单展开、深色圆角内框+右面板、更新/关于弹窗）。
- [ ] `pnpm check` 全绿，未触碰 WP-44/WP-45 独占文件与 `docs/STATUS.md`，未提交任何私钥。

## 交接
`docs/handoff/WP-47.md`。
