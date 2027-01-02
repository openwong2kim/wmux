# Measured terminal-prompt keys

Captured 2026-09-27 by driving each TUI in a PTY with a headless xterm, in an
isolated HOME, and reading the grid after every key. Each fixture records the
TUI version, the grid size, the terminal modes the TUI had enabled, the key
bytes sent to reach that screen (`keysSent`) and the screen text. Paths are
rewritten to `/private/tmp/demo/proj` (same length, so wraps are unchanged) and
the banner's model and plan names are replaced.

Versions: Claude Code 2.1.283, codex-cli 0.157.1, opencode 1.18.30.
openclaude was not installed on the capture machine; it is a Claude Code fork
and is assumed to share Claude's keys.

All three TUIs enable bracketed paste (`?2004h`) and run in the alternate
screen (`?1049h`) with mouse reporting on. Claude Code 2.1.283 draws its
dialogs unboxed: a `────` rule, then the dialog, no `│` frame.

## Claude Code — AskUserQuestion

| Screen | Key | Effect |
| --- | --- | --- |
| One single-select question | digit `N` | Selects option N **and submits**. No Enter |
| | `↑`/`↓` | Moves the `❯` cursor only |
| | `Enter` | Selects the row under the cursor |
| | `Esc` | Cancels the tool (no PostToolUse, no Stop hook) |
| "Type something." row (single-select) | its digit | Moves the cursor into the row's inline text field; nothing submitted |
| | typed text or a bracketed paste | Echoed into the row (paste markers not shown) |
| | `Enter` | Submits the typed text as the answer |
| Several questions (tab bar `← ☐ A ☐ B ✔ Submit →`) | digit on a single-select question | Selects and **advances to the next tab** |
| | `Tab` / `→` | Next tab; `←` previous tab |
| Multi-select question (`[ ]` rows) | digit `N` | **Toggles** row N; the cursor does not move |
| | `Space` / `Enter` on an option row | Toggles the row under the cursor |
| | "Type something" digit | Only toggles its checkbox; the field gets focus only with the cursor on it (`↓`) |
| | `↓` past the last option | Lands on an in-question `Submit` row (no digit); `Enter` there advances |
| Review screen ("Ready to submit your answers?") | `1` | Submit answers |
| | `2` | Cancel |

Measured live on Claude Code 2.1.288 (#1658), answering through the phone
routes: one multi-select question also draws the tab bar with a `✔ Submit`
tab (`←  ☐ Fruit  ✔ Submit  →`), and `Enter` on its Submit row draws the
review screen. A multi-select question that is not the last one labels the
in-question row `Next` instead of `Submit`; `Enter` there moves to the next
tab. One single-select question still draws ` ☐ Color` with no Submit tab.
A long option label wraps onto the description's indent (` ` × 5), and under
the bottom rule the picker draws only `N. Chat about this` and its key hint.
The screens are in `claude-2.1.288/` (an 80×24 pane in the main buffer, not
the alternate screen, so they sit apart from the fixtures above).

Measured on Claude Code 2.1.292 (captured 2026-10-07 in an 80- and a 60-column
pane): a question whose text wraps draws a `│ ` gutter on each of its rows; a
one-row question draws none, and option rows and their (wrapped) descriptions
draw none either. The review screen draws ` │ ` before each row of a wrapped
`● question` entry; the answered block draws no gutter. Keys are unchanged.
The screens are in `claude-2.1.292/` (main buffer).

Measured on Claude Code 2.1.311 (captured 2026-10-27 in a 57- and a 40-column
pane, main buffer): a single-select question with a `preview` on any option
is drawn side by side. The left column holds the option labels only (a long
label wraps onto a 4-space indent; no description, no `Type something` row).
The right column, from a fixed column (32 at 57 columns, 23 at 40), holds a
box with the focused option's preview (`No preview available` for an option
without one, a `├─── ✂ ─── N lines hidden ┤` row when it is cut), its `┌───┐`
on option 1's row, then `Notes: press n to add notes`. Under the bottom rule
the chat row has no digit (`  Chat about this`) and the hint gains
`· n to add notes ·` (`· Tab to switch questions ·` with several questions).
A multi-select question with previews is drawn as usual.

| Screen | Key | Effect |
|---|---|---|
| preview question | a digit | Moves the cursor to that option and shows its preview; selects nothing |
| preview question | `Enter` | Selects the option under the cursor: the next tab, the review, or (alone) the answer |

