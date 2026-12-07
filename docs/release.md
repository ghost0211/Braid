# Braid Windows 发布与安装说明

本文说明如何通过 GitHub Actions 发布 Braid 的 Windows 测试版（Pre-release）与正式版安装包、应用内自动更新签名与滚动清单机制，以及本地打包验证与用户安装说明。

## 1. 触发发布流程

### 方式一：推送 Git Tag（推荐）

确认目标提交已在 `main` 分支通过 CI（`.github/workflows/ci.yml`），且已完成第 3 节的签名密钥与公钥配置后，执行：

```bash
git checkout main
git pull --ff-only
git tag v0.1.0-alpha.2
git push origin v0.1.0-alpha.2
```

推送任意 `v*` 标签都会自动触发 `.github/workflows/release.yml`：

- 当 tag 包含 `-` 后缀（例如 `v0.1.0-alpha.2`、`v0.1.0-beta.1`、`v0.1.0-rc.1`）时，自动标记为 GitHub **Pre-release**。
- 当 tag 为三段稳定版本号（例如 `v0.1.0`）时，自动发布为正式 Release。

### 方式二：GitHub Actions 手动触发（应急补发）

在仓库的 **Actions → Release Windows → Run workflow** 页面手动输入：

- `tag`：目标发布标签（如 `v0.1.0-alpha.2`）
- `prerelease`：是否标记为 Pre-release（默认 `true`）

手动触发会以当前选定分支的最新提交为基准构建，并创建或更新对应 tag 的 GitHub Release，同时刷新 `updater-manifest` 分支上的 `latest.json`。

## 2. 版本号对齐与预发布注入规则

Windows PE 资源（`FileVersion` / `ProductVersion`）与 NSIS 安装包元数据要求主版本稳定对齐，而 Tauri Updater 在比较 `v0.1.0-alpha.1` → `v0.1.0-alpha.2` 时依赖完整的 SemVer 预发布版本号：

1. 仓库内三处版本字段保持相同的 `major.minor.patch` 基础版本号：
   - `apps/desktop/src-tauri/tauri.conf.json` 的 `version`
   - `apps/desktop/package.json` 的 `version`
   - 根目录 `Cargo.toml` 的 `[workspace.package].version`
2. 预发布标识放在 Git tag 中（如 `v0.1.0-alpha.2`），`release.yml` 在构建前先校验 tag 的基础三段版本号与上述三处完全一致。
3. 构建 NSIS 安装包时，`release.yml` 将去掉 `v` 的完整 SemVer（如 `0.1.0-alpha.2`）写入临时配置覆盖文件，并通过 `tauri build --bundles nsis --config <override.json>` 注入应用元数据与自动更新版本号，从而保证应用运行时 `getVersion()` 与 `tauri-plugin-updater` 能精确比较预发布递增版本。
4. 最终上传到 GitHub Release 的产物共 5 个文件：
   - `Braid-<tag>-windows-x64-setup.exe`（NSIS 每用户安装包）
   - `Braid-<tag>-windows-x64-setup.exe.sig`（Minisign 更新签名文件）
   - `Braid-<tag>-windows-x64-portable.zip`（便携版压缩包，内含 `braid-desktop.exe` 与 `README.txt`）
   - `latest.json`（Tauri Updater v2 静态清单）
   - `SHA256SUMS.txt`（全部发布产物的 SHA-256 校验清单）

## 3. 应用内自动更新密钥与滚动清单机制

Braid 已接入 `tauri-plugin-updater` 与 `tauri-plugin-process`，客户端启动后（仅桌面端生产构建）延迟 5 秒静默检查更新，也可随时在标题栏「文件 / 帮助 → 检查更新…」或「关于 Braid」手动触发。

### 3.1 首次生成正式 Minisign 签名密钥对

请维护者在本地安全目录生成一对正式 Minisign 密钥（**严禁将私钥文件放入仓库或提交进 Git**）：

