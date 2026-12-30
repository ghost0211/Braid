# Braid 桌面端发布与安装说明（Windows / macOS）

本文说明如何通过 GitHub Actions 发布 Braid 的 Windows 与 macOS（Apple Silicon）测试版（Pre-release）与正式版安装包、应用内自动更新签名与滚动清单机制，以及本地打包验证与用户安装说明。

## 1. 触发发布流程

### 方式一：推送 Git Tag（推荐）

确认目标提交已在 `main` 分支通过 CI（`.github/workflows/ci.yml`），且已完成第 3 节的签名密钥与公钥配置后，执行：

```bash
git checkout main
git pull --ff-only
git tag v0.7.6
git push origin v0.7.6
```

推送任意 `v*` 标签都会自动触发 `.github/workflows/release.yml`（工作流名 **Release Desktop**）：

- 当 tag 包含 `-` 后缀（例如 `v0.7.6-beta.1`、`v0.7.6-rc.1`）时，自动标记为 GitHub **Pre-release**。
- 当 tag 为三段稳定版本号（例如 `v0.7.6`）时，自动发布为正式 Release。

### 方式二：GitHub Actions 手动触发（应急补发）

在仓库的 **Actions → Release Desktop → Run workflow** 页面手动输入：

| 输入 | 说明 |
|---|---|
| `tag` | 目标发布标签（如 `v0.7.6`、`v0.7.6-beta.1`，必填） |
| `prerelease` | 是否标记为 Pre-release（默认 `true`） |
| `include_macos` | 是否构建并发布 macOS Apple Silicon 产物（因 GitHub 托管 macOS runner 排队拥堵，目前默认 `false`；推 `v*` tag 时也会跳过 macOS 构建，仅在手动触发并设为 `true` 时构建 macOS） |

手动触发会以当前选定分支的最新提交为基准构建，并创建或更新对应 tag 的 GitHub Release，同时刷新 `updater-manifest` 分支上的 `latest.json`。

### 流水线阶段

| Job | Runner | 作用 |
|---|---|---|
| `validate` | `ubuntu-latest` | 校验 tag 格式、三处版本号一致、`bundle.createUpdaterArtifacts` 已开启且 `plugins.updater.pubkey` 非占位公钥，输出 `tag` / `semver` / `base_version` / `prerelease` |
| `build-windows` | `windows-latest` | 跑完整质量门禁（lint / typecheck / test / check:types / cargo fmt / clippy / cargo test），构建签名 NSIS 安装包与内置 `braid.exe` 的 Portable ZIP，并上传 artifact |
| `build-macos` | `macos-latest`（Apple Silicon `arm64`） | 目前默认跳过，仅在手动 `workflow_dispatch` 且 `include_macos=true` 时运行；构建 macOS ARM64 DMG、Tauri Updater `.app.tar.gz` 及 `.sig`，校验签名与镜像，并上传 artifact |
| `publish-release` | `ubuntu-latest` | 汇总已构建的平台 artifact，合并生成 `latest.json`、`SHA256SUMS.txt` 与中英 `RELEASE_NOTES.md`，一次性发布 GitHub Release 并推送 `latest.json` 到 `updater-manifest` 分支 |

`publish-release` 只在 `validate`、`build-windows` 通过且 `build-macos` 成功或被跳过时运行。

### 发布产物

上传到 GitHub Release 的文件（双平台构建时共 8 个，仅 Windows 时 5 个）：

| 文件 | 说明 |
|---|---|
| `Braid-<tag>-windows-x64-setup.exe` | Windows NSIS 每用户安装包，通过 Tauri `bundle.externalBin` 内置 `braid.exe` CLI / 本机 MCP 服务 |
| `Braid-<tag>-windows-x64-setup.exe.sig` | Windows Updater Minisign 签名文件 |
| `Braid-<tag>-windows-x64-portable.zip` | Windows 便携版压缩包（含 `braid-desktop.exe`、`braid.exe` 与 `README.txt`） |
| `Braid-<tag>-macos-arm64.dmg` | macOS Apple Silicon DMG（含 `Braid.app`、内置 `Contents/MacOS/braid` 与 `/Applications` 链接） |
| `Braid-<tag>-macos-arm64.app.tar.gz` | macOS Tauri Updater 归档（`darwin-aarch64`） |
| `Braid-<tag>-macos-arm64.app.tar.gz.sig` | macOS Updater Minisign 签名文件 |
| `latest.json` | Tauri Updater v2 静态清单，包含 `windows-x86_64` 与（Mac 构建成功时）`darwin-aarch64` 平台项 |
| `SHA256SUMS.txt` | 覆盖本次全部发布文件的 SHA-256 校验清单 |

