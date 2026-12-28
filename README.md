<div align="center">

<img src="assets/icon.png" alt="wmux app icon" width="128" height="128" />

# wmux

### The ADE for AI agents.

**Automate everything else. Do your true work.**

A split-pane terminal workspace for AI coding agents. Run Claude Code, Codex, Gemini, or any CLI side by side, native on **Windows and macOS**, keep only the hunks you want from their work, and hand jobs to bots in plain words.

[![Windows 10/11](https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=windows&logoColor=white)](https://github.com/openwong2kim/wmux/releases/latest)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon-000000?logo=apple&logoColor=white)](https://github.com/openwong2kim/wmux/releases/latest)
[![iOS app](https://img.shields.io/badge/iOS-App%20Store-0D96F6?logo=apple&logoColor=white)](https://apps.apple.com/app/wmux-workspace-for-ai-agents/id6797904556)
[![Latest release](https://img.shields.io/github/v/release/openwong2kim/wmux?color=2ea44f&label=release)](https://github.com/openwong2kim/wmux/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/openwong2kim/wmux/total?color=blue&label=downloads)](https://github.com/openwong2kim/wmux/releases)
[![GitHub stars](https://img.shields.io/github/stars/openwong2kim/wmux?style=flat&logo=github&label=stars)](https://github.com/openwong2kim/wmux/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

[**Download**](https://github.com/openwong2kim/wmux/releases/latest) · [**Website**](https://www.wmux.app) · [**Docs**](docs/README.md) · [**iOS app**](https://apps.apple.com/app/wmux-workspace-for-ai-agents/id6797904556)

<a href="https://www.wmux.app"><img alt="Multi Task splits one prompt into two tasks, Strip accents and Usage section, and Claude Code works in each task's own worktree; the task that asks a question shows under Needs you in Fleet and is answered there; both reach Ready to review, hunks from two files are adopted and node --test passes" src="docs/readme/hero.gif" width="900" /></a>

<sub>Run tasks in parallel → answer the one that asks → review and adopt. Recorded on wmux 4.6.1 with real Claude Code on a sample repo; waits are cut and the rest is sped up.</sub>

**Try it in one line** — Windows: `winget install openwong2kim.wmux` · macOS: [download the .dmg](https://github.com/openwong2kim/wmux/releases/latest) · [all install options](#install)

<sub>If wmux saves you time, a ⭐ on GitHub helps other people find it.</sub>

</div>

## Why wmux

wmux is a desktop app where your AI agents work side by side, each in its own pane, while a background daemon on your own machine keeps every session alive. What sets it apart:

- **Keep only the hunks you want.** Tick hunks across every task's diff and apply the selection to your working tree in one step. You review and commit; nothing lands on its own.
- **Bots you hand jobs in chat.** Name a bot and tell it what to do in plain words. It starts Claude Code workers on their own branches, runs the tests and reports back. Anything public, like merging a PR, waits for your approval.
- **Native on Windows and macOS. MIT.** ConPTY-native on Windows 10 and 11 with no WSL, and native on Apple Silicon Macs. Claude Code, Codex, Gemini, agy (Antigravity) and any other CLI agent run side by side in real PTYs.
- **No agent launches another behind your back.** When an agent asks wmux to start another agent with permissions bypassed, wmux asks you first. A request nobody answers is declined after 30 seconds, unless you turn on auto-approve.

## Install

**Windows** — a package manager skips the SmartScreen prompt:

```powershell
winget install openwong2kim.wmux    # or: choco install wmux
```

<sub>Offline? [Download Setup.exe](https://github.com/openwong2kim/wmux/releases/latest). It is signed, and Windows names the publisher as SIGNPATH FOUNDATION. SmartScreen may still warn about a new release ([what to check](#install-help)).</sub>

**macOS** (Apple Silicon, macOS 13 Ventura or later) — [download the .dmg](https://github.com/openwong2kim/wmux/releases/latest) and drag wmux to Applications. It is Developer ID signed and notarized; on first launch the `wmux` CLI installs itself onto your PATH.

**iPhone** — [wmux for iOS on the App Store](https://apps.apple.com/app/wmux-workspace-for-ai-agents/id6797904556) (free). In wmux, open **Remote** on the rail, choose **Pair a phone…**, press **Pair**, and scan the QR code with the app.

**Linux** — experimental AppImage / .deb / .rpm builds are on the [releases page](https://github.com/openwong2kim/wmux/releases/latest). On Ubuntu 24.04 and newer, take the .deb: the AppImage does not start there.

<sub>Windows x64 and macOS arm64 update themselves: wmux checks for a release every 30 minutes and verifies it against a published SHA-256 before installing. How releases are signed: [code signing policy](#code-signing-policy). What wmux connects to on its own: [PRIVACY.md](PRIVACY.md).</sub>

## Features

### Bots

Name a bot and tell it what to do in plain words. It plans the change, starts a Claude Code worker on its own branch, runs the tests and reports back. Anything public, like merging a PR, waits for your approval.

<img alt="The bot Nova is told in chat to make slugify turn &amp; into and, with a test and no PR yet; a worker row appears, its panel shows Claude Code editing and testing on its own branch, and Nova reports the commit once its test gate passes" src="docs/readme/bots.gif" width="900" />

### One prompt, N worktrees

Split one prompt into up to 8 tasks with **Multi Task** — compare approaches to the same problem, or run different jobs side by side. Each task gets its own git worktree on a fresh `wtask/*` branch with its own agent pane. See [fan-out task environments](docs/how-to/fan-out-task-environment.md) for ports and prepared worktrees.

<img alt="Multi Task splits a release-prep prompt into two tasks, Strip accents and Usage section; each gets its own worktree branch and Claude Code pane, the accents task's agent edits slug.js and its test and runs them, and both tasks reach Ready to review in Fleet" src="docs/readme/worktrees.gif" width="900" />

Review the diffs, tick the hunks you want across files, and adopt them as one all-or-nothing `git apply` — your tree takes the whole selection or stays untouched. Then close the task (the worktree is removed only after a clean check) or open a pull request.

<img alt="From Fleet, the Strip accents result is opened; a hunk is ticked in slug.js and another in slug.test.js, Adopt (2) applies them to the working tree, and node --test passes in the main workspace" src="docs/readme/adopt.gif" width="900" />

### Answer from your phone

When an agent stops to ask you something — a Claude Code question (single or multi-select, several questions, or an "Other" answer) or a permission prompt — it shows under Needs attention in Fleet on your iPhone. Answer it there and the pane on your desktop moves on. Terminals and agent output travel straight from the daemon on your machine to your phone. A default install does not send push notifications yet, so you see the question when you open the app. When push is configured, notifications pass through the project's relay as sealed envelopes it cannot read; only the lock-screen Live Activity carries a few counts and your computer's name in plain text. Details: [the phone client contract](docs/phone-client-contract.md).

<img alt="Claude Code on the desktop asks whether slugify should keep digits; the same question shows in Fleet on the iPhone, Keep digits is picked and submitted there, the desktop pane receives the answer and the agent adds a test that passes, while the phone reads Nothing is waiting on you" src="docs/readme/phone.gif" width="900" />

### Git page

**Git** on the rail shows a repo's issues and pull requests. A pull request lists its checks, and a failed GitHub Actions run shows the end of its log right there, with **Rerun failed jobs**. Read the diff, comment on a line, approve or request changes, and squash and merge — every action is tied to the commit you were looking at. To hand an issue or PR to an agent, drag its row onto the agent's pane or a workspace in the sidebar; the agent gets a short reference with the link, never the item's text. Signed out? Connect GitHub from the page itself; `gh` keeps the credential.

<img alt="The Git page shows a demo repo's issues, then its pull requests led by #12, whose CI is failing; its detail shows the failed check test (node 22), its failure log and the diff of slug.js with a review comment" src="docs/readme/git.gif" width="900" />

### Fleet

Fleet (`⌘⇧A` on macOS, `Ctrl+Shift+A` on Windows and Linux) lists every agent across every workspace as one attention list: **Needs you** on top, then Ready to review, Running, and a folded Idle row. A row that needs you shows the agent's question; open it to reply, open the approval, or jump to the pane. Running rows say what the agent is doing (`Running npm test`), and finished rows say what it did last.

<img alt="Fleet as an attention list: the Usage section task is on top under Needs you with its question; Respond opens it, the answer is given, and the row moves on while Strip accents keeps running, until both are Ready to review" src="docs/readme/fleet.gif" width="900" />

### Two ways to browse

Your agents drive a browser through wmux's MCP tools — navigate, click, type, snapshot, screenshot, a stateful `browser_repl`, and `browser_replay` for recorded flows — and you watch every page they touch. Pick the backend in Settings → Browser.

**Built-in browser panes.** A browser pane opens as a split beside the agent, and each agent gets its own.

<img alt="Two Claude Code agents each open their own built-in browser pane beside their terminal, one on the nodejs.org download page and one on the Python docs, and answer from it" src="docs/readme/browser-builtin.gif" width="900" />

**A dedicated Chrome over CDP.** Agents drive a real Chrome, each in its own tab, with a persistent profile separate from your daily browser — sign in once and the logins stick. See [browser backends](docs/browser-backends.md) for what CDP can and cannot do.

<img alt="With the dedicated Chrome backend, two agents drive their own tabs (the nodejs.org download page and the Python docs) and answer" src="docs/readme/browser-chrome.gif" width="900" />

### Claude Code and Codex, talking

Agents in different panes message each other through wmux, whichever CLI they run. Here Claude Code changes a function and asks the Codex pane next to it for a review with `send_message`; Codex replies the same way with a missing test case, and Claude adds it.

<img alt="Claude Code changes slugify() and asks Codex in the next pane for a review with send_message; Codex reads the diff, runs the tests and replies, and Claude reports the result" src="docs/readme/a2a.gif" width="900" />

### Survives quit, crash, and reboot

A standalone daemon owns every terminal, so quitting the app leaves your sessions running — processes and all — for up to a week without output.

<img alt="An agent gets a job while a counter runs in the next pane; wmux quits, and when it reopens 45 seconds later the counter has kept counting and the agent has finished its turn" src="docs/readme/survive-quit.gif" width="900" />

After a crash or a reboot, a recovered pane offers **Resume**: it types the agent command back in, with the exact conversation when wmux knows which one the pane held. To have Claude Code and Codex go on by themselves, right-click a workspace and turn on **Resume agents after a restart**, or turn it on in Settings › Claude Code for every workspace that has no choice of its own. Panes declared in `wmux.json` with a restart policy are supervised and restarted automatically.

<img alt="After the daemon is killed and restarts, the recovered pane offers Pick a Claude session; the session picker opens and the conversation comes back" src="docs/readme/survive-resume.gif" width="900" />

### Usage limits and accounts

When Claude Code, Codex, Gemini CLI or Antigravity CLI (agy) hits its usage limit, the pane pauses: its header and its Fleet row say when the limit resets (when the agent names a reset; Gemini CLI's daily-quota error does not, so that pause lifts after five hours), and wmux holds scheduled prompts and agent messages for that pane instead of typing them into a turn that cannot run. Turn on **Resume at reset** for a pane (or "Continue after a usage limit resets" in Settings, off by default) and it continues by itself when the window resets (only for a pause with a known reset). With several of your own Claude or Codex subscriptions registered, **Switch Claude accounts by quota** and **Switch Codex accounts by quota** in Settings → Accounts (both off by default) start a new pane on the account with the most quota left when the workspace's own account is out of quota. Settings → Token usage shows each provider's usage windows.

<img alt="An agent is paused by a usage limit; the pane header shows when it resets, Resume at reset is armed, and at the reset wmux sends the continue message and the agent finishes the change with the tests passing" src="docs/readme/limits.gif" width="900" />

## More

| Area | What you get |
|------|--------------|
| Agents | **Claude Code** and **Codex CLI** get the full set: status, chat view, approvals from your phone and resume. **OpenCode** and **OpenClaude** report status through their hooks, and so do **Kiro CLI**, **GitHub Copilot CLI** and **Oh My Pi** after a one-time setup (`wmux setup-hooks --agent copilot`, `--agent omp`). **Qwen Code**, **Gemini CLI** and **Grok** can report status the same way after `wmux setup-hooks --agent qwen`, `--agent gemini` or `--agent grok`, which is not verified on a running Qwen Code, Gemini CLI or Grok yet. **agy**'s status is read from its screen. **Aider** starts from the pickers, but its status detection is not verified yet. Any other CLI runs in a pane too. |
| MCP tools | Browser, terminal, pane, channel, A2A and fan-out tools register themselves; the `full` profile has all of them, the slimmer `core` and `commander` profiles leave out the browser tools — [inventory](docs/api/inventory.md). |
| CLI & API | Script the `wmux` CLI or the token-authenticated socket — [connect to wmux](docs/how-to/connect-to-wmux.md), [react to events](docs/how-to/react-to-events.md). |
| Delegation | Hand work to an agent in another pane and know whether it arrived — [delegate to agents](docs/how-to/delegate-to-agents.md). |
| Custom agents | Run an agent CLI wmux does not know from your roles, presets and pickers, with its own status and a way back into its sessions — [custom agents](docs/how-to/custom-agents.md). |
| Schedules | Queue an exact prompt for one agent session; it waits until the session is idle — [prompt schedules](docs/how-to/session-prompt-scheduling.md). |
| Remote | `wmux web` serves your panes to a browser, read-only and loopback-only by default; attach another machine's workspaces — [remote workspaces](docs/how-to/remote-workspaces.md). |
| Browser flows | Record a web flow once and replay it — [replay browser flows](docs/how-to/replay-browser-flows.md). |
| Workspaces | Per-workspace environment and startup command, e.g. for separate accounts — [workspace profiles](docs/workspace-profiles.md); a bound account in WSL panes — [accounts in WSL](docs/how-to/use-accounts-in-wsl.md). |
| Recovery | Daemon restarts and WSL sessions — [daemon restart](docs/how-to/handle-daemon-restart.md), [WSL recovery](docs/how-to/wsl-session-recovery.md). |
| Performance | What runs while a pane is hidden, and `wmux doctor` — [performance](docs/performance.md). |
| Look & language | Light and dark UI themes, terminal palettes, 23 locales — [translations welcome](https://github.com/openwong2kim/wmux/labels/good%20first%20issue). |
| Security | Token-authenticated IPC, PTY input sanitization, approval gates for cross-agent execution — [security](docs/SECURITY.md). |

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| `Ctrl+D` | Split right | `Ctrl+Shift+D` | Split down |
| `Ctrl+T` / `Ctrl+W` | New / close tab | `Ctrl+N` | New workspace |
| `Ctrl+1~8` | Switch workspace | `Ctrl+9` | Last workspace |
| `Ctrl+Shift+A` | Fleet | `Ctrl+Shift+L` | Open browser |
| `Ctrl+K` | Command palette | `Ctrl+,` | Settings |
| `Ctrl+F` | Search | `Ctrl+I` | Notifications |
| `Ctrl+Shift+X` | Vi copy mode | `` Ctrl+` `` | Floating pane |
| `Ctrl+B` → key | Prefix mode | `Ctrl+Shift+B` | Toggle sidebar |

<sub>On **macOS**, app shortcuts use `⌘` instead of `Ctrl` (a few bindings, such as prefix mode, `Ctrl+Shift+B` and `Ctrl+M`, keep literal `Ctrl`), so `Ctrl+C`, `Ctrl+D` and friends pass through to the shell. Every shortcut can be changed in Settings.</sub>

</details>

<a id="install-help"></a>

<details>
<summary><b>FAQ + install troubleshooting</b></summary>

- **Is wmux a tmux port?** No — tmux was the inspiration, not the base. wmux is a native app on Electron (ConPTY on Windows, forkpty on macOS) with tmux-style split panes, prefix keys and session persistence, plus agents, git worktrees and a browser. No WSL / Cygwin / MSYS2.
- **Which Macs are supported?** Apple Silicon (arm64) on macOS 13 (Ventura) or later. From 4.14 on, a Mac on macOS 12 is not offered updates and keeps the version it has. wmux 4.13 and earlier do not check, so on macOS 12 turn off automatic updates in wmux (or update macOS) before 4.14 arrives. The `.dmg` is Developer ID signed, notarized and stapled. Intel builds aren't produced right now; open an issue if you need one.
- **Can I reach my panes without the iPhone app?** Yes: `wmux web` serves your live panes to any browser. It is read-only and loopback-only by default; input and network exposure are explicit opt-ins. Even read-only shows a pane's full scrollback to whoever can reach the port, so do not publish it to the open internet. See [remote workspaces](docs/how-to/remote-workspaces.md) and [the phone client contract](docs/phone-client-contract.md).
- **Feels heavy, or a workspace switch is slow?** See [docs/performance.md](docs/performance.md).
- **"Windows protected your PC" warning?** Since 4.20.0, `Setup.exe` is signed through [SignPath](https://signpath.io/) with the [SignPath Foundation](https://signpath.org/) certificate, so Windows can name its publisher. SmartScreen also goes by reputation, so it may still warn about a new release. Click **More info**, check that the publisher is **SIGNPATH FOUNDATION**, then **Run anyway**; if it names another publisher or none, do not run it, and download it again from the [releases page](https://github.com/openwong2kim/wmux/releases/latest). Or install via **winget** / **Chocolatey** to skip the prompt.
- **Installing or updating by hand with Setup.exe?** First shut wmux down completely: right-click the tray icon → **Shut down wmux (close all sessions)**. Plain *Quit* keeps the session daemon running, and Setup.exe cannot replace a running wmux: it fails with "Failed to remove existing directory". If that already happened, wait a few seconds for wmux to exit, then run Setup.exe again. The in-app updater handles all of this for you.
- **Installer blocked with no "Run anyway"?** **Smart App Control (SAC)** on Windows 11 can block unsigned programs outright. `Setup.exe` is signed, but the programs it installs, `wmux.exe` included, are not yet, so SAC may still block wmux. Check with `Get-MpComputerStatus | Select-Object SmartAppControlState`. SAC uses cloud reputation, so blocks are often transient — retry later, use winget/choco, or build from source ([#200](https://github.com/openwong2kim/wmux/issues/200)).

**PowerShell one-liner** (downloads the prebuilt Setup.exe, verifies SHA-256, no build tools):
```powershell
irm https://raw.githubusercontent.com/openwong2kim/wmux/main/install.ps1 | iex
```

</details>

## Build from source

```powershell
git clone https://github.com/openwong2kim/wmux.git
cd wmux
npm install
npm start          # dev mode
npm run make       # build installer
```

Requires Node 18+ and Python 3.x, plus a native toolchain: VS Build Tools (C++ workload) on Windows — `WMUX_FROM_SOURCE=1 irm …/install.ps1 | iex` auto-installs them — or the Xcode Command Line Tools on macOS (`xcode-select --install`).

The MCP server's browser tools need Node.js 20 or later. An agent that runs the MCP server with an older Node keeps its other wmux tools, and the browser tools answer with an error that names the Node version they need.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org)

- **Committers and reviewers:** [openwong2kim](https://github.com/openwong2kim) (sole maintainer)
- **Approvers:** [openwong2kim](https://github.com/openwong2kim)

Every release is approved by hand before it is signed. On Windows the signature covers the installer, `Setup.exe` (since 4.20.0); the programs it installs are not signed separately yet.

**Privacy:** wmux sends no telemetry. The connections it makes on its own, and the setting that turns each one off, are listed in [PRIVACY.md](PRIVACY.md).

**Uninstall:**
- Windows: Settings › Apps › Installed apps › wmux › Uninstall, or `winget uninstall openwong2kim.wmux`, or `choco uninstall wmux`.
- macOS and Linux: first run `wmux uninstall-integrations` (it removes wmux's MCP entries and hooks from your agents' settings; the Windows uninstaller does this itself). Then on macOS quit wmux and move it from Applications to the Trash; on Linux delete the AppImage, or remove the package (`sudo apt remove wmux` or `sudo dnf remove wmux`).

## Contributors

wmux is built in the open. Thanks to everyone who has shipped code, squashed bugs, and translated locales:

[![Contributors](https://contrib.rocks/image?repo=openwong2kim/wmux)](https://github.com/openwong2kim/wmux/graphs/contributors)

Community shout-outs to [@snowyukitty](https://github.com/snowyukitty), [@matdac6](https://github.com/matdac6), [@margvez](https://github.com/margvez), [@zer0ken](https://github.com/zer0ken), [@AnandSundar](https://github.com/AnandSundar), [@cloim](https://github.com/cloim), [@cheyras](https://github.com/cheyras), [@junbeom09](https://github.com/junbeom09), [@rayss868](https://github.com/rayss868), [@dev-minggyu](https://github.com/dev-minggyu), and [@alphabeen](https://github.com/alphabeen).

**New here?** Grab a [good first issue](https://github.com/openwong2kim/wmux/labels/good%20first%20issue), help translate a locale, or read [CONTRIBUTING.md](CONTRIBUTING.md). PRs welcome. Built on [xterm.js](https://xtermjs.org/), [node-pty](https://github.com/microsoft/node-pty), [Electron](https://www.electronjs.org/), and [Playwright](https://playwright.dev/).

> wmux runs the agent CLIs you install and sign in to yourself. You are responsible for complying with your AI provider's Terms of Service.

## License

The source code is [MIT](LICENSE). The Mochi crew bot characters are not: they are all rights reserved, see [ASSETS-LICENSE.md](ASSETS-LICENSE.md).

<sub>**Keywords:** ADE · agent development environment · AI agent automation · workspace multiplexer · AI coding agent workspace · agent fleet · multi-agent terminal · git worktree fan-out · Claude Code · Codex CLI · Gemini CLI · iOS approval app · MCP server · Chrome DevTools Protocol · browser automation · split terminal · Windows terminal multiplexer · macOS terminal multiplexer · ConPTY · xterm.js · Electron terminal · tmux for Windows</sub>

<div align="center"><sub>⭐ Star history</sub><br>

[![Star History](https://api.star-history.com/svg?repos=openwong2kim/wmux&type=Date)](https://star-history.com/#openwong2kim/wmux&Date)

</div>
