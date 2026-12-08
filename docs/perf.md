# Braid Windows 性能基准（WP-51）

对应 [NFR-01 与 NFR-02](./01-requirements.md#5-非功能需求)。采样使用 Windows 11 企业版 Insider Preview x64、Intel Core i5-1340P、15.7 GiB RAM、Git 2.55.0.windows.1、Rust 1.98.0、Node.js 24.18.0、Vite 8.4.1、Microsoft Edge 159.0.4402.48。优化前代码基于 `76f4eba`，应用版本基线为 `v0.1.0-alpha.6` 的 `74956df`。

## 复现方式

在仓库根目录安装锁定依赖后运行。脚本默认生成 Release 可执行文件并写入 `target/wp51-perf.txt`。传入 `-Profile Debug` 可测 Debug，传入 `-SkipBuild` 可复用该配置已有的桌面可执行文件与当前 `apps/desktop/dist`。Playwright 优先使用本机 Edge，找不到时使用 Playwright 已安装的 Chromium。

```powershell
pnpm install --frozen-lockfile
pwsh -NoProfile -File scripts/perf.ps1 -Runs 3
```

优化前的对照文件可以从 `76f4eba` 的独立工作树生成。先用 `pnpm --filter @braid/desktop build:web` 保存 `apps/desktop/dist`，再用 `cargo test -p braid-git --test performance --no-run` 编译旧基准，并记录 Cargo 输出的测试可执行文件路径。把两者分别传给 `-BaselineDist` 和 `-BaselineGitExe`。旧基准超过 2 秒会退出为 101，脚本保留其测量值。整套 Playwright 回归另行运行 `pnpm e2e`。

## 测量口径

- **前端**从生产 `index.html` 解析入口和静态 `modulepreload`，分别记录入口及首屏静态 JS 总量。遍历所有 JS 检查 mock seed 和 `long.jsonl` 的标记，包含延迟 chunk。体积使用十进制 kB。
- **桌面**每次从独立 `BRAID_DATA_DIR` 与全新 WebView2 profile 启动。从创建进程到首次引导的「下一步」可见计时，包含本地 CDP 探测开销。CPU 和文件系统缓存由 Windows 管理。启动后等待固定 5 秒采样 Braid 及 WebView2 的工作集，分别报告私有工作集和可能重复包含共享页的工作集之和，不计 agent。通过「文件 → 退出」退出并检查原进程树。
- **浏览器**用真实 Vite mock 前端回放 `long.jsonl`，在播放完成后装载会话。对滚动区域逐帧移动，在 90 帧中记录平均 FPS、帧间隔和长任务，再让 10 个并发 mock 回合停在审批点，交替切换到长会话和小会话 12 次。切换计时从侧栏点击到目标会话提交到 DOM。
- **Rust**在独立 Git 仓库修改 1,000 个文件，计时包含快照与摘要，前后比较 index 字节、修改时间、锁和 porcelain 状态。FTS5 基准预填 10,000 条消息，查询时间不含建库。关闭基准创建 5 个各延迟 300 ms 的测试会话。

## 生产前端产物

| 指标 | 优化前 | 优化后 |
|---|---:|---:|
| 入口 JS | 1,870.429 kB | 344.466 kB |
| 入口 JS gzip | 548.874 kB | 102.589 kB |
| 首屏静态 JS 合计 | 1,870.429 kB | 757.397 kB |
| 首屏静态 JS gzip 合计 | 548.874 kB | 232.306 kB |
| 命中 mock 标记的产物 | 2 | 0 |

入口未压缩和 gzip 均减少约 81%。首屏静态 JS 总量减少约 60%。Vite 的大文件提示仍包括通过界面按需导入的 Mermaid、ELK 和个别 Shiki 语法，入口及静态预加载文件均低于 500 kB。优化前独立的长会话 fixture chunk 为 1,568.21 kB。

## 桌面 Release 冷启动与资源

| 样本 | 到可交互 | Braid + WebView2 私有工作集 | Braid + WebView2 工作集之和 | 退出码 / 残留进程 |
|---|---:|---:|---:|---:|
| 1 | 1.812 s | 201.9 MB | 533.0 MB | 0 / 0 |
| 2 | 2.140 s | 202.2 MB | 526.2 MB | 0 / 0 |
| 3 | 1.899 s | 203.0 MB | 534.8 MB | 0 / 0 |

冷启动中位数为 1.899 s，三次中两次在 2 s 内。三次私有工作集均低于 250 MB。工作集之和包含各进程映射的共享页，所列数值保留这一统计口径。三次通过应用菜单退出后，采集到的进程树均已清空。

最终工作树的 Tauri Debug 构建另采样一次，到可交互 3.437 s，Braid 与 WebView2 私有工作集 175.5 MB，退出码 0，残留 0。原始记录见 `target/wp51-debug-smoke.txt`。

## Edge mock 前端

| 指标 | 独立性能采样 |
|---|---:|
| 长会话事件数 | 8,334 |
| 虚拟列表最大挂载行数 | 29 |
| 90 帧滚动平均 FPS | 57.45 |
| p95 / 最长帧间隔 | 16.9 / 33.4 ms |
| 滚动期间浏览器长任务（≥50 ms） | 0 |
| 10 并发下切换中位数 / 最大值 | 54.6 / 143.2 ms |
| 切换低于 100 ms | 11/12 |
| JS 堆已用（长会话装载后 GC / 10 并发下切换后） | 30.8 / 60.4 MB |

独立采样的滚动接近 60 FPS，切换中位数低于 100 ms，最慢一次超过目标。整套 Edge 回归与 Rust 构建并行的三轮中，相同滚动压测为 18.8–56.8 FPS。CPU 竞争时的数值与独立采样一并保留。

## Rust

| 同机对照轮次 | 优化前快照 | 优化后快照 | 优化前快照 + 摘要 | 优化后快照 + 摘要 |
|---|---:|---:|---:|---:|
| 1 | 5.452 s | 1.375 s | 6.582 s | 1.721 s |
| 2 | 3.472 s | 0.667 s | 3.940 s | 0.893 s |
| 3 | 3.793 s | 1.930 s | 4.418 s | 2.516 s |
| 中位数 | 3.793 s | 1.375 s | 4.418 s | 1.721 s |

组合耗时中位数减少约 61%，优化后三次中两次低于 2 s。旧基准在计时前直接进入快照。新基准在计时前读取一次 `git status` 和 index 作为保护断言，也可能预热部分文件系统元数据。

Git Trace2 显示旧路径的主要工作是 `git add -A` 读取文件并写入 1,000 个新 blob。已提交场景直接使用 `read-tree HEAD`，省去额外的 HEAD 探测。摘要的状态与行数由一次 `git diff --raw --numstat -z` 取得。Windows 上，当私有 HEAD index 至少有 1,000 个条目时，`git add` 用一次性配置将新增 blob 写入 pack，减少 loose object 的文件创建。该配置作用域为本次 add。基准核对了每个改动的文本行数、真实 index 内容和时间戳、锁文件与 porcelain 状态。[Git 配置文档](https://git-scm.com/docs/git-config.html#Documentation/git-config.txt-corebigFileThreshold)

| 其他基准 | 结果 |
|---|---:|
| FTS5 在 10,000 条消息中查询单项 | 1.347 ms |
| FTS5 常见词查询前 20 项 | 2.669 ms |
| 5 个各延迟 300 ms 的测试会话全部关闭 | 307.337 ms |

单会话模拟等待为 300 ms，仅串行等待这 5 个延迟就会累计 1,500 ms。

## 原始记录

Release 构建后，使用 `-SkipBuild` 和独立的浏览器端口完成两轮整套采集。前端、独立 Release 及 Edge 主样本保存于 `target/wp51-perf.txt`。Windows 批量对象写入的最终 Git 对照以及同期 Rust 样本保存于 `target/wp51-perf-git-bulk.txt`。第二轮复用了同一 Release 可执行文件，Git 基准单独编译了最终代码。在与 Rust 编译并行的补测中，三次 Release 启动为 5.478、4.337、2.088 s，应用自身均以退出码 0 退出，前两次在 20 s 观察窗内仍检测到 WebView2 子进程。