## 2. 版本号对齐与预发布注入规则

Windows PE 资源（`FileVersion` / `ProductVersion`）、macOS `Info.plist` 与 NSIS/DMG 元数据要求主版本稳定对齐，而 Tauri Updater 在比较 `v0.7.6-beta.1` → `v0.7.6-beta.2` 时依赖完整的 SemVer 预发布版本号：

1. 仓库内三处版本字段保持相同的 `major.minor.patch` 基础版本号：
   - `apps/desktop/src-tauri/tauri.conf.json` 的 `version`
   - `apps/desktop/package.json` 的 `version`
   - 根目录 `Cargo.toml` 的 `[workspace.package].version`
2. 预发布标识放在 Git tag 中（如 `v0.7.6-beta.1`），`validate` job 在任一构建开始前校验 tag 的基础三段版本号与上述三处完全一致。
3. Windows 构建将去掉 `v` 的完整 SemVer（如 `0.7.6-beta.1`）写入临时配置覆盖文件，通过 `tauri build --bundles nsis --config <override.json>` 注入应用元数据与自动更新版本号。
4. macOS 构建由 `scripts/build-macos.sh` 读取可选环境变量并通过 `tauri build --config <override.json>` 注入：
   - `BRAID_RELEASE_VERSION`：完整 SemVer（如 `0.7.6-beta.1`），同时写入 `.app/Contents/Info.plist`；
   - `BRAID_RELEASE_TAG`：发布 tag（如 `v0.7.6-beta.1`），用于生成 `Braid-<tag>-macos-arm64` 命名的产物；
   - `BRAID_CREATE_UPDATER=1`：开启 `bundle.createUpdaterArtifacts`，生成 `.app.tar.gz` 与 `.sig`。
   不设置任何变量时，本地 `build:mac` 行为完全不变，仅产出 `Braid-<version>-<arch>.dmg`。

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
   `tauri signer generate` 生成的 `braid-updater.key.pub` 文件内容**本身已是 Base64 编码字符串**（以 `dW50cnVzdGVk...` 开头），直接去首尾空白后完整复制填入 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（切勿重复 Base64 编码；`validate` job 会在发布前自动拦截占位公钥，避免误发无法验签的包）。
2. **配置仓库 Secrets**（GitHub 仓库 **Settings → Secrets and variables → Actions → Repository secrets**）：
   - `TAURI_SIGNING_PRIVATE_KEY`（**必填**）：粘贴 `braid-updater.key` 的完整文件内容。Windows 与 macOS 构建都要求该密钥；缺失时流水线在构建步骤直接报错，不会静默产出无法自动更新的包。
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（可选）：如果生成私钥时设置了口令，则填写对应口令；无口令时留空或不设置。
3. **敏感值保护**：工作流只在构建步骤通过 `env` 注入密钥，不打印、不写入仓库文件或日志；临时 sidecar/配置目录在 `finally` / `trap` 中清理。

### 3.3 可选 Apple Developer ID 签名与公证 Secrets

macOS 构建**不强制要求** Apple 证书或公证凭据：未配置时默认使用 ad-hoc 临时签名完成 `codesign --verify --deep --strict` 与 `hdiutil verify` 并正常产出 DMG 与 Updater 归档。配置以下任一/组合 Secrets 后，Tauri 会在 macOS runner 上自动导入临时钥匙串完成 Developer ID 签名与 Apple 公证：

| Secret | 必需性 | 说明 |
|---|---|---|
| `APPLE_CERTIFICATE` | 可选 | base64 编码的 Developer ID Application `.p12` 证书（或包含证书与私钥的 PEM） |
| `APPLE_CERTIFICATE_PASSWORD` | 配合证书 | 导出 `.p12` 时设置的密码；配置证书时必填 |
| `APPLE_SIGNING_IDENTITY` | 可选 | 证书通用名称（如 `Developer ID Application: Foo (TEAMID)`）；通常由 Tauri 从证书自动识别 |
| `APPLE_ID` | 可选（公证） | Apple ID 邮箱 |
| `APPLE_PASSWORD` | 可选（公证） | Apple ID 专用 App 密码（App-specific password） |
| `APPLE_TEAM_ID` | 可选（公证） | Apple Developer Team ID |
| `APPLE_API_ISSUER` | 可选（接口密钥公证） | App Store Connect API Issuer ID |
| `APPLE_API_KEY` | 可选（接口密钥公证） | App Store Connect API Key ID |
| `APPLE_API_KEY_PATH` | 可选（接口密钥公证） | runner 上 `.p8` 私钥文件路径（需在构建前写入 runner 临时文件） |

