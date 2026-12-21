# How to install wmux-server on a Linux host by hand

> **Goal:** put the headless wmux runtime (daemon, CLI and `wmux web`) on a
> Linux machine yourself, for a host the desktop app cannot download to (no
> outbound internet, a proxy it does not know about) or when you want to see
> every step.

"Add PC over SSH" in the desktop app does all of this for you. The manual
install produces the same layout, so the app picks it up afterwards.

## Prerequisites

- **Linux on x64 or arm64 with glibc.** The artifact's minimum glibc is listed
  as `glibcMin` in the release's `server-manifest.json` (2.28 at the time of
  writing: Ubuntu 20.04, Debian 11, RHEL 8 or newer). musl distributions such
  as Alpine are not supported.
- **The wmux desktop app is not installed on that host.** The runtime and the
  desktop app share `~/.wmux` and would replace each other's daemon. On a
  machine that already runs the desktop app, use `wmux web` from that app
  instead.
- No root needed and no system Node: the artifact carries its own.

## Steps

1. **Pick the release and your architecture.** Always use a versioned tag,
   never `latest`. Replace `4.3.1` and `x64` (`arm64` on ARM) below.

   ```bash
   VER=4.3.1
   ARCH=x64
   NAME=wmux-server-$VER-linux-$ARCH.tar.gz
   BASE=https://github.com/openwong2kim/wmux/releases/download/v$VER
   ```

2. **Download and verify.** The `.sha256` file is published next to the
   tarball; the desktop app checks the same hash from the manifest it ships
   with.

   ```bash
   cd "$(mktemp -d)"
   curl -fLO "$BASE/$NAME" -O "$BASE/$NAME.sha256"
   sha256sum -c "$NAME.sha256"
   ```

   Copy both files over first if the host has no internet access.

3. **Install under `~/.wmux/runtime`.** The tarball holds one directory named
   after the version. Extract it next to its final place, then rename it in
   one step so a half-written install is never mistaken for a good one. If
   `~/.wmux/runtime/$VER` already exists, that version is installed: skip to
   step 4.

   ```bash
   RT=~/.wmux/runtime
   rm -rf "$RT/$VER.partial"
   mkdir -p "$RT/$VER.partial"
   tar -xzf "$NAME" -C "$RT/$VER.partial" --strip-components=1
   mv "$RT/$VER.partial" "$RT/$VER"
   ln -sfn "$VER" "$RT/current"
   ```

4. **Start the daemon and the web server.** Call the CLI by absolute path:
   non-interactive SSH sessions do not read your shell profile, so `PATH`
   cannot be relied on.

   ```bash
   W="$HOME/.wmux/runtime/current"
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon start
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" web --allow-input
   ```

   `wmux web` listens on loopback only; the desktop app reaches it through an
   SSH tunnel. `--allow-input` lets paired devices type into the host's
   terminals, which means running arbitrary commands as your user there.
   Leave it off for a watch-only host.

5. **Check it.**

   ```bash
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon status
   ```

   `spawnedByVersion` must show the version you installed.

Then add the PC from the desktop app. It finds the running server and keeps
its port and flags.

## Install the agent hooks on the host

Run `setup-hooks` with the same CLI to connect the coding agents on the host
to the daemon:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" setup-hooks
```

The artifact carries the `wmux-native` helper, so the Claude Code entries run a
copy of it under `~/.wmux/hooks` and need no Node on the host's `PATH`. An
artifact without the helper wrote `node <script>` entries; run `setup-hooks`
again after an upgrade to move them. The copy does not live in
`~/.wmux/runtime`, so going back to an older version leaves the entries
working. The entries of some other agents still use the host's own `node`.

To turn the hooks off, run `setup-hooks --remove`. The `native-disabled` file
hands each run over to the host's `node`, so it has no effect on a host
without one.

## Pair the host with a desktop for agent-to-agent work

The host can join a desktop's pairing invite from the command line, with no
desktop app on the host. The host only connects out to the desktop; nothing
on it starts listening.

1. On the desktop, open Settings → LAN and make an invite. Copy the
   `wmux-a2a://…` line.
2. On the host, join it. With `-` the invite is read from stdin, so it stays
   out of your shell history:

   ```bash
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote join -
   ```

   Paste the invite, then press Ctrl-D. The command prints the desktop's host
   id and certificate fingerprint.
3. List what the host is paired with, or end a pairing:

   ```bash
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote peers
   "$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote unpair <host-id>
   ```

