# WP-39 锁定 Rust 工具链 1.98.0 与修复 CI Clippy 漂移

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.5 / W5-F（CI 与首发测试版阻断修复） |
| 类型 | 工程 / Rust / CI |
| 依赖 | WP-38 已合并 |
| 预估 | 0.2 会话·天 |
| 分支 | `wp/39-ci-toolchain-pin` |

## 背景与根因
首个测试版标签 `v0.1.0-alpha.1` 触发的 GitHub Actions `Release Windows`（run `47653791873`）与 `CI`（run `47653791459`）均通过了 `pnpm lint`、`pnpm typecheck`、`pnpm test`、`check:types` 与 `cargo fmt`，但在 `cargo clippy --workspace --all-targets -- -D warnings` 阶段中断：

- 报错位置：`crates/braid-git/src/git.rs:798`（`is_executable_file`）。
- 报错规则：Rust 1.100.0 新增/收紧的 `clippy::needless_bool`（Windows 下 `#[cfg(unix)]` 裁剪后展开为 `if !metadata.is_file() { return false; } true`）。
- 根因：本机开发与校验使用的是 `rustc 1.98.0`，而 `rust-toolchain.toml` 与两个 workflow 均写了未锁版本的 `stable`（`dtolnay/rust-toolchain@stable`），导致 GitHub runner 自动拉取了最新稳定版 `rustc 1.100.0`。

## 目标
1. 锁定本地与 GitHub Actions 使用同一精确 Rust 工具链版本 `1.98.0`，避免后续 Rust 常规发版再次意外打断 CI 与发版流水线。
2. 顺手简化 `crates/braid-git/src/git.rs::is_executable_file` 的条件写法，使其在 `1.98.0` 与 `1.100.0` 下均无 `clippy::needless_bool` 告警且保持 Windows/Unix 语义完全一致。

## 负责范围
- `rust-toolchain.toml`
- `.github/workflows/ci.yml`
- `.github/workflows/release.yml`
- `crates/braid-git/src/git.rs`
- `docs/handoff/WP-39.md`

### 严禁修改
- 任何协议契约（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`Cargo.toml`、`docs/STATUS.md` 以及上述列表外的业务文件。
- **不要执行 `git tag`、不要推送远端、不要合并 `main`**。

## 交付物与修改细则

### 1. 锁定 `rust-toolchain.toml`
- 将 `channel = "stable"` 修改为 `channel = "1.98.0"`，保留 `components = ["rustfmt", "clippy"]`。
- 首次在本 worktree 运行 `cargo` / `rustc` 时，`rustup` 会自动安装命名工具链 `1.98.0-x86_64-pc-windows-msvc` 及其 `rustfmt`、`clippy` 组件，属正常现象。

### 2. 锁定 GitHub Actions Rust 工具链
- 在 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 中，将：
  ```yaml
  - name: Setup Rust stable toolchain
    uses: dtolnay/rust-toolchain@stable
    with:
      components: rustfmt, clippy
  ```
  修改为（依据 `dtolnay/rust-toolchain` 官方 README：显式传 `toolchain` 输入时使用 `@master`）：
  ```yaml
  - name: Setup Rust 1.98.0 toolchain
    uses: dtolnay/rust-toolchain@master
    with:
      toolchain: "1.98.0"
      components: rustfmt, clippy
  ```
- 核对两个 workflow 的其余步骤保持不变（`Swatinem/rust-cache@v2` 会自动按 `rustc --version --verbose` 生成缓存键，无需额外改缓存配置）。

### 3. 简化 `crates/braid-git/src/git.rs::is_executable_file`
- 改写 `is_executable_file`（约第 794–810 行），消除 Windows 编译分支下「早退返回 `false` 后直接返回 `true`」的冗余结构：
  ```rust
  fn is_executable_file(path: &Path) -> bool {
      let Ok(metadata) = std::fs::metadata(path) else {
          return false;
      };
      #[cfg(unix)]
      {
          use std::os::unix::fs::PermissionsExt;
          metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
      }
      #[cfg(windows)]
      {
          metadata.is_file()
      }
  }
  ```
- 保持原有 Unix 可执行位判断与 Windows 普通文件判断语义完全等价，不改变对外行为。

## 验收标准
- [ ] `rust-toolchain.toml` 已锁定 `channel = "1.98.0"`；在本 worktree 执行 `rustc --version` 输出 `rustc 1.98.0 (...)`，`cargo clippy --version` 与 `cargo fmt --version` 正常。
- [ ] `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 均切换为 `dtolnay/rust-toolchain@master` + `toolchain: "1.98.0"` + `components: rustfmt, clippy`，并通过 YAML 解析校验（无语法错误）。
- [ ] `crates/braid-git/src/git.rs::is_executable_file` 已重构，`cargo test -p braid-git` 全部通过。
- [ ] 完整运行 `pnpm check` 全绿（Biome、TS、Vitest、protocol-ts check:types、cargo fmt、cargo clippy -D warnings、cargo test --workspace、pnpm build --debug）。
- [ ] `git diff --stat main` 仅包含负责范围内的文件，未触碰契约与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-39.md`。
