# WP-46 SSH 远程 Agent（agy / codex）与完整远程工作区

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-B（等 WP-44 与 WP-45 合并后启动） |
| 类型 | 架构扩展 / 全栈（SSH 传输 + 远端 Git/FS + 远端 Provider + React UI） |
| 依赖 | WP-44、WP-45 已合并 |
| 预估 | 2 会话·天（可按需要拆为 46-A 后端引擎 + 46-B 前端与联调） |
| 分支 | `wp/46-ssh-remote-agents` |

## 目标
让 Braid 通过本机 OpenSSH（`ssh.exe`）连接 Linux / macOS 远程开发机，无缝驱动远端已安装的 **`agy`** 与 **`codex`** CLI，并提供**完整远程工作区体验**：支持添加远程项目目录、远端 `@` 文件补全与文件预览、远端 Git 分支切换/新建、轮次快照与 Changes diff、按文件回滚，以及远端 Git worktree 隔离与合并。

## 安全红线（不可违背）
- **严禁存储、读取或透传明文 SSH 密码或私钥内容**。认证完全复用本机 OpenSSH 配置（`~/.ssh/config` Host 别名、私钥路径参数 `-i`、`ssh-agent`）。
- 所有非交互 SSH 子进程必须显式传 `-o BatchMode=yes`（禁止在后台卡死等待密码/口令输入），并在首次未信任主机或认证失败时返回明确的可操作中文指引（如提示用户在终端运行一次 `ssh <host>` 接受主机指纹或启动 `ssh-agent`）。
- 所有远程目录、文件名、分支名、提交信息拼接到远端 `sh -lc` 时必须使用严格的 POSIX 单引号转义（`'...'` 并将内部 `'` 转义为 `'\''`），严禁命令注入。

## 架构设计概览

### 1. 协议契约扩展（v1.5 兼容追加）
- **SSH 主机配置（`SshHostConfig`）**：
  - `id: String`（slug/ULID）、`name: String`（展示名，如 `dev-gpu`）
  - `host: String`（支持 `~/.ssh/config` 别名或主机名/IP）
  - `port: Option<u16>`、`user: Option<String>`、`identity_file: Option<String>`、`extra_ssh_args: Vec<String>`
  - `default_remote_root: Option<String>`（可选默认远端项目根路径）
  - `agy_command: Option<String>`（默认 `"agy"`）、`codex_command: Option<String>`（默认 `"codex"`）
  - `enabled: bool`（默认 `true`）
- **远端连接测试结果（`SshTestResult`）**：
  - `reachable: bool`、`os: Option<String>`、`remote_home: Option<String>`、`git_version: Option<String>`、`agy_version: Option<String>`、`codex_version: Option<String>`、`error: Option<String>`
- **工作区扩展（`Workspace` 兼容追加）**：
  - `#[serde(default, skip_serializing_if = "Option::is_none")] pub ssh_host_id: Option<String>`（`None` = 本地工作区，`Some(id)` = 远程工作区；`path` 存远端 POSIX 绝对路径，如 `/home/dev/repo`）。
- **新增 IPC Commands**：
  - `ssh_host_list() -> Vec<SshHostConfig>`
  - `ssh_host_save(host: SshHostConfig) -> SshHostConfig`（新增或更新，自动同步注册/更新对应远程 Provider）
  - `ssh_host_delete(host_id: String) -> ()`（校验无活跃远程任务后删除并注销对应远程 Provider）
  - `ssh_host_test(host: SshHostConfig) -> SshTestResult`
  - `ssh_config_aliases() -> Vec<String>`（只读解析本机 `~/.ssh/config` 中的 `Host` 别名，不含通配符 `*`，供前端一键下拉选择）
  - `workspace_add_remote(ssh_host_id: String, remote_path: String, name: Option<String>) -> Workspace`
  - `ssh_list_dir(ssh_host_id: String, remote_path: Option<String>) -> Vec<RemoteDirEntry>`（轻量远端目录浏览，用于「添加远程项目」弹窗选路径）

### 2. SSH 传输与远程 Provider 池（`agy` & `codex`）
- 新增共享 SSH 传输工具模块（建议放 `crates/braid-core/src/ssh.rs` 或独立轻 crate `crates/braid-ssh`）：
  - 构造标准 OpenSSH 命令：`ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3` + 可选 `-p` / `-l` / `-i` / `extra_ssh_args` + `<host>` + 严格转义的远端命令。
  - **支持复用 `AcpProcessPool`（`agy`）与 `CodexProcessPool`（`codex`）**：
    - 远程 `agy` Provider ID：`ssh:<host_id>:agy`（显示名 `Antigravity · <主机名>`）
    - 远程 `codex` Provider ID：`ssh:<host_id>:codex`（显示名 `Codex · <主机名>`）
    - 远端启动命令示例：`sh -lc 'cd <escaped_cwd> && exec <escaped_cli> acp'` / `exec <escaped_cli> app-server`（注意用登录/兼容 PATH 处理，例如加载 `~/.profile` 或允许用户在主机配置中指定绝对路径，避免非交互 ssh 找不到 `~/.local/bin` / `nvm` 下的 CLI）。
    - **路径归一化适配**：当会话运行在远程 POSIX 主机上时，`braid-acp/src/path.rs` 与 `braid-provider-codex/src/path.rs` 按 POSIX 语义处理 `/...` 路径，避免 Windows 本地逻辑把 `/home/dev/file.rs` 误判或改写。
    - 远程 `probe()`、`list_models()`、`usage()`、`list_commands()` 均通过对应 SSH 远端 CLI 执行（如远端 `agy usage --json`、`codex app-server`）。
    - 退出与清理：关闭本地 `ssh.exe` 进程树（Windows Job Object）并在远端 stdin EOF 时由远端 `agy` / `codex` 正常退出；必要时记录远端 PID 做 best-effort 清理防止残留。