All three talk to the daemon, so it must be running (step 4). They exit with
code 1 on any failure, and `--json` prints the raw result. If `join` reports
no answer in time, run `remote peers` before trying again: the pairing may
have completed anyway.

## Let a desktop start agents on the host

Once paired, the desktop can ask the host to start an agent in a folder. The
host decides what it accepts. Without a desktop app on the host, write that
policy from its command line:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote allow \
  --from <host-id> --root /home/worker/src/project --agent claude
```

- `--from` is the desktop's host id, as `remote peers` prints it. A name is
  accepted only when exactly one paired PC has it, and the command then
  prints that PC's host id and certificate fingerprint for you to check.
- `--root` must be the top level of a git repository. Each agent works in a
  fresh worktree of it.
- `--sub <path>` grants one folder below the root. A rule covers exactly the
  folder it names, not the folders below it.
- `--agent` is one of the agents wmux can start unattended (`claude`,
  `codex`, `grok`, …). The command warns when it cannot find it on the PATH.

Before it saves, the command states what the rule grants and asks you to
type `yes`. It needs a terminal, and it refuses to run from inside an agent
session or a wmux pane: a person runs it. What the rule grants:

- That PC can start the agent in that folder, with prompts it writes,
  without an approval on the host for each request.
- The agent runs as the account the wmux daemon runs as, with that
  account's access to the machine. Use a dedicated user account for a
  worker box, with access only to the repositories it should work on.
- Saving a rule turns remote spawn on and sets approval to the allow list.
  Both are policy-wide: rules saved earlier for other PCs take effect as
  well, and the command names them.

Follow-ups and the permission mode the agent runs in are policy-wide too, so
they apply to every allowed PC. The command changes them only when asked:
`--follow-ups ask|direct`, `--permission-mode <mode>`. Running with
`bypassPermissions` also needs `--bypass-permissions`.

To see or remove what is allowed:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote allowed
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote revoke --from <host-id> --root /home/worker/src/project
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" remote revoke --from <host-id>
```

`revoke` with `--root` removes that PC's rules for the folder (add `--sub`
for one sub-folder); with `--from` alone, that PC may no longer ask the host
to start agents. `unpair` removes a PC's rules as well.

## Let the daemon start the agents itself (headless mode)

