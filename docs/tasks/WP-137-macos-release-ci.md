# WP-137：macOS ARM64 自动发版 CI 流水线（双平台 Release 与 `latest.json`）

- **分支**：`wp/137-macos-release-ci`
- **工作区**：`/home/chentao/projects/Braid-wp137`
- **契约版本**：**零契约变更**（纯 CI / 打包脚本 / 发版文档，零业务源码变更，零新增依赖）
- **并行隔离**：与 `WP-136`、`WP-139`、`WP-141` 100% 零文件交集。

---

## 1. 背景与目标

目前 Braid 的 [.github/workflows/release.yml](../../.github/workflows/release.yml) 仅包含 `windows-latest` 构建，而 macOS 端已在 WP-52 落地完整源码适配与本机打包脚本 `scripts/build-macos.sh`（支持 Apple Silicon `arm64` DMG 与随包内置 `braid` CLI）。本工作包补齐 GitHub Actions 自动化双平台发版流水线：

1. **三阶段 Release 流水线（`.github/workflows/release.yml`）**：
   - 工作流改名为 `Release Desktop`（仍由 `push` tags `v*` 与 `workflow_dispatch` 触发）；
   - `workflow_dispatch` 新增布尔输入 `include_macos`（默认 `true`，允许私有仓库或临时热修时按需跳过 macOS runner 节省 CI 分钟数）；
   - **`validate`（轻量校验，跑在 `ubuntu-latest` 或在各构建前统一校验）**：校验 `tag` 格式、`Cargo.toml` / `apps/desktop/package.json` / `apps/desktop/src-tauri/tauri.conf.json` 版本一致、`createUpdaterArtifacts` 与非占位 `pubkey`，输出 `tag` / `semver` / `base_version` / `prerelease`；
   - **`build-windows`（`windows-latest`）**：保留现有全部质量门禁（`pnpm lint` / `typecheck` / `test` / `check:types` / `cargo fmt` / `clippy` / `cargo test --workspace`）与签名 NSIS 安装包 + Portable ZIP（含 `braid.exe`）构建逻辑，并作为 workflow artifact 上传；
   - **`build-macos`（`macos-latest`，即 Apple Silicon `aarch64-apple-darwin`，受 `include_macos != false` 控制）**：
     - 安装 pnpm / Node 24 / Rust 1.98.0 与 Cargo 缓存；
     - 复用/扩展 `scripts/build-macos.sh`：支持在提供 `TAURI_SIGNING_PRIVATE_KEY`（与可选 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）时，用 Tauri 打包同时生成：
       - `Braid-<tag>-macos-arm64.dmg`（内含 `Braid.app` + `Contents/MacOS/braid` + `/Applications` 链接）；
       - Tauri Updater 归档 `Braid-<tag>-macos-arm64.app.tar.gz` 及其签名 `Braid-<tag>-macos-arm64.app.tar.gz.sig`（用于 `latest.json` 中的 `darwin-aarch64` 平台项）；
     - 兼容 **无 Apple Developer ID 证书**（默认 ad-hoc 签名并 `codesign --verify --deep --strict` + `hdiutil verify`）以及 **可选配置 Apple Developer ID 证书/公证 Secrets**（当 Secrets 存在时自动导入钥匙串签名与公证，不强制要求缺失时报错）；
     - 上传 macOS 产物 artifact；
   - **`publish-release`（`ubuntu-latest`，`needs: [validate, build-windows, build-macos]`，使用 `if: always() && needs.validate.result == 'success' && needs.build-windows.result == 'success' && (needs.build-macos.result == 'success' || needs.build-macos.result == 'skipped')`）**：
     - 下载 Windows 与（若有）macOS artifacts；
     - 合并生成包含 `windows-x86_64` 与（若有）`darwin-aarch64` 双平台的 `latest.json`；
     - 合并生成覆盖全部发布文件的 `SHA256SUMS.txt`；
     - 生成中英清晰的双平台 `RELEASE_NOTES.md`（Windows SmartScreen 说明 + macOS 临时签名首次打开说明 `xattr -cr /Applications/Braid.app` 或「隐私与安全性 → 仍要打开」）；
     - 通过 `softprops/action-gh-release@v2` 一次性发布 GitHub Release，并推送双平台 `latest.json` 至滚动分支 `updater-manifest`。
2. **脚本与配置增强（`scripts/build-macos.sh`、`scripts/build-bundle.mjs`、`apps/desktop/src-tauri/tauri.macos.conf.json`）**：
   - 确保 `pnpm --filter @braid/desktop build:mac` 在开发者本地 MacBook 上无任何 Secrets 环境变量时仍可 100% 沿用既有行为产出 DMG；
   - 新增可选环境变量/参数（如 `BRAID_RELEASE_VERSION` / `BRAID_CREATE_UPDATER=1`），供 CI 注入 release semver、生成 updater `.app.tar.gz` + `.sig` 并校验签名文件非空；
   - 严禁在 `tauri.macos.conf.json` 破坏本地 dev 或调试构建。
3. **发版文档同步（`docs/release.md`）**：
   - 补全双平台发版说明、Secrets 列表（必选 `TAURI_SIGNING_PRIVATE_KEY` + 可选 Apple 证书/公证 Secrets）、`include_macos` 开关与 macOS 首次启动指引。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `.github/workflows/release.yml`
- `scripts/build-macos.sh`
- `scripts/build-bundle.mjs`（仅在需要透传版本或 updater 配置时做最小向后兼容修改）
- `apps/desktop/src-tauri/tauri.macos.conf.json`（按需）
- `docs/release.md`
- `docs/handoff/WP-137.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/**`、`packages/**`、`apps/desktop/src/**`、`marketplace/**`

---

## 3. 验收标准

1. **YAML 与脚本静态校验**：
   - `.github/workflows/release.yml` 通过 YAML 语法解析（Python `yaml.safe_load` / `node` 校验）且无拼写错误、无未闭合引用、无过时 action 写法；
   - `sh -n scripts/build-macos.sh` 语法通过，脚本具备可执行权限；
   - 若修改 `scripts/build-bundle.mjs`，保持 `node --check scripts/build-bundle.mjs` 与 Biome 检查通过。
2. **关键逻辑自检**：
   - 验证 `publish-release` 合并脚本在「Windows + macOS 双产物」和「仅 Windows（`include_macos=false`）」两种输入下都能生成合法 JSON 格式的 `latest.json`（含正确的 `platforms.windows-x86_64` 与可选 `platforms.darwin-aarch64`）和完整 `SHA256SUMS.txt`；
   - 核实 `release.yml` 中 `TAURI_SIGNING_PRIVATE_KEY` 等敏感 Secrets 绝不回显到日志，且 `braid` sidecar 临时目录在 `finally`/`trap` 中必然清理。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-137.md`，在本分支提交，不推送、不合并 `main`。
