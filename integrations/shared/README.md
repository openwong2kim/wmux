# Shared Claude-compatible hook bridge

Many agent CLIs now run lifecycle hooks the way Claude Code does: a command per
event, the event as JSON on stdin, and exit 0 with no output meaning "no
opinion". Such a CLI does not need its own wmux bridge. One bridge,
`bin/wmux-hooks-bridge.mjs`, serves all of them:

```
node "<path>/wmux-hooks-bridge.mjs" <flavour> [<EventName>]
```

A **flavour** is a hook dialect: which config file the CLI reads, what it calls
each event, and where its payload keeps the session id and cwd. The bridge maps
the event to a wmux signal kind and sends the standard `AgentSignal` envelope
over the same `hooks.signal` RPC that every other bridge uses. The daemon's
existing rules apply unchanged: dispatch is by kind, and hook evidence outranks
process and screen evidence for the pane's agent identity.

| Kind sent | What the pane shows |
|---|---|
| `agent.session_start` | idle, before the first turn |
| `agent.user_prompt_submit` | working |
| `agent.awaiting_input` | waiting on you (approval prompts only) |
| `agent.stop` | done / idle |

The flavour table lives in three places that a test keeps identical:
`src/shared/hooks/hookFlavours.ts` (the installer side: config paths, events to
register, command form), `FLAVOURS` in the bridge (the runtime side: event
map and payload fields), and `core/wmux-native/flavours.json`, the table of the
bridge's native twin. The bridge cannot import from `src/`.

`wmux-native` (`core/wmux-native`) is that twin: the same flavours, envelope,
RPC and exit rules, without starting Node for each event (about 10 ms and
1.5 MB instead of about 50 ms and 35 MB). It takes the bridge's own arguments
after its path, `wmux-native "<path>/wmux-hooks-bridge.mjs" <flavour> [<EventName>]`.
`__tests__/hooksBridgeNative.parity.os.test.ts` holds the two to the same
envelope bytes and equivalent logs.

## Rules every flavour follows

- **Metadata only.** The bridge reads the event name, the session id, the cwd,
  and the `source` of a session start. Prompts, replies, tool inputs and
  transcript paths are never read, logged or forwarded.
- **Pane attribution comes from `WMUX_PTY_ID` only.** A hook fired outside a
  wmux pane is dropped. A session id identifies a conversation, not a pane.
