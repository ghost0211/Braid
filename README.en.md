<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="88" height="88" alt="Official Braid logo" />
</p>

<h1 align="center">Braid</h1>

<p align="center">Orchestrate Antigravity, Codex, Claude Code, OpenCode, Pi, Kimi Code, MiniMax Code, and compatible ACP agents in parallel from one local desktop workspace.</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/ghost0211/Braid/releases"><img src="https://img.shields.io/github/v/release/ghost0211/Braid?label=Release" alt="Latest stable release on GitHub" /></a>
  <img src="https://img.shields.io/badge/Desktop-Windows%2010%2F11%20%C2%B7%20macOS-0078D4" alt="Desktop support for Windows 10/11 and macOS" />
  <img src="https://img.shields.io/badge/Mobile-Android%20%C2%B7%20iOS%20Remote-34A853" alt="Native Android and iOS remote companion apps" />
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-555555" alt="Built with Tauri 2, React 19, and Rust" />
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-workspace-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/hero-workspace-light.png" />
  <img src="./docs/assets/readme/hero-workspace-dark.png" width="100%" alt="Braid workspace with navigation rail and projects on the left, conversation in the center, and code diffs, hooks, and Git worktree actions on the right" />
</picture>

## Why Braid?

When several agents work in parallel, status updates, approvals, diffs, and usage limits scatter across terminal windows. Braid unifies session orchestration, code review, side-by-side verified comparisons, and multi-stage cross-agent pipelines in a keyboard-friendly local workspace. It connects over each CLI's native protocol while leaving model calls, sign-in, and quotas completely under the original tools.

Features and screenshots reflect the current `main` branch (`v0.6.3`). Stable builds are published on GitHub Releases.

## Supported coding agents

| Agent | Where it runs & protocol | Highlights |
| --- | --- | --- |
| Antigravity (`agy`) | Local, SSH · `agy acp` | Shared process pool, interactive questionnaires, quota reporting, desktop + CLI dual-source history import & sync, `implementation_plan.md` / `task.md` / `walkthrough.md` version diffs and inline plan review |
| OpenAI Codex (`codex`) | Local, SSH · `codex app-server` | Native mid-turn steering (`turn/steer`), native `thread/fork`, rollback edit-and-resend, independent cross-agent review, live Skills & MCP inspection, interactive questionnaires, Credits & history import |
| Claude Code (`claude`) | Local, SSH · native `stream-json` | First-class Claude subscriptions plus Anthropic-compatible gateways, SSH remote support, real-time `rate_limit_event` usage tracking, `~/.claude/projects` history import & `--resume`, Skills/MCP discovery, interactive questionnaires, and verified effective-config reporting |
| OpenCode (`opencode`) | Local, SSH · `opencode acp` | Multi-provider models and custom Agents/Modes, ACP `_session/steering`, standard `elicitation/create` questionnaires, native session forks, history import & sync |
| Pi Agent (`pi`) | Local, SSH · `pi --mode rpc` (JSONL) | Multi-provider models, native `steer`, extension approval/questionnaire/command bridge, retry countdowns & compaction summaries, `todolist` Plan sync, `/compact` & `/reload` |
| Kimi Code (`kimi`) | Local · preset ACP (`PresetAcpFlavor`) | Modern `configOptions` (model/mode/thought level), `_session/steering`, native history import & resume, standard ACP elicitation + `AskUserQuestion` fallback |
| MiniMax Code (`mcode`) | Local · preset ACP (`PresetAcpFlavor`) | Modern `configOptions`, native `mcode/session/btw` side-channel questions (non-interrupting, no main context pollution), interactive questionnaires & Windows `.cmd` shim unwrapping |
| Custom ACP agent (`acp:<slug>` / `ssh:<host>:acp:<slug>`) | Local, SSH · ACP over stdio | One-click preset templates and custom launch commands bound locally or to any SSH host |

## Features

### Side-by-side comparison & automated verification

Send a single prompt to 2–4 candidates. With Git worktree isolation enabled, each candidate runs from the same base commit so you can inspect streaming replies and diffs side by side and send synchronized follow-ups. Safely reuse `scripts.check` from `braid.json` to run **unified automated verification** across candidates, rank results by check status, diff size, duration, or tokens, toggle **Blind Review** to hide agent identities, dispatch targeted rework only to failed candidates, or launch an independent third-party review. Adopting a winner merges first and optionally cleans up losing worktrees and branches. Non-Git folders and project-free chats also support text-only comparisons.

![Side-by-side conversation comparison between Antigravity and Codex with the verification matrix header and synchronized follow-up bar](./docs/assets/readme/compare-arena.png)