说明：

- Tauri 会自动创建临时钥匙串并销毁，不需要额外的 `KEYCHAIN_PASSWORD` Secret。
- 若配置了证书但未配置 `APPLE_CERTIFICATE_PASSWORD`，工作流会明确报错；未配置证书时不会尝试导入钥匙串。
- 只配置了部分公证凭据时，Tauri 会跳过公证并打印警告；要消除 macOS 首次启动安全提示，请同时配置证书与完整公证凭据。
- 证书与密码只通过 Secrets 注入，**严禁提交到仓库**，也不要在构建日志中回显。

### 3.4 Pre-release 滚动清单（`updater-manifest` 分支）

GitHub Releases 的 `/releases/latest/download/latest.json` 仅指向正式 Release，不会返回 Pre-release 测试版。为此 Braid 在 `tauri.conf.json` 中按顺序配置了双更新源：

1. `https://raw.githubusercontent.com/ghost0211/Braid/updater-manifest/latest.json`（优先，覆盖 Pre-release 与正式版）
2. `https://github.com/ghost0211/Braid/releases/latest/download/latest.json`（兜底，指向最新正式版）

每次 `release.yml` 成功发布 GitHub Release 后，都会执行 `Publish rolling updater manifest` 步骤，使用 `GITHUB_TOKEN` 将本次合并生成的 `latest.json` 以单文件孤立提交覆盖推送到 `updater-manifest` 分支，确保预发布测试版用户也能立即收到热更新推送。

双平台 `latest.json` 结构示例（`include_macos=false` 时省略 `darwin-aarch64` 项）：

```json
{
  "version": "0.7.6-beta.1",
  "notes": "Braid v0.7.6-beta.1（Pre-release 测试版）...",
  "pub_date": "2026-12-23T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<minisign signature>",
      "url": "https://github.com/ghost0211/Braid/releases/download/v0.7.6-beta.1/Braid-v0.7.6-beta.1-windows-x64-setup.exe"
    },
    "darwin-aarch64": {
      "signature": "<minisign signature>",
      "url": "https://github.com/ghost0211/Braid/releases/download/v0.7.6-beta.1/Braid-v0.7.6-beta.1-macos-arm64.app.tar.gz"
    }
  }
}
```

## 4. 本地 macOS 构建、签名与冒烟验证

### 4.1 无 Secrets 的本地构建

使用 Xcode、Node.js、pnpm 和仓库指定的 Rust 1.98.0，在仓库根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @braid/desktop build:mac
```

- 默认构建本机架构（Apple Silicon 为 `arm64`），产物位于 `target/release/bundle/macos/Braid.app` 与 `target/release/bundle/dmg/Braid-<version>-<arch>.dmg`。
- 没有配置 Apple 证书时，脚本对内置 `braid` CLI 和 `Braid.app` 做本地 ad-hoc 临时签名，并执行 `codesign --verify --deep --strict`、`braid --help` 与 `hdiutil verify`。
- 未设置 `BRAID_CREATE_UPDATER=1` 且未提供 `TAURI_SIGNING_PRIVATE_KEY` 时不生成 `.app.tar.gz` / `.sig`，本地 DMG 打包行为与此前保持一致。
- 面向 macOS 14 及以上的 Apple 芯片 Mac；应用数据目录为 `~/Library/Application Support/Braid`。

### 4.2 注入版本与生成 Updater 产物（CI 使用）

`scripts/build-macos.sh` 支持以下可选环境变量：

| 变量 | 说明 |
|---|---|
| `BRAID_RELEASE_VERSION` | 覆盖写入 `Info.plist` 的完整 SemVer（默认取 `tauri.conf.json` 的 `version`） |
| `BRAID_RELEASE_TAG` | 发布 tag，用于输出 `Braid-<tag>-macos-arm64.dmg` / `.app.tar.gz` 命名；不设置时 DMG 沿用 `Braid-<version>-<arch>.dmg` |
| `BRAID_CREATE_UPDATER` | 设为 `1` 时启用 `bundle.createUpdaterArtifacts` 并强制校验 `.app.tar.gz.sig` 非空；设为 `0` 可显式关闭；未设置但提供 `TAURI_SIGNING_PRIVATE_KEY` 时自动开启 |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri Updater Minisign 私钥内容（启用 Updater 时必填） |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥口令（可选） |
| `APPLE_CERTIFICATE` / `APPLE_CERTIFICATE_PASSWORD` | 可选 Developer ID 证书（Tauri 自动导入临时钥匙串） |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | 可选 Apple 公证凭据；或使用 `APPLE_API_ISSUER` / `APPLE_API_KEY` / `APPLE_API_KEY_PATH` |

本地验证 CI 同款产物（测试密钥请放在临时目录，测完立即清理）：

```bash
TMP_KEY_DIR="$(mktemp -d)"
pnpm --filter @braid/desktop exec tauri signer generate --ci -w "$TMP_KEY_DIR/test.key"