Measured on Claude Code 2.1.358 (2027-01-01, 44 to 118 columns, main and
alternate screen alike), drawn so since 2.1.339: the dialog is set in by two
columns under an `Ask · <header>` row, or `Ask  A ✔   B   Submit` for several
questions (wrapped between tabs on a narrow pane), with no bottom rule and no
chat row. The free-text row reads `Type something else`, the key hint names
what fits (from 2.1.341 at the latest in small letters). Keys are unchanged, except that `Enter` on
the Submit row of ONE multi-select question answers at once, with no review.
The review lists each question's header, not its text. In a list, an answer
with a comma or a quote is quoted (`"plums, \"ripe\""`), on the review and in
the answered block. A short pane keeps the header and the question and scrolls
the options (`↓ 3.`, `+1 more option`). Option previews are no longer drawn:
the tool refuses the field. The screens, key by key, are in
`../claude-dialogs/` (2.1.339 and 2.1.358). To draw those of another version:

    npm pack @anthropic-ai/claude-code-linux-arm64@<version> && tar xzf *.tgz
    node scripts/claude-dialog-screens.mjs --claude package/claude --out <dir> --size 60x40

It needs no login and no model: a stand-in on loopback answers Claude Code.
`.github/workflows/claude-dialogs-weekly.yml` does it every week for the newest
version and opens an issue when the readers do not know what it draws.

The permission dialogs changed in the same version, and only in their key row:
`tab to amend · esc to cancel` (`esc to cancel` with the cursor on a standing
grant), `enter to confirm · esc to cancel` under Fetch, and under the plan
`esc to cancel`, after `ctrl+g to edit in <editor> · <path> · ` when an editor
is set. The countdown reads `⚠ Claude Code will automatically block this
request in 1:59, to avoid holding up an unattended session` (2.1.337 already).

A background agent's dialog while the lead has nothing to do (2.1.339 and
2.1.358, 2027-01-02, 30 to 120 columns) has a longer key row: `tab to amend ·
ctrl+x ctrl+k twice to stop background agents · esc to cancel`, without the
first part on a standing grant; the front is what a narrow pane cuts
(`tab to amend · ctrl+x ctr… · esc to cancel`). After one `ctrl+x ctrl+k` it
says `again` for `twice` until the second. Fetch keeps its own key row, and so do
all dialogs of the lead, its questions and its plan included; an agent has no
AskUserQuestion. Below some 47 columns the title `Bash command · from the
<name> agent` is drawn in two columns, each wrapped on its own. `<name>` is the
agent's `name`, else its type. While two dialogs wait, the title row ends in
`1 of 2`, and the second one keeps its `2 of 2` once the first is answered.
Refusing such a dialog (`No` or `Esc`) ends neither the agent nor the lead's turn.

The hooks of an agent's call carry its `agent_id` (PermissionRequest has no
`tool_use_id`). The call is in `<session>/subagents/agent-<agent_id>.jsonl` next
to the lead's transcript within a second of the hook, not yet when the hook
runs. The lead's Stop lists the agents that still run in `background_tasks`; it
can come with an agent's dialog up, and does each time another agent ends. A
background agent lives on over `/clear` and `/resume`: its hooks then carry the
session id of that moment, and it goes on writing in that session's folder. Neither
can be typed while a dialog is up.

A dialog taller than its pane is drawn whole when the PTY gets 1000 rows
(2.1.283, 2.1.339 and 2.1.358 on Linux, 60 columns, 100 and 400 lines of command; the
screens are in `claude-dialogs-tall/`). Every resize draws the whole screen anew, starting
with a clear, after the mouse modes it already had on (and, up to 2.1.339, two terminal
queries). In a wmux pane that drawing is not a synchronized frame, elsewhere it can be. Back at 40 rows the screen is the one
from before, and a digit works as if nothing had been. 200 rows were not enough for 100
wrapped lines.

With a `permissions.ask` rule that names it, any tool asks, also those that
otherwise never do: `Agent`, `ToolSearch` and `Skill` were drawn, each with `Do you
want to proceed?`. So no waiting call can be ruled out by its tool alone. An
`Agent` call has its result as soon as the agent runs, with and without
`run_in_background`.

The plan shown is the plan file's text, whatever `plan` the call itself carries
(measured on 2.1.283, 2.1.311, 2.1.339 and 2.1.358 with another text and with
none). The PermissionRequest hook and the transcript's `tool_use` both carry the
file's text, with its path.

The screens are in `claude-2.1.311/`, beside one synthetic screen (marked so
in its `note`) of the shape a 57-column phone-sized pane logged with the box
from column 31.

## Claude Code — ExitPlanMode ("Would you like to proceed?")

Options measured (default start): `1. Yes, and use auto mode`,
`2. Yes, manually approve edits`, `3. Tell Claude what to change`. Started with
`--allow-dangerously-skip-permissions`, option 1 reads
`Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session`.
There is no "No, keep planning" row in this build.