```powershell
$keyDir = Join-Path $HOME ".braid-signing"
New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
pnpm --filter @braid/desktop exec tauri signer generate -w (Join-Path $keyDir "braid-updater.key")
```

命令会生成两个文件：

- 私钥：`braid-updater.key`（若设置了口令，请妥善保管密码）
- 公钥：`braid-updater.key.pub`

### 3.2 写入公钥并配置 GitHub Actions Secrets

1. **写入公钥到 `tauri.conf.json`**：
   `tauri signer generate` 生成的 `braid-updater.key.pub` 文件内容**本身已是 Base64 编码字符串**（以 `dW50cnVzdGVk...` 开头），直接去首尾空白后完整复制填入 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（切勿重复 Base64 编码；注意 `release.yml` 会在发布前自动拦截占位公钥，避免误发无法验签的包）。
2. **配置仓库 Secrets**（GitHub 仓库 **Settings → Secrets and variables → Actions → Repository secrets**）：
   - `TAURI_SIGNING_PRIVATE_KEY`（必填）：粘贴 `braid-updater.key` 的完整文件内容。
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（可选）：如果生成私钥时设置了口令，则填写对应口令；无口令时留空或不设置。

### 3.3 Pre-release 滚动清单（`updater-manifest` 分支）

GitHub Releases 的 `/releases/latest/download/latest.json` 仅指向正式 Release，不会返回 Pre-release 测试版。为此 Braid 在 `tauri.conf.json` 中按顺序配置了双更新源：

1. `https://raw.githubusercontent.com/ghost0211/Braid/updater-manifest/latest.json`（优先，覆盖 Pre-release 与正式版）
2. `https://github.com/ghost0211/Braid/releases/latest/download/latest.json`（兜底，指向最新正式版）

每次 `release.yml` 成功发布 GitHub Release 后，都会执行 `Publish rolling updater manifest` 步骤，使用 `GITHUB_TOKEN` 将本次生成的 `latest.json` 以单文件孤立提交覆盖推送到 `updater-manifest` 分支，确保预发布测试版用户也能立即收到热更新推送。

## 4. 本地签名打包与隔离目录冒烟验证

### 4.1 常规质量门禁与未签名本地构建

```powershell
# 完整质量门禁（包含 debug 构建，不打包 NSIS）
pnpm check

# 生成本地 Release 可执行文件与 NSIS 安装包
pnpm build:bundle
```

### 4.2 本地临时密钥签名打包与 Pre-release 版本注入验证

使用系统临时目录生成一次性测试密钥验证签名打包与 `latest.json` 生成，测完立即删除临时目录（切勿在仓库内创建密钥文件）：

```powershell
$tmpDir = Join-Path $env:TEMP ("braid-updater-smoke-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

try {
  $keyPath = Join-Path $tmpDir "test.key"
  pnpm --filter @braid/desktop exec tauri signer generate --ci -w $keyPath

  $pubB64 = (Get-Content -Raw -Encoding utf8 "$keyPath.pub").Trim()

  $overridePath = Join-Path $tmpDir "override.json"
  @{
    version = "0.1.0-alpha.2"
    plugins = @{
      updater = @{
        pubkey = $pubB64
      }
    }
  } | ConvertTo-Json -Depth 5 | Set-Content -Path $overridePath -Encoding utf8

  $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -Raw -Encoding utf8 $keyPath).Trim()
  $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""

  pnpm --filter @braid/desktop exec tauri build --bundles nsis --config $overridePath

  Get-ChildItem "target/release/bundle/nsis" | Format-Table Name, Length -AutoSize
} finally {
  Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
  Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
}
```

打包产物位于：

- Release 可执行文件：`target/release/braid-desktop.exe`
- NSIS 安装包：`target/release/bundle/nsis/Braid_<version>_x64-setup.exe`
- Minisign 签名文件：`target/release/bundle/nsis/Braid_<version>_x64-setup.exe.sig`