BRAID_RELEASE_VERSION="0.7.6-beta.1" \
BRAID_RELEASE_TAG="v0.7.6-beta.1" \
BRAID_CREATE_UPDATER=1 \
TAURI_SIGNING_PRIVATE_KEY="$(cat "$TMP_KEY_DIR/test.key")" \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" \
pnpm --filter @braid/desktop build:mac

rm -rf "$TMP_KEY_DIR"
```

在 CI 或本地启用 Updater 且未配置 Apple 证书时，脚本会在 Tauri 打包阶段以 `signingIdentity: "-"` 对应用与 sidecar 做 ad-hoc 签名，再生成 `.app.tar.gz`，确保 Updater 归档中的 `.app` 已带签名；随后脚本仍执行 `codesign --verify --deep --strict` 并校验 `.sig` 非空。

### 4.3 Apple Developer ID 签名与公证（可选）

本地已把 Developer ID Application 证书安装到登录钥匙串时，可设置 `APPLE_SIGNING_IDENTITY`，或通过 Tauri 支持的环境变量在 CI 中使用 Secrets：

```bash
export APPLE_CERTIFICATE="$(base64 < developer-id.p12 | tr -d '\n')"
export APPLE_CERTIFICATE_PASSWORD="<p12 password>"
export APPLE_ID="you@example.com"
export APPLE_PASSWORD="<app-specific password>"
export APPLE_TEAM_ID="<TEAMID>"
BRAID_RELEASE_VERSION="0.7.6" BRAID_CREATE_UPDATER=1 \
TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.braid-signing/braid-updater.key)" \
pnpm --filter @braid/desktop build:mac
```

配置证书与公证凭据后，Tauri 会在打包时签名并上传 Apple 公证、staple 公证票据；脚本检测到 `APPLE_CERTIFICATE` 或 `APPLE_SIGNING_IDENTITY` 后不会再覆盖签名。

### 4.4 macOS 首次启动与数据目录

- 打开 DMG，将 `Braid.app` 拖入 Applications；镜像内含 `/Applications` 链接与内置 `Contents/MacOS/braid`（本地 MCP / CLI）。
- **未配置 Apple Developer ID 与公证的构建**使用 ad-hoc 临时签名。首次打开若被 Gatekeeper 拦截，可执行：

```bash
xattr -cr /Applications/Braid.app
open /Applications/Braid.app
```

  或前往「系统设置 → 隐私与安全性 → 仍要打开」。配置 Apple 证书与公证的构建不会出现该提示。
- 应用数据（SQLite 数据库、日志与快照）默认位于 `~/Library/Application Support/Braid`；可通过 `BRAID_DATA_DIR` 指定隔离目录。
- 默认关闭窗口后任务与网关继续运行；点击程序坞图标恢复窗口，`⌘Q` 退出（可在设置中改为关窗即退出）。

## 5. 本地 Windows 签名打包与隔离目录冒烟验证

### 5.1 常规质量门禁与未签名本地构建

```powershell
# 完整质量门禁（包含 debug 构建，不打包 NSIS）
pnpm check