| Key | Effect |
| --- | --- |
| `1` / `2` | Approve immediately (no Enter) |
| `3` | Moves the cursor into the feedback text row; nothing submitted |
| text / bracketed paste, then `Enter` | Rejects the plan with that feedback; Claude re-plans and asks again |
| `3`, `Enter` with no text | Rejects the plan, ends the turn, stays in plan mode (text is optional) |
| `shift+tab` on row 3 | Approves with the typed feedback (hint shown, not exercised) |
| `Esc` | Rejects the plan ("User rejected Claude's plan"), ends the turn, stays in plan mode (measured through the phone `/decline`, 2026-09-28) |

## Claude Code — permission dialogs (Bash, PowerShell, Edit, Write)

| Dialog | Options | Keys |
| --- | --- | --- |
| Write (create) / Edit | `1. Yes`, `2. Yes, and switch to accept edits … for this session (shift+tab)` (wraps to two rows), `3. No` | `1`, `3` act immediately. `3` (No) rejects with no text prompt. `Tab` turns the focused row into an amend field (`1. Yes, and tell Claude what to do next`); `Tab` again restores it |
| Bash | `1. Yes`, `2. Yes, and always allow access to <dir> from this project`, `3. Yes, and switch to auto mode …`, `4. No` | Digits act immediately. `4` (No) interrupts the turn ("What should Claude do instead?") |
| Bash, grid too short | Command top scrolled off; option list windowed with a `↓` marker (`4. No` not drawn at 80x11) | A digit still works for an option that is not drawn |
| Fetch (WebFetch, 2.1.292) | `1. Yes`, `2. Yes, and don't ask again for <host>`, `3. No, and tell Claude what to do differently (esc)` | `1` fetches at once. `3` and `Esc` both reject and interrupt the turn ("What should Claude do instead?"). No footer is drawn |
| Read file (Read outside the project, 2.1.292) | `1. Yes`, `2. Yes, allow reading from <dir> during this session`, `3. No` | Footer `Esc to cancel · Tab to amend`, as Bash |

The Fetch and Read screens were captured on Claude Code 2.1.292 in manual mode
(`--permission-mode default`), in a pane of an isolated wmux daemon
(`WMUX_DATA_SUFFIX`), read with `daemon.readSessionText` and padded to the
grid height; the narrow variants are the same dialog after a pane resize. They
are in `claude-2.1.292/` (alternate screen).

Measured on Claude Code 2.1.293 and 2.1.294 on Windows (captured 2026-10-08 in
a 100- and an 80-column ConPTY pane of an isolated daemon, manual mode): the
Bash dialog draws `Tip: auto mode handles these prompts for you — choose
"switch to auto mode" below` between the title and the call's description (an
80-column pane wraps it onto a second prose row, `below`), and its options are
`1. Yes`, `2. Yes, and always allow access to <dir> from this project`,
`3. Yes, and switch to auto mode · auto mode handles these prompts for you`,
`4. No`. Keys on that pane, written raw to the PTY:

| Bytes | Effect |
| --- | --- |
| `1` / `4` | Act immediately, as above |
| lone `ESC` (`\x1b`) | Nothing: the dialog (and an AskUserQuestion picker) stays up. ConPTY runs the pane's input in win32-input-mode; the likely reason (not observed) is that conhost holds a bare ESC as the start of a sequence |
| `CSI 27;1;27;1;0;1 _` `CSI 27;1;0;0;0;1 _` (the Esc key record pair) | Cancels at once: the Bash dialog interrupts the turn, the picker answers "User declined to answer questions" |
| lone `\r`, `ESC [ B` | Enter and Down on the picker, as in the table above |

The screens are in `claude-2.1.293/` (alternate screen). The user name in the
paths is replaced at the same length, so wraps are unchanged, and the banner's
model and plan names are replaced.