![Side-by-side verified code diff comparison showing check pass rates, rework actions for failed candidates, diffs, and adoption controls](./docs/assets/readme/compare-diff.png)

### Cross-agent workflows & custom templates

Run four built-in human-in-the-loop collaboration templates (**Implement → Review → Fix**, **Plan → Implement → Test**, **Dual Parallel Analysis → Synthesize**, and **Dev → Continuous Review**) or build your own **custom workflow templates**—configure up to 12 stages with custom roles, explicit read-only guards (enforcing `Ask` approval policy), parallel groups, DAG dependencies, default agents, and stage prompt templates, or duplicate any built-in preset to customize. Entry stages launch immediately while every downstream stage advances only on explicit user confirmation, automatically passing upstream conclusions and latest code diffs forward.

![Cross-agent collaboration workflow running a custom three-stage template with per-stage agent assignments and manual advancement gates](./docs/assets/readme/workflows-collab.png)

### Parallel workspace, live steering & code review

Manage multiple projects and standalone sessions in one cohesive shell with unified headers across all workspace views. The **Board** offers both column and compact table layouts grouped by running, awaiting approval, ready for review, idle, and failed states. The upgraded **Action & Notification Inbox** aggregates approvals (`Y` / `A` / `N`), blocking questionnaires, failures, stalled turns, and completed unread tasks with `Alt+Shift+N` next-item jump, snooze, and per-task/workspace mute.

Day-to-day authoring includes **native mid-turn steering (`Ctrl/⌘+Enter`)** alongside a **persistent message queue** (`Enter` to queue, `Alt+↑` quick edit, zero auto-resend on restart); an upgraded model picker with search, favorites, recents, provider grouping, and **Local / multi-SSH host environment tabs**; **Portable Handoffs** (selectable structured context sections, pinned messages, token budget estimation, and Markdown export); **one-click handback to native CLI** (detaching active handles safely to prevent concurrent writes); built-in `Ctrl+F` find across virtualized and folded steps; dual-engine voice input (OpenAI-compatible transcription API or offline `whisper-cli`); and low-latency prompt dispatch on long conversations.

The right pane brings together seven tools: **Changes** (inline review comments collected into a rework tray, independent cross-agent review, `braid.json` `worktree.copyFiles` + opt-in `setup`/`dev`/`check` scripts, and `git` + `gh` GitHub PR/CI status with one-click failed-log feedback), **Artifacts** (plan version diffs, inline plan comments, controlled doc/image preview), **Plan**, **Files**, **Preview** (embedded browser with element picker & redacted DOM context injection), **Terminal**, and **Info** (verified runtime effective configuration plus Skills & MCP inventory).

![Parallel task board displaying running, awaiting approval with inline actions, ready for review, idle, and failed columns](./docs/assets/readme/board-parallel.png)

### Usage analytics, quota cycles & agent quality telemetry

The **Usage & Quota Cycles** dashboard combines local SQLite turns with multi-source local CLI logs (deduplicated by session ID) to visualize total tokens, cache hit rate, daily trends, and subscription quota cycles—including local verification to filter zero-usage idle gap false positives and one-click cycle sync. Read-only **Agent Quality Telemetry** aggregates 7 local metrics (first-response latency, turn duration, failure rate, average steering corrections, compare adoption rate, first-pass check rate, and compaction frequency), always flagging `< 3` task samples as low-confidence and offering subtle per-project recommendations when starting a new task.

![Usage and quota cycles dashboard showing token totals, cache hit rate, and active subscription cycle progress rings](./docs/assets/readme/usage-telemetry.png)

### Installable skin engine, Theme Studio & skin marketplace

Braid ships a declarative portable skin engine (`.braid-skin` ZIP / `.braid-theme.json`) supporting light/dark color palettes, window/sidebar/chat wallpapers with glassmorphism, custom fonts, 19 custom icon slots, synchronized Shiki / CodeMirror / xterm themes, and opt-in sanitized `custom.css`. Craft and export themes live in the 6-tab **Theme Studio**, or browse the on-demand **Community Skin Marketplace** (9 curated skins in the official catalog, HTTPS + constant-time SHA-256 verification, zero background polling, and one-click default recovery via the titlebar or `BRAID_SAFE_SKIN=1`).

![Appearance settings and community skin marketplace displaying nine curated skins with color swatches, SHA-256 verification badges, and Theme Studio controls](./docs/assets/readme/skins-marketplace.png)

### SSH remotes, mobile clients & local CLI / MCP

