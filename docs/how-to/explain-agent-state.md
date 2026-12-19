# How to find out why a pane shows its agent state

> **Goal:** see why wmux shows a pane as running, waiting, awaiting input,
> complete or idle: which input reported it, which rule matched, and what wmux
> did with it.
>
> **Experimental.** The `--json` shape may change in a later release.

## Ask

```sh
wmux doctor detect --explain '#w1-2'
wmux doctor detect --explain '#w1-2' --json
wmux doctor detect --explain 7f3c0a9e-…        # a ptyId; works without the app
```

The target is a pane name as the pane header and `pane_list` show it
(quote the `#` in a shell), or the pane's terminal id (ptyId). A name needs the
wmux app running; a ptyId needs only wmux's background service. An agent can
run the command from its own pane.

```
pane #w1-2 (pty 7f3c0a9e-…)  daemon: awaiting_input (branch awaiting)  ui: awaiting_input
identity: claude via hook · screen: Claude Code
newest first (UTC, last 32 kept):
  12:04:11  detector    awaiting_input  rule=claude.line.allowTool "Tool approval requested"  internal
  12:04:02  hook        running         kind=agent.tool_started ×14 (until 12:04:10)  applied
  12:03:40  input       running         applied
```

- **daemon** is the status wmux's background service decided, and **branch**
  is the step that decided it: `awaiting` (a dialog is open), `settled` (a turn
  ended), `program-working` (the agent's own status report says it works),
  `activity` (output is flowing) or `idle`.
- **ui** is the status the app shows. The app decides again after the
  background service (for example, it holds back a screen "waiting" on a pane
  whose hooks report), so the two can differ; the report says so when they do.
- **identity** is the agent the pane is attributed to and how wmux knows it:
  `hook`, `process` or `screen`.

Each line is one report, newest first. A report repeated in a row is shown
once, with `×N` and the time of the last one.

| Column | Values |
| --- | --- |
| source | `hook` (the agent's lifecycle hook), `detector` (a screen pattern), `program` (the agent's own status report), `title` (its window title), `spinner` (a running title opening or ending a turn), `silence` (output stopped while the agent's report said it was settled), `input` (an answer or a submit), `transcript` (the agent's transcript) |
| rule | The screen rule that matched, by id, and the rule's own fixed message in quotes |
| kind | The hook signal, such as `agent.stop` or `agent.awaiting_input` |
| outcome | `applied`; `muted-by-program` (the agent's own report owns the pane); `same-dialog` (the dialog was already open); `veto`, `pending` or `internal` (wmux's hook-versus-screen arbitration overruled, held or only traced it); `suppressed-identity` (the pane's process or hook says another agent runs there) |

## What it never shows

No screen text, window title, working directory or matched text is stored or
returned. Every value in the report comes from a fixed list: rule ids, the
rules' own messages, hook signal kinds and the words in the table above.

## JSON

```json
{
  "sessionId": "7f3c0a9e-…",
  "status": "awaiting_input",
  "branch": "awaiting",
  "agentName": "Claude Code",
  "identity": { "slug": "claude", "source": "hook" },
  "evidence": [
    { "t": 1797638651000, "lastT": 1797638651000, "count": 1, "source": "detector",
      "status": "awaiting_input", "rule": "claude.line.allowTool",
      "label": "Tool approval requested", "outcome": "internal" }
  ],
  "capacity": 32,
  "ui": "awaiting_input"
}
```

`t` and `lastT` are epoch milliseconds. `rule`, `label` and `kind` are present
only when they apply. `ui` is `null` when the app could not be read.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Explained. |
| `1` | The pane was not found, the background service is not running, or a usage error. |
| `3` | The background service predates `--explain`: restart wmux after updating. |

Only panes the background service runs are explained. The report covers the
last 32 reports since the pane started; it is kept in memory and is gone when
the pane closes.
