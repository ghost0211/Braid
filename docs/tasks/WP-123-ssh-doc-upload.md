# WP-123：SSH 远程会话本地文档自动上传与受控预览

- **分支**：`wp/123-ssh-doc-upload`
- **工作区**：`/home/chentao/projects/Braid-wp123`
- **契约版本**：兼容追加 **`v1.46`**（零 SQLite 迁移、零新增第三方依赖、零 `braid-protocol` DTO 改动；仅新增 1 条桌面 IPC 命令 `ssh_upload_attachment(sshHostId: string, localPath: string) -> string`）
- **并行隔离**：与 `WP-124`、`WP-125`、`WP-126` 在全部业务源码文件 100% 零交集（不触碰 `Composer.tsx`、`ConversationView.tsx`、`CompareLauncher.tsx`、`features/usage/**`）。

---

## 1. 背景与目标

在 SSH 远程项目或 SSH 无项目自由会话中，用户通过附件按钮（`+ → 添加文件`）或拖入本机非图片文档（`.md`、`.pdf`、`.docx`、`.xlsx`、`.sql`、`.txt` 等）时，Braid 目前仅把本机路径（如 `C:\Users\...\spec.md`）作为 `ContentBlock::FileRef` 发送给远端 Agent。远端 Linux 机器根本无法访问客户端本机文件，导致 Agent 报错找不到文件。

本工作包在不污染远端 Git 工作区的前提下，实现**本机附件自动流式上传至远端隔离目录，发送时自动改写为远端真实路径，同时保留远端 `@` 文件引用原样不变**：

1. **远端安全流式上传（`crates/braid-git/src/ssh.rs`）**：
   - 新增 `Ssh::upload_attachment(&self, local_path: &Path) -> Result<String, SshError>`：
     - **本机前置校验**：拒绝符号链接（`tokio::fs::symlink_metadata` 检查 `is_symlink()`）、拒绝目录/不存在文件、单文件大小严格上限 **20 MiB**（`MAX_SSH_ATTACHMENT_BYTES = 20 * 1024 * 1024`）；兼容 Windows 驱动器路径、`\\?\` 路径、空格与中文文件名；
     - **文件名安全清洗**：提取原始 basename，替换路径分隔符/控制字符/NUL，空名或 `.`/`..` 回退为 `attachment`，保留原扩展名并限长（如 160 chars）；
     - **远端隔离路径**：流式通过现有 `ssh` 子进程 `stdin`（`Stdio::piped()`，不额外依赖 `scp`/`sftp`，完整继承 `BatchMode=yes`、密钥、ProxyJump、超时与环境变量）写入 `$HOME/.braid/attachments/<ulid>/<safe_filename>`：
       - 先校验 `$HOME` 非空且不指向 `/.ssh` 或 `.git`，使用 `mkdir -p` 创建 `$HOME/.braid/attachments/<ulid>`，`cd -P` 解析真实规范路径，写入临时目标再落盘，返回远端规范绝对 POSIX 路径；
       - 远端文件权限设 `0600`（目录 `0700`），且流式写入支持任意二进制与文本文件（`.pdf`/`.xlsx`/`.docx`/`.md` 等）。
   - **远端受控只读预览扩展（`crates/braid-git/src/ssh.rs` + `crates/braid-core/src/diff.rs`）**：
     - 放行 `file_read` 读取当前 SSH 主机上 `$HOME/.braid/attachments/<ulid>/<file>` 内的受控附件（与本机白名单同等安全标准：拒绝 `..`、拒绝 symlink、拒绝 `.ssh`/凭据路径、仅允许常规文件、沿用既有 `2 MiB` 预览截断与二进制检测），便于在右侧面板直接打开查看已上传的 Markdown / 文本 / SQL 附件。
2. **Core & Tauri IPC 命令（契约 `v1.46`）**：
   - `crates/braid-core/src/core.rs` 新增 `pub async fn ssh_upload_attachment(&self, ssh_host_id: &str, local_path: &str) -> Result<String>`（按 `ssh_host_id` 从 `store.ssh_hosts()` 加载配置构造 `Ssh` 并调用 `upload_attachment`）。
   - `apps/desktop/src-tauri/src/commands/{ssh.rs, mod.rs}` 注册 `ssh_upload_attachment`（持 `state.lock_ssh_routing().await` 读锁）。
   - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` 新增 `sshUploadAttachment(sshHostId: string, localPath: string): Promise<string>`（Mock 返回 `/home/mock/.braid/attachments/mock/<basename>`）。