### 4.3 隔离数据目录启动冒烟

建议使用隔离的 `BRAID_DATA_DIR` 做启动冒烟验证，避免污染日常工作数据：

```powershell
$env:BRAID_DATA_DIR = "$env:TEMP\braid-release-smoke"
.\target\release\braid-desktop.exe
```

Release 构建默认行为核验要点：

- `apps/desktop/src-tauri/src/state.rs` 的 `should_register_mock` 在 Release 构建（`cfg!(debug_assertions) == false`）下默认返回 `false`，仅注册真实 Provider（`agy`、`codex`），不会泄漏 `mock` Provider。
- 仅在显式设置 `BRAID_ENABLE_MOCK=1` 或数据库 `provider_configs.mock.enabled = true` 时才启用 `mock`（测试调试用）。
- 检查 `$env:BRAID_DATA_DIR\logs\braid-*.log` 中 `Braid desktop state initialized` 的 `providers` 字段，应仅包含真实 Provider；关闭窗口后确认无残留 `braid-desktop` 进程。

## 5. 安装、SmartScreen 提示与数据目录

### 未签名测试版 SmartScreen 提示

当前测试版尚未配置商业代码签名证书。Windows Defender SmartScreen 在首次运行安装包或便携版 `braid-desktop.exe` 时可能会弹出「Windows 已保护你的电脑」拦截提示：

1. 点击弹窗中的 **更多信息**。
2. 核对来源与 `SHA256SUMS.txt` 一致后，点击 **仍要运行**。

校验命令示例（PowerShell）：

```powershell
Get-FileHash .\Braid-v0.1.0-alpha.2-windows-x64-setup.exe -Algorithm SHA256
```

### 每用户安装与覆盖升级

- NSIS 安装器配置为 `installMode: "currentUser"`、`displayLanguageSelector: false`，并内置简体中文与英文语言包（自动跟随 Windows 系统语言）。
- 默认安装到当前用户目录（`%LOCALAPPDATA%\Braid`），**无需管理员权限**，并创建开始菜单与桌面快捷方式。
- 应用内自动更新使用 `windows.installMode: "passive"`，在用户确认（若存在运行中/待审批任务会二次确认）后自动校验 Minisign 签名并静默/进度条覆写安装升级，不会删除用户数据目录。

### 数据目录与运行前置条件

- **应用数据目录**：默认位于 `%APPDATA%\Braid\`（由 `crates/braid-store` 通过 Windows `FOLDERID_RoamingAppData` 解析），包含：
  - `braid.db`（工作区、任务、会话事件与配置数据库）
  - `logs/` 与 `logs/raw/`（运行日志与原始协议日志）
  - `snapshots/`（预留快照目录）
- **自定义数据目录**：启动前设置环境变量 `BRAID_DATA_DIR` 可指定独立数据目录。
- **Agent CLI 前置条件**：Braid 不存储、不代管任何 Agent 凭据，使用前请先在本机安装并完成 `agy` 或 `codex` CLI 登录；系统需具备 Microsoft Edge WebView2 Runtime（Windows 11 默认已内置）。

## 6. 后续扩展预留（WP-50）

1. **商业代码签名（消除 SmartScreen 提示）**：
   - 在 `apps/desktop/src-tauri/tauri.conf.json` 的 `bundle.windows` 下配置 `certificateThumbprint` + `timestampUrl` + `tsp: true`（或使用 `signCommand` 对接 Azure Trusted Signing / SignPath / EV 证书）。
   - 证书与凭据统一通过 GitHub Actions Repository Secrets 注入，不入库。
2. **卸载体验增强**：
   - 如需在卸载向导中提供「是否保留 `%APPDATA%\Braid\` 数据目录」可选项，可在 `bundle.windows.nsis.installerHooks` 挂载 `.nsh` 钩子脚本实现。
