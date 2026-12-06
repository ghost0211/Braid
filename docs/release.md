# Braid Windows 发布与安装说明

本文说明如何通过 GitHub Actions 发布 Braid 的 Windows 测试版（Pre-release）与正式版安装包，以及用户的安装、升级、数据目录与后续签名/自动更新预留方案。

## 1. 触发发布流程

### 方式一：推送 Git Tag（推荐）

确认目标提交已在 `main` 分支通过 CI（`.github/workflows/ci.yml`）后，执行：

```bash
git checkout main
git pull --ff-only
git tag v0.1.0-alpha.1
git push origin v0.1.0-alpha.1
```

推送任意 `v*` 标签都会自动触发 `.github/workflows/release.yml`：

- 当 tag 包含 `-` 后缀（例如 `v0.1.0-alpha.1`、`v0.1.0-beta.2`、`v0.1.0-rc.1`）时，自动标记为 GitHub **Pre-release**。
- 当 tag 为三段稳定版本号（例如 `v0.1.0`）时，自动发布为正式 Release。

### 方式二：GitHub Actions 手动触发（应急补发）

在仓库的 **Actions → Release Windows → Run workflow** 页面手动输入：

- `tag`：目标发布标签（如 `v0.1.0-alpha.1`）
- `prerelease`：是否标记为 Pre-release（默认 `true`）

手动触发会以当前选定分支的最新提交为基准构建，并创建或更新对应 tag 的 GitHub Release。

## 2. 版本号对齐规则

Windows PE 资源（`FileVersion` / `ProductVersion`）与 NSIS 安装包元数据要求三段或四段纯数字版本号，因此本仓库采用以下规则：

1. 仓库内三处版本字段始终保持相同的 `major.minor.patch` 纯数字版本号：
   - `apps/desktop/src-tauri/tauri.conf.json` 的 `version`
   - `apps/desktop/package.json` 的 `version`
   - 根目录 `Cargo.toml` 的 `[workspace.package].version`
2. 预发布标识仅放在 Git tag 中（如 `v0.1.0-alpha.1`），不写入 `tauri.conf.json`，避免 Windows NSIS / 资源编译器因 prerelease 后缀报错。
3. `release.yml` 在构建前会自动校验：tag 去掉 `v` 前缀与 `-<prerelease>` 后缀后的主版本号，必须与上述三处文件完全一致，否则立即失败退出。
4. 最终上传到 GitHub Release 的产物文件名会带上完整 tag，便于区分每个测试版：
   - `Braid-<tag>-windows-x64-setup.exe`（NSIS 每用户安装包）
   - `Braid-<tag>-windows-x64-portable.zip`（便携版压缩包，内含 `braid-desktop.exe` 与 `README.txt`）
   - `SHA256SUMS.txt`（两个产物的 SHA-256 校验清单）

## 3. 本地打包与隔离目录冒烟验证

在 Windows 本机执行以下命令可复现 Release 打包：

```powershell
# 完整质量门禁（包含 debug 构建，不打包 NSIS）
pnpm check

# 生成 Release 可执行文件与 NSIS 安装包
pnpm build:bundle
```

打包产物位于：

- Release 可执行文件：`target/release/braid-desktop.exe`
- NSIS 安装包：`target/release/bundle/nsis/Braid_<version>_x64-setup.exe`

建议使用隔离的 `BRAID_DATA_DIR` 做启动冒烟验证，避免污染日常工作数据：

```powershell
$env:BRAID_DATA_DIR = "$env:TEMP\braid-release-smoke"
.\target\release\braid-desktop.exe
```

Release 构建默认行为核验要点：

- `apps/desktop/src-tauri/src/state.rs` 的 `should_register_mock` 在 Release 构建（`cfg!(debug_assertions) == false`）下默认返回 `false`，仅注册真实 Provider（`agy`、`codex`），不会泄漏 `mock` Provider。
- 仅在显式设置 `BRAID_ENABLE_MOCK=1` 或数据库 `provider_configs.mock.enabled = true` 时才启用 `mock`（测试调试用）。
- 检查 `$env:BRAID_DATA_DIR\logs\braid-*.log` 中 `Braid desktop state initialized` 的 `providers` 字段，应仅包含真实 Provider；关闭窗口后确认无残留 `braid-desktop` 进程。

## 4. 安装、SmartScreen 提示与数据目录

### 未签名测试版 SmartScreen 提示

当前测试版尚未配置商业代码签名证书。Windows Defender SmartScreen 在首次运行安装包或便携版 `braid-desktop.exe` 时可能会弹出「Windows 已保护你的电脑」拦截提示：

1. 点击弹窗中的 **更多信息**。
2. 核对来源与 `SHA256SUMS.txt` 一致后，点击 **仍要运行**。

校验命令示例（PowerShell）：

```powershell
Get-FileHash .\Braid-v0.1.0-alpha.1-windows-x64-setup.exe -Algorithm SHA256
```

### 每用户安装与覆盖升级

- NSIS 安装器配置为 `installMode: "currentUser"`、`displayLanguageSelector: false`，并内置简体中文与英文语言包（自动跟随 Windows 系统语言）。
- 默认安装到当前用户目录（`%LOCALAPPDATA%\Braid`），**无需管理员权限**，并创建开始菜单与桌面快捷方式。
- 新版本安装包可直接覆盖安装升级，安装与卸载流程不会删除用户数据目录。

### 数据目录与运行前置条件

- **应用数据目录**：默认位于 `%APPDATA%\Braid\`（由 `crates/braid-store` 通过 Windows `FOLDERID_RoamingAppData` 解析），包含：
  - `braid.db`（工作区、任务、会话事件与配置数据库）
  - `logs/` 与 `logs/raw/`（运行日志与原始协议日志）
  - `snapshots/`（预留快照目录）
- **自定义数据目录**：启动前设置环境变量 `BRAID_DATA_DIR` 可指定独立数据目录。
- **Agent CLI 前置条件**：Braid 不存储、不代管任何 Agent 凭据，使用前请先在本机安装并完成 `agy` 或 `codex` CLI 登录；系统需具备 Microsoft Edge WebView2 Runtime（Windows 11 默认已内置）。

## 5. 后续 M4（WP-50）扩展预留

WP-38 已打通图标资源、NSIS 每用户打包与 GitHub Actions 发布流水线，为 WP-50 预留了平滑演进接口：

1. **代码签名（消除 SmartScreen 提示）**：
   - 在 `apps/desktop/src-tauri/tauri.conf.json` 的 `bundle.windows` 下配置 `certificateThumbprint` + `timestampUrl` + `tsp: true`（或使用 `signCommand` 对接 Azure Trusted Signing / SignPath / EV 证书）。
   - 证书与凭据统一通过 GitHub Actions Repository Secrets 注入，不入库。
2. **应用内自动更新（`tauri-plugin-updater`）**：
   - 启用 `bundle.createUpdaterArtifacts: true`，在 `release.yml` 中注入 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（公钥写入 `tauri.conf.json` 的 `plugins.updater.pubkey`）。
   - 自动生成 `latest.json` 更新清单并随 Release 一同上传，供客户端检测并静默/交互式升级。
3. **卸载体验增强**：
   - 如需在卸载向导中提供「是否保留 `%APPDATA%\Braid\` 数据目录」可选项，可在 `bundle.windows.nsis.installerHooks` 挂载 `.nsh` 钩子脚本实现。