On a desktop, the desktop app starts an agent a paired PC asked for. A host
that runs only the daemon has no app to do it, so a request there waits. To
have the daemon start agents itself, turn on headless mode:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless on
```

The command states what it turns on and asks you to type `yes`. Like
`remote allow`, it needs a terminal and refuses to run from inside an agent
session or a wmux pane. It is refused on an install where the desktop app has
been used: there the app starts the agents.

With headless mode on:

- The daemon keeps running while it waits for requests. Without headless
  mode it exits about six minutes after its last client and terminal are
  gone. It is not started again by itself after a reboot or a crash: on Linux,
  `daemon install-service` installs a systemd user unit that starts it at boot
  (it runs `daemon run`, the foreground entry, for the manager to watch);
  otherwise start it with `daemon start` as above. `headless on` and
  `headless status` say this too.
- While the daemon is down, a PC that asks for an agent here sees its request
  as sent and waiting. It is started once the daemon is back, unless the
  request expired first.
- A request an allow rule matches is started at once: the daemon makes a
  fresh worktree of the folder (branch `wmux/remote/sp-…`, named after the
  asking PC and its spawn id), starts the
  agent in it with the permission mode set by `remote allow`, and tells the
  asking PC which session it runs in.
- The asking PC's prompt is typed into the agent as soon as it is ready, and
  when the agent's turn ends, its last answer goes back to the asking PC as
  the reply (the task then waits for more input there). The answer is read
  from the agent's own conversation file, so no hooks are installed on the
  host. The task fails, with the reason shown on the asking PC, when the
  agent is given other input on the host during its turn, when its turn is
  interrupted or ends on an error, or when the agent ends before answering
  (its session ends, its link ends, headless mode is turned off, or the
  daemon stops or restarts; a daemon that is stopped tells the asking PC
  before it closes its links). A usage limit is handled as below. An answer larger
  than 32 KiB is cut: its start goes back, ending with a line that says how
  many bytes were left out.
- Work the agent leaves running in the background (a command it ran in the
  background, an agent it started without waiting, a Monitor) is waited for.
  A turn that ends while such work runs sends its text as a reply, and the
  task keeps `working`; the answer is the first turn end after the agent
  heard the work ended. If the work still runs 30 minutes after the turn
  that left it running, the answer goes at the agent's next pause, saying
  the work still runs on the host.
  Afterwards, what the agent says in a turn nobody on the host started (that
  work ending, a wake-up it set itself) is sent as a further reply on the
  same task, until the asking PC sends something, someone types into the
  agent on the host, or the task ends. A task gets at most 5 such replies
  (progress included).
- An agent that stops at its usage limit: the asking PC is told, with the
  time the limit resets. If Claude Code goes on by itself and hits the limit
  again, the latest reset is the one waited for, and the asking PC is told
  again only when the reset moved 15 minutes or more (a 5-hour limit rolling
  into the weekly one, say). If 5 resumes in a row hit the limit again before
  the agent wrote anything, the task fails with that reason and the agent is
  left running. Claude Code usually goes on by itself shortly
  after the reset ("continuing automatically"); while that wait shows,
  nothing is pressed or typed. From 3 minutes after the reset the daemon
  presses Escape on Claude Code's limit menu (only that menu, matched
  exactly; nothing else on screen is ever pressed), and once the prompt is
  back and the agent has not gone on by itself, it types one "continue"
  message. If the agent has
  not gone on 15 minutes after the reset (6 hours after the first stop when
  the reset time is not known, however often it hits the limit again), the
  task fails with that reason and the agent is left as it is.
- A task the asking PC cancels while its agent is still at work frees the
  agent for the next task at once; an agent at its usage limit, once the
  limit menu is gone after the reset (no "continue" is typed for a canceled
  task).
- What the asking PC sends to the same agent afterwards (follow-ups: a new
  task, or a reply on a task that waits for more) depends on `--follow-ups`.
  With `direct`, each is typed in once the agent finished the one before, in
  the order it reached this host, and answered the same way; a reply on a
  task becomes that task's next turn. With `ask`, a new task is refused at
  once and the asking PC is told why, since nobody here can approve it; a
  reply on a task ends that task with the same reason.
- The asking PC sees what the agent is doing on its task (working, waiting
  for more, on a question, at its usage limit, gone) as `remoteStatus` in
  `a2a_task_query`, when its build knows it. For the agent's own question
  menu the choices are sent along, but only once the agent's transcript
  holds the menu. In auto permission mode, which headless sessions use,
  Claude Code writes the menu to the transcript only when it closes
  (observed with the real service on macOS); for as long as it is not
  there, an open menu shows as `question` with `dialog` and no choices. To keep them on this host and send only
  how many there are, run `wmux remote status-labels keep` (`send` turns
  it back; with no argument it prints the setting). The setting has its own
  file, `a2a-remote-status.json`, next to the other remote settings; if that
  file is there but cannot be read, the choices are kept. It is a setting for
  this host's owner, not a limit on the host's own agents, which can change it
  like the other remote settings.
- One kind of question can be answered from the asking PC: the agent's own
  question menu (AskUserQuestion) when it holds a single single-choice
  question. Its status then carries `pickerId` and `optionCount`, read off
  this host's screen (no screen text is sent). The agent that sent the task
  answers with the MCP tool `remote_answer`, or runs `wmux remote answer
  <task-id> <option> --picker <picker-id>` from its own pane; this host types that choice's number only while the same menu
  is still on screen and nobody has touched it, and says how it went in the
  next status (`detail.answers`: `answered`, or `not-answered` with a reason
  in plain words). Answers are on where follow-ups reach the agent directly
  (`--follow-ups direct`) and off where they wait for approval here;
  `wmux remote answers on|off|default` changes that (with no argument it
  prints the setting). The setting has its own file,
  `a2a-remote-answers.json`; if that file is there but cannot be read,
  answers are off and the asking PC is told why.
- Any other question (a permission prompt, a menu of several questions or
  several choices, the folder-trust prompt) cannot be answered here. After
  about a minute the asking PC is told so, once. If
  the question is still there after 10 minutes, the task ends with that
  reason: canceled if it was never typed in, failed if the agent was working
  on it. A task waiting behind the same question ends at once. The agent
  itself is left running. A usage-limit menu is not such a question (see
  above). Use a permission mode that lets the agent work on its own,
  such as `auto`.
- Images sent with a task are not passed to the agent.
- A request no rule matches is refused at once; nothing waits for an
  approval. The asking PC sees `not-allowed` when it may not ask this host,
  `agent-not-allowed` when it may but not for that agent, and
  `folder-not-allowed` when the folder is outside what it may use. A policy with the
  `manual` permission mode is refused too: nobody is at the host to answer
  the agent's questions.
- Only Claude Code is started this way. Its launcher (`claude`) must be on
  the login PATH of the account the daemon runs as, or in `~/.local/bin`,
  where its installer puts it. The agent must be signed in on that account.
- An agent ends when its link ends (the asking PC closes it, or `unpair`),
  and the link breaks when the agent's session ends. Restarting the daemon
  ends every agent it started: they do not come back. The restarted daemon
  ends them within moments of starting; `daemon headless status` then lists
  the worktrees they left, and the daemon log has one line per agent ended.
- When an agent ends, its worktree and branch are kept, with whatever the
  agent wrote there. `daemon headless prune` (below) removes the ones whose
  work is safe elsewhere; remove any other yourself with `git worktree remove`
  and `git branch -D` once you no longer need it. A worktree the agent left
  unchanged (no commit, nothing modified or added) is removed with its
  branch.
- If the folder's `wmux.json` declares `fanout.portRange`, each agent gets one
  free port from it as `WMUX_TASK_PORT`, as a desktop fan-out task does. The
  range is read from the new worktree, and no two agents running on this host
  get the same port (see [Fan-out task environment](fan-out-task-environment.md)).

See whether headless mode is in effect, which agents run (each with its spawn
id, the asking PC, since when and its worktree), and which worktrees ended
agents left, in all and per asking PC. A start whose agent left processes that
did not exit is listed apart, with its spawn id and their pids: its worktree
stays until they are gone, and the daemon checks again every minute. If the
daemon ever found its record of starts unreadable, it set that file aside and
started over: `status` then says so and lists the `remote-sp-*` worktrees no
record names, which you check and remove yourself. With the daemon running,
`status` asks it; otherwise it reads the daemon's data folder:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless status
```

