# wmux-claude-integration

A Claude Code plugin that turns wmux's heuristic agent detector into a
deterministic notification source. When installed, every `UserPromptSubmit`,
`Stop`, `StopFailure`, `SubagentStop`, `SessionStart`, and (optionally)
`PostToolUse` event from Claude Code is delivered to wmux via its native auth-protected named pipe,
deduplicated against the legacy regex detector, and fanned out to wmux's
toast / sound / ring / taskbar-flash channels with sub-200ms latency.

## Why

Pre-plugin, wmux watched terminal output with regex and a 5-second
idle fallback. That works most of the time, but it misses real
turn-ends and fires false positives when streams stall mid-tool-call.
Claude Code itself knows the truth, and exposes it through hooks.

This plugin is the bridge: hook fires → bridge reads stdin and
`~/.wmux-auth-token` → talks to wmux's main pipe → notification fans out.

## Install

### Option A — from GitHub (typical)

Run inside Claude Code:

```
/plugin marketplace add openwong2kim/wmux
/plugin install wmux-claude-integration@wmux
```

### Option B — from a local checkout (dev / dogfood before merge)

If you've cloned this repo and want to test the plugin against the
current branch without pushing to GitHub first:

```
/plugin marketplace add D:/wmux
/plugin install wmux-claude-integration@wmux
```

Substitute your local clone path. Claude Code reads
`.claude-plugin/marketplace.json` from that directory.

### Option C — `wmux setup-hooks` (no plugin)

If you'd rather not use the marketplace plugin at all, the wmux CLI can
install the same 4 hooks directly into your Claude Code user settings
(`~/.claude/settings.json`):

```
wmux setup-hooks                 # install (keeps the profile already on disk)
wmux setup-hooks --signals-only  # install WITHOUT the per-tool-call gate hook
wmux setup-hooks --with-gate     # put the gate back
wmux setup-hooks --status        # show profile, install + bridge freshness
wmux setup-hooks --remove        # uninstall (leaves your other hooks intact)
```

This copies the bridge to a stable path (`~/.wmux/hooks/wmux-bridge.mjs`)
and references it from settings.json, so it survives app updates. Re-run
`wmux setup-hooks` after a wmux update to refresh the copied bridge.

