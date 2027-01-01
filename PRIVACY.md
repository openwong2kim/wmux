# Privacy

wmux sends **no telemetry**: no usage statistics, no crash reports and no analytics, to anyone.

## Connections wmux makes on its own

These three happen without you asking. Each has a setting that turns it off.

### 1. Update check

- **Platforms:** Windows x64 and macOS on Apple Silicon. Linux builds do not check.
- **To:** `update.electronjs.org` (the Electron project's update service). When it offers a newer version, wmux also downloads that release's manifest and installer from `github.com` (GitHub Releases of `openwong2kim/wmux`).
- **What is sent:** your wmux version and platform, which are part of the URL, plus what any web request carries (your IP address and a user agent).
- **When:** 15 seconds after wmux starts, then every 30 minutes.
- **Off:** Settings › Language and updates › **Auto-update**. "Check for updates" in the same section still works when you press it.

### 2. Pull request status

- **What it does:** for each pane whose folder is a git repository on a branch, wmux runs the GitHub CLI (`gh pr view`) to show that branch's pull request in the pane and sidebar.
- **To:** the repository's host, through `gh`, with **your own** `gh` sign-in. Nothing happens if `gh` is not installed or not signed in.
- **What is sent:** what `gh pr view` sends for the current branch.
- **When:** while panes are open, normally once every 5 minutes per folder and branch, and again right after you create a pull request from wmux.
- **Off:** Settings › Git safety › **Show pull request status**. When it is off, wmux does not look up pull requests in the background. The Git page still does when you use its commit, push and pull request actions.

### 3. Spell check dictionaries

- **Platforms:** Windows and Linux. On macOS, wmux uses the system's spell checker and downloads nothing.
- **What it does:** the spell checker built into Electron (Chromium) downloads the dictionary for your language from a Google server.
- **What is sent:** a request for that dictionary file, plus what any web request carries.
- **Off:** Settings › Language and updates › **Spell check**. When it is off, wmux turns the spell checker off in every session and builds its windows and browser pages without it, so none of them asks for a dictionary. Turning it back on reaches open windows after wmux restarts.

## Connections you set up

Everything else connects only after you turn it on or use it, and only to services you choose:

- signing in to and running agent CLIs (Claude Code, Codex and others), which talk to their own providers;
- the usage meter (off by default; it reads your Claude usage from Anthropic);
- pairing a phone or another PC, and their notifications. A locked iPhone is notified only after you enter a push relay of your own. That relay and Apple then see the phone's push address, the time and the size of a notification, and a short id that says what kind it is and which pane or request it belongs to, not its text. What the lock screen shows while agents run (counts and this computer's name) is readable to both;
- Bots and their triggers;
- connectors and MCP servers you add, and searching the connector catalog;
- the built-in browser;
- dictation, which downloads its speech model when you first use it;
- git and `gh` commands you run, or that a task you start runs (for example `git fetch` for a new worktree).

wmux stores your data on your own computer.