If such a start stays listed after you checked those processes are gone (or
stopped them yourself), drop its hold. Like `on`, this asks for a typed `yes`
and refuses to run from inside an agent session or a wmux pane:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless release <spawn id>
```

Remove the kept worktrees of ended agents whose work is safe elsewhere. A
worktree goes only when `git status` shows nothing modified or untracked, and
its HEAD and branch tip are both on a remote-tracking ref of the clone
(pushed; nothing is fetched to check) or inside the commit the asking PC last
brought back. It is removed with `git worktree remove`, never forced, and its
branch with it; files git ignores (a `node_modules`, a build) go with it. Every
other worktree is kept and listed with the reason. `--dry-run` only lists.
Like `release`, it refuses to run from inside an agent session or a wmux pane;
removing needs a terminal, while `--dry-run` also runs from a script. With the daemon running, it drops the removed starts'
records within a minute; otherwise `prune` drops them itself:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless prune --dry-run
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless prune
```

Turn it off (no question asked). No new agent is started, and the ones
running end within a minute; their worktrees are kept:

```bash
"$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon headless off
```

If the desktop app is ever used on this install, headless mode turns off for
good, and the agents the daemon started end.

## Things to know

- **Do not restart `wmux web` with different flags** once devices are paired:
  changing how it is served revokes every paired device on the host.
- **Upgrading.** Install the new version the same way and repoint `current`.
  The running daemon keeps the old version until it restarts, and `daemon
  start` reuses a daemon that is already running. Restarting ends every
  process running in its terminals, so do it only when nothing you need is
  still running there:

  ```bash
  "$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon stop
  "$W/node/bin/node" "$W/resources/cli-bundle/index.js" daemon start
  "$W/node/bin/node" "$W/resources/cli-bundle/index.js" web --allow-input
  ```

  Start `wmux web` with the same flags it had before.
- **Terminal engine.** Terminals run on the Rust engine the server ships. It
  is the only engine: a `~/.wmux/terminal-core.json` or a
  `WMUX_TERMINAL_CORE` setting from an older install is ignored (and left in
  place). If the engine cannot load, terminals show an error instead of a
  shell. To replace a damaged version, stop the daemon (this ends the
  processes in its terminals), remove `~/.wmux/runtime/<version>`, then
  repeat steps 2 to 4 for that version.
- **Logging out may stop the daemon.** On systemd hosts with
  `KillUserProcesses=yes` in `logind.conf`, the daemon dies when your last SSH
  session ends, taking its terminals with it. Check with
  `busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses`
  (`b true` means it applies). Until wmux can run as a
  user service, keep one SSH session open on such hosts or ask the
  administrator to exempt your user (`KillExcludeUsers=`).
- **Multi-user hosts.** The server assumes no untrusted users share the host.
- A leftover `<version>.partial` directory is from an interrupted install;
  step 3 deletes it before installing again.
