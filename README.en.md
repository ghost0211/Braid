<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="88" height="88" alt="Official Braid logo" />
</p>

<h1 align="center">Braid</h1>

<p align="center">Run Antigravity, Codex, Claude Code, OpenCode, Pi, Kimi Code, MiniMax Code, and compatible ACP agents in parallel from one local desktop workspace.</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/ghost0211/Braid/releases"><img src="https://img.shields.io/github/v/release/ghost0211/Braid?label=Release" alt="Latest stable release on GitHub" /></a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4" alt="Windows 10/11 supported, macOS planned" />
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-555555" alt="Built with Tauri 2, React 19, and Rust" />
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-workspace-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/hero-workspace-light.png" />
  <img src="./docs/assets/readme/hero-workspace-dark.png" width="100%" alt="Braid workspace with projects and sessions on the left, a conversation in the center, and code changes on the right" />
</picture>

## Why Braid?

When several agents are working at once, progress, approvals, and code changes tend to get scattered across terminals. Braid brings sessions, code review, and side-by-side comparisons into one keyboard-friendly workspace. It connects through each CLI's supported protocol, while the original tools handle model requests, sign-in, and quotas.

The features and screenshots reflect the current `main` branch. Stable builds are available through GitHub Releases.

## Supported coding agents

| Agent | Where it runs and protocol | Highlights |
| --- | --- | --- |
| Antigravity (`agy`) | Local, SSH · `agy acp` | Shared process pool, interactive questionnaires, quota reporting, and history import and sync from both the desktop app and CLI |
| OpenAI Codex (`codex`) | Local, SSH · `codex app-server` | Native rollback for editing and resending a prompt, interactive questionnaires, Credits and usage reporting, and history import |
| Claude Code (`claude`) | Local · native `stream-json` | First-class Claude subscription support plus Anthropic-compatible gateways, interactive questionnaires, zero credential probing |
| OpenCode (`opencode`) | Local, SSH · `opencode acp` | Multiple models, standard ACP `elicitation/create` questionnaires, native session forks, and history import and sync |
| Pi Agent (`pi`) | Local, SSH · `pi --mode rpc` (JSONL) | Models from multiple providers, extension approval & questionnaire bridge, `todolist` Plan integration, `/compact` & `/reload` |
| Kimi Code (`kimi`) / MiniMax Code (`mcode`) | Local · preset ACP (`PresetAcpFlavor`) | Modern `configOptions` (model/mode/thought level), standard ACP elicitation + `AskUserQuestion` fallback, Windows `.cmd` shim unwrapping |
| Custom ACP agent (`acp:<slug>` / `ssh:<host>:acp:<slug>`) | Local, SSH · ACP over stdio | One-click preset templates and custom launch commands bound locally or to any SSH host |

## Features

### Compare agents side by side

Send one prompt to two to four candidates. With Git worktree isolation enabled, each candidate runs independently from the same base commit. Compare streaming conversations, change counts, and code diffs, then send the same follow-up to multiple candidates. When you adopt a solution, Braid merges it first and can clean up the other worktrees and branches after a successful merge. Non-Git folders and sessions without a project also support text-only comparisons.

![Antigravity and Codex side by side from the same baseline, with a shared follow-up composer](./docs/assets/readme/compare-arena.png)

![Side-by-side code changes, with file lists, diffs, and an adoption button for each candidate](./docs/assets/readme/compare-diff.png)

### Parallel workspace, inline review, and Git worktrees

Manage multiple projects and standalone sessions in one window. The board groups tasks by status, including running, awaiting approval, ready for review, and idle. The shared approval & questionnaire inbox handles both approvals (`Y`, `A`, `N`) and interactive agent questions. Conversations feature a built-in `Ctrl+F` find bar (searching across virtualized rows and folded activity groups) and dual-engine voice input (OpenAI-compatible transcription API or offline `whisper-cli`).

