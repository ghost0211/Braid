# WP-19 git 状态、轮次快照与 diff

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W1 |
| 类型 | Rust |
| 依赖 | WP-01 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/19-git` |

## 目标
实现 [02-architecture.md 第 8.1 节](../02-architecture.md) 的 git 能力，供 core 在每轮前后打快照、计算 diff、回滚文件。worktree 留给 WP-31。

## 负责范围
`crates/braid-git/**`

## 交付物
API（全部 async，内部调用系统 git，统一加 `-c core.quotepath=false`，解析 `-z` 输出）：
```rust
pub struct Git { /* git 可执行路径 */ }
impl Git {
    pub async fn detect() -> Result<Git>;
    pub async fn is_repo(&self, dir: &Path) -> bool;
    pub async fn repo_root(&self, dir: &Path) -> Result<PathBuf>;
    pub async fn status(&self, dir: &Path) -> Result<GitStatus>;
    pub async fn snapshot(&self, dir: &Path) -> Result<TreeId>;          // 临时 index，不影响用户 index
    pub async fn diff_summary(&self, dir: &Path, from: &TreeId, to: DiffTarget) -> Result<Vec<FileDiffSummary>>;
    pub async fn diff_file(&self, dir: &Path, from: &TreeId, to: DiffTarget, path: &str) -> Result<FileDiff>;
    pub async fn read_file_at(&self, dir: &Path, tree: &TreeId, path: &str) -> Result<Option<Vec<u8>>>;
    pub async fn restore_file(&self, dir: &Path, tree: &TreeId, path: &str) -> Result<()>;  // 不存在于 tree 则删除
}
pub enum DiffTarget { Tree(TreeId), WorkingDir }   // WorkingDir 时内部先 snapshot
```

## 实现要点
- 快照：创建临时 index 文件 → `read-tree HEAD`（空仓库时跳过）→ `add -A` → `write-tree`；完成后删除临时 index。
- diff 统计用 `--numstat -z` 与 `--name-status -z -M`，二进制文件 numstat 为 `-`。
- 大文件（> 2MB）的 `FileDiff` 只返回 unified，不返回全文。
- 所有子进程不弹窗（复用 `braid-core::process` 若已合并，否则本 crate 内部设置 `CREATE_NO_WINDOW`）。

## 验收标准
- [ ] 测试用临时仓库覆盖：新增、修改、删除、重命名、二进制、未跟踪文件、被 .gitignore 忽略的文件、中文与空格路径、空仓库（无 HEAD）。
- [ ] snapshot 前后 `git status` 与用户 index 完全不变（测试断言）。
- [ ] restore_file 对新增文件执行删除，对修改文件恢复原内容。
- [ ] 1000 个文件改动的仓库 snapshot + diff_summary < 2s（记录实测）。

## 交接
`docs/handoff/WP-19.md`：API 用法、性能数据、已知限制（如子模块、LFS）。
