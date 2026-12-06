# WP-38 Windows 测试版打包与 GitHub Actions 发布流水线

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.5 / W5-E（测试版发版基建，前置释放 WP-50 打包部分） |
| 类型 | 工程 / Rust 配置 / CI |
| 依赖 | WP-37 已合并 |
| 预估 | 1 会话·天 |
| 分支 | `wp/38-ci-release` |

## 目标
把 Braid 从仅能 `pnpm dev` 运行升级为**可通过 GitHub Actions 自动构建并发布 Windows 测试版（Pre-release）安装包**，让用户装上独立版 Braid 来正式开发 Braid 自己（自举）。

## 负责范围
- `apps/desktop/src-tauri/icons/**`（高清应用图标组）
- `apps/desktop/src-tauri/tauri.conf.json`（开启 `bundle` 与 NSIS 每用户安装配置）
- `apps/desktop/package.json`、根目录 `package.json`（新增 `build:bundle` 脚本，保留 `build` 的 `--no-bundle` 不拖慢 `pnpm check`）
- `.github/workflows/ci.yml`（新增：push/PR 自动校验）
- `.github/workflows/release.yml`（新增：推送 `v*` tag 或手动触发，在 `windows-latest` 自动构建并发布 GitHub Release / Pre-release）
- `docs/release.md`（新增：测试版发布步骤、安装与 SmartScreen 提示、数据目录保留说明）
- 如需补充打包配置静态断言单测，可在 `apps/desktop/src-tauri/src/state.rs` 的 `tests` 中追加（不要破坏已有 `window_config_*` 与 `capabilities_*` 断言）

### 严禁修改
- 任何业务功能代码、契约（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`docs/STATUS.md`。
- **不要执行 `git tag`、不要推送远端**（合入 `main` 后由主控等用户确认后统一打 `v0.1.0-alpha.1` 触发 CI）。

## 交付物与设计细则

### 1. 高清应用图标组（`apps/desktop/src-tauri/icons/`）
- 替换现有 32×32 占位图，设计一枚克制、极简、有辨识度的 Braid 编织/交汇几何图标（可复用矢量 SVG 源文件，例如放 `apps/desktop/src-tauri/icons/braid.svg`，贴合 WP-36 极简审美与蓝绿交织品牌色，在 Windows 浅/深色任务栏均清晰）。
- 产出标准 Tauri v2 图标文件并确保全为合法 RGBA PNG / 多帧 ICO：
  - `icon.png`（512×512）
  - `128x128@2x.png`（256×256）
  - `128x128.png`（128×128）
  - `32x32.png`（32×32）
  - `icon.ico`（包含 16、24、32、48、64、128、256 多帧，保证任务栏、桌面快捷方式与资源管理器缩放清晰）
- 可使用 `pnpm --filter @braid/desktop exec tauri icon <svg或512png路径>` 或脚本生成；同步更新 `apps/desktop/index.html` 的 favicon（若需要）。

