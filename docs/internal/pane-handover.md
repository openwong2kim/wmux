# Panes that outlive the daemon

Status: design, being built in the small steps listed at the end.

## Problem

The daemon opens every pane's PTY, so the panes end with it. That costs users
in two cases:

- **An update.** The new daemon can only start once the old one has gone. The
  first stage keeps the old daemon running while panes are live, so an update
  closes nothing, but the daemon's own fixes then wait until the user restarts it.
- **A crash.** One fault in the daemon ends every pane, not only the one it was in.

## Approach

Move the panes to the new daemon instead of putting a second process between
the daemon and every pane.

A proxy process that owns the PTYs and relays their bytes would also work, but
each byte would cross one more pipe, both ways, and the proxy would need its own
flow control and its own versioned protocol. A PTY is only a set of kernel
handles, and handles can be copied between processes. So the daemon keeps
reading and writing panes directly, as now, and another process matters only
between two daemons.

### Windows

What a running pane needs is six handles: the pseudoconsole's control pipe and
host process (OpenConsole), the two ends of its text, the shell and the pane's
job. The bundled `conpty.dll` rebuilds a pseudoconsole from copies of the first
two (`ConptyPackPseudoConsole`). The in-box ConPTY has no such call, so a pane
that fell back to it is not moved.

