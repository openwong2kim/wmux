# How to report a custom agent's state from a subprocess

> **Goal:** set a [custom agent](custom-agents.md)'s status in its pane from
> the agent's own process, or from a tool it runs, when printing OSC 7501 to
> the pane is not possible (the process has no terminal, or its output is
> captured).
>
> **Experimental.** The command, its flags, the reasons and the exit codes may
> change in a later release.

## Report

Run `wmux agent report` from the custom agent's process, or from any process
running under it:

```sh
wmux agent report --state working
wmux agent report --state blocked --kind permission --msg "Allow the deploy?"
wmux agent report --state idle
```

| Flag | Value |
| --- | --- |
| `--state` | Required: `idle`, `working`, `done`, `blocked` or `error`. |
| `--kind` | With `blocked`: `permission`, `question` or `auth`. |
| `--progress` | `0` to `100`, with `working` or `blocked`. |
| `--seq` | A whole number from 1 up; see [Ordering](#ordering). |
| `--title`, `--msg` | Short text, with the same limits as OSC 7501. |
| `--json` | Print the result as JSON. |

Each flag but `--json` takes a value, as `--flag value` or `--flag=value`;
`--json` stands alone. Write a value that starts with `-`, such as a message,
as `--msg=-x`. Any other flag or argument is an error. There is no pane argument: wmux finds the pane from the process
that runs the command.

The states mean the same as in [OSC 7501](custom-agents.md#its-status-in-the-sidebar),
and a report feeds the same sidebar, Fleet and notifications. There is no
`clear` state.

A report that ends a turn is also published on the event bus as an
`agent.lifecycle` event with `source: 'program'` (experimental; see
[Its turn ends on the event bus](custom-agents.md#its-turn-ends-on-the-event-bus)).
A pane publishes at most one such event every 2 seconds; a turn end inside
that window is published when it closes. Report `--state working` when a turn
starts: a `done` with no turn open, such as one sent before the first turn,
does not count as a turn end.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Applied, or not applied as `stale-seq` (a report with a higher `--seq` was already applied). |
| `1` | Refused. The reason is printed; see the table below. Also a usage error. |
| `3` | This wmux does not support agent report: the app, or its background service, is older. |

`wmux capabilities` lists `agent.report` when the app supports it. It does not
check the background service, so handle exit code 3 on every report as well.

## What is accepted

A report is applied when all of these hold:

- The process runs in a wmux pane.
- wmux confirms which process sent the report. On macOS and Linux it reads
  that from the connection. On Windows the process's own pid is used as sent.
- A custom agent is running in that pane, and wmux has found its process.
- The reporting process is the custom agent's process or runs under it.
  When the custom agent is the pane's own process (it was started as the
  pane's command), every process in the pane runs under it.
- The report is well formed, and the pane has had at most 20 reports in the
  last second.

Panes running an agent wmux already follows (Claude, Codex and the other
built-in agents) do not take reports: those agents report through their hooks
and OSC 7501.

## Refusal reasons

| Reason | What it means | What to do |
| --- | --- | --- |
| `invalid-report` | A field is missing, unknown or out of range. | Fix the flags. |
| `no-session` | The process does not run in a wmux pane. | Run it from inside the pane. |
| `unverified-caller` | wmux could not confirm which process sent the report: the call came through another client, or the process's pid is not the one the host sees (another pid namespace). | Run the command directly, on the host's pid namespace. |
| `not-tracked-yet` | wmux has not found a custom agent in the pane yet. | Retry with backoff, about 1 s apart, for up to 30 s. A report that is refused is never applied later. In a pane with no custom agent this never clears. |
| `registry-agent` | The pane runs a built-in agent. | Use that agent's hooks or OSC 7501. |
| `not-ancestor` | The process is not the custom agent's process and does not run under it. | Report from the agent or a process it started. |
| `ancestry-uncertain` | The process table could not tell (Windows, a parent and child started in the same millisecond). | Retry. |
| `rate-limited` | More than 20 reports this second for the pane. | Report less often. |
| `stale-seq` | A report with a higher `--seq` was already applied. Exit code 0. | Nothing; the newer report stands. |
| `daemon-too-old` | The background service predates agent report. Exit code 3. | Restart wmux after updating. |

## Ordering

Reports from separate processes can arrive out of order. `--seq` keeps only
the newest one. The pane has one last value, shared by every process that
reports for it, so processes that send `--seq` in one pane use one sequence:

- Send a number that goes up with every report, including across restarts:
  for example epoch milliseconds, plus 1 when two reports would get the same
  value. Two reports with the same value are not both applied.
- After the first report with a `--seq`, a report is applied only when its
  `--seq` is higher than the last one applied. A lower or equal one is
  `stale-seq`.
- A report without `--seq` is applied in arrival order and does not change the
  last value.
- The last value is forgotten after 30 s with no applied report that has a
  `--seq`, or after 5 `stale-seq` refusals in a row. The next report then
  starts over. It is also forgotten when the custom agent exits or is replaced,
  when the pane's shell returns to its prompt, and when the pane's terminal is
  reset.

`--seq` only orders reports. It does not decide which processes may report.

## Keeping `working` current

A pane shown as `working` with no output and no report for 5 minutes goes
back to the status wmux reads on its own. A reporter that works longer without
output repeats `--state working` within 5 minutes.

When the custom agent's process exits, the status it reported ends with it.

## Waiting on you

`--state blocked` shows the pane as waiting on you. A later report from
`wmux agent report` (for example `--state working` or `--state idle`) ends
only a wait that `wmux agent report` itself started. It never ends one that
wmux read from the screen or that came through OSC 7501.

On Windows, where the reporting process's pid is used as sent, a report ends
no wait, its own included. A wait started there ends when the custom agent
exits.

## Not supported

These are refused:

- A process in another Linux pid namespace, such as a container or
  `unshare`, whose pid does not match the host's: `unverified-caller`.
- As `not-ancestor`: a process that was moved out from under the agent: reparented to init or a
  subreaper, or detached (`setsid` with a double fork).
- As `not-ancestor`: an agent on another machine reached over ssh.

## See also

- [How to add a custom agent](custom-agents.md)
- [API inventory](../api/inventory.md#agent-self-report-experimental)