### 2. Tauri Windows NSIS 打包配置（`tauri.conf.json` + `package.json`）
- `apps/desktop/src-tauri/tauri.conf.json`：
  - `"bundle.active": true`
  - `"bundle.targets": ["nsis"]`
  - `"bundle.icon": ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.ico", "icons/icon.png"]`
  - `"bundle.publisher"` / `"bundle.shortDescription"` / `"bundle.copyright"` 填写规范中文/英文应用元信息。
  - `"bundle.windows.nsis"`：
    - `"installMode": "currentUser"`（安装到 `%LOCALAPPDATA%\Braid` 或每用户目录，**无需管理员权限**，覆盖升级时不清空 `%APPDATA%\Braid\` 数据目录）
    - `"displayLanguageSelector": false`
    - 确认所填字段全部符合 `@tauri-apps/cli@2.13.0` 的 JSON schema，并实测能打出安装程序。
  - **务必保留**已有窗口配置：`label: "main"`, `decorations: false`, `dragDropEnabled: false`, `minWidth: 720`, `minHeight: 520`（已有单测强制校验）。
- 脚本：
  - `apps/desktop/package.json`：保留 `"build": "tauri build --no-bundle"`（保证 `pnpm check` 仍快速构建 debug exe 不打包安装包），新增 `"build:bundle": "tauri build --bundles nsis"`。
  - 根目录 `package.json`：新增 `"build:bundle": "pnpm --filter @braid/desktop build:bundle"`。
- 核对 Release 构建默认行为：确认 `state.rs` 的 `should_register_mock` 在 Release 构建下默认不注册 `mock` Provider（仅在 `BRAID_ENABLE_MOCK=1` 时启用），无需改动则记录核对结论。

### 3. GitHub Actions CI 工作流（`.github/workflows/ci.yml`）
- 触发：`push` 到 `main` 与 `pull_request`（跳过仅改 `docs/**` 的纯文档提交可选，或全量触发保证安全）。
- Runner：`windows-latest`，设 `concurrency` 取消同一分支过期运行。
- 步骤：
  1. `actions/checkout@v4`
  2. `pnpm/action-setup@v4`（自动读取根 `package.json` 的 `packageManager`）+ `actions/setup-node@v4`（Node 24 + `cache: pnpm`）
  3. `dtolnay/rust-toolchain@stable`（带 `components: rustfmt, clippy`）+ `Swatinem/rust-cache@v2`
  4. `pnpm install --frozen-lockfile`
  5. `pnpm check`

### 4. GitHub Actions 测试版发布工作流（`.github/workflows/release.yml`）
- 触发：
  - `push.tags: ['v*']`（例如 `v0.1.0-alpha.1`）
  - `workflow_dispatch`（允许手动输入 `tag` 与 `prerelease` 布尔值，便于应急补发）
- 权限：`permissions: { contents: write }`
- Runner：`windows-latest`
- 步骤：
  1. 同 `ci.yml` 准备 Node 24、pnpm、Rust stable 与缓存；`pnpm install --frozen-lockfile`。
  2. 版本号校验与注入说明：
     - 若 tag 为 `v0.1.0-alpha.1`，确认 Tauri `tauri.conf.json` 的 `version`（`0.1.0`）与 tag 主版本号一致（避免 Windows NSIS/PE 资源因 prerelease 后缀报错）；或校验实测 Tauri 2.13 对带 prerelease 的版本支持情况，并在 `docs/release.md` 写明规则。
  3. 运行核心质量门禁：`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm --filter @braid/protocol-ts check:types`、`cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`。
  4. 执行 `pnpm build:bundle` 生成 Release 版 NSIS 安装包（`target/release/bundle/nsis/*-setup.exe`）与裸可执行文件（`target/release/braid-desktop.exe`）。
  5. 整理发布产物目录（文件名清晰带上 tag，如 `Braid-<tag>-windows-x64-setup.exe` 与便携版 `Braid-<tag>-windows-x64-portable.zip` 内含 `braid-desktop.exe` + 简短说明）并生成 `SHA256SUMS.txt`。
  6. 使用 `softprops/action-gh-release@v2`（或内置 `gh release create`）创建或更新 GitHub Release：
     - 当 tag 包含 `-`（如 `-alpha`、`-beta`、`-rc`）时自动标为 `prerelease: true`；
     - `generate_release_notes: true`，并在正文顶部附上简洁中文安装提示（未签名测试版 SmartScreen 提示、每用户安装路径、历史数据位于 `%APPDATA%\Braid\` 升级不丢失、需要本机已安装并登录 `agy` 或 `codex` CLI）。

### 5. 发布说明文档（`docs/release.md`）
- 简明写清：如何触发测试版发布（`git tag v0.1.0-alpha.1 && git push origin v0.1.0-alpha.1`）、版本号与 `tauri.conf.json` 对齐规则、未签名安装包 SmartScreen 说明、覆盖安装与数据目录位置、以及后续 M4（WP-50）接入代码签名与自动更新的预留点。

## 验收标准
- [ ] 高清图标完整生成并验证分辨率：`icon.png` 512×512、`128x128@2x.png` 256×256、`128x128.png` 128×128、`32x32.png` 32×32、`icon.ico` 多帧（记录验证命令与结果，并保存一张图标预览图到 `docs/handoff/assets/wp38-icon.png`）。
- [ ] **本机实测 `pnpm build:bundle` 成功**：真实打出 Windows Release 版 NSIS 安装包（`target/release/bundle/nsis/*-setup.exe`）与 `target/release/braid-desktop.exe`，记录文件体积、SHA256 与构建耗时；并用隔离 `BRAID_DATA_DIR` 启动一次 Release 版 `braid-desktop.exe` 核验可正常启动且无 `mock` Provider 泄漏（启动后关闭确认无残留进程）。
- [ ] `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` YAML 语法与表达式经脚本校验无误，所有步骤路径、命令名与本仓库一致。
- [ ] **`pnpm check` 全绿**（Biome、TS、Vitest、protocol-ts check:types、cargo fmt/clippy/test、debug build 全部通过），未修改契约与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-38.md`。