"Leaves your other hooks intact" is per **command**, not per matcher group.
Claude Code allows several commands under one matcher, so if you have added one
of your own beside wmux's, `--remove` — and every re-install, including the
bridge refresh above — takes out only the wmux command and leaves your group,
its matcher, and your commands exactly where they are (#1008).

### The native hook runner

Where the app ships `wmux-native`, `setup-hooks` (and the Settings Install and
Update buttons) copy it to `~/.wmux/hooks/wmux-claude-hook`, run its
`--self-test`, and only once that prints this build's protocol and the pin of
this build's bridge write the entries as `"<copy>" "<bridge>" <Event>`.
Otherwise the entries stay `node "<bridge>" <Event>`. The copy is the bridge
ported to Rust, so a hook no longer pays node's startup. At boot the app refreshes the copy (never settings.json), right after the
bridge. `wmux setup-hooks --status` and `wmux doctor` say which form runs, and
why.

To go back to node:

- At once, without touching settings: `touch ~/.wmux/hooks/native-disabled`.
  Every native run then hands itself to `node <bridge>` (where there is no
  node on PATH, the runs stay native; doctor says so).
- For good: `wmux setup-hooks --runtime node` writes the node form now and on
  every later install (`--runtime native` turns it back). Only an installed
  wmux's CLI changes this.
- A wmux from before the native runner reads the native entries as its own:
  its `setup-hooks` writes them back as node, and its `--remove` removes them.

On Windows the copy is `~/.wmux/hooks/wmux-claude-hook.exe`, and the entries
are exec form, `{"command": "<copy>", "args": ["<bridge>", "<Event>"]}`, which
Claude Code starts without a shell. A shell line cannot begin with the quoted
copy there: without Git Bash, Claude Code runs hooks through PowerShell, which
reads a leading quoted token as a string (#1882). Exec form needs Claude Code
2.1.139 or later, so while an older one is installed the entries stay on node.
A wmux from before this form does not read exec-form entries as its own, so
before going back to one on Windows, run `wmux setup-hooks --runtime node`:
otherwise the older build's `setup-hooks` adds node entries beside them and
each hook runs twice.

`--reprobe` runs the self-test again for a build already judged, and
`--native-from <path>` copies another build (a checkout's
`core/wmux-native/target/release/wmux-native`) instead of the shipped one,
until the next start of the installed app puts its own build back: the app
keeps the copy in step with the bridge it ships.

**Caveat — do not combine with the plugin.** If you install BOTH this
plugin (Option A/B) and the `setup-hooks` settings entries, each turn
fires the hook twice. wmux dedups hook-vs-detector, but not
hook-vs-hook, so you'd get double signals. Pick one path.

### Hook profiles — `--signals-only` (#970)

The permission gate is a **wide `PreToolUse` hook**: Claude Code spawns the
bridge on every single tool call. That costs ~120 ms per call on Windows 11, of
which ~85 ms is bare `node` startup — so once the hook is registered the cost
cannot be optimised away, only not paid. `gatedTools: []` does not help; a
policy of "gate nothing" still spawns the process that asks.

Both things the wide hook does need a web surface to be worth anything:

- it resolves remote permission gates, which arm only under
  `wmux web --allow-input`, and
- it feeds `agent.tool_started` liveness, which is fanned out to web clients
  and is a no-op with no server running.

So a terminal-only operator pays the spawn for neither. `--signals-only`
installs the turn-boundary signals (`UserPromptSubmit` / `Stop` / `StopFailure` /
`SubagentStop` / `SessionStart`)
and the `AskUserQuestion` approval pair, and nothing else — no wmux hook then
runs per tool call. Remote approvals stop working until `--with-gate` puts the
gate back, and `wmux web --allow-input` says so on startup rather than leaving
your phone waiting on approvals that will never be raised.

The profile is derived from `settings.json` itself, not stored beside it, so a
bare `wmux setup-hooks` — including the app-update refresh and the in-app
"install hooks" button — keeps whatever profile is already installed.

**This is a `setup-hooks` feature only.** A Claude Code plugin ships one
`hooks/hooks.json`, and this plugin's includes the gate; there is no per-install
profile switch in the plugin format, and a gate that disabled itself at runtime
would still pay the spawn that is the actual cost. Running
`wmux setup-hooks --signals-only` with the plugin active therefore reports that
it had no effect instead of pretending. To get the signals-only profile,
uninstall or disable the plugin and use Option C.

### After either path

Restart your Claude Code session for the hooks to take effect. wmux
must be running to receive signals; if it isn't, the bridge logs the
miss to `~/.wmux/bridge.log` and exits 0 so Claude is not slowed
down.

When you edit `bin/wmux-bridge.mjs` locally, run `/plugin reload` in
Claude Code (or restart the session) to pick up the change.

## Architecture

```
Claude Code event (Stop / PostToolUse / ...)
   │
   ▼
hooks/hooks.json registers:
   node ${CLAUDE_PLUGIN_ROOT}/bin/wmux-bridge.mjs <HookName>
   │
   ▼
bin/wmux-bridge.mjs (self-contained, no TS imports)
   │ 1. Reads hook payload from stdin
   │ 2. Reads ~/.wmux-auth-token
   │ 3. Connects to \\.\pipe\wmux-{user}  (Windows)
   │                  or ~/.wmux.sock     (Unix)
   │ 4. Sends RPC: hooks.signal { kind, agent: "claude", cwd, ts, payload }
   ▼
wmux PipeServer → RpcRouter → hooks.rpc handler
   │ resolves cwd → workspaceId/ptyId via workspace.list
   │ HookSignalRouter dedup against AgentDetector (10s window)
   ▼
sendNotification → renderer → toast / sound / ring / taskbar flash
```

## Files

- `.claude-plugin/plugin.json` — plugin manifest
- `hooks/hooks.json` — hook registrations (8 entries)
- `bin/wmux-bridge.mjs` — bridge executor (self-contained Node script)
- `marketplace.json` — marketplace listing
- `README.md` — this file

## Privacy and security

- The bridge reads ONLY `~/.wmux-auth-token` (mode 0600, owned by you)
  and the stdin hook payload Claude Code sent it.
- Bridge writes a one-line JSON record per fire to `~/.wmux/bridge.log`
  (timestamp, hook name, outcome). No payload contents are logged.
- Nothing leaves your machine. The bridge talks only to wmux's local
  named pipe.
- If wmux is not running, the bridge exits without ever opening a
  socket connection.

## Phase 1 scope vs. Phase 1.5 (deferred)

This is the Phase 1 backbone. The list below is ordered as a
fallback ladder — if Phase 1.5 capacity runs short, items are cut
from the top, never from the bottom. The hard floor must ship before
Phase 2 starts.

### Fallback ladder (cut from top first)

1. **First cut — First-run onboarding banner** (`HookOnboardingBanner.tsx`).
   Users can still install via the README command. Banner is a
   discoverability nice-to-have.
2. **Second cut — Settings "Plugin signal health" card.** Data
   collection (SignalLatencyMeter + uiSlice fields) already ships
   in Phase 1. The IPC bridge from main → renderer and the card
   itself land in Phase 1.5. Fallback diagnostic: tail
   `~/.wmux/bridge.log` for per-fire outcomes.
3. **Third cut — TokenTracker `/cost` regex maintenance.** Hook
   path already covers token counts authoritatively for plugin
   users. The regex stays as a no-plugin fallback but does not
   need new patterns if Claude Code's `/cost` format changes.
4. **Hard floor — Bidirectional hook ↔ AgentDetector dedup wiring.**
   Phase 1 ships `HookSignalRouter` with the ledger + `recordDetector()`
   API, but `PTYBridge.onEvent` is not yet calling it. Result: a
   hook fire and a detector regex match within ~1s can both emit
   notifications. This must ship before Phase 2; otherwise the
   dedup story is dishonest. Files involved: `src/main/pty/PTYBridge.ts`
   constructor injection of the router, gate the `agentDetector.onEvent`
   `sendNotification` call through `recordDetector`. Helper
   `agentStatusToSignalKind` already exported in `AgentDetector.ts`.

### What capacity looks like

Phase 1.5 estimated: 8–12 hours/week × 2–3 weeks = 20–30 productive
hours. Phase 2 estimated: 8–12 h/w × 4–6 weeks = 40–60 hours. If
reality falls short of the estimate at any gate, cut from the
ladder above. Silent slipping is the worst failure mode — every
cut is recorded in this README and in `plans/wmux-claude-integration.md`.

If any of these matter for your dogfood case, file an issue on
`openwong2kim/wmux` and we'll prioritize Phase 1.5.

## Troubleshooting

- **No notifications:** check `~/.wmux/bridge.log` — every fire is
  logged. If you see `"outcome":"no-auth-token"`, wmux isn't running
  (or hasn't written the token file yet). If you see
  `"outcome":"connect-error"`, the pipe path can't be reached —
  ensure wmux is the current user's instance. If you see
  `"outcome":"rpc-rejected"` with `reason: "no-workspace-match"`,
  the hook fired in a cwd that doesn't belong to any wmux workspace
  (run `cd` into a wmux-tracked dir).
- **Two notifications per turn:** Phase 1.5 dedup wiring is not
  landed yet. The plugin notification and the legacy regex detector
  can both fire. Workaround: temporarily disable wmux's heuristic
  notification in Settings → Notifications (or wait for Phase 1.5).

## Uninstall

```
/plugin uninstall wmux-claude-integration
```

wmux falls back to its built-in regex detector immediately. No wmux
restart needed.