- **Only approval events mean "waiting on you".** A prompt submit or a
  pre-tool hook does not (#898).
- **No per-tool-call hooks, and no events nobody has seen documented or
  measured.** Each would cost a process spawn for nothing.
- **Always exit 0, never write stdout.**

## Installing

`wmux setup-hooks --agent copilot` (with `--status` or `--remove`) writes
`~/.copilot/hooks/wmux.json`, a file wmux owns, and copies the bridge to
`~/.wmux/hooks/`. When `COPILOT_HOME` is set, the file goes to
`$COPILOT_HOME/hooks/wmux.json` instead, which is where Copilot reads user hooks
from ([hooks reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference)).
Run the command with the same `COPILOT_HOME` that Copilot sees; `--status`
names the directory it checked. It never edits a settings file you also edit. A file at that
path that wmux did not write is reported and left alone. The plain
`wmux setup-hooks` run does not touch Copilot.

Each entry uses exec form (`"exec"` plus `"args"`), which Copilot starts
without a shell. When the app ships `wmux-native`, the installer writes it
beside its copy in `~/.wmux/hooks/`, runs it there once (`--version`), and only
then moves it into place and writes `"exec"` as that copy; otherwise, or if no
copy runs, `"exec"` is `node`. A refresh whose new build does not run leaves the
copy in place, and the entries keep running it when it ran before. The verdict
is recorded by the binary's bytes, so a build is run once; `--reprobe` runs it
again (after you fix what made it fail). `"args"` is the same in both
forms (the bridge path, the flavour, the event), so a wmux that predates the
native bridge still recognises the file as its own. `--status` says which form
the entries use and why, and never runs the binary. On Windows the binary ships
only once it is signed.

`wmux setup-hooks --agent omp` (with `--status` or `--remove`) does the same
for Oh My Pi, which runs no hook commands: it imports every module in
`~/.omp/agent/extensions/` (`$PI_CODING_AGENT_DIR/extensions/` when that is
set). wmux copies its own module there as `wmux.js`
(`integrations/omp/extensions/wmux.js`, first line
`// wmux-managed: omp-extension`). The module subscribes to omp's
`session_start`, `before_agent_start`, `agent_end`, `tool_approval_requested`,
`tool_approval_resolved` (→ `agent.input_answered`) and `session_shutdown`, and for each one runs `node <bridge> omp <event>` with
only `{session_id, cwd}` on stdin; subagent sessions, and an `agent_end` that
omp continues on its own, are skipped, and so are approval events in a
session with no UI (omp denies those at once). Outside a wmux pane it does nothing.
A module at that path without the marker is left alone.

`wmux setup-hooks --agent qwen` (with `--status` or `--remove`) edits a file
you also edit, because Qwen Code reads user hooks
only from the `hooks` key of `~/.qwen/settings.json` ("User hooks load
regardless of folder trust"). To each of `SessionStart`, `UserPromptSubmit`,
`Stop`, `StopFailure` and `PermissionRequest` it adds one group holding one
hook, `{"type": "command", "command": "node \"<bridge>\" qwen <Event>", "name": "wmux", "timeout": 5}`
(seconds, Qwen's unit). Your other keys, hooks and groups stay as they were; the
file is written back as two-space JSON. A re-run with nothing to change writes
nothing, and a moved bridge is refreshed in place. `--remove` takes out only
the hooks named `wmux` that run the shared bridge for `qwen`, and the `hooks`
key if nothing else is left in it. A file that is not plain JSON (comments,
trailing commas) or whose `hooks` is not an object of arrays is never
rewritten: install prints the entries to add instead. This is set up from
Qwen Code's documentation and has not been checked against a running Qwen Code.

`wmux setup-hooks --agent gemini` does the same for Gemini CLI, in the `hooks`
key of `~/.gemini/settings.json` (user hooks need no trust step there). It adds
one hook to each of `SessionStart`, `BeforeAgent`, `AfterAgent`, `Notification`
and `SessionEnd`:
`{"type": "command", "command": "node \"<bridge>\" gemini <Event>", "name": "wmux", "timeout": 5000}`
(milliseconds, Gemini's unit). It needs `~/.gemini` to exist (run Gemini CLI
once first) and never creates it. The keys Gemini CLI before 0.26 kept inside
`hooks` itself (`enabled`, `disabled`, `notifications`) are left as they are,
and wmux's MCP entry in the same file is untouched by both install and remove.
Gemini runs no hooks when `hooksConfig.enabled` is `false` (0.26 and later; on
by default) or, before 0.26, unless `hooks.enabled` is `true`. Install and
`--status` say when a switch is set to `false`; wmux never changes it. The
same merge, refresh, remove and "not plain JSON" rules as Qwen apply. This is
set up from Gemini CLI's source and documentation and has not been checked
against a running Gemini CLI.

`wmux setup-hooks --agent grok` writes wmux's own `~/.grok/hooks/wmux.json`
(`$GROK_HOME/hooks/wmux.json` when `GROK_HOME` is set); Grok loads every
`*.json` there. The file is in Claude Code's shape, one group per event with
one command, `{"type": "command", "command": "node \"<bridge>\" grok <Event>", "timeout": 5}`
(seconds), for `SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure`,
`StopCancelled`, `Notification` and `SessionEnd`. Your other files there are
never read or written. A `wmux.json` with anything but wmux's commands in it,
or with a field added to one of them, is left alone, and `--remove` deletes the file only when it is wmux's. Hooks load
on grok 1.0.0+; an Esc-cancelled turn reports done only on 1.0.3+ (where
`StopCancelled` exists). The payload is camelCase (`sessionId`), with Claude's
snake_case aliases from 1.0.12, so the bridge reads both. This is set up from
Grok's source and documentation and has not been checked against a running
Grok.

Kiro hooks are set up by hand (see `integrations/kiro/README.md`). A shell-form command (`node "<path>" <flavour> <Event>`) starts
with a bare `node` because PowerShell cannot run a line that begins with a quoted
token (#1882). Both forms are tested under PowerShell 5.1, cmd and Git Bash in
`__tests__/hooksBridgeShells.os.test.ts`.

## Compatibility by CLI

Checked against each CLI's public documentation on 2026-10-08. **Live** means
measured against a running CLI. **Docs** means read off the documentation and
not yet seen working.

| CLI (wmux slug) | Docs | Hook config | Event names | Session id / cwd fields | Windows command | wmux status |
|---|---|---|---|---|---|---|
| Claude Code (`claude`) | [hooks](https://code.claude.com/docs/en/hooks) | `~/.claude/settings.json` `hooks` | The reference set: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SessionEnd`, … | `session_id` / `cwd` | shell, or exec form (`command` + `args`, 2.1.139+) | Own bridge (`integrations/claude`); gates and approval cards need it. Not moved. |
| Codex CLI (`codex`) | `integrations/codex/README.md` | `$CODEX_HOME/config.toml` `[[hooks.*]]` | Claude's names | `session_id` / `cwd` | `command` + `commandWindows` | Own bridge. Claude-compatible on the wire, but its bridge also does thread attribution, sub-agent reclassification and the resume spool, and hooks must be trusted inside Codex. Not moved. |
| GitHub Copilot CLI (`copilot`) | [hooks reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference) | `~/.copilot/hooks/*.json`, `~/.copilot/settings.json` `hooks`, repo `.github/hooks/*.json` | camelCase (`sessionStart`, `agentStop`, …) **or** Claude's PascalCase names, which switch the payload to snake_case | `session_id` (PascalCase mode; `sessionId` in camelCase) / `cwd` | `bash` / `powershell` / `command`, or `exec` + `args` with no shell | **Shared bridge, flavour `copilot`.** Registers `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`. Opt-in installer (honours `COPILOT_HOME`). Live, 1.0.93 on Windows. |
| Gemini CLI (`gemini`) | [hooks](https://geminicli.com/docs/hooks/), [reference](https://geminicli.com/docs/hooks/reference/) | `~/.gemini/settings.json` `hooks` (also project and `/etc/gemini-cli/`) | Its own: `SessionStart`, `SessionEnd`, `BeforeAgent`, `AfterAgent`, `BeforeTool`, `AfterTool`, `BeforeModel`, `AfterModel`, `BeforeToolSelection`, `Notification`, `PreCompress` | `session_id` / `cwd` (also `GEMINI_SESSION_ID` in the env) | `command` only. The docs' Windows examples are PowerShell. | **Shared bridge, flavour `gemini`**: `BeforeAgent` → working, `AfterAgent` → done, `Notification` with `notification_type: "ToolPermission"` → waiting, `SessionEnd` → session end. Installed by `wmux setup-hooks --agent gemini` into `~/.gemini/settings.json`. Docs only. |
| Kiro CLI 2.x (`kiro`) | [2.x hooks](https://kiro.dev/docs/cli/2x-reference/#hooks) | An agent config, `~/.kiro/agents/<name>.json` | camelCase: `agentSpawn`, `userPromptSubmit`, `preToolUse`, `postToolUse`, `stop` | No session id / `cwd` | `command` (shell) | **Shared bridge, flavour `kiro`** (moved from its own bridge; same envelopes). Manual install, see `integrations/kiro/README.md`. Live, 2.15.1. |
| Kiro, unified hooks | [hooks](https://kiro.dev/docs/hooks/) | `.kiro/hooks/*.json` | `PromptSubmit`/`promptSubmit`, `AgentStop`/`agentStop`, `SessionStart`, `SessionEnd`, `preToolUse`, … | Not documented | Not documented | Not supported yet. The stdin fields are not documented. |
| Cursor CLI (`cursor-agent`) | [hooks](https://cursor.com/docs/agent/hooks) | `~/.cursor/hooks.json`, `.cursor/hooks.json` | camelCase: `sessionStart`, `beforeSubmitPrompt`, `stop`, `sessionEnd`, `preToolUse`, … | `conversation_id` on every event, `session_id` on session events / `workspace_roots`, no `cwd` | `command` (shell) | In the registry (launch, session picker), but no hooks: the hooks documented here are the desktop app's, and no document says which hook file the `cursor-agent` CLI loads. Cursor also loads Claude Code hooks from `~/.claude/settings.json` (see below). |
| Grok (`grok`) | [hooks](https://docs.grok.com/build/features/hooks); source in [grok-build](https://github.com/xai-org/grok-build) (`crates/codegen/xai-grok-hooks`) | `~/.grok/hooks/*.json` (`$GROK_HOME/hooks`), `<project>/.grok/hooks/*.json` (needs `/hooks-trust`); also reads `~/.claude/settings.json` and `~/.cursor/hooks.json` | Claude's names plus `StopCancelled`, `PermissionDenied`, `PostCompact`, … | `sessionId` / `cwd` (camelCase; `session_id` too from 1.0.12) | `command`: one with a space runs through `sh -c` (Windows: Grok's own shell pick) | **Shared bridge, flavour `grok`**: `UserPromptSubmit` → working, `Stop` / `StopCancelled` → done, `StopFailure` → failed turn, `Notification` with `notificationType: "permission_prompt"` → waiting. Installed by `wmux setup-hooks --agent grok` as its own file. Docs only. |
| Oh My Pi (`omp`) | [hooks](https://omp.sh/docs/hooks); extension API in `@oh-my-pi/pi-coding-agent` (`src/extensibility/extensions/types.ts`) | Extension modules, `~/.omp/agent/extensions/*.{ts,js}` | omp's own: `session_start`, `before_agent_start`, `agent_end`, `tool_approval_requested`, `tool_approval_resolved`, `session_shutdown`, … | The module passes `ctx.sessionManager.getSessionId()` / `ctx.cwd` as `session_id` / `cwd` | `node`, spawned by the module with no shell | **Shared bridge, flavour `omp`**, through wmux's extension module. Opt-in installer (honours `PI_CODING_AGENT_DIR`). Live, 19.2.1 on macOS (print mode). |
| Qwen Code (`qwen`) | [hooks](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md) | `~/.qwen/settings.json` `hooks`, `.qwen/settings.json` | Claude's names, plus extras (`PostToolBatch`, `TodoCreated`, …) | `session_id` / `cwd` | `command`, with `"shell": "bash" \| "powershell"` | **Shared bridge, flavour `qwen`**: `SessionStart`, `UserPromptSubmit` → working, `Stop` → done, `StopFailure` → failed turn, `PermissionRequest` → waiting. Installed by `wmux setup-hooks --agent qwen` into `~/.qwen/settings.json`. Docs only. |

### Known cross-tool risk

Cursor reads `~/.claude/settings.json` (its "third-party hooks" setting), and
GitHub Copilot CLI reads a repository's `.claude/settings.json`. If wmux's
Claude Code hooks are configured there, those CLIs run the **Claude** bridge,
which reports `agent: "claude"` for a pane that is not running Claude. Not
fixed here; it is the same class of problem as #1823.

Grok runs `~/.claude/settings.json` hooks too, by default. Every hook Grok
runs has `GROK_HOOK_EVENT` set, so while wmux's Grok file
(`~/.grok/hooks/wmux.json` under the OS home directory, or under a non-empty
`$GROK_HOME`, taken verbatim) holds a command running the shared bridge for
`grok`, the Claude bridge exits 0 at once for such a run: no signal, no permission gate, no output, and
the pane is reported by the `grok` flavour only. Without that file, a Grok pane
runs wmux's Claude hooks as before, and they are its only hook signals.

### Measured on a live CLI

- Copilot CLI 1.0.93 on Windows (2026-10-08): loads `~/.copilot/hooks/wmux.json`
  and fires PascalCase `SessionStart`, `UserPromptSubmit`, `PermissionRequest`
  and `Stop` with `session_id` and `cwd`. `exec` finds `node` on `PATH`. With
  `COPILOT_HOME` set it does not read `~/.copilot/hooks/`. Cancelling a
  permission prompt with Esc fires no hook at all, so wmux clears the pane's
  waiting card when it sees the prompt answered at the terminal (#1918).

- omp 19.2.1 on macOS (2026-11-26), `omp -p` under a throwaway `HOME`: the
  module loaded from `~/.omp/agent/extensions/wmux.js` and the bridge sent
  `agent.session_start`, `agent.user_prompt_submit`, `agent.stop` and
  `agent.session_end` with the pane's `WMUX_PTY_ID` and omp's session id.
  Print mode exits as soon as `agent_end` returns, which is why the module
  hands the bridge its stdin as a file and starts the last runs inside the
  handler. The approval events were not exercised.

### Unknowns to settle on a live CLI

- Gemini: whether `AfterAgent` fires for a turn cancelled with Esc, and that
  a hook command runs under PowerShell on Windows as the source says.
- Kiro unified hooks: the stdin payload.