# 生成本地 Release 可执行文件与 NSIS 安装包（经 scripts/build-bundle.mjs 自动编译并打包同目录 braid.exe）
pnpm build:bundle
```

### 5.2 本地临时密钥签名打包与 Pre-release 版本注入验证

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
    version = "0.7.6-beta.1"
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

本地打包产物位于：

- Release 可执行文件：`target/release/braid-desktop.exe`
- NSIS 安装包：`target/release/bundle/nsis/Braid_<version>_x64-setup.exe`
- Minisign 签名文件：`target/release/bundle/nsis/Braid_<version>_x64-setup.exe.sig`

### 5.3 隔离数据目录启动冒烟

建议使用隔离的 `BRAID_DATA_DIR` 做启动冒烟验证，避免污染日常工作数据：

```powershell
$env:BRAID_DATA_DIR = "$env:TEMP\braid-release-smoke"
.\target\release\braid-desktop.exe
```

Release 构建默认行为核验要点：

- `apps/desktop/src-tauri/src/state.rs` 的 `should_register_mock` 在 Release 构建（`cfg!(debug_assertions) == false`）下默认返回 `false`，默认注册 `agy`、`codex`、`claude`、`opencode`、`pi`、`kimi`、`minimax` 以及已配置的自定义 ACP 与 SSH Provider。
- 仅在显式设置 `BRAID_ENABLE_MOCK=1` 或数据库 `provider_configs.mock.enabled = true` 时才启用 `mock`（测试调试用）。
- 检查 `$env:BRAID_DATA_DIR\logs\braid-*.log` 中 `Braid desktop state initialized` 的 `providers` 字段，应仅包含真实 Provider；选择「文件 → 退出」后确认无残留 `braid-desktop` 或该实例的 WebView2 子进程。

## 6. Windows 安装、SmartScreen 提示与数据目录

### 未签名测试版 SmartScreen 提示

当前 Windows 测试版尚未配置商业代码签名证书。Windows Defender SmartScreen 在首次运行安装包或便携版 `braid-desktop.exe` 时可能会弹出「Windows 已保护你的电脑」拦截提示：

1. 点击弹窗中的 **更多信息**。
2. 核对来源与 `SHA256SUMS.txt` 一致后，点击 **仍要运行**。

校验命令示例（PowerShell）：

```powershell
Get-FileHash .\Braid-v0.7.6-windows-x64-setup.exe -Algorithm SHA256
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

### Provider 与运行前置条件

Windows 需要 Microsoft Edge WebView2 Runtime。Windows 11 通常已内置，可在「设置 → Provider」检查适配器状态或指定可执行文件路径。macOS 通过 Finder 启动时会自动补齐系统、Homebrew 与常用用户级工具目录，无需从终端启动。

| 本地 Provider | CLI 及会话协议 | 准备方式 |
|---|---|---|
| Antigravity（`agy`） | `agy acp` | 安装 Antigravity CLI，在 CLI 中完成登录。 |
| Codex（`codex`） | `codex app-server` | 安装 Codex CLI，在 CLI 中完成登录。 |
| Claude Code（`claude`） | 原生 `stream-json` | 安装 Claude Code CLI，完成登录或配置 Anthropic 兼容网关环境变量。 |
| OpenCode（`opencode`） | `opencode acp` | 安装 OpenCode CLI，并在 OpenCode 内配置所需模型及认证。 |
| Pi（`pi`） | `pi --mode rpc` | 安装 Pi CLI，并在 Pi 内配置模型供应方及认证。 |
| Kimi Code（`kimi`） | `kimi acp` | 安装 Kimi Code CLI，在终端完成登录。 |
| MiniMax Code（`mcode`） | `mcode acp` | 安装 MiniMax Code CLI，在终端运行 `mcode login`。 |

SSH 工作区通过系统 OpenSSH 客户端连接，支持远端 `agy`、`codex`、`opencode`、`pi` 及自定义远程 ACP Agent。先在终端验证主机指纹、SSH 登录及远端 CLI，再在「设置 → Provider → SSH 主机」登记主机和远端命令。Braid 使用 SSH 与外部 CLI 已配置的认证。

### NSIS 默认卸载与历史数据保留

