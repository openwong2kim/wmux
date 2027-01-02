# The contract a wmux phone client implements

Everything a native client needs from the daemon, extracted from the code that
serves it rather than written alongside it. The browser page in
`src/daemon/web/frontend/` is a working reference implementation of all of it.

Server: `src/daemon/web/WebTerminalServer.ts`. Push envelope:
`src/shared/push/pushEnvelope.ts`. Relay: `relay/`.

---

## 1. Transport, and the one rule that shapes everything else

The daemon can speak either HTTP or native HTTPS. The simplest encrypted remote
setup is `wmux web --tailscale`, which binds `127.0.0.1` and lets `tailscale
serve` terminate HTTPS on the tailnet. Operators with their own certificate can
instead use `--tls-cert <fullchain.pem>` and `--tls-key <privkey.pem>`; the
daemon then terminates HTTPS itself. Bare `--expose` remains plaintext HTTP.

**A device credential has no fixed end.** It ends when the owner revokes it, or
by itself after 90 days without use ("Unused devices" under Device management);
one in use lasts without limit. That single fact drives most of the rules
below: the daemon refuses to mint one over a plaintext non-loopback bind, permits
minting on its own HTTPS listener, refuses to accept one from a query string,
and issues short-lived tickets for the one transport that cannot send headers.

Every response carries `X-Frame-Options: DENY`, `X-Content-Type-Options:
nosniff`, `Referrer-Policy: no-referrer`, and a CSP. Only the HTML response
carries the full hash-pinned policy; everything else carries
`frame-ancestors 'none'` alone, so a keystroke does not pay for script hashes it
has no use for.

### Host header

Every request is checked against an allowlist (loopback names, the bind address,
and anything passed to `--allow-host`). A `Host` the daemon does not recognise is
refused before routing — a DNS-rebinding guard. Send the host you dialed.

This is **not** treated as evidence of a secure transport anywhere. It used to
be, for minting; that was removed, because the caller writes the header.

### Protocol version

`GET /api/config` is the first authenticated call a client makes, and it carries
the handshake:

| Field | Meaning |
| --- | --- |
| `protocolVersion` | the phone contract this daemon speaks |
| `minProtocolVersion` | the oldest client contract it still accepts |
| `serverVersion` | the release the daemon was spawned from — display and bug reports only, never compared |

Read it once at connect, before anything else on the screen depends on a route
answering.

- **A missing `protocolVersion` is not an error.** A daemon predating the
  handshake answers the same body with all three keys absent; read that as
  protocol `0` and carry on exactly as before. Nothing that shipped before this
  section changed shape.
- **If your own protocol is below `minProtocolVersion`, stop and say so.** Show
  an explicit "update required" state naming the app, not the daemon — the
  operator's phone is the thing that has to move. Do not retry, do not fall
  back: the server has deleted the shape you speak, so every later call is a
  failure with a worse explanation attached.
- **If `protocolVersion` is above yours, keep going.** The number moves only on
  breaking changes, and the floor is what decides whether you are still served.
  A newer daemon that still accepts you is the normal case, not a warning.
- `serverVersion` is a string and may be the literal `unknown`. It is never a
  compatibility input — the two numbers above are the whole gate.

The version is deliberately not on a route of its own. A separate `/api/version`
would be a second round trip that only pre-handshake daemons could fail, which
is precisely the daemon the handshake exists to recognise.

---

## 2. Pairing

```
operator (desktop)                   phone
─────────────────────                ─────
daemon.web.pairStart {name}
  → {code, expiresAt}
        ── operator shares the 8-char code ───────▶
                                     GET /api/pair?code=ABCD2345
                                       → 200 {deviceId, deviceSecret, token}
```

`GET /api/pair?code=` is the **only** unauthenticated API route.

- Code: 8 characters (40 bits), 10 minutes, single use, 5 attempts. The
  32-character alphabet is `A-Z2-9` minus `0 O 1 I`, so it survives being read
  aloud.
- `Sec-Fetch-Site: cross-site` is refused with `403 {error: 'cross-site request
  refused'}` before the attempt counter is touched — this is the one
  unauthenticated route, so five guesses must not be burnable by an
  `<img src="http://127.0.0.1:7681/api/pair?code=…">` on someone else's page.
- The operator names the device *before* the code exists. A roster of UUIDs
  cannot be operated.
- A burned or expired code is replaced automatically, rate-limited to one
  regeneration per 30 s, so five wrong guesses cost the operator a short wait
  rather than a restart. The new code is read from the desktop.

Responses:

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{deviceId, deviceSecret, token}` | `token` is the composed `deviceId.deviceSecret` — store this one; the split fields are informational |
| 403 | `{error: 'invalid code', attemptsLeft}` | Wrong code |
| 403 | `{error: 'expired'}` | Code expired or burned; a fresh one is minted (rate-limited) for the operator to read |
| 403 | `{error: 'too many attempts'}` | Attempts exhausted |
| 403 | `{error: 'insecure-transport', detail}` | Plaintext non-loopback bind. `detail` is operator-facing prose; show it verbatim |
| 500 | `{error: 'pairing failed'}` | The roster could not be written. The code is **not** burned — the operator can retry |

Store `token` and nothing else. `deviceSecret` is returned exactly once and is
never recoverable; a phone that loses it re-pairs.

---

## 3. Authentication

```
Authorization: Bearer <deviceId>.<deviceSecret>
```

Header only. A device credential presented in a query string authenticates
nothing, on any route.

A 401 carries `{error: 'unauthorized', reason}` where `reason` is:

- `'revoked'` — this device's access was ended. Show that; do not retry. An
  optional `cause: 'unused'` beside it means that nobody removed the device: it
  was not used for 90 days. Without `cause`, the operator removed it. Note
  that this comes from a device-id lookup alone (the server deliberately does
  not verify the secret before answering, so a revoked phone reconnecting in a
  loop cannot force a key derivation per retry). It means "a credential naming
  this device was presented", not "the holder proved they are that device".
  Wording only — never key anything else on it.
- `'unknown'` — no such device, **or** a wrong secret on a known one. The two are
  deliberately indistinguishable.

Re-pair on either.

---

## 4. Streaming, and why tickets exist

`EventSource` cannot set headers. Rather than put a never-expiring credential in
a URL, a device trades it for a ticket:

```
POST /api/stream-ticket        (Authorization header, as always)
  → 200 {ticket, expiresAt}
  → 403 {error: 'tickets-are-for-devices'}   ← the operator token opens streams with ?token= directly
```

- TTL is about two minutes; `expiresAt` is absolute epoch milliseconds.
- **Reusable, not single-use.** `EventSource` retries the same URL on its own, so
  burning it on first use would make every ordinary reconnect a permanent
  failure.
- Bound to the device. Revoking the device drops its outstanding tickets in the
  same step that cuts its streams — a revocation with a two-minute hole in it
  would not be one.
- Renew on 401 from any stream: take a fresh ticket, reopen, resume from your
  cursor.

Both streams send their response headers as soon as they open, so a `200` means
the stream is live even when there is nothing to replay; `/api/events` also
writes a `: open` comment first. A comment `: ping` follows every 25 s. SSE
comments carry no event; ignore them.

### `GET /api/stream?session=<id>&ticket=<t>` — one pane

| Event | Data |
| --- | --- |
| `meta` | `{cols, rows, truncated, omittedBytes, commandRunning?, resumeAgent?}` |
| `snapshot` | base64 of the initial paint |
| `data` | base64 of live PTY bytes |
| `exit` | `1` |
| `agent.liveness` | `{sessionId, state, agent, at}` — what this pane's agent is doing right now |

**Compressed frames (`&z=1`, optional).** A client that can inflate raw deflate
adds `z=1` to the URL. The server then sends `snapshot` and `data` frames of
1 KB or more under two other names, and everything else unchanged:

| Event | Data |
| --- | --- |
| `zsnapshot` | base64 of a raw deflate stream (RFC 1951) of what `snapshot` carries |
| `zdata` | the same for `data` |

- Each frame is a complete deflate stream. Nothing carries over from the frame
  before, so a client needs no state and may inflate frames in parallel, as long
  as it handles them in order: plain and compressed frames mix freely.
- Inflated, one `zdata` is at most 64 KB and one `zsnapshot` at most 2 MB
  (`snapshot` too), usually under 300 KB. A server that predates `z` ignores it
  and sends only the plain events, so handle both. Without `z` nothing changes.
- A frame that does not inflate, or comes to more than that, leaves a hole in
  the screen. Close the stream and open it again: it starts over with `meta` and
  a snapshot. If it happens a second time on the same pane, leave `z` out, even
  when readable frames came in between.
- A character can be split between two frames, as between two `data` frames.
- **Why frames are compressed one at a time, and small ones not at all.** The
  size of compressed text reveals repetition. A pane prints secrets next to text
  other people wrote, and a dictionary shared by the whole stream would let
  someone who sees the encrypted traffic's sizes test guesses against a secret
  printed long before (CRIME, BREACH). A frame here says something only about
  output of the same few milliseconds, and typing and prompts are sent as they
  are. A client that wants no part of the rest leaves `z` out. Do not put gzip
  on `/api/stream` in a proxy.

Live output is **batched** for every client: the first bytes after a quiet
12 ms go out at once, what follows within that time goes out as one frame.
`exit` and a resize `meta` come after the output before them. `agent.liveness`,
`critical` and `notify` are neither batched nor held back, so one of them can
arrive ahead of output the pane printed earlier: do not order them against it.

The first paint is **capped**, and never cut mid-character or mid-escape. When
`truncated` is true, `omittedBytes` says how much history is above — surface it
rather than pretending the buffer starts there.

`commandRunning` (optional, present only when the pane's shell emits OSC 133
prompt markers) is `false` when the shell sits at its prompt. The snapshot
re-arms whatever input modes the pane's output last left on, including mouse
tracking a TUI armed and never disabled; a client that sees `false` should
disarm mouse and focus reporting terminal-side after painting the snapshot
(never bracketed paste — the live shell owns that), or its pointer moves type
mouse reports into the prompt.

`resumeAgent` (optional) is set only for a pane the daemon recovered after its
own restart whose agent has not been re-detected: the process that armed the
modes is known dead, so it is grounds to disarm mouse and focus reporting even
when `commandRunning` is absent (`commandRunning: true` still wins: a fresh
command now owns the modes). It is **not** grounds to clear bracketed paste:
the recovered pane's new shell is alive and owns `?2004`, and `resumeAgent`
persists until the agent is re-detected, so clearing it on every attach breaks
multi-line paste (the first line runs at once). These are the same two inputs
the desktop app gates its own replay reset on.

**`agent.liveness` on this stream is the terminal face's activity header.** Same
event name and same `state` union as the fleet copy in the next section, and the
same live-only rules — no backlog, no replay, no `id:`, so a reconnecting client
shows a neutral header until the next event. Three things are different, and all
three follow from this being a stream you opened for one pane by name:

- **No `/turns` read is needed, and `--allow-transcript` is irrelevant.** The
  fleet copy reaches a device only after it has read that pane's turn view,
  which is itself 403 without that flag. A client that only ever mirrors the
  terminal now gets the header anyway.
- **It is scoped to this pane.** `sessionId` always equals the `session` you
  opened with; it is carried so a client holding several streams can route the
  frame without tracking which reader it came from.
- **There is no `tool` field, ever.** The tool name is text the agent itself
  wrote, and widening the STATE to a pane mirror is the point while widening
  what the pane is typing is not — the same narrowing `/api/sessions` applies to
  its `liveness` field. Read `tool` off `/api/events` or not at all. `state`
  still reaches you as `tool` or `awaiting_permission` — render those as plain
  "working" and "waiting for you" here, never as a header with a hole where a
  tool name was going to go.

Liveness is a state rather than a "something changed" ping, so a duplicate frame
is idempotent: a client showing the same pane in two places can render both
copies and land in the same place. Render an unrecognised `state` as a neutral
"working" — the union is additive. The brain pane and any session the daemon
does not have are refused here, so a frame you receive always names your pane.

### `GET /api/events?ticket=<t>` — fleet-wide attention

Send `Accept: text/event-stream`. The same path without that header is a plain
JSON backlog fetch (Bearer only).

| Event | Data |
| --- | --- |
| `reset` | `{epoch, headId}` — **resync now**, discard your cursor |
| `critical` | `{...payload, tier, id, epoch}` |
| `notify` | `{...payload, tier, id, epoch}` |
| `approval` | `{sessionId, approvalId, phase, state, agent, createdAt, tier, risk?, ...}` |
| `transcript.nudge` | `{sessionId}` — the turn view for that pane has new content; re-fetch |
| `agent.liveness` | `{sessionId, state, tool?, agent, at, failure?}` — what the pane is doing right now; `failure` only on the `idle` frame that ends a failed turn (contract v-next item 1) |
| `gate.state` | `{gateEnabled}` — the permission gate was armed or disarmed |
| `channel.mention` | `{channelId, seq, fromMemberName, text, postedAt, tier}` — a channel message mentioned the operator row; re-fetch `/api/channels` (§9). Recorded, not live-only |
| `moa` | `{moaSessionId}` — the Moa pane appeared (an id) or went away (`null`); see *Waking Moa from the phone*. Live only |
| `browser.help` | `{phase, requestId, workspaceId, surfaceId?, deadlineAt, state?}` — a browser help request opened or closed; re-fetch `/api/browser-help`. No prompt. Live only; see *Browser help requests* |

`phase` is `create` / `resolve` / `expire` / `supersede`.

`state` is `busy` / `tool` / `awaiting_permission` / `awaiting_input` / `idle`,
and the union is **additive** — render an unknown state as a neutral "working"
rather than dropping the event, the same rule `TurnEventKind` follows. `tool`
carries the tool name when the daemon knows it, and only for the two tool
states. `at` is the ms epoch the state was entered: render elapsed time from it
rather than from when the event arrived, because the event may have waited out a
coalescing window. A turn that ended on a failure (a Claude `StopFailure`, e.g.
a usage limit) reads `idle`, like any finished turn; the same holds for the
`liveness` on `/api/sessions` rows.

Use this for a persistent activity header, and **do not derive that header from
the turn snapshot instead**. An agent that stalls mid-turn writes nothing, so a
snapshot-derived header cannot tell a stalled pane from a thinking one; this
channel can, because it is fed by the agent's own hooks.

`gate.state` fires when any device (or the operator) flips the permission gate,
which is daemon-wide state: without it, the other phones' toggles keep showing
what was true before. It is live-only like the two above — `GET /api/config`
holds the authoritative value, so read that on reconnect rather than trying to
replay transitions.

**These events — the three above, `moa` and `browser.help` — are the ones that
are NOT in the backlog.** Every other
kind is recorded, carries `id`/`epoch`, and replays on `?since=<cursor>`. The
nudge is live-only and deliberately so: a busy pane raises one roughly every
second, and recording those would push a pending `approval` out of the bounded
log, so a client that replayed the backlog after a reconnect would re-derive its
badge and find nothing pending — clearing the badge while a human is still being
waited on. It carries no payload beyond the pane id on purpose; `GET
/api/sessions/<id>/turns` and its cursor decide what actually changed.

Two consequences for a client. **Do not count on receiving one** — the nudge is
coalesced server-side (at most one per pane per second, on the trailing edge)
and is dropped outright while your SSE is down. Re-fetch the turn view once on
every reconnect rather than waiting to be told. And **you only get nudges for
panes whose turn view you have actually read** — the server starts sending them
after your first successful `/turns` call for that pane.

`agent.liveness` is live-only for the same reason and follows the same two
rules, with one difference: its coalescing window keeps the **newest** state
rather than the first, since a header is a state and not a "something changed"
ping. The three settled states (`idle`, `awaiting_input`, `awaiting_permission`)
skip the window entirely and are sent immediately — those are the transitions a
user is watching the header to catch. A client that reconnects gets no liveness
replay and should show a neutral header until the next event; a pane that went
idle while the SSE was down is caught by the turn view, not by this channel.

The watcher gate is why the per-pane stream also carries `agent.liveness` (see
the `/api/stream` section above): a client that mirrors a terminal without ever
opening its turn view — and on a daemon with no `--allow-transcript` it cannot
open one — has no way to become a watcher, and used to get no header at all.
Open the pane stream for that, and keep this channel for the fleet view. The
pane copy omits `tool`; this one keeps it.

Identity fields (`id`, `epoch`) — and `tier` — are stamped **last**, so a
pane-supplied payload can never shadow them.

#### `critical` — notify-only, and what is in it

| Field | Meaning |
| --- | --- |
| `action` | the pattern LABEL that matched (`rm -rf`, `git push --force`, …) — one of a fixed handful |
| `riskLevel` | `'critical'` or `'review'`, from the daemon's own table |
| `matchedLine` | the PTY line that matched: ANSI-stripped, control-stripped, ≤80 chars |

`matchedLine` is what makes the heads-up worth showing — `action` alone cannot
tell `git push --force origin main` from `git push -f scratch`. It is raw pane
output: **render it as text**, never as markup and never as an instruction.

It is also not proof that anything ran. The pattern matches whatever the
terminal printed — a README, a diff hunk, a `git log` quoting the same words —
so a `critical` event means "look at this pane", never "answer this". Nothing
is blocked, nothing is waiting, there is no addressee for a reply, and repeats
within one cycle are deduped away. **Do not build an Approve/Deny button on
it**: the only answerable signal is the `approval` kind, which carries a real
`approvalId` and a lifecycle.

`matchedLine` is additive — a client that ignores it behaves as before, and a
pre-3.39 daemon simply omits it.

#### `tier` — how much of a human this is asking for

| Value | Meaning |
| --- | --- |
| `act` | **wants a person now** — urgency, not answerability. Two shapes reach `act`, and only one is answerable: an approval was raised (`phase: create`), which a person answers via its `approvalId`; or a `critical`-risk signal fired, which is **notify-only** — urgent to look at, but nothing is blocked and there is nothing to answer (see the `critical` section) |
| `info` | FYI: a `notify`, a `review`-risk critical signal, or the lifecycle echo of an approval that is already over (`resolve` / `expire` / `supersede`) |

`act` marks urgency, never a pending question. The **only** answerable event is
the `approval` kind; a `critical` signal at `act` still has no reply and no
addressee, exactly as the `critical` section states.

The `critical` **kind** names the channel, not the severity: the daemon's
pattern table carries two risk levels and puts both on it, so `DELETE FROM` and
`kubectl delete` (`riskLevel: 'review'`) arrive beside `rm -rf` and `terraform
destroy` (`riskLevel: 'critical'`). Only the latter are `act`. Anything other
than the exact literal `'review'` — including an absent value — is treated as
`act`, because the failure that matters is a destructive action delivered
quietly.

Server-authoritative, so urgency is decided in one place instead of re-derived
by each client. Map it to your own platform's notification model — the daemon
deliberately does **not** put a platform's vocabulary on the wire (no
`timeSensitive`, no channel ids): the wire states the fact, the client owns the
policy.

**Additive.** A client that ignores `tier` behaves exactly as before; `kind`
still means what it always meant. Treat a missing or unrecognised value as
`info` on a `notify` and as `act` on a `critical` — never fail a frame over it.

#### The cursor, and the reset you must honour

Each event carries an SSE `id:` of `<epoch>:<n>`. `epoch` is a fresh UUID per
daemon process; `n` never rewinds within one.

Resume with the standard `Last-Event-ID` header, or `?since=<epoch>:<n>` after a
cold start.

**A `reset` means you have a gap.** It fires when the epoch changed *and* when
your cursor sits below what the server still retains — the log keeps 100 entries
for 30 minutes, so a phone that slept through a busy stretch gets one. On
`reset`, drop local state and re-fetch; do not treat the events that follow as
contiguous with what you last saw.

The JSON shape of the same window:

```
GET /api/events?since=<cursor>     (Bearer)
  → 200 {epoch, headId, reset, events: [{...payload, tier, id, kind, at}]}
```

---

## 5. Panes

```
GET /api/config    → {allowInput, allowUpload, allowTranscript, inlineImages?, liveActivityPush?,
                      gatedTools, gateEnabled?, fleetSidebar?, moaDelegations?, fleetTickets?, moa?, moaSessionId?, moaWake?,
                      moaWakeBlocked?, factory?, rooms?, channels?, terminalPromptDetail?,
                      terminalPromptDecline?, keepAwake?, handTakeBack?, protocolVersion, minProtocolVersion,
                      serverVersion, hostPlatform}
GET /api/sessions  → {sessions: [{id, cwd, spawnCwd?, cols, rows, state, agent, lastActivity,
                      workspace?, workspaceId?, shell?, lastDetectedAgent?, agentAlive?, cwdLeaf?,
                      liveness?, lastFailure?, lastAssistantText?, surfaceTitle?, paneName?, role?, deferred?,
                      hand?}]}
POST /api/input?session=<id>   body: raw bytes
```

`agent` is null when the pane is not running one; `shell` then says what to call
it.

Every `?` field above is **additive and optional**, and absent always means "not
known" rather than a value. Naming a pane is a fallback chain — `agent`, then
`shell`, then `cwdLeaf` — and a client that ignores all of them behaves exactly
as it did before they existed.

`lastDetectedAgent` is the canonical slug of the agent the daemon last detected
in the pane (`claude`, `codex`, …). It exists because `agent` is a mixed
vocabulary — creation-time role metadata for some panes, this same slug for
others — so a client holding only `agent` cannot tell an unlabelled agent pane
from a plain shell, which is how every shell pane's chip collapsed to one word.
Two rules: treat an unrecognised value as "some agent" (the set is not closed on
the wire), and read it as **identity, not presence**. It is persisted, so it
outlives the agent process and every reboot — a pane that ran Claude keeps
saying so while the shell sits at a prompt. What is running *now* is `agentAlive`,
`liveness` and the `agent.liveness` frames, never this.

`agentAlive` says whether the pane's agent process is running right now. Use it,
not `agent` or `lastDetectedAgent`, to decide whether a pane "has an agent":
both labels are sticky and keep naming an agent that has exited.

- `true`: the daemon tracks a live process of the pane's agent.
- `false`: the daemon names no agent for the pane. The shell is back at its
  prompt, the agent exited, or nothing shows one ran. `agent` may still say
  `claude` on such a row. An agent launched a moment ago reads `false` until
  its first hook, banner or process check names it.
- absent: the daemon cannot tell, or predates the field. An agent is named
  (by its hook or on screen) but no live process proves it yet. Fall back to
  what you did before the field existed.

It is the same process reading a Claude or Codex transcript binding's `/turns`
`chat.agentAlive` is built on, and `/turns` adds one condition: the live agent
must be the one whose conversation the pane is bound to. So a row `false` means
`/turns` says `false`, and a `/turns` `true` means the row says `true`. The
reverse does not hold: a row `true` with a `/turns` `false` is a running agent
the pane has no matching conversation for yet, such as a fresh Claude before its
first prompt. The row answers "is an agent running", `/turns` answers "is this
conversation's agent running". A desktop chat-v2 record (a `managed` binding
on `/turns`) is the one source the row also reads: both report its driver's
state. These implications hold for Claude and Codex transcript bindings only.
An OpenCode plugin binding and a desktop-managed record answer `/turns` from
their own connection, which a list row does not open, so the row can say
`false` there while `/turns` says `true`. The row is read from state the
daemon already holds; polling it costs no process scan.

`spawnCwd` is the directory the daemon actually started the pane in. Unlike
`cwd`, which follows OSC 7 and the prompt and can name a deleted worktree or a
remote path, it existed when the shell started. Prefer it when choosing a
directory to open a new pane in. Absent for a session record that predates it.
A WSL pane's `spawnCwd` is a Linux path inside its distro.

`cwdLeaf` is the last segment of `cwd`, absent when there is no readable one —
an empty cwd, a root (`/` and `C:\` alike), or whitespace.
It is the label of last resort, computed once by the daemon so every client
agrees on it. Like `cwd` it is the directory the pane's own process last
claimed, so it is a label and never a path to act on.

`workspaceId` is the pane's workspace id — the same id `GET /api/workspaces`
lists — read from the pane's spawn environment. It comes from the daemon, so it
is present with or without the desktop app; it is absent only for a pane with
no wmux workspace. It is an address, never a label: `workspace` stays the name.
`surfaceTitle` and `paneName` come from the desktop sidebar and are present
only while the desktop is attached; see *Desktop sidebar fields* below.

`liveness` is `{state, at}` — the last agent state the daemon saw, with the same
`state` union as the SSE event and no `tool`, dropped once a `busy`/`tool` state
is too old to believe. `lastFailure` is the pane's last turn failure until its
next turn starts (contract v-next item 1; `message` only with
`--allow-transcript`). `lastAssistantText` is a one-line cut of the agent's last
message; it rides `--allow-transcript` and is absent until the first poll after
the transcript changed.

`deferred: true` marks a pane the daemon recovered after its own restart that
no viewer has attached to yet. The daemon holds its output (the new shell's
prompt) until one does. Opening the pane's `GET /api/stream` or sending it
`POST /api/input` attaches it at its current size: the held output then arrives
as `data` events after the snapshot, and the flag reads `false` from then on.
Until then a resize is refused as *still recovering* (see
[Resizing a pane](#resizing-a-pane--the-desk-owns-the-size-while-it-is-actually-showing-it)).
A client may show the row as "recovering", but needs no extra request to wake
it. A daemon that predates the field omits it; read a missing key as `false`.

`gatedTools` lists the tools whose calls wait for a remote answer, so a client
can say *why* something is pending. `gateEnabled` says whether that gate is
armed at all — it is what a settings toggle should open showing. **Absent is not
`false`**: a daemon that predates the field simply does not report it, and the
gate defaults to on, so treat a missing key as "unknown" and not as "off". The
gate is daemon-wide rather than per-device, so a change made from one phone
applies to every device; see `gate.state` above for the push that keeps them in
step, and re-read this route on reconnect for the authoritative value.

`terminalPromptDetail: true` says `GET /api/approvals/<id>/detail` is open
(the server runs with `--allow-transcript`);
`terminalPromptDecline` says `POST /api/approvals/<id>/decline` exists and is
`true` only when THIS caller holds the input grant (see
[`terminal_prompt`](#terminal_prompt--the-agents-own-permission-dialog)). Both
are omitted by a daemon that predates them; read a missing key as `false`.

`POST /api/input` is **403 unless the server was started with `--allow-input`**.
Check `/api/config` and hide the keyboard rather than letting a user type into a
403. `fetch` resolves on 401 and 403 — a lone `.catch()` sees neither, which is a
mistake the browser client made and shipped.

It is **409 `{"error":"terminal-prompt-active","effect":"none"}`** while the pane
shows the agent's own permission dialog as an answerable pending
`terminal_prompt` record (one that carries a `promptFingerprint`, or any
ExitPlanMode record), except for a
lone Esc or a lone Ctrl-C — see
[`terminal_prompt`](#terminal_prompt--the-agents-own-permission-dialog).

`POST /api/input?session=<id>&launch=<origin>` types a launch line (a resume
command), not keys. The daemon refuses it with **409
`{"error":"folder-trust","verdict":"trust"|"unknown","effect":"none"}`** when
the pane is on an agent's folder-trust prompt, and also when its screen cannot
rule one out, unless `launch=human` (a person clicked for this line). Any other
value counts as automated. Plain keys (no `launch`) are not affected.

Phone scrolling has two ownership modes. A terminal's normal buffer is local
scrollback and must remain local (ordinary shells and Kiro use this path).
Alternate-screen TUIs have no terminal scrollback. With `--allow-input`, a
vertical phone drag may send line-granular wheel events only while the remote
TUI has negotiated mouse reporting, and only encoded with that negotiated
protocol. If no mouse mode is active and no wheel event was sent, the completed
swipe may fall back to standard `PgUp`/`PgDn` terminal navigation. Claude Code's
fullscreen renderer documents both wheel scrolling and those keys for its
app-owned conversation history. Without `--allow-input`, send neither; never
forward generic taps or drags, guess a mouse protocol, or pretend the alternate
buffer is locally scrollable.

### Resizing a pane — the desk owns the size while it is actually showing it

```
POST /api/sessions/<id>/resize   body: {cols, rows}
  → 200 {cols, rows, owner: 'caller'}
  → 400 {error: 'bad-geometry'}          cols 40..1000, rows 8..1000, integers
  → 404 {error: 'session not found'}
  → 409 {error: 'desk-owns-size', cols, rows, owner: 'desk'}
  → 409 {error: 'resize-failed', detail} dead, suspended, or still recovering
  → 429 {error: 'resize-too-often', cols, rows, retryAfterMs}
```

A desk pane is commonly 151×47, and no readable phone font fits 151 columns. The
wrapping happens in the PTY, before any client sees a byte, so the daemon is the
only thing that can fix it.

**Ownership.** There is one PTY behind both views and it can have one geometry.
While a desk renderer has the pane wired (`state: 'attached'` in
`/api/sessions`) **and is actually showing it** — the pane's workspace and tab
are active and the window itself is visible — that geometry is the desk's: the
409 carries the current `cols`/`rows` so you can render to them without a
second request. A `detached` pane takes your numbers, and so does an attached
pane the desk is not looking at (background workspace, inactive tab, minimized
window): nobody is watching the layout your numbers would break. You cannot see
the desk's visibility in `/api/sessions` — the probe is the request itself. You
do not have to hand ownership back — a desk client re-derives its geometry from
its own bounds and resizes on attach and on every reveal, silently taking the
size back the moment somebody looks.

Do not treat the 409 as an error to retry in a loop. It is the answer: render
at the size it names. A fresh attempt is reasonable when something on YOUR side
changed (the pane was reopened, your viewport rotated) — the desk may have
stopped looking since.

**Render at the geometry in the 200, not at the one you asked for.** The daemon
answers with what it stored, which is not promised to equal the request.

**Debounce, and bound the geometry.** One session accepts a resize at most every
250 ms; anything sooner is `429` carrying `retryAfterMs` and the pane's current
size. This is not only about load — every accepted resize arms the daemon's
redraw guard, and a client resizing in a tight loop can stop new approvals from
being detected at all. Drive this from settled layout, never from an animation
frame.

The floor is `cols >= 40`, `rows >= 8` — well above the 10/2 the daemon itself
tolerates. That lower pair only promises the shell will not crash; a pane driven
to 10 columns hard-wraps everything it prints, and scrollback does not re-flow,
so those bytes stay ruined after the desk takes its size back.

The route is additive, so it does **not** move `protocolVersion` (§1). A daemon
that predates it has no such route and answers 404 for a pane you just listed —
which is the probe: treat a 404 for a live id exactly like the 409, render at the
pane's own `cols`/`rows`, and do not ask again this connection.

Available **without `--allow-input`**, unlike the keyboard and the two lifecycle
routes below: this delivers a SIGWINCH and changes two numbers. No byte reaches
the child's stdin and nothing is executed. The Bearer gate still applies.

### A pane handed to a bot — `hand` and Take back

The owner can hand a pane to one of their bots for a while, from the desktop
("Hand to bot…"). At `watch` the bot reads the pane; at `drive` it may also
type one message at a time to the agent in it. The phone shows who holds a
pane and can take it back. **The phone can only end a hand-off:** there is no
route that hands a pane over, extends one or changes its level.

```
GET /api/sessions    → sessions[i].hand?
GET /api/workspaces  → workspaces[i].panes[j].hand?
hand = {botName, level: "watch" | "drive", until}

POST /api/sessions/:id/hand/take-back   body: {}   → 200 {ended}
GET  /api/config     → handTakeBack?
```

- **`hand` is additive and optional.** It is present only while the pane is
  handed, and an app that does not know it ignores it and behaves exactly as
  before. It carries the bot's display name (at most 64 characters), the level,
  and `until` (epoch ms, when the hand-off ends by itself), and nothing else:
  no hand-off id, nothing the bot sent, and no pane text. Draw it as a small
  marker on the pane ("Typing" for `drive`, "Watching" for `watch`, with the
  bot's name and the end time). Treat a `hand` whose `until` has passed as
  gone; the next list will drop it.
- **`handTakeBack`** in `/api/config`: absent when this desktop cannot take a
  pane back from the phone (show the marker, no button); `true` when this
  caller may; `false` for a caller that may not, a view-only pairing or a
  server started without `--allow-input` (show the marker, no button).
- **`POST /api/sessions/:id/hand/take-back`** ends the hand-off of that one
  pane, the same Take back the desktop runs. The body is `{}` and nothing
  else. A pane that is no longer handed answers `200 {ended: 0}`, so a retry
  is safe. Errors: `403` read-only (the same bodies as the other writes),
  `400 invalid-take-back-request` (a body with any field), `404
  session-not-found` (an id that is not a pane id), `503 desktop-unavailable`
  or `take-back-unavailable`, `504 desktop-timeout`, `502 desktop-bad-reply`.

### Creating and closing panes

```
POST   /api/sessions            body: {workspaceId?, cwd?}  → 201 <session row>
DELETE /api/sessions/<id>                                   → 204
```

Both are **403 without `--allow-input`**, same as the keyboard — an interactive
shell is arbitrary execution, and closing a pane destroys running work. Gate the
UI on `/api/config` exactly as you gate the keyboard.

`DELETE` closes the pane as the desktop does. Unless the desktop's Settings →
Terminal → "Keep background processes when a pane closes" is on, the processes
the pane's shell started are stopped too. They get SIGHUP and SIGTERM, and
whatever is still running 2 seconds later is killed (macOS and Linux). A
process that ignores SIGHUP (started with `nohup`) is left running, with
everything it started, and so is one that had already left the shell's process
tree before the close (`setsid`, or a daemon that forked away). On Windows the
programs attached to the pane's console get its close event, and background
programs still running 2 seconds later are stopped. A program with a window, or
with a console window of its own, is left running, with everything it started.
With the setting on, background programs are left running too: only the shell
ends, and what is attached to the pane's terminal gets its hangup (on Windows
its close event). The answer comes before the stop finishes.

`POST` answers with a single session row in the same shape `/api/sessions`
returns, so append it to the list rather than refetching. Omit `cwd` for the
home directory.

`workspaceId` stamps the new pane's workspace identity, so it is checked twice
before it is used. It must match `^[A-Za-z0-9_-]{1,64}$`, and **it must be a
workspace some live pane is already running in** — the daemon owns no workspace
registry (the desktop does), so a running session carrying the id is the only
evidence available to it that the workspace exists. Either check failing is a
400 (`invalid-workspace-id` / `unknown-workspace-id`) and nothing is spawned.
The consequence is real and accepted: a genuine workspace whose panes are all
closed cannot be named until one is open. Omit the field to spawn outside a
workspace — that always works. The human-readable label is copied from the same
live pane.

409 means the daemon refused (session cap, memory pressure, shutdown in
flight); `detail` is operator-facing copy worth showing verbatim. 404 on DELETE
means the pane is already gone — treat it as success.

A pane created this way is a real daemon session: it is listed, streamable,
typeable, monitored and recovered. It has **no pane in the desktop GUI's
layout** — only the renderer can create one of those, and the daemon
deliberately cannot reach it.

### What did this agent change?

```
GET /api/sessions/<id>/diff  → 200 {files: [{path, status, from?}], patch,
                                    truncated, omittedBytes, patchIncomplete}
                               409 {error: 'not-a-git-repo'}
                               429 {error: 'busy'}
                               500 {error: 'git-failed'}
```

Read-only, and **available on a read-only server** — it runs `git diff`,
`git diff --cached` and `git status` in the pane's own working directory and
returns text. Nothing in the request names a directory or a ref. The response
is `Cache-Control: no-store`: it is the payload an approval is decided against
and must never be replayed from a cache.

`status` is the raw two-character porcelain code (`' M'`, `'M '`, `'??'`, `'R '`,
`'UU'`, …): the index column and the worktree column are independent and any
one-word summary loses one of them. `patch` is the staged patch, then the
working-tree patch, then an add-hunk for each untracked file (the first 20 of
them). It is capped at 512 KB, and `truncated` says the tail was cut.

**`patchIncomplete` is the flag you must not ignore.** It means `files[]` is
accurate but `patch` is missing content for a reason that is *not* the cap: a
git command timed out or failed, there were more than 20 untracked files, the
untracked pass ran out of its overall time budget, an untracked entry was a
whole directory (a nested repository, or an unreadable one) that has no single
file to render, or **the tree changed while the diff was being collected** —
the pane's own agent staging a file mid-read produces a change that is in
neither patch. Do
not render a `patchIncomplete: true` response as a diff a human can approve
against — say the patch is partial and offer the desktop. `truncated` and
`patchIncomplete` are independent: `truncated` alone means "you have the first
512 KB of a complete patch", which is a normal thing to show.

The directory read is the one the pane was **spawned** in, not the one it is in
now. A `cd` inside the pane does not move the diff. That is deliberate: the live
directory is tracked from terminal escape sequences, which any process in the
pane can emit, so acting on it would let a pane point this route anywhere on the
machine.

| Status | Body | Meaning |
| --- | --- | --- |
| 409 | `{error: 'not-a-git-repo'}` | **Normal.** Panes run in `~`, in `/tmp`, in scratch directories. Say "no repository here", not "something went wrong". Only returned when git ran and said so — a repository that EXISTS but is broken (malformed config, dubious ownership, unreadable metadata) is a 500, not this |
| 429 | `{error: 'busy'}` | Too many diffs in flight (the daemon collects at most two at once). Retry; do not treat it as an error state |
| 500 | `{error: 'git-failed'}` | git could not be run, or timed out, or the tree could not be described. Deliberately carries no detail — git's stderr names paths, remotes and config keys, and the operator has it in the daemon log. Retry once, then offer the desktop |

Concurrent requests for the same pane are coalesced into one git run and all
receive the same answer, so a client that retries on reconnect costs nothing
extra.

### What did this agent say? — the turn view

```
GET /api/sessions/<id>/turns[?cursor=<opaque>][&dir=forward|back]
  → 200 {available: true, events: [...], cursor, hasMore, truncatedHead?}   (snapshot)
  → 200 {available: true, events: [...], cursor, reset, budgetDropped?}     (forward delta)
  → 200 {available: false, reason}
  → 403 {error: 'transcript-disabled: …', detail: 'restart with: …'}
  → 404 {error: 'session not found'}
  → 503 {error: 'transcript projector unavailable'}
```

The pane's Claude Code conversation — the same session the desktop Chat View
reads, reflowed to phone width. It is the alternative to squinting at an
80-column mirror.

**The grant is its own flag.** `--allow-transcript`, not `--allow-input` and not
`--allow-upload`. The transcript is the whole session: thinking blocks, full tool
inputs, the contents of files the agent read. That is far wider reading than a
mirror of the visible screen, and a device credential has no fixed end, so a leak
here is a category change rather than an increment. Gate the tab on
`allowTranscript` from `/api/config`, and match the 403 by **prefix** — the prose
after the colon may be reworded, the `transcript-disabled:` tag may not. A daemon
predating this route has no `allowTranscript` key at all; read a missing key as
`false` and fall back to the mirror without probing the route.

Operators turn the grant on with `wmux web --allow-transcript` or, on the
desktop, the **Conversation access** toggle in the Remote popover. Both apply
to a running server in place (same port, token and paired devices), and a
later restart from either keeps it on unless it is turned off explicitly
(`--no-allow-transcript`, the toggle, or `wmux web --stop`). When telling a
user how to enable the Chat view, point at that toggle.

**Paging.** No `cursor` means "give me the latest": a snapshot of the tail.
`dir=back` with a cursor pages further into the past from that cursor's head —
that is your infinite scroll upward. `dir=forward` (the default) with a cursor
asks only for what was appended after it, which is what you call on a nudge.
`hasMore` on a snapshot says there is older content behind it. `truncatedHead`
says the response itself starts mid-history.

**The cursor is opaque. Do not parse it, do not synthesize one.** It encodes byte
offsets into a file you cannot see, and the server uses them to decide whether
your next read is a clean append. Store the string, send it back verbatim.

**`reset: true` means replace, not append.** The transcript was truncated or
rewritten under your cursor, so the server answered with a fresh snapshot instead
of bytes stitched onto a conversation that no longer exists. Throw away what you
had and render the response as the new whole. Detection is best-effort by design
— an in-place rewrite that happens to leave your exact offset intact is not
caught — so treat a conversation that suddenly reads wrong as a reason to re-fetch
without a cursor, not as a bug to work around.

**`budgetDropped: true` means a row is missing on purpose.** One entry was larger
than the server's serialization budget, so the cursor advanced past it with no
row emitted. Render a visible "content omitted" seam. The stream is intact; that
one entry is not, and silently closing the gap makes the conversation read as
though it never happened.

**`available: false` is a normal answer, not an error** — that is why it is a
200. The `reason` set is open (treat anything you do not recognise as simply
unavailable), and today it is:

| `reason` | Meaning |
| --- | --- |
| `no-hook` | No agent detected on this pane, so the wmux hooks never fired here. The fix is the operator running `wmux setup-hooks` — say that |
| `stale-session` | An agent IS running but no binding was captured yet: the pane started before the hooks were armed, or its first turn has not ended. Retry later; do not send the operator to `setup-hooks` |
| `no-transcript-path` | The session is bound but the first turn has not ended, so the file does not exist yet. Transient — this becomes available on its own |
| `not-claude` | The agent publishes no transcript. A permanent no for this pane; hide the tab rather than showing an empty one |
| `unsupported-agent` | The bound agent has no transcript reader in this daemon. Permanent for this pane, like `not-claude` |
| `unsafe-transcript-path` | The recorded path failed containment: it resolves outside the agent account's own transcript directory, names another session, or is not a regular file. Not retryable, and not something a client can fix |
| `unreadable` | The file is bound and in bounds but could not be read right now |

A Codex session file that **does not exist yet** is not a refusal. Codex names
the file when its thread starts but writes it on the first turn, so a
phone-created Codex pane is bound before there is anything to read. As long as
the path's containment holds (its nearest existing directory resolves inside
the account's `sessions` directory and the name is this thread's), `/turns`
answers `available: true` with an empty conversation (`events: []`,
`hasMore: false`), so a client can send the first message; the rows appear on
the next read after Codex writes them. Daemons before this answered
`unsafe-transcript-path` there.

**Rows that are not the human.** Claude Code writes its own machinery into
`role:"user"` entries. Those come as `meta` rows, never `user_text`: slash
commands (`slash_command`), their output (`command_output`), caveats
(`caveat`), subagent results (`subagent`), reminders (`system_reminder`),
and `!` shell mode: the command (`bash_input`, labelled with the command line)
and what it printed (`bash_output`, a fixed label; the output itself is not
sent). The subtype set is additive: render an unknown one as a neutral meta row.

**A message Claude Code stored as a paste is shown as the pasted text.**
Claude Code records a long or multi-line message as a paste: the text inside
`<pasted_content id="…">` and `</pasted_content id="…">`, with a line break
right inside each tag (2.1.326 writes
`"\n\n<pasted_content id=\"3de0\">\n…\n</pasted_content id=\"3de0\">\n"`).
The daemon removes each matched pair before the row is served: an opening tag
and the later closing tag with the same id, with the one `\n` Claude Code
writes right inside each tag. The text between them is kept byte for byte: no
trim, no re-wrap, so a `\r` or CRLF, trailing spaces, blank lines and Korean
text reach the client exactly as typed, and a client can settle its outbox by
comparing `user_text.text` with what it sent. A `<system-reminder>` block inside
a paste is the user's text and stays; one Claude Code adds outside it is
dropped as before. An unmatched tag, or a pair whose id is not the hex id
Claude Code writes, stays in the text. This is the layout Claude Code 2.1.326
writes; a row the transcript cut at its length cap (8000 characters and an
ellipsis) is only the start of what was sent. Such a row carries
`pasted: true` (absent otherwise). This holds for every read of
`GET /api/sessions/:id/turns` (a snapshot, an older page, or what a
`transcript.nudge` on `/api/stream` sends the client back for), and for host
search, which matches and quotes the unwrapped text. Daemons before this served
the markers in `text`.

**A linked pull request is a `pr_link` row.** When Claude Code records that the
session opened or linked a PR, the row is

```
{id, kind: 'meta', subtype: 'pr_link', label, ts?, url, number?, repo?}
```

`url` is always an `http(s)` url with any user name or password removed, in
the URL parser's own serialization rather than the string the transcript held
(so no surrounding spaces, control characters or `\` separators; at most 2048
characters), and `label` is the same url, so a client that does not know
`pr_link` still shows it as before. `number` (a positive integer) and `repo`
(`owner/name`, neither part `.` or `..`) are
present when the transcript names them or the url's path is
`/owner/name/pull/N` (any case); a non-GitHub url carries `url` alone. Claude
Code writes the entry again on later turns, so the same PR can arrive several
times — fold repeats on `url`. An entry with no usable `http(s)` url stays a
`subtype: 'unknown'` row with no `url` and the fixed label `pull request`.
Daemons before this sent every PR link as `unknown`, with whatever string the
entry held in `label`.

**A snapshot reads past an oversized entry.** A first page whose tail window
starts inside one very large entry (Claude Code's session-start attachments
can exceed the window) keeps reading backward until it holds the recent rows,
within the page budget. Daemons before this could answer the newest row alone
with `hasMore: true` (most visibly right after `/clear`); paging back with
`dir=back` recovered the rest.

**An entry larger than the read window still arrives as its rows.** A
screenshot or an image `Read` result is one transcript line of hundreds of KB
(the image's base64), often more than one read window. Such an entry (up to
8 MB) is read whole, so its `tool_result` reaches the page or delta and pairs
with its `tool_use`. Daemons before this could leave such a `tool_use` with no
`tool_result`, so the row spun forever. The forward delta answered a `meta`
row instead (`subtype: 'unknown'`, label `oversized entry skipped`), and a
page that started inside the entry dropped it without a row. That `meta` row
can still appear, but now only when the entry could not be read back.

**An image in a tool result is a placeholder.** A result whose content holds
image blocks (alone or between text) carries its text parts in order with each
image as the literal line `[image]` in the tool body; `bytes` counts that body,
not the image. The image data is never on the wire. The same holds for a Codex
tool output that returns an image. No wire field changed.

`503` is different from all of these: the daemon has no projector wired at all
(nothing to read from, on any pane). `404` is the same contract as the other
`/api/sessions/<id>/*` routes — the pane is gone, which is not the same as its
conversation being unavailable.

**Reading is stateless.** Nothing you do here touches the desktop Chat View
watching the same pane — no subscription, no shared cursor. Two devices and a
desk can read one session at once and none of them can move the others.

#### Opening a code block or a tool body

```
GET /api/sessions/<id>/turns/block?srcOffset=<n>&n=<n>[&eventId=<id>]
  → 200 {body, bytes, truncated?}
  → 400 {error: 'bad-block-ref', detail}
  → 403 {error: 'transcript-disabled: …'}
  → 404 {error: 'session not found'} | {error: 'block not found'}
  → 503 {error: 'transcript projector unavailable'}
```

Turn pages never carry large bodies. A fenced code block arrives as a chip
(`codeBlocks: [{n, lines, lang, path?, srcOffset}]`, with the prose carrying an
inline `\u0000code:<n>\u0000` marker, `\u0000` being a NUL character, where it belongs), and a tool body over the
inline cap arrives as `{n, bytes, inline?, truncated, srcOffset}`. Both are
handles: pass the ref's `srcOffset` and `n` here when the user expands one.

Send `eventId` — the id of the event the ref came from — whenever you have it.
Transcripts rotate, and without it an offset from an older file can resolve
inside a different conversation. The server re-reads that one transcript line
per request and caches nothing, so expanding the same block twice is two reads
rather than a stale copy.

`bytes` is the body's true size. `truncated: true` means what you got is only
its head (the server caps one body at 256 KB) — say so in the UI rather than
letting someone copy a shortened body out believing it is whole.

**`404 block not found` never means "the block was empty".** It means the ref
did not resolve, and there are two reasons it might not. Usually the ref is
stale — the file rotated, or the offset no longer starts a line — and re-fetching
the turn page fixes it. But the daemon also reads one transcript line up to a
fixed ceiling, so a block inside an unusually large entry (more than 8 MB of
JSON; roughly half a megabyte on daemons before the image-result fix) cannot be
parsed at all and answers 404 permanently. Re-fetch
once; if the fresh chip 404s again, show the block as unavailable rather than
retrying, and keep the chip's `lines`/`lang` visible so the user still sees what
is there.

#### Loading an image the transcript named

```
GET /api/sessions/<id>/turns/image?path=<absolute path>
  → 200 image/png | image/jpeg | image/gif | image/webp  (Cache-Control: no-store)
  → 400 {error: 'bad-image-ref', detail}
  → 403 {error: 'transcript-disabled: …'}
  → 404 {error: 'session not found'} | {error: 'image not found'}
  → 413 {error: 'image-too-large', detail}
  → 415 {error: 'not-an-image', detail}
```

A turn page names image files but never carries their bytes: a `Read` or `Write`
tool input holds a `file_path`, and a photo you uploaded rides the user's own
text as the path `/api/upload` handed back. This is how you turn one of those
names into a thumbnail.

**Same grant, same tag.** `--allow-transcript` opens this route and nothing
else; `--allow-transcript` already grants "the contents of files the agent read",
so an image out of the same directories is not a wider reader. Match the 403 by
the `transcript-disabled:` prefix exactly as on `/turns`.

**Gate on `turnImages` from `/api/config`**, which is present (and `true`) only
on a daemon that both has this route and has the transcript grant armed. A daemon
predating it omits the key; read a missing key as `false` and render the filename
chip without fetching. That is one decision per connection instead of a 404 per
thumbnail.

**Two directories, and only two.** The pane's **spawn** cwd — where the daemon
actually started it, not wherever the pane's own process has since claimed to be
via OSC 7 — and the uploads directory. Anything else is `404 image not found`,
and so is a symlink inside those directories pointing out of them. Note what the
boundary implies in practice: a screenshot on the Desktop, or a temp file under
`/var/folders`, is not servable, and an agent that `cd`s out of its spawn cwd
does not widen it. Fall back to the filename chip. The two additions are a file
the pane's agent explicitly sent to the user — see
[Files the agent sent with `SendUserFile`](#files-the-agent-sent-with-senduserfile) —
and an image the agent opened with `Read` — see
[Images the agent opened with `Read`](#images-the-agent-opened-with-read).

**`404 image not found` is deliberately one answer for four situations** —
outside the boundary, missing, a directory, unreadable. A separate code for
"outside" would confirm to a caller that the file exists, which is exactly the
mapping this route must not offer. It IS worth one retry: a `Write` the agent has
not finished yet is the common case, and the file appears on its own.

**The bytes decide the `Content-Type`.** PNG, JPEG, GIF and WebP by leading
bytes; anything else is 415 no matter what the path ends in. 415 and 413 (the cap
is 8 MiB, and an image is not truncatable) are permanent for that file — show the
chip and stop asking.

Responses are `no-store`. Cache the bytes in your own process for as long as the
session is open if you like, but revoking the transcript grant must not leave a
replayable copy in a browser or a proxy.

#### Loading a video (or any media file) the transcript named

```
GET /api/sessions/<id>/turns/file?path=<absolute path>
  → 200 video/mp4 | video/quicktime | image/png | image/jpeg | image/gif | image/webp
        (Cache-Control: no-store, Content-Length, streamed)
  → 400 {error: 'bad-file-ref', detail}
  → 403 {error: 'transcript-disabled: …'}
  → 404 {error: 'session not found'} | {error: 'file not found'}
  → 413 {error: 'file-too-large', detail}
  → 415 {error: 'unsupported-type', detail}
```

The same reading as `/turns/image`, widened to the files an agent PRODUCES
rather than only the ones it can draw: a screen recording, an ffmpeg render.
`/turns/image` answers 415 for those, which is why this route exists instead of
that one growing.

**Everything about the gate is identical** — same `--allow-transcript`, same
`transcript-disabled:` prefix on the 403, same two directories (the pane's
**spawn** cwd and the uploads directory, never `meta.cwd`), same single answer
for outside/missing/directory/unreadable. Only the tag differs: `file not found`
and `bad-file-ref`, so a client's two error maps — and its logs — never collapse
the routes into one.

**Gate on `turnFiles` from `/api/config`**, exactly as you gate the image route
on `turnImages`. A daemon predating this route omits the key; read a missing key
as `false`.

**The bytes decide, and the brand decides which video.** An ISO BMFF `ftyp` box
with a `qt  ` major brand is `video/quicktime`; `isom`, `iso2`, `iso4`, `iso5`,
`iso6`, `dash`, `mp41`, `mp42`, `avc1`, `mp4v` and `M4V ` are `video/mp4` — the
`iso4`–`iso6` and `dash` brands are what a fragmented mp4 carries, which is what
an agent rendering for streaming produces. Audio-only containers are not served. If you name a cache file from this
header, that split is load-bearing: a QuickTime movie saved as `.mp4` will not
open.

**Two caps, by kind**: 8 MiB for an image (the same one `/turns/image` enforces),
128 MiB for a video. The refusal names the cap and never the file's real size.

**The sniff runs before the cap**, because which cap applies is a fact about the
type. So a 200 MB text file is `415 unsupported-type`, not `413`. Both are
permanent for that file, but they are not the same message: 415 will never
succeed, while 413 is a limit worth naming to the user.

**Ranges are not supported and `Accept-Ranges` is not advertised.** Download the
file, then play it locally. A seek against this route is a fresh whole-file GET,
which is not what you want on cellular.

**The response can be cut mid-body, and only in one direction.** The route
streams exactly the number of bytes it measured before the first header. If the
file SHRANK under the transfer, fewer bytes exist than the `Content-Length`
already promised, and the connection is closed rather than finished — treat that
as a transport failure and retry once. A file an agent is still writing is the
common cause, and the retry succeeds on its own once the write lands.

A file that GREW is not an error and is not cut. You receive the prefix that was
there when the request was gated, whole, with a `Content-Length` that matches
it — the extra bytes simply are not in this response. Fetch again if you want
them.

#### Files the agent sent with `SendUserFile`

```
GET /api/config → {…, turnSentFiles?: true}

GET /api/sessions/<id>/turns/image?path=<absolute path>   (unchanged shape)
GET /api/sessions/<id>/turns/file?path=<absolute path>    (unchanged shape, plus video/webm)
```

A Claude Code agent hands files to its user with the `SendUserFile` tool: a
`tool_use` named `SendUserFile` whose `input.files` is an array of absolute
paths. Those files usually live outside the pane's spawn cwd (a session scratch
folder, a temp directory), so the two routes above serve them as one addition to
their two directories. Nothing else about either route changes, and the spawn
cwd and uploads directory behave exactly as described above.

**Gate on `turnSentFiles` from `/api/config`.** It is present (and `true`) only
alongside `turnImages`/`turnFiles`, behind the same `--allow-transcript` grant.
A daemon predating the addition omits the key; read a missing key as `false` and
show no chip for a `SendUserFile` path — on such a daemon those fetches 404.

**When a path is served.** All of these hold, and the daemon checks every one
on every request:

1. The path appears **byte for byte** in `input.files[]` of a `SendUserFile`
   `tool_use` in the transcript bound to **that pane** — the one `/turns` reads.
   The daemon reads the list from the transcript itself; nothing the request
   carries can add to it. Send the path exactly as the turn page gave it: a
   different spelling of the same file (`/a/./b.png`, a resolved `/private/tmp`
   form) is not the listed string. A Windows path is matched as written,
   forward or back slashes alike (`C:/Users/me/shot.png`).
2. The path has no `.` or `..` segment and no doubled or trailing separator —
   even when the transcript recorded it that way.
3. The matching `tool_result` is a success (no `is_error: true`). A call that has
   no result yet is not served.
4. The `tool_use` is in the pane's **current** transcript session and **no older
   than 24 hours**, measured from the `timestamp` of the assistant entry that
   made the call. The `tool_result` only decides success, never the clock. From
   the moment a new session starts in the pane (`/clear`, or a new agent) until
   that session's transcript is bound, no sent file is served for the pane.
5. The call and its result are still in the transcript as they were read; a
   transcript rewritten in place is read again from the start.
6. The file was not modified after the call (its mtime is no later than the
   call's timestamp plus five minutes of clock tolerance).
7. The last path component is not a symlink, and the file opened is the regular
   file that was checked (no swap between check and read).
8. The leading bytes are an allowed type (below); the extension plays no part.
9. The caller holds the transcript grant, and the per-device checks apply as on
   every route: revoking the device stops it at the next request (`401`).

**Same answers as the rest of the route.** A path that fails any of rules 1–7 —
not listed, a refused shape, expired, failed, from a superseded session,
modified after the call, a symlink, or missing — gets exactly the response any
path outside the two directories gets: `404 {error: 'image not found'}` on
`/turns/image`, `404 {error: 'file not found'}` on `/turns/file`. The body does
not say which case it was. Treat it like the existing 404: one retry is
reasonable, then show the filename chip.

**Types.** `/turns/image` serves PNG, JPEG, GIF and WebP, as for any other path;
anything else is `415 {error: 'not-an-image', detail}`. `/turns/file` serves
those plus MP4 and QuickTime (the brand table above) and, for sent files only,
WebM (`video/webm`, an EBML header whose DocType is `webm`); anything else is
`415 {error: 'unsupported-type', detail}`. The caps are unchanged — 8 MiB per
image, 128 MiB per video — with the same `413` bodies.

**Audit.** A sent file served writes one line to the daemon's device audit log:
the device, the pane, the file's basename and its size — never the full path or
the content. Repeats for the same device, pane and file within 10 minutes write
no further line. On `/turns/file` the line is written once the whole body has
been sent.

#### Images the agent opened with `Read`

```
GET /api/config → {…, turnReadImages?: true}

GET /api/sessions/<id>/turns/image?path=<absolute path>   (unchanged shape and codes)
```

Claude Code agents write their screenshots and renders to a per-session scratch
folder (`/private/tmp/claude-<uid>/<cwd-slug>/<session>/scratchpad/…` on macOS)
and then look at them with `Read`. Those paths are outside the spawn cwd, so
`/turns/image` also serves an image the pane's agent opened with `Read` — at
whatever absolute path it read, not only the scratch folder. `/turns/file` does
not: it keeps the `SendUserFile` addition only.

**Gate on `turnReadImages` from `/api/config`.** Present (and `true`) only
alongside `turnImages`, behind the same `--allow-transcript` grant. A daemon
predating the addition omits the key; read a missing key as `false` — on such a
daemon those fetches 404, as before.

**When a path is served.** Rules 1–9 of the `SendUserFile` section, with these
differences:

- Rule 1 reads `input.file_path` of a `Read` `tool_use` (in the transcript bound
  to **that pane**) instead of `input.files[]`, and only a path ending in `.png`,
  `.jpg`, `.jpeg`, `.gif` or `.webp` (any case) counts. Send the path exactly as
  the turn page gave it. On a macOS daemon one respelling is also accepted: the
  same string with a leading `/tmp/` in place of `/private/tmp/`, or the
  reverse. It is a text comparison; any other respelling — a `.` or `..`
  segment, a path through a linked folder, a different name that links to the
  file — is refused, even when it reaches the same file. When both spellings
  were read, the newest `Read` still inside the 24-hour window decides.
- Rule 3: the `Read`'s `tool_result` must be a success (no `is_error: true`)
  **and** hold an image content block — what Claude Code returns when it loaded
  the file as an image. A `Read` of a missing file is an error result and grants
  nothing.
- A `Read` result is one transcript line holding the image base64-encoded, and
  a line over 8 MiB is not indexed, so an image larger than about 6 MiB that the
  agent read is not served this way (`404 image not found`).
- Rule 6 is measured from the `Read`: an image rewritten after the agent looked
  at it is refused.
- No audit line: an image the agent read is what the transcript grant already
  covers, as for images under the spawn cwd.

Every refusal is the same `404 {error: 'image not found'}`, and the types and the
8 MiB cap are unchanged.

### Keep the computer awake — `keepAwake`

The desktop's Settings › General "Keep the computer awake" holds off system
sleep (never the display). Its default mode, "While working", holds while an
agent is working **or a paired phone is attached**, and lets go 75 s after
neither is true. "Always" and "Off" ignore the phone.

```
GET /api/config → { ..., keepAwake?: { mode: 'off' | 'working' | 'always', active: boolean } }
```

- `mode` is the desktop's setting. `active` says whether the computer is being
  kept awake **right now** (the desktop holds its sleep blocker), for any
  reason: a working agent, an attached phone, "Always", or the 75 s after the
  last reason ended.
- The key is **omitted, not `false`**, when no desktop app is attached to the
  daemon (a headless daemon), and in the moment after a desktop attaches and
  before it has reported. Absent means "not known"; never draw it as off.
- The value is the desktop's last report. A phone that just attached (its
  request counts) may still read the state from just before: the desktop is
  told and reports back within a moment, so read it again on the next
  `/api/config` rather than treating one answer as final.

**Attached** means one of your paired devices (a phone, or a device that did
not say what it is; never another computer paired with this one) holds an SSE
stream open (`/api/stream` or `/api/events`), or made an authenticated
request in the last 10 minutes. A revoked device stops counting at once. A
stream on a socket that died silently (the phone left Wi-Fi or lost its
signal) counts until the daemon's next heartbeat write fails, so the
computer may stay awake a few minutes after the phone drops off the network.
Additive — no protocol version bump.

---

## 6. Approvals

The reason the app exists. When a Claude Code pane raises an `AskUserQuestion`
prompt, the daemon records a request any authenticated surface can answer.

```
GET  /api/approvals          → {pending: [...], recentlyResolved: [...]}
POST /api/approvals/<id>     body: {decision: 'approve' | 'deny', choiceKey?: string}
GET  /api/approvals/<id>/detail    terminal_prompt only: the full command (see below)
POST /api/approvals/<id>/decline   terminal_prompt only: one Esc (see below)
```

Request fields: `id`, `sessionId`, `agent`, `kind`, `state`, `createdAt`, and
optionally `workspaceId`, `question`, `options`, `choices`, `risk`, `screenTail`,
`decision`, `resolvedBy`, `resolvedAt`, `selectedChoiceKey`. A
`kind: "terminal_prompt"` record has its own field set and rules — see
[`terminal_prompt`](#terminal_prompt--the-agents-own-permission-dialog) below.

`kind` is an open set: `awaiting_input` (an `AskUserQuestion`),
`awaiting_permission` (a permission gate), `terminal_prompt` (the agent's own
terminal dialog). Treat an unknown kind as a card you cannot answer.

`question` and `options` are the agent's own text, sanitized and capped. Render
them — a blind Approve button is not an informed answer.

### `choices` — structured option keys for per-option resolution

`choices` is an array of `{key, label}` objects, present when the daemon
extracted usable options from the `AskUserQuestion` payload. Each `key` is the
1-based digit ('1', '2', …) that selects that option in Claude Code's TUI,
preserving the original index even when unlabeled entries are dropped from the
legacy `options` array.

A client that supports per-option buttons sends `choiceKey` in the resolve body
instead of relying on the default first-option mapping. This is strictly opt-in:
omitting `choiceKey` preserves existing behavior byte-for-byte.

### `choiceKey` — selecting a specific option on resolve

```json
POST /api/approvals/<id>
{
  "decision": "approve",
  "choiceKey": "2"
}
```

When present:
- The daemon validates `choiceKey` belongs to the stored request's `choices` set.
- The screen re-verify confirms the corresponding option row is visible.
- Exactly that digit is sent to the PTY — no CR, same as default approve.
- On success, `selectedChoiceKey` is persisted on the resolved history record.

When absent:
- Existing behaviour: approve sends '1' (first option), deny sends ESC.
- Byte-for-byte identical to clients that predate this field.

Malformed keys (empty, non-string, non-digit, or attached to `deny`) return
400 `{error: 'invalid-choice-key'}` before the registry is called. A well-formed
but unknown or stale key returns 422 with the same error. In both cases the
request stays pending — no default option is pressed.

### Agent support — Claude native, others terminal-only

Claude Code's `AskUserQuestion` prompt is natively supported (for `claude` and
its fork `openclaude`, which draws the same select): the daemon extracts the
question, options, and structured choices from the hook payload and maps resolve
decisions to precise TUI keystrokes.

One keystroke answers exactly one shape: a **single single-select question**.
When the question is multi-select, or the tool call carries more than one
question, an approve — with or without `choiceKey` — is refused with 501
`{error:"answer-in-terminal", reason:"needs-v2"}` and nothing is typed (measured
on Claude Code 2.1.283: a digit only toggles one checkbox of a multi-select, and
on the first of several questions it answers that one and moves to the next
tab, so the tool is still waiting). The record stays pending; deny (Esc) still
cancels the whole question. A `decision-v2` client can answer such a prompt —
and type an "Other" answer to any of them — through the record's `questions`
form (see "Claude AskUserQuestion" under Decision forms).

Claude Code's own **permission dialog** ("Do you want to proceed?") is recorded
as a `terminal_prompt` — see the next section for when it can be answered from
the phone and when it cannot.

**OpenCode** permissions and questions are answered through OpenCode's own
server when its wmux TUI plugin lists decisions (see "OpenCode permissions and
questions" under Decision forms).

**Codex CLI, Kiro CLI, and other TUI-only agents** have no hook integration and
no authoritative keystroke mapping. They report `unsupported-agent` (501). Their
prompts are answered with the phone pane's terminal controls when `--allow-input`
is enabled, or at the desktop otherwise. Structured choice
support for these agents will be added only after their respective projects
expose authoritative approval hooks — the daemon does not guess keystrokes.
A Codex pane that wmux launched is the exception: its command approvals are
answered through Codex's own server (see "Codex approvals"
under Decision forms).

### `terminal_prompt` — the agent's own permission dialog

When a Claude Code pane (`claude` / `openclaude`) shows its own permission
dialog — for example a `permissions.ask` rule hit in a `bypassPermissions`
session — the daemon records `kind: "terminal_prompt"`. It appears when the
PermissionRequest hook lands, or when the screen detector's awaiting-input
reading survives its 1.5 s confirmation window, whichever comes first, and only
when the pane has nothing else pending. The daemon reads the pane's screen and
parses the dialog at that moment; when the hook landed before the dialog was
drawn, it looks again and replaces the record with an answerable one (a new
`id`, an `approval` event, no second push). The orchestrator brain's pane never gets one.

**Capability.** Send `X-Wmux-Client-Caps: terminal-prompt-answer` (a
comma-separated token list; unknown tokens are ignored) on `/api/approvals`,
`POST /api/approvals/<id>`, `/turns` and `/api/events` if your client can answer
this dialog. Without it you get the informational card only.

What `/api/approvals` carries for this kind:

| field | older client (no capability) | capable client |
| --- | --- | --- |
| `id`, `sessionId`, `agent`, `kind`, `state`, `createdAt`, `workspaceId?` | yes | yes |
| `toolName` (when known), `summary` (the command, ≤200 chars + `…`, display only — the full command is at `/detail`) | yes | yes |
| `risk` (`critical` when the command or rule reads as destructive — `rm -rf`, `sudo`, …) | yes | yes |
| `autoDenyAt` (ISO 8601 UTC: when Claude Code denies the dialog by itself, see below) | only when the record is answerable and pending | same |
| `question`, `reason` | never | only when the record is answerable |
| `choices`, `promptFingerprint` | never | only when the record is answerable, pending and not yet answered |
| `hasDetail: true` (`GET /api/approvals/<id>/detail` has the full command) | never | with `choices`, on a server started with `--allow-transcript` |
| `pressedAt`, `decision`, `selectedChoiceKey`, `resolvedBy`, `resolvedAt` | when set | when set |
| `settledBy`, `choiceLabel`, `choiceScope`, `savedRule` (which option was picked, see **History**) | never | with `desk-answers` |

Never `options` or `screenTail`. A record is **answerable** only when all of
this holds when it is created:

- the dialog is the ACTIVE one, it offers exactly one plain `Yes`, no row of it
  was cut by the TUI (a row ending in `…`), and the daemon's read saw every cell
  of it (in a long session, output may be gone from the buffer it reads);
- it is bound to the tool call the agent actually made, with the same tool and
  exactly the command the dialog shows, however long — either
  - by the pane's own Claude transcript: that call is its latest `tool_use`
    with no result yet, BY ITS ID (and a PermissionRequest pending for the
    pane, if any, names the same call), or
  - by the PermissionRequest hook, since Claude Code 2.1.283 often writes the
    `tool_use` only after the dialog is answered and its hook carries no
    `tool_use_id`: the hook's `session_id` is the pane's own Claude session,
    it is the ONLY PermissionRequest pending on the pane (two at once → not
    answerable), it arrived after the pane's previous dialog settled, no key
    reached the pane and the PTY is the same since it arrived, the dialog's
    title names the hook's tool, and the rows spell the hook's whole command.
    `prompt_id` is compared when present, never proof on its own. A transcript
    call that appears later must be that same call, or
  - for a subagent's dialog (its title, under its top rule, ends in
    `· from the <name> agent`), by that subagent's own transcript: the pane's ONLY
    pending PermissionRequest carries its `agent_id`, exactly one call with the
    hook's tool and whole input waits there, BY ITS ID, and every other call waiting
    in the session, the lead's or another subagent's, is proven not to be this
    dialog's (the title gives a name or a type, which two may share). A transcript
    without the call, or any one that cannot be read whole, binds nothing; only
    where that subagent has no transcript at all does the hook bind it, as above.
  The rows are matched against the
  call's WHOLE command, including where the TUI broke a row inside a word (a
  long path) and the `│` gutter newer Claude Code builds draw left of it; a
  wrapped option label is one option;
- the whole dialog is on screen (its top rule, a full-width rule row at column
  0, and its title). **A dialog taller than its pane is read whole all the
  same**: the daemon gives Claude a much taller screen for a tenth of a second,
  reads the dialog from it and gives the pane its size back, once for the card
  and again right before the key, which is written only with the size back and
  the pane showing the very rows that dialog ends with. At least one row of the
  command must be among them, and no other call that waits in the session may end
  in the same rows. That is done only while
  a PermissionRequest is pending, Claude Code holds the pane's foreground, no
  key was typed for 3 s and no output came for half a second. Until then the
  record is informational, and a new one replaces it once the dialog was read. An
  answer in a moment that is not quiet is 409 `prompt-changed` with the dialog
  still up: re-read `/api/approvals` and confirm again;
- **on a Windows host**, where a dialog is not read that way, one whose top
  scrolled off a short pane is answerable when: the PermissionRequest hook fired for exactly that call (an unanswered
  `tool_use` is also what a RUNNING tool looks like, and its output can print a
  look-alike dialog), it is provably the ONLY unanswered call (no parallel
  calls, and the transcript window read shows where the batch starts), at
  least one command row is still on screen and is the tail of that
  call's command (the whole command when both edges of its box are on screen),
  no row above it reads as a title the daemon does not know, and the question row and every option row down to the footer
  are on screen. The call's input may then hold nothing but `command`,
  `description`, `timeout`, `run_in_background` and `dangerouslyDisableSandbox`;
  the last one makes the record `risk: "critical"`, as the title does when it is
  on screen. With any other input the record can only be declined. (Elsewhere such
  a record, not read whole yet, can be declined by the same rule.) If the option row to press is off screen the dialog is not
  active and the record is informational. This is for the lead's
  dialog only, and only while that is the pane's one pending PermissionRequest and
  nobody else in the session, no subagent either, waits for anything. A subagent's
  dialog must be on screen whole there.

There is no length limit any more: a command longer than the 200-character
`summary` is answerable. The `summary` is still capped (it travels on SSE, the
push and `approvals.json`); fetch the whole command from `/detail`.

A dialog found only on the screen, with no pending call to bind to or a call
whose command differs, is **informational for everyone**. `summary` and `risk`
come from the call's own input.

**The dialog shapes read** (measured on Claude Code 2.1.292). Each binds as
above and gives the same record; only what the rows must spell differs:

| title | `toolName` | `summary` | the rows must spell | `question` | `choices` (when answerable) |
| --- | --- | --- | --- | --- | --- |
| `<Tool> command` (`Bash command`) | the tool | the command | the command (and its description) | `Do you want to proceed?` | `Yes`, a plain `No` |
| `Fetch` | `WebFetch` | the URL | `url: <url>` and `prompt: <prompt>` in the dashed box; the URL as Claude parses it (`https://example.com` → `https://example.com/`) | `Do you want to allow Claude to fetch this content?` | `1. Yes`, `3. No, and tell Claude what to do differently (esc)` |
| `Read file` | `Read` | the path | `Read(<path>)` in the dashed box | `Do you want to proceed?` | `1. Yes`, `3. No` |
| `Tool use` (2.1.296), with the box starting `Web Search(` | `WebSearch` | the query, then `(only allowing domains: <domain>)` when the call has one | `Web Search("<query>")` in the dashed box, the query verbatim; one allowed domain adds `, only allowing domains: <domain>` before the `)` | `Do you want to proceed?` | `1. Yes` only: deny with `/decline` (Esc) |

The key row under the options reads `Esc to cancel · Tab to amend`, from Claude
Code 2.1.339 `tab to amend · esc to cancel`; with any other row there the
dialog is not active and the record is informational. In a session with a name
Claude draws it in a rule under that row, which is not part of the dialog. A
dialog taller than the pane scrolls, with `↑ 11 more lines` over the key row: its
top is off the screen, so it binds only as described above. The
Fetch dialog draws no such footer: it is active when nothing but blank rows (from
2.1.339 `enter to confirm · esc to cancel`) follows its options, and a narrow pane wraps its question over two
rows (read as one). Fetch and Read dialogs bind only with their title on screen,
never with the top scrolled off. Their option 2 (`Yes, and don't ask again for
<host>`, `Yes, allow reading from <dir> during this session`) is never a
choice. Other titles (`Edit file`, `Create file`) stay informational.

`Tool use` is Claude's generic title: only the box's first row names the tool,
and a `Tool use` dialog for anything else stays informational. A WebSearch
record's `choices` hold the Yes alone, in every layout: its option 2 is the
standing grant in a pane 80 columns or wider and `No` in a 50-column one, so
the record is denied only with `POST /api/approvals/<id>/decline`. A WebSearch
call with two or more allowed domains, blocked domains, or another `mode` is
not a measured shape and stays informational.

A row the TUI cut (ending in `…`) still makes a dialog unanswerable, with one
exception: an option whose visible text already says it writes a lasting rule
or switches the permission mode (WebSearch's `2. Yes, and don't ask again for
Web Search commands in <cwd>…`). It is never a choice, so its cut does not
hide anything a key would press.

`choices` then holds only the plain `Yes` and a plain `No` (`No`, or `No, …`
such as "No, and tell Claude what to do differently"). An option that writes a
lasting rule — "Yes, and don't ask again for … commands", "No, and don't ask
again", anything with "always" or "for this session" — is never a choice. A record that is not
answerable carries none of the four fields for anyone; show it as "answer on
the computer".

`promptFingerprint` is a 32-hex hash of the whole dialog as drawn (title when
visible, question, reason, every visible command line, every option), the tool
call it is bound to (its `tool_use` id AND a hash of its whole input, so a
command longer than anything the screen or the record shows is covered in
full) and the pane's input epoch, independent of where the cursor is. The same
dialog for the next, identical call is a different record with a different
fingerprint; a call whose input changed after you read the record fails with
409 `prompt-changed`. Whitespace runs in the dialog collapse to one space and
are never dropped. A resize that moves where the TUI broke a long word
changes the hash; the record is then refreshed once.

**The auto-deny countdown** (Claude Code 2.1.296). A dialog Claude will deny by
itself when nobody answers — a dangerous-removal safety check in a bypass or
auto-mode session (120 s by default), or auto mode's fallback after repeated
classifier denials — draws, as the last rows of its reason, `⚠ Claude Code
will automatically deny this request in 1:58, to avoid blocking progress on an
unattended session` (newer versions: `… automatically block this request in
1:58, to avoid holding up an unattended session`), redrawn every second. That sentence is neither in
`reason` nor in `promptFingerprint`, so the fingerprint you were shown stays
valid while it ticks. An answerable record carries `autoDenyAt` instead: the
shown time added to the moment the daemon read the screen (good to about a second:
the screen shows whole seconds). A record that replaces this one for the same dialog keeps
the same `autoDenyAt` unless its own read is more than 5 s off (a new
countdown). Absent when there is no countdown, after a key at the computer
stopped it, and when Claude draws it in words (`about 2 minutes`). Display only: show
a countdown to it; an answer after it is refused like any answer to a dialog
that is gone. A record resolved or expired never carries it.

**Every remote key is proved first.** Before writing `1` (answer) or Esc
(decline) the daemon re-reads the screen and requires: the same transcript
call id and whole-input hash still pending, the same PTY and no key or click
in the pane since the record was CREATED, the same dialog text, and its rows
still spelling that call's command. If any of it cannot be shown it writes
nothing and refuses (409 `prompt-changed` / `prompt-unverified`, 410 when the
record ended), with `effect: "none"`.

**The full command** (servers started with `--allow-transcript`; capable clients):

```http
GET /api/approvals/<id>/detail
```

200 `{"id","toolName"?,"command","commandHash","commandBytes","truncated"}` —
`command` is the call's full command (Bash) or path/url, up to 64 KiB
(`truncated: true` past that, cut on a character boundary); `commandHash` is
the lowercase hex sha256 of the FULL command's UTF-8 bytes and `commandBytes`
its UTF-8 length, both over the whole text even when `command` was cut.
`Cache-Control: no-store`. It is transcript content, so it needs what the
transcript needs: 403 `transcript-disabled` on a server without
`--allow-transcript`, and 501 `answer-in-terminal` without
`terminal-prompt-answer` in `X-Wmux-Client-Caps` (the capability that shows
the dialog's question). No input grant — it types nothing. 404 for an unknown id, a settled record, another
kind, a record that is not bound to its call (informational), and — for a
paired device — the orchestrator brain's pane. It is never on the record, so
never on SSE, a push or `approvals.json`. Offer it when the record has
`hasDetail: true`.

**Answering** (capable clients only; `choiceKey` is authoritative, `decision`
must agree with it):

```http
POST /api/approvals/<id>
X-Wmux-Client-Caps: terminal-prompt-answer
Content-Type: application/json

{"decision":"approve","choiceKey":"1","promptFingerprint":"<hex>"}
```

`approve` goes with the plain `Yes` choice, `deny` with the `No` choice. It needs
the device's input grant, like typing (403 `read-only: …` otherwise). The daemon
then refuses unless all of these hold, and writes nothing when it refuses:

- the record is at least 1.5 s old;
- this record has not been answered already (one write per record, ever);
- the call it is bound to is still the pane's pending one;
- the pane's screen, re-read now, still shows the same dialog (same
  fingerprint) as the ACTIVE one: exactly one option selected, the
  `Esc to cancel…` footer directly under the options, nothing but blank rows
  below it;
- no key and no mouse click, release or wheel reached the pane since the record
  appeared (pointer motion and focus reports do not count) — someone at the
  terminal may be answering it;
- no new PTY and no output between that read and the write. Output alone is
  read again once, then it gives up.

On success it writes exactly one byte — the digit, never Enter — and answers
200 `{"state":"pending","pressedAt":<ms>,"durable":true}`. The record stays
`pending` (with `pressedAt`) until the dialog is gone from the screen, then
resolves. An SSE `approval` event with `phase: "press"` marks the write.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{state:"pending", pressedAt, durable}` | The key is in the pane |
| 400 | `{error:"invalid-prompt-fingerprint"}` | `promptFingerprint` missing or not 32 hex |
| 400 | `{error:"invalid-choice"}` | `choiceKey` missing, not one of `choices`, or `decision` disagrees with it |
| 403 | `{error:"read-only: …"}` | No input grant |
| 409 | `{error:"already-answered"}` | This record was answered from a phone already and is waiting for its dialog to close (`pressedAt` is set). Nothing typed |
| 409 | `{error:"already-resolved", resolvedBy}` | The record already settled — its dialog was answered (anywhere) and has gone. Nothing typed |
| 410 | `{error:"expired", state?}` | The record ended without an answer (turn ended, pane gone, replaced) |
| 409 | `{error:"prompt-changed"}` | The screen is not the dialog you answered (changed, moved, not the active dialog, or a key or click reached the pane since your read). Nothing typed. When the dialog is still up, the record was superseded by a fresh one — re-read `/api/approvals` and confirm again |
| 425 | `{error:"answer-too-soon"}` | Within 1.5 s of the record appearing. Ask again |
| 501 | `{error:"answer-in-terminal", reason}` | Not answerable remotely: no capability header (`reason:"no-capability"`), or the record is not answerable (`reason:"unsupported-shape"`; checked before the body, so a record without a fingerprint is 501, not 400). Answer on the computer |

Without the capability header every answer is 501 `answer-in-terminal`: show
"wmux cannot answer this agent remotely. Open the pane on the computer."

**Declining** (capability `terminal-prompt-decline`, advertised in
`/api/config` as `terminalPromptDecline`):

```http
POST /api/approvals/<id>/decline
X-Wmux-Client-Caps: terminal-prompt-answer, terminal-prompt-decline
Content-Type: application/json

{"promptFingerprint":"<hex>"}
```

The body may be `{}`; `promptFingerprint` is optional (when sent it must be
the record's), and `decision` / `via`, if sent, must be `"deny"` /
`"escape"`. The daemon writes exactly ONE Esc — the dialog's own cancel — and
only when it can PROVE the dialog on screen is the one this record was made
for (see "Every remote key is proved first" above): never "some dialog is
active". It also waits out the same 1.5 s after the record appeared as an
answer (425). The record must have been matched to its transcript call when
it was created — its rows spelled that call's command — else 409
`prompt-unverified`. That includes a matched record the phone cannot answer
Yes/No (a row the TUI cut, no plain `Yes`): decline is then the one way to
cancel it remotely. A card created before any dialog was drawn, or for a
dialog that shows a different command, cannot be declined. It needs the input grant (403
otherwise, checked before and after the body and again right before the
write) and is audit-logged like an answer. On success: 200
`{"state":"pending","pressedAt":<ms>,"via":"escape","durable":true}`; the record
then resolves (with `decision: "deny"`, no `selectedChoiceKey`) once the
dialog is seen gone. Claude Code treats Esc as "No, interrupt": the turn stops
with "Interrupted · What should Claude do instead?".

Every refusal writes nothing and carries `effect: "none"`:

| Status | Body | Meaning |
| --- | --- | --- |
| 409 | `{error:"already-resolved", resolvedBy?, effect}` | The record already settled (answered anywhere, dialog gone) |
| 409 | `{error:"already-answered", effect}` | A phone already answered or declined it; waiting for the dialog to close |
| 409 | `{error:"prompt-changed", effect}` | No active dialog on the pane now, a different one, another call pending, a key/click or a new PTY since the record was created, or a stale `promptFingerprint` |
| 409 | `{error:"prompt-unverified", effect}` | The record was never matched to one transcript call on screen |
| 425 | `{error:"answer-too-soon", effect}` | Within 1.5 s of the record appearing. Ask again |
| 410 | `{error:"expired", state?, effect}` | The record ended without an answer (turn ended, pane gone, replaced) |
| 400 | `{error:"invalid-prompt-fingerprint"}` / `{error:"decision must be 'deny'"}` / `{error:"via must be 'escape'"}` / `{error:"not-a-terminal-prompt"}` | Bad body, or the id is another kind |
| 403 | `{error:"read-only: …"}` | No input grant |
| 404 | `{error:"not-found"}` | Unknown id, or (device) the brain's pane |
| 501 | `{error:"answer-in-terminal"}` | No `terminal-prompt-decline` in `X-Wmux-Client-Caps` |

**Typing cannot answer it.** While the pane has a pending answerable
`terminal_prompt` record (it carries a `promptFingerprint`; answered-and-waiting
included), `POST /api/input` to that pane is refused with 409
`{"error":"terminal-prompt-active","effect":"none"}` and nothing is written — a
digit, Enter, a paste, a notification "Reply", any key sequence. That dialog is
answered only through `POST /api/approvals/<id>` above, or at the computer. An
informational record (no `promptFingerprint`: the dialog could not be bound to
its tool call) does not refuse input: no route can answer it, so typed keys are
the only way to answer it away from the computer. It still raises the pane's
attention and its card, and when the dialog names its tool its `summary` is
the command the screen shows, not the one the hook named.
An ExitPlanMode record (`toolName: "ExitPlanMode"`) refuses input with or
without a `promptFingerprint`: its first row, under the cursor, switches the
session's permission mode. The one exception is the cancel direction: a body
that is exactly one Esc (`\x1b`) or exactly one Ctrl-C (`\x03`) is written as
usual. Esc followed by anything else (an arrow key, Enter) is refused. The check
runs when the request body completes, immediately before the write, so a dialog
that appeared while the body was in flight still refuses it. With a durable
input receipt the refusal journals nothing: a retry with the same
`X-Wmux-Input-Request-ID` is checked again and writes only once the dialog is
gone. Input flows again as soon as the record leaves `pending` (see *It goes
away* below). A native chat send to the pane is refused the same way, under the
chat route's own code: 409 `chat-blocked` with `blockedBy: "terminal"` (see
*Sending* under *Native chat*).

**A key or click in the pane refreshes the record.** Someone at the terminal
moving the selection (↓, ↑, a click) means what your user confirmed may not be
what is selected, so it is never pressed through. Instead, once the input has
been quiet for about 0.6 s (and at most once every 2 s per record), the daemon
re-reads the dialog and, if it is still up, replaces the record: you get

```
event: approval   {"approvalId":"<old>","phase":"supersede","state":"superseded","kind":"terminal_prompt",…}
event: approval   {"approvalId":"<new>","phase":"create","state":"pending","kind":"terminal_prompt",…}
```

and `/api/approvals` lists the new record with a new `id` and a new
`promptFingerprint` (it also encodes the input epoch), answerable 1.5 s after it
appeared. There is no second push. An answer that races the refresh gets 409
`prompt-changed` and triggers the same replacement. A dialog the input
dismissed is not refreshed into an answerable record; one still visible but no
longer bound to the pending call is replaced by an informational record.

**Push.** One push per awaiting episode per pane — a record replaced within the
episode (a late parse, a changed dialog) carries the push over rather than
sending another or losing it. The push is not sent the moment the dialog
appears: the record must still be pending after a 12 s grace
(`TERMINAL_PROMPT_PUSH_GRACE_MS`), so a dialog answered at the desk or gone on
its own never reaches the phone. A record that ends after its push went out is
followed by a retraction under the same collapse id (§7, "Retraction"). It is
always in-app only (`requiresInAppChoice:
true`, no lock-screen buttons, for any client) and carries
`approvalKind: "terminal_prompt"`. The body names the tool and the command;
`risk` is `critical` when the command or the permission rule reads as
destructive (`rm -rf`, `sudo`, …). The outbound webhook (`notifySinks`) never
carries the command.

**The SSE `approval` event** for this kind carries `kind: "terminal_prompt"` and
`risk` when set, and no content (no tool, summary, question or choices): re-read
`/api/approvals`.

**History.** `recentlyResolved` lists a `terminal_prompt` only when a phone
answered or declined it (`pressedAt` set), decided from the record alone —
the same rows for every client. A record the daemon replaced before anyone
pressed (every key in the pane and every late parse mints one) and a card
that expired when its dialog closed are not answers anyone gave from a phone,
and are not listed. A row may carry no `question` (an older client is never
shown it; a record declined without Yes/No choices has none): render
`toolName — summary` then, never "no question".

**Answered in the pane** (client capability `desk-answers`, in
`X-Wmux-Client-Caps` alongside any others). Such a client's
`recentlyResolved` also lists a `terminal_prompt` answered by input typed
into the pane (`settledBy: "desk"`, state `expired`): from the desktop, the
web terminal, or another agent's key send; not an answer sent through
`/api/approvals` or wmux's own text send. It says where the answer was typed,
not who typed it. Every
`terminal_prompt` it is shown carries, when known:

- `selectedChoiceKey` — the option's digit (on a desk answer, only for this
  client);
- `choiceLabel` — the option's label as the dialog drew it (agent-authored,
  ≤200 chars + `…`; render as text, display only);
- `choiceScope` — `once`, `session`, `rule` (a saved permission rule), `mode`
  (the permission mode switched) or `deny`, read from the label's measured
  wording; absent when the wording is not one of those;
- `savedRule` — with `choiceScope: "rule"`: the rule saved (`Bash(npm test:*)`,
  from Claude's own offer for the bound call, else, when Claude offered none,
  the label's words); may be absent. A rule Claude holds for the session only
  reads `choiceScope: "session"`, with no `savedRule`.

A desk answer names an option only when the daemon can prove it: one lone
digit or Enter, with the pane's output unchanged and no other key since the
dialog was read; Esc gives `choiceScope: "deny"` with no option. Otherwise
the row has `settledBy: "desk"` and nothing else: render "answered in the
terminal", never a guessed option. A client without `desk-answers` gets the same rows and
fields as before.

**It goes away** when the dialog is answered (a key in the pane, from anyone),
when the daemon sees the dialog gone from the screen, when the turn ends, the
session restarts or the pane closes, and on a daemon restart. The card of a
subagent that still runs when the lead's turn ends stays. After the screen
check releases a pane, the same dialog is not raised again from the screen
detector for 30 s; a different dialog, or the PermissionRequest hook, still is.

**Awaiting state.** A pane at `awaiting_input` is also released when the daemon
sees its dialog gone from the screen on two reads in a row — an answer typed in
Terminal in a shape the key check does not recognise no longer leaves the pane
"needs you" for the rest of the turn.

### `risk` — a hint, not a gate

`risk: 'critical'` is set at creation when the question or an option label
matches the daemon's destructive-action patterns (the same list that raises the
`critical` attention signal: `rm -rf`, `git push --force`, `DROP TABLE`,
`terraform destroy`, …). For a tool permission a chat-v2 conversation asks for,
the whole request is matched, also past the end of `summary`. It is also carried on the `approval` SSE payload, so a
client can pick its alert style without waiting for the round trip.

Use it to **step up**: Face ID, a second tap, a louder colour. Never to step
down or to withhold. The patterns are regexes over agent-authored prose — they
miss an `rm -rf` described in words, and they fire on a question *about*
dropping a table. A misclassification must never cost a human the ability to
answer the prompt in front of them, and `POST /api/approvals/<id>` behaves
identically either way.

Absence means "no pattern matched", **not** "safe". Only `'critical'` is emitted
today; ignore any other value rather than guessing at it. Additive — a client
that has never heard of the field is unaffected.

### This route works on a read-only server

Deliberately, and it widens nothing else. `--allow-input` grants arbitrary bytes
to any pane at any time; this grants one answer to one request the **daemon**
raised. The caller sends a decision, never bytes: the daemon picks the keystroke
from its own per-agent map and re-reads the pane to confirm the prompt is still
there before writing.

### Responses

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{state, durable}` | Answered. `durable: false` means the keystroke landed but the record did not survive — the answer is real, the history will not show it. Do **not** retry |
| 400 | `{error: 'invalid-choice-key'}` | A supplied choice key is malformed or was attached to `deny`. Nothing is sent |
| 409 | `{error: 'already-resolved', resolvedBy}` | Another surface won. `resolvedBy` names it (`operator`, or `device <name> (<id>)`) |
| 409 | `{error: 'prompt-changed'}` | The question is on screen but its options do not all read back, or it is not the dialog that is up, or the pane took a key, a click or a new PTY between the daemon's screen read and its write (or kept drawing through two reads). Nothing typed; still pending — ask again |
| 410 | `{error: 'expired' \| 'prompt-gone', state?}` | The request outlived its usefulness, or its question left the screen (including a different dialog in its place). Stop showing it |
| 422 | `{error: 'invalid-choice-key'}` | The `choiceKey` does not belong to this request's choices, or the option is not visible on screen; or an approve without `choiceKey` on a request whose `choices` do not start with key `1`. The request is still pending — retry with a valid key or omit `choiceKey` |
| 501 | `{error: 'unsupported-agent', reason: 'unsupported-agent'}` | No keystroke map for this agent. Still answerable at the desktop — do not expire it locally |
| 501 | `{error: 'answer-in-terminal', reason: 'needs-v2'}` | A multi-select or multi-question `AskUserQuestion`: one key cannot answer it, so nothing was typed. Still pending — answer it with a `decision-v2` `/answer` when the record carries a `form` (see "Claude AskUserQuestion" under Decision forms), at the desktop, or deny |
| 409 | `{error: 'already-answered'}` | A `decision-v2` answer to this `AskUserQuestion` has started typing its keys. Nothing typed; re-read the list |
| 501 | `{error: 'answer-in-terminal', reason: 'unsupported-shape' \| 'screen-unreadable'}` | The request carries no question text or no choices, so its dialog cannot be identified on screen (`unsupported-shape`), or the daemon cannot read the pane together with its state (`screen-unreadable`). Nothing typed; still pending — answer it at the desktop |
| 404 | `{error: 'not-found'}` | No such request |

#### The 501 `reason`

Every 501 from `POST /api/approvals/:id` carries a one-line `reason` next to
its `error`. Status codes and `error` values are unchanged, so a client that
ignores `reason` behaves exactly as before; one that reads it can say why.

| `reason` | Emitted when |
| --- | --- |
| `no-capability` | The caller cannot answer this kind remotely: no `terminal-prompt-answer` capability header, or an automated resolver |
| `unsupported-shape` | The dialog was not bound and parsed whole (no fingerprint or choices), or an `AskUserQuestion` request carries no question text or choices to identify it by, or its question is drawn in a dialog the daemon does not know |
| `needs-v2` | The prompt needs more than one keystroke (multi-select, several questions) |
| `unsupported-agent` | No keystroke map for this agent |
| `screen-unreadable` | The daemon cannot read the pane together with its state, so it cannot prove where a key would land |
| `secret-input` | Reserved — no route emits it yet |

Treat an unknown `reason` like a missing one: the set may grow.

Only the Claude Code family (`claude`, `openclaude`) is mapped today.

**Every key is proven first — approve, `choiceKey` and deny alike.** Before
writing, the daemon reads the pane and requires the request's OWN dialog: the
question row, each option row in key order, and Claude's `Type something`
(from 2.1.339 `Type something else`) row below them. It reads the pane's state
(output, key input, PTY) at that moment and checks it again, synchronously,
right before the write. A request whose question has gone (Esc sends no hook,
so a card can outlive its question) is never pressed into whatever dialog came
next: it answers 410 and expires. Anything short of the proof answers 409 or
501 and types nothing. Deny needs less of the picker, since Esc picks no
option: a row under the key hint or a cell the daemon could not see does not
stop it, as long as the request's whole question and its options are the last
ones on the screen with the key hint close under them. Approve sends `1` (the first offered option), deny
sends ESC. Neither is followed by a carriage return: on a select, the digit
both moves and confirms, and a stray CR would press whatever the TUI renders
next.

**Per-option press via `choiceKey`:** when `choices` is present on the request,
a client can send `choiceKey` to select a specific option rather than always
picking the first. The daemon sends exactly that digit — no CR. This removes the
"blind first option" limitation for clients that render the choice list.

### Lifecycle you must reflect

- One pending request per pane. A re-prompt **supersedes** the old one.
- The pane finishing (`agent.stop`), starting a new session, or dying expires it.
- A daemon restart invalidates everything pending — a recovered pane is a new
  process, and a remembered approval must never type into it.

Fetch `/api/approvals` on connect and on any `approval` event; the SSE is a
nudge, not the source of truth.

### Decision forms (v2)

An additive wire for decisions one key cannot answer (a plan's feedback, a
multi-select, an agent's own permission request). `protocolVersion` does not
change: it is negotiated with a capability, and a client that declares none of
the new tokens reads exactly the bytes it read before.

**Capabilities.** `X-Wmux-Client-Caps` gains `decision-v2` (understands `form`
records and answers them through `/answer`), `chat-cancel` (shows
`capabilities.cancel` and `chat.turn` for `POST /api/sessions/<id>/chat/cancel`;
see Chat cancel) and `chat-queue` (a send carrying it may be held by the
daemon queue; see Chat queue). Keep sending
`terminal-prompt-answer` and `terminal-prompt-decline`; they still govern the
v1 paths.

**`/api/config`.** Next to `terminalPromptDetail` / `terminalPromptDecline`
(so only when approvals are wired):

| Key | Meaning |
| --- | --- |
| `decisionForms` | The form kinds this daemon produces now: any of `permission`, `plan`, `questions`. `plan` and `questions` (Claude's `AskUserQuestion`; see below) while the daemon's `phoneDecisions.stepwise` switch is on (see Plan dialog); `permission` and `questions` (agent-native, OpenCode; see below) while `phoneDecisions.native` is on. Offer a v2 answer only for a kind listed here, and only for a record that carries a `form` |
| `chatCancel` | Whether this caller may use `POST /api/sessions/<id>/chat/cancel`: the server runs with `--allow-transcript`, the caller has the input grant, and the chat bridge is wired |
| `chatCancelOutcome` | `true` when `chatCancel` is true and the cancel receipt store loaded; omitted otherwise (never `false`). Advertises `cancel` on the cancel answer, the cancel receipt route and SSE `chat.cancel` (see Chat cancel outcome) |
| `chatQueue` | Whether this caller's `chat-queue` sends are held by the daemon queue, and `DELETE …/chat/queue/<clientMessageId>` is open to it: the same condition as `chatSend`, plus a queue that loaded |
| `chatSteer` | `true` when `chatQueue` is true and the daemon has steer: a send may carry `deliver`, and `PATCH …/chat/queue/<clientMessageId>` is open (see Chat queue, Steer); omitted otherwise (never `false`) |

**Advertised = accepted.** The chat write keys (`chatSend`, `chatLaunch`,
`chatQueue`, `chatSteer`, `chatCancel`, `chatCancelOutcome`) are computed from the same
caller gates their routes (`POST …/chat/messages`, `…/chat/launch`,
`…/chat/cancel`, `DELETE` and `PATCH …/chat/queue/<id>`) check before they look at the
pane: `--allow-transcript`, then the input grant, plus a wired chat bridge.
The keys are a snapshot taken when `/api/config` is read: a caller that saw a
key is not refused that write with 403 for the grants it held then, or 503
for a missing bridge. Still possible per request: a grant that changed since
(the re-authorization during the request answers 401 `authorization-expired`,
or 403 read-only "Input permission changed"), and the per-pane and per-turn
answers (404, and the refusals such as 409 `turn-already-interrupted`).
Reading a cancel receipt needs none of these keys (see Chat cancel outcome).

**The record.** For a `decision-v2` caller, a record that can still be
answered may carry:

```json
{
  "form": {
    "v": 1,
    "kind": "permission" | "plan" | "questions",
    "questions": [{ "id": "q0", "header": "…", "text": "…", "multiSelect": false,
                    "allowOther": true, "options": [{ "key": "1", "label": "…" }] }],
    "actions": [{ "id": "approve", "label": "…" }, { "id": "feedback", "label": "…", "needsText": true }]
  },
  "formFingerprint": "<32 hex>",
  "step": { "index": 2, "total": 5, "status": "running" | "partial" | "done" }
}
```

Every string inside `form` is agent-authored: render it as text. Options that
would widen what the agent may do without asking again (a lasting rule,
auto/bypass modes, "always") are never offered as `actions`. The SSE
`approval` event does **not** carry the form — it stays a content-free nudge
in the shared replay window; read the form from `/api/approvals`.

**Agent-native decisions.** Some agents hold a permission request on their own
server (OpenCode, Codex). The daemon answers those through that server, never
by typing into the pane. To a client without `decision-v2`, such a permission
is a `terminal_prompt` whose `choices` are exactly
`[{"key":"1","label":"Yes"},{"key":"2","label":"No"}]` and whose
`promptFingerprint` is the form's, so the v1 answer path works unchanged. Its
200 is `{state: 'resolved', durable}` with **no** `pressedAt` (nothing was
typed). It has no `hasDetail`, and `/detail` is 404 for it. `/decline`
rejects it through the agent's server — no Esc — and answers
`via: 'native'`; a native question (`awaiting_input`) can be declined too, and
a `decision-v2` caller may decline one without `terminal-prompt-decline`. Raw
`POST /api/input` to its pane is not refused with `terminal-prompt-active`.
Every native decision needs the input grant, on every route (403 otherwise).
Only a phone or browser can answer one: the desktop answers it in the agent's
own terminal.

A native **question** with one single-select question keeps its `choices`
(when every option key is a 1–2 digit number) and is answered like an
`AskUserQuestion`: `{decision: 'approve', choiceKey}` from any client, no
capability header needed; `deny` rejects it. Several questions or a
multi-select carry no choices; approve answers 501 `needs-v2`.

Extra outcomes on the v1 route and `/decline` for a native decision:

| Status | Body | Meaning |
| --- | --- | --- |
| 503 | `{error: 'agent-unavailable', effect: 'none'}` | The agent's server could not be reached. Nothing was delivered; retry |
| 409 | `{error: 'answer-uncertain', effect: 'uncertain'}` | The agent's server did not confirm within 10 s. The answer may have landed; the card stays up until the agent settles it. Do not retry blindly — re-read the list |

A card for a native request that was answered or went away is not raised
again for that request. With the daemon's `phoneDecisions.native` switch off,
a native decision is an informational card (no `choices`, no `form`): it
cannot be answered or declined from a phone even after the switch is turned
back on, and it still never blocks typing into its pane.

#### Codex approvals

A Codex pane that wmux launched with a relay (`POST /api/sessions
{agentLaunch}` or chat launch) talks to Codex's account server through that
per-pane relay. The relay turns Codex's command approvals
(`item/commandExecution/requestApproval`) into native permission decisions
(`agent: 'codex'`, `kind: 'terminal_prompt'`): `question` is Codex's `reason`
(else `Run this command?`), `summary` the command, `toolName` `command`.

- **Yes** is Codex's `accept`. **No** (`choiceKey` `2`, or `/decline`) is
  Codex's `cancel`: the same answer as Esc in the Codex TUI, and like Esc it
  **interrupts the whole turn**. The v1 `choices` stay exactly `Yes` / `No`;
  the `decision-v2` form's deny action is labelled `No, stop the turn`. Say so
  on the No button either way.
- Only a request that lists its own `availableDecisions`, including both
  `accept` and `cancel`, becomes a decision. Choices that grant lasting permission
  (`acceptForSession`, `acceptWithExecpolicyAmendment`) are never offered.
  File changes (`item/fileChange/requestApproval`) stay in the terminal: the
  request carries neither the files nor the diff. MCP elicitation,
  `requestUserInput` and other Codex requests stay there too: no card.
- One card per prompt: the question-less card Codex's `PermissionRequest` hook
  raises on that pane is replaced by the decision, and not raised again while
  the decision is pending.
- The request must belong to a thread this pane started, resumed or forked.
  Another pane subscribed to the same thread gets no card for it.
- The Codex overlay in the pane closes by itself once the phone answers. The
  answer is final (200) only once Codex's server reports the request resolved
  after it. If that does not happen within 5 s (the request was answered
  elsewhere at the same moment, the connection dropped), the answer is 409
  `answer-uncertain` and the card expires: re-read the pane.
- A daemon restart expires every pending Codex decision.
- The card expires when the request is answered anywhere else (the Codex TUI,
  another client), when its turn ends, or when the pane's relay goes away
  (for example the account server restarted). A phone answer after that is
  410 `prompt-gone` / `expired`.
- A Codex started by typing `codex` in a shell (no relay) produces no native
  decision; its prompts are answered in the terminal as before.

#### `POST /api/approvals/<id>/answer`

Requires `decision-v2` (else 501 `no-capability`) and the input grant (403),
re-checked after the body and immediately before the answer takes effect. The
orchestrator brain's pane is a 404 for a device. Body — unknown fields are 400:

```json
{ "formFingerprint": "<32 hex>", "clientAnswerId": "<16-128 of [A-Za-z0-9-]>",
  "action": "<actions[].id>",
  "answers": [{ "questionId": "q0", "keys": ["1", "3"], "other": "text" }],
  "text": "feedback text" }
```

At least one of `action` / `answers`. `text` and `other` refuse every C0
control character (newline included — it would submit a dialog field early),
DEL, every C1 control (U+0080–U+009F), U+2028 / U+2029, whitespace-only text,
and more than 2,000 UTF-16 units. The daemon never stores the text itself.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{state, effect: 'complete', durable}` | Done |
| 202 | `{state: 'pending', replayed: true}` | The same `clientAnswerId` is still running — poll the receipt |
| 400 | `{error: 'invalid-body' \| 'invalid-text' \| 'invalid-choice' \| 'invalid-prompt-fingerprint', reason?}` | Nothing happened. `invalid-text` carries `reason`: `too-wide` (over 2,000 UTF-16 units, or wider than the field the pane can show), `matches-placeholder` (reads as the free-text row's placeholder) or `unsafe-text` (a control character, whitespace only, or a start that reads as a checkbox) |
| 401 | `{error: 'authorization-expired'}` | |
| 403 | read-only | No input grant |
| 404 | `{error: 'not-found'}` | No such request (or a brain pane) |
| 409 | `{error: 'already-resolved' \| 'already-answered' \| 'prompt-changed', effect: 'none' \| 'partial', step?}` | Someone else answered, or the screen moved (`partial`: some keys of a stepwise answer were typed; the record stays pending and answers `already-answered` from then on) |
| 409 | `{error: 'answer-id-reused', effect: 'none'}` | This `clientAnswerId` was used for another body |
| 409 | `{error: 'answer-uncertain', effect: 'uncertain'}` | It was running when the daemon stopped, the agent's server did not confirm it in time, or (a Claude question) the screen did not confirm it; it may or may not have landed and is never re-run. Its receipt reads `state: 'uncertain'` |
| 410 | `{error: 'expired' \| 'prompt-gone', effect: 'none'}` | The request is gone (an agent that no longer holds it included) |
| 425 | `{error: 'answer-too-soon', effect: 'none'}` | Within 1.5 s of the request appearing |
| 429 | `{error: 'answer-receipts-full', effect: 'none'}` | 512 live receipts for this caller |
| 501 | `{error: 'answer-in-terminal', reason}` | `reason` as for the v1 route. `unsupported-shape` for every record whose form kind is not in `decisionForms` |
| 500 | `{error: 'internal-error' \| 'approvals unavailable'}` | Retry |
| 503 | `{error: 'authorization-unconfirmed' \| 'agent-unavailable' \| 'approvals unavailable' \| 'answer-receipts-unavailable'}` | Retry |

A final response is kept for 24 hours under `(caller, clientAnswerId)`: the
same id and body again returns it with `replayed: true` — even after the
request has left `/api/approvals` (the receipt is looked up before the
request). Not kept, so a retry with the same id is checked afresh: 401, 403,
425, 500, 503, and 409 `already-answered` (another answer was in flight).
Everything else is final, including 409 `answer-uncertain`. A 400 is never
journaled (the body is refused before the receipt), and neither is a 404 for a
request that no longer exists when there is no receipt for it.

#### Plan dialog (`form.kind: 'plan'`)

Claude Code's ExitPlanMode dialog ("Would you like to proceed?") is a
`terminal_prompt` record with `toolName: 'ExitPlanMode'` and a `summary` taken
from the plan's first line. It never carries `choices`: a client without
`decision-v2` shows it as an informational card, and `/decline` (one Esc)
rejects the plan exactly as Esc at the terminal does — Claude ends the turn and
stays in plan mode.

For a `decision-v2` caller the pending record also carries `question` (the
dialog's own sentence), `hasDetail: true` when the transcript grant is on
(`GET /api/approvals/<id>/detail` returns the whole plan as `command`; for a
plan, `decision-v2` alone opens it), and:

```json
{ "form": { "v": 1, "kind": "plan", "actions": [
    { "id": "approve-manual", "label": "Yes, manually approve edits" },
    { "id": "feedback", "label": "Tell Claude what to change", "needsText": true } ] },
  "formFingerprint": "<32 hex>" }
```

Labels are the dialog's own, read off the screen. The rows that switch the
session's permission mode ("Yes, and use auto mode") are never actions, and a
dialog that offers bypass permissions (Claude started with
`--allow-dangerously-skip-permissions`) gets no form at all. In a narrow pane
the dialog's hint may take two rows and its key row three. The plan is the text
of Claude's plan file, which is also what the dialog shows.

- `{action: 'approve-manual'}` — one key, the row's own number. 200
  `{state: 'pending', effect: 'complete'}`; the record resolves when the dialog
  closes, like a v1 answer. No `text`.
- `{action: 'feedback', text?}` — rejects the plan with the text, and Claude
  plans again (a new record). The daemon types the row's number, the text as
  one bracketed paste, checks the text is echoed in the field, then Enter.
  Without `text` it rejects the plan with no feedback. 200
  `{state: 'resolved', effect: 'complete'}`. The text must fit the field the
  pane can show whole: at most `(cols - 12) × (rows - 14)` columns (a wide
  character counts two), capped at 2,000. A longer one is 400
  `invalid-text` with nothing typed.

Once a feedback answer has typed its first key, the record carries `step` and
no longer carries `form`. A key typed at the terminal meanwhile (or a screen
that does not show what the last key should have drawn in time) stops it:
409 `{error: 'prompt-changed', effect: 'partial', step: {index, total,
status: 'partial'}}`. Whatever stops an answer after its first key — a lost
grant (401/403), the turn ending (410) — the response carries `effect:
'partial'` and `step` too, and its receipt is kept as `partial`. Nothing is
typed to undo it; the record stays pending, answers `already-answered` (to
`/decline` too) and settles when the dialog is answered at the terminal. A key typed at the terminal before the answer (or a
changed dialog) is 409 `prompt-changed` with `effect: 'none'`, and the record
is replaced by a fresh one — re-read the list.

#### Claude AskUserQuestion (`form.kind: 'questions'`)

A Claude Code `AskUserQuestion` stays an `awaiting_input` record, and a client
without `decision-v2` reads exactly the bytes it read before (`choices` for one
single-select question, a 501 `needs-v2` approve otherwise). While the
daemon's `phoneDecisions.stepwise` switch is on, a `decision-v2` caller also
gets the whole prompt as a form:

```json
{ "form": { "v": 1, "kind": "questions",
    "questions": [
      { "id": "q0", "header": "Size", "text": "Which size?", "multiSelect": false,
        "allowOther": true, "options": [{ "key": "1", "label": "Small", "description": "Small size" },
                                        { "key": "2", "label": "Medium", "description": "Medium size" }] },
      { "id": "q1", "header": "Toppings", "text": "Which toppings?", "multiSelect": true,
        "allowOther": true, "options": [{ "key": "1", "label": "Cheese" }, { "key": "2", "label": "Olives" }] } ],
    "actions": [{ "id": "submit", "label": "Submit" }, { "id": "deny", "label": "Cancel" }],
    "otherMaxCells": 66 },
  "formFingerprint": "<32 hex>" }
```

Option keys are the digits Claude draws. An option carries `description` when
Claude draws one under its label (omitted otherwise). `allowOther` is true
wherever Claude adds its "Type something" row: on every question except a
single-select one whose options carry a `preview`. That question carries
`"preview": true` and `"allowOther": false`: Claude draws its option labels
beside a box holding the focused option's preview, with no "Type something"
row, so offer no free-text field for it (an `other` there is 400
`invalid-choice` with nothing typed). Its options keep their `description`,
which Claude does not draw in that layout. `otherMaxCells`
is the widest `other` the pane can take now (`cols - 14` cells, a wide
character counting two); the pane can be resized, so the answer checks the
width again (`invalid-text` / `too-wide`). A prompt the daemon could not
match on screen exactly as written gets no form (more than 4 questions or 8
options on one, a question without a header, two questions whose texts are
the same once spaces are removed, a text, label or description with control
characters, runs of spaces or over the form's length limits): it stays the
card above.

The daemon reads the picker as Claude draws it: each option by its whole
label then its whole description (a long label wraps onto the next row), the
"Type something" row last, and under the picker's bottom rule only Claude's
`Chat about this` row and its key hint. Claude Code 2.1.339 and later draw the
dialog under an `Ask` header with a blank row in place of that rule and no
chat row; it is read as strictly. It cuts a header past 24 columns in the tab
bar (`A rather long header fo…`): such a tab counts for the header it starts,
if the review has room for the whole one, and in a narrow pane the review puts
each answer under its header. A `preview: true` question is read
from the left column only (every row from option 1 to the bottom rule cut at
the preview box's column, a wide character counting two): each option by its
whole label, no free-text row. A picker drawn any other way (a label
cut short, another menu or an input prompt under it) is not the question the
form describes: the answer is 409 `prompt-changed` with nothing typed. When
the question's text is on screen but the dialog around it is none the daemon
knows, on two looks, the answer is 501 `answer-in-terminal` /
`unsupported-shape` with nothing typed: sent again it would fail the same way,
so offer the terminal. The record stays pending.

- `{answers: [...]}` (no `action`, or `submit`) — one entry per question, as for
  OpenCode questions: the chosen `keys`, plus `other` for typed text; a
  single-select question takes exactly one of them. The daemon types the
  answer into the picker as Claude Code 2.1.283 was measured to take it, and
  as checked live on 2.1.288: a single-select option's digit; a
  multi-select's option digits (each toggles its box), then `↓` onto the
  in-question Submit row (labelled `Next` when another question follows) and
  Enter (2.1.339 and later answer one multi-select question at once there,
  with no review); on a `preview: true` question (measured on 2.1.311, where a
  digit only moves the cursor) the option's digit, then Enter, or Enter alone
  for option 1; typed text as
  the "Type something" row's digit, `↓` onto it where needed, one bracketed
  paste and Enter / `↓`. Several questions end on Claude's review screen,
  where the daemon checks that every question (from 2.1.339 its header) lists
  exactly the answer given before it presses `1` (Submit answers). Every key
  waits until the screen shows what the key before it should have drawn.
- `other` must fit one row of the pane: at most `cols - 14` columns (a wide
  character counts two), else 400 `{error: 'invalid-text', reason:
  'too-wide'}` with nothing typed. An `other` that reads "Type something" or
  "Type something else" once spaces are removed (it could not be told apart
  from the empty row) is `reason: 'matches-placeholder'`; one that starts like
  a checkbox (`[ ] `,
  `[✔] `) is `reason: 'unsafe-text'`.
- `{action: 'deny'}` — Cancel: one Esc, as a v1 deny. 200 `{state:
  'resolved'}`.
- The picker must be untouched when the answer starts: the first question, no
  tab answered, the cursor on option 1, nothing ticked, no typed text. Anything
  else is 409 `prompt-changed` with `effect: 'none'` and nothing typed; a
  question no longer on screen is 410 `prompt-gone`. A pane too short for
  the whole picker (one the phone sized to its own view) is still read while
  its question and every option row are on screen: with the tab bar scrolled
  off, for a single single-select question only. Once Claude scrolls the
  option list itself (`↓` before a row) the answer is 409 `prompt-changed`
  and the record stays pending; a taller view (about 17 rows at 44 columns
  for two options) makes it answerable again. In a session named with
  `/rename`, Claude draws the name in a rule under the picker's hint
  (`───…─ <name> ─`); that row, exactly as wide as the picker's own rules, is
  not part of the picker.
- A question dismissed with Esc at the computer sends Claude Code no hook;
  its record expires (`prompt-gone`) a couple of seconds later, once the
  screen shows Claude's "User declined to answer questions", the question
  gone and no picker up.
- 200 `{state: 'resolved', effect: 'complete'}` only once the screen confirms
  the answer: this prompt's picker is gone and a new "User answered Claude's
  questions" block lists every question with exactly the answer given. When every key
  was typed but the screen does not confirm it within 5 s, the answer is 409
  `{error: 'answer-uncertain', effect: 'uncertain'}`: it may or may not have
  landed as given. Its receipt reads `state: 'uncertain'`. The record stays
  pending with `step.status: 'partial'` and no `decision`, answers
  `already-answered` from then on, and the pane stays blocked on the
  question. Claude's own report that the question was answered, listing
  exactly these answers, resolves it as this answer; anything else that ends
  it (a report of other answers or of none, the question dismissed at the
  terminal, the turn over, the pane gone, a daemon restart) expires it. The
  new block counts only below the rows that were above the picker when the
  last key was typed, so an older block for the same question is never taken
  for it. A record that Claude's next dialog replaced, or that
  was settled, while the daemon was still confirming the answer keeps that
  state, and the 200 carries it.
- Once the first key is typed the record carries `step` and no `form`, and a
  v1 approve or deny on it is 409 `already-answered`. A key typed at the
  terminal meanwhile, a screen that does not show what the last key should
  have drawn (a review that lists another answer included: it says nothing
  was submitted, so it stops the answer `partial` at once rather than
  `answer-uncertain`), a lost grant or the turn ending stops the answer, as
  for the plan dialog's feedback: the
  response carries `effect: 'partial'` and `step` (409 `prompt-changed`, or
  the status of what stopped it), nothing is typed to undo it, and the rest is
  answered at the terminal. While keys are still being typed, a newer
  question or permission gate on the pane does not replace the record: it is
  replaced only if the answer stops. An answer that would take more than 40
  keys is 501 `unsupported-shape` before any key.

#### OpenCode permissions and questions

With the wmux OpenCode TUI plugin that lists decisions (it advertises
`decisions` in its actions; `wmux.js` 0.3.0 signals them), each pending
OpenCode permission and question is its own agent-native record under the
pane. A pane can hold several at once; answering one never touches another.

- **Which requests.** The ones the desktop TUI draws on the session it shows:
  that session's own requests and its direct sub-agents'. A request the TUI
  would not draw (a sub-agent's sub-agent, or any request while the TUI shows
  a sub-agent's own session) gets no record. A record stays up when the TUI
  switches to another session: the answer goes to the request's own session,
  whatever the TUI shows, and the pane reads `awaiting_input` while a
  sub-agent's request is pending.
- **Permission.** `form.kind: 'permission'`, actions `approve` (OpenCode's
  "Allow once") and `deny` ("Reject"). OpenCode's "Allow always" is never
  offered and the plugin refuses it. A shipped phone sees the plain Yes/No
  `terminal_prompt` described above; `question` is `Allow <permission>?`,
  `toolName` the permission, `summary` its patterns (the command).
- **Question.** `form.kind: 'questions'`, one entry per OpenCode question with
  numbered option keys, `multiSelect` from `multiple` and `allowOther` from
  `custom` (on unless the agent turned it off). Answer with `answers` covering
  every question (no `action`, or `submit`): the chosen `keys`, plus `other`
  for a typed answer where `allowOther` is true; a single-select question takes
  exactly one of them. `action: 'deny'` dismisses the whole question. `text`
  is refused (400 `invalid-choice`), as is anything that does not fit the form.
  A request too large to show whole (more than 8 questions or 16 options, an
  option label over 200 characters, a long command) gets no form: it stays the
  informational card below.
- **Stale.** A request that now asks something else than the card showed is a
  new card (new fingerprint); an answer to the old one is refused (409
  `prompt-changed`, or `already-resolved` once it was replaced).
- **Gone.** An answer in the terminal first, or a request OpenCode no longer
  holds, expires the record (410 for a late answer). The daemon re-reads the
  plugin when OpenCode reports an answer and on `GET /api/approvals`, so a
  record can appear or leave shortly after the list that triggered it (SSE
  carries the change).
- **Older plugin.** A plugin without `decisions` keeps today's informational
  card (501 `unsupported-agent`).

#### `GET /api/approvals/<id>/answer/<clientAnswerId>`

The caller's own receipt (another device's is a 404):
`{clientAnswerId, approvalId, state: 'inFlight' | 'done' | 'partial' | 'refused' | 'uncertain', effect?, status?, result?}`,
where `status` / `result` are the stored final response.

### Chat cancel

`POST /api/sessions/<id>/chat/cancel` writes one Esc into a running Claude or
Codex turn, or asks the OpenCode plugin to abort one (see OpenCode below). The chat object's `capabilities.cancel` is passed through only to
a caller that sends the `chat-cancel` capability; every other client keeps
`cancel: false`. The route itself does not require the capability.

Body `{agentSessionId, clientCancelId, turnId?, historyEpoch?}`; it is gated
like a send. 202 `{result:"sent", turnId, clientCancelId,
effect:"interrupt-requested"}` means one Esc was written; whether the agent
stopped shows later on `chat.turn`. `turnId` and `historyEpoch` are either
omitted or non-empty; an empty string is 400 `invalid-chat-request`. A repeat
with the same `clientCancelId` and body replays the first answer with
`replayed:true`: 200 for a sent Esc, and the original status for a failure
(500 `cancel-failed` with `effect:"uncertain"` when the write may or may not
have landed). Refusals are 409 `turn-not-running` `{turn}`, `prompt-active`
`{by, approvalId?}`, `session-changed`, `chat-busy`, `cancel-cooldown`
`{retryAfterMs}`, `turn-already-interrupted` `{turnId}` or
`cancel-id-conflict`; 422 `cancel-unsupported`; 404 `pane-not-found`; 507
`message-history-full` when the receipt store is full. The
daemon writes the Esc only on positive evidence that the agent is working
right now. That means either its working row on screen (Claude's spinner row
with its counter, Codex's `esc to interrupt` row) or its running spinner in
the window title, refreshed within the last 3 seconds (Claude `◐`/`◑`, Codex
a braille frame). The title is what remains while answer text streams. A
turn that has just ended is refused as `turn-not-running`, even while its
row is still drawn. That covers a recorded end or interrupt in the
transcript, an idle title the agent set during the turn (Claude `✳`, Codex
without a spinner), and Claude's Stop-hook row. A refused cancel stores no
receipt, so the same `clientCancelId` may be retried.

**Cancel and Claude's own queue.** A send made without `chat-queue` during a
running Claude turn goes into Claude's composer queue (`queued:true`). A cancel
of that turn does not bring the message back into the composer: measured with
Claude Code 2.1.283, the Esc interrupts the turn and Claude immediately runs
the queued message as the next turn, so its receipt (`submitted`,
`queued:true`) stays accurate and the cancel answer carries no warning. This
is the agent's behavior, not a wmux guarantee; read the outcome from `/turns`.
A second such send in the same turn was refused with `chat-busy`, so a phone
has at most one message in Claude's queue per turn.

**OpenCode.** An OpenCode chat has no Esc: the cancel asks the wmux plugin
inside the running TUI to abort the selected session. `capabilities.cancel`
is true only when the plugin advertises `abort` and answers reads; an older
plugin keeps `cancel:false` and the route answers 422 `cancel-unsupported`.
The plugin repeats the session and history checks a send makes, so a
switched session is 409 `session-changed`. `chat.turn` comes from the plugin:
its `id` is fixed when the session goes from idle to running (a prompt
accepted, or the TUI seen busy) and is kept until the session is complete;
messages arriving mid-turn do not change it. `startedAt` is when the plugin
saw the turn start, and is absent before the first turn. The plugin aborts
only while the TUI is busy. The agent's own permission or question request
is 409 `prompt-active` (`by:"terminal"`, or `by:"approval"` with its
`approvalId` when the daemon holds a record for it). Any other dialog the
user opened in the TUI (a picker or palette) does not hold the abort and
changes neither `agentStatus`, `blocked` nor `chat.turn`; only a send made
while it is open is refused as `chat-blocked`. Between an accepted send and
the TUI going busy there is nothing to abort yet: that answers 409
`cancel-cooldown` with a short `retryAfterMs`, and a retry after it reaches
the same turn. The Esc once-per-turn latch and cooldown do not apply: an
abort of a turn that has already ended is simply `turn-not-running`. When
the abort request left but its answer was lost, the result is 500
`cancel-failed` with `effect:"uncertain"`, as for a Claude/Codex write.

### Chat cancel outcome

On a daemon that advertises `chatCancelOutcome`, a cancel also reports what
happened after the write, keyed by the same owner-bound `clientCancelId`.
Shared types: `src/shared/phoneChatCancelOutcome.ts`.

**Who may cancel.** The daemon has no per-pane owner: control belongs to the
credential, not to whoever started the turn. A cancel is accepted only when
**all** of these hold. Each is checked when the headers arrive, again after
the body, and again immediately before the interrupt is written:

1. the server runs with `--allow-transcript` and `--allow-input`;
2. the caller may input: the operator token, or a paired, unrevoked device
   whose own `grants.input` is true;
3. the pane resolves for the caller (never an orchestrator brain pane, for
   any credential, other than the Moa pane while it is named) and is the
   same incarnation throughout;
4. the re-authenticated caller is the same caller (same credential class; for
   a device, the same device id);
5. `agentSessionId` (and `historyEpoch` and `turnId` when sent) match the
   pane's current conversation and running turn.

"Only the turn I started" is **not** a rule the daemon can enforce: send
receipts do not record which `chat.turn.id` they started. Any caller that may
control the pane may stop its running turn, as at the keyboard.

**The answer.** `POST …/chat/cancel` is unchanged, and its body stays strict.
A 202 also carries the cancel's progress:

```json
"cancel": { "state": "requested", "turnId": "t1:…", "requestedAt": 1758712345123, "at": 1758712345123 }
```

A replay carries the progress **as it is now** (it may already read `ended`),
whatever the replay's status; that includes the replay of a 500
`cancel-failed` (`unknown`, `write-uncertain`). The first 500 itself carries no
`cancel`: read the receipt.

**The receipt.**

```
GET /api/sessions/<id>/chat/cancel/<clientCancelId>
→ 200 {
    "clientCancelId": "…",
    "state": "requested" | "ended" | "not-ended" | "unknown" | "none",
    "turnId": "t1:…",                                   // aimed turn, when known
    "endedAs": "interrupted" | "completed" | "failed" | "unspecified",   // ended only
    "evidence": "native" | "transcript" | "screen",     // ended only
    "reason": "write-uncertain" | "daemon-restart" | "pane-closed" | "session-changed",  // unknown only, when known; open set
    "requestedAt": 1758712345123,                       // absent after a daemon restart
    "at": 1758712349000
  }
→ 404 {error: "pane-not-found"}
→ 403 transcript refusal (as `/turns`)
→ 503 {error: "chat-persist-failed"}   // no receipt store (the key is also omitted)
```

Owner-bound (a device reads only its own cancels) and pane-bound; needs
`--allow-transcript`, not input, so a device whose input grant was withdrawn
still learns what its cancel did. `none` means there is no receipt for this
owner, pane and id: it was never written, or it was refused (a refusal stores
nothing).

**When a receipt can be read.** Reading needs `--allow-transcript` (the
`allowTranscript` key in `/api/config`) and the same owner: the credential
that sent the cancel, i.e. the operator token or that device id. It does not
need the input grant and it is not signalled by `chatCancelOutcome`, which
stays tied to `chatCancel` and so disappears when input is withdrawn. There
is no separate discovery key for receipt reads: remember that you sent a
cancel to a daemon that advertised `chatCancelOutcome` at the time, and read
its receipt by `clientCancelId` afterwards. A daemon without a receipt store
answers 503 `chat-persist-failed`.

| `state` | Meaning | Client |
| --- | --- | --- |
| `requested` | written; the aimed turn has not been seen to end | keep "Stopping…", poll every 2 s or wait for `chat.cancel` |
| `ended` | the aimed turn ended after the write | final. `endedAs: "completed"` means it finished on its own first |
| `not-ended` | still running 15 s after the write | final: it never changes, even if the turn ends later. Do **not** offer Stop again for this turn: a turn gets one interrupt (an Esc or a native stop), so a second cancel aimed at it is refused with 409 `turn-already-interrupted`. Re-read `/turns`. If the same turn is still running, force-interrupt it with `chat/interrupt` (key `chatInterrupt`; **planned, not served yet**: no daemon has this route today). On a daemon that does not advertise `chatInterrupt` (every daemon today) there is no force interrupt: tell the user the turn is still running and keep following `/turns`. A different running turn (a new `chat.turn.id`, started after the write) can be stopped with a new `clientCancelId`. Terminal is only a secondary fallback |
| `unknown` | cannot be known | final; check Terminal |
| `none` | no receipt for this owner, pane and id: never written, refused, expired, or the POST has not reached the daemon yet | not a progress state. If the POST answered, its answer stands (a refusal wrote nothing); otherwise nothing is known to be written. Re-read `/turns` |

What counts as `ended` today (Claude and Codex): the daemon looks at the
pane about once a second for 15 s after the write. Nothing is `ended` while
the aimed `chat.turn` still reads `running`.

**Codex panes with a daemon-owned relay** (phone-created Codex panes on Unix)
stop the turn natively first. The Codex turn the pane's relay stream reports
running is pinned when the cancel arrives. Once every check above has passed
and the receipt is on disk, the daemon sends the app-server's own
`turn/interrupt` for exactly that turn, on a side connection, bounded at 5 s.
Nothing is sent when that turn has already ended or another turn replaced it:
the server holds an interrupt for a finished turn without answering. Only the
pane's own stream reporting `turn/completed` with `status: "interrupted"` for
the pinned turn counts as proof; the request's `{}` answer never does (the
server can answer `{}` for a request it held and then released when some other
turn was interrupted). A turn that ends any other way ends the wait at once.
When no proof arrives, every check (credential, pane, conversation, running
turn, screen) runs again, and the Esc goes out only if the pinned turn is
still the running one. `requestedAt` is the time of the first write, and the
15 s window counts from it; the `chat.cancel` `requested` frame goes out as
soon as the server acknowledges the request. A receipt is never dropped once
the native request may have reached the server: when the Esc is then refused,
the 202 still reads `interrupt-requested` and adds `escRefused` with the
refusal the Esc got (`authorization-expired`, `prompt-active`,
`turn-not-running`, …; fresh answers only, not replays). A native stop counts
as the turn's one interrupt, like an Esc: a later Stop of the same turn, from
the phone or the desktop, is refused as already interrupted. The Codex turn
id never leaves the daemon; the receipt's `turnId` is the `chat.turn.id` as
for the Esc path.

- `evidence: "native"`: the aimed turn is no longer running, the pane's own
  Codex stream reported it `interrupted`, the server acknowledged the native
  request (or the stream proved the stop while waiting for it), and **no Esc
  was written** for this cancel. Only the native path can produce it, so it
  always means a native stop. `endedAs: "interrupted"`.
- Once a fallback Esc was written, the stream is not used as evidence: the
  Codex TUI turns an Esc into the same protocol interrupt, so the stream
  cannot say which write stopped the turn. The Esc path's rules below decide
  (`transcript`, `screen`, or `unknown` when neither proves the end).

- `evidence: "transcript"`: the first record written **after the interrupt**
  is an interrupt or end record. The daemon notes where the transcript stood
  right before the write; an end recorded before that point (an earlier turn
  that a queued prompt merged into the same episode) never counts. An
  interrupt reads `endedAs: "interrupted"`, an end_turn reply or Codex
  `task_complete` reads `completed`.
- `evidence: "screen"`: the aimed turn is no longer running, and an idle title
  the agent set after the write (Claude `✳`, Codex without a spinner) or
  Claude's Stop-hook row is on screen. `endedAs: "unspecified"`. The pane, its
  conversation and the turn are checked again after the screen read.
- The hook stream is not evidence: an interrupt fires no Stop hook.
- `endedAs: "failed"` is not sent yet; `evidence: "native"` only for the
  Codex relay path above.

`unknown` reasons: `write-uncertain` (the write itself may or may not have
landed; from the start), `daemon-restart` (the daemon restarted before an end
was seen), `pane-closed` (the pane closed, is another incarnation or dead, or
was not attached when the window closed), `session-changed` (the pane shows
another conversation). `unknown` **without** a `reason` when the aimed turn's
end cannot be proved: a new prompt or turn start was recorded after the write
before any end, the transcript tail no longer reaches back to the write, or
the turn stopped running with no proof by the 15 s deadline.

**Not served yet.** A Codex pane without a relay (a `codex` typed by hand)
uses the Esc path only. OpenCode: nothing observes the plugin abort yet, so an
OpenCode cancel reads `unknown` (no `reason`) from the start, or `unknown`
(`write-uncertain`) when the abort's answer was lost; `native` evidence from
the plugin's phase is a follow-up.

**Storage.** `chat-cancel-receipts.json` keeps `version: 1`, and
`outcome.effect` keeps its two values. Progress is an optional field next to
`outcome` on each entry: `progress: {state, endedAs?, evidence?, reason?,
at}`. An entry without it reads as `requested` when its outcome is
`interrupt-requested`, and as `unknown` (`write-uncertain`) when it is
`uncertain`. At load, the restart rule that turns a `pending` entry into a
final `uncertain` one also sets `progress` to `unknown` (`daemon-restart`), and
a `requested` progress becomes `unknown` (`daemon-restart`) the same way; the
result is written once, so its `at` does not move on later restarts. An older
daemon reading the file ignores the field. While the write is still in flight
(`pending`, no outcome yet) an entry reads `requested`. A stored `progress` is
normalized on read (`normalizeCancelProgress`) and never makes an entry
invalid: a state outside the union reads `unknown`, fields that do not belong
to the state or fail their check are dropped (`reason` is an open set), and a
malformed `at` falls back to the entry's own time.

**SSE.**

```
event: chat.cancel
data: {"sessionId":"pty-7f3c","clientCancelId":"…","state":"ended","turnId":"t1:…","endedAs":"interrupted","at":1758712349000}
```

On every change, the first `requested` (or the `write-uncertain` `unknown`)
included, and only once the change is on disk (a failed write is retried, not
announced). Live-only (no `id:`, never in the backlog) and sent only to the
cancel's owner among the callers that read the pane's `/turns`. The receipt is
authoritative after a reconnect. The frame carries no `evidence` or `reason`
(`ChatCancelEventFrame`): when it reports a final `state` and you need those,
read the receipt.

### Chat queue

A send that carries the `chat-queue` capability (in `X-Wmux-Client-Caps` on
the send request itself) is held by the daemon while the pane's turn runs, or
while anything is already waiting in the pane's queue (any owner), and typed
after the turn ends. This applies to Claude, Codex and OpenCode alike. Without
the capability a send behaves as before: Claude takes it into its own composer
queue (`queued:true`), the others answer 409 `chat-busy`.

**Semantics.** The daemon queue delivers **after the turn ends**, one item per
ended turn: after a delivery, the next item waits until the turn that
delivery started has been seen running and has ended (for OpenCode, the
plugin's phase leaving and returning to `complete`). A delivery that starts no
visible turn releases the next item after 30 seconds. Claude's own
composer queue instead folds a message into the running turn at a tool
boundary; the daemon queue never does. It is FIFO per pane, and not ordered
against desktop or raw terminal input. A cancel does not clear it. An item
may wait at the head of the queue for 10 minutes while the agent is not
working (idle, or blocked on a dialog); time spent while a turn runs does not
count, so a long turn never expires it. Nothing is retried after a write: an
item that may have been typed ends `uncertain`, never in a state that invites
a resend. A delivered message is typed only into an empty composer: a draft
left there fails the item (`draft-present`) and stays as it was. A screen
without the composer (a dialog, a usage view) holds the item like any other
dialog, and fails it as `blocked` only when its time runs out.

**Send answer.** 202 `{state:"queued", deliver, replayed:false, clientMessageId,
effect:"queued"}` (`deliver` from a daemon with steer; see Steer). A repeat with the same id and body answers 200 with the
item's current `state` (and `reason`), `replayed:true`, also after delivery
started; `effect` is `queued` while it waits, `submitted` once delivered,
`uncertain` for `uncertain`, and `none` otherwise. The same id with another
body, or for another pane, is 409 `message-id-conflict`; two concurrent
requests with one id make one item.
429 `queue-full` when the caller already has 8 waiting items on the pane.

**States and reasons** (closed set):

| `state` | `reason` |
| --- | --- |
| `queued` | — |
| `delivering` | — |
| `delivered` | — |
| `failed` | `draft-present` (text left in the composer), `blocked` (a dialog held it for its whole lifetime), `prompt-active` (an approval held it), `expired`, `delivery-unconfirmed` (nothing was typed, but the daemon could not deliver it) |
| `canceled` | `user`, `daemon-restart`, `authorization-revoked`, `pane-closed`, `session-changed` |
| `uncertain` | `restart-uncertain` (the daemon restarted mid-delivery), `delivery-unconfirmed` (it may have been typed: a paste whose Enter was refused, an OpenCode answer lost after the plugin took the request) |

An `uncertain` item's receipt reads `uncertain` too, and its replay carries
`effect:"uncertain"`: check the transcript before sending it again.

**Why it waits (`holdReason`).** A `queued` item the daemon has tried and held
carries `holdReason`, the hold its last try met (closed set; memory-only like
`preview`, absent after a restart, before the item's first try, and on every
other state). The daemon retries a held item at least every 5 seconds while
anything waits in the queue, and sooner when the agent's status changes or
its transcript grows; the hold is not final, and a later try may meet
another one.

| `holdReason` | The item waits because |
| --- | --- |
| `turn-running` | the turn runs (a `next-turn` item waits for its end) |
| `turn-starting` | the turn the previous delivery started has not been seen yet (30 seconds at most) |
| `busy` | another send is being typed into the pane, or someone is typing in it |
| `cancel-check` | a Stop's check of the prompt Claude put back in its box runs first |
| `approval` | an approval is pending on the pane (the item fails as `prompt-active` if its time runs out) |
| `dialog` | a dialog owns the screen (fails as `blocked`) |
| `no-composer` | the screen shows no composer to type into, such as a usage view (fails as `blocked`) |
| `unavailable` | the agent or its conversation cannot be read right now |
| `retry` | the daemon could not save the item's next state; it tries again shortly |

Unknown values may appear in later daemons: show them as a generic wait.

**Authorization at delivery.** The daemon re-checks the owner right before
the first write and again before Enter: the device must still be paired and
hold input, the server must still run with `--allow-input` and
`--allow-transcript`, and the pane must be the same incarnation. A failure
before the first write cancels the item (`authorization-revoked`); one after
the paste leaves it `uncertain` (`delivery-unconfirmed`). Unpairing a device, withdrawing
its input grant or stopping the server cancels that owner's waiting items at
once (`authorization-revoked`); a daemon shutdown cancels them as
`daemon-restart`. A closed pane cancels its items (`pane-closed`); a new conversation in
the pane cancels them at their turn (`session-changed`).

**Restart.** The prompt text is never written to disk. After a daemon restart
every `queued` item reads `canceled` (`daemon-restart`) and every `delivering`
item `uncertain` (`restart-uncertain`); nothing is delivered.

**`/turns`.** For a `chat-queue` caller on a daemon whose queue loaded, the
chat object carries `queue: [{clientMessageId, state, reason?, deliver?, queuedAt, at,
preview?, holdReason?}]`: the caller's own items on the pane, most recent kept, in enqueue
order. `preview` is the first 80 characters, held in memory only (absent after
a restart). `capabilities.queue` is `true` for a live Claude, Codex or
OpenCode agent, and `capabilities.send` stays `true` while a turn runs. User
rows the daemon typed for this caller carry `clientMessageId` (best effort;
omitted when no row matches). Without the capability the object is unchanged.

**Receipt.** `GET /api/sessions/<id>/chat/messages/<clientMessageId>` adds
`queue: {state, reason?}` for a message that went through the queue, and reads
`state:"queued"` while the item waits.

**`DELETE /api/sessions/<id>/chat/queue/<clientMessageId>`** takes an item
back. Needs the input grant (403 otherwise); only the owner's items are found.

| Status | Body |
| --- | --- |
| 200 | `{state:"canceled", clientMessageId}` — also on a repeat |
| 409 | `already-delivered` `{state}` |
| 409 | `delivery-in-progress` `{state}` |
| 409 | `queue-item-final` `{state, reason}` — `failed` or `uncertain` |
| 404 | `queue-item-not-found` |
| 404 | `pane-not-found` |

A 404 without one of these two `error` values means the route is missing (an
older daemon).

**SSE `chat.queue`.** `{sessionId, clientMessageId, state, reason?, deliver?, holdReason?, at}` on
every state change, and once more (same `state`) when an item switches to
`steer` or a `queued` item's `holdReason` changes (a try held for the same
reason as the last one sends nothing). `delivering` is sent only once the first write
is about to happen; an item the daemon holds back before that never shows
`delivering` then `queued`, and one held back after it (an OpenCode plugin
answering busy) is always sent as `queued` again, with its `holdReason`. Live-only like `chat.blocked` (no `id:`, never replayed),
and only to the item's owner among the pane's `/turns` watchers. `/turns` is
the authoritative state after a reconnect.

#### Steer

Advertised by `/api/config` `chatSteer:true`. Every queue item has a `deliver`
mode, memory-only like `preview` (absent after a restart, when the item is
final anyway):

| `deliver` | When it is typed |
| --- | --- |
| `next-turn` | After the running turn ends, one item per ended turn, as above. The default. On Codex it is submitted with Tab, which Codex queues for the next turn if one started meanwhile; a `!` shell command or a `/` command, which Tab does not submit, keeps Enter |
| `steer` | Claude and Codex: as soon as the pane allows, **during** the running turn. On Claude it goes into Claude's own composer queue, which applies it at the next tool boundary, exactly like a message typed into a running Claude in Terminal. On Codex it is submitted with Enter, which Codex applies to the running turn (codex-cli 0.162.1); a `!` shell command or a `/` command waits for the turn's end instead |

On an OpenCode pane, `steer` behaves as `next-turn`, and the item
reads `deliver:"next-turn"` everywhere (send answer, `/turns`, SSE, the PATCH
answer), so the app can tell that "send now" was not available there.

**Choosing steer at send time.** Add `"deliver":"steer"` to a `chat-queue`
send. When the daemon would hold it (a turn runs, or the pane's queue is not
empty), it is queued as a steer item and the daemon tries it at once; the
answer is the usual 202 `{state:"queued", deliver:"steer", …, effect:"queued"}`
and the delivery shows on SSE `chat.queue` (`delivering`, then `delivered`)
and in `/turns`. When nothing would hold it, it is sent directly, as without
the capability. Omitted `deliver` is `next-turn`.

**Order.** The queue stays FIFO per pane, with one exception: while a Claude
or Codex turn runs, the oldest `steer` item goes ahead of `next-turn` items, of any
owner, that wait for the turn's end. A steer item is not held by them, so a
pane whose queue is blocked by the any-owner rule can be unblocked by
switching your item to steer. When the turn is not running, the head is
delivered first, whatever its mode.

**Same safety as a direct send.** A steer item is typed through the same
guarded paste: bracketed paste, then Enter; only into the agent's empty composer
on screen (a draft there holds it); never while an approval, a dialog or a
screen without the composer is up (it is held, as `queued`, and fails as
`blocked` or `prompt-active` only when its idle lifetime runs out); never while
someone is typing into the pane (held); with the owner re-authorized before the
first write and before Enter; at most once (`delivering` is final for a
retry). A steer item delivered mid-turn opens no new episode: the receipt reads
`submitted` with `queued:true`, and `next-turn` items still wait for the
running turn's end.

**`PATCH /api/sessions/<id>/chat/queue/<clientMessageId>`** with body exactly
`{"deliver":"steer"}` switches a waiting item to steer (the app's "send now"
on a queued bubble) and kicks the queue. Same gates as `DELETE`: the input
grant (403 otherwise), owner-bound (another owner's item is not found). Any
other body is 400 `invalid-chat-request`. There is no switch back.

| Status | Body |
| --- | --- |
| 200 | `{state:"queued", deliver, clientMessageId}`: `deliver:"steer"`, also on a repeat; `deliver:"next-turn"` on OpenCode (unchanged). The delivery itself follows on SSE `chat.queue` |
| 409 | `already-delivered` `{state}` |
| 409 | `delivery-in-progress` `{state}` |
| 409 | `queue-item-final` `{state, reason}`: `canceled`, `failed` or `uncertain` |
| 404 | `queue-item-not-found` |
| 404 | `pane-not-found` |
| 400 | `invalid-chat-request` |

Example, a pane busy with a long turn and another owner's item waiting:

```
POST /api/sessions/web-1/chat/messages   (X-Wmux-Client-Caps: chat-queue)
{ …, "clientMessageId": "1791…-…", "text": "also add a test" }
→ 202 {"state":"queued","deliver":"next-turn","replayed":false,"clientMessageId":"1791…-…","effect":"queued"}

PATCH /api/sessions/web-1/chat/queue/1791…-…
{"deliver":"steer"}
→ 200 {"state":"queued","deliver":"steer","clientMessageId":"1791…-…"}

SSE chat.queue {"sessionId":"web-1","clientMessageId":"1791…-…","state":"queued","deliver":"steer","at":…}
SSE chat.queue {…,"state":"delivering","deliver":"steer",…}
SSE chat.queue {…,"state":"delivered","deliver":"steer",…}
```

---

## 7. Push

Notifications are sealed **on the machine that sends them**, before they reach
the relay the project operates. The relay cannot read them; the Notification
Service Extension decrypts on-device and rewrites the alert.

**One exception, and it is not a notification body.** Live Activity updates
(below) cannot be sealed: a Live Activity push never runs the Notification
Service Extension, so there is no place on-device to decrypt an envelope. Those
carry six plaintext integers — pending approvals, blocked panes, oldest blocked
minutes, and the running/working/idle agent counts — and nothing else. No pane
name, no workspace name, no question text, no preview. "The relay cannot read
them" stays true of every notification **body**; what the relay can read on the
Live Activity route is a set of counters.

**One more plaintext field, and it is a name.** A `start` also carries
`attributes.daemonName` — the daemon's **hostname**, cut to 64 characters — so
the activity has something to call the machine it is reporting on. It reaches
the relay and Apple in the clear, exactly as the counters do. Hostnames are
often a person's name or an employer's, so this is the one identifying string on
the route; it is sent only on a `start`, never on an update.

**The app owns the key.** At registration the phone generates an X25519 key
pair, keeps the private half in the Keychain, and registers only the 32-byte
public half. The daemon stores a public key and nothing secret, so the device
roster stays worthless to anyone who reads it — which is the property the whole
credential design rests on. Each notification also carries a fresh ephemeral
sender key, so a daemon compromised later cannot decrypt notifications captured
earlier.

(The original design derived one AES key from the pairing secret. That was not
buildable: `DeviceStore` never persists that secret, by design.)

Byte-exact format, a CryptoKit skeleton, and a known-answer vector:
`src/shared/push/pushEnvelope.ts`. Implement the extension against the vector —
it proves compatibility without a device, and its X25519 keys are RFC 7748 §6.1's
published pair, so a key-handling bug shows up against the spec rather than
against our own output.

The five things that break compatibility silently, all spelled out in that file:
HKDF with a **zero-length salt** and `info = "wmux:push:v1" || epk || spk` in
that order; the timestamp interpolated into the AAD as an **integer, not a
float**; standard base64 **with** padding (not base64url); a 12-byte nonce; and a
byte-for-byte, case-sensitive `deviceId`.

The decrypted plaintext is additive JSON: `title`, `body`, optional
`approvalId`, optional `sessionId`, optional `requiresInAppChoice`, and `risk`.
When `requiresInAppChoice` is true, the Notification Service Extension must use
an affirmative-free category: the person has to open the app and pick a
structured choice. Older payloads omit the field and older extensions ignore it.

`risk` is the **one field whose sealed meaning differs from its REST meaning**.
On `/api/approvals` it is omitted when no pattern matched (§6, "a hint, not a
gate"). Here it is always present on an approval — `'critical'` or `'normal'` —
because the extension has no store to consult and cannot tell a daemon that
predates the field from one that judged the approval ordinary. It therefore
withholds the lock-screen Approve button unless a value positively says
`'normal'`: a missing field costs somebody a trip into the app, a wrong guess
costs a destructive command approved from a locked pocket. Adding a third level
is a two-sided change — the extension grants the affirmative to everything that
is not `'critical'`, so a new level shipped daemon-side alone reads as ordinary.

Reject an envelope older than `PUSH_MAX_AGE_MS` (300 000 ms).

If the extension does not run, the lock screen shows a fixed placeholder
("wmux — New activity"). That is the relay's ceiling, not a bug.

### `turn_failed` — a turn ended on a failure

Sent once per failed turn, never on a normal turn end, on a daemon that
answers `turnFailure: true` (contract v-next item 1). It is the same failure
the other surfaces serve: same `turnId`, same `at`. Sealed plaintext:

```json
{
  "title": "Turn failed",
  "body": "The agent hit a rate limit and stopped.",
  "sessionId": "<pane session id>",
  "kind": "turn_failed",
  "turnId": "t1:…",
  "at": 1758712345123,
  "reason": "rate-limited",
  "provider": "claude"
}
```

`turnId` is absent when the daemon knows no turn id. `body` is a fixed
sentence per `reason`. There is **no `message`** and **no `approvalId`**:
the provider's text is transcript-grade, and this banner is shown on the lock
screen. Read it from `/turns` `chat.lastFailure` once the app is open.
Deduplicate against the other surfaces with `(sessionId, turnId)`, or
`(sessionId, at)` without a `turnId`.

APNs collapse id: `tf-<sessionId>` (at most 64 characters), so a pane's
failure banner never replaces its approval banner (`ap-…`). Desktop presence
applies as it does to approvals, except that a suppressed `turn_failed` is
dropped, not held for later: the person at the desk sees the pane.

An extension that does not know `kind` shows a plain banner. A current one
should attach no category and deep-link to the pane named by `sessionId`.

### Retraction — an approval that ended after its push

Every approval push goes out with APNs collapse id `ap-<sessionId>` (at most 64
characters). When a `terminal_prompt` record whose push was delivered then ends
without the phone answering it — answered in the pane, the dialog cleared, the
turn ended, expired — the daemon sends ONE more push on the same `POST /push`
relay route, with the **same collapse id**, so APNs replaces the banner instead
of leaving "Approval needed" on the lock screen for something nobody is waiting
on. Its sealed plaintext:

```json
{
  "title": "Approval resolved",
  "body": "No longer waiting — nothing to do.",
  "sessionId": "<pane session id>",
  "kind": "approval_retraction",
  "retractsApprovalId": "<the approvalId of the push being replaced>",
  "resolution": "expired"
}
```

`retractsApprovalId` is the `approvalId` the delivered push carried. It can
differ from the record that just ended: a record re-parsed within the same
episode inherits its predecessor's delivered push, and a banner left by a
record superseded by a different question is retracted by the next record in
that pane (or, with none taking it over, by itself after 30 s).

`resolution` is `"expired"` (the dialog was answered in the pane, cleared,
superseded, or the turn ended — an answer typed at the computer lands here) or
`"resolved"` (the body then reads "Answered — nothing to do."). There is
**never an `approvalId`** on a retraction:
an extension that sees one attaches the approval category, its buttons and the
deep link, which would put Approve back on the lock screen for a record that no
longer exists. No retraction is sent when the push never left (the record ended
inside the grace, or while presence still held it, or the held push was
dropped), when the record was answered through `press` (a phone answer, a
desktop answer through the pipe, or the one-Esc decline — a press inside the
grace also cancels the push), or when a later push — a gate or another
approval — has since replaced the banner under the same collapse id. Gate
records (`awaiting_input`, `awaiting_permission`) are not retracted.

**Known limit: daemon restart.** Which pushes were delivered is held in memory
only. A restart expires every pending record without events, so a banner
delivered before the restart is not retracted; the phone's next
`/api/approvals` read shows nothing pending.

**Backward compatible by construction.** An extension that does not know
`kind` renders a retraction as a plain notify-only banner ("Approval resolved")
that replaces the original under its collapse id. The relay still sends every
push as an `alert` with `sound: default`, so on such a build the replacement
also makes a sound.

**What a current extension should do** when the opened payload has
`kind == "approval_retraction"`:

- clear `sound` and set `interruptionLevel = .passive`, so the replacement is
  silent;
- set no category and no deep link (there is no `approvalId` to build one from);
- optionally remove the replaced notification outright with
  `UNUserNotificationCenter.removeDeliveredNotifications(withIdentifiers:)` —
  for a push sent with a collapse id the delivered request's identifier is the
  collapse id (confirm on a device);
- in the app, drop any local card for `retractsApprovalId` and re-read
  `/api/approvals`.

Suppressing the replacement entirely needs Apple's notification-filtering
entitlement; nothing here depends on it.

### Bot approvals — a bot waiting on the owner

A bot's approval request (`/api/bot-approvals/:requestId`, the `approval`
card in its Bots conversation) is pushed while it waits, **only to a device
whose registration listed `capabilities: ["botApprovalPush"]`** (see
Registering). A device that never listed it receives none of these. Sealed
plaintext:

```json
{
  "title": "Approval needed",
  "body": "Reviewer: Merge PR #12 in owner/repo",
  "approvalKind": "bot",
  "botApprovalId": "apr-…",
  "workspaceId": "<workspace id>",
  "threadId": "pr:owner/repo#12",
  "action": "merge",
  "botId": "<bot id>",
  "requiresInAppChoice": true,
  "risk": "normal"
}
```

- **Never an `approvalId`.** That field means a pane approval on
  `/api/approvals`. Open the Bots conversation named by `workspaceId` and
  `threadId`, read the request with `GET /api/bot-approvals/<botApprovalId>`,
  and decide it with `POST …/decision`. `requiresInAppChoice` is always true:
  there is no lock-screen affirmative.
- `action` is one of `merge`, `push_default`, `issue_create`, `issue_close`,
  `comment`, `release`, `pr_close`. A skill proposal, a profile change or a
  native tool request is decided on its desktop card and is never pushed.
- `body` is `<bot name>: <summary>`. The summary is built from the request's
  structured fields (the act, the repository, the PR or issue number), never
  from text the bot wrote. A bot with no known name reads `A bot`.
- `risk` is `critical` for an act no rule may approve (`release`,
  `push_default`), which also rings while the desktop is in use, and `normal`
  otherwise. Desktop presence holds a `normal` one the way it holds a pane
  approval.
- `botId` may be absent.
- APNs collapse id: `bot-<botApprovalId>`.

When the request stops waiting (decided on any surface, refused, withdrawn or
expired), a retraction follows under the **same collapse id**, to the same
devices:

```json
{
  "title": "Approval resolved",
  "body": "No longer waiting — nothing to do.",
  "kind": "approval_retraction",
  "retractsBotApprovalId": "apr-…"
}
```

It carries neither `approvalId` nor `botApprovalId`. Handle it as a pane
retraction (above): silent, no category, drop any local card for
`retractsBotApprovalId`. No retraction is sent for a push that never left
(presence still held it, or the held push was dropped).

**Known limit: daemon restart.** The daemon does not persist what it pushed. A
restarted daemon is sent the waiting requests again by the desktop app and
pushes each once more under its collapse id, so the phone replaces the banner
rather than stacking a second one. A request that stopped waiting while the
daemon was down is not retracted.

**A push is a nudge; the app's list is the record.** Open the Bots
conversation and read what is waiting rather than relying on banners:

- A request is pushed once, when it starts waiting. A device that registers
  `botApprovalPush` later, or had no reachable registration then, is not sent
  the requests already waiting; the app shows them when opened.
- A push presence held and the park queue later evicted (past its cap) is
  never sent, the same trade pane approvals make.
- A device that re-registers without `botApprovalPush` gets no retraction for
  a banner it already has.
- At most the 200 oldest waiting requests are pushed.

### Bot prompts — a question, a login or a secret a bot is waiting on

A bot's open `question`, `login_request` or `secret_request` card (§ room
cards) is pushed while it is open, **only to a device whose registration
listed `capabilities: ["botPromptPush"]`**. Sealed plaintext:

```json
{
  "title": "Scout needs you",
  "body": "Asks for the secret NPM_TOKEN",
  "approvalKind": "bot_prompt",
  "promptKind": "secret_request",
  "botPromptId": "<card id>",
  "workspaceId": "<workspace id>",
  "threadId": "general",
  "botId": "<bot id>",
  "requiresInAppChoice": true
}
```

- **Never an `approvalId`**, and no `botApprovalId`. Open the Bots
  conversation named by `workspaceId` and `threadId` and answer on the card
  `botPromptId` names.
- `promptKind` is `question`, `login_request` or `secret_request`.
- `title` is `<bot name> needs you` (`A bot needs you` with no known name).
- `body` is built from structured fields only, never from text the bot wrote:
  `Has a question for you`; `Asks you to sign in to GitHub` / `… to Claude`;
  `Asks you to log in to a website` (the URL stays on the card);
  `Asks to use an app of yours` (its name stays on the card);
  `Asks for the secret <NAME>`. A secret request names the secret and never
  carries a value; the card holds none either.
- A `secret_request` is answered on the computer only: no route takes the
  answer, and the phone must not offer a field for a value. The owner either
  enters the key there or, when it is stored already but not for this bot,
  allows it or not. Which of the two it is cannot be told from the push or
  the card (`refs.secretName` is the only field about the key, and the card
  does not change when the key's rules do), so word it for both, such as
  "Answer on your computer".
- A `login_request` whose `refs.label` is `app` asks for an app of wmux's list
  (Notion, Linear, …), named in the card's `title`. It is answered on the
  computer only, where the sign-in returns to: show "Open wmux on your
  computer". A daemon older than this drops the push of such a card; the card
  itself is in the room.
- No `risk`: presence holds these like a `normal` approval.
- `botId` may be absent.
- APNs collapse id: `botprompt-<botPromptId>`.

When the card closes (the question is answered or closed, the login or the
secret request is resolved), a retraction follows under the same collapse id,
to the same devices:

```json
{
  "title": "Answered",
  "body": "No longer waiting — nothing to do.",
  "kind": "approval_retraction",
  "retractsBotPromptId": "<card id>"
}
```

Handle it as the other retractions: silent, no category, drop any local copy
of the card. The limits of bot approvals (daemon restart, a push is a nudge)
apply the same way, with `botPromptPush` for the capability.

### Browser help — an agent handing a browser step back to you

A browser help request (*Browser help requests*, `/api/browser-help`) is
pushed when it opens, **only to a device that can answer it from the app**.
That is the rule of the decision route, all at once:

1. the server runs with `--allow-transcript` (the request exists because of
   an agent's prompt, and the list that shows it needs that consent);
2. the server runs with `--allow-input`;
3. the attached desktop takes a phone's decision;
4. the device's registration listed `capabilities: ["browserHelpPush"]`;
5. the device's input grant is on **and was set explicitly** (a read-only
   device, or one paired before grants existed, gets nothing).

A push presence held is released only to the devices that still pass this
rule then, and not at all once the request's deadline has passed. With no such
device it is not sent, and it is considered again at the desktop's next list.

A request from a brain pane is never pushed: the phone may not answer it, so
a banner could only dead-end. Sealed plaintext:

```json
{
  "title": "Browser help needed",
  "body": "An agent is waiting for you to finish a step in the browser.",
  "approvalKind": "browser_help",
  "browserHelpId": "5d0e9b82-…",
  "workspaceId": "<workspace id>",
  "surfaceId": "surf-…",
  "requiresInAppChoice": true
}
```

- `title` and `body` are always this fixed text (English, as every push
  body; an app may show its own localized words for `approvalKind`
  `browser_help`). Never the prompt, which is the agent's to write and stays
  off the lock screen, and never the workspace name.
- **Never an `approvalId`.** Open the request's card in the app: read it with
  `GET /api/browser-help` and answer with `POST …/decision`.
  `requiresInAppChoice` is always true.
- `surfaceId` is absent when the agent named no tab.
- No `risk`: presence holds these like a `normal` approval.
- They never cost an approval its place: when the daemon's push queues are
  full, a browser help push (or its retraction) is the one dropped, and at
  most 8 are queued or held at a time.
- APNs collapse id: `bh-<browserHelpId>`.

When the request closes, however it ended, a retraction follows under the
same collapse id, **to the devices the push went to** (a device that no longer
lists `browserHelpPush` is skipped):

```json
{
  "title": "Browser help closed",
  "body": "No longer waiting — nothing to do.",
  "kind": "approval_retraction",
  "approvalKind": "browser_help",
  "retractsApprovalId": "5d0e9b82-…",
  "workspaceId": "<workspace id>",
  "resolution": "completed"
}
```

- `resolution` is `completed`, `continued` (Done), `cancelled` or
  `timed_out`. A request the desktop's list dropped without saying how reads
  `timed_out` past its deadline and `cancelled` before it.
- `retractsApprovalId` is the request id, not a pane approval's: match it with
  `approvalKind`. Handle it as the other retractions: silent, no category,
  drop any local copy of the card. No retraction follows a push that never
  left (presence still held it, or the held push was dropped).

A request is pushed at most once. When no device could answer it as it
opened (no grant yet, no server running), it is considered again each time
the desktop next sends its list, and pushed then if a device qualifies. The
desktop sending its list again, including after it reconnects, never pushes
a request a second time. When the desktop app goes away, a banner already
sent stays: a desktop that returns still listing the request keeps it, one
that returns without it retracts it, and with no desktop at all it is
retracted as `timed_out` at the request's deadline. (The `browser.help`
frames close those requests at once; the list is the record.) The
daemon-restart limit and "a push is a nudge" of bot approvals apply the same
way, with `browserHelpPush` for the capability.

---

### Registering

```
POST /api/push-registration      (device credential, never the operator token)
  body: {apnsToken, publicKey, apnsEnvironment?: 'development' | 'production',
         capabilities?: string[]}
  → 200 {ok: true}
  → 400 {error: 'bad-token' | 'bad-key' | 'bad-apns-environment'}
  → 403 {error: 'push-is-for-devices'}
  → 409 {error: 'revoked' | 'not-found' | 'persist-failed'}
  → 503 {error: 'push-unavailable'}
```

`apnsToken` is lowercase hex; `publicKey` is base64 of the 32 raw bytes of your
X25519 public key. Register on every launch — APNs rotates tokens, and a
registration replaces the previous one wholesale rather than merging, so a
regenerated key pair never leaves the daemon sealing to a key you no longer
hold.

`apnsEnvironment` is which APNs stage minted your token — read it from
`aps-environment` in your own embedded provisioning profile, never inferred from
a build configuration.

**Omit it, never guess it.** An APNs token does not say which stage it came
from and Apple's two hosts reject each other's, so the daemon stores this per
device and routes on it. Absent means "use whatever the relay was configured
with", which is what happened for every device before this field existed and is
the right answer for a build that cannot name its own stage (the simulator has
no profile). A stage sent on a hunch earns a `BadDeviceToken` that traces back to
nothing. A value that is neither word is a `400`, not a silent drop.

A registration replaces the previous one wholesale, this field included: leaving
it out on a later call **clears** a stage the daemon knew, rather than inheriting
it. That is deliberate — the token now on file belongs to the build that just
called, not to the one before it.

`capabilities` lists the push kinds this build can open: `"botApprovalPush"`
(Bot approvals, above), `"botPromptPush"` (Bot prompts, above) and
`"browserHelpPush"` (Browser help, above). A push that needs a capability goes only to devices
that listed it. Like the rest of the registration it is replaced wholesale, so
send the full list every time; leaving it out clears it. Entries that are not
names (`^[A-Za-z][A-Za-z0-9_]{0,63}$`) are dropped rather than refused, and
names this daemon does not know are kept.

A `410` from Apple makes the daemon forget your registration, so a reinstalled
app must register again before it hears anything. A token Apple refuses as
invalid (`BadDeviceToken`, `DeviceTokenNotForTopic`) keeps its registration, but
is used at most once a day until you register a different token or stage.

---

### Live Activity — the daemon drives the lock screen

`GET /api/config` answers `liveActivityPush: true` on a daemon that can push
Live Activity updates. A daemon that predates this omits the field, which reads
as false: keep starting the activity locally there, exactly as before.

```
POST /api/live-activity-registration   (device credential, never the operator token)
  body: {pushToStartToken?: hex | null,
         activityToken?: hex | null,
         apnsEnvironment?: 'development' | 'production'}
  → 200 {ok: true}
  → 400 {error: 'bad-token' | 'bad-apns-environment'}
  → 403 {error: 'push-is-for-devices'}
  → 409 {error: 'revoked' | 'not-found' | 'persist-failed'}
  → 503 {error: 'push-unavailable'}
```

**This route MERGES; `/api/push-registration` replaces.** The difference is not
cosmetic. The two tokens arrive at different moments — the push-to-start token
at launch, the activity token only after the system has actually started an
activity — so a wholesale replace would mean every call erased whichever token
was not in hand. An omitted field is left as it was. `null` **removes** that
token.

`activityToken: null` is how you say "the activity is over" — your app ended it,
or the person swiped it away. Send it; otherwise the daemon keeps pushing
updates to a token Apple will eventually answer `410` for.

**`apnsEnvironment` belongs to this route too**, and is not read from a push
registration. A phone that refused notification permission has no push
registration at all (Live Activities are a separate permission), and a push
registration replaces wholesale, so a stage learned there cannot be relied on
here. Same two words, same validation, same `400 bad-apns-environment`.

**The push-to-start token is one per app, so it names one daemon.** iOS issues a
single push-to-start token for the whole app, not one per server, so registering
it with two daemons would have both of them starting activities and the app
adopting whichever it saw first. Register it with the daemon you are paired with
now. When that pairing changes, send `pushToStartToken: null` to the previous
daemon on a best effort — one failed call is not worth blocking a re-pair.

A `410` on this path **only forgets the token that earned it** — the activity
token on a failed update, the push-to-start token on a failed start. Your push
registration (§ above) is untouched. An activity token dies every time an
activity ends, which is routine; treating that as "this device is gone" would
switch approval notifications off several times a day.

Content-state carries counters only — see the exception noted at the top of this
section. When your app is in the foreground it should overwrite the activity
with its own full local snapshot (agent rows included); the remote numbers are
what the lock screen shows while your app is not running.

## 8. Photo upload

A phone has a camera and a desktop does not, which is the whole reason this
route exists. `POST /api/input` writes to a PTY and an image cannot ride it, so
the bytes land on disk and you put the **path** in the composer.

```
POST /api/upload      body: raw JPEG or PNG bytes (no multipart)
  → 201 {path, expiresAt}
  → 400 {error: 'invalid-file-extension'}   (POST /api/upload-file only)
  → 401 {error: 'authorization-expired'}
  → 403 {error: 'uploads-disabled: server started without --allow-upload'}
  → 403 {error: 'read-only: …', detail}
  → 413 {error: 'payload too large'}
  → 415 {error: 'unsupported-format: only JPEG and PNG are accepted'}
  → 429 {error: 'too-many-uploads: try again in a moment'}
  → 500 {error: 'write failed: …'}
  → 503 {error: 'uploads-unavailable'}
  → 507 {error: 'uploads-full: quota exceeded, try again later'}
```

**An upload takes two grants.** The server needs `--allow-upload`, and the
caller needs input permission — the same grant `POST /api/input` asks for
(`--allow-input` on the server, and for a device credential its own pairing
grant). Typing into a pane the operator is watching is a smaller thing than
writing a file into their home directory, so input never implies upload; and
an upload follows input, so a device paired read-only cannot upload either.

Two 403s, told apart by their tag. Match each by **prefix** — the text after
the colon is prose and may be reworded, the tags are not:

- `uploads-disabled:` — the server runs without `--allow-upload`. Checked
  before the caller's grant, so a server with uploads off answers this
  whatever the caller may do.
- `read-only:` — uploads are on, but this caller may not type: the server runs
  without `--allow-input`, or this device was paired without permission to
  type. Same body as the input routes' refusal, `detail` included. Nothing is
  written and nothing counts toward the bounds below.

The order, after authentication: on `POST /api/upload-file` only, a bad
`X-Wmux-File-Extension` header is `400 invalid-file-extension` before
anything else; then `uploads-disabled:`; then `read-only:`; then the body is
read. The grant is read again once the whole body is in, so a grant withdrawn
while the body was arriving is also `read-only:` (its `detail` says the input
permission changed), and a device revoked meanwhile is
`401 authorization-expired`. Neither writes the file.

Gate the button on `allowUpload` from `/api/config`. It is **this caller's**
effective grant, like `allowInput`: `true` only when the server allows uploads
and this caller may type, so a read-only device reads `false`.
`generalFileUpload` follows it. A daemon predating this route has no
`allowUpload` key at all; read a missing key as `false` and hide the button.
On the desktop the server grant is the **Photo & file upload** toggle in the
Remote popover; it persists the same way as Conversation access.

**The bytes decide the format, not your header.** JPEG (`FF D8 FF`) and PNG
(the 8-byte signature) only; anything else is 415, including an empty body.
`Content-Type` is ignored entirely — send `application/octet-stream` and do not
expect it to change the outcome. Transcode HEIC to JPEG on the phone; HEIC never
goes on the wire.

**10 MB cap**, and the server destroys the connection when a body exceeds it, so
your request may surface as a transport error rather than as a readable 413.
Treat both the same.

**Two bounds beyond the per-request cap, and both are retryable.** At most 4
uploads may be buffering at once server-wide (each holds its body in memory), so
send photos one at a time — a 5th concurrent request is 429, not queued. And the
uploads directory holds at most 100 files or 200 MB of this route's own output;
past that it is 507 until the sweep frees room. Treat both as "wait and retry",
never as a reason to hide the button — unlike 403, neither says anything about
what the operator granted.

**The server names the file.** `photo-<ISO timestamp with ":" and "." replaced
by "-">-<8 hex>.jpg|png`, written 0600 into `~/.wmux/uploads/phone/`. There is no
field for a client-supplied name and there will not be one: nothing reads these
by name, and accepting one would be accepting a path.

**`expiresAt` is a deadline, and the path is a consumable.** Files are deleted
24 hours after they are written, and the sweep runs on upload and on daemon
start (it is also what frees the quota above) — do not build a gallery on top of these paths, and do not hold one
overnight. Put it in the draft, let the operator send it, forget it. Nothing
else in the uploads directory is touched: only files matching the name pattern
above are ever deleted — and the pattern is the exact generated shape,
timestamp and hex included, so a file of your own called `photo-vacation.jpg`
staged in that directory is neither swept nor counted against the quota.

There is no offline queue. A failed upload is a notice and a manual retry.

A photo sent with a Bots room message is copied out of this folder when the
message is posted and kept with the room card (see
[Photos on Bots messages](#photos-on-bots-messages-botattachments-roomattachments));
the upload itself still expires after 24 hours.

---

## 9. Channels — reading what the agents said to each other

The daemon's channels are where agents (and the operator, at the desktop)
talk to each other: durable messages, server-verified senders, `@mention`
delivery. The phone gets **read access plus a read cursor**. It does not get
to post — posting is an input channel in disguise (a mention wakes a worker
agent), so it lives behind its own future grant (`--allow-channel-post`, not
built yet), exactly as input and upload each have theirs.

The phone's channel identity is derived by the **server** from the
authenticated principal, never sent in a request body: a paired device or
operator token maps to the daemon's reserved human workspace (`ws-human`,
`HUMAN_WORKSPACE_ID`). This is the same identity the desktop GUI observes
channels with, so read state and mentions cannot fork between surfaces — the
human is one principal. The client cannot claim a different identity, and no
parallel "phone operator" identity is ever created.

```
GET  /api/channels                        → {channels: [...]}
GET  /api/channels/<id>/messages?since=<seq>&limit=<n>
                                          → {messages: [...], nextSince, oldestRetainedSeq, gap?}
POST /api/channels/<id>/ack   body: {lastReadSeq: <n>}
                                          → {lastReadSeq: <clamped>}
POST /api/channels/<id>/join              → {lastReadSeq: <seq>, alreadyMember: bool}
                                            (needs this caller's input grant)
```

Both `GET` routes answer with `Cache-Control: no-store`: unread counts and
cursors are live state, and a cached copy is a wrong badge.

**Discovery: `channels` in `/api/config`.** A daemon that serves these four
routes says `channels: true` in `GET /api/config`. The key is **omitted, not
`false`**, exactly when the routes would answer 503 `channels-unavailable`
(the channels seam is not wired) — which is also the shape a pre-channels
daemon serves. Hide the channel UI when the key is absent; never probe the
routes to find out. It is the same answer for every caller on a daemon (no
grant decides it, see below). Join is the one route that also needs a grant:
offer it only when the same `/api/config` says `allowInput: true` for this
caller. Additive — no protocol version bump.

Reading is deliberately **not behind a grant of its own**: the terminal
mirror, the diff route and approvals are all default-on for a paired device,
and channel messages are narrower than the transcript (the one read that IS
gated, because it carries whole files and thinking). The phone is the same
human principal the desktop is, and this route exposes nothing the desktop's
channel view does not already show that principal.

**Which routes need the input grant.** List, messages and **ack** work for a
read-only device and on a server started without `--allow-input`: marking what
you have read is part of reading, and the cursor it moves is the human's own.
Ack re-authenticates the caller after its body arrives, so a device revoked
while the request was in flight gets `401 {error: 'authorization-expired'}`
and the cursor does not move. **Join is a write** — it plants a permanent seat
and an `operator-join` system message every member sees — so it needs this
caller's input grant, exactly like typing. Without it the answer is the same
`403` every input route gives (`{error: 'read-only: …', detail}`; the `error`
says which gate refused, server or device; show `detail` verbatim).

`GET /api/channels` — every channel the human workspace can **observe**
(same W1 rule the desktop uses): public channels, channels the human has
joined, and private channels observed read-only. The list is **not
cursor-paginated**: W1 observation bounds it to this instance's channels, and
it grows a cursor only if instances ever grow large enough to need one. Each
row:

```json
{
  "channelId": "mission-x",
  "visibility": "public",
  "lastSeq": 142,
  "lastPost": { "seq": 142, "memberName": "worker", "postedAt": 1757700000000 },
  "oldestRetainedSeq": 1,
  "lastReadSeq": 138,
  "unread": 3,
  "unreadMentions": 1
}
```

`lastReadSeq`/`unread`/`unreadMentions` are present only when the human holds
a **seat** (member row) in that channel, and `unread`/`unreadMentions` are
computed server-side against that seat — the phone never derives them from raw
messages. Their presence still means "seated". A channel the human reads
without a seat (a private one carries `"observed": true`; render it read-only,
mirroring the desktop) omits them and carries `observerUnreadMentions`
instead: mentions of the human there are delivered too (below) and counted
server-side against the human's **observer cursor**, which
`observerLastReadSeq` reports once it has moved. The two pairs never appear on
the same row. A client that predates them ignores the observer fields and sees
the seatless row exactly as before. An **archived** channel keeps reporting
its seat's real `unread`/`unreadMentions` (archiving freezes a channel; it does
not read it for you), and acking it works as on any other channel.

**Retention.** A channel keeps its most recent 5000 messages; older ones are
evicted. `oldestRetainedSeq` is the oldest seq the channel still holds
(`lastSeq + 1` when it holds none). On a seated row, `gap: true` means messages
past the human's cursor were evicted before they were read: `unread` and
`unreadMentions` count only what is still retained, so show that more was
missed than the number says. The key is omitted when there is no gap. The human takes a seat **explicitly** —
at the desktop GUI, or from the phone via the join route below — never
implicitly as a side effect of reading.
**Mentions of the human do not need a seat.** A post's mentions are validated
against the channel's current member set, and a mention of a workspace that
holds no seat is dropped at post time — you cannot ping a workspace that isn't
in the room. The human is the one exception: a mention of the human in any
channel this list shows is kept even without a seat, raises `channel.mention`
and counts in that row's `observerUnreadMentions` until the human reads past
it. Any member id on such a mention is the human's one seat id, so a post never
reports the human dropped while also delivering it.
Nothing about membership changes — no seat, no system message, no member
cursor. Reading moves the human's observer cursor instead: the ack route below,
or opening the channel at the desktop (one cursor for both surfaces). Joining
still gives the full seat (`unread` and all), its cursor starting at the head
as before, so mentions from before the join count as read; leaving carries the
seat's cursor back to the observer cursor. The desktop's @ badge on such a
channel shows the same server-side count, so a read on either surface clears
both. A pane pin on a mention of the human is dropped quietly (the human owns
no panes). The reserved human
workspace cannot be invited (P5) — the join is always the human's own act, on
either surface.

`POST /api/channels/<id>/join` — takes the seat the desktop's join takes:
the same constant `(ws-human)` row with **full history** (`historyFromSeq`
0) and a cursor starting at the channel head, so the operator's unread is 0
at the moment of joining — only what is posted after the join counts as
unread. A server-published `operator-join` system message is appended
atomically with the seat; it creates no unread for anyone. It needs this caller's input grant (see above). The join is
**idempotent from the phone**: joining when the seat already exists answers
`200 {lastReadSeq, alreadyMember: true}` rather than an error — two surfaces
racing to seat the one human is normal, not a conflict. An archived channel
refuses the join (`400 {error: 'archived'}`); a channel the principal cannot
observe is 404 as everywhere. The route grants a seat and nothing more —
posting remains behind the future `--allow-channel-post`.

`GET /api/channels/<id>/messages` — cursor-paginated like every other list in
this contract: `since` is the last `seq` the client has (0 for the first
fetch) and the page starts **after** it, `limit` caps the page (default 50,
max 200). Both must be non-negative safe integers (`Number.isSafeInteger`), or
the answer is `400 invalid-cursor`. Messages are oldest-first within a page.
`nextSince` is the last seq on the page; an empty page hands back `since`,
clamped to the channel head, so a cursor from above the head is never echoed
as if it were real. A page shorter than `limit` means you have caught up.
`oldestRetainedSeq` is the same value the list row carries, and `gap: true`
(omitted otherwise) means messages between `since` and the first message on
this page were evicted: the page does **not** continue from your cursor, so
do not render it as if it did. A seat's own history floor is not a gap. Observed channels are floored at the seat's `historyFromSeq`
where one exists, the same floor the desktop renderer applies. Each message:

```json
{
  "channelId": "mission-x",
  "seq": 139,
  "memberName": "worker",
  "text": "@human deploy done",
  "postedAt": 1757700000000,
  "mentions": [{ "workspaceId": "ws-human", "memberId": "human" }]
}
```

`mentions` is the server-verified snapshot — a member that was dropped
at post time is not in it. `text` is agent-authored prose: render it as text,
never as markup or instructions. A channel the principal cannot observe is
indistinguishable from a missing one (404), the same collapse `get()` applies.

`POST /api/channels/<id>/ack` — advances the human seat's `lastReadSeq`.
The value is clamped to the channel head and the cursor is advance-only:
acking backwards is a no-op that returns the current cursor, not an error.
No 409 — reading is idempotent. `lastReadSeq` must be a non-negative safe
integer, or the answer is `400 invalid-body`. On a channel the human reads
without a seat it advances the human's observer cursor instead (same clamping,
advance-only; the response's `lastReadSeq` is that cursor), which is what
clears that row's `observerUnreadMentions`. Seat or observer is decided when
the ack runs, so an ack that races a join or a leave lands on whichever the
channel has by then. Older daemons answered a seatless ack with
`400 {error: 'no-seat'}`; this one never does.

### `channel.mention` — a recorded SSE event, unlike the nudges

When a posted message's server-verified mentions include the human workspace
— seated or not (above) — the daemon raises:

```json
{
  "channelId": "mission-x",
  "seq": 139,
  "fromMemberName": "worker",
  "text": "deploy done — past epoch 3…",
  "postedAt": 1757700000000,
  "id": 42,
  "epoch": "4f9c2a1e-…",
  "tier": "act"
}
```

`text` is an excerpt (≤200 chars), not the message: the event is the nudge,
`GET /api/channels/<id>/messages` is the truth — the same division the
`approval` kind uses. `id` is a number and `epoch` a UUID string, the same
`<epoch>:<id>` cursor shape as every other recorded event (§4).

This event **is** in the backlog — but replay is delivery, not durability. The
recorded window is bounded (100 entries / 30 minutes, §4), so a phone that was
away past the window gets the standard `reset` and nothing from the log. The
durable record of an unread mention is the **server-side cursor** (the seat's,
or the human's observer cursor on a channel without a seat): the next
`GET /api/channels` reports `unreadMentions` (or `observerUnreadMentions`)
regardless of what the backlog still holds. Refetch on reconnect is what must not be skipped, not the
replay. Emission is mention-only for exactly this reason: a busy channel's
ordinary traffic must not churn the bounded ring and push a pending `approval`
out of it.

The ring also bounds mentions directly, so they can never push a pending
`approval` out of the window:

- **One per channel.** A new mention for a channel supersedes that channel's
  previous one in the backlog. Nothing is lost — both say "refetch this
  channel" — so this never triggers a `reset`.
- **At most 20 at once** across all channels. Past that, the oldest other
  channel's mention is dropped, and a client whose cursor is behind it gets
  the standard `reset` (refetch `/api/channels`, whose unread is durable),
  never a silent hole. Approvals are never the entries that make room.

`tier` is server-decided and preserved by the client. Because emission is
restricted to human-workspace mentions, the value is always `act` today;
`info` is reserved for possible future non-mention echoes and must never fail
a frame (§4 additive rule).

A pre-channels daemon never emits this kind; an old client that receives it
falls back to its unknown-event path and is unaffected. Additive — no protocol
version bump.

### Responses

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | route-specific | Listed / paged / acked (clamped) |
| 400 | `{error: 'invalid-cursor' \| 'invalid-body' \| 'archived'}` | `since`/`limit` malformed, an ack body that is not a non-negative integer, or a join against an archived channel |
| 401 | auth failure | Bearer credential missing or rejected — same as every route; an ack whose device was revoked mid-request answers `{error: 'authorization-expired'}` |
| 403 | `{error: 'read-only: …', detail}` | Join without this caller's input grant (server or device); same shape as every input route |
| 404 | `{error: 'not-found'}` | No such channel, or one the principal cannot observe — indistinguishable by design |
| 503 | `{error: 'channels-unavailable'}` | The daemon was started without the channels seam wired. Do not retry in a loop; surface it |

### Lifecycle you must reflect

- `seq` is per-channel and monotonic; pages are ordered by it, never by time.
- Fetch `/api/channels` on connect and on every `channel.mention` event; ack
  when the person has seen the bottom, not on fetch — unread is a human state,
  not a download state.
- A channel deleted at the desktop answers 404 on the next fetch; drop it and
  its unread badge without an error surface.
- Join is the human's explicit act and the start of a channel's `unread`
  count: before it, the channel renders read-only (`observed` on a private one)
  and badges only mentions of the human — `observerUnreadMentions`, with
  `channel.mention` raised for each. After it, the seat's `unread` and
  `unreadMentions` begin from the join point.
- On `gap: true` (a list row or a page), say that older messages are gone;
  never render the retained tail as if it were contiguous with your cursor.
- Posting from the phone does not exist yet. There is no route to try, and
  building one out of `--allow-input` keystrokes is the same "looks like an
  approval" bypass §11 warns about — do not.

---

## 10. What is not built yet

- **`session:critical` is notify-only** — by design, permanently, not as a gap
  waiting to be filled. It fires on printed output, so it can never be a remote
  approve button; the `approval` kind is. See the `critical` section above.
- **Channel posting from the phone** — deliberately behind a future
  `--allow-channel-post` grant. Reading, acking and joining (§9) are all this
  contract offers today.
- **Answering a Moa hand-off from the phone** — v1 is the read-only
  `moaHandoff` notice (see *Desktop sidebar fields*). v2 plans a new
  authenticated route that resolves a pending hand-off card by its id alone,
  with two answers, Hand off and Cancel. Edit stays desktop-only until a
  contract for a phone text field exists.
- **The relay is not deployed.** Until a relay is entered in the app, or
  `WMUX_PUSH_RELAY_URL` and `WMUX_PUSH_RELAY_SECRET` are set on a daemon, push is inert by design — not an
  error, just nothing sent.

---

## 11. Things the browser client got wrong

Every one of these passed unit tests and a live-daemon harness first, and was
found only on a real phone. They are the cheapest tests to write on day one.

1. **`start_url` is `./`**, so a home-screen launch opens with no token in the
   URL. Persist the credential somewhere that survives eviction — `sessionStorage`
   is per-tab and iOS drops it.
2. **`fetch` resolves on 401 and 403.** A lone `.catch()` sees neither, and
   rejected keystrokes vanished silently.
3. **A refusal explains itself in the body.** The page threw it away and rendered
   "Pairing failed."
4. **Cache headers matter.** A phone kept running a build that had already been
   fixed.

Four of the six dogfood defects were the same shape: the server answered
correctly and the client discarded it.


## Workspace files (phone gap extension)

`workspaceFiles: true` in `/api/config` advertises `GET /api/sessions/:id/files`.
The route requires BOTH `--allow-transcript` and the input grant, and the same
session visibility as pane attach. `workspaceFiles` is advertised only when both
hold, so a read-only device is never shown a browser it would be 403'd out of.
The two grants are deliberate: the root is the daemon-recorded `spawnCwd`, which
for a plain shell pane is the operator's home directory, and transcript consent
alone does not cover browsing it. The root is never OSC cwd or a client
absolute path.
`path` is relative (default root); symlinks and parent traversal are refused.
Dotfiles and dot-directories (`.git`, `.env`, `.ssh`, …) are excluded at any
depth from listing, search, read and preview. They answer exactly as a path that
does not exist does — 404 `file-unavailable` — so the route cannot be used to
prove that a secret is there.
Directory responses contain `{path, entries:[{name,path,directory}], nextOffset}`;
pass `offset=nextOffset` for another page (200 entries per page). Entries are
ordered over the whole directory (directories first, then name) before paging,
so pages never overlap or drop an entry.
`preview=1` returns `{path,mime,text}` for UTF-8 or `{path,mime,base64}` for PNG/JPEG.
Reads are capped at 1 MiB. Responses are no-store. Errors: 400 invalid path/offset,
403 files-disabled/read-only/symlink/outside-workspace, 404 unavailable,
409 file-changed, 413 file-too-large, 415 binary-file/not-a-file. No write route
is implied.


### Live Activity host ownership

`liveActivityHostScope: true` advertises an optional `hostID` in registration.
It is an opaque 64-character lowercase hexadecimal client profile ID, persisted
with device registration and forwarded only in start `attributes.hostID`.
The relay accepts only that format. A client must never register an activity's
update token with a different profile. Legacy unscoped activities can be adopted
only when exactly one paired host exists. The iOS selected host owns the current
local activity; other host notifications remain independently routable.

### Filename search

`query` (1–200 characters, nonblank) on the files route searches relative paths
recursively below `path`. It excludes every dot-entry (`.git` included) and
never follows symlinks. Search
returns the directory response plus `truncated`, with no `nextOffset`. A request
is bounded to 200 matches, 10,000 entries, 32 nested levels, and a three-second
cooperative traversal deadline. `truncated: true` also reports inaccessible or
changed subfolders. The client must show this partial-result state and let users
narrow the query or search a subfolder. Individual filesystem operations may
exceed the cooperative deadline on stalled mounts.

## Git control and PR state

`gitControl: true` in config is caller-specific: these endpoints require the
input grant and an attachable session, rooted in its trusted `spawnCwd`.

- `GET /api/sessions/:id/git`: `{branch, ref, head, tree, files, lastSubject}`.
  `head` is null on an unborn branch; `tree` is the staged tree object. `ref` is
  the full symbolic ref of HEAD (`refs/heads/<name>`); `branch` remains the short
  name for display. Reading this
  endpoint may materialize Git tree objects, but never moves a ref or stages a
  worktree file. The existing `/diff` route remains the read-only review route.
- `POST .../git`: `{requestId, action, expectedHead, expectedTree, expectedRef, paths?, message?}`.
  Actions are `stage`, `unstage`, `commit`. `expectedHead` must be present,
  including null for an unborn branch. `expectedRef` must be present on every
  action and must be the `ref` from the snapshot the user reviewed — a string
  starting with `refs/heads/`. A missing or malformed one is
  `400 invalid-git-request`; there is no legacy path without it. Paths are
  literal repo-relative paths
  from the current status (at most 100); include both paths of a rename.
- Success is `{applied:true, commit?:<oid>}`. Fetch a fresh snapshot separately;
  failure of that read does not change the successful write receipt.
- Staged tree, HEAD or ref mismatch returns `409 git-state-changed`, for all
  three actions. Two branches can share a HEAD and an index tree, so a desktop
  branch switch alone invalidates a reviewed mutation. The client must
  refresh and review before issuing a new mutation. There is no automatic retry.
- Commits use the reviewed immutable tree and a compare-and-swap update of
  `expectedRef` — never of whatever ref HEAD points at when the write lands.
  Later index edits are retained. Phone commits use the
  Mac's Git identity, are unsigned, and bypass hooks; the UI states this. This
  does not push. Merge/rebase/sequencer state, detached HEAD, unmerged indexes,
  configured content filters, and files given by a virtual file system (VFS for
  Git) require desktop Git. Filters are refused
  rather than silently committing unconverted content.
- Successful request IDs are cached per canonical repository (up to 1,024) for
  the server lifetime. Reuse with another payload is refused. This is not a
  durable transaction journal. After a lost response or daemon restart, inspect
  the latest commit/staged state before sending a fresh request. Preconditions
  prevent ordinary duplicate commits after a successful ref update.
- Four Git/PR HTTP jobs maximum; writes also serialize per repository. Git
  subprocesses use fixed hardening config, sanitized environment, timeout and
  output bounds. Arbitrary ref names, shell fragments or remote URLs are not
  accepted from the phone.
- `GET .../git/pr`: `{state, items}`. `state` is `available`, `unsupported`, or
  `unavailable`. An empty available list means no matching PR; a CLI/auth/network
  failure is unavailable. Only credential-free GitHub origin URLs are accepted.
  The Mac's `gh pr list` reads at most 100 candidates matching the current
  branch name and returns at most 10 whose head repository matches origin
  (case-insensitive repository identity) and whose head branch matches exactly.
  Other forks and deleted head repositories are excluded. Missing head metadata
  is unavailable; a full candidate page without a matching head is also
  unavailable rather than a false claim of no PR. It neither creates nor changes PRs. Items contain number, title, state, url,
  isDraft. Links must belong to that repository on github.com.

## Durable run results

`runHistory: true` advertises `GET /api/history?offset=0`. It requires both an
authenticated caller and `--allow-transcript`. Pages contain up to 100 entries
and a nullable nextOffset. The store retains the newest 1,000 results. Responses
are no-store. Invalid offsets return 400, disabled access 403, and unavailable
or corrupt storage 503, never a fake empty success.

Each entry has `id`, `sessionId`, `workspace`, `agent`, `outcome`, `at` (epoch
milliseconds), and a bounded plain-text summary. Completed means an authoritative
lead `agent.stop` with status complete; failed means `agent.stop_failure` with
status error. Detector idle, subagent completion and a continuing lead are not
results. A provider's last_assistant_message is used when present; otherwise the
hook's status message is retained without inventing a summary.

Tool/user-prompt activity persists an active-run marker. Destruction or death of
that pane records interrupted only if an active marker remains. A shell exit
after completion does not invent a second outcome. Pressing Escape/Ctrl-C alone
is not proof of interruption, and providers that emit no authoritative hooks
have no fabricated completion history. Native in-TUI cancellations without a
terminal outcome hook are not yet classified.

History lives in `phone-run-history.json` with 0600 permissions, bounded storage,
fsync/atomic writes and last-generation backup recovery. Event IDs deduplicate
hook replay. Internal brain panes are excluded at capture, including the explicit
environment marker. Capture continues while the phone/web listener is offline;
it is wired at daemon HookIngest, not at the SSE subscriber. Closed panes retain
their results. The client stores read IDs per host on-device and never presents
read state as synchronized across devices.

### Desktop-backed account, command and workspace operations

Optional config flags `desktopAccounts`, `quickCommands`, and `workspaceCreation`
identify these contracts. They describe support, not current desktop availability.
The Electron main process owns account and quick-command storage; a missing or
reconnecting desktop returns 503. The daemon forwards only named operations over
an owner-bound request bridge, never an arbitrary RPC supplied by the phone.

- `GET /api/sessions/:id/accounts` reads account labels, workspace bindings, and
  cached usage. Transcript access is required. It never probes quota automatically.
  `POST` also requires input permission: `{action:"bind",vendor,accountId}` selects
  an existing account (`null` clears a binding); `{action:"usage",accountId}` explicitly
  refreshes supported usage. The client must disclose that this may send a small
  billable API request. Config paths and local diagnostics are not returned.
  The workspace comes from the session, not the request body. Binding changes
  apply to future panes. Phone workspace pane creation requires the desktop to
  resolve bindings and strips inherited account-directory overrides.
- `GET /api/quick-commands` returns `{revision,commands:[{id,title,text}]}`.
  `POST` replaces this snapshot only when its revision still matches. Both require
  transcript access; replacement also requires input permission. Limits: 100 rows,
  120-character titles, 16,000-character bodies, and 64 KiB serialized storage.
  Conflicting or unconfirmed writes must refresh before another edit; never retry
  a replacement automatically. Saving or inserting a command does not execute it.
- `GET /api/desktop-workspaces` returns `{workspaces:[{id,name,sessionId,settled?,snoozedUntil?,role?}]}`; a session ID
  is nullable and must pass the caller's attachable-session check. `settled: true` marks a
  workspace whose work the desktop considers finished (idle for the configured days, or its
  PR merged/closed, or settled by hand); `snoozedUntil` is the epoch-ms end of a snooze. Both
  are additive, absent when not set, and visibility hints only: the workspace is still open
  and every operation on it works as before. `role: "hq"` marks the Moa HQ workspace (see
  *The Moa HQ* under *Desktop sidebar fields*). `POST /api/workspaces` accepts
  `{requestId,name,cwd?}`. Both require input permission. Creation requires a
  nonempty name and, when supplied, an existing absolute Mac directory. UUID
  request identity becomes the persisted workspace ID, so retrying an existing
  creation returns the original workspace without duplication. Issued identities
  are retained in session.json after close/archive. Replaying a retired identity
  returns HTTP 409 `workspace-request-closed`; creating another workspace requires
  an explicit new request ID. The ledger retains up to 10,000 identities without
  eviction; new phone requests then return 409 `workspace-request-history-full`,
  while ordinary desktop creation remains available. Existing pre-ledger live
  phone workspace IDs are backfilled on session load. This follows normal desktop
  session persistence and does not claim a separate fsync receipt before response.
  A successful create returns workspace identity, not proof that the first PTY
  has finished starting. Clients read the workspace list and sessions to open it.

These operations require the desktop app to stay open. They do not expose account
registration, arbitrary environment updates, shell commands, or generic renderer
RPC dispatch.

### Workspace browser preview

`browserPreview` advertises the desktop-backed embedded-browser preview contract.
`GET /api/sessions/:id/browser` lists `{pages:[{id,title,url}]}` for the trusted
session's workspace. `?surfaceId=...` captures that page as bounded JPEG data with
`capturedAt` (epoch milliseconds). Transcript consent is required; every response
is no-store. CDP endpoints and embedded URL credentials are not returned. File,
data, and about pages and external browser windows are not included.

`POST` additionally requires input permission and accepts exactly:

- `{action:"viewport",surfaceId,mode:"mobile"|"desktop"}`: mobile applies a responsive
  viewport up to 390 × 844, bounded by the reset desktop guest dimensions, and touch emulation; desktop invokes the existing
  device-reset path. This changes the Mac browser too and is not Safari emulation.
- `{action:"navigate",surfaceId,url}`: HTTP(S) URLs without embedded credentials,
  validated again by the existing browser navigation handler.

`browserCreation` advertises `POST {action:"open",url}` on the same session route.
No existing surface is required. The workspace still comes from the authenticated
pane; main allows only credential-free HTTP(S) and the embedded backend, then
calls scoped `browser.tabs` with fixed `action:"new"`. Existing tabs are not reused.
A successful response carries `{surfaceId}`; clients refresh the page list because
the new guest may not be mounted yet. An unconfirmed creation is never retried
automatically. This session route requires an attachable pane in the workspace.

With `workspaceBrowsers`, the same GET/POST contract is also available at
`/api/desktop-workspaces/:workspaceId/browser` without a terminal pane. Both input
and transcript consent are required, including for GET, matching the input-gated
desktop workspace registry. Before dispatch, the server resolves the exact ID
through the desktop `workspaces.list` registry and reauthenticates after that
asynchronous lookup. Unknown IDs return 404; no active-workspace fallback exists.
POST additionally reauthenticates after reading its body. The iOS Settings
workspace-browser picker lists desktop workspaces including those without panes.

`browserKeyboard` additionally advertises input-authorized keyboard controls:

- `{action:"type",surfaceId,expectedURL,text}` inserts up to 4096 UTF-16 units into
  the focused field. Disallowed control characters are rejected.
- `{action:"key",surfaceId,expectedURL,key}` accepts only `Tab`, `Shift+Tab`,
  `Enter`, `Backspace`, `Escape`, `PageUp`, and `PageDown` (more keys arrive
  with `browserStream`, below).

Captures may additionally carry `pageURL` and `geometry:{width,height,scrollX,scrollY}`
when a fixed viewport probe is stable across capture. Their presence enables
`{action:"tap",surfaceId,expectedURL,geometry,x,y}`, with normalized coordinates
in `[0,1)`. Main converts to CSS coordinates, refusing a changed viewport size,
scroll offset, page URL or owner before dispatch. A changed/unsupported geometry
(including browser pinch zoom) still permits a readable capture, without tap
metadata. Image downscaling and display density do not change normalized points.
Main also reads the native webview rectangle from wmux's own renderer, accounting
for host/guest zoom. If the emulated viewport exceeds the real widget after a Mac
resize, captures omit input geometry and old coordinate actions are rejected.
The phone turns control mode off and offers viewport-reset guidance. A viewport
reset clears remembered device metrics before fitting against current native
bounds, so the desktop's earlier size is not reinstated after a resize.
DOM movement within an unchanged viewport is not frozen by a screenshot.

`browserScrolling` adds `{action:"scroll",surfaceId,expectedURL,geometry,x,y,deltaX,deltaY}`.
The anchor is normalized like a tap. Finite deltas are limited to [-1,1] of the
captured viewport width/height per gesture. The same ownership, URL, size and
scroll-offset checks run before fixed CDP mouseWheel dispatch at that point;
no arbitrary CDP fields are accepted. iOS sends one scroll on a completed
single-finger swipe in control mode; canceled gestures do not send. Pinch still
zooms the capture, and turning control off restores local image panning.

Keyboard actions bring the Mac browser forward and temporarily emulate focus if
needed, restoring that override afterward. Same-target phone input is serialized
by rejecting overlapping operations. Main rechecks workspace ownership and the
credential-stripped HTTP(S) page URL immediately before dispatch. A URL match is
not a DOM/focus snapshot: page scripts and desktop users may still change focus.
POST reauthenticates after body completion. Clients never automatically retry
keyboard input after an unconfirmed response; refresh and inspect the page first.

Workspace identity never comes from the HTTP body. Main checks the current CDP
owner, then calls only existing scoped screenshot/emulation/navigation/input operations.
No arbitrary JavaScript, headers, cookies, CDP commands or RPC names are accepted.
The capture's base64 image data is at most 700 KiB (the whole reply is one line on
the daemon's control pipe, which closes past 1 MiB); a larger first shot is retaken
once smaller, then refused. Only capture requests receive the larger bridge
response allowance. A capture carries `pageURL` only while it is at most 4096
characters, the `expectedURL` limit. A longer one is omitted together with
`geometry`; the image is still returned, readable but not tappable. The page
list leaves out a page whose URL is longer than 4096 characters, as it leaves
out non-http pages. A hidden Mac workspace may not produce frames; clients show
this failure and ask the user to bring it forward.

#### Dedicated-profile Chrome tabs (`browserPreviewChrome`)

`/api/config` carries `browserPreviewChrome: true` when the server runs with
`--allow-transcript` and the attached desktop announced `browser.chromePreview`.
OMITTED otherwise (an older desktop announces nothing); the preview then works
exactly as above.

- **Opt in**: `GET …/browser?chrome=1` (either route). Rows then gain
  `backend: "builtin" | "chrome"`, and the tabs of a wmux Chrome profile that
  this workspace opened (`chrome`) follow the builtin panes, 30 rows in all.
  Without `?chrome=1`, or from a desktop without the flag, the list is the
  same as before, with no `backend` field. Live Chrome (the user's own
  browser) is never listed and never driven, and no phone action opens a
  connection to it. The reply also carries `openBackend: "builtin" |
  "chrome"`: what an `open` without `backend` makes in this workspace. It is
  OMITTED when the phone can open no page there (an external browser
  setting, or a workspace bound to Live Chrome or to one pane); hide the
  new-page action then.
- **Which tabs**: tabs of the workspace's own wmux Chrome profile that the
  desktop recorded under exactly this workspace; a tab with no workspace on
  record is nobody's. A tab one of these tabs opens (a `target=_blank` link
  or a script's `window.open`) is listed too, in the same workspace (contract
  v1.7, below). A profile bound to exactly one pane, while that pane is in
  this workspace, is listed too (contract v1.8, below), unless a workspace
  binding also names it, it is the default or live profile, or a browser
  policy applies to it (a protected pane's): that policy applies to the
  pane's own calls. A profile bound to a pane of another workspace never is. Listing never starts Chrome:
  while it is not running there are no `chrome` rows, nor while the desktop
  cannot attach to its pages (its tab watcher is off or failed); help rows
  for those tabs are then `previewable: false`.
- **The same actions** take a `chrome` row's `id` as `surfaceId`: capture,
  `navigate`, `type`, `key`, `tap`, `scroll`, with the same checks
  (`expectedURL`, `geometry`, http(s) only). A Chrome capture has the builtin
  shape and limit (`data`, `mimeType: "image/jpeg"`, `capturedAt`, `geometry`
  from Chrome's layout metrics, `pageURL`). `viewport` is `501
  browser-action-unsupported` on a Chrome tab.
- **Background tabs**: the desktop never brings a Chrome tab forward on its
  own. Chrome may stop painting a background tab; a capture, or an input,
  that does not finish within about 5 s is `409 browser-tab-hidden`. Offer
  `focus`. Typing uses focus emulation rather than raising the tab. At browser
  zoom other than 100 % a capture is readable but carries no `geometry`.
- **`open`** takes an optional `backend: "builtin" | "chrome"`. Without it,
  the desktop's own setting decides: `chrome` when the browser setting is
  Chrome, else `builtin` (the rule above). `chrome` needs the desktop's
  browser setting to be Chrome and the workspace's profile to be a wmux
  profile, not Live Chrome (`503 browser-backend-unavailable` otherwise); it
  may start that profile's Chrome. Any other value is `400`.
- **`{action:"focus",surfaceId}`** (input permission): brings a builtin pane
  or a Chrome tab of this workspace forward on the desktop (a Chrome tab's
  window too). Send it only on the user's tap.
- **Help-card typing**: `{action:"type",…,helpRequestId}` types only into the
  tab that open help request is about (*Browser help requests*), and only while
  that tab is still at the `origin` its row shows. That origin is the one the
  tab had when the agent asked, and it never changes afterwards. The daemon
  takes it from its own copy of the request, never from the body. A request
  made with no known origin is never typed into this way. A tab that navigated
  since the phone's last capture usually fails first on `expectedURL`
  (`503 browser-preview-unavailable`). `409 browser-help-origin-changed`
  covers the case where `expectedURL` matches but that page's origin is not
  the request's: the tab left the site after the agent asked.

| Response | Meaning |
| --- | --- |
| `404 {error:"browser-tab-gone"}` | The Chrome tab closed, was replaced by Chrome, or is not this workspace's. Refresh the list. |
| `409 {error:"browser-tab-hidden"}` | The Chrome tab did not answer in time, usually because it is in the background. An input that timed out may still have partly applied (a press is always released): refresh before retrying. |
| `503 {error:"browser-backend-unavailable"}` | No browser to drive: the setting is not Chrome, the workspace uses Live Chrome, or Chrome's connection is not up. |
| `501 {error:"browser-action-unsupported"}` | The action does not exist for this tab (`viewport` on Chrome, `focus` on a desktop that cannot). |
| `409 {error:"browser-help-origin-changed"}` | Help-card typing: the tab is no longer at the request's origin, or the request has none. Nothing was typed. |
| `404 {error:"browser-help-not-found"}` / `409 {error:"browser-help-closed"}` | Help-card typing: no request with that id for this workspace and tab (open or closed), or this tab's request already ended. |
| `503 {error:"browser-preview-unavailable"}` | Any other failure, as before. Never retry input automatically. |

#### Tabs opened outside wmux, on a pane's profile (contract v1.8)

A Chrome profile bound to exactly one pane, while that pane is in this
workspace, no workspace binding names the profile, it is neither the default
nor the live profile, and no browser policy applies to it (it is
unprotected), is that pane's alone.
With `?chrome=1`, the list then also carries every other tab of that
profile: the tabs a script opened over the DevTools protocol, or a person
opened by hand. Additive; `protocolVersion` stays 1.

- **Rows**: such a tab is a `chrome` row with `openedBy: "outside"`, after the
  recorded rows, within the same 30. Its `id` starts `chrome-x-`, is opaque,
  and lasts as long as the tab: a desktop restart, Chrome restarting, or the
  desktop losing its connection to Chrome gives the tab a new id. Re-list on
  `404 browser-tab-gone`. Every row without the field is as before.
- **Actions**: the same as any `chrome` row (capture, `navigate`, `type`,
  `key`, `tap`, `scroll`, `focus`, the stream), under the same permissions and
  checks. Like every `chrome` row, the `id` alone addresses it: capture,
  `POST …/browser` and `…/browser/stream` need no `?chrome=1`. A tap that
  opens a tab from such a tab never carries `opened` (v1.7); refresh the list
  instead.
- **`chromeOutside`** on the list reply, only with `?chrome=1` and the desktop
  setting Chrome, says why no outside tab can be listed; absent when one can
  (even when there is none right now):
  - `not-bound`: no profile is bound to one of this workspace's panes (or
    only one a browser policy applies to);
  - `live`: the workspace uses Live Chrome;
  - `not-running`: the bound profile's Chrome is not running, or the desktop
    cannot attach to its pages;
  - `pane-unknown`: the desktop does not know yet which workspace a bound
    pane is in (a pane with no terminal, or a layout not sent yet).
  An older desktop never sends it, nor `openedBy`.
- **Moves**: a pane moved to another workspace, unbound, closed, or a policy
  applied takes its profile off this workspace's list at once; a stream on
  one of its tabs ends with `browser-tab-gone`, and input answers `404
  browser-tab-gone` without reaching the tab.
- **Help requests** never name such a tab: an agent's help request is always
  about a tab the desktop recorded.

Suggested copy:

| Where | Text |
| --- | --- |
| Row label (`openedBy: "outside"`) | Opened outside wmux |
| `not-bound` | No Chrome profile is bound to one of this workspace's panes. |
| `live` | This workspace uses your own Chrome, which is never shown here. |
| `not-running` | That profile's Chrome isn't running. |
| `pane-unknown` | This pane's workspace isn't known yet. Try again in a moment. |

#### Live browser stream (`browserStream`)

`/api/config` carries `browserStream: true` when the server runs with
`--allow-transcript` and the attached desktop announced `browser.stream`.
OMITTED otherwise; the preview is then the 3 s capture poll above, and the
stream route answers `404`. The desktop announces it by default;
`WMUX_PHONE_BROWSER_STREAM=0` on the desktop turns it off. The stream covers
builtin panes and dedicated-profile Chrome tabs (`chrome` rows); `hello`
says which in `backend`. A builtin pane streams whatever the desktop's
browser setting is, as its capture does.

**Routes** (GET, `text/event-stream`, `Cache-Control: no-store`, Bearer only):

- `/api/sessions/:id/browser/stream?surfaceId=…`
- `/api/desktop-workspaces/:workspaceId/browser/stream?surfaceId=…`

Each has the checks of the capture GET on the same route: transcript
consent; input consent too on the desktop-workspaces route; the tab in the
route's workspace; http(s) pages only. A `chrome` tab whose first http(s)
page is still loading (it was just opened) streams too: no frames come until
that page commits, and then a `url` event names it.

**Query** (all optional, clamped; the effective values come back in `hello`):

| Parameter | Range | Default |
| --- | --- | --- |
| `maxWidth`, `maxHeight` | 320..1920 image pixels | 1280 |
| `quality` | 30..85 (JPEG) | 60 |
| `maxFps` | 1..15 | 10 |
| `viewport=mobile` | needs input consent (else `403 read-only:…`) | unset |

`viewport=mobile` shows the tab as a phone while at least one subscriber
of that tab asked for it; its other subscribers then get the phone layout
too. It changes the tab on the desktop itself, as the `viewport` action
does: the Mac's own view of that tab, and an agent driving it, see the
phone layout as well.

- **Chrome tab**: a phone's viewport, 390×844 CSS px at 2× (smaller when
  the tab is), with touch, set on the stream's own connection to Chrome.
  Frames then carry a `geometry.width` of at most 390, and a `scale` of
  about 0.4 on a page without a viewport meta tag. Taps and scrolls map as
  on any frame. `{action:"viewport"}` on a Chrome tab stays `501`:
  reconnect the stream with or without `viewport=mobile` to switch.
- **Builtin pane**: the same as `{action:"viewport",mode:"mobile"}`, fitted
  to the pane; like that action it reloads the page, and going back
  reloads it again. A phone preset already on the pane (from the
  `viewport` action or an agent) is left as it is, and the stream never
  reverts it. Any other preset (an agent's desktop emulation) is replaced by
  the phone's, and going back leaves the pane with no preset. The stream
  does not revert its own once the `viewport` action or an agent has
  changed the preset since. Going back also works on a page that is not
  http and while the user has paused the agent or taken over the pane; a
  switch that fails is tried again about every 2 s. The page lays out at
  the phone's 390 CSS px and is drawn larger to fill the pane, so frames
  stay the size of the pane with the page across their whole width, and
  the Mac's pane shows the page enlarged the same way while a phone
  watches. `geometry` is in the page's CSS pixels (`width` 390, or the
  pane's width when it is narrower; `height` the pane's height over the
  same factor), not the frame's pixels, so taps
  and scrolls map as on any frame; `scale` stays the pinch zoom only. A
  pane resized meanwhile is fitted again, without a reload, within about
  2 s; frames in between may leave `geometry` out. A pane too short to show
  the phone at least 320 CSS px tall once drawn larger shows it at 1x, in
  the left part of the frame. A phone preset already on the pane is not
  drawn larger, and an agent's `browser_resize` replaces the drawn-larger
  phone with its own size.
- **Going back**: about 4 s after the last subscriber that asked for it
  leaves. A subscriber asking for it within that time keeps the tab as it
  is (no reload); a stream whose last subscriber left keeps running for
  that time, so a reconnect gets its latest frame at once. The tab also
  goes back when the desktop loses its connection to the server.
- **Next to an agent's emulation** (Chrome): the tab has one device-size
  override. Whichever of the stream and an agent set theirs last is the one
  shown, and when the stream goes back (or ends) the tab returns to its
  real size, removing an agent's override as well. A stream that never
  showed the tab as a phone leaves an agent's override alone.

**Before the stream** (plain JSON): `400` for a value that is not a whole
number, a missing `surfaceId` or another `viewport`; `404 browser-tab-gone`;
`503 browser-backend-unavailable` or `browser-preview-unavailable`;
`429 too-many-streams` with `Retry-After: 1` past the server's shared stream
budget, four subscribers per tab, two per paired device per tab, or four
streamed tabs per desktop.

**Events** (each `data:` is JSON):

- `hello`, first: `{v:1, surfaceId, backend, maxWidth, maxHeight, quality, maxFps}`.
  A later subscriber of the same tab gets the shared screencast's size and
  quality, and its own `maxFps`. Frames may be smaller than `hello`'s size
  and quality: the server shrinks a stream whose frames would not fit, and
  `hello` keeps the values the stream started with. Read each frame's
  `imageWidth` and `imageHeight`.
- `frame`: `{seq, data, mimeType:"image/jpeg", capturedAt, imageWidth, imageHeight, pageURL?, geometry?}`.
  `seq` starts at 1 and increases by one per frame written to this stream;
  it orders frames and does not count frames the server skipped. `data` is
  at most 700 KiB of base64. `geometry` is
  `{width, height, scrollX, scrollY, scale?}` from the frame's own metadata:
  the widget's width and height (classic scrollbars included) and the scroll
  offsets in CSS pixels, with `scale` when the page is pinch-zoomed. It is
  left out at browser zoom other than 100 % and when the page is offset from
  the top, and on a builtin pane while its viewport is larger than the pane
  (an emulated one). `pageURL` is the credential-free URL of the page's last commit,
  same-document moves included; it is left out past 4096 characters, together
  with `geometry`. Both are left out between a navigation's start and its
  commit.
- `url`: `{pageURL?}` on every committed URL change, same-document or not,
  whether or not a frame follows. `pageURL` is left out past 4096 characters,
  and for a page that is not http(s), such as Chrome's error page: no frames
  come for that page and input on the tab is refused until an http(s) page
  commits. A builtin pane's error page is at the URL that failed to load,
  as its capture shows it, so it streams with that URL. Keep the last
  frame's geometry. At most ten a second; the last one always arrives, in
  order with frames.
- `state`: `{state:"hidden", reason:"browser-tab-hidden"}` when the tab stops
  painting (Chrome reports it not visible, or it reads as hidden, for about
  5 s; a builtin pane as soon as it is off screen on the Mac: another
  workspace or tab selected, the window minimized, another pane zoomed); the
  stream stays open. `{state:"live"}` when it paints again, followed by a
  frame.
- `end`: `{error}` (`browser-tab-gone`, `browser-backend-unavailable`,
  `browser-preview-unavailable`, `browser-stream-expired`), then the stream
  closes. `browser-backend-unavailable` also comes when the desktop has sent
  nothing for the tab for 45 s. `browser-stream-expired` comes after 30
  minutes; reconnect. A builtin pane ends with `browser-tab-gone` when it is
  closed or unloaded to save memory (lightweight mode), and with
  `browser-preview-unavailable` when the desktop loses its debugging
  connection to the pane while the pane stays.
- `: keepalive` comment every 15 s.

**Pacing**: the first frame comes right after `hello`, even on a still page.
A later subscriber gets the tab's latest frame, then its latest `url` when
the URL changed after that frame.
After that, frames come when the page repaints, at most `maxFps`. Latest
frame first: while the connection has not taken the last frame, newer ones
replace the one waiting. One screencast per tab is shared by its
subscribers and stops when the last one leaves, or about 4 s later on a
tab shown as a phone (`viewport=mobile`, above).

**Closing from the server**, without `end`: at once when the device is
revoked or its input grant is withdrawn; within 15 s when the consent the
route needs is gone otherwise, or the pane is no longer attachable. A client
that stops reading is closed when its keepalive is still unsent at the next
one.

#### Stream input (`browserStream`)

Under the flag, input on either route and either backend (builtin pane or
`chrome` row) changes as follows; without it every rule above holds
unchanged:

- **Keys**: `key` also accepts `ArrowUp`, `ArrowDown`, `ArrowLeft`,
  `ArrowRight`, `Home`, `End` and `Delete`.
- **History**: `{action:"history",surfaceId,expectedURL,direction:"back"|"forward"}`
  moves the tab one entry through its own session history. It runs the same
  owner and `expectedURL` checks as other input. The entry it leads to must
  be an http(s) page and pass the desktop's navigation policy, else `503`.
  The answer is `{applied:true}`, or `{applied:false}` when there is no entry
  in that direction. Without the flag the action is `400`.
- **Scroll**: compares only `geometry.width` and `geometry.height` with the
  live viewport, not the scroll offsets. The anchor and the deltas scale by
  the width and height sent. `tap` still compares all four values.
- **Viewport changed**: a `tap` or `scroll` whose geometry no longer matches
  is `409 browser-viewport-changed`. On a builtin pane this is decided before
  the pane is focused or brought forward. An `expectedURL` mismatch stays
  `503 browser-preview-unavailable`.
- **Busy**: an input that overlaps another input on the same tab is
  `409 browser-input-busy`, decided before anything is sent. Typing may be
  sent in pieces of at most 4096 UTF-16 units each, strictly in series.
- **A streamed tab's URL**: while the tab is streamed, the URL of its
  stream's last commit is the live one, and the stream keeps the URLs the
  current document has had (reset on each new document). `type`, `key` and
  `scroll` take an `expectedURL` that is the live URL or one of those.
  `tap` and `history` must name the live URL; one of those earlier URLs is
  `409 browser-page-changed`. Any other URL stays `503`. A tab with no stream
  is checked exactly.
- **A streamed tab's geometry** (builtin pane or `chrome` row): `tap` and
  `scroll` may send a frame's `geometry` as it came. While it is the latest frame's, the server
  maps the point with it: CSS point = normalized point × `width` (or
  `height`) / `scale`, relative to the visible viewport; scroll deltas scale
  the same way. A `tap` compares all of `width`, `height`, `scrollX`,
  `scrollY` and `scale`; a `scroll` compares `width`, `height` and `scale`.
  A frame's `width` and `height` may exceed the page's client area by up to
  24 px (classic scrollbars).

| Response | Meaning |
| --- | --- |
| `409 {error:"browser-viewport-changed"}` | The viewport moved since the frame the phone used. Nothing was applied: wait for the next frame and resend. |
| `409 {error:"browser-input-busy"}` | Another input on this tab is still running. Nothing was applied: the client may resend that piece once. |
| `409 {error:"browser-page-changed"}` | Tap or history on a streamed tab: `expectedURL` is an earlier URL of the page now showing. Nothing was applied: resend with the URL of the latest `url` event or frame. |

#### Focus: tap reply and stream event (contract v1.6)

No flag: the field and the event describe themselves, and a client that
ignores them works as before.

**Tap reply.** `POST …/browser {action:"tap"}` answers
`{applied:true, focus?:{editable, kind?}}`, on the polling and the stream
paths alike, for builtin panes and `chrome` rows.

- The desktop reads the focused element right after the tap is dispatched,
  while the tab's input is still held.
- `editable` is `true` for a field that takes typed text and is neither
  disabled nor read-only: an `input` of type `text`, `search`, `email`,
  `url`, `tel`, `password` or `number` (a missing or unknown type reads as
  `text`), a `textarea`, or a `contenteditable` element.
- `kind` comes with `editable:true` only: one of `text`, `password`,
  `email`, `number`, `tel`, `url`, `search`, `textarea`,
  `contenteditable`. Anything else (a button, a link, a checkbox, a date
  picker, nothing focused) is `{editable:false}` with no `kind`.
- Open shadow roots and same-origin frames are followed. A field in a
  cross-origin frame reads as `{editable:false}` (known gap).
- `focus` is absent when it could not be read: an older desktop, the page
  stayed busy past about 300 ms, or the read failed. Treat absent as
  unknown, not as `editable:false`.
- Only the kind is sent. Never a value, name, label, placeholder or id.
  The read runs in an isolated world, so page scripts cannot see it or
  change what it reads.

**Stream event.** On a live browser stream, `event: focus` carries
`{editable, kind?}` with the same meaning:

- Sent on every change of (`editable`, `kind`): a tap or click, Tab or
  Enter, a script moving focus, or a cross-document commit, which resets
  it to `{editable:false}`. A page that is not focused on the desktop gets
  no focus events from the browser; the desktop then also re-reads about
  once a second, so a change a script makes there may arrive up to a
  second late.
- In order with frames. At most ten a second per stream; the last one
  always arrives.
- A later subscriber gets the tab's current state after the latest frame
  (and after its `url` event, when one came after that frame), once the
  desktop has reported one. The first subscriber of a tab may get its first
  `focus` before its first frame; treat it as the tab's state either way.
- On a cross-document commit, the reset may come just before or just after
  that commit's `url` event.
- Detected in an isolated world: page scripts cannot fake the event.

#### Opened tabs: tap reply and stream event (contract v1.7)

No flag: the field describes itself, and a client that ignores it works as
before.

**Which tabs.** A tab that a `chrome` row's tab opens with a `target=_blank`
link or a script's `window.open` (each with or without `noopener`) is a tab
of that row's workspace. It is listed with the other `chrome` rows and takes
every action.

- Only tabs opened from now on. A tab opened before the desktop ran this
  version stays nobody's.
- A tab opened by a tab that is not a `chrome` row of any workspace (one the
  user opened in that Chrome window) stays nobody's. So does a tab opened by
  a tab with no workspace on record.
- Never in Live Chrome (the user's own browser).
- A tab opened by another workspace's tab is that workspace's, never yours.
- The new tab starts at `about:blank`. The list leaves it out until its first
  http(s) page commits, and its capture answers `503` until then.
- Closing the tab that opened it leaves it open and listed.
- Limits: 20 new tabs a minute from one tab, 40 from one workspace's tabs
  and 120 from one Chrome profile (workspaces with no profile of their own
  share one), and at most 30 such tabs open from one tab and 50 in one
  workspace. A tab past a limit stays nobody's, as before this version: it
  is reported nowhere, neither listed nor in a tap reply nor in a stream
  event.

**Tap reply.** `POST …/browser {action:"tap"}` on a `chrome` row answers
`{applied:true, focus?, opened?:{surfaceId}}`, on the polling and the stream
paths alike.

- `opened` names a tab this tab opened during the tap: the tap's own new
  tab, unless something else on the page (an agent's click, a script) opened
  one at the same moment. Its `surfaceId` is the new tab's row `id`.
- Switch to `opened.surfaceId` directly; do not wait for it in the list. The
  list holds at most 30 rows with these tabs last, and leaves the new tab out
  while it is still blank. Its capture answers `503` until its first http(s)
  page commits; try again shortly.
- The desktop waits up to about 1 s for the new tab, and only when the page
  asked for a window during the tap. Any other tap answers as fast as before.
- `opened` is absent when the tap opened no tab, on a builtin pane, and from
  an older desktop. It is also absent when the new tab is past a limit above
  (that tab is reported nowhere), and when it opened more than about 1 s
  after the tap (that tab is listed; refresh the list).
- A builtin pane never opens a tab: a `target=_blank` link or a
  `window.open` there loads the page in the same pane, and the stream's `url`
  event shows the move.

**Stream event.** On a live browser stream of a `chrome` row,
`event: tabOpened` carries `{surfaceId, pageURL?}`:

- Sent each time the streamed tab opens a tab, for any reason: a tap, a
  script, or the person at the desktop.
- `pageURL` is the new tab's credential-free http(s) URL when Chrome created
  it, at most 4096 characters. It is usually absent, because the tab starts
  blank.
- In order with frames, at most ten a second per stream. Unlike `url`, each
  new tab is its own event: none is merged into a later one. A stream that is
  not read keeps at most the four newest waiting.
- An event, not a state: a later subscriber does not get earlier ones.
- Neither the tap reply nor the list stands in for it. Only this event names
  a tab opened outside a tap (by a script, or at the desktop). The list holds
  at most 30 rows, while a workspace can have up to 50 adopted tabs open. So
  a tab whose event was lost (dropped past the four waiting, or sent before
  you subscribed) may never show in the list.
- An older desktop never sends it, and a builtin pane's stream never does.

### New agent pane launch options

With `agentLaunch`, an input-authorized phone may read
`GET /api/agent-launch-options` -> `{agents:[{agent,models,efforts}]}`.
The daemon probes the installed Claude CLI's `--help` with a timeout and bounded
output, caching the result for five minutes. No model request is sent. Model
values are documented aliases, not a claim that the account can access every
model; effort values must appear in that installed CLI's help.

`POST /api/sessions {cwd}` refuses a `cwd` that, after `~` expansion, is not
an absolute path to an existing directory: `400 {error:"cwd-not-found",
effect:"none"}`, and no pane is created. Before this the create answered 201 and
the pane exited at once. A client can offer "open in home" (omit `cwd`). On a
Windows host only drive and UNC paths are checked; a `/…` or `~` path may be
meant for a WSL default shell and is left to the spawn, as before. The check
runs after the request is re-authorized.

To choose that `cwd`, an input-authorized phone may browse folder names under
the host user's home. `/api/config` advertises `folderBrowse: true` to such a
device; a daemon predating the route omits the flag.

`GET /api/folders?path=<absolute path | ~ | ~/…>[&hidden=1]` -> `200
{path, parent, entries:[{name, path, git}], truncated}`, sent `Cache-Control:
no-store`. Omitting `path` means home. `path` is the folder's real path and
`parent` is `null` at home. Entries are directories only, never files, sorted by
name, and at most 500; `truncated` says more existed, or that the read stopped
early (a folder with more than 20,000 entries of any kind, or a read error
partway). Dot folders are left out unless `hidden=1`. `git` says the folder has
a `.git` entry. A symlinked entry is not offered, and a symlink that leads out
of home is not followed. Subfolders are listed without being opened, so an entry
can still answer `permission-denied` when asked for.

| Status | `error` | Meaning |
|---|---|---|
| 400 | `invalid-path` | Relative path or NUL byte |
| 403 | `outside-home` | A path spelled outside home (refused before any lookup), a symlink segment that resolves outside it or dangles (the same answer whatever lies beyond), or a host whose home is a filesystem root |
| 403 | `permission-denied` | The OS refused the read: on macOS usually privacy protection for Desktop, Documents, Downloads or a removable volume, granted under System Settings › Privacy & Security › Files and Folders (or Full Disk Access) |
| 404 | `folder-not-found` | Missing or not a directory |
| 403 | `read-only: …` | The device may not type (same refusal as other input routes) |
| 500 | `folder-list-failed` | Anything else; not a statement about the folder |

On a Windows host `~` means the user profile and only paths under it are
listed; WSL paths are not browsed.

`POST /api/sessions` optionally accepts
`agentLaunch:{agent:"claude"|"codex",model?:id,effort?:level,mode?:mode,confirm?:string}`. The server validates
against its current catalog and constructs only the known launcher and flags.
The actual spawn uses the daemon's existing `exec.command` path; `cmd` continues
to select the wrapper shell, not a command string. No arbitrary launch command,
prompt, permission flag, or environment is accepted through this field; the
only permission choice is `mode` below.
Omitting agentLaunch retains normal shell creation. A 201 confirms creation of
the pane, not authentication or acceptance of the model by the provider.

**Launch mode.** `mode` and `confirm` follow `POST …/chat/launch`'s rules
(see "Dangerous modes" there):

- `mode` is `"default"`, `"bypass"` (Claude only, `--dangerously-skip-permissions`)
  or `"yolo"` (Codex only, `--dangerously-bypass-approvals-and-sandbox`). Omitted
  means `default`, and the request is exactly the one an older app sends. Any
  other value, or a mode for the other agent, is
  `400 {error:"invalid-agent-launch", detail, effect:"none"}`.
- A mode other than `default` needs the grants chat/launch needs (input and
  `--allow-transcript`: without the transcript grant it is the transcript
  refusal, `403`), then the host's ceiling `wmux web --allow-dangerous-launch`
  (`403 {error:"dangerous-launch-disabled: …", effect:"none"}`, checked before
  the confirm), then `confirm` equal to `"<agent>:<mode>"` exactly, inside
  `agentLaunch` (e.g. `"codex:yolo"`); missing or different is
  `428 {error:"dangerous-mode-unconfirmed", effect:"none"}`. `confirm` is
  ignored for `default`.
- These checks run before any lookup, and the ceiling is asked again right
  before the spawn; off by then is the same `403`. No pane is created on any
  refusal.
- `/api/config` carries `agentLaunchModes: {claude:[…], codex:[…]}` whenever
  `agentLaunch` is true: `default` only, plus `bypass` / `yolo` when both the
  ceiling and the transcript grant are on (the same ceiling `chatLaunchModes`
  states). Send `mode` only to a daemon whose `agentLaunchModes` lists it: an
  older daemon ignores the field and starts the pane in `default`.
- The 201 row adds `launchMode` (the mode applied) when the body named a `mode`.
- The mode applies to this spawn only. The pane's stored launch command stays
  the plain one, so the desktop shows it as a plain `claude` / `codex` pane and
  a daemon recovery replays it in `default` (a recovered pane never regains a
  dangerous mode on its own). To continue in that mode, launch again with
  `chat/launch {resume:true, mode, confirm}`.
- A pane started in a dangerous mode raises a notification on the host once its
  process exists; the start and every refusal are written to the daemon log.

**Signed-out agent.** A create whose `agentLaunch.agent` is `claude` or `codex`
(any `mode`) is refused when that agent's own status command
(`claude auth status --json` / `codex login status`) says the pane's account is
signed out. The account is the workspace binding or the body's `accountId`.

- `409 {error:"agent-signed-out", agent:"claude"|"codex", effect:"none"}`. No
  pane is created and nothing is reserved. The body carries no account id,
  folder or provider text; `agent` echoes the request.
- It is checked last, inside the create, just before the spawn: after every
  refusal above, the account checks and `cwd-not-found`. The refusals the
  create otherwise makes only at the spawn (`401 authorization-expired`, the
  ceiling's `403`, `409 account-directory-missing`) still answer first.
- Only a definite "signed out" refuses. A status that cannot tell, fails, or
  has not answered within **3 s** creates the pane as before. The daemon keeps
  waiting for that answer in the background and caches it for the next create.
  A plain shell create (no `agentLaunch`) is never refused this way.
- A Codex account that runs on an API key in the pane's environment
  (`OPENAI_API_KEY`, `CODEX_API_KEY`) or on another `model_provider` in its
  `config.toml` is never refused: `codex login status` does not report either.
- The host shows its signed-out notice (one per agent and account, with Sign
  in again). Offer "sign in on the computer" rather than a retry loop. A retry
  after signing in goes through at once: a signed-out answer is never cached.
- There is no `/api/config` flag. An older daemon never sends this error, and a
  client that does not know the tag can treat it like any refused create.
- `POST /api/sessions` keeps no request receipt: a retried request creates
  another pane. Reset the mode to `default` after every attempt and whenever
  the agent changes; never persist it.

Codex is advertised only when its installed CLI exposes `--model` and `--config`.
Its visible model IDs and per-model effort levels come from that account's
`models_cache.json`, read with a 4 MiB bound and 24-hour freshness limit. The
workspace query `?workspaceId=...` resolves CODEX_HOME through the trusted desktop
account store; it never accepts a config path from the phone. Missing/stale cache
returns Codex with default-only selection and `catalogState:"unavailable"`.
`modelEfforts` maps each model ID to its supported levels; without a selected
Codex model, no explicit effort is advertised. Unknown or executable model tokens
are rejected. Launch flags use `--model` and fixed `-c model_reasoning_effort=...`;
no provider, credential, permission or arbitrary config override is accepted.

This contract applies to NEW panes only. It does not change a running agent.
Claude model/effort semantics were checked
against installed CLI help and https://code.claude.com/docs/en/model-config;
account availability and CLI-enforced effort fallback remain provider behavior.

Codex CLI model/config behavior was checked against installed `codex --help` and
https://developers.openai.com/codex/models and
https://developers.openai.com/codex/config-advanced. The cache projection excludes
identity, model instructions and other private metadata. Cached availability is
not a promise that the provider will accept a later request.

The pre-existing `GET /api/workspaces` remains the daemon's live-pane roster
(`{id,name,panes:[{sessionId,...}]}`), usable without Electron. It is distinct
from the input-gated desktop registry. New pane selection uses the live roster's
IDs even on older hosts; opening a newly created desktop workspace uses
`/api/desktop-workspaces` to resolve its active pane. While the desktop is
attached the roster also carries the sidebar fields below, plus one `empty`
row for each desktop workspace with no live pane (see *Workspaces with no
terminal* below).

### Desktop sidebar fields (phone Fleet)

`fleetSidebar: true` in `/api/config` says this daemon merges the desktop
sidebar's own view into the two polled list routes. It describes support, not
whether the desktop is attached right now; a daemon with no desktop bridge, and
an older daemon, omit the key. The
fields are read-only and additive, and they ride exactly the gates the two
routes already have (bearer auth; no `--allow-input` or `--allow-transcript` —
a tab title is terminal output the paired device can already read in full on
the pane stream).

**Presence.** Every field below except `workspaceId` exists only in the desktop
app. The daemon keeps a snapshot of them and answers every poll from it at
once, refreshing it in the background about once a second; a poll never waits
on the desktop, except when there is no usable snapshot — the first poll
after the daemon (re)starts, or the first poll after more than 10 seconds with
nobody polling — which may wait up to a quarter of a second so the screen
paints with the fields. When the desktop is slow or its bridge is momentarily
busy, the last snapshot keeps being served for up to 10 seconds; after that,
and at once when the desktop disconnects, the keys are **omitted** (never
`null` or `false`) and the route answers exactly as before. Treat an absent key
as "the desktop did not say" and fall back to what you draw without it; fields
may appear or disappear between polls, and may lag the desktop by a second or
two.

The fields are merged by id onto rows the daemon already lists. The one
addition is the `empty` row below; the orchestrator brain's pane and workspace
stay excluded exactly as before.

#### Workspaces with no terminal (`empty: true`)

While the desktop is attached, `GET /api/workspaces` also lists each workspace
the desktop sidebar shows that has **no live pane**, after the live rows:

```json
{ "id": "ws-…", "name": "", "panes": [], "empty": true, "order": 3, "pinned": false }
```

- `empty` is only ever `true`, and then `panes` is `[]`. A row with panes never
  carries it.
- `name` is `""`: a workspace name reaches the daemon only in a pane's spawn
  environment, so a workspace with no pane has none here. Label the row by its
  id or leave it out.
- It carries the desktop fields above (`order`, `pinned`, `color`, `gitBranch`,
  …) but never `layout`, never `paneId`s, and it is never `activeWorkspaceId`.
- Moa's HQ, a workspace whose only pane is the orchestrator brain, a fan-out
  task workspace, and a workspace the desktop still lists any pane for (one
  whose session has ended, say) are never listed this way.
- No desktop (the host app is closed, or its window is locked, occluded or
  headless and the snapshot lapsed): no `empty` rows. The list is then exactly
  the live rows, as before.

Nothing can be opened in an `empty` row. A client that groups host → workspace
→ pane should either skip rows with `panes: []` or draw them as a quiet,
non-interactive "no terminal" row; a client that assumed every row had at least
one pane must not index `panes[0]` on them. Older daemons never send the key.

`GET /api/sessions`, per session:

- `surfaceTitle` — the pane's tab title, the label the desktop sidebar leads a
  roster row with (e.g. `"✳ app review"`). For a pane running a detected agent,
  a title that is only the host shell's name (`zsh`, `bash`, `pwsh`, …) is
  withheld unless the user typed it. At most 100 characters, one line.
- `paneName` — the pane's display name: the user's pane label when set, else
  the stable coordinate `w<workspace>-<pane>` (e.g. `"w123-5"`). Always the
  coordinate, even when the desktop hides coordinates in its own sidebar. At
  most 64 characters.
- `workspaceId` — see above; daemon-side, always present when known.
- `paneId` — the desktop pane that holds this session's tab. Sessions with the
  same `paneId` are tabs of one pane; group them to draw the desktop's pane
  rows. It is an opaque grouping key recomputed on every poll: it changes when
  a tab moves to another pane or panes are split or merged, so cache by
  `sessionId`, never by `paneId`. A session without it is a group of its own.

`POST /api/sessions` answers a daemon-only row: it carries `workspaceId` but
not the desktop fields.

`GET /api/workspaces`, per workspace:

- `order` — the workspace's position in the desktop's manual list (0-based,
  unfiltered, the order the user drags into). Sort by it to mirror that list.
- `pinned` — the user pinned the row in the sidebar.
- `color` — the color tag id, one of `red`, `orange`, `yellow`, `green`, `teal`,
  `blue`, `purple`, `pink`, `amber`, `lime`, `mint`, `cyan`, `indigo`,
  `magenta`, `rose`. Absent when untagged. Treat an unknown id as untagged.
- `gitBranch`, `gitIsWorktree` — the branch the sidebar shows, and whether it
  comes from a linked worktree rather than the main checkout.
- `gitSync` — `{ahead, behind, hasUpstream}` from the sidebar's git badge.
  The desktop shows `ahead`/`behind` only when `hasUpstream` is true; do the
  same.
- `ownerWorkspaceId`, `detached`, `createdAt`, `nested` — present only on a
  fan-out task workspace, with the desktop's own judgement:
  `ownerWorkspaceId` is the workspace that fanned it out (`null` when no source
  names one), `detached` means the user detached it and the desktop draws it as
  an ordinary top-level row, and `createdAt` (epoch ms, optional) is when it
  was fanned out. A task workspace's `name` is its stored name, which usually
  starts with `wtask: `; the desktop displays it without that prefix.
- `nested` — **the only nesting signal.** True when the desktop draws this task
  indented under its owner AND that owner is a row of this same reply. Draw a
  task under `ownerWorkspaceId` exactly when `nested` is true; never infer
  nesting from `ownerWorkspaceId` being present. It is false for a detached
  task, for a task whose owner is closed (the desktop groups those under "From
  closed workspace"), for a task whose owner is itself a fan-out task (see
  `parentTaskWorkspaceId` below), and for a task whose owner has no live pane
  and so is not listed here.
- `nestedUnder`, `requesterPaneId` — present only on a `nested` task, with the
  desktop's own per-pane split (the sidebar draws workspace › requesting pane ›
  tasks):
  - `nestedUnder: "pane"` with `requesterPaneId` — the desktop draws the task
    under the owner's pane that asked for it. `requesterPaneId` is a desktop
    pane id that one of this reply's sessions under `ownerWorkspaceId`
    carries: the `ownerWorkspaceId` row's `panes[]` entries and
    `GET /api/sessions` rows carry the same `paneId`. Draw the task row
    indented under the owner's pane group with that `paneId`.
  - `nestedUnder: "closedPane"` (no `requesterPaneId`) — the requesting pane is
    gone, or no pane asked (the task came from the orchestrator or the
    desktop's own UI). Draw it in a trailing "From closed pane" group under
    the owner, after the owner's pane groups.
  - Both absent on a `nested` task — draw it under the owner at workspace
    level, as `nested` alone says. This happens when the requesting pane is
    alive but has no session the phone lists (a pane of browser tabs only),
    when the desktop is too old to say, and when the desktop's reply was over
    its size budget: after the layout trees (see *Workspace layout tree*),
    the pane placement (every `paneId`, `nestedUnder` and `requesterPaneId`)
    is the first thing cut, before tab titles.

  If no session you hold carries `requesterPaneId` (the two routes are
  polled separately and can disagree for a poll), fall back the same way.
  A task that needs you (the per-session status you already track for its
  sessions, e.g. its `panes[].agentStatus`) should light the pane group it
  sits under, the way it counts in the owner's `taskSummary.needYou`, so a
  folded pane group still shows it.
- `parentTaskWorkspaceId`, `depth` — present together, only on a row the
  desktop nests under a task's row, one level further in, and only when that
  task's row is in this same reply. That is a task another fan-out task
  started, and also, at any fan-out depth setting, an agent started from Quick
  Launch's "current checkout" while a task workspace was picked: it nests under
  that task's row. `parentTaskWorkspaceId` equals `ownerWorkspaceId` and names a task
  row; `depth` is the task's level under its top-level workspace (2 for a task
  of a task, 3 below that, at most 8). Such a task is never `nested`, carries
  no `nestedUnder` and counts in no `taskSummary`: draw it under the
  `parentTaskWorkspaceId` row, and roll its waiting state up into that row and
  every row above it yourself, so a folded row still shows a task waiting
  further down. When either field is absent, draw the task as `nested` alone
  says (a desktop too old to send them leaves it at the top level).
- `taskSummary` — on an owner row with at least one `nested` task only:
  `{tasks, needYou, toReview, finished}`, the sidebar's rollup line computed
  over exactly the rows of this reply that are `nested` under it. `needYou`
  counts tasks waiting on the user, `toReview` counts open tasks whose every
  agent pane reported complete (Fleet's "Ready to review"), and `finished`
  counts tasks whose every agent pane reported complete.
- `moaHandoff` — present only while a hand-off Moa proposed is waiting for the
  operator in this workspace's decision slot (the workspace whose agent would
  receive the work). Read-only notice:

  ```json
  "moaHandoff": { "agentName": "Claude Code", "title": "Fix the login redirect", "raisedAt": 1759600000000 }
  ```

  `agentName` is the receiving agent's display name (at most 64 characters),
  `title` the first non-blank line of the proposed text with control and bidi
  characters removed (one line, at most 80 characters), `raisedAt` epoch ms
  when the card was raised. The text itself is never sent. Show it as "Moa
  wants to hand work to <agentName>: <title>" and send the user to the desktop
  to answer it; this version offers no way to approve, edit or cancel it from
  the phone. It disappears on the next poll after the card is answered.
  Omitted, never `null`, when nothing is pending, when the desktop is too old
  to say, and when the desktop's reply was over its size budget (it is cut
  after `fleetTickets`, the layout trees and `moaDelegations`, before the pane
  placement).

Each `panes[]` entry of `GET /api/workspaces` also carries `paneId` (same
value and rules as on `GET /api/sessions`) when the desktop places that
session in a pane of that workspace.

Beside `paneId`, under the same condition, a `panes[]` entry also carries:

- `paneName` — the desktop sidebar's name for that pane: the user's label, or
  its `w1-1` coordinate. Same text as `panes[].paneName` in the sidebar
  snapshot. Absent when the desktop has none for it.
- `surfaceTitle` — the tab's title as the desktop sidebar's pane row reads it
  (a tab still titled after the shell that hosts an agent is left out).

And on every `panes[]` entry, desktop or not:

- `lastActivity` — ISO 8601 time of the session's last output (the same stamp
  `GET /api/sessions` reports as `lastActivity`), for an "idle 10m" label.

All three are additive and optional: older daemons never send them, and a
pane that has nothing to report omits the key rather than sending an empty
string. Nothing else in the row changes.

Top level of `GET /api/workspaces`: `activeWorkspaceId` — the workspace the
desktop is showing, present only when it is one of the listed rows.

Top level of `GET /api/workspaces`: `moaDelegations` — the jobs Moa handed to
agents, the same jobs the desktop Fleet lists as tickets. `/api/config` carries
`moaDelegations: true` when this daemon can serve the key (a desktop bridge is
wired); like `fleetSidebar` it describes support, not presence. Read-only:

```json
"moaDelegations": [
  { "taskId": "task-…", "workspaceId": "ws-…", "agentName": "Claude Code",
    "title": "Fix the login redirect", "state": "blocked", "since": 1759600000000 },
  { "taskId": "task-…", "workspaceId": "ws-…", "agentName": "Codex CLI",
    "title": "Add the retry test", "state": "done", "since": 1759590000000 }
]
```

- **Which jobs.** A job Moa handed off (operator-approved or automatic) that
  has an A2A task. With a 5.0 desktop's factory on, the jobs are the factory's
  dispatch handoffs instead and `taskId` is a handoff id (see *The agent
  factory* below). Every open job (`working`, `blocked`) however old, plus jobs
  that ended (`done`, `failed`) within the last 24 hours. At most 20, newest
  `since` first; past 20 the oldest are left out. A hand-off Moa only proposed
  is not a job yet: it is the `moaHandoff` notice on its workspace row.
- `taskId` — the A2A task id. Stable for the job's life; key rows by it.
- `workspaceId` — the workspace doing the work. It may name a workspace that is
  not in `workspaces[]`: finished workers' workspaces are often closed. Show
  the job anyway, with no link to the row.
- `agentName` — the receiving agent's display name (at most 64 characters):
  the name the desktop shows for the agent in that pane, else the agent the
  job was handed to, else `Agent`.
- `title` — the job's title, one line with control and bidi characters
  removed, at most 80 characters (`Untitled task` when there is none).
- `state` — `working`, `blocked`, `done` or `failed`. `blocked` means the job
  waits on someone: a Moa decision about it is pending, the task asked for
  input, or the agent's pane waits on a prompt (an approval or permission
  prompt, or a question it asked). Send the user to the desktop to answer it;
  this version answers nothing from the phone. `done` covers a job whose PR is
  waiting for review or merged; `failed`, a task that failed. Treat an unknown
  value as `working`.
- `since` — epoch ms the job last changed on the desktop's record (delivered,
  started, asked, answered, ended). A pane prompt that blocks a job does not
  move it.

The request text, the agent's report, its verification and any transcript are
never sent in `moaDelegations`, and that stays true. The same jobs' text now
travels only in `fleetTickets` (below), and only from a server started with
`--allow-transcript`. The key is an empty array when the desktop has no such
jobs, and omitted, never `null`, when the desktop is too old to say, when it
could not read its job records for this poll, and when its reply was over its
size budget (the list goes whole, right after the layout trees). Read an absent key
as "unknown", not as "no jobs": keep showing what the last poll returned.

#### Fleet tickets (`fleetTickets`, `nextScheduleAt`)

Top level of `GET /api/workspaces`: `fleetTickets` — every delegated job the
desktop Fleet shows as a ticket, of any origin, for a "what needs doing"
screen. `/api/config` carries `fleetTickets: true` when this daemon can serve
the key, the next-run key and the detail route below (a desktop bridge is
wired); like `moaDelegations` it describes support, not presence. Read-only:

```json
"fleetTickets": [
  { "id": "handoff:dec-…", "origin": "handoff", "workspaceId": "ws-…",
    "workspaceName": "api", "agentName": "Claude Code",
    "title": "Fix the login redirect", "state": "needs-you",
    "updatedAt": 1759600000000, "requestLine": "Fix the login redirect" },
  { "id": "wl-…", "taskId": "task-…", "origin": "manual", "workspaceId": "ws-…",
    "workspaceName": "wtask: retry test", "agentName": "Codex CLI",
    "title": "Add the retry test", "state": "done", "updatedAt": 1759590000000,
    "requestLine": "Add a test for the retry path", "resultSummary": "Added and green",
    "verification": "3/4" }
]
```

- **Which tickets.** The desktop Fleet's own list: every job carried by an A2A
  task (a send between workspaces, a `wtask` worker, a Git page issue, a Moa
  hand-off) plus every Moa hand-off still waiting on the operator's click. A
  plain chat message is never a ticket. Every open ticket however old, plus
  tickets that ended (`done`, `failed`) within the last 24 hours. At most 30,
  in the desktop's order: `needs-you` first, then `failed`, `working`,
  `queued`, `done`, newest `updatedAt` first within each.
- `id` — the desktop ticket id, stable for the ticket's life; key rows and the
  detail route by it. A hand-off card's id is `handoff:<decision id>`; once
  the operator hands it off, that row goes and a new one (the job) appears.
- `taskId` — the A2A task carrying the job; absent on a hand-off card.
- `origin` — `moa`, `moa-auto` (handed off without a click), `manual` (a
  send between workspaces, `wtask` workers included), `issue`, `pr`, or
  `handoff` (a proposal not yet handed off). Treat an unknown value as
  `manual`.
- `workspaceId` — the workspace doing the work; it may not be in
  `workspaces[]` (finished workers' workspaces are often closed).
- `workspaceName` — that workspace's name (at most 100 characters). The
  desktop remembers it after the workspace closes, for as long as it keeps
  the ticket in memory (it is lost when the desktop restarts). Absent when not
  known.
- `agentName` — the agent's display name (at most 64 characters), when known.
- `title` — one line, at most 80 characters (`Untitled task` when none).
  Agent-derived: a task sent without a title is titled by its request's first
  words. Without `--allow-transcript` it is replaced by a fixed label for the
  origin (`Moa task`, `Task`, `Issue task`, `Pull request task`, `Hand-off
  waiting`).
- `state` — `queued`, `working`, `needs-you`, `done` or `failed`, the
  desktop's own words. `needs-you` means a decision or an input waits on the
  operator; send the user to the desktop to answer it. Treat an unknown value
  as `working` (this daemon already maps a word from a newer desktop that way,
  and an unknown `origin` to `manual`, rather than dropping the row).
- `updatedAt` — epoch ms the ticket last changed on the desktop's record. A
  ticket's final report is new when `updatedAt` is: the phone keeps its own
  "seen" mark per `id` and `updatedAt` (nothing on the server records it).
- `requestLine` — the request's first non-blank line, at most 160 characters.
- `resultSummary` — the final report's first non-blank line, at most 240
  characters; only on `done` and `failed`.
- `verification` — verified evidence items over all items, e.g. `"3/4"`; only
  on `done` and `failed`, and only when the worker attached evidence.

`title`, `requestLine`, `resultSummary` and `verification` are agent-authored
text. A server started without `--allow-transcript` (the same gate as history
and `/turns`) leaves the last three out, sends the fixed label as `title`, and
sends the rest as is. Every
string is one line with control and bidi characters removed. The key is an
empty array when there are no tickets, and omitted, never `null`, when the
desktop is away or too old to say, when it could not read its job records
for this poll, and when its reply was over its size budget (the text fields go
first — `title` becoming the fixed label — then the list whole, before any
older field). Read an
absent key as "unknown": keep showing what the last poll returned.

Top level of `GET /api/workspaces`: `nextScheduleAt` — epoch ms of the
earliest next run among the enabled schedules, as the desktop's schedule
list shows it. Omitted when no enabled schedule has a next run, and while the
desktop is away (the value comes from the desktop's copy of the schedules).
It can be briefly in the past while a run is starting.

```
GET /api/fleet/tickets/<id>   (Bearer; id URL-encoded)
  → 200 {ticket: {id, updatedAt, request?, result?, verification?,
                  verificationItems?: [{kind, status, summary, command?, location?}]}}
  → 403 {error: "transcript-disabled"}   server started without --allow-transcript
  → 404 {error: "ticket-not-found"}      unknown id, or one past the desktop's window
  → 503 {error: "desktop-unavailable"}   no desktop attached, one too old for details,
                                         or one that could not read its tickets just now
  → 504 {error: "desktop-timeout"} / 502 {error: "desktop-bad-reply"}
```

One ticket's full text, all of it agent-authored, so the whole route is behind
`--allow-transcript` (the 403 comes before any lookup, so it says nothing
about whether the id exists). `request` is the request as sent and `result`
the final report, both multi-line (`\n` only; other control and bidi
characters removed) and at most 4000 characters. `verificationItems` holds at
most 16 evidence items: `kind` is `command`, `inspection` or `artifact`;
`status` is `passed` / `failed` for a command and `verified` / `unverified`
otherwise; `summary`, `command` (commands) and `location` (the others) are one
line, at most 200 characters each. Any field may be absent: a ticket that has
not ended has no `result`, and the desktop keeps a ticket's text in memory
only (at most 50 tickets; a finished one until 24 hours after it ended, the
same window as the list, then the route answers 404), so
after a desktop restart a finished ticket's request and evidence may be gone
while its report (kept on the desktop's job record) remains. `updatedAt` is
the ticket version the detail belongs to; refetch when the list's
`updatedAt` moves. Responses are `Cache-Control: no-store`.

#### The Moa HQ (`role`, `moa`)

Moa is the desktop's HQ main bot. It lives in one app-owned workspace, the HQ,
which the desktop keeps out of its normal workspace list. The phone learns
which workspace that is from one key, never from a name or an id it guesses:

- `role: "hq"` — on every row that belongs to the HQ workspace, on three
  routes: the HQ's row of `GET /api/workspaces`, its row of
  `GET /api/desktop-workspaces`, and every `GET /api/sessions` row whose
  `workspaceId` is the HQ. `"hq"` is the only value; any other row has no
  `role` key. Treat an unknown value as no role. It follows the desktop's own
  rule, so it is present whenever the desktop has an HQ designated, whether
  or not Moa is switched on.
- Every pane of the HQ carries it: an HQ with several panes (or several
  tabs in one pane) has `role: "hq"` on each of those sessions, not only on
  the first.
- Work the HQ hands out is **not** HQ: a fan-out task workspace whose owner is
  the HQ (`ownerWorkspaceId` is the HQ's id, nested under it or not), and
  every session in it, carries no `role`. Those are ordinary workspaces doing
  delegated work; show them as you show any task, using `ownerWorkspaceId` /
  `nested` to place them.
- Hide `role: "hq"` rows from the normal workspace and session lists, as the
  desktop does, and decide that by `role` alone.
- Presence rules are those of every field above: from the desktop only, and
  omitted while it is not attached (or too old to say), in which case the HQ
  shows as an ordinary workspace, exactly as before.

`moa: true` in `GET /api/config` says Moa is switched on AND its HQ workspace
exists. It is **omitted, never `false`**, otherwise: Moa off, no HQ, the HQ
workspace gone, no desktop attached, or a desktop or daemon that predates it.
Read a missing key as "no Moa". On a cold daemon this answer may wait up to a
quarter of a second for the desktop's first snapshot, like the first list poll.

Approvals and decisions raised by the HQ's panes are not filtered: they reach
`GET /api/approvals`, `GET /api/events` and push exactly as any other
workspace's do, so answer them from the approvals inbox as usual even while
the HQ's rows are hidden.

#### Bot workers (`botWorker`)

A fan-out task workspace that an agent factory bot started is that bot's
worker. The desktop shows it on its Bots page only: it is not in the desktop's
workspace sidebar or Fleet, and it carries none of this section's sidebar
fields (`order`, `ownerWorkspaceId`, `nested`, …). The daemon still lists its
live panes, so its rows still come back. One additive key marks them:

```json
"botWorker": { "botId": "bot-1a2b3c4d", "taskId": "wtask-0b6c1f2e-5d4a-4e1b-9c3d-2a7f8e6b1c90" }
```

- On every `GET /api/workspaces` row of a bot's worker workspace, and on every
  `GET /api/sessions` row whose `workspaceId` is that workspace (by the
  daemon's own record, so every pane and tab of the worker carries it).
- `botId` — the bot that started the fan-out: the same id as a `bots[]`
  entry on the row of the workspace that bot belongs to (see *The agent
  factory* below). Always present.
- `taskId` — optional: the desktop's task record for the workspace
  (`wtask-…`). It is **not** an A2A task id, so it never matches a Fleet
  ticket's or a delegation's `taskId`. Absent until the desktop has the record.
- `steps` — optional, on `GET /api/sessions` rows only: what the worker did so
  far, `{ "count": 7, "seconds": 118, "last": { "verb": "ran", "target": "npm test" } }`.
  `count` is its tool calls since its conversation began and `seconds` the time
  from its first to its newest entry. `last` is the newest call: `verb` is one
  of `edited`, `ran`, `read`, `searched`, `delegated`, `skill`, `browsed`,
  `called`, `used` (word an unknown one as `used`), and `target` one line of
  plain text of at most 48 characters, or `""` when it is not shown (a command
  gives its program, with the subcommand of a few such as `git`, and nothing more). While the pane's agent works, `last` is what it does
  now. Sent only with the transcript grant (`--allow-transcript`), never for a
  task with a signed-in connection, and left out of a poll that ran out of time:
  keep the last value shown until the pane stops or a new one comes.
- Absent means one of: the row is not a bot's worker, the desktop's snapshot
  does not have it yet (no desktop attached, or the first poll after start),
  the desktop's reply was over its size budget (this list is the first thing
  cut, all at once), or an older desktop. Treat an absent key exactly as before this key existed.
- A task workspace the owner fanned out themselves is never marked: it keeps
  `ownerWorkspaceId` / `nested` as described above. No row carries both
  `botWorker` and `ownerWorkspaceId`.
- Nothing is removed: keep the rows for typing and for resuming a pane, and
  decide how to show them (hide them from the workspace list, or group them
  under the bot) by this key alone.

#### The Moa pane (`moaSessionId`)

The Moa pane is the HQ's orchestrator brain: the terminal Moa itself runs in.
It is the **one** brain pane a paired device may reach, through exactly these
routes, and only while it is named:

```
GET /api/config → { ..., moa: true, moaSessionId: "brain-<24 hex>" }
```

- `moaSessionId` — the Moa pane's session id. Present **only** beside
  `moa: true`, and only while the desktop says Moa is on, its HQ is present,
  and the HQ's brain terminal is running. It is **omitted, never `null`**,
  otherwise: Moa off, no HQ, the HQ changed or missing, no desktop attached,
  an older daemon, or before Moa's first turn (the brain terminal starts on
  its first turn, not when Moa is switched on — show "Moa has not started
  yet" rather than an error, and with `moaWake: true` offer to start it, see
  *Waking Moa from the phone* below). Treat it as opaque: never derive or guess it,
  and re-read `/api/config` rather than caching it across launches; a new
  brain terminal gets a new id.
- Only a live pane qualifies: a Moa terminal that has exited is gone at
  once, before Moa starts a new one (which gets a new id).
- The id is not a session row: it is never in `GET /api/sessions`,
  `GET /api/workspaces` or a layout tree. Learn it from `/api/config` only.

Routes that accept `moaSessionId` as `:id`, each under its usual permission:

| Route | Requires |
|---|---|
| `GET /api/sessions/:id/turns`, `GET /api/sessions/:id/turns/block` | `--allow-transcript` (`allowTranscript`) |
| `POST /api/sessions/:id/chat/messages`, `POST /api/sessions/:id/chat/cancel`, `DELETE /api/sessions/:id/chat/queue/:clientMessageId` | transcript and input (the device's `grants.input`) |
| `GET /api/sessions/:id/chat/messages/:clientMessageId`, `GET /api/sessions/:id/chat/cancel/:clientCancelId` | transcript |
| `GET /api/sessions/:id/commands?agent=<agent>` (the composer's skill list) | transcript |
| `POST /api/input?session=:id` | input |

Every other per-pane route answers the Moa pane exactly as any brain pane:
`404` — stream, resize, close, files, `turns/image`, `turns/file`, diff, git,
worktree, the legacy `commands` list (no `agent`), accounts, agent settings,
chat launch, search. Decisions Moa raises for you arrive through the
approvals inbox like any other (above).

A new answer from Moa (or its dialog opening or closing) raises
`transcript.nudge` for the Moa pane on `GET /api/events`, to a phone that has
read its `/turns`, exactly as for any pane.

**Moa's own permission dialog.** When Moa's terminal shows its own
permission dialog ("Do you want to proceed?"), the daemon raises it as a
`kind: "terminal_prompt"` approval record on the Moa pane — the same record,
shape and rules as any pane's terminal prompt (see *`terminal_prompt` — the agent's own permission dialog* above),
so a client needs nothing new to show it. The record is in `GET /api/approvals`
and its `approval` events are on `GET /api/events`.

**A device does not press it** — no answer, no decline — until the shared
parser binds Moa's dialog shapes (a separate change). Today the parser binds
the `<Tool> command` dialog shape (Bash) only, and Moa's brain cannot run
Bash, so **Moa's prompts (WebFetch, WebSearch, reads outside its home, …)
arrive as informational cards**. A device is shown **every** Moa-pane record
that way, whatever the daemon could bind (an ExitPlanMode prompt included):
no `choices`, no `promptFingerprint`, no `question` / `reason`, no
decision-v2 `form` / `formFingerprint`, no `hasDetail` — only `kind`,
`toolName`, `summary` (and `risk`) — so a client never draws a button that
always fails. Show them with the existing informational copy, e.g. "Answer
on the desktop". A press is refused and nothing is typed:

| Request | Response |
|---|---|
| `POST /api/approvals/:id` (answer) | `501 {error:"answer-in-terminal", reason:"unsupported-shape"}` |
| `POST /api/approvals/:id/answer` (`decision-v2`) | `501 {error:"answer-in-terminal", reason:"unsupported-shape"}` |
| `POST /api/approvals/:id/decline`, within 1.5 s of the record's creation | `425 {error:"answer-too-soon", effect:"none"}` |
| `POST /api/approvals/:id/decline`, after that | `409 {error:"prompt-unverified", effect:"none"}` |
| `POST /api/approvals/:id/decline`, already answered on the desktop | `409 {error:"already-answered", effect:"none"}` |

Both answer routes refuse with that `501` whatever the client declared. A
decline meets the route's usual checks first: `501 {error:"answer-in-terminal",
reason:"no-capability"}` without `terminal-prompt-decline`, `403` without the
input grant. The desktop's Moa chat answers the record; its answer settles
it for the phone too. While it is up:

- `/turns` reports `chat.blocked` as `{by: "terminal"}` — never
  `{by: "approval", approvalId}`, since a device cannot press it — before
  and while the record is up; `chat.blocked` / `chat.unblocked` follow on
  `/api/events`;
- `POST …/chat/messages` answers `409 {error:"chat-blocked", result:"blocked",
  blockedBy:"terminal", effect:"none"}`, and a send already admitted is
  refused before Enter (`authorization-expired`);
- `POST /api/input` answers `409 {error:"terminal-prompt-active",
  effect:"none"}` for anything but ESC (`\x1b`) or Ctrl-C (`\x03`), which only
  decline the dialog;
- `POST …/chat/cancel` still works (it is ESC).

Revocation: switching Moa off, changing the HQ, or the HQ going missing closes
the Moa pane on the daemon at once — before the desktop's own lists catch up.
Its pending prompt record expires with it (the `expire` event and
`chat.unblocked` still reach a phone that was shown the card), and from then
on the record and its routes answer `404` to a device, like any brain pane's.
From then on every route above answers it as any brain pane: `404
{error:"session not found"}` (`{error:"pane-not-found"}` on cancel, its
receipt and dequeue).
A request already in flight re-checks after each wait: a send or raw input
whose body arrives after the withdrawal answers `409
{error:"pane-incarnation-changed"}` with nothing typed; a send cleared at
admission but withdrawn before its first write answers
`{error:"authorization-expired", effect:"none"}`; a queued message is dropped
at delivery; a `/turns` read answers `404`. On any of these, re-read
`/api/config`: no `moaSessionId` means Moa is closed.

#### Waking Moa from the phone (`moaWake`, `/api/moa/messages`)

`moaSessionId` exists only once Moa's brain terminal runs, and the desktop
starts that terminal on Moa's first turn. A phone can be that first turn: its
first message starts the brain and becomes the brain's first prompt.

```
GET /api/config → { ..., moa: true, moaWake: true }
```

- `moaWake: true` — `POST /api/moa/messages` can start Moa here. Present only
  when **all** hold: `moa: true`, no `moaSessionId` yet, the attached desktop
  supports the wake (it announced `moa.wake`), `--allow-transcript`, and this
  caller holds input (the same gates as a chat send). Omitted, never `false`,
  otherwise. With `moaSessionId` present the same route still works (below);
  `moaWake` only says the brain can be started from here.
- `moaWakeBlocked` — a string naming why a wake would be refused right now,
  served **instead of** `moaWake` (never both) where every `moaWake` gate above
  holds but the desktop knows the wake would fail. Today the only value is
  `"moa-mode-off"`: the HQ workspace's agent mode is off, so the wake would
  end `409 moa-mode-off`. Show that reason (for example "Turn on Moa's agent
  mode on the desktop") instead of offering a send that fails. Treat an
  unknown value as blocked with a generic reason. A 5.0 desktop adds
  `"no-hq-bot"` and `"factory-off"`, served without `moa` (see *The agent
  factory* below). Omitted when nothing blocks
  the wake, when any other `moaWake` gate fails, when the desktop could not
  read the mode, and by older daemons or desktops — read its absence as
  today's `moaWake` rule. Like `moa`, it reflects the desktop's sidebar
  snapshot, so a mode change on the desktop shows up within a poll or two;
  `POST /api/moa/messages` still answers `409 moa-mode-off` if the mode
  turned off in between.

```
GET /api/config → { ..., moa: true, moaWakeBlocked: "moa-mode-off" }
```

**`POST /api/moa/messages`** `{clientMessageId, text}` — a message to Moa
whether or not its brain runs yet. Exactly these two fields (another field is
`400 invalid-chat-request`). Requires transcript and input, like
`POST …/chat/messages`; the operator token may use it too (logged as the
operator, not as a device). `clientMessageId` follows the chat send rules
(`<13-digit ms>-<lowercase uuid>`, unused for 24 h): malformed is `400
{error:"invalid-chat-request", detail:"clientMessageId", effect:"none"}`,
too old is `400 {error:"message-id-expired"}`. `text` has the chat send limit
and the same refusal: more than 16,000 UTF-16 code units is `400
{error:"text-too-long", result:"error", limit:"units", effect:"none"}`; blank is
`400 invalid-chat-request` (`detail:"text"`). All of these are checked before
anything is recorded or sent. Send the text as typed: the daemon and the
desktop add nothing to it.

The daemon answers, in this order:

1. **The id was already used for a wake** (same caller): the recorded answer
   again, with `replayed: true` — never a second turn, even when the Moa pane
   appeared since. Same id with different text: `409
   {error:"message-id-reused"}`. Still in flight: `202 {state:"pending",
   replayed:true}`.
   **The id was already used for a chat send to a Moa pane** (step 2 below),
   even one that has gone away since: that send's answer again, exactly as the
   chat route replays it (`200 {result:"sent", replayed:true, effect, …}`) —
   never a wake, never a second send. Same id with different text, or an id
   this caller spent on an ordinary pane: `409 {error:"message-id-reused"}`.
2. **`moaSessionId` resolves:** the message takes the chat send path for the
   Moa pane with the same `clientMessageId` (the daemon fills in
   `agentSessionId` / `historyEpoch` itself), so every answer is the one
   `POST /api/sessions/:moaSessionId/chat/messages` documents — `202
   {result:"sent", …}`, `409 chat-busy`, `409 chat-blocked`, … — and the id is
   in that pane's chat receipt too. The `chat-queue` capability applies as
   on the chat route. The pane is up but Moa has not reported its
   conversation yet: `409 {error:"moa-starting"}` with `Retry-After: 3`.
3. **No Moa pane:** the desktop starts Moa's brain with this message.

| Answer | Meaning | Retry |
|---|---|---|
| `202 {state:"accepted", clientMessageId}` | The desktop accepted the message as Moa's next turn and is starting the brain. It answers on accept, not when the turn ends (a cold start takes 20 s or more). | — |
| `409 {error:"moa-starting"}`, `Retry-After: 3` | An accepted wake is still starting the brain and its pane is not up yet. Nothing recorded. | same id, after the delay |
| `409 {error:"moa-busy", state:"failed"}`, `Retry-After: 5` | Moa is mid-turn (for example someone typed on the desktop). Nothing ran; the id is released. | same id, after the delay |
| `409 {error:"moa-off", state:"failed"}` | Moa is switched off on the desktop. Final for this id. | new id, after Moa is on |
| `409 {error:"moa-mode-off", state:"failed"}` | The HQ workspace's agent mode is off. Final for this id. | new id |
| `409 {error:"no-hq", reason, state:"failed"}` | No HQ, or it is not ready: `reason` is `not-hq`, `hq-missing` or `hq-unknown`. Final for this id. | new id |
| `503 {error:"desktop-unavailable"}` | No desktop attached, a desktop without the wake, or Moa's brain is not the terminal brain (`reason:"unsupported-vendor"`). Nothing ran; nothing recorded. | same id, later |
| `429 {error:"desktop-busy"}`, `Retry-After: 2` | The desktop bridge is full. Nothing ran; nothing recorded. | same id, after the delay |
| `202 {state:"uncertain"}` | The request reached the desktop and no answer came back (timeout, disconnect, an answer the daemon could not read). Moa may have the message. **Never re-sent** — retrying this id answers `uncertain` again. | read the receipt; send again only with a new id, and only if the user wants to |
| `409 {error:"message-history-full"}` | This caller holds the most live wake ids (512). | later |
| `409 {error:"moa-wake-failed", code, state:"failed"}` | The desktop accepted, then reported before this answer was sent that Moa never took the message (`code` as on the receipt below: `tui-dialog`, `spawn-failed`). Also the replay of any wake that failed after its accept. | new id, after fixing the cause |

Every recorded answer carries `clientMessageId`; a replay adds `replayed:
true`. Only the requests that never reached the desktop, and Moa's
`moa-busy` / `unsupported-vendor` answers (nothing ran, and the client is told
to retry), are released, so the same id can try again; every other answer is
the id's final one.

**`GET /api/moa/messages/:clientMessageId`** — the caller's own message to
Moa, whichever path carried it. Transcript only (like the chat receipt, so a
device whose input grant was withdrawn still learns how its send ended);
another device's id reads as unknown.

```
200 {clientMessageId, state, code?, moaSessionId?}
```

- `state`: `pending` (still in flight), `accepted` (Moa took it), `failed`
  (Moa did not; `code` says why), `uncertain` (may or may not have reached
  Moa; never re-sent).
- `code` on `failed`: the refusal's `error` above (`moa-off`, `moa-mode-off`,
  `no-hq`), or a failure the desktop learned after it accepted:
  - `tui-dialog` — Moa's terminal stopped on a startup screen of its own
    (folder trust, sign-in) before it read the message. It needs an answer on
    the desktop; then send again with a new id.
  - `spawn-failed` — Moa's terminal never came up.
  For a message the chat path carried, `code` is its chat error tag. Such a
  message is found by id even after the Moa pane it went to has gone away.
- `moaSessionId` — whenever the Moa pane is up, in any state (a `failed:
  tui-dialog` wake has a pane stopped on its startup screen). Use it for the
  pane's `/turns` and chat routes as usual.
- An id the daemon has no record of for this caller: `404
  {error:"unknown-message", clientMessageId}`.

Wake receipts are kept **24 hours** — the chat send receipt retention — in
their own file (the text is never stored, only a hash of it), and survive a
daemon restart; a wake that was in flight when the daemon stopped reads
`uncertain`.

**The wake's row in `/turns`.** Once the Moa pane is up, the wake's message is
the brain's first `user_text` row, and on `GET /api/sessions/:moaSessionId/turns`
it carries the wake's `clientMessageId`, exactly like a row a chat send typed
(best effort, matched on text and time) — so the phone can retire its
"sending" bubble by id.

**The `moa` event** on the global `GET /api/events` stream:
`{moaSessionId: "brain-…"}` when the Moa pane appears (or is replaced by a
new one), and `{moaSessionId: null}` when it goes away (Moa switched off, the
HQ changed, the brain exited, the desktop disconnected). Live only, like
`gate.state`: a client that reconnects re-reads `/api/config`. Every client
of the stream receives it.

**A startup screen is a dialog too.** While Moa's terminal is stopped on a
startup screen (folder trust, sign-in), the Moa pane is fenced exactly as for
its permission dialog above — `/turns` `chat.blocked` `{by:"terminal"}`,
`POST …/chat/messages` and `POST /api/moa/messages` answer `409
{error:"chat-blocked", blockedBy:"terminal"}`, `POST /api/input` refuses
anything but ESC or Ctrl-C — but no approval record is raised for it: it is
not a tool call, and only the desktop can answer it.

Every send that reaches the Moa pane from a paired device writes one
`moa-send` line to the device audit log with the device id, the pane and the
route (`chat` or `input`), never the text. It is written at the write itself:
a chat send when its text is in Moa's composer and only Enter follows, a
cancel immediately before its ESC, raw input with the bytes. A message
still waiting in the queue, or refused before anything was typed, writes
nothing. Repeats of the same device, pane and route within a minute are one
line.

Never exposed, on any route: the brain's environment, its commander token, or
its hook and MCP configuration. A device holding input can of course ask Moa
anything in its own words, as it can any agent pane.

#### The agent factory (`factory`, `rooms`, `/api/rooms`)

A daemon or desktop that predates this section omits every key and route
below, and the Moa sections above describe what it serves.

In 5.0 the desktop's Moa becomes the HQ bot of an **agent factory**: long-lived
bots bound to workspaces by role (`lead`, `triage`, `verifier`, `maintainer`,
and the HQ's `moa`). Bots have no pane and no terminal. What they say lands in
the workspace's **room**, a timeline of typed cards split into threads (one per
PR, issue, task, handoff, plan or report, plus `general`, one per bot that
has talked with the owner: its 1:1, `dm:<botId>`, and one per group chat the
owner made, `group:<groupId>`). A desktop whose
factory is switched off keeps the Moa behaviour above unchanged.

**`/api/config`.**

```
GET /api/config   (X-Wmux-Client-Caps: rooms-v1)
                → { ..., factory: { enabled: true, hqBotId: "bot-1a2b3c4d",
                    hqWorkspaceId: "ws-…", hqSessionId: "…" },
                    moa: true, moaWake: true, rooms: true }
```

- `factory` — present only while a factory desktop is attached and its factory
  has started; omitted otherwise (read a missing key as "no factory", and the
  Moa keys keep their meaning above). `enabled` — the desktop's factory switch.
  While `enabled`:
  - `hqBotId` — the bot the phone talks to (called the HQ bot below): the
    one the owner pinned in Settings › Bots while it is enabled, else the
    oldest enabled Coordinator-template bot, else the oldest enabled bot in
    any workspace. Omitted when there is none. It may be any bot, so its
    `role` in a workspace row's `bots` is whatever label that bot carries
    (the same five values as before).
  - `hqWorkspaceId` — that bot's workspace: its room is where Moa's replies
    land (`/api/rooms/<hqWorkspaceId>/cards`). It may differ from the
    `role: "hq"` workspace; take the room from this key.
  - `hqSessionId` — the HQ bot's engine session id, once it has one. Opaque:
    it is **not** a pane and no session route accepts it. It may change.
- `moa` — with the factory on: `true` exactly when an HQ bot is enabled.
  With it off: as above.
- `moaSessionId` — **never served while the factory is on**, on `/api/config`,
  on `GET /api/moa/messages/:id` or in the `moa` event (which sends
  `{moaSessionId: null}`). The HQ bot has no pane, so no `/turns` or chat
  route could answer it. With the factory off: as above.
- `moaWake` — with the factory on: `true` when an HQ bot is enabled, the
  desktop announced `moa.wake` and `factory.message`, this caller passes the chat write
  gates (transcript and input), **and the `/api/config` request carried the
  `rooms-v1` client capability** (`X-Wmux-Client-Caps: rooms-v1`, alongside
  any others), whether or not the bot has ever run. `rooms-v1` says the
  client reads Moa's replies as room cards (below) instead of waiting for a
  Moa pane, which never appears with the factory on. A client that does not
  send it gets `moaWakeBlocked: "needs-app-update"` beside `moa: true` in
  place of `moaWake`.
- `moaWakeBlocked` gains three values, under the same gates as `moaWake` and
  never beside it. `"needs-app-update"` comes **with** `moa: true`: the factory
  is on and has an HQ bot, but this client did not send `rooms-v1`, so it
  cannot show Moa's replies. The other two come **without** `moa`:
  - `"no-hq-bot"` — the factory is on but no HQ bot is enabled; a send would
    end `409 no-hq`.
  - `"factory-off"` — the factory is off and the desktop has no Moa on either.
  `"moa-mode-off"` stays the factory-off, legacy-Moa value. Treat an unknown
  value as blocked with a generic reason, as before.
- `rooms` — `true` when the two room routes below answer here: the server runs
  with `--allow-transcript` and the attached desktop announced both room
  commands. Omitted, never `false`, otherwise.

**Messages to Moa while the factory is on.** `POST /api/moa/messages` is
unchanged on the wire, but the factory route wins over everything else — even
over a Moa pane that is still up. The message becomes a `human` card in the HQ
bot's room (`hqWorkspaceId`) addressed to that one bot (`hqBotId`), and a wake
queued for it; the daemon answers on queue, never on reply. The card is in
the HQ bot's 1:1 thread, `dm:<hqBotId>` (the desktop shows it in that
bot's 1:1, not in its room), and so are the replies to it: read the room
without `thread` (every card) or with `thread=dm:<hqBotId>`, not
`thread=general`:

| Answer | Meaning | Retry |
|---|---|---|
| `202 {state:"queued", clientMessageId}` | The HQ bot has the message in its queue. Its reply will be a card in the HQ room. A busy bot queues, it never refuses. | — |
| `409 {error:"no-hq", reason, state:"failed"}` | `reason:"hq-missing"`: the factory is on and no HQ bot is enabled. `reason:"hq-unknown"`: the HQ room refused the message. Final for this id. | new id, once a bot exists |
| `409 {error:"moa-busy", state:"failed"}`, `Retry-After: 5` | The factory has not finished starting, or the bot's queue is full. Nothing was queued; the id is released. | same id, after the delay |

The replay, id-reuse, `desktop-unavailable`, `desktop-busy`, `uncertain` and
`message-history-full` answers are those of the table above. With the factory
off the desktop says so and the Moa path above runs with the same id.

`GET /api/moa/messages/:clientMessageId` reads `state: "queued"` for such a
message: final, it never moves to `accepted`. There is no `cardId` yet: find
the message's own `human` card in the HQ room by its `clientMessageId`, then
the bot's replies by their `replyTo` (below), which names that card.

**`/api/workspaces`.** With the factory on, each row of a workspace that has
bots carries them, and their room's open questions:

```json
{ "id": "ws-…", "name": "wmux", "panes": [ … ],
  "bots": [ { "id": "bot-1a2b3c4d", "role": "lead", "presence": "idle", "queueDepth": 0 },
            { "id": "bot-5e6f7a8b", "role": "verifier", "presence": "running", "queueDepth": 2 } ],
  "openQuestions": 1 }
```

- `bots` — oldest first, at most 16. `role`: `lead`, `triage`, `verifier`,
  `maintainer`, `moa`. `presence`: `running` (in a turn), `idle`, `parked`
  (paused by its budget, an error or a human), `stopped` (disabled), or
  `unknown` (not started since the desktop launched — not offline). Treat an
  unknown value as `unknown`. `queueDepth` — wakes waiting for it. Omitted on a
  row with no bot.
- `openQuestions` — questions bots asked the owner (`ask_person`) that are not
  answered yet, over the workspace's whole room. Present (possibly `0`) on a
  row with a bot; omitted otherwise, and when the room could not be read. The
  questions themselves are answered through the approvals inbox as before.
- Like every sidebar field, both are dropped first when the desktop's reply is
  over its size budget.

`moaDelegations` keeps its shape, but with the factory on its rows are the
jobs the factory dispatched (a `dispatch` handoff to a bot): every open one,
plus those that ended within 24 hours. `taskId` is then the **handoff id**
(`h-…`), opaque and stable — no `fleetTickets` row carries a factory
dispatch, so no ticket's `id` or `taskId` ever equals it and the delegation is
the only row for that job; `agentName` is the bot's name; `blocked` means the
handoff's thread holds an open question; `done` an answered handoff; `failed`
a refused or expired one.

**`GET /api/rooms/:workspaceId/threads`** — the room's threads, open
questions first, then open, quiet and closed threads, each newest first. At
most 100, fewer when the titles would push the reply past 112 KiB;
`truncated: true` when threads were left out (from the end of that order).

```json
{ "workspaceId": "ws-…",
  "threads": [ { "threadId": "pr:github.com/o/r#42", "title": "Fix the login redirect",
                 "lastAt": 1759600000000, "lastSeq": 18, "cardCount": 6,
                 "openQuestions": 1, "lastKind": "question", "status": "open",
                 "unread": null } ] }
```

`status` is `open`, `quiet` (no card for three days) or `closed` (the subject
ended and nothing is open). `unread` counts cards after the owner's read
position on the desktop, or `null` when none is known (not zero). `general`
is always listed.

**`GET /api/rooms/:workspaceId/cards?thread=&sinceSeq=&limit=`** — cards in
arrival order (`seq`, increasing; never sort by `at`).

- `thread` — a thread id from the list (URL-encoded); omitted: every card of
  the room. `general` reads the general thread only. `dm:<botId>` is a
  bot's 1:1 with the owner: the owner's messages to that bot from
  its private chat (the desktop's, or the phone's to the HQ bot), its
  answers and greeting, and the cards about work it starts there (a
  coordinator's work runs in a `handoff:` thread whose `Finished` pointer
  card lands here instead of `general`); the desktop never shows
  it in the room. It is listed by `/threads` like any thread, with no
  `pr`/`issue` reference; name it after the bot, never by its id.
  `group:<groupId>` (`grp-` and 8 hex digits) is a group chat the owner made
  on the desktop: its name and its bots are served by `GET /api/bots`
  (below); without that route, name it generically ("Group chat"), never by
  its id. It
  holds the owner's messages to that group, the bots' answers and the cards
  of the work started there (a coordinator's `handoff:` thread opened there
  points back to it). Since the desktop's group chats (2026-10-15) a
  workspace's room is no conversation by itself: `general` keeps every
  earlier card, and a workspace whose room the owner had written in reads
  on as a group chat in `general`. Additive: no field, route or answer
  changed; a client that draws threads generically shows it like any other.
- `sinceSeq` — cards with a larger `seq`, and cards changed since (see
  **Changed cards** below). Omitted: the newest page. Read forward from `0`
  for the whole history.
- `limit` — 1–100, default 50.

```json
{ "workspaceId": "ws-…", "threadId": "pr:github.com/o/r#42",
  "cards": [ { "id": "c-…", "seq": 17, "threadId": "pr:github.com/o/r#42",
               "kind": "verdict", "at": 1759600000000,
               "actor": { "kind": "bot", "botId": "bot-5e6f7a8b", "role": "verifier", "name": "Verifier" },
               "title": "PASS at 3f2a9c1", "body": "Gate exit 0 …",
               "refs": { "pr": 42, "headSha": "3f2a9c1…" } } ],
  "nextSinceSeq": 17, "hasMore": false }
```

- An owner card a phone sent (`kind: "human"`, `actor.kind: "human"`)
  carries `clientMessageId`: the id it was sent under to
  `POST /api/moa/messages` or `POST /api/rooms/:workspaceId/messages`. No
  other card has one. Use it to find your own
  message, for example one that was posted but answered `moa-busy`.
- Pass `nextSinceSeq` back as `sinceSeq` for the next page; `hasMore` says
  more cards follow it. A page can hold fewer than `limit` cards: replies are
  kept under 112 KiB, so large bodies shorten a page (a forward page then says
  `hasMore: true`; the newest page keeps its newest cards).
- `kind` — every card is served, whatever its kind. The kinds today:
  - Written by a bot (`actor.kind: "bot"`): `dispatch`, `status`, `triage`,
    `verdict`, `report`, `plan`, `proposal`, `opinion`.
  - Written by the desktop for a bot, `actor` is that bot: `question` (the bot
    asks the owner; answered through the approvals inbox), `approval` (a bot
    asking the owner for an act, `refs.approvalId`; see
    [Bot approvals](#bot-approvals-apibot-approvals)), `secret_request` (a bot
    asks for a named secret, `refs.secretName`; answered on the desktop only, a
    value never appears in a room; see [Bot prompts](#bot-prompts--a-question-a-login-or-a-secret-a-bot-is-waiting-on)), `login_request` (a bot asks the
    owner to log in, `refs.label` the service and, for a website, `refs.url`
    the login page; `app` for an app of wmux's list), `routine` (a routine created or changed,
    `refs.routineId`; `actor` may also be the owner or the system), `job_changed` (a bot's
    job changed; `actor` may also be the owner; Undo is on the desktop).
  - The owner: `human` (`actor.kind: "human"`), from the desktop or a phone.
  - System cards (`actor.kind: "system"`): `fact` (something that happened,
    such as a PR opened, CI finished, a question closed, a turn interrupted
    when the app quit), `refusal` (something refused: a bot's call, a merge,
    an approved act that could not run), `budget` (a bot is out of turns or
    its wakes are held), and `status` for a merge carried out.

  A later desktop may add kinds. **Render a kind you do not know generically
  from its `title` and `body`**; never drop it. A kind is lower-case letters,
  digits and `_`.
- `actor`: `{kind:"bot", botId, role?, name?}`, `{kind:"human"}` (the owner,
  from the desktop or a phone) or `{kind:"system"}`.
- `title` — one line, at most 200 characters. `body` — markdown, at most 8,192
  characters, with control and bidi-override characters removed. Optional.
- `refs` — optional, any of: `pr`, `issue`, `headSha`, `taskId`, `botId`,
  `handoffId`, `check`, `factId`, `decisionId`, `approvalId` (an `approval`
  card's request, `apr-…`), `url` (http or https only), `botIds` (the bots the
  card is addressed to: an owner message's addressees, a bot card's mentions),
  `threadId` (the subject's thread when the card sits in another one: an
  `approval` card in `general` links its PR's thread), `routineId` (a
  `routine` card's routine), `secretName` (a `secret_request` card's env
  name, such as `NPM_TOKEN`; a name only, never a value) and `label` (a
  `login_request` card's service). No other ref reaches the phone.
- `greeting: true` — on a `question` card only: the bot's greeting question,
  asked in its first turn after the owner added it. It closes once the bot has
  a job.
- `notice` — on a system card (`actor.kind: "system"`) and on an approval card
  (`kind: "approval"`, whose actor is the bot): `{code, args?}`,
  the card's stable code and the values its words need, so the app can word
  the card in the reader's language. Served only for a code listed in
  [Room card notice codes](#room-card-notice-codes), with only the args that
  table lists for it, each of its type (a string at most 500 characters, a
  finite number). `title` and `body` stay the English text on every card:
  show the `title` for a code the app does not know, for an arg that names
  a word (`status`, `cause`, `limit`, `hop`, …) whose value the table does
  not list, and for a template whose placeholder has no arg: a listed arg
  may be absent (the desktop wrote none, or its value was not of its type).
- `approvalAction` — on an `approval` card only: the act its request asks
  for — `merge`, `push_default`, `issue_create`, `issue_close`, `comment`,
  `release`, `pr_close`, or `skill` (a skill a bot wrote for itself). A `skill`
  approval, and any action the app does not know (any lower-case name may
  come), is approved on the desktop only: show "Approve on the desktop" with
  no buttons. Absent when the desktop no longer has the request.
- `resumable: true` — on a system card whose `notice.code` is one of
  `worker.pausedResumable`, `worker.idlePausedResumable`,
  `worker.openIdlePausedResumable`, `worker.stopResolvedResumable` or
  `worker.doneResumable`, and whose
  task's worker can resume **now** (the desktop's own rule for its card's
  Resume button). Omitted otherwise: an older card for a worker resumed since
  has none, and a worker stopped again after a resume brings it back without
  a new card. Show Resume only when it is present, and send its
  `refs.taskId` to [Resuming a bot worker](#resuming-a-bot-worker-apibot-tasks).
  It is worked out at read time: a page you kept from an earlier read can be
  stale, so read the thread again after a resume.
- `state` — `open` or `resolved` on `question`, `proposal` and `plan` cards.
  `closes: true` — the card records the end of its thread's subject.
- `reactions` — in a group chat only: `[{botId, emoji, ack?: true}]`, at most
  one per bot and 16 in all. `emoji` is one of ❤️ 👍 👎 😂 ‼️ ❓ 👀 ✅ 🙌.
  - Without `ack`: a bot woken for this card reacted instead of replying.
  - With `ack: true`: the bot stayed silent, and wmux left the reaction to
    show that it saw the card.
  - Name the bot from `GET /api/bots`.
  - A reaction is display only, with nothing to answer.
  - A bot's later reaction replaces its earlier one on the same card.
  - Additive (2026-10-23): no route, answer or `protocolVersion` changed.
- **Changed cards.** When a bot reacts to a card, the card keeps its `id` and
  `seq`, and the change takes the next room seq.
  - A forward read (`sinceSeq`) after that change brings the card back with
    its new `reactions`, even when its `seq` is older than `sinceSeq`.
  - Replace the card you hold by `id`, and keep it in its place by `seq`.
    Never add a second row for an `id` you already show.
  - A forward page still lists its cards in increasing `seq`. It can hold an
    older card among new ones, and `nextSinceSeq` can be larger than the last
    card's `seq`: pass it back as it is.
  - Only reactions move a card this way. A question's `state` change shows
    only on a newest-page read, as before.
- `replyTo` — the id of a card of the same thread this one answers. A card a
  bot writes while it handles an owner message (its turn started from a
  `human` card) carries that `human` card's id, unless the bot named another
  parent or wrote the card in a different thread: its posts, and the
  `question`, `approval`, `secret_request`, `login_request`, `routine` and
  `job_changed` cards of that turn (a question queued behind another one
  carries it when it is shown). Match a bot's replies to your message by it
  rather than by order: when the owner sends two messages in a row, or
  several bots answer one message in a group room, each reply names the
  message it answers. A card from a turn no owner message started (a fact, a
  handoff, a scheduled routine run) has none, with one exception: the
  **thread pointer** below.
- **Thread pointer** — when a coordinator's work said in `general` ran in a
  thread of its own (`handoff:<id>`), main writes one `fact` card in
  `general` once that work's last result is in, or once it stopped (a relay
  that could not go on, or a bot's refusal):
  `actor: {kind:"system"}`, title `Finished: <title>` or `Stopped: <title>`,
  no body, `refs.threadId` (the work's thread, to open), `refs.handoffId`
  (the result it is about) and `replyTo` (the owner's `human` card that
  asked, when that card is in `general`). One per result. Work on the
  owner's message that a coordinator sent into another subject's thread (a
  PR's or an issue's) gets the same card in the thread the owner asked in,
  `refs.threadId` naming that subject's thread (additive, 2026-10-22: no
  field or route changed).

Both routes are read-only and need `--allow-transcript` (card text is
bot-authored), checked before anything else; no input grant. Every answer is
`Cache-Control: no-store`.

| Answer | Meaning |
|---|---|
| `200` | The page above. |
| `400 {error:"invalid-room-request", detail?}` | A malformed `thread`, `sinceSeq` or `limit`. |
| `403 {error:"transcript-disabled"}` | The server runs without `--allow-transcript`. |
| `404 {error:"room-not-found"}` | Not a workspace id, or a workspace with no bot, no room and not the HQ. |
| `503 {error:"desktop-unavailable"}` | No desktop attached (rooms live on the desktop; the daemon keeps no copy). |
| `503 {error:"rooms-unavailable"}` | The desktop cannot read rooms: too old, its factory has not started, or the room's file cannot be read. |
| `504 {error:"desktop-timeout"}` / `502 {error:"desktop-bad-reply"}` | The desktop did not answer, or answered badly. |

#### Room card notice codes

A system card's `notice.code`, an approval card's (`key.ask`, `start.ask`, `message.ask`, `resume.ask`, `files.ask`) and a question card's (`gate.stopped`) is one of these. The desktop words the card's
title from the code with the English template below, `{name}` being the
card's arg of that name; it carries the same templates in every language it
ships. A card's `body` is served as written: show it as is. A code a later
desktop adds is not served until it is listed here.

Placeholders that are not args: `{time}` is `until` (a time in epoch ms) as
a local time; `{cause}`, `{reason}` and `{verdict}` are their arg's value
worded (the values listed); a value not listed means the English `title`.

| Code | Args | English title (desktop) | Values |
|---|---|---|---|
| `worker.paused` | `title` string | `Worker paused: {title}`<br>`Worker paused` | `title`: the task's title, or its short id when it has none. The second title when there is no `title` (a card written before worker cards named their task). |
| `worker.pausedResumable` | `title` string, `kind` string | `Worker paused (resumable): {title}`<br>`Worker paused (resumable)` | `title` as `worker.paused`. `kind: "research"`: a research task (a task folder, not a worktree). |
| `worker.idlePausedResumable` | `title` string, `kind` string | `Worker paused (resumable): {title}`<br>`Worker paused (resumable)` | As `worker.pausedResumable`. |
| `worker.openIdlePaused` | `title` string | `Worker paused: {title}`<br>`Worker paused` | As `worker.paused`; the task was still working or needing input. |
| `worker.openIdlePausedResumable` | `title` string, `kind` string | `Worker paused (resumable): {title}`<br>`Worker paused (resumable)` | As `worker.pausedResumable`; the task was still working or needing input. |
| `worker.stopUnconfirmed` | `title` string | `Worker stop unconfirmed: {title}`<br>`Worker stop unconfirmed` | The stop was not confirmed; the worker still holds its slot. `title` as `worker.paused`. |
| `worker.stopResolved` | `title` string | `Worker slot freed: {title}`<br>`Worker slot freed` | Follow-up to an unconfirmed stop: the worker has stopped and its slot is free. `title` as `worker.paused`. |
| `worker.stopResolvedResumable` | `title` string, `kind` string | `Worker slot freed (resumable): {title}`<br>`Worker slot freed (resumable)` | As `worker.stopResolved`; the conversation is kept and the worker can resume. `kind` as `worker.pausedResumable`. |
| `worker.done` | `title` string, `status` string | `Worker done: {title}`<br>`Worker done` | `title` as `worker.paused`. `status`: `completed`, `cancelled` or `failed`. |
| `worker.doneResumable` | `title` string, `status` string, `kind` string | `Worker done (resumable): {title}`<br>`Worker done (resumable)` | As `worker.done`; `kind` as `worker.pausedResumable`. |
| `worker.resumed` | `title` string, `by` string, `where` string | `Worker resumed: {title}`<br>`Worker resumed` | `title` as `worker.paused`. `by`: `owner` or `bot`. `where`: `folder` or `newPane`. |
| `worker.waiting` | `title` string, `inUse` number, `cap` number, `holders` string, `bots` string, `botCount` number, `workers` string, `workerCount` number | `Worker waiting, not started` | `bots` / `workers`: names, one per line (the first few). `holders`: the same in English. |
| `worker.noReport` | — | `Worker answered without reporting its task` | — |
| `worker.stillNoReport` | — | `Worker still has not reported its task` | — |
| `worker.reportAfterEnd` | `title` string | `Worker of "{title}" reported after its task ended` | `title`: the task's title. The task stays as it ended; the bot is woken with the worker's message. |
| `worker.startFailed` | `title` string, `cause` string | `Worker for "{title}" could not start: {cause}` | `cause`: `fetch`, `worktree`, `repository`, `promptFile`, `slot`, `pane`, `setupStep` or `setup`. |
| `gate.checked` | — | `Task checked: gate passed, task completed` | — |
| `gate.passedNotCompleted` | — | `Gate passed: task not completed` | — |
| `gate.passed` | — | `Gate passed: task left open` | — |
| `gate.killed` | — | `Gate was killed: task left open` | — |
| `gate.failed` | `exit` number | `Gate failed (exit {exit}): task left open` | — |
| `gate.skipped` | `reason` string, `title` string | `Gate skipped ({reason}): task left open`<br>`Gate skipped for {title} ({reason}): task left open` | `reason`: `deps_missing`, `no_gate_command`, `gate_unavailable` or `no_changes`. `title`: the task's title, on a `no_changes` skip only (the second template); a card without it uses the first. |
| `gate.stopped` | `title` string, `command` string, `times` number, `exit` number, `item` number, `signedIn` number | `Same failure twice, stopped: {title}` | A `question` card of the bot: the task's gate failed the same way on `times` commits in a row, and its worker waits for the owner's answer, given like any question's. `title`: the task's title; `command`, `exit`: the gate's. `item`: the number of the bot's work item, when the task has one. Its one choice answers `Try again`; any other words do too. `signedIn` 1: the body shows no output, as the task is signed in to an app or a site. |
| `gate.busy` | — | `Gate already running: task left open` | — |
| `gate.noBase` | `detail` string | `No gate on the default branch yet: task left open` | `detail`: the error, in English. |
| `gate.refused` | — | `Gate refused: task left open` | — |
| `gate.notRunNoBot` | — | `Gate not run: task left open` | — |
| `gate.notRunNoWorktree` | — | `Gate not run: task left open` | — |
| `gate.notRunNoBaseRef` | — | `Gate not run: task left open` | — |
| `research.completed` | `verified` number, `total` number | `Research reported: task completed` | Body `…({verified} of {total} verified)…` when both counts are present and `total` > 0; the plain body otherwise (a card written before the grade). |
| `research.unverified` | `verified` number, `total` number | `Research reported: Not verified` | — |
| `research.notCompleted` | — | `Research reported: task not completed` | — |
| `task.merged` | `pr` number | `PR #{pr} merged: task completed` | `pr`: the merged pull request that ended the task. |
| `verify.passed` | — | `Verify gate passed` | — |
| `verify.killed` | — | `Verify gate was killed` | — |
| `verify.failed` | `exit` number | `Verify gate failed (exit {exit})` | — |
| `verify.skipped` | `reason` string | `Verify gate skipped ({reason})` | As `gate.skipped`. |
| `verify.busy` | — | `Verify gate already running` | — |
| `verify.refused` | — | `Verify gate refused` | — |
| `verify.notRunNoBot` | — | `Verify gate not run` | — |
| `verify.notRunNoWorktree` | — | `Verify gate not run` | — |
| `verify.notRunNoBaseRef` | — | `Verify gate not run` | — |
| `budget.exhausted` | `bot` string, `limit` string, `until` number | `{bot} is out of turns for this hour`<br>`{bot} is out of turns for today`<br>`{bot} is running as many workers as it may at once`<br>`{bot} has used its worker hours for today`<br>`{bot} waits: the bots are running as many workers as they may at once` | One title per `limit`, in this order: `turns_hour`, `turns_day`, `concurrent_workers`, `worker_hours_day`, `factory_workers`. `until`: when it picks up by itself. |
| `workers.full` | `bot` string, `scope` string, `inUse` number, `cap` number, `held` number | `{bot} is waiting for a worker slot: {inUse} of its {cap} are in use`<br>`{bot} is waiting for a worker slot: the bots use {inUse} of {cap}`<br>`{bot} is waiting: all {cap} tasks that can run at once are in use (including yours)` | One title per `scope`, in this order: `bot` (the bot's own worker slots), `factory` (every bot's workers counted), `wmux` (every live fan-out task across wmux, the owner's included). Not a budget limit: a slot frees when a running worker ends. `held`: 1 when the request is held and starts by itself (body `It will start automatically when one finishes. This is not a budget limit.`); absent when it was refused unheld (a batch larger than the bot's slots). |
| `workers.off` | `bot` string | `{bot} started no workers: its worker limit is 0` | A bot with no worker slots (the first run's) asked for workers: nothing was started and nothing waits. Body `Nothing was started, pushed or opened as a pull request. Allow workers in its settings, then ask it again.` |
| `key.ask` | `bot` string, `keys` string | `Let {bot}'s task use {keys}?` | `keys`: names joined by `, `; a list too long for a notice ends in `+n`, the number of names left out. Card kind `approval` (its approval's action is `key_use`): a bot wants to start tasks with keys the owner is asked about before each use. It is answered on the computer, where the whole task is shown; the phone's decision is refused with `not_on_phone`. |
| `start.ask` | `bot` string | `Let {bot} start this task?` | The same card for a start from a conversation that read both outside text and the owner's connected folders. Answered on the computer only. |
| `message.ask` | `bot` string | `Let {bot} send this to its worker?` | As `start.ask`, for a message to a running worker. |
| `resume.ask` | `bot` string | `Let {bot} resume its worker with this?` | As `start.ask`, for resuming a stopped worker with words. |
| `files.ask` | `bot` string | `Let {bot} add files to what this task may change?` | The same card for a message to a task's worker that adds files to the list agreed before the task started. Answered on the computer only. |
| `approval.onCard` | `count` number, `total` number | `Not approved yet: this request started from outside text and is approved on its card`<br>`Nothing approved yet. Requests: {total}. Started from outside text, so approved on their own card: {count}` | Under the owner's typed approval that approved nothing. `total`: the requests the words reached, `count`: those of them that are approved on their card only. The second title with `total` above 1. `replyTo`: the (first) request's card. |
| `budget.held` | `bot` string, `until` number | `Queued: {bot} is out of turns` | `until`: when it has turns again. |
| `bot.usageLimit` | `bot` string, `until` number | `{bot} hit its usage limit; it picks up again at {time}` | `{time}` is `until`. |
| `bot.error` | `bot` string | `{bot} hit an error` | — |
| `conversation.refused` | `bot` string | `{bot} could not do all of this here` | The bot was held back because its conversation has read outside text or signed-in data. On the computer the card sends the owner's message again to a new conversation, once; the card then turns `resolved`. |
| `folder.change` | `bot` string, `puts` number, `moves` number | `{bot}, changes in your folders: {puts} new, {moves} moved` | Card kind `folder_change`: a bot proposes new files and moves in folders the owner connected. `open` while it waits for the owner. It is answered on the computer only, which shows every step. |
| `folder.changeTrash` | `bot` string, `trash` number, `others` number | `{bot}, changes in your folders: {trash} to the Trash, {others} other` | The same card for a proposal that puts files into the Trash. With `others` 0 the desktop's title ends after `to the Trash`. |
| `bot.signedOut` | `bot` string | `{bot} is signed out of Claude` | Its sign-in ran out; signing in again fixes it (on the computer). |
| `task.done` | `title` string | `Task done: {title}` | — |
| `task.reported` | `title` string | `Task reported · in review: {title}` | — |
| `task.apart` | `title` string | `"{title}": its worker's report is on this card. This bot goes to the web by itself, so it was not given it.` | A task that used a signed-in connection, of a bot whose own web use is marked. The card's body is the report; the bot never sees it. Files of the report follow on a card of the bot's in the same thread. |
| `task.apartEmpty` | `title` string | `"{title}": its worker wrote no report. This bot goes to the web by itself, so it was not told.` | As `task.apart`, with no report to show. |
| `task.apartWaiting` | `title` string | `"{title}": its worker is waiting for an answer. This bot goes to the web by itself, so it was not told. Answer in the worker's pane.` | As `task.apart`; the body is the worker's question. |
| `task.apartUnknown` | — | `This bot was not told of some of its work: wmux could not check whether it used a signed-in connection. Look at its workers.` | — |
| `wake.apart` | `bot` string | `{bot} was not sent this: its conversation may hold signed-in data, and it goes to the web by itself. Start a new conversation with it.` | The body, when there is one, is what it was not told. |
| `routine.workersDropped` | `bot` string | `{bot} did not start the workers that were waiting for a free slot: their routine was paused or removed.` | — |
| `page.first` | `routine` string, `what` string, `count` number, `word` string, `cut` number | `The page is watched: {routine}` | The first look at a page a routine watches. `what`: `lines`, `part`, `comes`, `comesThere`, `goes` or `goesMissing`; `cut` is 1 when only its first part is read. Some of its lines follow in `body`, fenced: they are the page's own words. |
| `page.unreadable` | `routine` string, `why` string | `The page cannot be read: {routine}` | `why` in words in `body`: `elsewhere`, `redirects`, `sign_in`, `missing`, `status`, `not_text`, `timeout`, `private`, `unreachable`, `scripts`, `no_part`, `replaced`, `long`, `address`, `kept` or `newer`. Said once, until it could be read again. |
| `page.busy` | `routine` string | `The page changes often: {routine}` | It woke the bot often enough for that day; what else is new is told with the next wake. |
| `page.busyAll` | `bot` string | `The pages of {bot} change often` | The same for all pages of a bot together. |
| `page.anew` | `routine` string | `The page is watched from now on: {routine}` | What was remembered of it was lost. |
| `page.stuck` | `routine` string, `why` string | `The page is not watched now: {routine}` | `why` in words in `body`, several times in a row: `save` (what was found could not be saved), `queue` (the bot's queue did not take it), `cards` (the room's cards could not be read or written) or `other`. |
| `page.nothing` | `routine` string, `more` number, `pushed` number | `Nothing for you: {routine}` | The bot looked at a change of the page and found nothing for the owner. `body`: its one line, fenced, then what changed: the address and the lines, fenced, as they are the page's own words. `more`: lines that did not fit, or 0. `pushed`: 1 when a line has ↓, as it is only no longer in the watched part. Show the body behind a tap. Quiet: it is not counted in `unread` and never pushed. Fold consecutive ones of a thread into one line ("looked at 3 changes, nothing for you"). |
| `page.added` | `routine` string, `line` string | `The bot added: {routine}` | Words the bot ended a page's run with, under its report or its `page.nothing`; whole in `body`, fenced, and their start in `line`. Quiet like `page.nothing`, but not folded away with those: its line is shown. |
| `page.untold` | `routine` string, `why` string, `more` number, `pushed` number | `Not told by the bot: {routine}` | A change of the page the bot did not tell. `why`: `stopped` (the owner stopped its turn) or `silent` (it said nothing, twice). `more`: lines that did not fit, or 0. `pushed` as in `page.nothing`. The address and the lines that changed follow in `body`, fenced: they are the page's own words. |
| `task.failed` | `title` string | `Task failed: {title}` | — |
| `task.cancelled` | `title` string | `Task cancelled: {title}` | — |
| `task.stoppedByOwner` | `title` string | `Task cancelled · stopped by owner: {title}` | — |
| `task.keptFolderCleaned` | `title` string, `days` number, `kind` string | `Removed the kept folder of "{title}"` | A folder kept after the owner stopped the task, removed by wmux after `days` days with no changes. `kind`: `research` for a research task's folder (no branch); absent for a worktree, whose branch stays. |
| `task.inputRequired` | `title` string, `why` string, `agent` string | `Task needs input: {title}` | `why`: `trustDialog`, `firstRun` or `launchFailed`. `agent`: with `trustDialog`, the agent showing the dialog (`Claude Code`, `Gemini CLI`, `Qwen Code`), the `{agent}` of its words; absent on cards written before, which were Claude Code's. |
| `pr.merged` | `pr` number, `title` string | `PR #{pr} merged: {title}`<br>`PR #{pr} merged` | The second title when there is no `title`. |
| `pr.closed` | `pr` number, `title` string | `PR #{pr} closed: {title}`<br>`PR #{pr} closed` | As `pr.merged`. |
| `verdict.recorded` | `verdict` string, `pr` number, `sha` string, `bot` string | `Verdict {verdict} for #{pr} at {sha} by {bot}` | `verdict`: `pass` or `fail`. |
| `handoff.sent` | `hop` string, `to` string, `title` string, `relay` number | `dispatch → {to}: {title}`<br>`result → {to}: {title}`<br>`message → {to}: {title}`<br>`refusal → {to}: {title}`<br>`Answered → {to}: {title}` | One title per `hop`, in this order: `dispatch`, `result`, `message`, `refusal`, `answer`. `relay: 1`: wmux forwarded it (the desktop adds "(forwarded by wmux)"). |
| `thread.finished` | `title` string | `Finished: {title}` | — |
| `thread.stopped` | `title` string | `Stopped: {title}` | — |
| `skill.archived` | `skill` string | `Skill archived: {skill}` | `skill`: the skill's name. |
| `skill.toRead` | `skill` string, `version` string | `A skill waits for you to read it: {skill} {version}` | A skill too long for an approval card. It is read and approved in wmux on the computer; the phone shows the notice only. |
| `memory.digest` | `count` number | `Worth remembering from your messages: {count}` | `count`: how many lines wait. What the bots propose to remember from the owner's messages; it is answered in wmux on the computer, the phone shows the notice only. |
| `memory.tidied` | `count` number | `Tidied its notes · {count} changes` | `count`: how many changes the bot's nightly memory tidy-up applied. |
| `memory.tidyOff` | — | `Stopped tidying its notes after several failed runs; turn it on again in Memory upkeep.` | — |
| `secret.deleted` | `name` string | `Key deleted: {name}` | `name`: the key's name (never its value). |
| `secret.declined` | `name` string | `Key not available: {name}` | `name`: the key's name. The owner said on the computer that they do not have the key a bot asked for; the `secret_request` card (and the same bot's other open ones for that name) turns `resolved`, as when a key is saved. |
| `secret.allowed` | `name` string | `Allowed to use the key: {name}` | `name`: the key's name. A key the bot asked for was already stored on the computer but not for that bot, and the owner let it use the key; the open `secret_request` cards of that bot for that name turn `resolved`. |
| `secret.refused` | `name` string | `Not allowed to use the key: {name}` | `name`: the key's name. As above, but the owner did not let the bot use it. |
| `app.connected` | `app` string, `count` number | `Connected: {app} · {count} tools` | `app`: the app's name in wmux's list. The owner answered a bot's `login_request` card for it on the computer; `count`: how many of its tools the bot has. |
| `app.declined` | `app` string | `Not connected: {app}` | As above, but the owner said Not now. |
| `app.declinedKept` | `app` string | `Not connected: {app}. Your sign-in stays stored until you disconnect it in Connectors` | As `app.declined`, after the owner had signed in to it from the card. |
| `app.first` | `app` string, `bot` string | `{bot} now reads {app} itself` | Once per bot and app, under its first answer. The desktop's line has a link to the app's connection. |
| `app.looking` | `app` string | `Looking in {app}` | wmux looks up the owner's question in an app for the bot. The card is `open` while it runs and `resolved` after; Stop is on the computer. |
| `app.answer` | `app` string | `From {app}` | The answer, in `body`. It is the owner's: the bot has not seen it. |
| `app.cut` | `app` string | `Not everything from {app} fitted. Ask for less at once for the rest` | After an answer that left something out. |
| `app.notAnswered` | `app` string, `why` string | `No answer from {app}: something else was being looked up`<br>`No answer from {app}: the bot's access changed meanwhile`<br>`No answer from {app}: all keys and sign-ins are locked`<br>`No answer from {app}: the sign-in is over. Sign in again in Connectors`<br>`No answer from {app}: it does not mark its tools clearly enough to be read here`<br>`No answer from {app}: it could not be reached`<br>`No answer from {app}: you stopped it`<br>`No answer from {app}: it took too long`<br>`No answer from {app}: nothing came back`<br>`No answer from {app}: Claude cannot be used right now (sign-in or usage limit)`<br>`No answer from {app}: wmux was closed meanwhile`<br>`No answer from {app}: the bot has used up its turns for now` | One title per `why`, in this order: `busy`, `no_app`, `locked`, `sign_in`, `no_tools`, `unavailable`, `stopped`, `timeout`, `no_answer`, `no_claude`, `quit`, `budget`. |
| `app.report` | `routine` string, `app` string | `{routine} · from {app}` | The report of a routine that reads apps, in `body`; `app` may name several. The bot has not seen it. |
| `app.reportLate` | `routine` string, `app` string, `when` string | `{routine} · for {when} · from {app}` | The same, brought later than its time (`when`, as text: the computer was off). |
| `app.routineFailed` | `routine` string, `app` string, `why` string | `No report: {routine}` | Its report did not come; `why` as in `app.notAnswered`, in words in `body`. Said once, until a report came again. |
| `command.long` | — | `Not run: a command from Hermes; it is too long for a card` | A Hermes command that needs a yes and does not fit on its card. It did not run; the bot is told how to go on. |
| `command.hidden` | — | `Not run: a command from Hermes; it holds characters that do not show` | As above, for such characters. |
| `command.key` | — | `Not run: a command from Hermes; it holds a saved key` | As above, for the value of a key wmux keeps. |
| `edit.long` | — | `Not made: an edit from Hermes; it is too long for a card` | As `command.long`, for an edit of a file of which not even the first and last lines fit. |
| `edit.key` | — | `Not made: an edit from Hermes; it holds a saved key` | As `command.key`, for an edit of a file. |
| `wake.refused` | `refusal` string | `My Hermes runs only routines you set for it yourself; a bot wrote this one, so it is paused.`<br>`My Hermes runs routines only in its 1:1 chat, so this one is paused.`<br>`wmux could not check that this conversation is clean, so this run of the routine was not sent to My Hermes.`<br>`This conversation has taken in outside text, so wmux paused this routine; start a new conversation with My Hermes, then resume it.`<br>`Another bot or a guest has written in this chat, so wmux no longer sends it to My Hermes. The routine is paused.`<br>`My Hermes answers only your own messages in its 1:1 chat, so this was not sent to it.`<br>`My Hermes talks with you one to one, so a message outside its 1:1 chat was not sent to it.`<br>`wmux could not confirm this message is yours alone, so it was not sent to My Hermes.`<br>`wmux could not read this chat to check who wrote in it, so this was not sent to My Hermes.`<br>`Another bot or a guest has written in this chat, so wmux no longer sends it to My Hermes.` | A bot on My Hermes was not sent a wake. One title per `refusal`, in this order: `routineBotWritten`, `routineOutsideDm`, `routineCleanUnknown`, `routineTainted`, `roomDirtyPaused`, `notOwnerMessage`, `outsideDm`, `notAttended`, `roomUnreadable`, `roomDirty`. |
| `turn.unsettled` | — | `My Hermes did not stop the last turn cleanly, so wmux closed its connection to Hermes. Your next message reconnects, in a new conversation if this one cannot resume.` | A bot on My Hermes: its stopped turn did not end within wmux's bound, so wmux closed the Hermes process it started for the bot (never the owner's gateway). |

#### The Bots page (`bots`, `botMessages`, `/api/bots`, `/api/rooms/:workspaceId/messages`)

Additive: every route and key above is unchanged, and a daemon or desktop
that predates this section omits both keys and answers the two routes `404`.

The desktop's Bots page is a messenger: one conversation per bot (its 1:1,
`dm:<botId>`) and one per group chat the owner made, across every workspace,
newest first. These two routes give the phone the same list in one call and
let it write in any of those conversations, not only to the HQ bot.

**`/api/config`.**

- `bots` — `true` when `GET /api/bots` answers here: `--allow-transcript`
  and an attached desktop that announced the list. Omitted, never `false`,
  otherwise.
- `botMessages` — `true` when `POST /api/rooms/:workspaceId/messages` passes
  its gates for this caller: the chat write gates (transcript and this
  caller's input), and an attached desktop that takes a message for one
  conversation. Omitted, never `false`, otherwise. It does not say the
  factory is on: read `factoryEnabled` on the list.

Neither key, nor either route, depends on the `rooms-v1` client capability:
a client that calls these routes reads replies as room cards by definition.

**`GET /api/bots`** — every bot and every conversation.

```json
{ "factoryEnabled": true,
  "bots": [ { "id": "bot-1a2b3c4d", "name": "Lead", "role": "lead", "workspaceId": "ws-1",
              "enabled": true, "isHq": false, "presence": "running", "queueDepth": 1,
              "avatar": { "hue": 3, "picture": false } } ],
  "conversations": [
    { "kind": "group", "threadId": "group:grp-0a1b2c3d", "workspaceId": "ws-1", "workspaceName": "wmux",
      "name": "Release crew", "groupId": "grp-0a1b2c3d", "memberBotIds": [ "bot-1a2b3c4d", "bot-5e6f7a8b" ],
      "lastAt": 1759600000000, "lastSeq": 42, "lastPreview": "PR is green",
      "lastActor": { "kind": "bot", "botId": "bot-1a2b3c4d", "role": "lead", "name": "Lead" },
      "unread": null, "openQuestions": 0 },
    { "kind": "dm", "threadId": "dm:bot-1a2b3c4d", "workspaceId": "ws-1", "workspaceName": "wmux",
      "name": "Lead", "botId": "bot-1a2b3c4d", "memberBotIds": [ "bot-1a2b3c4d" ],
      "lastAt": 1759500000000, "lastSeq": 40, "lastPreview": "Can you fix the login?",
      "lastActor": { "kind": "human" }, "unread": 2, "openQuestions": 1,
      "work": [ { "threadId": "handoff:hof-7c1d2e3f", "rootCardId": "c-1759400000100-a1b2",
                  "delegateBotId": "bot-5e6f7a8b", "state": "review", "title": "Fix the login redirect",
                  "latestCardId": "c-1759450000000-c3d4", "latestPreview": "PR #57 is up",
                  "steps": 4, "lastAt": 1759450000000,
                  "refUrl": "https://github.com/acme/app/pull/57" } ] } ] }
```

- `factoryEnabled` — the desktop's factory switch. Off, the bots are paused:
  the list is still served (the desktop shows it read-only), no bot is
  `isHq`, and a send answers `409 factory-off`.
- `bots` — every bot, oldest first (at most 64), switched off ones too.
  - `role`, `presence`, `queueDepth` — as on `/api/workspaces` rows above.
  - `enabled` — `false`: switched off on the desktop. Its 1:1 stays listed
    and readable, and a send to it answers `409 no-recipient` (`bot-off`).
  - `isHq` — the bot `POST /api/moa/messages` reaches (`factory.hqBotId`).
  - `avatar.hue` — the bot's identity slot, `0`–`7`, kept for its life: its
    Mochi character and colour, in the desktop's order (`0` Loaf `#3d6ff5`,
    `1` Nova `#5b5bd6`, `2` Plume `#7c4ddb`, `3` Wink `#9d3fd1`, `4` Momo
    `#c0359f`, `5` Pip `#0b8fb0`, `6` Koa `#2a8fd8`, `7` Nub `#5a6b8c`).
    `null` only for a profile the desktop has not given one yet.
  - `avatar.picture` — the owner set a picture for the bot, which the desktop
    draws instead of the character. The picture itself is not served; draw
    the character.
  - `guestWorkspace` — `true` when the bot is in a guest workspace: external
    guest bots may join its conversations, and its turns run under guest
    rules. Absent otherwise. Mark the bot (and its conversations) as guest;
    the owner may read and post there as anywhere.
- `conversations` — at most 200, newest first: by `lastAt`, a tie by the
  row's key (`bot:<botId>` or `group:<groupId>`) in string order, as the
  desktop sorts them. Fewer when
  the reply would pass 112 KiB; `truncated: true` when the oldest were left
  out.
  - `kind` — `dm` (a bot's 1:1) or `group` (a group chat).
  - `threadId` — the conversation's own thread, the one to read with
    `GET /api/rooms/:workspaceId/cards?thread=` and to post to: `dm:<botId>`,
    `group:<groupId>`, or **`general`** for a group made from its workspace's
    room before group chats existed. Take it from this field; never build it
    from `groupId`.
  - `name` — a 1:1: its bot's name. A group: the owner's name for it; a
    group made from a room has none and is named after its workspace (empty
    when the workspace is not open on the desktop).
  - `workspaceName` — the workspace's name, when it is open on the desktop.
  - `guestWorkspace` — `true` when the conversation is in a guest workspace
    (as on `bots`). A message the owner posts in one names only that
    workspace's bots, and a message elsewhere names none of its bots: such a
    post answers `409 no-recipient` with `reason: "room-refused"`.
  - `botId` (a 1:1) / `groupId` (a group). `memberBotIds` — a 1:1: its bot;
    a group: its bots in the owner's order.
  - `lastAt` — the newest card's time in the conversation (its own thread
    and the threads work started there opened), wmux's own lines included;
    its creation when it has no card. `lastSeq` — that card's `seq` in its
    room (`0`: none).
  - `lastPreview` / `lastActor` — the newest message, a bot's or the
    owner's, never one of wmux's own lines: its title (one line, at most 200
    characters) and who said it (`{kind:"human"}` or `{kind:"bot", botId,
    role?, name?}`). Absent when nothing has been said. The desktop row
    writes "You: …" for the owner and, in a group, "<bot name>: …".
  - `unread` — cards after the owner's read position in its own thread, or
    `null` when none is known (not zero).
  - `openQuestions` — questions asked in its own thread that are not answered
    yet. Questions in the threads it started (`work`) are not counted: the
    phone cannot answer there.
  - `work` — the work this conversation handed off: one entry per thread it
    started (a coordinator's request thread, `handoff:<id>`), the card the
    desktop draws in its place, newest first, at most 20. Absent when there
    is none. A long list may come shortened to fit the reply (its oldest
    entries left out); a conversation is never left out for its `work`.
    Each entry, read from the newest 100 cards of the conversation's thread
    and of each started thread:
    - `threadId` — the started thread; read it with
      `GET /api/rooms/:workspaceId/cards?thread=`. Its cards, and wmux's
      `Finished: …` / `Stopped: …` line about it, are what the desktop folds
      into the card.
    - `rootCardId` — the card in the conversation's own thread the work card
      sits under, as the desktop places it: the delegating bot's message
      announcing the hand-off (its "handing this to …" reply), else the card
      before the work's first card (often the owner's request). With no card
      of the conversation before it, the work's first card read, which may
      be in `threadId`: place it by `lastAt` then.
    - `delegateBotId` — the bot the work was handed to.
    - `state` — `working` (a worker at it, or no end yet), `review` (its
      report waits for review), `waiting_on_you` (a card in it waits on the
      owner, or its worker asks for input), `done`, `failed`, `stopped`
      (cancelled). The desktop's states map one to one (`needsYou` →
      `waiting_on_you`, `cancelled` → `stopped`). It reads the work's tasks
      when the desktop lists them within 2 s, else its cards alone, so a
      busy desktop can serve a reported task whose PR merged as `review`
      rather than `done` until the next read.
    - `title` — the request's words (the hand-off's title, else the thread's
      title), one line, at most 200 characters; empty when neither is known.
    - `latestCardId` / `latestPreview` — the delegate's newest message in the
      thread and its title (one line, at most 200 characters).
    - `steps` — the cards folded into it, of those read. `lastAt` — its
      newest card's time.
    - `refUrl` — the GitHub pull request or issue it is about: one a task of
      it opened, else the newest one a card links.

A 1:1 here is its `dm:` thread. Before 1:1 threads existed the desktop's 1:1
also gathered a bot's cards from `general`; this list does not, so an old
conversation can sort a little differently on the phone.

Read-only; needs `--allow-transcript`, checked first; no input grant. Every
answer is `Cache-Control: no-store`.

| Answer | Meaning |
|---|---|
| `200` | The list above. |
| `403 {error:"transcript-disabled"}` | The server runs without `--allow-transcript`. |
| `503 {error:"desktop-unavailable"}` | No desktop attached. |
| `503 {error:"bots-unavailable"}` | The desktop cannot list its bots: too old, or its factory has not started. |
| `504 {error:"desktop-timeout"}` / `502 {error:"desktop-bad-reply"}` | The desktop did not answer, or answered badly. |

**`POST /api/rooms/:workspaceId/messages`** `{clientMessageId, text,
threadId}` — a message to one conversation from the list: `workspaceId` and
`threadId` exactly as the list gives them. Exactly these three fields. The
desktop posts the owner's `human` card in that thread, as its own composer
does: in a 1:1 for that bot alone, in a group for every member that is on.
Each bot it is for gets a wake; the daemon answers on queue, never on reply.
The card carries `clientMessageId` on `/cards`, and the bots' replies name it
by `replyTo`, as for `/api/moa/messages`. It may carry photos: see
[Photos on Bots messages](#photos-on-bots-messages-botattachments-roomattachments)
below.

Gates and body rules are those of `POST /api/moa/messages`: transcript, then
this caller's input (the operator token may use it), then the
`clientMessageId` and `text` rules and their `400`s. Also `400
{error:"invalid-chat-request", detail:"threadId", effect:"none"}` for a
`threadId` that is not `dm:<botId>`, `group:<groupId>` or `general`, and `404
{error:"room-not-found"}` for a malformed `workspaceId`. All checked before
anything is recorded or sent.

```
POST /api/rooms/ws-1/messages
{ "clientMessageId": "1759600000000-…", "text": "Can you fix the login?", "threadId": "dm:bot-1a2b3c4d" }
→ 202 { "state": "queued", "clientMessageId": "1759600000000-…", "replayed": false }
```

| Answer | Meaning | Retry |
|---|---|---|
| `202 {state:"queued", clientMessageId}` | The card is posted and every bot it is for has the message in its queue. A busy bot queues, it never refuses. | — |
| `409 {error:"no-recipient", reason, state:"failed"}` | Nothing was posted: `bot-missing` (no such bot in that workspace), `bot-off` (the bot is switched off), `group-missing` (no live group chat in that thread), `group-off` (none of the group's bots is on). Final for this id. `room-refused` (the room took no card): the id is released. | new id, once the desktop changed (`room-refused`: same id, later) |
| `409 {error:"moa-busy", state:"failed"}`, `Retry-After: 5` | The factory has not finished starting, or a bot's queue is full. Nothing was queued; the id is released. | same id, after the delay |
| `409 {error:"factory-off", state:"failed"}` | The desktop's factory is switched off. Nothing was posted; the id is released. | same id, once it is on |
| `503 {error:"desktop-unavailable"}` | No desktop attached, or one too old to take a message for one conversation (it is never sent one). Nothing recorded. | same id, later |

The replay, id-reuse, `desktop-busy`, `uncertain` and `message-history-full`
answers are those of `POST /api/moa/messages`, on the same receipts: a
`clientMessageId` is one message whichever route sent it. The same id with
the same text replays its answer (`replayed: true`) and never posts twice;
with other text, or the same text to another conversation (or to Moa), it is
`409 {error:"message-id-reused"}`. That holds after a `moa-busy` too: when a
full queue refused the wake, the card is already posted and the released id
stays that card's — send it again with the same text and thread to queue the
wake, never with a new message. An id this caller spent on a chat send to a
pane is `409 message-id-reused` as well.

There is no receipt route of its own: `GET /api/moa/messages/:clientMessageId`
reads these messages too (`state: "queued"` once queued, `failed` with
`code: "no-recipient"`, `pending`, `uncertain`).

#### Photos on Bots messages (`botAttachments`, `roomAttachments`)

Additive. A daemon or desktop that predates this omits both keys, never puts
`attachments` on a card, and refuses the field on the message route with
`400 {error:"invalid-chat-request", detail:"unknown field: attachments"}`.

**`/api/config`.**

- `botAttachments` — `true` when this caller may send photos with
  `POST /api/rooms/:workspaceId/messages`: `botMessages` holds, uploads are
  on (`allowUpload`), and the attached desktop takes photos. Gate the attach
  button on it. Omitted, never `false`, otherwise.
- `roomAttachments` — `true` when `GET /api/rooms/:workspaceId/attachments/:id`
  answers here: `--allow-transcript` and a desktop that serves photos. Draw
  photos on cards when it is present; a read-only phone sees photos it cannot
  send. Omitted, never `false`, otherwise.

**Sending.** Upload each photo first with `POST /api/upload` (§8), then send
the message with the upload names:

```
POST /api/rooms/ws-1/messages
{ "clientMessageId": "1759600000000-…", "text": "This crashes on launch", "threadId": "dm:bot-1a2b3c4d",
  "attachments": [ { "uploadId": "photo-2026-10-18T01-02-03-456Z-0a1b2c3d.jpg" } ] }
→ 202 { "state": "queued", "clientMessageId": "1759600000000-…", "replayed": false }
```

- `attachments` — 1 to 4 objects, each exactly `{uploadId}`: the file name
  (the last path segment) of the `path` an upload returned. No other form;
  never send a path. No name twice.
- PNG or JPEG only, decided by the bytes; at most 10 MiB each (the upload cap).
- `text` may be `""` when at least one photo is attached (a photo-only
  message). Without photos the text rules are unchanged.
- A `clientMessageId` stands for its text, its thread and its photos (their
  upload names, in order) together. The same id with the same photos replays
  its answer, even after the uploads expired, after uploads were switched
  off, or with a desktop that no longer takes photos; with other photos it
  is `409 message-id-reused`. A retry of a message whose card is already up
  (after `moa-busy`) needs no upload file either: the card keeps its photos.
- The desktop copies each photo into the room before it posts the card, as
  one JPEG at most 1568 px on its long edge. That copy is what the card
  shows, what you fetch and what the bot sees. It is kept by wmux as long as
  the card (90 days), not the upload's 24 hours. An agent's own conversation
  record is outside wmux and is not covered by this.
- The bot each message is for sees the photos themselves in the turn that
  answers it. A worker the bot hands the task to receives only what the bot
  tells it.

New answers, all checked before anything is posted. `effect: "none"`; the
id is not spent:

| Answer | Meaning | Retry |
|---|---|---|
| `400 {error:"invalid-chat-request", detail:"attachments"}` | Not 1–4 objects that are exactly `{uploadId}` with a name the upload routes generate, or a name twice. Also `detail:"text"` for empty text without photos. | fix the request |
| `400 {error:"attachment-not-found", index}` | The upload at `index` is not there: it expired (24 h), or was never uploaded here. | upload again, same id |
| `413 {error:"attachment-too-large", index, limit}` | Over 10 MiB. | — |
| `415 {error:"attachment-unsupported", index}` | Not PNG or JPEG. | — |
| `403 {error:"uploads-disabled: …"}` | The server runs without `--allow-upload` (match the prefix). | send without photos |
| `409 {error:"attachments-unsupported"}` | The desktop takes no photos (too old). | send without photos |
| `409 {error:"attachment-refused", reason, state:"failed"}` | The desktop could not take a photo: `missing`, `type`, `size`, or `changed` (the file was replaced after the daemon read it). Nothing was posted; the id is released. | same id, after uploading again |
| `507 {error:"attachments-full", state:"failed"}` | The room's photo store is full (2000 photos or 1 GiB). Nothing was posted; the id is released. | see below |

`attachments-full`: tell the owner the room's photo storage is full and offer
to send the message without its photos. Room photos expire with their cards
after 90 days; the owner frees room sooner on the desktop by deleting files
from `~/.wmux/factory/room-attachments/<workspaceId>/` (a card whose photo
is gone shows it as unavailable). Never retry the same message in a loop.

**On cards.** An owner card (`kind: "human"`, `actor: {kind:"human"}`) of
`GET /api/rooms/:workspaceId/cards` may carry:

```
"attachments": [ { "id": "3f2a…(32 lowercase hex)", "mediaType": "image/jpeg", "bytes": 482113, "width": 1568, "height": 1176 } ]
```

At most 4. `width`/`height` may be absent. A card with `attachments` and no
`body` is a photo-only message: its `title` is wmux's placeholder (`Photo`,
`2 photos`), so draw only the photos. Cards of other kinds never carry it.

**`GET /api/rooms/:workspaceId/attachments/:attachmentId[?variant=thumb]`** —
the photo's bytes. `--allow-transcript`, checked first; no input grant. The
desktop must still keep a card of that room carrying the id.

| Answer | Meaning |
|---|---|
| `200` | The JPEG. `Content-Type: image/jpeg`, `Content-Length`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`. `variant=thumb` answers the same copy (it is already small); scale it on the phone. |
| `400 {error:"invalid-room-request", detail:"variant"}` | A `variant` other than `thumb`. |
| `403 {error:"transcript-disabled"}` | The server runs without `--allow-transcript`. |
| `404 {error:"attachment-not-found"}` | No such photo on a kept card of that room, or its file is gone. Show the photo as unavailable. |
| `503 {error:"desktop-unavailable"}` / `503 {error:"rooms-unavailable"}` | No desktop, or one that cannot serve photos. |
| `504 {error:"desktop-timeout"}` | The desktop did not answer. |

#### Files on bot cards (`roomFiles`)

Additive. When either side predates it, `/api/config` omits the key and no
card carries `files`. The route then answers by which side is older: a
daemon that predates the route answers `404`; a newer daemon in front of a
desktop that cannot serve files (one without `workspaces.roomFile`) answers
`503 {error:"rooms-unavailable"}`. Neither means the file is missing: without
`roomFiles`, draw no file chips.

A bot hands the owner files it made (an image, a document, a video, a
spreadsheet, a report) on its own cards. The desktop keeps a copy of each in
the room, as long as the card, so the file stays when the bot's work folder
is gone.

**`/api/config`.** `roomFiles` — `true` when
`GET /api/rooms/:workspaceId/files/:id` answers here: `--allow-transcript`
and a desktop that serves files. Draw file chips on cards when it is present.
Omitted, never `false`, otherwise.

**On cards.** A bot's card (`actor: {kind:"bot"}`) of
`GET /api/rooms/:workspaceId/cards` may carry:

```
"files": [ { "id": "9c1e…(32 lowercase hex)", "name": "cardnews.mp4", "mediaType": "video/mp4", "bytes": 4194304 } ]
```

- At most 8 per card. Cards of other actors never carry it.
- `name`: the file's own name as the bot made it (no folders), at most 200
  characters. Show it; never use it as a path.
- `mediaType`: one of the types the phone may show in place: `image/png`,
  `image/jpeg`, `image/gif`, `image/webp`, `video/mp4`, `video/quicktime`,
  `video/webm`, `application/pdf`, `application/json`, `text/plain`,
  `text/markdown`, `text/csv`, `text/tab-separated-values`, `text/x-diff`.
  Anything else (unknown, or a type that can run script: HTML, SVG, XML) is
  `application/octet-stream`: offer it to save or share, never preview it.
  A card stored before a type was known keeps the type it was given (an
  older `.mp4` reads `application/octet-stream`).
- `bytes`: 1 to 10 MiB (10485760).
- Cards reach the phone only through `GET /api/rooms/:workspaceId/cards`
  (there is no room event stream), and every page of it carries `files`: the
  newest page and a forward read (`sinceSeq`) alike. A guest's own read
  (`/api/guest/v1/messages`) never carries them.

**`GET /api/rooms/:workspaceId/files/:fileId`** — the file's bytes.
`--allow-transcript`, checked first; no input grant. The desktop must still
keep a bot's card of that room carrying the id.

| Answer | Meaning |
|---|---|
| `200` | The file, streamed. `Content-Type` is exactly the card's `mediaType` (never sniffed from the bytes); `Content-Length` is exactly the card's `bytes`. Also `Content-Disposition: inline; filename*=UTF-8''<the name, percent-encoded>` (`attachment; …` for `application/octet-stream`), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`. No range requests: fetch the whole file, then preview it from the two headers. |
| `403 {error:"transcript-disabled"}` | The server runs without `--allow-transcript`. |
| `404 {error:"file-not-found"}` | No bot's card of that room carries the id, or its stored copy is gone or changed. Show the file as unavailable. |
| `429 {error:"too-many-downloads"}` | This device already has 4 downloads open. `Retry-After: 1`; retry once one ends. |
| `503 {error:"desktop-unavailable"}` / `503 {error:"rooms-unavailable"}` | No desktop, or one that cannot serve files. |
| `504 {error:"desktop-timeout"}` | The desktop did not answer. |

A body shorter than `Content-Length` (the connection cut mid-file) is a
failed download: discard it and retry; never show a partial file. A download
the phone stops reading is cut after 30 seconds without progress.

#### Bot approvals (`/api/bot-approvals`)

A bot asks the owner before a merge, a comment, opening or closing an issue,
closing a pull request without merging, or a release; the request shows as an
`approval` card whose `refs.approvalId` names it. The owner answers it here.

- **Read** (`GET`): the operator token or any paired device that is not
  revoked. No input grant is needed: the view carries no bot-written text.
- **Decide** (`POST …/decision`): the operator token, or a paired device whose
  input grant is on **and was set explicitly** — the rule of
  [Phone git write actions](#phone-git-write-actions-push-pr-create-merge).
  A device paired before grants existed reads as allowed for typing but is
  refused here until the desktop sets its grant (the Remote page, under
  Phones: Allow typing). A server
  started without `--allow-input` takes no decision from anyone. These checks
  run before the body is read and again once it is in, on the credential the
  request carries: it must still be the same caller (the operator token, or
  the same device), not revoked and still granted, or the decision is refused
  and nothing is decided. The desktop logs which device decided; the view's
  `decidedBy` stays `owner`.

`/api/config` carries `botApprovals: true` for every caller when the attached
desktop answers these routes (omitted otherwise). It does not say whether
this caller may decide; a refused decision answers `403` as below.

**`GET /api/bot-approvals/:requestId`** — the request now.

**`POST /api/bot-approvals/:requestId/decision`** — body
`{"decision": "approve" | "deny" | "undo" | "always", "ruleScope"?: "bot" | "workspace", "payloadHash"?: "<64 lowercase hex>"}`
(`ruleScope` only with `always`, `payloadHash` only with `approve`; any other
field is 400). The decision is the desktop card's: an approved merge or act
waits 10 seconds (`executeAfter`) with `undo` available, then the desktop
carries it out: a merge after re-checking the head and CI; a comment, a new
issue, closing an issue or a PR, or a release after re-checking what it acts
on (below).
`always` approves and remembers a rule for that bot (or its whole workspace)
and repository, merges only (`canAlwaysAllow`).

```json
{ "request": { "requestId": "apr-…", "action": "merge", "workspaceId": "ws-…",
               "threadId": "pr:github.com/o/r#42", "botId": "bot-5e6f7a8b",
               "repoKey": "github.com/o/r", "prNumber": 42, "headSha": "3f2a9c1…",
               "tainted": false, "state": "approved", "decidedBy": "owner",
               "decidedAt": 1759600000000, "executeAfter": 1759600010000,
               "createdAt": 1759599990000, "updatedAt": 1759600000000,
               "canAlwaysAllow": false } }
```

- `action`: `merge`, `push_default`, `issue_create`, `issue_close`,
  `comment`, `release`, `pr_close`. The desktop carries out `merge`,
  `comment`, `issue_create`, `issue_close`, `pr_close` and `release` (on
  GitHub; on GitLab only a merge); `push_default` is recorded only. A
  request a desktop older than this one stored is recorded only too (its card
  says so); it carries no `payloadHash`.
- `state`: `pending`, `approved`, `denied`, `executed`, `refused`, `expired`
  (`undo` returns an approved merge or act to `pending`). `refusal` names why
  a `refused` one was not carried out (`head-moved`: the bot must ask again;
  the card's text says it in words). A refused act is never tried again: the
  bot asks with a new request.
- `payloadHash` — on a request the desktop carries out as an act
  (`comment`, `issue_create`, `issue_close`, `pr_close`, `release`): see "An
  act's text on its card" below. Absent on a merge and on a recorded-only
  request.
- `headSha` on a `release` is the full SHA of the commit it publishes.
- `tainted: true` — the work started from outside text (an issue or PR);
  show it on the card. `decidedBy`: `owner` or `rule`.
- No bot-written text: the reason is the card's `body`, and so is an act's
  text.

##### An act's text on its card, and the hash an approval echoes

A `comment` or an `issue_create` publishes text a bot wrote, under the
owner's GitHub login. Its `approval` card's `body` shows that text whole, and
the phone approves exactly what the card shows:

- **Fences.** Each bot-text field is its own CommonMark fenced code block, in
  a fixed order: `comment` → [the body with wmux's marker line];
  `issue_create` → [the title], then [the body with wmux's marker line].
  A `release` card's payload fences are what it publishes, in one of two
  orders the card's mode decides: when a workflow at the commit runs on
  pushing the tag, the desktop pushes the tag alone → [the tag], [the
  commit's full SHA], [the workflow paths, one per line]; otherwise it
  publishes the release itself → [the tag], [the commit's full SHA], [the
  title], [the notes, possibly empty], [`release` or `prerelease`]. The
  phone needs no mode: it hashes the fences in card order.
  Fence lines start at column 0, never indented. A fence is a run of
  backticks longer than any backtick or tilde run inside its text (at least
  3), so nothing inside closes it.
- **Info strings.** A payload fence carries the info string `wmux-payload`.
  A context fence (the target issue's or PR's title as GitHub has it, and
  similar) carries `text` and is not part of the payload. `issue_close` and
  `pr_close` cards have context fences only.
- **The marker.** The body's last line is `<!-- wmux-approval:<requestId> -->`
  after a blank line (the marker alone for an empty `issue_create` body).
  GitHub does not render it; it is how the desktop finds the post again after
  a retry or a restart. It is part of the body's inner text.
- **Newlines.** `\n` only. The desktop normalises the text when the bot asks
  (line ends, trailing whitespace at the end) and refuses text with control,
  bidi or zero-width characters, a stored secret the room would redact, or
  `wmux-approval` of its own, so the bytes the card shows are the bytes
  GitHub gets.
- **`payloadHash`** is the lowercase hex sha256 of the UTF-8 bytes of the
  `wmux-payload` fences' inner texts, in card order, joined by a single
  U+0000. The inner text is exactly the lines between the opening and the
  closing fence line, joined by `\n`, with no trailing newline. For a card
  with no `wmux-payload` fence (`issue_close`, `pr_close`) it is the sha256
  of the empty string.
- **The phone** recomputes the hash from the card it displays and shows
  Approve only when it equals the request's `payloadHash`; it sends it as the
  decision's `payloadHash`. payloadHash is required on approve for every
  request that carries it: `comment`, `issue_create`, `issue_close`,
  `pr_close` and `release` (for the two closes it is the sha256 of the empty
  string). The
  desktop refuses an approval without it (`409 client_update_required`: the
  app says "Approve on the desktop") and with another one (`409 changed`:
  read the card again). A request without a `payloadHash` (recorded only,
  stored by an older build) is approved without one. Deny and undo take no
  hash.
- Typed words ("ok") and the desktop's "Approve N pending" chip never approve
  a `comment`, an `issue_create` or a `release`; a close or a merge they may,
  unless it is `tainted`: that one is approved on its card, on the desktop or
  with this route.
  No rule ever approves a `release`.

Once approved and past its Undo window, the desktop carries the act out with
the owner's gh login and re-checks, right before it writes: the login is the
one the request read, the repository still has the name and id the request
read, the target is the same issue or PR, still open, and a PR still at the
head the card showed (`refusal: head-moved` otherwise). A `release` re-checks
that the default branch is the same, the commit is still on it, the tag and
any release of it (a draft included) are still absent, every check on the
commit has passed (or there are none) and each workflow a push to the
default branch runs there (as read when the bot asked) has a push run on it,
and the release workflow and those push workflows are still enabled
(`refusal` `default-branch-changed`, `not-on-default-branch`,
`tag-taken`, `release-exists`, `checks-failing`, `checks-pending`,
`checks-not-started`, `workflow-disabled`, `workflow-unreadable`); a release
published on a tag that was made elsewhere meanwhile ends `refused` with
`published-other-target`, one published by another login with
`release-by-other`, and one published with another name or notes than the
card's with `found-different`. A release whose publish made its tag but
whose tries ran out with the release still a draft ends `refused` with
`tag-made-not-published`. A release whose draft was deleted on GitHub before
it was published ends `refused` with `draft-gone` (nothing is published, and
no new draft is made), and one whose tag name is also a branch's with
`tag-name-is-branch`. Any act whose GitHub answer had a shape the desktop
cannot read ends `refused` with `unreadable-answer`. An act no try of which
may have reached GitHub (it was never tried, or every try stopped before
anything was sent: its reads kept failing, say) ends `refused` with
`approval-stale` on its first try or sweep 24 hours or more after
`decidedAt`, or once the clock reads more than 24 hours earlier than
`decidedAt` (a clock less far behind waits, as in the Undo window); nothing was
sent, and the bot asks again with a new request if it is still wanted. An act a try of which may
have reached GitHub is not aged out: a read of GitHub settles it. Once its
reads have failed for 24 hours from its first try (12 failed reads at least),
nothing more is sent for it: a read that then finds nothing on GitHub ends it
`refused` with `approval-stale`, and while reads still cannot say it stays
`approved`, and its thread gets one `status` card saying it may be on GitHub.

`refusal` may be a list of codes joined by `, `; show one sentence per code.
A refused `release` that made a draft adds one last code saying what became
of it when it stays on GitHub: `draft-kept-tag-made` (its tag is made at the
commit, so the draft is kept for the owner to publish or delete),
`draft-kept-unchecked` (the draft could not be checked, or GitHub did not
answer about it for a day; it may still be there), `draft-kept-changed` (the draft was changed on GitHub since
wmux made it, so it is the owner's and is kept), or `draft-not-deleted`
(GitHub refused the delete: the owner deletes it on GitHub). A deleted draft
adds nothing. When the desktop quit between the refusal and that decision, or
GitHub did not answer it then, the request is first `refused` without the
code; once a later sweep makes the decision it gains it, with a new
`updatedAt` (the room gets one more outcome card).
While it runs, or
while it reads GitHub to learn whether an interrupted try went through, the
request stays `approved`; it ends `executed` or `refused`.

| Answer | Meaning |
|---|---|
| `200 {request}` | The request after the read or the decision. |
| `400 {error:"invalid-decision"}` | A malformed body. |
| `401 {error:"unauthorized", reason?}` | The credential does not authenticate (unknown, or `reason:"revoked"`). |
| `401 {error:"authorization-expired"}` | A decision whose credential no longer authenticates as the same caller once the body was read (for example, the device was revoked meanwhile). Nothing was decided. |
| `403 {error:"read-only"}` | A decision on a server started without `--allow-input` (reads still answer). |
| `403 {error:"read-only: this device was paired without permission to type", detail}` | A decision from a device without the input grant. |
| `403 {error:"read-only: this device has no explicit input grant", detail}` | A decision from a device whose grant was never set explicitly (paired before grants existed). The desktop has to set it first. |
| `404 {error:"approval-not-found"}` | No such request. |
| `409 {error:"approval-refused", code, message}` | The decision does not apply now: `not_pending`, `too_late` (the desktop has already started it), `not_ruleable`, `too_many`, `write_failed`, `client_update_required` (an act approved without its `payloadHash`), `changed` (a `payloadHash` other than the request's), `not_on_phone` (decided on its desktop card only). |
| `503 {error:"desktop-unavailable"}` / `503 {error:"approvals-unavailable"}` | No desktop, or one that cannot answer approvals (too old, factory not started). |
| `504 {error:"desktop-timeout"}` / `502 {error:"desktop-bad-reply"}` | The desktop did not answer, or answered badly. |

#### Browser help requests (`browserHelp`, `/api/browser-help`)

An agent driving a browser can hand one step back to the human
(`browser_request_help`: a sign-in, a CAPTCHA, a payment confirmation). The
desktop shows it with Done and Cancel; these routes show the same requests on
the phone and answer them.

- **Discovery**: `/api/config` carries `browserHelp: true` when the server
  runs with `--allow-transcript` and the attached desktop announced
  `browser.help`. OMITTED otherwise (an older desktop announces nothing). It
  does not say whether this caller may answer; a refused answer is `403`.
- **Read** (`GET /api/browser-help`): the transcript consent (the prompt is
  written by the agent) and any caller that authenticates: the operator token
  or a paired device that is not revoked. No input grant is needed. The list
  is the daemon's copy of the desktop's open requests, so it answers without
  asking the desktop.
- **Answer** (`POST /api/browser-help/:requestId/decision`): the transcript
  consent, and the rule of a bot approval's decision: the operator token, or
  a paired device whose input grant is on **and was set explicitly**, on a
  server started with `--allow-input`. Checked before the body is read and
  again once it is in, on the credential the request carries (same caller,
  not revoked, still granted). The request's workspace is the one the
  daemon's list holds for the id; the body never names one.

**`GET /api/browser-help`** — every open request, oldest first:

```json
{ "requests": [ { "requestId": "5d0e9b82-…", "workspaceId": "ws-…", "surfaceId": "surf-…",
                  "prompt": "Sign in to the shop, then press Done.",
                  "createdAt": 1759600000000, "deadlineAt": 1759600300000,
                  "backend": "builtin", "previewable": true,
                  "origin": "https://login.example.com", "sessionId": "pty-…" } ] }
```

- `prompt`: written by the agent. Render it as plain text, never as markup
  or a link, and do not put it on the lock screen.
- `surfaceId`: the tab the request is about; absent when the agent named none.
- `backend`: `builtin` (a wmux browser pane), `chrome` (a wmux Chrome
  profile) or `live` (the user's own Chrome, or a tab the desktop cannot
  tell apart from it).
- `previewable`: the workspace browser preview (*Workspace browser preview*)
  can show this tab now: a `builtin` pane of the request's own workspace, or
  a `chrome` tab that workspace opened; never `live`. A `chrome` row's tab is
  in the preview list only with `?chrome=1`, so a client that does not send
  it treats a `chrome` row as not previewable.
- `origin`: `scheme://host[:port]` of the tab when the agent made the
  request, pinned for the request's whole life (a later navigation does not
  change it). Absent when it was not known then: no tab, not an http(s) page,
  a Chrome that did not answer, or `live`. Absent stays absent.
- `sessionId`: the `id` in `/api/sessions` of the pane whose agent asked,
  so a client can link the card to that pane. Present only when
  `/api/sessions` lists that pane when this list is read: absent when the
  agent's pane is not known, is an orchestrator brain pane, or has closed.
  The pane may close between the two reads, so a `sessionId` your sessions
  list lacks just means no link. Absent on older desktops and daemons. Only
  in this list: never in a `browser.help` frame or a push.
- `deadlineAt`: the desktop closes the request as `timed_out` then. A
  request past it is left out of the list (and answered `409`) even before
  the desktop's next update says so.

**`POST /api/browser-help/:requestId/decision`** — body
`{"outcome": "continued" | "cancelled"}` (`continued` is Done). Any other
field, or any other value, is `400`. `200 {requestId, state}` once the
desktop settled it. The first answer wins, from any device or the desktop,
and is never rewritten. An answer to a request past its deadline is `409`;
the desktop closes it as `timed_out` on its own, and the close frame follows
separately. **Never retry a decision automatically**: a lost
reply may have settled it. Read the list again instead.

**`browser.help` on `/api/events`** — one frame per request that opened
(`phase: "open"`) or closed (`phase: "close"`), with
`{requestId, workspaceId, surfaceId?, deadlineAt}` and, on a close, `state`
(`completed`, `continued`, `cancelled` or `timed_out`) when the desktop said
how it ended. No prompt and no origin: fetch the list for those. Live only
(§4): never in the backlog and not replayed, so read `GET /api/browser-help`
on every reconnect. Sent only under `--allow-transcript`. When the desktop
disconnects, its requests close with no `state`; they open again if it
returns with them still open.

**Push**: a device that registered `browserHelpPush` and may answer gets a
push when a request opens and a retraction when it closes (§7, *Browser
help*).

| Response | Meaning |
| --- | --- |
| `403 {error:"browser-help-disabled"}` | The server runs without `--allow-transcript`. |
| `403 {error:"read-only"}` / `403 {error:"read-only: …"}` | No `--allow-input`, or this device may not answer (see above). |
| `401 {error:"authorization-expired"}` | The credential stopped authenticating as the same caller while the body was read. |
| `400 {error:"invalid-decision"}` | The body is not exactly `{outcome}`. |
| `404 {error:"browser-help-not-found"}` | No open request with that id. |
| `409 {error:"browser-help-closed"}` | It already ended (answered, timed out or completed). |
| `503 {error:"desktop-unavailable"}` | No desktop, or none that published its requests. |
| `504 {error:"desktop-timeout"}` / `502 {error:"desktop-bad-reply"}` | The desktop did not answer, or answered badly. Do not retry; read the list. |

#### Resuming a bot worker (`/api/bot-tasks`)

When an idle or finished worker is stopped to free its agent slot, wmux keeps
its folder and conversation, and its room card offers Resume (`resumable`
above). This route is that button: main runs the resume the desktop's button
runs, with the same checks and the same agent slot.

- **Who**: the rule of a bot approval's decision. The operator token, or a
  paired device whose input grant is on **and was set explicitly**, on a
  server started with `--allow-input`. Checked before the body is read and
  again once it is in, on the credential the request carries (same caller,
  not revoked, still granted). Any caller that authenticates is the owner's
  token or one of the owner's devices: there is no other "not the owner"
  answer than the `401`s and `403`s below. A resume that has to open a new
  workspace in the task's worktree (its pane was closed) needs no other
  grant.
- **Discovery**: `/api/config` carries `workerResume: true` for every caller
  when the attached desktop answers the route (omitted otherwise). It does not
  say whether this caller may resume; a refused one answers `403`.
- **Factory switch**: a resume works with the desktop's factory switch off
  (`factoryEnabled: false`), as the desktop's button does, while a message to
  a bot is refused then (`409 factory-off`).

**`POST /api/bot-tasks/:taskId/resume`** — body
`{"clientRequestId": "<13-digit ms>-<lowercase uuid>"}` (the chat send id
format; any other field is `400`). `taskId` is the card's `refs.taskId`.

```json
{ "state": "resumed", "taskId": "wtask-…", "workspaceId": "ws-…", "sessionId": "…",
  "clientRequestId": "1760900000000-0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d", "replayed": false }
```

- `workspaceId` — the workspace the worker runs in: a new one when its pane
  had been closed. `sessionId` — the worker's pane (`/api/stream?session=`).
- Then a `worker.resumed` card (`notice.args.by: "owner"`) lands in the task's
  thread with the same `refs.taskId`. It has no `closes`: the task goes on.
  The earlier card loses `resumable` on the next read. No `/api/events` event
  is sent for room cards; read the thread again after the reply.

**Request ids.** One id per tap; send the same id again only to retry that
tap. The desktop keeps a receipt per caller (the device, or the operator
token) and id for 10 minutes, the id's own window from its time prefix (an id
outside it is `400`, so a forgotten receipt never resumes twice):

- The same id while the first request runs waits for it and answers with its
  outcome. The same id after a success answers that `200` again with
  `replayed: true`. Nothing starts a second time.
- The desktop waits up to 10 s for a resume, then answers `busy` while it goes
  on; the same id later gets its outcome (a late success is replayed too).
- A refusal is not kept: the same id checks again, and a worker that did
  start answers `already_running`.
- After `504 desktop-timeout` the resume may still finish: send the same id
  again. After a desktop restart the receipt is gone, and a repeat answers
  `409` `already_running`: for your own retried id, read that as done and
  read the thread.
- The same id for another task is `409 request-id-reused`.

| Answer | Meaning |
|---|---|
| `200 {state:"resumed", …}` | Resumed (or `replayed: true`: this id's earlier success). |
| `400 {error:"invalid-resume-request", detail?}` | A malformed body, or a `clientRequestId` that is malformed or outside its window. |
| `401 {error:"unauthorized", reason?}` | The credential does not authenticate (unknown, or `reason:"revoked"`). |
| `401 {error:"authorization-expired"}` | The credential no longer authenticates as the same caller once the body was read. Nothing ran. |
| `403 {error:"read-only"}` | A server started without `--allow-input`. |
| `403 {error:"read-only: this device was paired without permission to type", detail}` | A device without the input grant. |
| `403 {error:"read-only: this device has no explicit input grant", detail}` | A device whose grant was never set explicitly. The desktop has to set it first. |
| `404 {error:"task-not-found"}` | Not a task id, or no such task. |
| `409 {error:"resume-refused", code, message, cap?}` | The resume does not apply now; see `code` below. |
| `409 {error:"request-id-reused"}` | This caller used this id for another task. |
| `429 {error:"resume-busy"}` | Too many receipts held; try again later. |
| `503 {error:"desktop-unavailable"}` / `503 {error:"resume-unavailable"}` | No desktop, or one that cannot resume (too old, factory not started). |
| `504 {error:"desktop-timeout"}` / `502 {error:"desktop-bad-reply"}` | The desktop did not answer in time (the outcome is unknown: retry with the same id), or answered badly. |

`resume-refused` codes (show an unknown one from its `message`). After
`no_slot` or `already_running`, read the card's thread again: its
`resumable` says whether Resume is still offered.

| `code` | Meaning |
|---|---|
| `already_running` | The worker was resumed already, or an agent or another command runs in its pane or worktree. |
| `not_reclaimed`, `no_conversation` | Nothing to resume: wmux did not stop this worker, or recorded no conversation for it. |
| `pane_gone`, `worktree_gone`, `moved`, `unknown_state` | Not resumable from here: the pane is closed with no way to reopen it, the worktree is gone, the pane left the task folder, or what runs in the pane cannot be told (resume on the desktop). |
| `no_slot` | Every agent slot is in use; `cap` is the limit. A slot frees when a worker ends. |
| `busy` | Another resume of this task, or a close of its panes, is under way, or the desktop stopped waiting (10 s) for this one, which goes on: retry with the same id for its outcome. `Retry-After: 5`. |
| `not_typed`, `not_reopened`, `not_now` | The resume began but could not finish. wmux stops a worker it had already reopened; until that stop lands the task reads as resumed. Read the thread, then try again. |

#### Workspace layout tree

`layout` — per workspace row, the desktop's split layout for that workspace:
how its panes are split, how big each is, which tabs each pane holds and which
one it shows. Read-only, additive, and under the same presence rules as every
field above; an absent `layout` means "draw this workspace flat from
`panes[]`", exactly as before. No `/api/config` flag announces it — the key's
presence on a row is the signal, and a daemon that serves the web client ships
that client in the same build. `PHONE_PROTOCOL_VERSION` is unchanged.

```ts
type Layout = {
  root: Node;
  activePaneId?: string;   // the desktop's focused pane, only when it is a leaf of root
  unplaced: string[];      // sessionIds of this row's panes[] that no leaf holds
};
type Node =
  | { kind: 'split'; direction: 'horizontal' | 'vertical'; sizes: number[]; children: Node[] }
  | { kind: 'leaf'; paneId: string; surfaces: Surface[]; activeIndex?: number };
type Surface = {
  surfaceId: string;       // desktop tab id: stable across polls, unique in the tree
  kind: 'terminal' | 'browser' | 'editor' | 'diff' | 'git' | 'review' | 'remote-terminal' | 'other';
  ptyId?: string;          // terminal only: a sessionId of this same row's panes[]
  title?: string;          // non-terminal only: at most 100 characters, one line
};
```

- `direction` uses the desktop's word: `horizontal` lays the children side by
  side (columns), `vertical` stacks them (rows).
- `sizes` has one entry per child, in percent, in whole hundredths (0.01)
  that sum to exactly 100, none below 0.01. A desktop split with no or
  mismatched sizes arrives as an equal split (e.g. 33.34 / 33.33 / 33.33),
  which is what the desktop draws for it.
- A leaf's `paneId` is the same value `panes[].paneId` carries. `surfaces` are
  the pane's tabs in the desktop's order; `activeIndex` is the tab the pane
  focuses, present whenever `surfaces` is non-empty. It may be a browser or
  editor tab.
- `surfaceId` is the desktop's own tab id. It stays the same across polls for
  as long as the tab exists, so key tabs (and any per-tab view state) by it;
  a tab that moves to another pane keeps it.
- A pane holding both terminal and browser tabs is drawn by the desktop as a
  side-by-side split inside the pane: the terminal side shows the focused
  terminal tab (else the first terminal tab), the browser side shows the
  focused browser tab (else the first browser tab), and a focused
  diff/editor/remote tab covers both. That split starts at 50/50 and its
  ratio is not stored anywhere, so `kind`, order and `activeIndex` are all a
  reader needs to reproduce it.
- A terminal tab carries `ptyId` only — its title is that session's
  `surfaceTitle` on `GET /api/sessions`. A terminal tab **without** `ptyId`
  is a slot whose session this row does not list: still spawning, the
  orchestrator brain, gone, or running in another workspace by the daemon's
  record. Keep the slot so tab order and `activeIndex` stay true, and draw a
  placeholder for it. Every `ptyId` in a tree is a live session of that same
  row, and appears at most once.
- A non-terminal tab carries its title only (no URL, no file path). There is
  nothing to stream for it; draw a static tab. Treat an unknown `kind` as
  `other`.
- `unplaced` lists the row's sessions that no leaf holds — a stashed pane's
  tab (stashed panes are not part of the layout), or a session the desktop
  has not placed yet. Draw them apart from the tree (e.g. a trailing
  "Not in layout" group) so every listed session stays reachable.
- The pane cols/rows stay desktop-owned (see *Resizing a pane*): the tree
  tells you the arrangement, not a geometry you can impose.

Bounds, enforced by the desktop and again by the daemon: depth ≤ 16 (the root
is 1), ≤ 512 splits and leaves together, ≤ 64 leaves, ≤ 64 children per split,
≤ 64 tabs per leaf and ≤ 512 tabs per tree. A tree over any bound, with bad
sizes, a missing or duplicate `surfaceId`, a duplicate pane or session id, an
out-of-range `activeIndex` or an unsafe title is not sent at all; the row and
its flat `panes[]` stay. A single terminal tab whose session id the desktop
cannot send safely loses only its `ptyId`.

Size budget: the layout trees are the first thing cut when the desktop's reply
is over its budget, largest tree first, before pane placement, titles and pane
rows. A tree is never sent with pane placement, titles or pane rows cut, so a
`layout` you receive is always backed by a full `panes[]`.

#### Browser app (`/`)

**The native iOS app does not use any of the HTML pages below.** It talks to
the JSON/SSE routes in this document directly; the pages are the daemon's
browser clients, and nothing in them is part of the native contract.

`GET /` (also `/index.html` and `/app`) is the browser app: the desktop
renderer's own components (sidebar, workspace rows, surface tabs, split layout,
terminals, theme and fonts), built by `vite.web.config.ts` and inlined by
`scripts/build-daemon-web.mjs` as two scripts and one style block. It mirrors
the tree above — it reads `GET /api/workspaces` and `GET /api/sessions` every
2.5 s, one after the other — and changes no structure (no split, close, rename
or reorder). `GET /classic` is the flat client that used to live at `/`, and
`GET /pair` is that same classic page opened on its pairing screen. A daemon
whose app page was not built serves the classic page at `/`.

- The first script (es2017) stores `?token=` under the same key the classic
  page uses and installs a deny-by-default `window.electronAPI`: static values
  (`platform`, `systemLocale`, `windowsBuildNumber`, `browser.getBackendSync`),
  no-op subscriptions (`events.publish`, `daemon.onConnected`) and the terminal
  members listed below; every other member (`pty.create` / `dispose` /
  `promote` / `resize`, `shell.*`, `accounts.*`, `dialog.*`, …) returns a
  rejected promise and is never wired to the daemon. It also installs a
  `window.clipboardAPI` on the browser clipboard (secure contexts only) and
  registers `/sw.js` in a secure context, as the classic page does.
- No stored credential → the page asks `GET /api/config` with no credential.
  A 200 means a trusted sign-in proxy vouches for it (`wmux web
  --trust-proxy-*`): the page runs with no token, sends no `Authorization`
  header, opens streams with no `?token=` or ticket, and uses
  `redirect: 'manual'`, so an ended sign-in (a redirect to the identity
  provider) reloads the page through the sign-in. Anything else → `/classic`.
- A 401 for a stored token goes to `/classic`, unless that same probe now
  answers 200: then the token is dropped and the page boots again from `/`.
  A browser that cannot run the es2022 bundle (iOS before 16.4) → `/classic`.
  After pairing, the classic page lands on `/` again (and an old browser falls
  straight back).
- Terminals are the desktop's own `Terminal` component over the web routes:
  - A pane's stream (`GET /api/stream`, with a stream ticket for a device
    credential — `<deviceId>.<secret>` — `?token=` for the operator token,
    which never asks for a ticket, and nothing for a proxy session, whose
    cookies reach the sign-in proxy) is open only while the pane is shown and its
    terminal reports itself visible; it closes on hide. A device credential
    never goes into the URL: no ticket, no stream.
  - Inline images (sixel / iTerm2) are off in the browser: the image decoder
    needs WebAssembly, which the page's CSP does not allow.
  - At most **4** panes stream at once (the daemon allows 8 streams per
    principal, the browser 6 HTTP/1.1 connections per origin). A shown pane
    beyond that shows a placeholder with "Show live", which takes the slot of
    the least recently activated pane; a freed slot goes to the longest waiter.
    At phone width only the selected pane is shown, so only it streams.
  - The grid is the desktop's: cols/rows from `/api/sessions` and the stream's
    `meta` (including mid-stream resize metas). The page fits the **font size**
    to its box — never a CSS transform, which would misplace mouse reports — and
    never asks to resize a pane.
  - Each `snapshot` is replayed as one write starting with RIS (a re-opened
    stream repaints instead of stacking). Queries the snapshot replays are
    not answered (the viewer answers none — see below). The stale-mode reset
    uses the shared gate (`commandRunning`,
    `resumeAgent` from `meta`) capped at the alive-shell set: mouse and focus
    reporting are cleared, bracketed paste (`?2004`) never is.
  - `hostPlatform` in `/api/config` is the daemon's `process.platform`
    (`darwin`, `win32`, `linux`): the browser app folds keyboard-protocol
    negotiation by the pane's host, not by the browser's OS.
  - The page re-reads `/api/config` every 10 s (backing off on failure), so a
    failed first read or a changed grant does not stick; until the first
    answer the page shows "Checking input…", and a read-only caller sees a
    "Read-only" chip.
  - Keystrokes go to `POST /api/input` in order per pane, only while this
    caller may type; a read-only caller's terminal sends nothing, and never
    arms mouse reporting (the drag selects text instead). Keys typed while a
    snapshot is being parsed wait for it. A delivery that fails or cannot be
    confirmed (409, other 4xx, 5xx, no answer) stops that pane's input and the
    page says so, with how many keystrokes were not sent and a Resume button.
    An unconfirmed keystroke is never re-sent (it may have arrived); input
    receipts are not used per keystroke (two durable writes each, 10 000 a day
    shared by every client).
  - The browser terminal is a viewer and **answers no terminal query** (DA,
    DSR/CPR, DECRQM, XTVERSION, DECRQSS, OSC 4/10/11/12 `?`), replayed or live,
    and sends no focus reports: the pane's owner (the desktop's terminal)
    answers. With no desktop attached a query goes unanswered and the app
    falls back on its own timeout — a viewer that answers can type into a
    shell; one that stays quiet cannot.
  - Paste (⌘V, Ctrl+V, Ctrl+Shift+V) is the browser's own paste event, so it
    works outside a secure context; copy falls back to the legacy copy
    command there.
  - A stream the daemon keeps refusing (stream quota, expired ticket) backs
    off (1 s doubling to 30 s) and after 5 failures gives its slot up; the
    pane shows it as unavailable with "Show live" to try again.
- The page is served under its own CSP, derived from its own bytes like the
  classic page's. Both policies carry `font-src 'self'`: the app's fonts are
  served same-origin from `/app/assets/<name>.woff2` (exact file names from the
  build, immutable caching). The page makes no request to any other origin.
- The service worker keeps two offline shells under their own keys — `/` (the
  app; `/index.html` and `/app` share it) and `/classic` (`/pair` shares it) —
  precaches both, and caches the fonts on first use.

### Isolated Electron preview smoke test

Run `node scripts/run-phone-browser-smoke.mjs` from this repository with a
graphical desktop session. The runner bundles the harness into a fresh temporary
directory and starts the installed Electron with a separate user-data directory.
It does not connect to the running wmux daemon or a provider account.

The test renders a loopback fixture in an actual Electron webview and exercises
`handlePhoneBrowser` through the existing browser RPC handlers: page listing,
JPEG capture, mobile viewport (390 × 844), desktop reset, and URL navigation.
It asserts the original viewport dimensions and touch capability are restored.
It then streams the same pane (the live browser stream's builtin source):
a first frame on a still page whose geometry is the capture probe's own at a
fractional scroll offset, a tap mapped by that frame, a `url` push on
`pushState` and the `409 browser-page-changed` after it, no geometry at
125 % zoom, `hidden` and `live` around a hidden webview, and
`browser-tab-gone` when the webview is removed.
The printed artifact directory contains desktop/mobile/restored JPEGs and
`result.json`; failure or the 60-second timeout exits nonzero.

The target registry and automation lease are fixtures. This verifies actual
Chromium rendering/CDP/capture behavior, not the HTTP pairing transport, the
production registry's hidden-workspace lifecycle, or rendering on iOS. Those
remain separate integration checks.

### General file attachments

`generalFileUpload` in config advertises `POST /api/upload-file` when uploads
are enabled for this caller (`allowUpload`) and storage is wired. It uses the
same authentication, the same two grants and 403s (§8), 10 MiB body cap,
concurrency/aggregate quota and expiry as photo upload. The raw body is stored unchanged with private 0600 permissions.
It never executes or inserts the file into a pane.

The optional `X-Wmux-File-Extension` header accepts 1–12 ASCII alphanumeric
characters, lowercased by the server, defaulting to `bin`. Original filenames
and client paths are not accepted. The server generates a `file-<timestamp>-<random>`
basename; successful responses retain `{path, expiresAt}`. Managed general
files participate in the same quota and expiry sweep as managed photos.
`/api/upload` remains JPEG/PNG-only for compatibility.

### Durable input receipts

When config advertises `inputReceipts`, POST `/api/input?session=...` accepts
`X-Wmux-Input-Request-ID: <13-digit epoch milliseconds>.<UUID>` and
`X-Wmux-Pane-Incarnation: <current incarnation>`. Omit both for the legacy
204 response. Identified input returns 200 `{status:"written",replayed:boolean}`
when the PTY write returned and its receipt was persisted, or 409
`{status:"uncertain",replayed:boolean}` when a write may have occurred but cannot
be confirmed. Neither state proves the agent processed or executed the input.
409 `{error:"terminal-prompt-active",effect:"none"}` means nothing was written
and nothing was journaled; the same ID may be retried and is checked again.

Receipts bind authenticated device/operator identity, pane incarnation and exact
decoded input. Reusing an ID with different content, using an old incarnation,
invalid/expired IDs or unavailable receipt storage never falls back to a raw
write. IDs expire after 24 hours and cannot become reusable after receipt pruning.
Persisted pending entries are not replayed following a daemon restart. Input
permission and the live session are rechecked after request-body completion for
both legacy and identified requests.

Written receipts additionally carry `inputToken`, combining a server instance
epoch with the bridge's all-input revision after the write. A new continuation
may send `X-Wmux-Input-After` with that token; the server rejects it if any input
has intervened. The iOS composer requires the text receipt's token before
sending Return. Receipt replay is checked before this precondition, so a Return
already written still reconciles successfully after later keyboard activity.
Server reconstruction changes the epoch and therefore requires manual review
before continuing an incomplete old text/Return sequence. This does not lock
the desktop keyboard or establish that the prompt was empty before text input.

### Running agent settings

`agentSettings: true` advertises `GET/POST /api/sessions/:id/agent-settings`.
Both operations require input permission and transcript consent. Capability means
this daemon implements the route, not that every pane has a controllable agent.
Currently Codex panes with a daemon-owned live TUI relay are eligible; a missing
or unconfirmed selection returns `503 {"error":"unavailable"}`. Persisted resume
markers are never sufficient attribution.

GET returns `{agent,model,effort,busy,revision,models}`. `effort` can be null;
`models` contains `{model,efforts,defaultEffort}` entries. These are configured
settings for subsequent turns, not the model executing an already active turn.
Responses are not cacheable. The revision is opaque and scoped to pane, account,
process, relay, selection generation and observed settings.

POST accepts exactly `{model,effort,expectedRevision}` and returns the same
snapshot shape after a fresh runtime read confirms both requested fields.
It does not accept thread IDs, account paths, shell commands or prompt text.
`409` reasons are `stale`, `busy`, `unsupported-choice` and `unconfirmed`.
Malformed choices return 400; unsupported/unavailable sessions return 503;
permission failures use 401/403. Clients must refresh after stale/unconfirmed
results and must not automatically replay changes after uncertain transport
outcomes. Stale-view validation is optimistic, not atomic CAS with other Codex
clients. Operations are serialized per pane and limited to four concurrent panes.
Credentials and pane ownership are rechecked at asynchronous control boundaries.

Phone-created Codex panes on Unix use a private relay when an existing account
server passes initialization. Missing/stale/unready account servers use ordinary
Codex launch. Other panes may remain unavailable. Temporary socket URLs are not
persisted. The three native boot-recovery branches rebuild relay ownership for
phone-generated Codex command forms, preserving existing resume arguments.
Arbitrary shell commands, existing remote commands and unsupported platforms are
not rewritten. A recovered relay changes the scoped revision; clients must refresh.
Daemon state snapshots retain an exact foreground relay thread hint only when its
rollout exists inside that pane's account and its cwd matches. Recovery validates
that hint again. Phone-created Codex panes without a valid hint start fresh; they
do not guess with resume --last. Temporary or pending selections clear older hints.
The isolated full-daemon smoke verifies two panes in the same cwd recover their
own conversations after graceful shutdown, with restored web credentials,
stale-revision rejection, settings changes and closure. Binding persistence still
follows normal snapshot timing. Forced daemon/account-server death and shared-server
hook attribution remain integration work.

Ephemeral system threads used by the TUI for automatic titles do not change the
foreground settings target. A loaded `systemError` thread can change settings for
its next turn; an `active` thread remains busy and `notLoaded` remains unavailable.
Catalog pagination is bounded to four pages of 100 entries; incomplete or ambiguous
catalogs are unavailable rather than silently truncated.

## Host search

`GET /api/search?q=<text>&scope=<list>&limit=<n>&cursor=<c>` searches this
host's panes. It is a read: no input grant is involved.

### Advertising

`/api/config` carries `search: true` and `searchScopes` when at least one scope
can answer this caller, and omits both otherwise (as a daemon predating the
route does). `turns` and `sessions` are listed when the server runs with
`--allow-transcript`. `scrollback` is listed when the daemon can read pane
text, which needs only an authenticated caller, the same as `/api/stream`.

### Request

- `q`: trimmed, then 2–200 UTF-16 code units, with no NUL. Otherwise
  `400 invalid-query`. Matching is a case-insensitive literal substring, never a
  pattern. Case folding is locale-independent and per character, and it never
  changes a string's length.
- `scope`: a comma list of `turns`, `sessions`, `scrollback`. Duplicates are
  ignored. Default `turns,sessions`. Anything else, including an empty value,
  is `400 invalid-scope`.
- `limit`: 1–100, default 50. Otherwise `400 invalid-limit`.
- `cursor`: the previous response's `nextCursor`. A cursor from another query
  or scope set, an edited one, or one minted before a daemon restart is
  `400 invalid-cursor`. Start the search again without it. Re-casing the query
  keeps the cursor valid. A cursor minted by a daemon before this cursor format
  (version 2) is `400 invalid-cursor` too.

Every response, error or not, is `Cache-Control: no-store`.

### Response

```json
{ "results": [ { "kind": "turn", "sessionId": "…", "workspaceId": "…",
                 "title": "wmux · Claude · repo", "surfaceTitle": "…", "alive": true,
                 "snippet": "…", "matchRanges": [[12, 6]], "at": 1790000000000,
                 "turnEventId": "…", "turnCursor": "…" } ],
  "coverage": { "searchedSessions": 3,
                "skippedSessions": [ { "sessionId": "…", "scope": "turns", "reason": "budget" } ] },
  "truncated": false,
  "nextCursor": null }
```

- `kind`: `turn` (a message in a conversation), `session` (pane metadata or a
  run-history result), `scrollback` (a line of terminal text).
- `title`: the daemon has no pane title, so it composes `workspace · agent ·
  cwd leaf` and drops any missing part. When nothing is known, it is the
  session id. For a run with no pane left, it is the run's workspace and agent.
- `surfaceTitle`: the desktop tab title. Present only while the desktop is
  attached and its sidebar snapshot is already cached. A search never asks the
  desktop for it, so it can be missing on a search that follows a long idle.
  Prefer it over `title` when present.
- `alive`: `false` for a pane that is neither attached nor detached: a
  dead-session tombstone (the daemon keeps one for up to 24 h after the shell
  exits) or a suspended pane. Show that pane read-only. The field is
  omitted on a run-history hit whose pane is gone.
- `snippet` and `matchRanges`: about 160 code units around the first match,
  widened only for a longer query. Control characters are spaces, so a snippet
  is one line. A snippet edge never splits a surrogate pair. `matchRanges` are
  `[start, length]` pairs in UTF-16 code units relative to `snippet`, which
  `NSString`/`NSRange` use directly. There are at most 16 pairs, and every
  occurrence is wholly inside the snippet.
- `at`: epoch ms. For a turn it is the message timestamp, and for a run-history
  hit it is the run's time. Pane-metadata and scrollback hits have no `at`.
- `turnEventId`: the TurnEvent `id` `/turns` serves for that message.
- `turnCursor` (transcript-file turns only): open the hit with
  `GET /api/sessions/<id>/turns?dir=back&cursor=<turnCursor>`. That page ends
  with the hit's transcript line. It is in the format `/turns` accepts right
  now (a chat cursor when native chat is wired), so page on from its reply as
  usual. It is absent for OpenCode and managed conversations, which `/turns`
  serves as one page. If the conversation changed since the search, `/turns`
  answers its usual reset snapshot.

### Ordering and paging

Hits with `at` come first, newest first. Hits without `at` follow, grouped by
pane, newest pane (by when it was created) first. Ties break on session id,
kind, and position (newest first). So a pane-metadata hit sorts after every
timestamped hit. Every part of this order is fixed for the life of a hit:
output in a pane does not move its hits.

`nextCursor` is non-null when more hits may exist past this page. It is
stateless: the next call runs the search again and continues after the last
hit returned. A turn appended meanwhile sorts before that hit and is not
repeated. Scrollback printed meanwhile in the cursor's own pane, or in a pane
already paged past, is newer than the cursor and is not shown. A pane the
paging has not reached yet shows what it holds when the page reaches it. Old
scrollback lines leaving the ring, or a resize, do not shift the paging: the
cursor remembers its line and as many lines above it as it takes to tell that
place apart from any repeat, and finds it again. If it cannot find exactly one
such place (the line left the ring, the screen was redrawn, or the output
repeats too much), the rest of that pane is not searched on this page: the
pane is listed in `skippedSessions` with reason `cursor-lost` and `truncated`
is true. Paging goes on with the next pane. The daemon never guesses a place.

A page can come back with `truncated: true` and a cursor. What that means
depends on what the bounds left out:

- A conversation cut at its per-session 4 MiB window, or a pane the 24 MiB
  request-wide bound left unread, is cut at the same place on every page:
  conversations are read in the order their hits sort, by pane creation. That
  does not stop paging.
- A scrollback pane left unread (its extraction did not fit in this request)
  ends the page before that pane's hits, so the page can hold fewer than
  `limit` hits and still carry a cursor. The next page reads that pane, from
  the cache once the background extraction has finished.
- A conversation the wall clock left unread, or read only partly, has hits
  that could belong anywhere in the order. The page's hits are correct, but
  `nextCursor` is null. To see more, search again later or narrow the query.
- A cursor that lost its place in a pane (`cursor-lost`, above).

A page can have no hits and still carry a cursor, when the first pane past the
cursor could not be read yet. That cursor is the one you sent (or, on a first
page, one that means "from the start"). Retry with it after a short wait
(about a second); the pane's extraction finishes in the background meanwhile.
So stop paging only when `nextCursor` is null, never because a page held fewer
than `limit` hits.

### Scopes, gates, and which panes

| scope | grant | panes | reads |
|---|---|---|---|
| `turns` | `--allow-transcript` | as `/turns`: every pane the daemon holds, dead tombstones included, orchestrator brain panes excluded for every caller | the reader `/turns` would pick: the Claude/Codex transcript through the resume binding and its path check, or the OpenCode/managed page the chat bridge already holds. Matched: user messages and the assistant's replies. Thinking blocks and tool calls and results are not searched. |
| `sessions` | `--allow-transcript` | same as `turns` | the composed title, desktop tab title, agent, workspace name and cwd (one hit per pane, the first field that matches), and each run-history result's summary, workspace and agent (the entries `/api/history` serves) |
| `scrollback` | an authenticated caller (as `/api/stream`) | as `/api/stream`: a paired device never gets a brain pane; the operator token does | the pane's terminal text through the daemon's headless parse of the ring (the last 5,000 rows), soft-wrapped rows joined into one line |

Without `--allow-transcript`, a request whose every scope needs it is
`403 {"error":"transcript-disabled"}`. When another scope is also asked for,
the answer is 200, and every pane is listed in `skippedSessions` for each gated
scope with reason `transcript-disabled`.

### Bounds

- At most 2 searches run at once, daemon-wide, and at most 1 per caller (the
  operator token is one caller, each paired device another). Past either, the
  answer is `429 {"error":"search-busy"}` with `Retry-After: 1`.
- Each caller may start 4 searches back to back, then one more every 2 s.
  Past that, the answer is `429 {"error":"search-busy"}` with `Retry-After` set
  to the whole seconds until the next search is allowed. A refused request does
  not count.
- One request runs for about 3 s of wall clock. Once that has passed, no new
  pane is started.
- `turns` reads each transcript newest first, up to its most recent 4 MiB
  (16 of the projector's 256 KiB pages). One request reads at most 24 MiB
  across all panes. The daemon yields between pages, so a search does not stall
  other panes' streams.
- `scrollback` extracts at most 6 panes' text per request, in the order their
  hits sort (so the pane right after the cursor first). Extraction shares the one-at-a-time snapshot queue that attach and
  resync use. Text is cached per pane until the pane writes more bytes, or its
  size or incarnation changes, for up to 8 panes. A cached pane does not count
  against the 6. An extraction still queued at the deadline finishes in the
  background and fills the cache for the next search. A pane is never queued
  for extraction twice: a search that reaches a pane already being extracted
  waits for that extraction. At most 2 extractions are queued or running
  daemon-wide, counting the ones left from searches that already answered. A
  pane that would need a third is skipped as `budget` without being queued, so
  searches cannot build up a backlog in front of attach and resync.

Hitting any of these bounds sets `truncated: true`. Every pane a bound left
unsearched, or only partly searched, is listed with reason `budget`. Hits from
the part that was read are still returned. `searchedSessions` counts the panes
searched fully or in part in at least one scope.

### Skip reasons

| reason | meaning |
|---|---|
| `transcript-disabled` | the scope needs `--allow-transcript` |
| `budget` | a time, byte or pane bound stopped the search here (see above) |
| `cursor-lost` | scrollback only: the cursor's line could not be found again in this pane, so the rest of it was not searched on this page (see Ordering and paging) |
| `unavailable` | this daemon cannot read that source (scrollback: the ring could not be parsed; turns: no transcript reader, or an OpenCode pane with no readable conversation) |
| `unreadable` | the transcript file could not be read, or stopped being readable partway |
| `no-hook`, `stale-session`, `no-transcript-path`, `unsupported-agent`, `unsafe-transcript-path` | the `/turns` resolver's own reason, passed through unchanged |

Treat an unknown reason as "not searched".

## Device management

`/api/config` carries `deviceManagement: {scope: "all" | "self"}` when this
daemon serves the three routes below. The key is **omitted** (not `false`) when
it does not; an older daemon serves the same shape. `scope` is per caller:

- `all` — the operator token, or a device that may type (its own grant **and**
  the server's `--allow-input`, the same rule as `allowInput`).
- `self` — a read-only device.

All three routes sit behind the normal Bearer gate and accept no stream ticket.

### `GET /api/devices`

```json
{
  "devices": [
    {
      "deviceId": "…", "name": "iPhone", "pairedAt": 1700000000000,
      "lastSeenAt": 1700000500000, "grants": {"input": true},
      "revoked": false, "current": true
    }
  ],
  "serverGrants": {"input": true, "upload": false, "transcript": true},
  "scope": "all"
}
```

Sent with `Cache-Control: no-store`. `grants.input` is the device's **own**
stored grant; `serverGrants` are the server flags (`--allow-input`,
`--allow-upload`, `--allow-transcript`). Whether a device can actually type is
both of them together. `revokedAt` is present only on a revoked row. `current`
marks the requesting device and is always `false` for the operator.

Visibility:

| Caller | Sees |
|---|---|
| operator token | every device, including revoked tombstones |
| device with scope `all` | every **active** device (no tombstones) |
| device with scope `self` | only its own row |

A device that may type already has a shell on the host and could read the
roster file from it, so showing it the roster reveals nothing new. The roster
is for **seeing** which devices exist and when each was last seen, so the owner
can revoke a lost one from the desktop (or with the operator token). A device
can revoke only itself. A read-only device learns nothing about the others: no
names, no `lastSeenAt`.

No secret material, push token or Live Activity token is ever on this wire.

### `POST /api/devices/:id/revoke`

No body. Revocation is permanent; a revoked device re-pairs to come back.

### `PATCH /api/devices/:id/grants`

Body is exactly `{"input": false}`. This route only **lowers** a grant. Raising
one is desktop-only for every caller, the operator token included, the same way
pairing codes are: the operator token travels in URLs and QR codes. Lowering
your own grant needs no input permission. When the grant actually changes (or
an earlier change that failed to persist is being retried), the server also
closes that device's live streams, so it re-handshakes and picks up the smaller
grant. A PATCH to a grant that is already `false` and on disk changes nothing
and closes nothing.

### Who may act on which id

The operator token may act on any id. A **device may act only on its own id**:
any other id gets `403 {"error":"not-permitted"}` before the roster is
consulted, byte-identical whether or not that id exists.

### Unused devices

A device that nobody uses for 90 days ends by itself: the same end as a revoke
(streams, tickets and queued messages included), answered with
`401 {reason:"revoked", cause:"unused"}`.

- **Use** is any authenticated request and any open stream. Two requests are
  not, because the app sends them without anyone opening it:
  `POST /api/push-registration` and `POST /api/live-activity-registration`. A
  push that was delivered is not use either.
- **A computer** with wmux running is in use: its wmux keeps asking this one.
- **Days are counted, not read from the calendar.** A date counts once this
  computer has served for 30 minutes on it. Days when it is off or asleep count
  nothing. Every use starts the count again.
- **No device ends without a warning that a person could see**, on the phone or
  on the computer's Remote page, 14 counted days before its end:
  - A device that gets no pushes is shown on the Remote page for its last 14
    days.
  - A device that gets pushes is sent one 14 counted days before its end, and a
    second one 7 days before it: ordinary pushes of `kind: "unused_warning"`
    with a title and a body, and nothing to answer. They go out between 9 and 21
    o'clock by the computer. One that Apple does not accept is sent again the
    next day. The device ends 14 counted days after the first accepted one. An
    accepted push can still go unseen: a phone that is off for the next 5 minutes
    does not show it. The Remote page shows the device from then on in any case.
    A phone that was paired again is not warned about its older pairing.
  - When none was accepted by day 90, or the device stopped getting pushes
    before one was, the Remote page shows it from then on, and it ends 14
    counted days later. A push accepted after that does not move the end.

### Responses

| Status | Body | When |
|---|---|---|
| 200 | `{ok:true, closed:N}` | revoke persisted; `N` live streams were closed. Revoking an already revoked device answers `{ok:true, closed:0}` |
| 200 | `{ok:false, reason:"persist-failed", closed:N}` | revoke could not be written to disk. The device is blocked in memory now, but may come back after a daemon restart |
| 200 | `{ok:true, grants:{input:false}}` | grant lowered |
| 200 | `{ok:false, reason:"persist-failed", grants:{input:false}}` | grant lowered in memory but not written to disk. Retrying the same PATCH re-attempts the write and keeps answering this until it lands |
| 400 | `{error:"invalid-grants"}` | PATCH body missing `input`, `input` not a boolean, or any other field present |
| 403 | `{error:"not-permitted"}` | a device naming an id that is not its own |
| 403 | `{error:"grant-escalation-desktop-only"}` | PATCH with `input:true`, from anyone. Nothing is written |
| 404 | `{error:"device-not-found"}` | operator naming an unknown id. The roster keeps only the newest revoked tombstones, so a pruned one is also 404 |
| 409 | `{error:"device-revoked"}` | PATCH on a revoked device, including one revoked from the desktop while the request body was still arriving |
| 500 | `{error:"device-revoke-failed"}` | the revoke raised an unexpected error. Retry; revoking is idempotent |
| 500 | `{error:"device-grant-failed"}` | the PATCH raised an unexpected error. Retry; lowering a grant is idempotent |
| 500 | `{error:"device-list-failed"}` | `GET /api/devices` could not read the roster. Retry |
| 503 | `{error:"device-management-unavailable"}` | this daemon's device store cannot manage devices (config omits `deviceManagement`) |

### Revoking yourself

A device may revoke itself with no input permission. The response is still
delivered after the server closes that device's SSE streams and stream tickets;
every later request answers `401 {reason:"revoked"}`.

**After a self-revoke the phone discards its local credential whatever the
response says**: `200 ok:true`, `200 ok:false persist-failed`, a network error
or no response at all. On `persist-failed` the device is blocked on the running
daemon but could be accepted again after a restart; a phone that has already
thrown its credential away cannot use it either way.

Every revoke and grant change is recorded in the daemon's device audit log with
who made it: `desktop`, `operator-web`, `device-self`, or `unused` for a device that ended
by itself. A grant change first logged as
`persist-failed` gets a `grant-persisted` line once a later write puts it on disk. That
pending note lives in memory only: a daemon restart before the next successful write
drops both the note and the unwritten grant, and the roster on disk stays authoritative.

## Native chat

The phone's Chat surface drives the **native conversation already running in the
pane's terminal** (Claude, Codex, OpenCode, Hermes Agent): same PTY, same native session id.
Opening Chat never spawns an agent, creates a native session or sends a prompt.
Approvals, native permission dialogs and Stop stay in Terminal; there is no file
undo. The only thing Chat can start is an agent in an empty shell (launch, below).

Everything here sits behind the normal Bearer gate. No chat route accepts a
stream ticket, and every response carries `Cache-Control: no-store`. The four
chat routes (send, send receipt, launch, launch receipt) answer
`404 {error:"session not found"}` for the orchestrator brain pane for **every**
credential, the operator token included, exactly as `/turns` does — except
the Moa pane while it is named, on send and send receipt (never launch); see
*The Moa pane* under *Desktop sidebar fields*.

### Capabilities in `/api/config`

Additive, computed per caller, and omitted entirely when the daemon has no chat
bridge. A missing key reads as `false`; none of them moves `protocolVersion`.

| Key | Meaning |
| --- | --- |
| `chatBinding` | `/turns` carries the `chat` object and v2 cursors. Needs `--allow-transcript` |
| `chatSend` | `POST …/chat/messages` exists and **this caller** may use it (`chatBinding` and input permission) |
| `chatLaunch` | `POST …/chat/launch` exists and this caller may use it (same condition) |
| `chatLaunchModes` | Present only when `chatLaunch` is true. `{claude:[…], codex:[…]}`: `default` only, plus `bypass` (Claude) / `yolo` (Codex) when the server was started with `wmux web --allow-dangerous-launch` |
| `chatSkills` | `/commands` accepts `?agent=` and answers the native catalogue |
| `chatLaunchBare` | `POST …/chat/launch` accepts an omitted or empty `prompt` (starts the agent with no first message). Daemon capability; `chatLaunch` still says whether this caller may launch |
| `chatLaunchResume` | `POST …/chat/launch` accepts `resume: true`. Since the exact-id rule (see **Resume** below) it continues only a pane's own bound conversation (`chatResumeBound`); a pane with no binding answers `409 resume-unavailable`. Daemon capability, same as above |
| `chatResumeBound` | `resume: true` is also accepted on a pane that keeps a binding whose agent exited, and continues exactly that conversation; `/turns` `chat.resumable` says when. Daemon capability, same as above |
| `chatVersion` | Version of this chat contract (`1`). Bumped only on a breaking change |

Gate the composer on `chatSend`, not on `allowInput`: a read-only device reads
chat but never gets a composer.

### Reading: the `chat` object on `/turns`

`GET /api/sessions/<id>/turns` stays the one reading route. With `chatBinding`
the daemon resolves the pane the way the desktop Chat does — the OpenCode TUI
plugin or Hermes Agent's own session database first, then a managed record (only with no live agent and no
transcript), then the Claude/Codex transcript file — and adds `chat` to every
200, including `available:false`:

```jsonc
"chat": {
  "binding": "terminal",          // "terminal" | "managed" | "none"
  "agent": "codex",               // terminal only; open set
  "agentSessionId": "0199f1c2-…", // absent when binding is "none"
  "historyEpoch": "h1:5b0c…",     // opaque; "rows you hold still belong to this history"
  "historyTruncated": false,
  "maxSendBytes": 23000,          // only when the binding has a byte limit (OpenCode)
  "agentStatus": "complete",      // open set
  "agentAlive": true,
  "resumable": false,             // terminal and "none" (always false there); absent for "managed"; see "Resuming a bound pane"
  "capabilities": { "history": true, "send": true, "permissions": false, "cancel": false,
                    "fileUndo": false, "streaming": false, "launch": false, "skills": true },
  "blocked": { "by": "approval", "approvalId": "apr_…" },  // only while blocked
  "launch": { "ready": true, "reason": "ok", "agents": ["claude", "codex"], "maxPromptUnits": 2000 },  // binding "none" only
  "managed": { "provider": {…}, "phase": "…" }              // binding "managed" only; read-only on the phone
}
```

- **Decide by capability, never by agent name.** An absent additive key
  (`streaming`, `launch`, `skills`) is unknown and reads as `false`. `send:true`
  is a precondition, not a promise: every send is re-checked in the daemon.
- **Capability rules.** `skills` is true only for a `terminal` binding whose
  `agent` is `claude` or `codex`, or a `none` binding with `launch.ready`.
  `launch` is true only on a `none` binding with `launch.ready`. `streaming` is
  `false` on transcript-file bindings (Claude/Codex rows land per record, not
  per token) and absent for OpenCode. A `managed` binding has `history:true`
  and every other capability `false` or absent. `cancel` is `false` unless you
  sent the `chat-cancel` capability (see Chat cancel); for OpenCode it also
  needs a plugin that advertises abort. `queue:true` (live Claude or Codex) means a send
  during a running turn can be accepted and answered with `queued:true`. A
  `chat-queue` caller sees `queue` for all three agents instead (see Chat queue).
- **`blocked` is authoritative and computed at read time**: a pending approval
  (`by:"approval"`), or `by:"terminal"` for a `terminal_prompt` record (as
  `by:"approval"` with its `approvalId` only when you sent the
  `terminal-prompt-answer` capability AND the record is answerable), a hook
  `awaiting_input`, an OpenCode
  `awaiting_input` phase, or a dialog the send screen gate sees on the rendered
  screen (checked on every read of a Claude/Codex binding with `send`).
- **`launch.reason`** is an open set: `ok`, `shell-busy`, `shell-not-empty`,
  `unsupported-shell`, `approval-pending`, `launch-pending`, `not-integrated`,
  `agent-running`. `agent-running` means an agent owns the pane without a
  readable chat (OpenCode off a session route, OpenCode without the plugin,
  another live agent with no transcript yet): send the user to Terminal. The
  preview is cheap and never enumerates processes, so `shell-has-children` only
  ever arrives from the launch POST, which re-verifies everything. So does
  `worker-fence`, which the preview never reads.
- **`historyEpoch`** is `h1:` (transcript file), `t1:` (OpenCode or Hermes, a
  hash — the raw epoch never leaves the daemon) or `m1:` (managed). Compare it for
  equality; never parse it. Evicting old rows sets `historyTruncated` and keeps
  the epoch.

**Cursor v2.** Still opaque base64url; store and return it verbatim. It now binds
the source, the native id and the epoch. On **every** read that carries a cursor,
forward or `dir=back`, a cursor that does not match the current conversation
(a v1 cursor, another source, another native id, another epoch, or the file
shrink/line-boundary checks) answers a tail snapshot with `reset:true`, never an
error. A v1 cursor from before the upgrade therefore resets once.

**`mode` and `reset`.** Every body adds `mode`:

| `mode` | Merge |
| --- | --- |
| `snapshot` | replace your rows |
| `delta` | upsert by `id`, append new ids; never concatenate text |
| `older` | (`dir=back`) prepend ids you do not have |

`reset` is present **only** on the answer to a read that carried a cursor.
OpenCode and Hermes (`tui`) and managed reads are full bounded pages every time, so a forward
read with a cursor on those always answers `mode:"snapshot", reset:true`; they
have no back paging (`dir=back` answers an empty `older` page with
`hasMore:false`). `reset` is a merge instruction only. To tell a refresh from a
conversation change, compare the `chat` you held with the one you got:
`binding`, `agentSessionId` or `historyEpoch` changed → conversation change
(replace rows, and settle every unfinished send for the old conversation as
"check Terminal"); all equal → refresh.

When a pane that had a conversation has none any more, a read with a cursor
answers `{available:false, reason, reset:true, events:[], chat:{binding:"none", …}}`
with **no** `cursor`. Drop the rows and read again without one.

**Hermes Agent panes** (`chat.agent: "hermes"`). A pane running the classic
Hermes REPL is read from Hermes' own session database (`<HERMES_HOME>/state.db`,
read-only), the way an OpenCode pane is read from its plugin: a full bounded
page of the newest rows on every read (`t1:` epoch, `mode:"snapshot"`, no back
paging, `truncatedHead` when older rows are left out). It binds the newest
interactive (`cli`) Hermes session recorded in the pane's folder since Hermes
started there, so `/new` moves the binding (a new `agentSessionId`). Hermes
records a session with its first message: until then the pane is
`binding:"none"` with `launch.reason:"agent-running"`, so the first message is
typed in Terminal. Two Hermes panes in one folder, a Hermes started with a
profile (`-p`) or a `HERMES_HOME` the pane did not start with, and the Ink TUI
(`--tui`, which records no folder) are not bound. History is read while
Hermes runs; once it exits the pane reads as any other pane does.
`capabilities.send` is true only while Hermes waits at its empty prompt:
during a turn Hermes takes typed text as an interrupt, and in an approval or a
question as the answer, so `agentStatus` is `running` or `awaiting_input` and
`send` is `false` there. A send is pasted into the prompt, then Enter; Hermes
itself turns a paste of five or more lines (or 2,000 characters) into a file
reference. `cancel`, `queue`, images and `maxSendBytes` are absent or false.
Tool calls and results are rows; Hermes' reasoning text is not sent.

### Sending: `POST /api/sessions/<id>/chat/messages`

```json
{ "agentSessionId": "0199f1c2-…", "historyEpoch": "h1:5b0c9a1e7f3d2c4b",
  "clientMessageId": "1758712345123-6f1d2c3b-4a59-4e87-9b10-2c3d4e5f6a7b",
  "text": "fix only the failing tests" }
```

- `clientMessageId` is `<13-digit Unix ms>-<lowercase UUID>` (`-`, not `.`; the
  OpenCode plugin accepts only `[a-zA-Z0-9-]`). Mint it once, **when Send is
  tapped**, and persist it with the text before the POST. A malformed id is
  `400 invalid-chat-request`. An id whose time prefix is 24 h old, or more than
  60 s ahead of the host clock, is refused (`message-id-expired`) before any
  receipt lookup — so a pruned receipt can never lead to a second dispatch.
  Never POST an entry older than 24 h minus 10 minutes; settle it as
  "check Terminal".
- `historyEpoch` must equal the current one; a mismatch is `session-changed`.
  An `agentSessionId` over 256 or a `historyEpoch` over 64 UTF-16 code units is
  no daemon identity and is refused as `400 invalid-chat-request`.
- `text`: non-blank, at most 16,000 UTF-16 code units (`String.utf16.count`,
  not graphemes). When `chat.maxSendBytes` is present, also at most that many
  UTF-8 bytes; the daemon's own measurement of the exact OpenCode request stays
  authoritative. Newlines are allowed.
- All four fields are required strings. One optional key, `deliver`
  (`"next-turn"` or `"steer"`), applies only to a `chat-queue` send (see
  Chat queue, Steer) and is ignored without that capability; any other value,
  or any other key, is `400 invalid-chat-request`. The body cap is 96 KiB.

**Grants.** `--allow-transcript` and input permission, both checked before the
body is read and again after it with a fresh authentication of the same caller;
the pane must still be the same incarnation (`409 pane-incarnation-changed`
otherwise). The daemon then re-authorizes (the same checks, plus
`--allow-transcript`) immediately before the first write: before the paste on
Claude/Codex, and as the last await before the request leaves for the OpenCode
plugin. On the Claude/Codex paste path it re-authorizes again as the last await
before Enter. The first-write check also refuses when the HTTP connection has
already closed; the Enter check does not, so a phone that hangs up between paste
and Enter does **not** abort Enter — read the outcome from the send receipt. A
grant withdrawn before Enter presses nothing and answers
`401 authorization-expired` with `effect:"uncertain"` (the paste is in the
agent's composer).

**Idempotency.** Receipts live in the daemon's shared send path — the desktop
uses the same store — keyed by `(owner, clientMessageId)`; owners are
`device:<id>`, `operator` and `desktop`, and none can read another's receipts.
The daemon looks the id up and inserts `pending` in one synchronous step, and
persists it before any write. The same id with the same fingerprint replays the
stored outcome (`replayed:true`), or answers `202 {state:"pending"}` while the
first dispatch is still running. It never dispatches twice. A `pending` receipt
found after a daemon restart is final-uncertain: a re-POST replays
`{result:"unconfirmed", error:"delivery-unconfirmed", effect:"uncertain"}`.

A send the pane refuses before anything is dispatched (`no-conversation`,
`chat-unavailable`, `managed-read-only`, `session-changed`) is stored too, as a
final refusal: its receipt reads `refused`, and a re-POST of the same id replays
it (`replayed:true`) instead of checking the pane again; a new Send mints a new
id as usual. Refusals of the request itself (`invalid-chat-request`,
`text-too-long`, `message-id-*`) and the store's own failures
(`message-history-full`, `chat-persist-failed`) store nothing; a pane refusal
the store cannot record answers with that store failure instead. Daemons before
this stored nothing for those pane refusals either, so their receipt read
`unknown`. No response field changed.

Two refinements of the draft contract, on purpose:

- **Replay runs before binding resolution.** A retry after the agent exited
  replays the stored outcome instead of answering `no-conversation`.
- **The fingerprint is `(pane, agentSessionId, historyEpoch, text)`, without the
  pane incarnation.** A retry after a pane restart replays rather than
  answering `message-id-conflict`.

Every daemon answer carries `effect`, and `result` (the desktop's verbatim enum)
whenever the send reached a verdict. **Act on `effect`**: the same `unconfirmed`
means "refused, nothing typed" on Claude/Codex and "may have been delivered" on
OpenCode.

| `effect` | Meaning | Client |
| --- | --- | --- |
| `none` | nothing reached the PTY or the native client | text back to the draft; the user may send again |
| `uncertain` | something may have reached it | lock the entry; check the receipt, then Terminal; **never resend** |
| `submitted` | the submit step completed (Enter written, `promptAsync` accepted) | final; not proof the agent processed it |

| Outcome | HTTP | Body | `effect` |
| --- | --- | --- | --- |
| sent | 202 | `{result:"sent", replayed:false, clientMessageId, queued?:true}` | `submitted` |
| replay of a final outcome | 200 | the stored body, `replayed:true` | stored |
| replay of a receipt left `pending` by a daemon restart | 200 | `{error:"delivery-unconfirmed", result:"unconfirmed", replayed:true}` | `uncertain` |
| same id, first dispatch still running | 202 | `{state:"pending", replayed:true, clientMessageId}` | absent — poll the receipt |
| per-pane fence, agent not ready | 409 | `{error:"chat-busy", result:"busy"}` | `none` |
| approval or dialog open | 409 | `{error:"chat-blocked", result:"blocked", blockedBy:"approval"\|"terminal"}` | `none` |
| native id or epoch changed | 409 | `{error:"session-changed", result:"session_changed", agentSessionId?, historyEpoch?}` | `none` |
| agent not alive or plugin unreachable before the write | 409 | `{error:"chat-unavailable", result:"unavailable"}` | `none` |
| Claude/Codex input line not provably empty | 409 | `{error:"input-not-provably-empty", result:"unconfirmed"}` | `none` |
| the input box holds an earlier wmux paste that was not submitted | 409 | `{error:"input-not-provably-empty", result:"unconfirmed", detail}`; `detail` says how to clear it (Enter on the waiting text, or clearing the whole box: Ctrl+U clears one line at a time) | `none` |
| safety proof changed after the paste, before Enter | 409 | `{error:"send-interrupted", result:"error"}` | `uncertain` |
| OpenCode dispatch outcome unknown, or the dispatch failed internally | 409 | `{error:"delivery-unconfirmed", result:"unconfirmed"}` | `uncertain` |
| grant withdrawn between paste and Enter | 401 | `{error:"authorization-expired", result:"error"}` | `uncertain` |
| grant withdrawn, or connection closed, before the first write | 401 | `{error:"authorization-expired", result:"error"}` | `none` |
| schema or validation refusal, malformed `clientMessageId` | 400 | `{error:"invalid-chat-request", result?:"error", detail?}` | `none` |
| over 16,000 units or the OpenCode byte budget | 400 | `{error:"text-too-long", result:"error", limit:"units"\|"bytes", maxSendBytes?}` | `none` |
| id 24 h old or clock ahead | 400 | `{error:"message-id-expired"}` | `none` — settle as "check Terminal", not draft |
| same id, different fingerprint | 409 | `{error:"message-id-conflict"}` | `none` — id is spent; a new Send mints a new id |
| no conversation (use launch) | 409 | `{error:"no-conversation"}` | `none` |
| managed record | 409 | `{error:"managed-read-only"}` | `none` |
| receipt store full (10,000 receipts inside 24 h) | 409 | `{error:"message-history-full"}` | `none` |
| receipt store unavailable, or `pending` could not be persisted | 500 | `{error:"chat-persist-failed"}` | `none` |
| OpenCode plugin holds 512 unexpired receipts | 409 | `{error:"opencode-receipts-full", result:"unavailable"}` | `none` — "restart OpenCode in Terminal" |
| send path threw inside the route | 500 | `{error:"chat-send-failed", clientMessageId}` | absent — **unknown**, poll the receipt |

Every body also carries `clientMessageId` (on a schema refusal, only when the
body had a string one).

**Mid-turn sends (Claude).** A Claude pane whose turn is still running accepts a
send when its empty composer is on screen, the same rule the desktop Chat view
uses: Claude's composer queues the prompt and runs it after the current turn.
The daemon decides this from the pane's fresh screen and state, never from the
request. Such a send answers `202` with `queued:true` (kept on replay and in the
receipt); show it as queued until its `user_text` row appears in `/turns`. Absent
`queued` means the prompt was submitted into an idle agent. A running Claude
turn with a draft in the composer still answers `chat-busy`, and a running
Codex turn is refused as before (`chat-busy` or `input-not-provably-empty`).
Someone typing into the pane (a key, click or wheel turn in the last 3 seconds,
including the daemon's own previous send) also answers `chat-busy`; retry after
a moment. Pointer motion and focus reports from a desktop that shows the pane
never count as typing.

`opencode-receipts-full` reaches the daemon from the plugin as
`{result:"unavailable", reason:"receipts-full"}`, so a daemon that predates the
reason still reads it as a plain refusal. The plugin drops receipts past the id
retention before it refuses, and never evicts a younger one.

Errors the route gates produce before the daemon sees the send carry no
`effect`: 403 (`--allow-transcript` off, no input permission, or input
permission gone after the body), `404 session not found`,
`503 chat-unavailable` (no chat bridge), 413, 400 `invalid JSON body`,
`401 authorization-expired` (the caller failed re-authentication after the
body) and `409 pane-incarnation-changed`. A 4xx without `effect` is `none`. A
5xx without `effect`, or no response at all, is **unknown** — poll the receipt,
never assume `none`.

### Send receipt: `GET /api/sessions/<id>/chat/messages/<clientMessageId>`

```
→ 200 {clientMessageId, state, result?, error?, queued?, agentSessionId?, historyEpoch?, at?}
→ 404 {error: 'session not found'}
```

Read-only and bound to the owner **and the pane**; it needs `--allow-transcript`
but **not** input permission, so a device whose input grant was withdrawn still
learns whether its send landed. `at` is the id's own time prefix. `queued:true`
rides on a `submitted` receipt the agent queued behind its running turn.

| `state` | Client |
| --- | --- |
| `pending` | dispatch still running; check again in 5 s |
| `submitted` | final |
| `refused` | final, `effect:"none"`; text back to the draft. Also a send the pane refused before dispatch (see Idempotency) |
| `uncertain` | final-uncertain; check Terminal. A `pending` found after a daemon restart reads `uncertain` |
| `unknown` | no receipt for this owner, pane and id: the POST never reached the store, or the request itself was refused (and, on an older daemon, any refusal before dispatch). Safe to POST again **with the same id**, only while the id is younger than 24 h and `/turns` still shows the same `agentSessionId` and `historyEpoch` |

Poll every `unknown` or `pending` entry every 5 s, even with a healthy SSE —
nothing on `/api/events` names a send. `404` means the pane is gone: settle the
entry as "check Terminal" and stop polling. Retention is 24 hours from the id's
time prefix.

### Launch: `POST /api/sessions/<id>/chat/launch`

```json
{ "agent": "codex", "mode": "default",
  "clientLaunchId": "1758712345123-0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
  "prompt": "explain the test layout\ndo not edit files" }
```

Starts `claude` or `codex` in the pane's own empty shell, with the first message
when one is given, through the same daemon function the desktop uses. Same grants and
post-body re-authentication as send, 16 KiB body cap. `agent ∈ {claude, codex}`;
`prompt` optional: omitted or `""` types only the launcher (no first message;
needs `chatLaunchBare`), otherwise non-blank, at most 2,000 UTF-16 units,
newlines allowed, no other control characters (whitespace-only is
`400 invalid-chat-request`); `resume` optional boolean (needs
`chatLaunchResume`, see below); `clientLaunchId` has the send id format (malformed →
`400 invalid-chat-request`) and a **10-minute** age limit, 60 s clock skew
allowed (`launch-id-expired`). Model, effort, arguments, command, cwd and
environment are refused; model and effort for new panes stay on
`POST /api/sessions {agentLaunch}`.

**Fresh Claude launches carry their id.** A launch without `resume` types Claude
as `claude --session-id <uuid> …` with a daemon-minted lowercase UUID, so the
pane's exact conversation id is known from the agent's command line before the
first hook. The binding (and `/turns` `agentSessionId`) then names that id.
Codex launches are typed as before.

**Resume.** `resume: true` continues only the pane's **own** conversation: the
one its binding names (see *Resuming a bound pane* below). It never picks the
newest conversation recorded in the pane's folder: several panes can share a
folder, and each would reopen the same one. A pane with no binding for the
requested agent answers `409 resume-unavailable` (`effect:"none"`) and nothing
is typed, whatever its folder holds. That answer comes before every readiness
check of the launch (shell state, approvals, installed agents, a launch already
pending, `resume-prompt-unsupported`); only the request checks run first: the
grants, a malformed body or `clientLaunchId`, the dangerous-mode ceiling and
`confirm`, and the launch-id receipt. `/turns` `chat.resumable` is always
`false` on such a pane, so offer Resume only where it is `true`. If
another live pane is running that conversation (its binding names it and the
same agent is running there), the answer is `409 resume-in-use`
(`effect:"none"`), because two agents would append to one conversation. With a
non-empty `prompt` the agent resumes first and the prompt is its first message,
passed the same gated way as on a fresh launch (`-- '<prompt>'` after the
resume flags). An agent that cannot take one refuses with
`409 resume-prompt-unsupported` (none today). It combines with `mode`, and the
dangerous-mode rules below are unchanged: `bypass`/`yolo` still need the
ceiling and the exact `confirm`.

Without `resume`, a pane that already resolves to a conversation (including
one whose agent has exited but whose binding remains) is still
`conversation-exists`.

**Resuming a bound pane** (`chatResumeBound`). On a pane that keeps a binding
and whose agent is not running, `resume: true` continues exactly that binding's
conversation instead: Claude by its `agentSessionId` (`claude --resume <id>`),
Codex by its thread id (`codex resume <id>`), in the binding's own folder. It is
the line the desktop resume pill types. The id must be a lowercase UUID, and the
line is built from fixed tokens only. `prompt` follows the same rules as above
(the first message after the resume; not on PowerShell, see below). `mode` is the request's own: the
binding's previous permission mode is never restored, and the dangerous-mode
rules are unchanged.

- **POSIX shells** (zsh, bash and sh on macOS and Linux; any other shell there,
  such as fish or nu, is `launch-unsupported`): Claude is typed as
  `cd -- '<cwd>' && claude --resume <id>`, Codex as
  `codex resume --remote <relay> --cd '<cwd>' <id>`. A folder that cannot be one
  single-quoted word is `resume-unavailable`.
- **Windows PowerShell and pwsh**: `if (Set-Location -LiteralPath '<cwd>' -PassThru
  -ErrorAction SilentlyContinue) { claude --resume <id> }`, likewise for
  `codex resume <id>` (no relay there). A pane created with a chosen account
  sets it first inside the block (`$env:CLAUDE_CONFIG_DIR = '<dir>'; …`, or
  `CODEX_HOME`). The folder must be a drive-absolute path. **No first message
  here:** Windows PowerShell, and pwsh calling a `.cmd` shim, pass native
  arguments without escaping inner quotes, so a `prompt` cannot be kept one
  argument. A bound resume with a `prompt` on a PowerShell pane answers
  `409 resume-prompt-unsupported` and types nothing; resume without one, then
  send the message through `POST …/chat/messages`.
- **cmd.exe and WSL panes** answer `409 launch-unsupported`,
  `reason:"unsupported-shell"`, and are never `resumable`: cmd.exe has no prompt
  integration to prove an empty prompt, and a WSL pane's shell idles inside the
  distro, where the host cannot prove it.

The agent may start a new session id on resume. The binding then moves and
`historyEpoch` changes, so re-read the conversation as a new one.

`chat.resumable` is present on `terminal` and `none` bindings. On `none` (a
pane with no binding) it is always `false`, sent explicitly rather than left
out. On a `terminal` binding it is `false` wherever a bound resume launch
(without a prompt) would refuse before typing, checked in the launch's order:
the agent is running, the pane holds a managed conversation, the shell is not
one of the above (fish, nu, cmd.exe, WSL), the binding's id or folder fails its
check, the conversation's record is gone, or another live pane runs it. The
record must be a non-empty transcript inside the session root of the account
the pane launches with (`CLAUDE_CONFIG_DIR` or `CODEX_HOME` when set; no other
root counts) and its folder must exist. For `resumable` that lookup is cached
for 30 s. The launch re-checks the record without the
cache, so a record deleted meanwhile is `409 resume-unavailable`, and the
pane-state checks (empty prompt, approvals) apply as for any launch.
Receipts and the binding wait are the same as for any launch.

The daemon re-authorizes once more as the last await before the launcher is
typed; a withdrawn grant or a closed connection types nothing
(`401 authorization-expired`, `effect:"none"`).

**Dangerous modes.** `mode:"bypass"` (Claude, `--dangerously-skip-permissions`) and
`mode:"yolo"` (Codex, `--dangerously-bypass-approvals-and-sandbox`) need both:

1. the host's ceiling, **off by default**: `wmux web --allow-dangerous-launch`.
   Without it the route answers `403 {error:'dangerous-launch-disabled: …'}` and
   `chatLaunchModes` lists only `default`. There is no per-device grant: once the
   operator opens the ceiling, every input-capable caller may use it;
2. `confirm` equal to `"<agent>:<mode>"` exactly (e.g. `"codex:yolo"`), set only
   by a confirmation step for that combination. Missing or different →
   `428 {error:'dangerous-mode-unconfirmed'}`.

The ceiling is re-read after the body and again before typing. `claude+yolo` or
`codex+bypass` is `400 invalid-chat-request`. A dangerous launch that is typed,
or ends `launch-unconfirmed`, raises a notification on the host; those outcomes
and the two refusals above are written to the daemon's audit log (no prompt
text). Reset the mode to `default` after every attempt and whenever the agent
changes; never persist it. A new agent pane takes the same `mode` and
`confirm` under the same rules: `POST /api/sessions {agentLaunch:{mode}}`.

| Outcome | HTTP | Body | `effect` |
| --- | --- | --- | --- |
| launcher typed | 202 | `{ok:true, replayed:false, clientLaunchId}` | `submitted` |
| replay | 200 | stored body, `replayed:true` | stored |
| same id, first attempt still running | 202 | `{state:"pending", replayed:true, clientLaunchId}` | absent |
| launch receipt store full | 429 | `{error:"launch-busy"}` | `none` — retry later |
| another launch running on this pane | 409 | `{error:"launch-pending"}` | `none` |
| pane already has a conversation (no `resume`, or a managed record) | 409 | `{error:"conversation-exists"}` | `none` |
| `resume` on a pane with no binding (the newest conversation in its folder is never guessed); on a bound pane: the record is gone or unreadable, the id or folder fails its check, or `agent` is not the binding's agent | 409 | `{error:"resume-unavailable"}` | `none` |
| `resume` of a conversation another live pane is running | 409 | `{error:"resume-in-use"}` | `none` |
| `resume` on a bound pane whose agent is still running | 409 | `{error:"launch-not-ready", reason:"agent-running"}` | `none` |
| `resume` + `prompt` for an agent that cannot take both, or a bound resume with a `prompt` on a PowerShell pane | 409 | `{error:"resume-prompt-unsupported"}` | `none` |
| shell not ready | 409 | `{error:"launch-not-ready", reason:"shell-not-empty"\|"shell-busy"\|"approval-pending"\|"not-integrated"}` | `none` |
| shell cannot launch | 409 | `{error:"launch-unsupported", reason:"unsupported-shell"\|"shell-has-children"}` | `none` |
| the pane is a fenced unattended worker | 409 | `{error:"launch-unsupported", reason:"worker-fence"}` | `none` |
| same id, different request | 409 | `{error:"launch-id-conflict"}` | `none` |
| malformed id or request | 400 | `{error:"invalid-chat-request", detail?}` | `none` |
| id expired | 400 | `{error:"launch-id-expired"}` | `none` — "check Terminal" |
| dangerous mode refused | 403 / 428 | see above | `none` |
| grant withdrawn or connection closed before typing | 401 | `{error:"authorization-expired"}` | `none` |
| launcher not installed | 409 | `{error:"agent-not-installed"}` | `none` |
| Codex native runtime could not start | 502 | `{error:"agent-runtime-unavailable"}` | `none` |
| failure provably before typing | 502 | `{error:"launch-unconfirmed"}` | `none` |
| failure once typing started | 502 | `{error:"launch-unconfirmed"}` | `uncertain` |

Every body also carries `clientLaunchId` when the request had one.
`worker-fence`: the pane is a fenced unattended worker; it can be restarted only
from the desktop app. An app that does not know the reason shows its generic
`launch-unsupported` text. Other bot-worker refusals stay `launch-unsupported`
with no reason.
`unsupported-shell` means a WSL pane, a Windows host, or a shell other than
zsh, bash or sh. A shell process that is gone at the idle check reads as
`launch-not-ready` with `shell-busy` (the pane is being torn down). The launch
fingerprint is `(pane, incarnation, agent, mode, prompt, resume)`, an omitted
and an empty `prompt` being the same: unlike send, a retry
after a pane restart is `launch-id-conflict`.

`202` means the launcher line was typed, not that the agent started: login and
trust prompts are answered in Terminal. Watch `/turns` until `chat.binding` is
`terminal` with an `agentSessionId`, and give up after 60 s with "check Terminal".
`shell-not-empty` clears only after a **completed command** in that shell (tell
the user to run one, e.g. `clear`); `shell-has-children` (a resident helper such
as a prompt theme's status daemon) does not clear by itself.

`GET /api/sessions/<id>/chat/launch/<clientLaunchId>` → `{clientLaunchId, state}`
with `state ∈ pending | submitted | refused | uncertain | unknown`, bound to the
owner and the pane. Like the send receipt it needs `--allow-transcript` but not
input permission. It is memory-only and answers `unknown` after a daemon
restart. A receipt is kept until 10 minutes plus 60 s past the id's own time
prefix; a `pending` one is never dropped, and a full store (256 receipts) never
evicts a live receipt — it refuses new ids with `429 launch-busy` instead.
Retry a launch with the same id only inside 10 minutes, with receipt `unknown`
and `/turns` still `binding:"none"` with `launch.ready`; if the binding became
`terminal`, the launch happened.

### Native skills: `GET /api/sessions/<id>/commands?agent=claude|codex`

Without `agent` the legacy answer is unchanged. With it (`chatSkills`):

```
→ 200 {state: "ready"|"partial"|"unavailable", reason?: "bridge-outdated",
       commands: [{name, description, source, kind: "skill", invocation}]}
→ 400 {error: "invalid-chat-request", detail}   // agent is not claude or codex
```

Insert `invocation` verbatim followed by a space, keep the arguments after the
leading token, and never send on selection; a bare `/` or `$` cannot be sent.
Refusals (wrong live agent, WSL, a pane that is not live, no directory, a
failed scan) answer `200 {state:"unavailable", commands:[]}`. Codex is
`unavailable` until its account server exists, so offer a retry after launch.
`reason:"bridge-outdated"` reads as unavailable with "update wmux on the
computer". The directory is the pane's spawn directory for Claude (never the
OSC 7 cwd, which pane output can aim), and for Codex the live native thread's
own cwd when the daemon's relay knows it, else the spawn directory. Names and
descriptions only; no bodies, no paths.

### Renaming a Claude session

There is no rename route. Send the text `/rename <name>` to the pane as a
message (`POST /api/sessions/<id>/chat/messages`, or typed input), which
needs the input grant like any send; Claude Code names the session itself.

### `chat.blocked` / `chat.unblocked` on `/api/events`

```
event: chat.blocked
data: {"sessionId":"pty-7f3c","by":"terminal","agent":"opencode","at":1758712345123}

event: chat.unblocked
data: {"sessionId":"pty-7f3c","at":1758712399000}
```

**Live-only**, like `transcript.nudge`: no `id:`, not in the backlog, never
replayed, only for panes whose `/turns` you have read, never for the brain pane.
`by` is `approval` (carries `approvalId`; dedupe with the `approval` event) or
`terminal`; treat an unknown value as `terminal`. A `terminal_prompt` reads as
`approval` only on a stream opened with the `terminal-prompt-answer`
capability header, and only while the record is answerable. Only transitions emit: the
first `chat.blocked` value the server observes for a pane is recorded without
an event (whoever read it just saw it in `/turns`). The server recomputes the
value at most once a second per pane, when an approval opens or closes, the
agent's status changes or a transcript nudge fires, and only while some caller
that read the pane's `/turns` holds `/api/events` open. The events only tell you
to re-read sooner — the authoritative state is `chat.blocked` on `/turns`, so
re-read after every reconnect instead of reconstructing from events. A dialog
seen only on the rendered screen shows on the next `/turns` read (and as
`blockedBy:"terminal"` on a refused send); a send refused that way emits
nothing itself.

### Chat v2 records (driver-owned conversations)

A pane can hold a chat-v2 conversation: the daemon runs the agent itself
through its structured protocol, and the pane's shell stays idle as its anchor
(see `docs/managed-chat.md`). On the phone such a pane is **read + approve
only**, and every rule above for a `managed` binding applies:

- `/turns` answers `chat.binding:"managed"`, with the same keys as any managed
  record plus `capabilities.streaming:false`. `managed.provider` is
  `{id:"claude", name:"Claude Code"}`; `managed.phase` is `connecting`,
  `ready`, `running`, `blocked` or `disconnected` (an open set).
- `historyEpoch` is `c2:<chatSessionId>:<epoch>`; compare it, never parse it.
  It changes when the daemon reloads the record (a restart): replace your rows.
  `agentSessionId` is the agent's own conversation id once known, the
  record's id before that, so it can change once right after the first turn
  starts; that reads as a conversation change.
- Every read is a full bounded page (`mode:"snapshot"`, `reset:true` when you
  sent a cursor, `hasMore:false`; `dir=back` answers an empty `older` page).
  `truncatedHead:true` means older rows exist that the phone cannot page to,
  and `chat.historyTruncated` is `true` on the same read. Tool bodies always
  carry `n` and `bytes`; they are inline heads of at most 4 KiB with
  `truncated:true` when cut; these rows have no `srcOffset`, so `/turns/block` cannot open them.
  When the daemon itself cut a body, `bytes` counts only the part it kept (a
  lower bound).
- A pending tool permission or question is `chat.blocked`
  `{by:"approval", approvalId}`, and its opening and closing are
  `chat.blocked` / `chat.unblocked` events (`agent:"claude"`) under the same
  rules as above. Answer it through `/api/approvals` exactly as
  any other native decision (`POST /api/approvals/<id>` for the v1 Yes/No
  projection, `POST /api/approvals/<id>/answer` with `decision-v2`). The first
  answer from any device or the desktop wins. The record's `sessionId` is the
  pane id, and it arrives on `/api/approvals` and the `approval` SSE event like
  any other. A `meta` row `Waiting for approval: …` marks it in the
  conversation; once settled the row with the **same `id`** reads `Allowed`,
  `Denied` or `Approval cancelled`.
- A pending tool permission's `summary` on `GET /api/approvals` is the whole
  request for a client that declares `terminal-prompt-answer` or `decision-v2`: up to 4,000
  characters or 100 lines, then `…`, with real line breaks and tabs. Draw it as
  plain text over as many lines as it needs. For the agent's own file tools it
  names each file and its size, one per line (`Edit src/a.ts, +3 −1`,
  `Write src/a.ts, 40 lines, replaces the file`); `notes.md → docs/a.md` is a link
  and the file it leads to. A character that plain text
  cannot show is written as `[U+202E]`. Everywhere else (a push, a settled
  record, any other client) `summary` is the short line, at most 200
  characters and `…`.
- Some of them are **view-only** on every device: a request longer than that,
  one with a character that had to be written out, one that asks to run outside
  the agent's sandbox, a file outside the chat's folder, a Codex command that is
  not named, runs outside the chat's folder or brings more permissions of its
  own, a Codex file change that asks for a whole folder, and, on a server
  without `--allow-transcript`, any request over 200 characters (its `summary`
  is the short line, and its `reason` names the setting that shows the rest). The record has no `choices`,
  `promptFingerprint`, `question`, `form` or `formFingerprint`, and its `reason`
  says what to do. `POST /api/approvals/<id>/decline` denies it, under the same
  rules as any other decline; every other answer gets
  `501 {error:"answer-in-terminal", reason:"unsupported-shape"}`, and nothing
  is answered. The desktop's answer resolves the record (`phase:"resolve"`,
  `resolvedBy:"desktop"`), so the card goes as after any other answer. A
  request asked again with other text is a new record, which can be answerable.
- An allow is checked against the disk once more: when a file edit no longer
  leads where the card said (a link changed, the file exists now), it answers
  `409 {error:"prompt-changed"}` and a new record replaces the card.
- `POST …/chat/messages` answers `409 {error:"managed-read-only"}`
  (`effect:"none"`), and `POST …/chat/launch` answers
  `409 {error:"launch-not-ready", reason:"agent-running"}`: the pane already
  has a writer. A launch from the phone never creates such a record. A launch
  still in flight when the desktop starts a chat-v2 conversation in the pane is
  refused the same way, before anything is typed.
- `chat.agentStatus` is `running` while a turn runs and `awaiting_input` while
  it waits on an approval or a question, as a terminal binding reads at a
  permission prompt; `idle` between turns.
- `POST …/chat/cancel` interrupts the running turn. As on a terminal binding,
  `capabilities.cancel` is shown only to a caller that sent `chat-cancel`, and
  `chat.turn` (`id` = the turn's user row id, the `turnId` a cancel may name)
  to one that sent `chat-cancel` or `chat-queue`. Answers follow the cancel table:
  202 `interrupt-requested` with `cancel` progress, 409 `turn-not-running`
  `{turn}`, `session-changed`, `turn-already-interrupted`, `cancel-id-conflict`,
  `cancel-cooldown` (the same id is still in flight), 507
  `message-history-full`, 500 `cancel-failed` (`effect:"uncertain"`). The
  receipt (`GET …/chat/cancel/<clientCancelId>`) and SSE `chat.cancel` follow
  the cancel outcome rules; `ended` comes with `evidence:"native"` (the
  conversation recorded how the turn ended). These receipts live in memory for
  the id's 24 h lifetime: after a daemon restart a receipt reads `none`.
- A `transcript.nudge` fires when the conversation changes.
- When the conversation is handed to the terminal from the desktop, the pane
  reads as an ordinary terminal binding again (the agent's TUI resumed the
  same conversation): the binding and `historyEpoch` change, so replace your
  rows.

---

## Proposed: contract v-next (all served)

> **Status: every item is served on `main`.** The heading keeps its name so
> existing references to it still resolve.
>
> - **Served** (described from serving code): item 1, typed turn failure
>   (`turnFailure`); item 2, Codex account status
>   (`codexAccountStatus`; #1668); item 3, the chat cancel outcome on the Esc
>   path and the native Codex path (`chatCancelOutcome`; #1665, #1669);
>   item 4, account per pane and handoff lineage (`paneAccount`,
>   `paneHandoff`; #1664); and item 5's read routes,
>   `GET /api/git/projects`, `GET …/git/branches` and `GET …/git/checks`
>   (`gitProjects`, `gitChecks`; #1663); and item 5's worktree creation,
>   `POST …/git/worktree` and its receipt (`gitWorktrees`; #1666).
> - Gate a client path on the `/api/config` key of its item (below): a
>   daemon from before an item omits that key.
>
> Shared types: `src/shared/phoneTurnFailure.ts`,
> `src/shared/phoneCodexAccountStatus.ts`, `src/shared/phoneChatCancelOutcome.ts`,
> `src/shared/phonePaneAccount.ts`, `src/shared/phoneGitV1.ts`.

All items are additive. None moves `protocolVersion` or `chatVersion`.

### Discovery

Flat, per-caller `/api/config` keys, **omitted (not `false`)** when the caller
cannot use them, exactly like the keys above. An absent key means "not on this
daemon"; never probe with a write.

| Key | Present when | Advertises |
| --- | --- | --- |
| `turnFailure` (**served**) | always | `failure` on the surfaces in item 1, and the `turn_failed` push (§7) |
| `codexAccountStatus` (**served**) | `--allow-transcript`, and a pane this caller may read has a live Codex relay | `GET /api/sessions/<id>/codex/account-status` |
| `chatCancelOutcome` | `chatCancel` is true and the cancel receipt store loaded | **Served** (see Chat cancel outcome): `cancel` on the cancel answer, the cancel receipt route, `chat.cancel` SSE |
| `paneAccount` (**served**) | caller may input, `--allow-transcript`, and the attached desktop announced `accounts.envForAccount` | `accountId` on `POST /api/sessions` and on `GET /api/agent-launch-options` |
| `paneHandoff` (**served**) | caller may input | `handoffFrom` on `POST /api/sessions`, echoed on rows and history |
| `gitProjects` | caller may input (**served**) | `GET /api/git/projects`, `GET …/git/branches` |
| `gitWorktrees` | caller may input and the worktree receipt store loaded (**served**) | `POST …/git/worktree` and its receipt |
| `gitChecks` | caller may input (**served**) | `GET …/git/checks` |

Per session, `/turns` `chat.capabilities` gains `accountStatus: true` for a
`terminal` binding whose agent is `codex` and whose pane has a live relay to
its account server (**served**; omitted otherwise). The route stays
authoritative.

**`paneAccount` is mandatory before sending `accountId`.** `POST /api/sessions`
ignores unknown body keys on every daemon that predates this, so an
`accountId` sent to an older daemon is silently dropped and the pane spawns
on the workspace's bound account. Also check that the 201 row echoes the
`accountId` you sent.

**Desktop capability handshake.** `paneAccount` depends on a desktop bridge
command that older desktops do not have. The key appears only after the
attached desktop has announced support for `accounts.envForAccount` on this
connection (the desktop sends `daemon.phone.register {commands:[…]}`; an older
desktop sends no list and so never enables it); it disappears when the desktop
detaches. Any failure of that
command (unsupported, timeout, malformed answer, desktop gone) refuses the
create. The daemon never falls back to the workspace's account environment
when an `accountId` was sent.

### Defaults this contract assumes (owner decisions pending)

- Codex `sessionBudgetExceeded` is **not** `quota`: it reads `reason:"unknown"`
  with `providerCode:"sessionBudgetExceeded"`.
- A Claude subscription usage cap reads `rate-limited`; Claude reports it as
  `rate_limit`, and `providerCode` is the only finer signal.
- A `codex` typed by hand and OpenCode get no typed failure (v1 limit).
- Worktree removal is not in v1; the desktop's cleanup UI reclaims phone
  worktrees (item 5).

### 1. Typed turn failure (served)

> **Served.** `/api/config` answers `turnFailure: true`. The daemon classifies
> with `src/shared/phoneTurnFailure.ts` and fans one result out through
> `src/daemon/turnFailure/serveTurnFailure.ts`: it is stamped with the pane's
> current `t1:` turn id (the one `chat.turn.id` shows; absent before the
> pane's first turn), held on the pane until its next turn opens, and handed
> unchanged to every surface below and to the `turn_failed` push, so `turnId`
> and `at` are identical everywhere. A second delivery of the same turn's
> failure keeps the first object and sends no second push.

When a turn ends in failure the daemon reports only what the provider said,
in structured form:

```jsonc
"failure": {
  "reason": "rate-limited",        // "rate-limited" | "auth" | "quota" | "network" | "unknown" (closed)
  "provider": "claude",            // "claude" | "codex" (open)
  "providerCode": "rate_limit",    // provider's own code, verbatim, ^[A-Za-z][A-Za-z0-9_]{0,63}$; optional
  "httpStatus": 429,               // codex only, when the error names one; optional
  "message": "You've hit your limit · resets 3pm", // ≤ 280 UTF-16 units, sanitized (see below), plain text; optional
  "retryAfterMs": 30000,           // reserved, never sent today
  "resetAt": 1760000000000,        // reserved, never sent today
  "at": 1758712345123,             // epoch ms the daemon saw it
  "turnId": "t1:…"                 // chat.turn.id of the failed turn, when known; optional
}
```

Render `reason` for the headline and `message` (when present) as the body.
Every provider- or server-authored string in this section (`message`, rate-limit
`limitName`, check `name` and `workflow`) is sanitized the same way: C0/C1
controls, bidi embeddings, overrides and isolates (U+202A–202E, U+2066–2069),
zero-width characters (U+200B–200F) and U+FEFF are removed, lone surrogates
are dropped, whitespace is collapsed, and a clipped string ends in `…` without
splitting a surrogate pair.
Never parse `message`: a reset time in it is prose, not a field. Neither
source carries a structured retry-after or reset time, so `retryAfterMs` and
`resetAt` stay absent.

**One failure, several surfaces.** The same failure can reach you on up to
five surfaces and again after a reconnect. Deduplicate by `(sessionId,
turnId)`, or by `(sessionId, at)` when `turnId` is absent; the daemon sends
identical `turnId` and `at` values on every surface for one failure.

**Sources and mapping (normative).**

Claude Code `StopFailure` hook. It fires instead of `Stop`, and the bridge
forwards its payload verbatim. Input fields: `error` (required),
`error_details`, `last_assistant_message` (verified on Claude Code 2.1.285).
`message` comes from `last_assistant_message`, never from `error_details`
(raw API text that Claude Code marks internal).

| `error` | `reason` |
| --- | --- |
| `rate_limit` | `rate-limited` (includes subscription usage caps) |
| `billing_error` | `quota` |
| `authentication_failed`, `oauth_org_not_allowed`, `cloud_credential_error`, `account_on_hold`, `verification_required` | `auth` |
| `overloaded`, `server_error`, `invalid_request`, `model_not_found`, `max_output_tokens`, `unknown`, anything else | `unknown` |

Claude has no connection-failure code, so Claude never yields `network`.

Codex: `turn/completed` with `turn.status: "failed"` on the pane's own relay
stream (codex-cli 0.157.1 schema). `message` is `turn.error.message`;
`additionalDetails` is never sent. An `error` notification with
`willRetry: true` is not a failure, and an interrupted turn is a cancel.

| `codexErrorInfo` | `reason` |
| --- | --- |
| `rateLimitExceeded` | `rate-limited` |
| `usageLimitExceeded` | `quota` |
| `unauthorized` | `auth` |
| `httpConnectionFailed`, `responseStreamConnectionFailed`, `responseStreamDisconnected` | `network`; `rate-limited` if `httpStatusCode` is 429, `auth` if 401/403 |
| `responseTooManyFailedAttempts` | `unknown`; 429 → `rate-limited`, 401/403 → `auth` |
| `sessionBudgetExceeded`, anything else, or `null` | `unknown` |

**Scope.** Claude: any pane with the wmux hook bridge installed. Codex: only
panes with a daemon-owned relay (phone-created Codex panes on Unix). A `codex`
typed by hand has no relay; its `notify` carries no failure detail and, from a
shared app-server, no provable pane (see #1657). OpenCode: none. The Moa
(HQ brain) pane: none. Its hooks go to the desktop, never to the daemon
(`WMUX_HOOKS_TO_MAIN`), and it registers no `StopFailure` hook, so its `/turns`
never carries `lastFailure`.

The relay reports a failure only for a thread the pane itself owns (the
server sends a thread's notifications to every connection subscribed to it).
That `turn/completed` also ends the pane's turn, and the daemon sends the
`idle` frame with `failure` for it. History records it as one `failed` entry
with `failure`; a Codex Stop that arrives afterwards for the same turn is not
recorded as `completed`. The held failure belongs to the Codex thread it
happened in, so `chat.lastFailure` is omitted once the pane moved to another
thread, as for a Claude conversation.

**A late delivery.** Hook delivery is retried and can arrive after the next
turn started. The daemon files a failure by when it happened, not when it
arrived: one that predates the open turn is stamped with the turn it ended,
kept for history only, and never held, pushed or sent on a liveness frame,
so a running turn is never shown as failed.

**Where it appears.**

| Surface | Field | Lifetime | `message` |
| --- | --- | --- | --- |
| `/turns` `chat` | `chat.lastFailure` (terminal binding) | until the next turn starts in that conversation | yes |
| `/api/sessions` row | `lastFailure` | until the next turn starts | only with `--allow-transcript` |
| `/api/events` `agent.liveness` | `failure` on the frame that ends the turn | live-only | yes (the fleet copy already needs a `/turns` read) |
| `/api/stream` `agent.liveness` | `failure` | live-only | **no** (same narrowing as `tool`) |
| `/api/history` entry | `failure` on `outcome: "failed"` | kept with the entry | yes (history already needs `--allow-transcript`) |

The frame that ends a failed turn carries `state: "idle"` plus `failure`. The
turn is over, so `idle` is the truthful state, and a client that ignores
`failure` renders what a finished turn renders. Daemons before #1873
reported `busy` there.

"The next turn starts" means the pane opens a new turn: a prompt reaches the
agent (typed, or a queued phone send delivered to it) or the agent starts
one by itself. A phone send still waiting in the queue keeps the failure.
A daemon with the queue enabled delivers the next queued item as soon as
the failed turn ends, so on such a pane the failure can be gone by the next
read; the `agent.liveness` frame and the push are what carry it then.
`chat.lastFailure` is also omitted when the pane has since moved to another
conversation. The held failure lives in memory: a daemon restart drops it
(history keeps its copy).

### 2. Codex account status (read-only, served)

The route reads the pane's shared Codex app-server over a second,
short-lived connection that starts no thread work. A spike on codex-cli
0.159.2 and a live run on 0.157.1 confirmed that such a connection is
answered. Only panes with a daemon-owned relay qualify
(phone-created Codex panes on Unix): the relay proves which account server
the pane talks to.

```
GET /api/sessions/<id>/codex/account-status
→ 200 {
    "auth": { "state": "signed-in", "method": "chatgpt" },   // state: signed-in | signed-out | unknown; method: chatgpt | apikey | other
    "rateLimits": {                                          // null when unavailable (e.g. an API-key account)
      "ordinaryUsageAllowed": false,                         // the server's verdict; null = unavailable
      "planType": "pro",                                     // verbatim, open set; null when absent
      "buckets": [{
        "limitId": "codex", "limitName": "Codex",
        "primary":   { "usedPercent": 100, "windowMinutes": 300,   "resetsAt": 1760000000000 },
        "secondary": { "usedPercent": 41,  "windowMinutes": 10080, "resetsAt": 1760400000000 },
        "reachedType": "rate_limit_reached"                  // verbatim, open set; null when not reached
      }]
    },
    "fetchedAt": 1758712345123,
    "cached": true
  }
→ 404 {error: "pane-not-found"}
→ 403 transcript refusal (as `/turns`)
→ 503 {error: "unavailable", reason: "no-account-server" | "upstream-failed" | "unsupported-platform"}
```

The example shows every field. Real ChatGPT accounts observed in the spike
answer a single bucket (`limitId: "codex"`, `limitName: null`) with one
weekly window, `primary.windowMinutes: 10080`, and `secondary: null`: do not
assume a 5-hour primary or that a secondary window exists.

| 503 `reason` | When |
| --- | --- |
| `no-account-server` | the pane has no live relay (not a Codex pane, a Codex typed by hand, the relay closed) |
| `upstream-failed` | the auth read failed or timed out (5 s). A failed rate-limit read alone is `rateLimits: null` in a 200 |
| `unsupported-platform` | Windows or a WSL pane |

The account is the one **this pane runs on** (its spawn `CODEX_HOME`, else
the default), not the workspace's next-launch binding. The daemon sends
`getAuthStatus {includeToken:false, refreshToken:false}` and
`account/rateLimits/read {excludeResetCreditDetails:true}` to that account's
already-running app-server. It never starts an account server and never sends
a model request. The rate-limit read does reach the provider's backend, so
reads are cached per account for 60 s (`cached: true`), and there is no
refresh parameter. `cached: true` also marks an answer shared with a read
already in flight. The cache key is the account's Codex home plus its
credential file, so a new sign-in there is read at once. A failed auth read
(503 `upstream-failed`) is remembered for 10 s, and so is an answer whose
rate-limit read failed (`rateLimits: null`), so a failing server is not asked
again on every request. A signed-out or API-key account is not asked for rate
limits (`rateLimits: null`). Every answer, 503 included, is
`Cache-Control: no-store`. The cache is in memory: a daemon restart reads
again.

Never on this wire: the auth token, e-mail, account id, credit balance, the
backend's upsell banner, config paths. `resetsAt` is epoch ms (the server's
seconds × 1000); a value outside 2020-01-01 … 2100-01-01 reads `null`. `planType`
comes from the single-bucket view, else the first bucket that names one. Do not infer "usage is available again" from `usedPercent` or
`resetsAt`; `ordinaryUsageAllowed` is the only verdict.

Needs `--allow-transcript` (like `GET …/accounts`), not input.

### 3. Chat cancel outcome

**Served** for the Esc path (Claude and Codex) and for the Codex
`turn/interrupt` path with `native` evidence on panes with a daemon-owned
relay: see "Chat cancel outcome", right after "Chat cancel". The spike behind
item 2 (codex-cli 0.159.2) confirmed that a side connection may interrupt a
turn it did not start, and that the owning connection then receives
`turn/completed {status:"interrupted"}` for it.

### 4. Account per pane, and handoff lineage (served)

`POST /api/sessions` gains two optional fields:

```json
{
  "workspaceId": "ws-…",
  "cwd": "/Users/me/repo",
  "accountId": "3f1c2e4a-0b6d-4c1e-9a7f-2d8e5b6c7a90",
  "handoffFrom": { "sessionId": "web-5b0c…", "agentSessionId": "0199f1c2-…" }
}
```

**`accountId`** is an id from `GET /api/sessions/<id>/accounts`
(`accounts[].id`), never a path. It needs the input grant **and**
`--allow-transcript` (the account list itself needs transcript access), and
`workspaceId`. The desktop resolves it to that account's config directory,
and the new pane's `CLAUDE_CONFIG_DIR` **or** `CODEX_HOME` (whichever matches
the account's vendor) is set to it. The other vendor's key keeps the
workspace binding. The workspace's binding itself does not change, and no
later pane inherits the choice. The pane keeps the account across daemon
recovery, because its environment is persisted with it.

The chosen vendor's workspace binding is not consulted at all, so a broken
binding for that vendor does not block the pane. A broken binding for the
other vendor still refuses (`workspace-account-missing`).

With `agentLaunch`, the agent runs through a login shell (`$SHELL -lc`),
whose profile could export another `CLAUDE_CONFIG_DIR` / `CODEX_HOME`. For
bash, zsh, sh, dash and ksh the daemon exports the pane's resolved keys again
after the profile, right before the agent, on the first launch and on every
recovery replay. `chat/launch` types into the pane's interactive shell, whose
`.zshrc` / `.bashrc` can export another account too: on a pane created with
`accountId`, a launch of that account's vendor is typed with the account's key
as a one-command prefix (`CLAUDE_CONFIG_DIR='<dir>' claude --session-id <uuid> -- '…'`), so the
agent runs on the chosen account. A pane without `accountId` and the other
vendor's agent are typed as before. Not covered: fish and PowerShell wrappers
for `agentLaunch` (a launch is only typed into zsh, bash or sh), and an agent
the user types by hand, where the shell's own export still wins.

If the account's directory is gone when a pane is recovered, the key is
dropped with a warning in the daemon log and the CLI uses its default
credential, the same way the desktop treats a binding whose directory went
missing. It is never passed to the CLI, which would create an empty, signed-out
config there.

The credential is checked again once the body has arrived, and again after
each desktop round trip, before any account answer is sent: a device revoked
in between gets `401 {error:"authorization-expired"}`, not a hint about
whether the id exists.

| Status | Body | When |
| --- | --- | --- |
| 400 | `{error:"invalid-account-id", effect:"none"}` | not `^[A-Za-z0-9_-]{1,128}$` |
| 400 | `{error:"workspace-required", effect:"none"}` | `accountId` without `workspaceId` |
| 400 | `{error:"unknown-account", effect:"none"}` | no such account on this desktop. An unknown id and another host's id get the same answer |
| 400 | `{error:"account-vendor-mismatch", effect:"none"}` | `agentLaunch.agent` is anything other than the account's vendor. The vendor is not echoed |
| 401 | `{error:"authorization-expired"}` | the credential stopped holding the input grant while the request was in flight |
| 403 | the input or transcript refusal | the caller lacks either grant |
| 409 | `{error:"account-directory-missing", effect:"none"}` | the account's directory is gone (checked at resolution and again right before the spawn) |
| 409 | `{error:"workspace-account-missing", effect:"none"}` | the workspace's binding for the **other** vendor points at a directory that is gone. Also answered for a create without `accountId` when the attached desktop announced `accounts.envForAccount` |
| 503 | `{error:"desktop-unavailable", effect:"none"}` | no attached desktop supports the command, or any desktop request for the create failed (including a desktop that detaches or times out mid-create, and the catalog lookup for `agentLaunch`) |

The 201 row adds `accountId` (only for a pane created with one) so the phone
can confirm it was honoured. With both `accountId` and `agentLaunch`, the model
and effort are validated against the catalog of the **chosen** account, not
the workspace's. `GET /api/agent-launch-options` accepts `accountId` next to
`workspaceId` (same grants, same refusals) so the picker shows that account's
models. `accountId` is **not** accepted by `POST …/chat/launch`: launch types
into a shell whose environment was fixed at spawn, and its body refuses
unknown keys (`invalid-chat-request`).

**`handoffFrom`** records where the work came from. The daemon stores it on
the new pane with `verified` and `at`:

```json
"handoffFrom": { "sessionId": "web-5b0c…", "agentSessionId": "0199f1c2-…", "verified": true, "at": 1758712345123 }
```

`verified` is true only when the source pane was live and readable by this
caller at creation, and `agentSessionId` (when sent) matched its current
conversation. False means "not proven" (the source may have closed), never an
error. A source the caller may not read is stored exactly like a missing one,
so the answer does not confirm hidden panes. A malformed object (unknown key,
bad id) is `400 {error:"invalid-handoff", effect:"none"}`. No id field
(`accountId`, `handoffFrom.sessionId`, `handoffFrom.agentSessionId`) may be an
`Object.prototype` member name (`constructor`, `toString`, `__proto__`, …);
such an id is refused like any malformed one. The stored value appears on the
`/api/sessions` row and on every `/api/history` entry of the new pane.

Narrowings, because `/api/sessions` rows reach every reader:

- `agentSessionId` is compared with the source's conversation only on a
  `--allow-transcript` server. Without it, a handoff that names one is stored
  with `verified: false`, so `verified` cannot be used to test guesses.
- The row's `handoffFrom` carries `sessionId` only when the reader may attach
  the source pane (it still exists and is not hidden from that credential);
  otherwise the row has just `{verified, at}`. `agentSessionId` rides along
  with `sessionId` only on a `--allow-transcript` server. `/api/history`
  (which needs that grant) always carries the stored value.

The source counts as live only while it is not `dead` or `suspended`. The
lineage is on the new pane from the moment it is created, so the pane's
first history entry already carries it.

**Long handoff text travels as a file.** `chat/launch` takes at most 2,000
UTF-16 units of prompt. Upload the handoff body with `POST /api/upload-file`
(`generalFileUpload`, `X-Wmux-File-Extension: md`), then launch with a short
prompt that names the returned `path`. The daemon never reads that path from
a request; it is only text in the prompt. Two limits to design for: the file
expires 24 h after upload, and it lives outside the pane's working directory,
so Claude in default mode asks for permission to read it (answer it in Chat or
Terminal).

The flow has two steps: create the pane with `accountId` and `handoffFrom`
and no `agentLaunch`, wait for `/turns` `launch.ready`, then
`POST …/chat/launch` with the prompt. `agentLaunch` would start the agent
without a prompt and make the pane ineligible for `chat/launch` (a bare
`chat/launch` with no `prompt` has the same effect), and launch
cannot pick a model or effort.

### 5. Git v1 (priority-3 track): projects, branches, worktree creation, CI checks

> **Served:** `GET /api/git/projects`, `GET …/git/branches` and
> `GET …/git/checks` (keys `gitProjects`, `gitChecks`;
> `src/daemon/web/phoneGitRead.ts`), and `POST …/git/worktree` with its
> receipt (key `gitWorktrees`; `src/daemon/web/phoneWorktree.ts`).

Every request names a session (`/api/sessions/<id>/…`), except the project
list, whose rows hand you one. The daemon derives the repository from that
session's trusted `spawnCwd`, exactly as `/git` and `/git/pr` do. **The phone
never sends a path, a ref or a refspec to these routes.** Push, PR creation
and merge are not in v1: they are the separate
[Phone git write actions](#phone-git-write-actions-push-pr-create-merge),
served only when the host runs `wmux web --allow-git-write`.

**Where it runs.** In the daemon, with no desktop round trip. The inputs are
daemon state (live sessions and their `spawnCwd`), the daemon already runs
the hardened phone Git runner (fixed `-c` config, sanitized environment,
output bounds) and `gh` for `/git/pr`, and these routes must work on a
headless daemon. Nothing here needs the desktop's workspace registry.

**Gates, budget, audit.** All routes need the input grant and an attachable
session, the same as `/git` (`gitControl`); the reads change nothing and
write no audit line. They share the existing four-slot Git/PR budget
(`429 {error:"git-busy"}`) and the 5 s per-`git` timeout; `gh` keeps its 8 s
timeout. Every `git` the daemon runs for the phone is local only: no
transport is allowed and a partial clone never fetches a missing object.
The exceptions to the 5 s bound are `git worktree add` itself and, when a
repeated request recovers one, the `git status` and `git worktree remove`
that cover its whole checkout, bounded at 120 s: they cross a whole tree,
and killing the add at 5 s would manufacture the half-written state the
receipt exists to describe. Worktree creations do
not use the four read slots: each caller runs one at a time and the daemon at
most two (`429 git-busy` beyond that). They run in the background (below)
and serialize per repository, keyed by the realpath of the git common dir.
Each creation that
passes validation writes one line to the device audit log
(`device-audit.jsonl`): event `git-worktree`, the device id (empty for the
operator token), and the outcome tag as `reason`. No path and no branch name
is logged.

#### `GET /api/git/projects`

```jsonc
→ 200 {
  "projects": [{
    "projectId": "a1b2c3d4e5f6",       // sha256(realpath of the main worktree root)[0,12); opaque
    "name": "wmux",                    // last segment of the main worktree; display only
    "sessionId": "web-5b0c…",          // address this project's routes with this session
    "sessions": [
      { "sessionId": "web-5b0c…", "branch": "main", "linkedWorktree": false },
      { "sessionId": "pty-7f3c", "branch": "phone/fix-login", "linkedWorktree": true }
    ]
  }],
  "truncated": false,
  "degraded": true                     // optional: some sessions' repositories could not be read
}
→ 409 {error:"git-operation-failed"}   // no repository could be read at all (git missing, timeouts)
```

A separate route on purpose: `/api/sessions` is polled every few seconds and
must not start Git subprocesses. Repository facts are cached per `spawnCwd`
(its realpath) for 10 s; each answer is then filtered to the sessions this
caller may attach (never the brain pane), so a project appears only because
such a session has its `spawnCwd` inside it. Worktrees of one repository
group into one project. The listing looks at the 200 most recently active
sessions within a 15 s budget; anything it did not reach sets `truncated`,
as does a 51st project (at most 50 are returned). A workspace whose panes
are all closed has no project here (the same evidence rule as
`workspaceId`). A submodule checkout is a project of its own.

#### `GET /api/sessions/<id>/git/branches`

```jsonc
→ 200 {
  "projectId": "a1b2c3d4e5f6",
  "current": { "branch": "main", "head": "<oid>", "detached": false },   // branch/head null when detached/unborn
  "branches": [{
    "name": "phone/fix-login",
    "head": "<oid>",
    "committedAt": 1758712345000,
    "upstream": { "name": "origin/phone/fix-login", "ahead": 2, "behind": 0, "gone": false },  // optional
    "worktree": { "leaf": "phone-fix-login", "main": false, "sessionIds": ["pty-7f3c"] }          // optional
  }],
  "truncated": false
}
→ 404 {error:"session not found"}   409 {error:"not-a-git-repo"}   429 {error:"git-busy"}
→ 409 {error:"git-operation-failed"}   // git could not answer (timeout, failed listing); retry later
```

Local branches (`refs/heads/*`) only, newest tip first, at most 200. Names
are display text; no route accepts one back. `worktree.sessionIds` lists a
pane only when it runs in this same repository (same git common dir); among
nested worktrees the deepest one owns it. A git too old to list worktrees
answers without `worktree`.

#### `POST /api/sessions/<id>/git/worktree`

```json
{ "slug": "fix-login", "requestId": "3f1c2e4a-0b6d-4c1e-9a7f-2d8e5b6c7a90" }
```

Exactly these two keys. `slug` is 1–40 characters of `a-z`, `0-9` and single
hyphens, no leading or trailing hyphen
(`^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$`). `requestId` is a UUID,
minted once when the user taps Create; any letter case is accepted (iOS
`UUID().uuidString` is uppercase) and the server lowercases it, so the
receipt echoes the lowercase form and a retry in either case is the same
request. The server derives everything
else:

- the base: the session's `HEAD` commit, resolved **once** to an oid before
  anything is written (no fetch);
- branch `phone/<slug>`;
- directory `${wmuxHome}/worktrees/<projectId>/phone-<slug>`;
- the command: `git worktree add -b phone/<slug> -- <dir> <base-oid>`, with
  `core.hooksPath` pointing at an empty directory the daemon owns (no
  repository hook runs), `core.attributesFile` at an empty file (only the
  tree's own attributes and `info/attributes` apply), every configured
  content filter driver switched off on the command line, and no transport.

Every directory from the daemon's data directory down to `<projectId>` must
be a real directory, not a symbolic link or junction
(`worktree-path-unsafe`); missing ones are created one level at a time, and
the check is repeated right before the add.

Refused before anything is written: a bare repository, an unborn `HEAD`, a
merge/rebase/sequencer in progress, a repository with submodules
(`.gitmodules` at the base commit; submodules are not checked out by a phone
worktree, so they are refused rather than left empty), and content filters.
The filter check scans every path of the base commit's whole tree (not only
the session's subdirectory) for a set `filter` attribute, as
`git check-attr --source` resolves it from the tree's `.gitattributes` files
and `info/attributes`; any hit refuses the create
(`git-filters-require-desktop`). A global `git lfs install` alone, with no
`filter=` attribute in effect in the tree, is not a refusal. The scan needs
git 2.40 or later (`git-version-unsupported` otherwise) and has a 30 s
bound. On Windows the directory plus the longest path in the tree must fit
260 characters, and the directory, as well as the directory plus the longest
directory in the tree, 247 (Git for Windows creates no longer directory
without `core.longpaths`); either is `path-too-long`. Elsewhere only the
directory is bounded.

**The answer is asynchronous.** Checking out a tree can take longer than any
reasonable request, so the create never runs inside the HTTP request:

```jsonc
→ 202 { "requestId": "3f1c2e4a-…", "replayed": false, "state": "pending" }
```

Then poll the receipt every 2 s:

```jsonc
GET /api/sessions/<id>/git/worktree/<requestId>
→ 200 {
  "requestId": "3f1c2e4a-…",
  "state": "pending" | "created" | "refused" | "unknown" | "none",
  "projectId": "a1b2c3d4e5f6",                      // created
  "branch": "phone/fix-login",                      // created
  "base": "<oid>",                                  // created: the commit the branch starts at
  "cwd": "/Users/me/.wmux/worktrees/a1b2c3d4e5f6/phone-fix-login",   // created
  "leaf": "phone-fix-login",                        // created
  "error": "branch-exists",                         // refused, or unknown ("git-outcome-unknown")
  "retryAfterMs": 5000                              // unknown only: a step could not run to an answer, git is still writing the checkout, or a removal under way is still incomplete; repeat the POST after this
}
```

A repeat POST with the same body answers **200 with this same receipt body**
plus `replayed: true`, when the receipt is `pending`, `created` or
`refused`; there is one shape for the created answer. A repeat of an
**`unknown`** receipt is a recovery run instead (202, `pending` again; see
below). The receipt route needs the input grant, like the POST.

| POST status | `error` | When |
| --- | --- | --- |
| 400 | `invalid-git-request` | body shape, extra key, malformed `requestId` |
| 400 | `invalid-slug` | slug fails the rule |
| 409 | `not-a-git-repo` | the session has no recorded `spawnCwd` (answered before the body is read) |
| 409 | `request-id-conflict` | this `requestId` was used with another slug or session |
| 429 | `git-busy` | this caller already has a creation running, two are running, or this caller holds 100 receipts that are all still pending |
| 503 | `git-receipts-unavailable` | the receipt store could not be read (the key is also hidden) |

The receipt route answers 400 `invalid-git-request` for an id that is not a
UUID and 503 `git-receipts-unavailable` like the POST.

**When the add does not finish.** Right before `git worktree add` starts,
the receipt store durably records what this request is about to create: the
repository, the base oid, the directory and the branch, both of which were
just found absent. Recovery acts on that record only, so it never removes
anything this request did not create. On the 120 s bound the add is stopped
together with every process it started (the checkout runs as a child
`git`). If the add ran and did not finish cleanly (it failed, hit the bound
or a signal, or the daemon stopped), the daemon looks at what is there.
Nothing left (no `phone/<slug>` branch, no directory, no registered
worktree) is `refused` with `git-operation-failed`, and no empty
`<projectId>` directory is left behind; when git itself failed the checkout
and kept only the branch it had just created, untouched, that branch is
removed and this is the same refusal (a partial clone missing objects is one
such case: nothing is fetched). Anything left, or anything the daemon could
not determine (a `git` that did not answer), is `unknown` with
`git-outcome-unknown`. Repeating the same POST then recovers, before
anything about the main checkout is checked (a merge or rebase in progress
there does not stop it). Only the recorded directory and branch are looked
at; no other worktree registration of the repository is touched:

- a finished, clean checkout of `phone/<slug>` at the recorded base is
  adopted: the receipt becomes `created`, also when git left it locked
  `initializing` because the command that made it died first;
- a checkout git is still writing (its index lock exists), or one a process
  still holds on Windows, is left exactly as it is and the receipt stays
  `unknown`, now with `retryAfterMs`. On Windows that process is usually a
  `git reset --hard` that outlived a daemon restart, and once it is done the
  finished checkout is adopted as above; it can also be a shell in the
  checkout, a program with a file open in it, or an ACL that forbids
  deleting it, which do not end on their own. A recovery step that could not
  run to an answer (a `git` that timed out, could not start or could not
  read the configuration) leaves the receipt the same way, and so does a
  removal git ran but could not finish;
- a checkout git left locked `initializing` before its checkout began (no
  index, nothing in it but its `.git` file) is removed, unless a session
  runs inside it; a removal that was cut short is finished by the next
  repeat. A registration whose directory is gone is removed too. The
  recorded `phone/<slug>` branch, checked out nowhere, still at the recorded
  base and never moved since it was created, is deleted (in a repository
  that keeps no reflogs, `core.logAllRefUpdates=false`, the record alone
  says it is this request's). The create then runs again;
- anything else (a checkout with changes in it or with anything else added,
  another branch checked out, a lock with another reason, a session running
  inside it, a branch with history) is left alone and refused
  (`worktree-path-exists`, `branch-exists`); the desktop cleanup list
  reclaims it. A request that never reached the add has no record and
  recovers nothing: its repeat simply runs the create, whose refusals report
  whatever is there.

Repeat the same POST after `retryAfterMs`, a bounded number of times: stop
after about 12 tries (a minute) and point the user at the desktop's cleanup
list. If that list shows nothing for the slug, the worktree's registration or
its `phone/<slug>` branch may be left in the repository. Each repeat runs
about ten `git` commands on the desktop.

Known limitation: a checkout whose writer was killed outright (the whole
process tree at once, or a power loss) keeps a stale index lock and keeps
answering `unknown`; the desktop cleanup list removes it (it asks first,
since the checkout is locked).

Refusals found by the background job land in the receipt as `state:
"refused"` with `error` one of: `branch-exists` (never auto-suffixed),
`branch-namespace-blocked` (a branch named `phone` exists),
`worktree-path-exists`, `path-too-long` (over 260 characters),
`not-a-git-repo` (including bare), `unborn-head`, `submodules-unsupported`,
`git-filters-require-desktop`, `git-operation-in-progress`,
`git-operation-failed`, `worktree-path-unsafe`, `git-version-unsupported`,
`prep-failed` (below).

**New workspace preparation.** When the session's project declares one in
its `wmux.json` (`fanout.copy`, `fanout.setup`, approved on the desktop), the
new worktree is prepared before the receipt leaves `pending`: the selected
git-ignored config files are copied from the session's checkout, then the
setup command runs (up to 5 minutes, so `pending` can last that long). A
`created` receipt then carries `prep: {status, copied, missing, refused, present, reason?}`
(`refused`: selected files that are not a git-ignored plain file inside the
checkout, so they were not copied; `present`: files the worktree already had,
as when a recovered worktree is prepared again):
`status` is `ready`, or `skipped` with `reason` `untrusted`, `stale`,
`denied`, `malformed` or `needs-review` (approved before the desktop showed
its setup and copy settings, so they wait for one re-approval) when the
desktop has not approved them (nothing ran). Only counts cross to the phone, never a file name, its content or the
command's output. Every copied file stays git-ignored in the new worktree
(one that would not is removed again), and the desktop's pre-commit secret
check, which lives in the repository's shared hooks, covers the worktree once
the desktop has installed it for that repository. Without a declared preparation `prep` is absent. A failed
setup is not `created`: the receipt is `refused` with `prep-failed`, so no
client opens a pane in it; the worktree is kept on the desktop, whose cleanup
list shows it.

**Receipt store.** A new file, `phone-worktree-receipts.json`, `version: 1`,
mode 0600, written durably. Entries are keyed by a hash of (owner,
`requestId`), where the owner is `device:<id>` or `operator`, and expire 24 h
after creation; each owner holds at most 100, the oldest `created` or
`refused` ones going first (an `unknown` one is kept: its repeat still
recovers). The `pending` entry is on disk, with its execution record, before
`git worktree add` starts; a request still in its checks is kept in memory
only, a request refused before that point is recorded afterwards, and a
restart in between forgets it (nothing was written, so repeating it is
harmless). A
`pending` entry found after a daemon restart becomes `unknown` with `error:
"git-outcome-unknown"`, which the same POST recovers as above. If the file
cannot be read or validated at start, the daemon logs one warning, turns the
worktree routes off and omits `gitWorktrees` (fail closed); it never starts
with an empty store over an unreadable one.

**Opening a pane in it.** Pass the receipt's `cwd` verbatim to the existing
`POST /api/sessions {workspaceId, cwd}`; do not build or edit it. That route
checks only that the directory is usable (`cwd-not-found` otherwise), not
that it is this worktree, so sending anything else is your bug, not a
refusal. The new pane's `spawnCwd` is the worktree, so every Git route
addressed through it acts on the new branch.

**Desktop cleanup.** The desktop's worktree scan lists phone worktrees in a
category of their own, `phone-worktree`, instead of calling them orphans.
Every `phone-*` directory without a task stamp is listed, clean or not,
never hidden, with a **Remove** action: it refuses while a pane runs inside,
asks before discarding uncommitted changes, removing a locked worktree
(it is unlocked first) or deleting a directory git does not track, runs
`git worktree remove`, then offers to delete the
`phone/<slug>` branch as a separate confirmation. Worktree removal from the
phone is not in v1.

Not in v1: push, PR creation, worktree removal, switching an existing
checkout's branch, remote branches.

#### `GET /api/sessions/<id>/git/checks`

```jsonc
→ 200 {
  "state": "available",                 // available | no-pr | unsupported | unavailable
  "pr": { "number": 1658, "url": "https://github.com/o/r/pull/1658", "headOid": "<oid>", "headMatchesLocal": true },
  "overall": "failure",                 // success | failure | pending | none
  "counts": { "total": 8, "passed": 6, "failed": 1, "pending": 1, "skipped": 0 },
  "checks": [
    { "kind": "check-run", "name": "validate", "state": "success", "workflow": "CI",
      "url": "https://github.com/o/r/actions/runs/1/job/2", "startedAt": 1758712345000, "completedAt": 1758713291000 },
    { "kind": "status", "name": "CodeRabbit", "state": "failure" }
  ],
  "truncated": false
}
→ 404 {error:"session not found"}   409 {error:"not-a-git-repo"}   429 {error:"git-busy"}
```

The same pane rule as `/git/branches`: a pane outside any repository is 409
`not-a-git-repo`, never a `state`. A definite answer (`available`, `no-pr`,
`unsupported`) is reused for 20 s per pane; `unavailable` is never reused.

The PR is chosen with the same identity rules as `/git/pr`: a credential-free
github.com `origin`, the session's current branch, the head repository equal
to origin, and the head branch equal to the local branch. The open PR wins,
else the most recent. Then `gh pr view <number> --repo github.com/<owner/repo>
--json number,url,headRefOid,statusCheckRollup`. `headMatchesLocal` says
whether the PR head is the local `HEAD` (the checks may describe a commit you
have not pushed past, or one you do not have). `no-pr` is a definite "no
matching PR"; `unavailable` is a CLI, auth or network failure, never a claim
of no checks. `counts` and `overall` cover the whole rollup; only `checks` is
cut to 100 (`truncated: true`). Every state carries `overall`, `counts`,
`checks` and `truncated`; outside `available` they read `none`, zeros, `[]`
and `false`, and `pr` is absent. `unsupported` is a repository without an
`origin`, or one whose `origin` is not a credential-free github.com repository.

`state` per check: a CheckRun's `COMPLETED` conclusion maps to `success`,
`failure` (also `STARTUP_FAILURE`), `neutral`, `skipped`, `cancelled`,
`timed_out`, `action_required` or `stale`; a CheckRun that is not completed
is `queued` or `in_progress`, and an unrecognized in-flight status is
`pending`. A StatusContext's state maps to `success`, `failure`, `error` or
`pending` (`EXPECTED` too). A completed CheckRun without a recognized
conclusion, or a StatusContext with an unrecognized state, is `unknown`: a
result nobody could read, which counts as **failed**, so `overall` is never
`success` over it. `url` is present only when it parses as a URL whose origin
is exactly `https://github.com`, with no credentials, whitespace or control
characters; anything else is dropped.

### Coordination with open work

- #1658 (Claude AskUserQuestion form) edits `HookIngest.ts` and this document.
  Item 1 (served) wires into the same `StopFailure` emission path.
- #1657 (Codex notify attribution) is why a hand-typed Codex gets no typed
  failure in item 1.
- #1660 (`/app` desktop UI) edits `src/shared/types.ts` and this document;
  this section adds no fields there.
- #1653 (remote pane from the + menu) creates panes on a paired remote host
  through the Surface model, not `POST /api/sessions`; `accountId` does not
  apply to remote panes.

## Phone git write actions: push, PR create, merge

> **Status: served, off by default.** All three actions are served: the
> contract, gate, confirm tokens, receipts and identity (#1979;
> `src/shared/phoneGitWrite.ts`, `src/daemon/web/phoneGitWrite*.ts`),
> `pr.create` and `pr.merge` (#1985; `src/daemon/web/phoneGitPr.ts`) and
> `push` (#1986; `src/daemon/web/phoneGitPush.ts`).
>
> **They work only on a host started with `wmux web --allow-git-write`**,
> with a GitHub login for the writes (`--git-write-login <login>`, kept
> across re-runs once given). That flag is the only switch: no desktop
> setting turns it on, so on a host started without it (the default, and
> every phone pairing done from the desktop) the `gitPush`, `gitPrCreate` and
> `gitPrMerge` keys are absent and every route answers 403
> `git-write-disabled`. The app should then say that merging, pushing and
> opening a PR from the phone need the host started with that flag, not offer
> the buttons. A daemon older than an action answers its routes with
> `501 {error:"not-implemented"}` and omits its key.

This adds three actions: `push`, `pr.create` and `pr.merge`. The daemon
derives the repository, the refs and the remote from the session's trusted
`spawnCwd`; **the phone never sends a path, a ref or a refspec.**

### Gate and discovery

The `/api/config` keys are **omitted, not false**, when the caller cannot use
them:

| Key | Advertises |
|---|---|
| `gitPush` | push preview, execute, receipt |
| `gitPrCreate` | PR creation and its receipt |
| `gitPrMerge` | `{methods:["squash"]}`; merge preview, execute, receipt |

A key appears only when all of these hold: the host runs
`wmux web --allow-git-write` (off by default), the host has a GitHub login set
for writes (`--git-write-login`), the receipt store loaded, this caller holds
the input grant, the device's grant was **set explicitly**, and that action is
served. Devices paired before grants existed read as allowed for typing but
not here: the desktop has to set their grant first. There is no reason hint
when the keys are absent. Never probe with a write.

The operator token passes the grant check; it still needs the ceiling.

### Two-step flow (push and merge)

1. `POST …/preview` with body `{}` returns the facts plus a `confirmToken`
   and `expiresAt` (epoch ms, 90 s, single use).
2. Show the facts, then run Face ID / hold-to-confirm.
3. `POST` execute with `requestId` (a new UUID per user intent),
   `confirmToken` and the pinned values from the preview. It answers 202
   `{requestId, replayed:false, state:"pending"}`.
4. Poll `GET …/<requestId>` (1 s, backing off to 5 s) until `done`, `refused`
   or `uncertain`.

`pr.create` has no preview or token; send `requestId` directly.

The token is bound to the device, the session, the repository, the action,
the gh login and the pinned values (push: `head`, `ref`, `target.ref`,
`remoteTip`; merge: `number`, `headRefOid`). A restart voids every token. The
app's Face ID / hold happens on the phone and the server cannot verify it.

**Retry rules.**

- **Lost response:** resend the **same** body with the same `requestId`, even
  though the token is spent. You get the stored receipt with `replayed:true`;
  nothing runs twice.
- **428 `confirm-required` or a 409:** start a new preview with a new
  `requestId`, and ask for confirmation again. Never swap the token silently.
- **Never** reuse a `requestId` with a different body (409
  `request-id-reused`).

**Execute order.** (1) `requestId` lookup: an existing receipt with the same
body returns with `replayed:true`, whatever its state, even after its session
closed; a different body, another session, or a live session that now
resolves to another repository is 409 `request-id-reused`. (2) In one
synchronous step the receipt is written `pending` to disk and the token is
spent; if the write fails the token stays valid and the answer is 503
`git-receipts-unavailable` (or 429 `git-busy` when the device's receipts are
full). (3) Re-authorization with the same credential: the ceiling and the
explicit grant are read again. (4) The pinned facts and the identity are read
again. (5) The receipt goes `inFlight` on disk, then git or gh runs. The body
fingerprint excludes `confirmToken`, which is why a resend after the token was
spent still matches.

**Preview budget.** Each preview runs git and gh, so a device gets one preview
at a time and at most 12 a minute, and the daemon four at a time;
beyond that, 429 `git-busy`.

### Receipts

Receipts are keyed by device and `requestId`, persisted on disk with the
repository they were accepted for, and **kept for at least 72 hours**. Nothing
evicts a receipt inside that window: a device holding 200 live receipts (or a
daemon holding 4000) gets 429 `git-busy` for new requests until older ones
expire. A resend or a GET within the window returns the stored receipt, also
after the session closed; after it, a GET answers 404 `receipt-expired` and the
app re-checks the branch or PR instead. A daemon has one writer for the
receipt file; when it cannot hold it, every route answers 503
`git-receipts-unavailable`.

| State | Meaning |
|---|---|
| `pending` | accepted, not started |
| `inFlight` | running |
| `done` | finished |
| `refused` | not done; `error` holds the tag |
| `uncertain` | may or may not have happened; the daemon is checking. Do not retry. Re-read the receipt, or re-check the branch or PR. |

An uncertain action is **never re-run** automatically. A daemon restart turns
an `inFlight` receipt into `uncertain`, and a `pending` one (nothing was
started) into `refused` / `confirm-required`.

### Endpoints

| Action | Preview | Execute | Receipt |
|---|---|---|---|
| push | `POST /api/sessions/<id>/git/push/preview` | `POST …/git/push` | `GET …/git/push/<requestId>` |
| pr.create | — | `POST …/git/pr` | `GET …/git/pr/receipts/<requestId>` |
| pr.merge | `POST …/git/pr/<number>/merge/preview` | `POST …/git/pr/<number>/merge` | `GET …/git/pr/<number>/merge/<requestId>` |

`GET …/git/pr` (the PR list) is unchanged.

#### push

```json
preview 200 {
  "branch": "feat/x", "ref": "refs/heads/feat/x", "head": "<oid>",
  "target": {"remote": "origin", "ref": "refs/heads/feat/x", "create": false},
  "repo": "github.com/owner/repo",
  "ahead": 3, "behind": 0, "remoteTip": "<oid>|null", "remoteMoved": false, "fastForward": true,
  "commits": [{"oid": "<oid>", "subject": "…", "author": "…"}], "commitsTruncated": false,
  "identity": {"login": "octocat"},
  "confirmToken": "…", "expiresAt": 1760000090000
}
execute {"requestId": "<uuid>", "confirmToken": "…", "expectedHead": "<head>", "expectedRef": "<ref>"}
receipt {"requestId": "…", "state": "done", "pushed": "<oid>", "target": "refs/heads/feat/x"}
```

- **Where it pushes.** To the upstream branch, which may have a different
  name than the local branch; show `target.ref`. `create:true` means a new
  remote branch (the app shows its own copy on the same sheet).
- **A branch with no upstream.** The push goes to the same-named remote
  branch: `create:true` when the remote has none, a fast-forward
  (`create:false`) when the remote branch is already in the local branch's
  history, and `remote-branch-exists` otherwise. The daemon writes nothing
  into the pane's repository, so a branch the push created still has no
  upstream afterwards (the branch list shows no ahead/behind for it), and the
  pane's remote-tracking ref moves only when the pane fetches.
- **`fastForward:false`.** The push will fail with `non-fast-forward`.
  Disable the button.
- **Never force-pushes.** There is no override.
- **Default branch.** Pushing to the repository's default branch is refused
  (`protected-target`).
- **Which commit.** The daemon pushes exactly `expectedHead`, the commit the
  user saw.
- **Commits.** At most 20; show "and N more" from `ahead`.

#### pr.create

```json
execute {"requestId": "<uuid>", "title": "…", "body": "…", "base": "main", "draft": false}
receipt {"requestId": "…", "state": "done", "number": 1980, "url": "https://github.com/owner/repo/pull/1980"}
```

- `base` is optional; it defaults to the repository's default branch.
- `title` is 1–256 chars and `body` ≤ 64 KiB, no NUL.
- The branch must already be pushed (`not-pushed`).

#### pr.merge

```json
preview 200 {
  "number": 1980, "title": "…", "state": "OPEN", "isDraft": false,
  "headRefOid": "<oid>", "headRefName": "feat/x", "baseRefName": "main",
  "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN", "block": null,
  "squashAllowed": true,
  "checks": {"overall": "success", "counts": {}, "requiredFailing": [], "requiredPending": []},
  "methods": ["squash"], "subject": "Title (#1980)", "body": "",
  "identity": {"login": "octocat"}, "confirmToken": "…", "expiresAt": 1760000090000
}
execute {"requestId": "<uuid>", "confirmToken": "…", "expectHead": "<headRefOid>", "method": "squash", "subject": "…", "body": "…"}
receipt {"requestId": "…", "state": "done", "mergeCommitOid": "<oid>"}
```

- **`PrMergeFacts`.** The preview without `confirmToken` and `expiresAt` is
  the shared `PrMergeFacts` type. A Moa pr.merge decision carries the same
  object, so one sheet serves both; a head that moves after the decision was
  created reads `stale`.
- **Method.** Squash only.
- **`block` values.** Non-null means the merge will be refused. Values:
  `not-open`, `draft`, `conflicts`, `checks-failing`, `checks-pending`,
  `blocked` (required reviews, rulesets), `behind`, `unknown`.
- **Required checks.** `requiredFailing` and `requiredPending` are
  **omitted** when GitHub could not say which checks are required. Do not
  read their absence as "none required".
- **Checks not all read.** When some checks could not be read, `counts` is
  `{}` and `overall` is `failure` (a check that was read failed) or
  `pending`, never `success`; the required lists are omitted.
- **`squashAllowed:false`.** The repository forbids squash merges, so merging
  from the phone is impossible.

### Identity

Every push and merge goes out as the host's `gitWriteLogin`. Each git or gh
network call gets that login's stored token as `GH_TOKEN`, replacing any
token the daemon inherited, so switching the active gh account on the desktop
does not change who the phone writes as. Show `identity.login` on the confirm
sheet. No stored token for that login → 424 `gh-auth-missing`;
`identity-changed` means the token was removed between preview and execute.

### Errors (`{error, …}`)

| HTTP | `error` | Do |
|---|---|---|
| 400 | `invalid-git-request`, `merge-method-unsupported`, `invalid-pr-title`, `invalid-base` | fix the request |
| 401 | `authorization-expired` | re-authenticate |
| 403 | `git-write-disabled` | the host has the feature off |
| 403 | `read-only: …` | no input grant, or one that was never set explicitly |
| 404 | `session not found`, `pr-not-found` | refresh |
| 404 | `receipt-expired` | the receipt is older than 72 h (or never existed for this device); re-check the branch or PR |
| 409 | `stale` (+ `head` / `headRefOid`) | new preview |
| 409 | `non-fast-forward` (+ `remoteTip`, `behind`) | pull on the desktop |
| 409 | `blocked` (+ `reason`) | show the reason |
| 409 | `not-a-git-repo` | the session is not in a repository |
| 500 | `git-operation-failed` | git could not answer; retry later |
| 501 | `not-implemented` | this daemon does not serve the action yet (its key is absent) |
| 409 | `secrets-found` (+ the first finding: `secretPath`, `secretWhat` (`file` \| `value`), `secretKind`, `secretLine?`; and `secretCount`; never the value) | the commits carry a password or key; take it out on the desktop and push again |
| 500 | `secret-scan-failed` | the password and key check could not read the commits, so nothing was pushed; retry, or push from the desktop |
| 409 | `squash-disabled`, `protected-target`, `remote-branch-exists`, `remote-unsupported`, `not-pushed`, `pr-exists` (+ `number`), `no-commits-ahead`, `detached-head`, `git-operation-in-progress`, `merge-in-flight`, `identity-changed`, `request-id-reused` | show; usually re-preview |
| 424 | `gh-auth-missing`, `remote-forbidden` (+ `login`) | fix on the desktop |
| 428 | `confirm-required` | new preview |
| 429 | `git-busy` | retry later (preview budget, or receipts full) |
| 429 | `rate-limited` (+ `retryAt`, epoch ms) | wait until `retryAt` |
| 502 | `gh-unavailable`, `remote-unreachable` | retry later |
| 503 | `git-receipts-unavailable` | retry later |

Refusals inside a receipt use the same tags, plus `push-not-landed`.

### Moa mapping (one merge sheet)

| Phone merge | Moa decision |
|---|---|
| path `number` | `prNumber` |
| `expectHead` | `answer.expectHead` (same full-sha format) |
| execute | `answer.approve: true`; decline = don't execute |
| `stale` + `headRefOid` | `stale` |
| `blocked` + `reason` | `blocked-<reason>` |
| `rate-limited` + `retryAt` | same |
| receipt `state` | merge effect status (same five names) |
| `mergeCommitOid` | same |
| preview facts | `PrMergeFacts` |

### What this guards against

`--allow-git-write` and the two-step flow protect against mis-taps, replays,
stale screens and mistakes. They do not protect against a stolen, unlocked,
paired device: a device with the input grant can already type into a shell.
Revoking the device is the answer to theft. See `docs/SECURITY.md` §1.5.