The PowerShell tool (Claude Code 2.1.294 on Windows, captured 2026-10-08 the
same way, 100x30 and 80x24, #1936). Its call input is `{ command, description
}`, as Bash's. The dialog is titled `PowerShell command` and laid out as the
Bash one: the description, the boxed command (a `│` gutter when it wraps), and
a reason row under the box when Claude has one (`Command contains script block
that may execute arbitrary code`). No `Tip:` row and no auto-mode option were
drawn in this run.

| Dialog | Options | Keys |
| --- | --- | --- |
| PowerShell | `1. Yes`, `2. Yes, and always allow access to <dir> from this project` (wraps at 80 columns), `3. No` | `1` runs the command. `3` (No) interrupts the turn. The Esc key record pair cancels it ("Interrupted") |
| PowerShell, with a reason row | `1. Yes`, `2. No` | `1` runs the command |
| Write (create, 2.1.294) | `1. Yes`, `2. Yes, and switch to accept edits … for this session (shift+tab)`, `3. No` | `3` rejects. With wmux's default PreToolUse gate the call first waits for the gate's deadline (Write is gated, PowerShell is not) |

The screens are in `claude-2.1.294/`, sanitized as above.

The WebSearch tool (Claude Code 2.1.296 on macOS, captured 2026-10-10 in a
PTY read with `@xterm/headless`, `--permission-mode default --setting-sources
project --strict-mcp-config` as Moa's brain runs, main buffer). Its call input
is `{ query, mode: "standard" }`, plus `allowed_domains` when the model sets
one; the PermissionRequest hook's `tool_input` is the same object. The dialog
is titled with Claude's generic `Tool use`, draws `│ Claude wants to search
the web for: <query>`, and boxes the call between dashed rules as
`Web Search("<query>")` (the query verbatim, quotes not escaped; a `│` gutter
when it wraps). One allowed domain is drawn as `, only allowing domains:
github.com` before the closing `)`. Footer `Esc to cancel · Tab to amend`.

| Dialog | Options | Keys |
| --- | --- | --- |
| WebSearch, 80 columns or wider | `1. Yes`, `2. Yes, and don't ask again for Web Search commands in <cwd>` (the TUI cuts it with `…` when the cwd does not fit), `3. No` | `Esc` rejects and interrupts the turn ("Interrupted · What should Claude do instead?"). Digits were not pressed |
| WebSearch, 50 columns | `1. Yes`, `2. No` (the standing grant is not drawn) | as above |

Because `2` is the standing grant in one layout and `No` in the other, wmux
offers WebSearch's `1. Yes` only and denies with the Esc decline. The screens
are in `claude-2.1.296/` (the user name in paths replaced at the same length,
the plan name replaced), with the 2.1.296 Fetch dialog, unchanged from 2.1.292.
Grep and Glob are not tools on 2.1.296 ("No such tool available").

## Claude Code — other menus

The startup Bypass Permissions warning (`❯ No, exit` / `Yes, I accept`) has no
digits: `↓`/`↑` then `Enter`. Text typed at it is swallowed. Its fixture's
mode set is not reliable (the first launch had typed text land on it).

## Codex CLI

The isolated HOME has no Codex login, so the first capture reached only the
first-run sign-in menu (`codex-login-menu.json`): a `>` cursor on numbered rows,
`↓` moves it.

The approval overlays were captured on 2026-09-28 (phone-decision PR0) without
any login: `codex app-server --listen unix://…` in a scratch `CODEX_HOME` with a
loopback fixture model provider, the TUI attached with `--remote` through
`createCodexTuiRelay`, `approval_policy = "on-request"`, `sandbox_mode =
"read-only"` (0.157.1 rejects `"untrusted"`). The project was pre-trusted in
config, so the trust prompt was not shown.

| Overlay | Options drawn | Key | What the TUI sends |
| --- | --- | --- | --- |
| Command (`codex-approval-exec-01.json`) | `› 1. Yes, proceed (y)`, `2. Yes, and don't ask again for commands that start with …` (p), `3. No, and tell Codex what to do differently (esc)` | `Enter` on row 1 | `{"decision":"accept"}` |
| | | `Esc` | `{"decision":"cancel"}`; the turn is interrupted |
| File change (`codex-approval-patch-01.json`) | `› 1. Yes, proceed (y)`, `2. Yes, and don't ask again for these files (a)`, `3. No, and tell Codex what to do differently (esc)` | `Esc` | `{"decision":"cancel"}`; the turn is interrupted |

The `y`/`p`/`a` letters are drawn but were not exercised. Codex approvals are
answered over the app-server protocol, never by keys: once the request is
answered, the server sends `serverRequest/resolved` and the TUI closes the
overlay by itself (measured with an answer injected on the TUI's own upstream
connection). Both fixtures are reference only and must stay unparsed. Request
and response shapes: `src/daemon/web/__tests__/fixtures/codex-server-requests.json`.

## OpenCode

Reached with the free default model and `"permission": {"bash": "ask"}` in the
project `opencode.json`.

| Key | Effect |
| --- | --- |
| `←` / `→` | Move the selection across `Allow once` · `Allow always` · `Reject` |
| `Enter` | Confirm the selected button |
| digits | Ignored |

The selected button is shown only by colour (background 215 vs 234), so the
text fixtures cannot show which one is selected. `Reject` closes the dialog
immediately with no text prompt.