「已安装的应用」中的默认卸载会移除安装目录中的程序、相关快捷方式和卸载注册项，并保留 `%APPDATA%\Braid` 下的数据库与日志。若卸载向导显示「删除应用数据」，验证时保持默认未选中。打包使用 Tauri 的默认 NSIS 模板，模板的显式数据清理路径由 bundle ID `dev.braid.desktop` 决定，Braid 的历史数据库由应用独立解析为 `%APPDATA%\Braid\braid.db`。可在生成的 `target/release/nsis/x64/installer.nsi` 核对 `Section Uninstall`，以及 [Tauri 的卸载模板](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi#L880-L964)。

在独立 Windows 测试账户中用默认数据路径创建一条测试会话，从「文件 → 退出」退出并记录 `braid.db` 和日志文件的 SHA-256。通过 Windows「已安装的应用」按默认选项卸载，检查安装目录及实际创建的快捷方式已移除，两类数据文件的路径与哈希相同。重新安装并确认测试会话仍可打开。

### 已发布版本核验

GitHub Release 记录显示 `v0.1.0-alpha.6` 于 2026-12-08 由 Actions 发出，标记为 Pre-release，目标提交为 `74956df`，发布说明覆盖 NSIS、便携版、SHA-256 和签名更新入口。[v0.1.0-alpha.6](https://github.com/ghost0211/Braid/releases/tag/v0.1.0-alpha.6)

本机的已安装可执行文件报告 `0.1.0-alpha.6`。使用独立应用数据目录及 WebView2 profile 启动后可进入初始引导，通过「文件 → 退出」得到退出码 0。WP-51 的本地构建已产出 `Braid_0.1.0_x64-setup.exe`，生成脚本中的安装与卸载路径已核对。签名更新与独立账户的默认卸载验证列入正式版门禁。

## 7. 发布前检查清单

- [ ] 在目标 `main` 提交运行 `pnpm check`，独立运行 `pnpm e2e`，检查 GitHub Actions CI 的 Windows 与 Ubuntu 结果；若需发布 macOS 产物，确认 `macos-latest` 为 Apple Silicon 且 `include_macos` 未被误设为 `false`。
- [ ] 确认 Cargo workspace、桌面 `package.json`、Tauri 配置三处版本一致为同一基础版本。正式版 tag 为三段版本（如 `v0.7.6`），Release 工作流的 prerelease 标志为 false。
- [ ] 检查 Release 使用配置好的 Minisign 公钥（非占位符）与对应 Actions 私钥；确认 Windows 与 macOS 必需 Secrets 已配置，可选 Apple 证书/公证 Secrets 按需配置且未泄露。
- [ ] 确认 Windows `NSIS`、`.sig`、便携 ZIP 与 macOS DMG、`.app.tar.gz`、`.app.tar.gz.sig`、合并后的双平台 `latest.json` 及 `SHA256SUMS.txt` 全部生成；版本与 `Info.plist` / 应用内「关于」/ 清单一致。
- [ ] 下载公开产物并逐项与 `SHA256SUMS.txt` 对照。校验 `latest.json` 中 `platforms.windows-x86_64` 与 `platforms.darwin-aarch64` 的 URL 指向正式版对应产物，签名文件与安装包匹配；macOS 产物可用 `codesign --verify --deep --strict`、`hdiutil verify` 检查，Windows 若为 Authenticode 签名版本可用 `Get-AuthenticodeSignature` 检查状态和时间戳。
- [ ] 在干净 Windows 测试账户验证每用户安装、便携版启动、覆盖升级、默认卸载及重新安装后历史会话保留；对本地 Provider 与远端 SSH 的检测、创建会话及退出分别执行冒烟。
- [ ] 在干净的 Apple Silicon Mac 上挂载 DMG、拖入 Applications、首次启动并按需执行 `xattr -cr /Applications/Braid.app` 或「隐私与安全性 → 仍要打开」，确认窗口、内置 `braid --help`、本地 MCP 与 Agent 会话可用。
- [ ] 从已签名的 `v0.1.0-alpha.6` NSIS 版本测试「帮助 → 检查更新…」，确认更新提示、Minisign 验签、覆盖安装、重启显示新版本和原会话可读；macOS 同理验证 `darwin-aarch64` 更新；核对滚动清单与稳定版清单一致，再重复检查并确认已是最新版。

## 8. 后续扩展

1. **Windows 商业代码签名（消除 SmartScreen 提示）**：
   - 在 `apps/desktop/src-tauri/tauri.conf.json` 的 `bundle.windows` 下配置 `certificateThumbprint` + `timestampUrl` + `tsp: true`（或使用 `signCommand` 对接 Azure Trusted Signing / SignPath / EV 证书）。
   - 证书与凭据统一通过 GitHub Actions Repository Secrets 注入，不入库。
2. **macOS Developer ID 签名与公证常开**：
   - 配置 3.3 节的 `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD` 与公证 Secrets 后即可消除首次启动 Gatekeeper 提示；证书同样只通过 Secrets 注入。
3. **卸载体验增强**：
   - 如需在 Windows 卸载向导中提供「是否保留 `%APPDATA%\Braid\` 数据目录」可选项，可在 `bundle.windows.nsis.installerHooks` 挂载 `.nsh` 钩子脚本实现。