### 3. 完整远程工作区引擎（Git / Diff / Worktree / File Search & Read）
- 在 `braid-core` 中抽象出统一的工作区后端（Local vs Remote SSH），所有工作区感知服务按 `workspace.ssh_host_id` 自动路由：
  - **远程 Git（通过 SSH 在远端执行 `git`）**：
    - `is_repo`、`status`、`list_branches`、`checkout_branch(create)`；
    - 无侵入轮次快照：使用远端临时 `GIT_INDEX_FILE`（`/tmp/braid-idx-<ulid>`，结束后 `rm -f`）执行 `git read-tree` + `git add -A` + `git write-tree`，**同样绝不污染远端仓库的真实 index**；
    - `diff_summary`、`diff_file`、`file_revert`（保留运行中禁止回滚校验与 Notice）；
    - 远程 Worktree 隔离：目录落于远端 `${XDG_DATA_HOME:-$HOME/.local/share}/braid/worktrees/<repo>-<hash8>/<task-slug>`，分支 `braid/<task-slug>`，完整支持 `worktree_commit`、`worktree_merge`（无冲突合并 + 有冲突安全回退不破坏源目录）、`worktree_discard` 与删除任务自动清理。
  - **远程文件检索与预览**：
    - `@` 文件补全：远端优先 `git ls-files --cached --others --exclude-standard`，非 Git 目录回退 `find`（排除 `.git`/`node_modules`/`target`），并做 30s TTL 缓存；
    - 右面板 Files 目录与 `file_read`：通过 SSH 安全校验路径在远端 `cwd` 内（防 `..` 与符号链接越界），按字节上限读取文本并识别二进制文件。

### 4. 前端 UI 集成
- **设置 → Providers（`ProvidersSection.tsx`）**：
  - 保留上方「本地 Providers」分组（`Antigravity`、`Codex` 及各自的启用开关与启动配置）；
  - 新增下方「SSH 远程主机与 Agent」区块：
    - `+ 添加 SSH 主机` 弹窗：支持从 `~/.ssh/config` 下拉选择 Host 别名或手动填写主机/端口/用户/私钥路径、远端 `agy`/`codex` 路径、点击「测试连接」实时反馈远端系统、Git、agy 与 codex 检测状态；
    - 每台已保存 SSH 主机展示卡片（支持启用/停用开关、测试连接、编辑、删除，以及该主机下 `agy` / `codex` 的就绪状态）。
- **侧栏「添加项目」与新建会话（`Sidebar.tsx`、`NewTaskView.tsx`）**：
  - 添加项目支持「本地目录」与「SSH 远程目录」（选择已配置 SSH 主机 → 填远端路径或点选远端目录浏览器 → 加入侧栏，侧栏项目图标带轻巧的 SSH 远程小标记及主机名提示）；
  - 新建会话页选中远程工作区时，Provider 选择器自动展示该 SSH 主机对应的远程 Agent（如 `Antigravity · dev-gpu`、`Codex · dev-gpu`），分支选择器与 Worktree 开关无缝工作在远端仓库上！

## 验收标准（初步，启动 W6-B 前最终复核）
- [ ] 可在设置页添加/编辑/测试/停用/删除 SSH 主机（支持 `~/.ssh/config` 别名），绝不保存明文密码，所有 SSH 调用强制 `BatchMode=yes` 且参数经严格 POSIX 转义。
- [ ] 支持添加 SSH 远程工作区并在其上启动远程 `agy` 与远程 `codex` 任务，流式对话、审批、思考档位、`/` 命令与取消均正常工作。
- [ ] 远程工作区完整打通：分支列表/切换/新建、轮次无侵入快照、Changes diff、按文件回滚、`@` 文件搜索、Files 预览以及远端 Worktree 隔离/提交/合并/丢弃。
- [ ] 离线测试套件（基于本地 fake `ssh` shim）覆盖 SSH 参数转义、远端 `agy` ACP 与 `codex` app-server 通道、POSIX 路径保留、远端 Git/Diff/Worktree 与异常断线提示；另附 `#[ignore]` 真机 SSH 冒烟测试。
- [ ] `pnpm check` 全绿，保存界面截图到 `docs/handoff/assets/wp46-*.png`。

## 交接
`docs/handoff/WP-46.md`。