3. **前端附件来源标注与发送前自动上传**：
   - `apps/desktop/src/features/composer/prompt.ts`：`FileAttachment` 追加可选字段 `source?: "local" | "workspace"`，以及可选 `uploadedRemotePath?: string` / `uploadedHostId?: string`（防止队列重试时重复上传同一文件！）。
   - `apps/desktop/src/features/composer/PromptEditor.tsx`：
     - 通过本机文件选择弹窗（`pickFilePaths`）或原生拖拽（`listenForNativeDrop` / `droppedFilePath`）添加的文档，一律标注 `source: "local"`；
     - 通过工作区 `@` 自动补全（`useSuggestions`）引用的文件，标注 `source: "workspace"`（保持相对/远端路径原样不上传）。
   - 新建独立辅助模块 `apps/desktop/src/features/composer/ssh-attachments.ts`：
     - `resolveTaskSshHostId(workspaceId, providerId, workspaces)`: 统一判定当前会话是否属于 SSH 远端环境（优先 `workspace.sshHostId`，无项目自由会话则通过 `parseRemoteProviderId(providerId)?.hostId` 识别！）；
     - `prepareDraftForSshHost(draft, sshHostId)`: 若 `sshHostId` 非空，仅对 `source === "local"`（且尚未上传到该 `sshHostId`）的 `draft.files` 依次调用 `api.sshUploadAttachment(sshHostId, file.path)`，将返回远端路径写入 `path`（并保留 `name` 显示与 `uploadedHostId`/`uploadedRemotePath` 缓存）；若某文件上传失败，抛出清晰中文/英文错误并保留草稿供用户重试或移除。
   - **全链路接入（零碰 `Composer.tsx`）**：
     - `apps/desktop/src/stores/queue.ts`：在 `sendDirect` 与 `dispatch` 调用 `api.taskPrompt(...)` 之前，自动解析任务对应的 `sshHostId` 并运行 `prepareDraftForSshHost`（若发生上传则同步更新队列项中的已上传远端路径缓存，避免重试重复传）；
     - `apps/desktop/src/features/composer/NewTaskView.tsx`：在 `api.taskCreate(...)` 之前自动解析 `workspace.sshHostId` 或 SSH 无项目 `provider` 的 `hostId`，对 `initialPrompt` 对应草稿运行 `prepareDraftForSshHost`。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust**：
  - `crates/braid-git/src/ssh.rs`
  - `crates/braid-core/src/{core.rs, diff.rs}`
  - `apps/desktop/src-tauri/src/commands/{ssh.rs, mod.rs}`
- **协议文档与 IPC**：
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.46`）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
- **前端**：
  - `apps/desktop/src/features/composer/{prompt.ts, attachments.ts, PromptEditor.tsx, NewTaskView.tsx, ssh-attachments.ts, ssh-attachments.test.ts}`
  - `apps/desktop/src/stores/queue.ts`（及必要时 `queue.test.ts`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `composer.sshUpload.*` 分区词条）
- **交接**：`docs/handoff/WP-123.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-store/**`、`crates/braid-core/src/{session.rs, question.rs, event_bus.rs}`
- `apps/desktop/src/features/composer/Composer.tsx`
- `apps/desktop/src/features/{conversation,usage,board,compare,workflows,schedules}/**`
- `apps/desktop/src/stores/transcript.ts`

---

## 3. 验收标准

1. **Rust 离线假 SSH 单元测试（`crates/braid-git/src/ssh.rs`、`crates/braid-core/src/diff.rs`）**：
   - 覆盖正常上传文本与二进制（含 NUL 字节）文件、含空格与中文的文件名清洗、返回远端 `$HOME/.braid/attachments/<ulid>/<name>` 规范路径；
   - 覆盖安全拦截：本机符号链接拒绝、目录/不存在拒绝、超过 20 MiB 拒绝、远端 `file_read` 允许读取 `$HOME/.braid/attachments/` 常规文件且拒绝 `..` / symlink / `.ssh` 逃逸；
   - **跨平台注意**：所有单元测试必须兼容 Linux 与 Windows CI（如使用 `#[cfg(unix)]` 编写 shell 假 SSH 脚本测试，且纯逻辑校验测试在双端运行）。
2. **前端单测（`ssh-attachments.test.ts`、`queue.test.ts`、`composer.test.tsx`）**：
   - 覆盖 SSH 项目会话 & SSH 无项目自由会话自动上传 `source: "local"` 文档并改写 `FileRef.path` 为远端路径；
   - 覆盖 `@` 补全的 `source: "workspace"` 文件不触发上传、本地项目不触发上传、队列重试不重复上传已成功文件、上传失败保留草稿并展示错误；
   - `i18n.test.ts`、`tokens.test.ts` 全绿。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-123.md`，在本分支提交，不推送、不合并 `main`。
