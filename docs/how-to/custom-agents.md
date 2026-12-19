# How to add a custom agent

> **Goal:** run an agent CLI that wmux does not know from your role bindings,
> fan-out presets and agent pickers, with its own status in the sidebar and a
> way back into its sessions after a restart.

## Define it

Open **Settings › Roles & fan-out › Custom agents** and choose **Add**.

| Field | What it does |
| --- | --- |
| Name | The name panes, pickers and the sidebar show. |
| Command | A program on `PATH`, or an absolute path. No shell syntax. |
| Arguments | Added after the command on every launch. |
| First prompt flag | The flag the first prompt goes after, such as `-i`. Empty: the prompt goes after the command. |
| Model flag | The flag that picks a model, such as `--model`. Empty: a model can't be pinned. |
| Unattended flags | Added only when a fan-out row turns Unattended on. Empty: Unattended isn't offered. wmux never adds one for you. |
| Process names | What wmux looks for to tell the agent is running. Defaults to the command's name. |
| Session picker flag | The flag that opens the agent's own list of past sessions, such as `--resume`. Empty: no resume after a restart. |
| Show in the agent pickers | Offer it in Quick Launch and the **+** menu. |
| Its window title shows when it is working | Read a spinner at the front of its window title as working. |

Settings saves the list to `custom-agents.json` in the wmux folder (`~/.wmux`),
with `agents` and, beside it, `extensions` keyed by the command's name:

```json
{
  "agents": [{ "name": "Tern", "command": "tern", "args": "chat" }],
  "extensions": {
    "tern": { "showInPickers": true, "titleSpinner": true, "resume": { "picker": "--resume" } }
  }
}
```

A command that names an agent wmux already knows is refused.

## Approval

A custom agent starts only after you allow it. The first launch, from a role
binding, a fan-out row or a picker, opens a dialog that shows:

- the launch line, and the session picker line when there is one;
- the first prompt, model and unattended flags;
- the process names;
- the two toggles.

**Allow** starts it. **Cancel** starts nothing, and later launches don't ask
again this session; allow it from Settings instead.

The approval covers exactly what the dialog showed. Changing any field,
including either toggle or the session picker flag, asks again before the next
start. Approvals are saved with the operating system's secure storage; where
that isn't available, an approval lasts until wmux quits. A removed agent is
refused, even if it was allowed before.

Custom agents start only from your own role bindings, fan-out presets and
pickers. A task from another agent, a remote machine or a phone can't define or
start one.

## Its status in the sidebar

While the agent's process runs in a pane, the pane shows its name.

**Program status (OSC 7501).** An agent that prints the program status sequence
sets its pane's status itself:

```sh
printf '\033]7501;state=working\033\\'                    # working
printf '\033]7501;state=blocked:kind=permission\033\\'     # waiting on you
printf '\033]7501;state=idle\033\\'                       # done, waiting for input
```

States are `idle`, `working`, `done`, `blocked` (with `kind=permission`,
`question` or `auth`) and `error`. A report counts only while that agent's
process is running in the pane; the same bytes from a shell or another program
change nothing. A report it prints just before wmux sees its process applies
once it does. When the process exits, its status ends with it.

**Title spinner.** With *Its window title shows when it is working* on, a
window title that starts with a braille spinner frame (`⠋`, `⠙`, …) or `◐`/`◑`
followed by a space reads as working, and the frame going away ends the turn.
Off, the title is only a title.

## Its turn ends on the event bus

**Experimental.** When a custom agent reports the end of a turn itself, with
OSC 7501 or [`wmux agent report`](report-agent-state.md), `events.poll` and
`wmux_events_poll` publish an `agent.lifecycle` event:

```json
{ "type": "agent.lifecycle", "kind": "agent.stop", "source": "program",
  "agent": null, "customAgent": "Tern", "decision": "emit" }
```

- A turn end is a `done`, `idle` or `error` that follows `working` or
  `blocked`, or that arrives while a turn wmux saw start is still open. A
  `done` printed before the first turn, or an `idle` right after a `done`,
  is not a turn end and publishes nothing.
- Report `working` when a turn starts, and `done` when it ends. Right after
  the agent starts, only that pair counts: an agent started on its prompt
  that reports `working` and then `done` publishes one event, while
  `working` and then `idle` there reads as the agent ready after loading and
  publishes nothing. Without `working`, the first prompt after the agent
  starts is not a turn wmux saw start, and a later turn counts only until its
  output goes quiet.
- `error` is published as `agent.stop`, not `agent.stop_failure`: the agent
  ended its turn, and wmux does not know why.
- Turn ends that wmux reads from the title spinner or from quiet output are
  not published. They change the sidebar only.
- A pane publishes at most one such event every 2 seconds. When it reports
  more turn ends inside that time, the last one is published once the 2
  seconds are up.

See [How to react to events](react-to-events.md) for the polling loop.

## After a restart

A pane recovers as a shell. If its last agent was a custom agent that is still
listed, shown in the agent pickers and has a session picker flag, the pane
offers **Open Tern's sessions**:

- The click opens `<launch line> <session picker flag>` in a new tab of the
  same pane, for example `tern chat --resume`, and the agent shows its own list
  of sessions.
- That exact line is the only one allowed. Anything added before or after it is
  refused.
- If the agent changed since you allowed it, the dialog asks first.
- The recovered shell closes only once the agent is running in the new tab. If
  you cancel, or the line is refused or fails to start, the shell and its
  scrollback stay as they were; if the agent isn't seen within 30 seconds, the
  shell stays beside the new tab.
- Typing in the pane, or **×**, dismisses the offer.

No offer appears for an agent that was removed, is hidden from the pickers or
has no session picker flag.

## Limits

- wmux doesn't read a custom agent's screen, hooks or transcripts, and doesn't
  resume an exact conversation; the session picker is the agent's own.
- A custom agent starts as a typed line only, never as a supervised unit.