The **holder** is the process that already watches over panes when a daemon
crashes: `wmux-native pane-reaper` (#3776). It runs outside the daemon's jobs
and already holds each pane's job and shell.

1. The old daemon stops reading, waits for what it read to reach the ring, and
   gives the holder the rest of each pane's handles. It writes a handover file:
   the holder's pid and creation time, and per pane the session id, incarnation
   id and handle values.
2. The old daemon exits. Shells keep running. Their output waits in the pipe,
   and a program that fills it waits in its write, so nothing is lost.
3. The new daemon reads the file, checks that the pid still is that holder,
   copies the handles out of it and sets the event that tells the holder its
   work is done. The file is deleted first, so it is used once: a new daemon that
   dies while it takes the panes over must not have the one after it try the
   same again. The holder then stops them, and they are restored.
4. If no daemon comes within the grace period, the holder stops the panes as
   it does after a crash today.

Copying handles out of a process needs `PROCESS_DUP_HANDLE`, which the same user
already has over it. The file holds numbers that mean nothing in another
process, and sits with the daemon's other state files.

### macOS and Linux

A shell is a child of the daemon there, and only its parent can read its exit
code, so handing the PTY to an unrelated process would lose that. The daemon
instead becomes the new one in place: it writes the same handover file, lets the
PTY file descriptors survive, and calls `execve` on the new daemon. The process
id, the children and launchd's view of the job all stay as they were.

The caller describes the next daemon (program, arguments, the variables a start
sets) in the request, since only it knows the new build. The old daemon writes
the lock, pid file and boot marker again before `execve`, so nobody takes the
short silence for a dead daemon and starts a second one. If `execve` fails, the
process ends and the panes are recovered as after a restart.

A paused pane stays paused. Its record in `paused-trees.json` then names the
process that left it, and only a daemon in that same process goes on with the
pause. Any other ends what is still stopped, as after a crash.

That covers an update. A crash on macOS and Linux still ends the panes.

### What moves with a pane

The new daemon adopts a pane inside the recovery it already runs: the session
record, the ring dump and the resume binding are the ones a restart uses. The
difference is that the shell is not started again. So the record says the agent
in the pane is still running, no resume offer is shown, and no command is typed.

The screen is rebuilt from the ring. Bytes still in the pipe follow it in order,
so an update leaves no gap. After a crash, output since the last 30 s dump is
gone from the scrollback; the resize that follows an attach makes a full-screen
program draw itself again.

What a pane nobody has opened since the last start printed is held beside the
ring; a daemon that leaves its panes puts it into the ring first.

Some things about a program that runs on are not in that text, so the session
record carries them (`runsOn`): the terminal modes it set before the ring begins,
such as the alternate screen, its usage-limit hold with the choice to go on once
the limit resets, and whether the shell is in the middle of a command. They are
read only for a pane that is adopted. So is the record's word on whether the pane
has a sign-in of its own (`signInEnv`): the credentials are not in the record.

An agent that ran before the new daemon gives it no launch to see, and one that
waits sends no hook. So the daemon looks for the agent in every adopted pane, and
again while a hold waits for it. A WSL agent cannot be found from Windows; the
record names its process.

### When panes are not moved

The old daemon says no when any of these is live. On Windows it then keeps
running, as in the first stage. On macOS and Linux it has no runtime of its own
to keep, so it is replaced as before this change: the panes close and come back.

- a chat agent (its pipes and its turn belong to the daemon process),
- an automation or another run without a pane of its own,
- a pane whose Codex runs through the daemon's relay,
- a pane on the in-box ConPTY,
- input a program has not read yet after a short wait.

The list is read again once the panes have stopped being read: a chat may have
begun a turn meanwhile. A second request while one is under way gets its answer.

Some of it is over a moment later: input that is read, a pane that opened or
closed just then, a pane slow to stop. The answer says so (`again`), and where a
no would end the panes the app asks a few times more before it replaces.

No answer is not a no: the app waits longer than the old daemon may take
(`HANDOVER_BUDGET_MS`), and then still sends no shutdown, which would end the
panes together with the daemon.

A step that fails before the old daemon exits leaves it running as it was: it
resumes reading. A pane whose reader cannot start again tries for 30 s, then
ends. The exit of a shell that ended while its pane was left is told only after
that, behind the output it printed last. Until then the liveness sweep tells no
death of such a pane either (`ProcessMonitor.holdBack`). A pane the new daemon
cannot adopt is recovered as after a restart, with its old shell stopped first.

### When the app quits meanwhile

Panes that were left wait a minute for a daemon, so a quit does not stop the
move. The app waits longer for the old daemon's answer than that daemon needs,
and takes one that went without an answer as one that left its panes. It starts
the next daemon, up to three times, and then quits. "Shut down completely" does
the same and then ends that daemon, which ends the panes: the holder has no
request for it.

Whoever removes `pane-handover.json` has the panes. A daemon that cannot remove
it takes nothing and restores the sessions. At the end of the minute the holder
removes it and stops the panes; when it is gone by then, a daemon is taking them,
and the holder waits once more as long.

## Crash

Windows only: elsewhere a pane is its daemon's child.

Nobody is there to hand the panes over, so the daemon does it ahead of time. Once
it has recovered its sessions it tells the holder to stand by, and from then on
gives it all six handles of each pane when the pane opens. The daemon's own job
ends OpenConsole together with a crashed daemon, so the holder gets a copy of
that job as well, and the job no longer closes by itself.

When the daemon goes without a word, the holder writes the handover file, ends
the members of that job that are not a pane's console (git helpers, chat agents),
and waits for the next daemon for the same grace period. It knows no session ids,
so it names each pane by its shell's pid. The app starts the next daemon, so with
wmux closed the period runs out and the panes end.

Windows gives a pid out again, so several saved sessions can carry the same one.
The next daemon gives each pane to one session: the one whose recorded shell
creation time matches the shell that runs now, and a running session before a
suspended one where no time can be compared.

What depended on the dead daemon is not adopted but recovered as after a restart:
panes that ran Codex through the daemon's relay, and automation runs. So is a
pane whose shell Windows did not let out of the daemon's job, because a job above
refuses it: it ends with that job, so the holder is never given it.

A pane whose output crashes the daemon would crash the next one too. So a daemon
that took panes from a crash stands by only after it ran for a minute. A second
crash within that minute ends the panes, as a crash did before.

The app sometimes ends a daemon itself. A hung one is replaced, and its panes
move as after a crash. "Quit and stop sessions" means the panes too, so it leaves
`pane-handover.json.end`, and the holder then stops them at once, also when it
was waiting already.

## Steps

Each is one pull request.

1. Core, Windows: copy a pane's handles out and go on with it from another
   process. This document.
2. Core: stop a transport without stopping its pane, and start one on an
   adopted pane.
3. The holder keeps full panes for a grace period.
4. Daemon, Windows: the handover file, the handover request, adoption in recovery.
5. App: an update moves the panes; the "restart the kept daemon" button does too.
6. Daemon, macOS and Linux: `execve` in place.
7. Windows: the crash case.