**Providers settings** organize detected agents by environment tabs (Local and each SSH host), tucking undetected built-ins away by default while surfacing per-model toggles, process modes, and one-click CLI update checks. SSH reuses system OpenSSH authentication for remote `agy`, `codex`, `claude`, `opencode`, `pi`, and custom ACP agents with remote projects, remote directory creation, remote Git worktrees, and **automatic streaming upload of local document attachments** to `$HOME/.braid/attachments/` with controlled read-only preview.

An optional embedded remote gateway (**`braid-server`**) supports Tailscale binding and one-time QR pairing for native **Android** (`apps/android/`, Kotlin + Jetpack Compose) and **iOS** (`apps/ios/`, SwiftUI) clients. Braid also bundles a loopback-only (`127.0.0.1`) **`braid` CLI and stdio MCP server** exposing 9 orchestration tools so external agents can dispatch and monitor Braid tasks directly.

![Providers settings grouped by Local and SSH environment tabs with detected agents, per-model toggles, and process pool settings](./docs/assets/readme/providers-and-acp.png)

### Scheduled tasks & everyday workflow

Create recurring code-change digests, regression checks, and dependency audits from templates or custom schedules; Braid executes them while running, including when minimized to the system tray. Configure global or per-project default models and effort levels, navigate turns on the collapsible accordion timeline, browse prompt history with `↑` / `↓`, record custom keybindings, choose from three conversation density modes, and switch between Chinese and English live.

![Scheduled tasks view with active schedules on the left and recurring automation templates on the right](./docs/assets/readme/schedules-automations.png)

## Install & get started

### Desktop & mobile apps

- **Windows 10 / 11 (x64)**: Download from [GitHub Releases](https://github.com/ghost0211/Braid/releases/latest):
  - **NSIS installer** (`*-setup.exe`): per-user install (includes `braid.exe` CLI / MCP binary alongside `braid-desktop.exe`) with automatic in-app update checks.
  - **Portable ZIP** (`*-portable.zip`): extract and run `braid-desktop.exe` (includes `braid.exe` in the same folder).
- **macOS (Apple Silicon)**: Supports native window lifecycle, menu bar, `⌘` shortcuts, and Finder PATH discovery; build a local DMG from source with `pnpm build:mac`.
- **Android & iOS remote clients**: Native apps live in [apps/android/](apps/android/) and [apps/ios/](apps/ios/). Enable the gateway in **Settings → Remote & Mobile** and pair via QR code.

### Quick start

1. Install any supported agent CLI and complete sign-in or model auth in that CLI.
2. Launch Braid to auto-detect installed agents; visit **Settings → Providers** to customize CLI paths, add custom ACP agents, or configure SSH hosts.
3. Add a local or SSH project (or start a project-free chat), or open **Compare** / **Workflows** to run multiple agents together.

## Security & privacy

- Workspaces, tasks, transcripts, custom templates, and usage ledgers are stored locally in SQLite. Braid never stores or reads agent credential files; authentication stays with each CLI or OpenSSH.
- Diagnostic exports strip environment variable values, raw tokens, and prompt text. Local MCP tokens are restricted strictly to loopback peers (`127.0.0.1` / `::1`), and voice API keys are read from environment variables only at runtime.
- File and artifact access enforces workspace/worktree path boundaries and explicit read-only allowlists. SSH attachment uploads are isolated under `$HOME/.braid/attachments/` (`0700`/`0600`) with symlink and credential-path guards. Skin packages prohibit JS/HTML, enforce Zip-Slip protection and SVG sanitization, and require HTTPS + SHA-256 verification for marketplace installs. Managed subprocess trees are terminated via Windows Job Objects on Windows and dedicated process groups (`-pgid`) on Unix.

## Build from source

Builds from source on Windows 10/11, macOS (Apple Silicon), and Ubuntu 24.04 with Node.js 24, pnpm 10, and Rust 1.98 (plus MSVC C++ build tools & WebView2 Runtime on Windows, or WebKitGTK 4.1 / GTK3 dev packages on Linux).

```powershell
pnpm install
pnpm dev:web      # Run the browser UI with mock agent data
pnpm dev          # Run the Tauri desktop app
pnpm build        # Build the desktop executable
pnpm build:bundle # Build the Windows NSIS installer including braid.exe
pnpm build:mac    # Build the macOS Apple Silicon DMG
pnpm check        # Run the full quality gate (lint, typecheck, tests, clippy, debug build)
```

[Developer documentation](./docs/README.md) · [Architecture](./docs/02-architecture.md) · [Community Skin Registry](./marketplace/registry.json)