The right pane brings together Changes, Artifacts, Plan, Files, embedded browser Preview, Terminal, and Info. Diff and file viewers support inline review comments collected in a composer tray to send structured rework instructions back to the agent. Git tasks support isolated worktrees, `braid.json` `worktree.copyFiles` hooks and opt-in `setup`/`dev`/`check` scripts, plus `git` + `gh` GitHub PR/CI inspection with one-click failed-log feedback (pushes and PR creation always require explicit confirmation).

![Parallel task board with running, awaiting approval, ready for review, and idle columns](./docs/assets/readme/board-parallel.png)

### Providers, SSH remotes, mobile gateway, and local CLI / MCP

Manage detected agents grouped by environment (Local / each SSH host) in Providers settings, with undetected built-ins folded away by default, per-model toggles, and one-click CLI update checks. SSH reuses system OpenSSH authentication to run remote `agy`, `codex`, `opencode`, `pi`, and custom ACP agents against remote projects and remote Git worktrees.

Braid also embeds an optional remote gateway (`braid-server`, supporting Tailscale binding, one-time QR pairing, and the native Android client in `apps/android/`) plus a strictly loopback-only (`127.0.0.1`) `braid` CLI and stdio MCP server exposing 9 orchestration tools so external agents can dispatch and monitor Braid tasks directly. A built-in Usage & Quota Cycles dashboard tracks subscription cycles alongside multi-source local logs.

![Providers settings with four built-in agents, a ready custom ACP agent, and an SSH host](./docs/assets/readme/providers-and-acp.png)

### Scheduled tasks and everyday shortcuts

Start with a template for recurring checks and summaries, or set your own prompt and schedule. Braid runs scheduled tasks while the desktop app is open, including when minimized to the system tray.

Set default models and reasoning effort globally or per project, jump between turns on the collapsible conversation timeline, browse prompt history with `↑` / `↓`, and record your own keyboard shortcuts. The workspace also supports light and dark themes, three conversation density levels, and a custom worktree root.

![Scheduled tasks on the left and templates for recurring checks and summaries on the right](./docs/assets/readme/schedules-automations.png)

## Install and get started

Download Braid for Windows 10 or 11 (x64) from [GitHub Releases](https://github.com/ghost0211/Braid/releases/latest). macOS support is planned.

- **NSIS installer** (`*-setup.exe`) installs for the current user (with `braid.exe` CLI / MCP binary bundled alongside `braid-desktop.exe`) and supports automatic in-app update checks.
- **Portable ZIP** (`*-portable.zip`) runs by extracting the archive and launching `braid-desktop.exe` (includes `braid.exe` in the same folder).

1. Install a supported agent CLI and complete sign-in or model authentication in the CLI.
2. Launch Braid and let it detect your agents. Use **Settings → Providers** to set a CLI path or add a custom ACP agent.
3. Add a local project, or configure an SSH host and add a remote project. Start a session or open **Compare** to run candidates in parallel.

## Security and privacy

- Braid stores workspaces, tasks, and conversation history in a local SQLite database. It talks to agents through local subprocesses or system OpenSSH. The CLI or OpenSSH manages authentication credentials.
- Diagnostic exports omit environment variable values, raw tokens, and prompt text. Local MCP tokens are restricted strictly to loopback peers (`127.0.0.1`/`::1`), and voice API keys are read from environment variables only at runtime. File operations enforce workspace and worktree path boundaries, and managed process trees are cleaned up via Windows Job Objects on Windows and dedicated process groups (`-pgid`) on Unix.

## Run and build from source

Builds from source on Windows 10/11 (primary release target) and Ubuntu 24.04 (development & CI verification) with Node.js 24, pnpm 10, and Rust 1.98 (plus MSVC C++ build tools & WebView2 Runtime on Windows, or WebKitGTK 4.1 / GTK3 dev packages on Linux).

```powershell
pnpm install
pnpm dev:web      # Run the browser UI with mock agent data
pnpm dev          # Run the Tauri desktop app
pnpm build        # Build the desktop executable
pnpm build:bundle # Build the Windows NSIS installer including braid.exe
pnpm check        # Run the full set of project checks
```

[Developer documentation](./docs/README.md) · [Architecture](./docs/02-architecture.md)
