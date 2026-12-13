#!/usr/bin/env node
// wmux ↔ Claude Code hook bridge.
//
// Invoked by Claude Code when one of its hooks fires (PostToolUse, Stop,
// SubagentStop, SessionStart). This script:
//   1. Determines the hook name from process.argv[2].
//   2. Reads the Claude Code hook payload from stdin (JSON).
//   3. Builds the canonical AgentSignal envelope.
//   4. Sends the envelope to the first wmux endpoint that answers:
//        a. the DAEMON control pipe — `daemon.hooks.signal`, token from
//           ~/.wmux${suffix}/daemon-auth-token. The daemon is the always-on
//           process, so this is the one that still works with the GUI closed.
//        b. the MAIN pipe — `hooks.signal`, token from
//           ~/.wmux${suffix}-auth-token. The pre-M1 path; kept for an older
//           wmux, and forced by WMUX_HOOKS_TO_MAIN=1 (kill switch).
//   5. Logs the outcome (and which endpoint served it) to
//      ~/.wmux${suffix}/bridge.log.
//   6. Exits 0 (so a wmux problem never breaks Claude Code) — UNLESS invoked
//      with `--gate` and the endpoint answers with a `block`, in which case the
//      reason goes to stderr and the exit code is 2 (Claude Code's "do not let
//      this hook's action proceed" contract). Only the terminal orchestrator's
//      Stop hook is wired that way; every other invocation is byte-for-byte
//      what it always was. Likewise `--context` (the HQ brain's
//      UserPromptSubmit) prints the endpoint's `additionalContext`, if any, as
//      hook output — or, when the endpoint answers with a `block` (the brain's
//      own prompt arrived incomplete, #1787), writes the reason to stderr and
//      exits 2 so Claude Code discards the prompt instead of running it.
//
// THIS FILE IS SELF-CONTAINED. It runs from inside a Claude Code plugin
// where TypeScript transpilation is NOT available. Do not import anything
// from src/, integrations/shared/, or node_modules — only Node built-ins.
//
// Codex review 2026-05-22 P0 #2: bridges must be JS-only.
// Codex review 2026-05-22 P0 #4: token is read from disk, not env.

import { readFileSync, existsSync, mkdirSync, appendFileSync, statSync, openSync, readSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const HOOK_TIMEOUT_MS = 2000; // hard cap so we never slow Claude
// Stamped on every bridge.log line. Bump on behavior changes so a log tells you
// which bridge produced it — the installed copy is refreshed by byte-comparison
// (setupHooks.refreshHookBridge, run at boot), never by this number.
//   0.2.0 — daemon-first targeting (daemon.hooks.signal → hooks.signal).
//   0.3.0 — suffix-isolated lifecycle routing and bridge state.
//   0.5.0 — `--context` mode (HQ brain UserPromptSubmit additionalContext).
//   0.6.0 — `--context` mode honors a `block` (exit 2 discards the prompt).
//   0.7.0 — `Notification` (permission_prompt only) → agent.awaiting_input.
//   0.8.0 — `where` on hooks from outside a wmux pane (external sessions).
//   0.8.1 — WMUX_TMUX_TARGET: the tmux target a WSL hook looked up in Linux.
const BRIDGE_VERSION = '0.8.1';

// A2 (2026-05-29 user dogfood: 8 connect-errors during a brief main-process
// restart / handler-swap window): retry a TRANSIENT connect failure a few
// times WITHIN the HOOK_TIMEOUT_MS budget. A pipe that is ABSENT (ENOENT —
// wmux not running) is NOT retried, so plugin users without wmux open are
// never slowed; only a pipe that EXISTS but is momentarily contended is
// retried. The total stays under HOOK_TIMEOUT_MS so a hook never slows Claude
// beyond the existing cap. We retry ONLY connect-errors (never successfully
// sent) so a retry can't double-fire the signal.
const CONNECT_RETRY_BACKOFFS_MS = [100, 250];
const TRANSIENT_CONNECT_CODES = new Set([
  'EPERM', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EBUSY', 'EAGAIN',
]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Cap stdin at 1MB. PostToolUse payloads can balloon when a tool returns
// a big diff or file content; we have no business forwarding that
// over the RPC channel. Truncation note is logged so the user sees the
// elision in bridge.log. (codex review round 2, P2 #10.)
const MAX_STDIN_BYTES = 1 * 1024 * 1024;
// Stdin must reach EOF within this many ms of the read starting. Claude Code
// writes the payload and closes the pipe at once, but a stdin that is never
// closed held the hook open with no bound (a 25-minute Stop hook was observed
// in a fork). On the deadline the bytes read so far are parsed as if stdin had
// ended (none: an empty stdin) and `stdin-timeout` is logged.
const STDIN_TIMEOUT_MS = 3000;

// Source-side throttle for PostToolUse (agent.activity) signals. The server
// already keeps a per-pane leading-edge throttle at 3s (hooks.rpc.ts
// ACTIVITY_THROTTLE_MS) and nothing else PostToolUse feeds needs per-call
// delivery (the latency meter is statistical; hook authority has a 30-minute
// TTL). Every suppressed call would otherwise still cost a fresh pipe
// connection — with N sessions × M parallel subagents all firing PostToolUse
// per tool call, that connection storm is what exhausts the main pipe's
// pending-accept instances and its per-second admission cap. Throttling at
// the source pins pipe traffic to ~1 activity RPC per pane per window no
// matter how many agents run. Slightly below the server's 3s window so the
// calls that DO go through still land inside the server's leading edge.
const ACTIVITY_STAMP_THROTTLE_MS = 2500;

// ----- Hook name → AgentSignal kind ---------------------------------------

const HOOK_TO_KIND = {
  PreToolUse: 'agent.awaiting_input',
  PostToolUse: 'agent.activity',
  Stop: 'agent.stop',
  SubagentStop: 'agent.subagent_stop',
  SessionStart: 'agent.session_start',
  // The session closed. Ends an external session's row where no pid can be
  // checked; sent to the daemon only (main has no use for it).
  SessionEnd: 'agent.session_end',
  // Turn START. Registered by hooks.json (plugin path), `wmux setup-hooks`
  // (plugin-less path) and the deck brain's generated profile alike, so an
  // ordinary pane goes 'running' the moment a prompt is submitted instead of
  // after the byte-rate heuristic has seen enough output.
  UserPromptSubmit: 'agent.user_prompt_submit',
  // Turn END on an API error. Claude Code fires this INSTEAD of Stop when the
  // turn dies that way, so without it a hook-governed pane keeps the amber dot
  // its UserPromptSubmit lit until the agent process exits.
  StopFailure: 'agent.stop_failure',
  // Turn END by an interrupt (Esc, Ctrl+C, a client's stop, a denied
  // permission, a rewind), Claude Code 2.1.335+. Claude fires no Stop then.
  // Sent as an interrupted Stop (`wmux_turn_reason: 'aborted'`, see main()),
  // the same shape the claude-mod replays: it settles the pane with no "work
  // finished" alarm. The payload's `source` (user / session / system) says
  // who stopped the turn.
  Interrupt: 'agent.stop',
  // Claude Code's own permission dialog ("Do you want to proceed?"). Fires once
  // per dialog, measured on 2.1.281 at +54 ms after the prompt row is drawn —
  // so the pane reads "needs you" even when the screen detector misses the
  // row. Exit 0 with empty stdout is "no decision": the dialog stays up and the
  // human answers it. Nothing on this path may ever write stdout.
  // The daemon holds it as TENTATIVE: Claude fires it for dialogs nobody ever
  // sees too (decided by another hook, auto-denied, answered at once).
  PermissionRequest: 'agent.awaiting_input',
  // Claude Code's notification. Only `notification_type: 'permission_prompt'`
  // is forwarded (main() drops every other type): a permission prompt that has
  // waited, unanswered, for about six seconds. That is the daemon's firm "needs
  // you" for a permission dialog. Registered at matcher `permission_prompt`, so
  // no other type spawns this bridge in the first place.
  Notification: 'agent.awaiting_input',
};

// Determine the signal kind for a PostToolUse hook. AskUserQuestion completing
// means the user answered it right here on this machine, so it is promoted to
// agent.input_answered — the daemon expires the approval record that a remote
// device is still showing as pending (#770). Every other tool stays a plain
// activity stamp.
//
// Only the tool name is consulted. PostToolUse fires exclusively AFTER a tool
// completes, so reaching this function at all already means "it finished";
// there is no second payload field to confirm that. (An earlier revision also
// required `payload.fired`, which Claude Code's PostToolUse payload does not
// carry — the promotion could never fire and #770 stayed broken.) Callers only
// invoke this for hookName === 'PostToolUse', so a PreToolUse AskUserQuestion
// can never reach it and be mistaken for an answer.
// #1111: the envelope-less `legacy` grandfather these hook RPCs used to ride
// closes in the first release on or after 2026-09-30. `hooks.signal` on the
// MAIN pipe is `wmux.internal`, so no declaration can ever grant it; the
// enforcer instead recognises this exact clientName and allows that ONE method
// (src/main/mcp/hookBridge.ts). Keep it in lockstep with
// WMUX_HOOK_BRIDGE_CLIENT_NAME in src/shared/rpc.ts. Harmless on the daemon
// control pipe, which has no enforcer and ignores the extra envelope field.
const WMUX_CLIENT_NAME = 'wmux-hook-bridge';

function getPostToolUseKind(payload) {
  if (payload && payload.tool_name === 'AskUserQuestion') {
    return 'agent.input_answered';
  }
  return 'agent.activity';
}

// ----- Path helpers (Node built-ins only) ---------------------------------

// Instance suffix ('' in production, '-dev' under a dev build). PTY spawn
// propagation preserves WMUX_DATA_SUFFIX from the owning wmux process so every
// hook resolves back to that same instance. With no suffix, every path remains
// byte-identical to the production paths used before instance isolation.
function instanceSuffix() {
  return process.env.WMUX_DATA_SUFFIX || '';
}

function getHomeDir() {
  return process.env.USERPROFILE || process.env.HOME || homedir();
}

function getWmuxHomeDir() {
  return join(getHomeDir(), `.wmux${instanceSuffix()}`);
}

function getAuthTokenPath() {
  return join(getHomeDir(), `.wmux${instanceSuffix()}-auth-token`);
}

function getPipeName() {
  if (process.platform === 'win32') {
    const username = userInfo().username || 'default';
    return `\\\\.\\pipe\\wmux${instanceSuffix()}-${username}`;
  }
  return join(homedir() || '/tmp', `.wmux${instanceSuffix()}.sock`);
}

// ----- Daemon endpoint (M1: hook ingest lives in the daemon) ---------------
//
// The daemon is the always-on process — it runs the detector, owns the dedup
// ledger, and stays up with the GUI closed, which is precisely when the MAIN
// pipe is absent and a hook signal used to be dropped on the floor. So we aim
// at the daemon first and keep the main pipe as the fallback for an older wmux
// (whose daemon has no `daemon.hooks.signal`) or a daemon that is down.
//
// Daemon credentials, hints, and fallback endpoints belong to the same
// suffix-aware wmux home as the hook. A suffixed event deliberately never
// probes the unsuffixed production daemon token or hint as a migration fallback.
function getDaemonAuthTokenPath() {
  return join(getWmuxHomeDir(), 'daemon-auth-token');
}

// Prefer the `daemon-pipe` hint file the daemon writes at boot — it carries the
// name the daemon ACTUALLY bound, which differs from the convention whenever a
// zombie pipe forced a `-N` fallback rename. Mirrors src/cli/client.ts
// `resolveDaemonPipeName` + src/shared/constants.ts `getDaemonSocketPath`.
function getDaemonPipeName() {
  try {
    const fromFile = readFileSync(join(getWmuxHomeDir(), 'daemon-pipe'), 'utf8').trim();
    if (fromFile) return fromFile;
  } catch {
    // Hint file absent/unreadable — fall through to the derived name.
  }
  if (process.platform === 'win32') {
    const username = userInfo().username || 'default';
    return `\\\\.\\pipe\\wmux-daemon${instanceSuffix()}-${username}`;
  }
  return join(getWmuxHomeDir(), 'daemon.sock');
}

function readTokenFile(tokenPath) {
  try {
    const token = readFileSync(tokenPath, 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

// Ordered endpoints for this hook. A target whose token file is missing is
// skipped — an absent token means that endpoint has never run, so connecting
// could only produce an `unauthorized` round-trip. WMUX_HOOKS_TO_MAIN=1 drops
// the daemon target entirely (kill switch: byte-for-byte the pre-M1 routing).
// `gateMode` narrows the walk to MAIN. The gate verdict is produced by the
// brain-pty lane inside main's `hooks.signal`; the daemon does not serve it, so
// a fallback to the daemon would answer `{ok:true}` with no block and silently
// turn every refusal into an allowed Stop. The brain already forces
// WMUX_HOOKS_TO_MAIN=1, so this is a no-op in practice — it is here so the
// no-fallback rule holds even if that env is ever lost.
function resolveTargets(gateMode = false) {
  // WMUX_PIPE_NAME collapses the walk to ONE explicit pipe, matching the codex
  // and opencode bridges (which have had it all along — this one did not, which
  // meant no harness could exercise this bridge without aiming it at the real
  // daemon. A dogfood run bound the production pipe because of exactly that:
  // a temp HOME isolates the data directory but the pipe name is derived from
  // the USERNAME, so it is global per user and a temp HOME does nothing).
  //
  // The point is that it must NOT leak onto the real daemon, so this returns a
  // single target rather than prepending one.
  //
  // Not a security widening: a same-user process can already read the auth
  // token off disk, so redirecting the pipe grants nothing it did not have.
  const pipeOverride = process.env.WMUX_PIPE_NAME;
  if (typeof pipeOverride === 'string' && pipeOverride.length > 0) {
    // Token order follows who the request is ADDRESSED to, not who owns the
    // pipe: a gate request is a `hooks.signal` for MAIN, so main's token has to
    // win. Preferring the daemon's here made a host with both tokens on disk
    // authenticate the gate with the wrong credential — `unauthorized`, no
    // verdict, and every refusal silently downgraded to an allowed Stop.
    const token = gateMode
      ? readTokenFile(getAuthTokenPath()) || readTokenFile(getDaemonAuthTokenPath())
      : readTokenFile(getDaemonAuthTokenPath()) || readTokenFile(getAuthTokenPath());
    if (!token) return [];
    // Addressed as the daemon, because that is what M1 made the bridge talk to
    // and what a probe needs to observe. In gate mode the override still aims
    // the socket wherever the harness points it, but the request is addressed
    // to MAIN — the daemon has no gate to consult.
    return gateMode
      ? [{ name: 'main', pipe: pipeOverride, token, method: 'hooks.signal' }]
      : [{ name: 'daemon', pipe: pipeOverride, token, method: 'daemon.hooks.signal' }];
  }
  const targets = [];
  if (!gateMode && process.env.WMUX_HOOKS_TO_MAIN !== '1') {
    const token = readTokenFile(getDaemonAuthTokenPath());
    if (token) {
      targets.push({ name: 'daemon', pipe: getDaemonPipeName(), token, method: 'daemon.hooks.signal' });
    }
  }
  const mainToken = readTokenFile(getAuthTokenPath());
  if (mainToken) {
    targets.push({ name: 'main', pipe: getPipeName(), token: mainToken, method: 'hooks.signal' });
  }
  return targets;
}

function getBridgeLogPath() {
  const dir = getWmuxHomeDir();
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // mkdir failures fall through; appendFileSync below will also fail
    // and the catch in logEvent will silently drop. We never throw
    // upward from this script.
  }
  return join(dir, 'bridge.log');
}

// X6 ③ — durable resume-binding spool dir. When the hooks.signal RPC fails
// (main pipe ENOENT because wmux is mid-boot / restarting, no-workspace-match,
// timeout, …), the binding is otherwise lost forever. We instead drop a
// self-describing capture record here; the DAEMON drains it on its next boot
// (recovery) and reconnect, attributing each record to the EXACT pane by its
// WMUX_PTY_ID. Pipe-free local file write, so it never depends on wmux being up.
//
// The spool lives under the suffix-aware wmux home so the bridge and daemon
// always resolve the same instance directory and concurrent instances cannot
// consume or overwrite one another's recovery records.
function getResumeSpoolDir() {
  const dir = join(getWmuxHomeDir(), 'resume-spool');
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Fall through; the writeFileSync below will throw and be swallowed.
  }
  return dir;
}

// Persist one capture record, keyed by ptyId (last-write-wins per pane — a
// later Stop, whose agentSessionId is the #12235-safe transcript basename,
// overwrites an earlier SessionStart whose id was the payload.session_id
// fallback). Atomic via temp-then-rename. Never throws.
function spoolResumeBinding(record) {
  try {
    if (!record || !record.ptyId || !record.sessionId) return;
    const safe = String(record.ptyId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    if (!safe) return;
    const dir = getResumeSpoolDir();
    const file = join(dir, `${safe}.json`);
    // UNIQUE temp per write (pid + uuid): two concurrent same-pane hook exits must
    // not overwrite each other's in-flight temp and publish a stale payload — with
    // a shared temp, a newer Stop's rename could end up publishing an older
    // SessionStart's bytes (codex + CodeRabbit). The daemon prunes abandoned
    // `*.json.tmp` on ingest so a crashed write can't accumulate.
    const tmp = join(dir, `${safe}.${process.pid}.${randomUUID()}.json.tmp`);
    writeFileSync(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    // Don't replace a spool file that already holds a NEWER capture — last-write
    // by ts, not by rename order. (The daemon ingest re-applies the same ordering
    // as a backstop; this just avoids publishing a known-stale record.) A corrupt
    // existing file falls through and is replaced.
    try {
      if (existsSync(file)) {
        const existing = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof existing?.ts === 'number' && existing.ts > record.ts) {
          try { unlinkSync(tmp); } catch { /* ignore */ }
          return;
        }
      }
    } catch { /* replace a corrupt/unreadable existing spool */ }
    renameSync(tmp, file);
    logEvent('resume-spooled', { ptyId: record.ptyId, sessionId: record.sessionId });
  } catch (err) {
    logEvent('resume-spool-error', { error: String(err) });
  }
}

// ----- PostToolUse activity stamp (source-side throttle) ------------------

// Stamp files live next to bridge.log in the suffix-aware wmux home.
// One zero-byte file per throttle key; mtime is the last-send timestamp.
function getActivityStampPath(key) {
  const dir = join(getWmuxHomeDir(), 'activity-stamps');
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Fall through; stat/write below will throw and the caller fails open.
  }
  const safe = String(key).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return join(dir, safe || 'default');
}

// Leading-edge: returns true (skip the RPC) when a send for this key happened
// within ACTIVITY_STAMP_THROTTLE_MS; otherwise stamps NOW and returns false.
// The stamp is written BEFORE the send on purpose — a failed RPC must not
// open the gate for a burst of retrying siblings (the server drops extras
// anyway). Concurrent same-key hooks can race past a stale stamp; that only
// costs one extra RPC, never correctness. Any fs error → fail open (send).
function shouldThrottleActivity(key) {
  try {
    const file = getActivityStampPath(key);
    try {
      if (Date.now() - statSync(file).mtimeMs < ACTIVITY_STAMP_THROTTLE_MS) return true;
    } catch {
      // No stamp yet — first send for this key.
    }
    writeFileSync(file, '', { mode: 0o600 });
    return false;
  } catch {
    return false;
  }
}

// ----- Logging (best-effort, never throws) --------------------------------

// Rotate bridge.log once it exceeds the cap: rename to bridge.log.1
// (replacing the previous generation). Checked at most once per bridge
// process — one extra stat per hook spawn, nothing on the append path.
// Concurrent bridges racing the rename: one wins, the rest ENOENT and
// carry on appending to the fresh file. Best-effort, never throws.
const BRIDGE_LOG_MAX_BYTES = 5 * 1024 * 1024;
let logRotationChecked = false;
function rotateBridgeLogIfNeeded(logPath) {
  if (logRotationChecked) return;
  logRotationChecked = true;
  try {
    if (statSync(logPath).size > BRIDGE_LOG_MAX_BYTES) {
      renameSync(logPath, `${logPath}.1`);
    }
  } catch {
    // Missing file / lost rename race / locked .1 — all fine.
  }
}

function logEvent(outcome, extra) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    bridge: BRIDGE_VERSION,
    pid: process.pid,
    hook: process.argv[2] ?? '?',
    outcome,
    ...(extra ?? {}),
  });
  try {
    const logPath = getBridgeLogPath();
    rotateBridgeLogIfNeeded(logPath);
    appendFileSync(logPath, line + '\n', { encoding: 'utf8' });
  } catch {
    // No writable home → swallow. Nothing more we can do.
  }
}

// ----- Transcript usage extraction ----------------------------------------

// Tail-read the last 64KB of a JSONL transcript and pull `usage` from
// the most recent assistant message. The tail approach keeps memory
// bounded even when transcripts grow into the tens of MB after a long
// session. Returns null on any failure — usage is best-effort, never
// blocks signal emission.
//
// Shape we look for (Claude Code transcript spec):
//   { "type": "assistant", "message": { "usage": {
//       "input_tokens": N, "output_tokens": M,
//       "cache_creation_input_tokens": X, "cache_read_input_tokens": Y
//   } } }
function extractUsageFromTranscript(transcriptPath) {
  try {
    if (!existsSync(transcriptPath)) return null;
    const stat = statSync(transcriptPath);
    const TAIL_BYTES = 64 * 1024;
    const readBytes = Math.min(TAIL_BYTES, stat.size);
    const offset = stat.size - readBytes;
    const buf = Buffer.alloc(readBytes);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, readBytes, offset);
    } finally {
      closeSync(fd);
    }
    const tail = buf.toString('utf8');
    // Trim leading partial line if we landed mid-line (offset > 0).
    const start = offset > 0 ? tail.indexOf('\n') + 1 : 0;
    const lines = tail.slice(start).split('\n').filter((l) => l.trim().length > 0);

    // Walk lines from the END backward — the last assistant message
    // carries the freshest cumulative usage.
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (entry && entry.type === 'assistant' && entry.message && entry.message.usage) {
        const u = entry.message.usage;
        const inputTokens = (typeof u.input_tokens === 'number' ? u.input_tokens : 0)
          + (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0)
          + (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0);
        const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
        return {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      }
    }
    return null;
  } catch (err) {
    logEvent('transcript-read-error', { error: String(err) });
    return null;
  }
}

// X6 ③: the permission mode the session is CURRENTLY in, read from the
// transcript. Two record shapes carry it (walk lines from the END; the most
// recent of either wins — that's the live mode):
//  - `{"type":"permission-mode","permissionMode":"..."}` — dedicated record,
//    written near the transcript tail with each prompt's metadata block
//    (observed live 2026-07-02; format the current Claude Code emits).
//  - `{"type":"user",...,"permissionMode":"..."}` — inline stamp on user turns
//    (F5, verified live 2026-06-14; older format, kept for back-compat).
// Recognizing the dedicated record matters: user-turn stamps are sparse, and a
// single large attachment/tool record can push the last stamped user turn out
// of the 64KB tail window — the exact miss that left a bypassPermissions
// session's binding without a mode in the 2026-07-02 incident (U-PERM dogfood:
// resume pill could not re-offer bypass). The dedicated record sits within a
// few KB of the tail, so it survives the bounded read.
// Mirrors extractUsageFromTranscript's parse-tolerant tail read (last 64KB).
// Returns one of the four known modes, or null (file absent, no record yet, or
// an unrecognized value).
const VALID_PERMISSION_MODES = new Set(['bypassPermissions', 'acceptEdits', 'plan', 'auto', 'default']);
function extractPermissionModeFromTranscript(transcriptPath) {
  try {
    if (!existsSync(transcriptPath)) return null;
    const stat = statSync(transcriptPath);
    const TAIL_BYTES = 64 * 1024;
    const readBytes = Math.min(TAIL_BYTES, stat.size);
    const offset = stat.size - readBytes;
    const buf = Buffer.alloc(readBytes);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, readBytes, offset);
    } finally {
      closeSync(fd);
    }
    const tail = buf.toString('utf8');
    // Trim leading partial line if we landed mid-line (offset > 0).
    const start = offset > 0 ? tail.indexOf('\n') + 1 : 0;
    const lines = tail.slice(start).split('\n').filter((l) => l.trim().length > 0);

    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (entry && (entry.type === 'user' || entry.type === 'permission-mode')
          && typeof entry.permissionMode === 'string'
          && VALID_PERMISSION_MODES.has(entry.permissionMode)) {
        return entry.permissionMode;
      }
    }
    return null;
  } catch (err) {
    logEvent('transcript-permission-read-error', { error: String(err) });
    return null;
  }
}

// The permission mode a hook captures for the resume binding. On SessionStart,
// Stop and SubagentStop: the transcript tail first (above), then the
// `permission_mode` Claude Code puts on the payload itself. The fallback matters
// when the transcript cannot be opened from here: a WSL agent's hook runs this
// bridge in the Windows runtime (hook.sh), where the Linux `transcript_path`
// does not exist, so the tail read always missed and a resumed WSL worker lost
// its mode (#2270). Measured: Stop carries the field; SessionStart has not, so
// it is taken there only when present. On UserPromptSubmit: the payload alone,
// the mode of the turn starting now (the transcript tail is the last turn's).
// That turn start is what records the mode of a worker whose task ends before
// its first Stop. Never from a SubagentStop payload: its mode can be the
// subagent's own (an agent definition may set one), and the binding's sticky
// merge would carry it onto the lead's resume.
function permissionModeForHook(hookName, transcriptPath, payload) {
  const reported = hookName === 'SessionStart' || hookName === 'Stop' || hookName === 'UserPromptSubmit'
    ? payload?.permission_mode
    : undefined;
  const fromPayload = typeof reported === 'string' && VALID_PERMISSION_MODES.has(reported) ? reported : undefined;
  if (hookName === 'UserPromptSubmit') return fromPayload;
  if (hookName !== 'SessionStart' && hookName !== 'Stop' && hookName !== 'SubagentStop') return undefined;
  const fromTranscript = transcriptPath ? extractPermissionModeFromTranscript(transcriptPath) : null;
  return fromTranscript ?? fromPayload;
}

// Leftover background-work mining for Stop-class envelopes.
//
// A Stop hook fires when the lead turn ends EVEN IF background tasks the
// agent started (shells, monitors, async subagents) are still running — and while they
// run, no further hook events arrive to rebut a premature "finished"
// alarm. The count below lets the daemon's verdict gate treat such a Stop
// as "still working" instead of "done".
//
// Verified transcript shapes (live spike, 2026-08-15):
//  - START: an assistant record whose message.content[] has a tool_use block
//    whose immediate tool_result names a task left running (see
//    BACKGROUND_TASK_ID_RE; first seen as a run_in_background Bash). NOTE: that
//    tool_result ("Command running in background with ID: …") is written
//    IMMEDIATELY at dispatch — it is NOT a completion signal, so plain
//    tool_use↔tool_result pairing always balances to zero.
//  - COMPLETION: a task-notification record, durable in the transcript even
//    after the queue drains it. Two observed shapes carrying the same
//    XML-tagged body (matched by <tool-use-id>, settled by
//    <status>completed|failed</status>):
//      {"type":"queue-operation","operation":"enqueue","content":"<task-notification>…"}
//      {"type":"attachment","attachment":{"type":"queued_command",
//       "commandMode":"task-notification","prompt":"<task-notification>…"}}
//  - STOPPED: a task the agent stops itself (the TaskStop tool, formerly
//    KillShell / KillBash) gets NO task-notification (live transcript,
//    2026-10-11: six TaskStop'd `npx electron .` shells, none ever notified).
//    The stop's tool_use names the TASK id (input.task_id; shell_id / bash_id
//    on the older names), which maps back to its dispatch through the start's
//    "running in background with ID: <task id>" result. Missing this counted
//    every stopped shell as running for the rest of the session: every later
//    Stop reported leftover work, HookIngest projected it as `running`, and
//    the pane's turn latch stayed open with the agent idle at its prompt.
//  - TURN SCOPE: only shells dispatched in the turn that just ended count. A
//    turn starts at a non-meta user record that carries no tool_result (a
//    typed prompt or an interrupt marker). A task-notification turn and a
//    compact summary do not start one: the shells of the turn they continue
//    are still that turn's work, and a sibling still running after another
//    one's notification must keep the pane running (#1096). A shell from an
//    earlier turn that is still alive is a server
//    the agent left up on purpose (`npm run dev`, live transcript
//    2026-10-11): it never ends, so counting it kept every later Stop
//    `running` and the pane showed a live dot with the agent idle.
//
// Returns 0 on any failure (fail-open: the alarm then relies on the
// provisional window alone). A 1MB tail — much wider than the usage/mode
// readers, because the start record can sit behind an entire turn's tool
// output (measured: a real session's early starts were already 1.4MB deep).
// A substring pre-filter keeps the parse cost near zero for the common
// line. The residual miss case (a start pushed out of the window by a very
// verbose turn) reads as no leftover — the fail-open direction.
const TASK_STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);
const TASK_STOP_LINE_RE = /"name"\s*:\s*"(?:TaskStop|KillShell|KillBash)"/;
// The immediate tool_result of every dispatch that leaves a task running past
// its own call, each settled by a task-notification naming the tool_use id:
// a background shell (Bash or PowerShell), a foreground shell that outran its
// timeout and was moved to the background, a Monitor watch, and an async
// subagent. A named teammate agent ("Spawned successfully") gets no
// task-notification, so it is not counted — it would never settle.
// Every shape is anchored at the start of the result: a foreground result
// that merely quotes one (a Read of a log, a `cat` of a transcript) started
// nothing, and counting it would keep the pane running for the whole turn.
const BACKGROUND_TASK_ID_RE = new RegExp([
  /^\s*Command running in background with ID:\s*([\w-]+)/.source,
  /^\s*Command\b[^\n]*?moved to the background \(ID:\s*([\w-]+)\)/.source,
  /^\s*Monitor started \(task\s+([\w-]+)/.source,
  /^\s*Async agent launched successfully[\s\S]*?agentId:\s*([\w-]+)/.source,
].join('|'), 'i');
const backgroundTaskId = (text) => {
  const m = text.match(BACKGROUND_TASK_ID_RE);
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4]) : null;
};
function countLeftoverBackgroundTasks(transcriptPath) {
  try {
    if (!existsSync(transcriptPath)) return 0;
    const stat = statSync(transcriptPath);
    const TAIL_BYTES = 1024 * 1024;
    const readBytes = Math.min(TAIL_BYTES, stat.size);
    const offset = stat.size - readBytes;
    const buf = Buffer.alloc(readBytes);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, readBytes, offset);
    } finally {
      closeSync(fd);
    }
    const tail = buf.toString('utf8');
    // Trim leading partial line if we landed mid-line (offset > 0).
    const start = offset > 0 ? tail.indexOf('\n') + 1 : 0;
    const lines = tail.slice(start).split('\n').filter((l) => l.trim().length > 0);

    const startedIds = new Set();
    const resultTexts = new Map(); // tool_use id → immediate tool_result text
    const settledIds = new Set();
    const stoppedTaskIds = new Set(); // TASK ids (not tool_use ids) the agent stopped
    for (const line of lines) {
      // Cheap pre-filter: only these marker substrings can contribute.
      if (!line.includes('"tool_use"') && !line.includes('<task-notification>')
          && !line.includes('"tool_result"') && !line.includes('"type":"user"')
          && !TASK_STOP_LINE_RE.test(line)) {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const content = entry.message && Array.isArray(entry.message.content)
        ? entry.message.content
        : null;
      // TURN SCOPE — a new turn drops the dispatches of the turns before it.
      if (entry.type === 'user' && entry.isMeta !== true && entry.message
        && entry.isCompactSummary !== true
        && !(entry.origin && entry.origin.kind === 'task-notification')
        && (typeof entry.message.content === 'string'
          || (content && !content.some((b) => b && b.type === 'tool_result')))
      ) {
        startedIds.clear();
      }
      if (content) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          // START candidate — any dispatch; its immediate result decides
          // below whether it left a background task running.
          if (block.type === 'tool_use' && typeof block.id === 'string') {
            startedIds.add(block.id);
          }
          // STOPPED shape — the agent stopped a background task itself. The
          // dispatch settles it: a stop that fails because the task had
          // already ended is settled by that task's own notification anyway,
          // and a spurious settle at worst fires one window-gated alarm.
          if (block.type === 'tool_use' && TASK_STOP_TOOLS.has(block.name) && block.input) {
            const taskId = block.input.task_id ?? block.input.shell_id ?? block.input.bash_id;
            if (typeof taskId === 'string' && taskId.length > 0) stoppedTaskIds.add(taskId);
          }
          // The IMMEDIATE tool_result of a background dispatch. Its text
          // separates a real start ("Command running in background with
          // ID: …") from a synchronously REJECTED attempt (hook error,
          // sandbox refusal): the latter never spawns a task and never
          // receives a task-notification, so counting it would suppress
          // every later Stop's alarm for the rest of the session.
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const text = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => (c && typeof c.text === 'string') ? c.text : '').join('')
                : '';
            if (!resultTexts.has(block.tool_use_id)) resultTexts.set(block.tool_use_id, text);
          }
        }
      }
      // COMPLETION shapes: both carry the XML-tagged notification body, in
      // `content` (queue-operation) or `attachment.prompt` (queued_command).
      const body = typeof entry.content === 'string'
        ? entry.content
        : entry.attachment && typeof entry.attachment.prompt === 'string'
          ? entry.attachment.prompt
          : null;
      // `includes` over `startsWith`: the body can carry leading whitespace
      // before the opening tag. The ARRIVAL of a task-notification for an id
      // settles it — neither the `<status>` value nor the tag's presence is
      // required. Both directions of that check have the same failure mode:
      // a value whitelist (completed|failed) that misses a future terminal
      // status, or a renamed/absent tag, leaves the task counted as running
      // FOREVER and permanently suppresses the completion alarm for the rest
      // of the session. A spuriously-settled task at worst fires one
      // window-gated alarm. Fail-open, same posture as the read errors above.
      if (body && body.includes('<task-notification>')) {
        const idMatch = body.match(/<tool-use-id>([^<]+)<\/tool-use-id>/);
        if (idMatch) settledIds.add(idMatch[1]);
      }
    }
    let leftover = 0;
    for (const id of startedIds) {
      if (settledIds.has(id)) continue;
      // Only a dispatch that actually spawned a background task counts.
      // A rejected attempt (error tool_result) or a missing result never
      // settles — treating either as leftover would permanently suppress
      // the completion alarm.
      const taskId = backgroundTaskId(resultTexts.get(id) ?? '');
      if (!taskId) continue;
      if (stoppedTaskIds.has(taskId)) continue;
      leftover++;
    }
    return leftover;
  } catch (err) {
    logEvent('transcript-leftover-read-error', { error: String(err) });
    return 0;
  }
}

// X6 ③ (#12235-safe): the origin session id is the transcript FILENAME without
// its .jsonl extension. `claude --resume <id>` mints a NEW session_id on the
// hook payload but APPENDS to the SAME transcript file (F3), so the filename is
// the only stable handle on the origin conversation. Falls back to the passed
// session_id when no transcript path is available.
// CLAUDE_CODE_ENTRYPOINT → 'interactive' (a person's session: the CLI TUI or an
// IDE extension), 'headless' (the SDK surfaces — `claude -p` is `sdk-cli` — and
// `mcp`, i.e. `claude mcp serve`), 'unknown' (any other value), or 'absent'.
// Kept equal to the classifier in src/daemon/hooks/HookIngest.ts.
function classifyEntrypoint(entrypoint) {
  if (!entrypoint) return 'absent';
  if (entrypoint === 'cli' || entrypoint === 'vscode' || entrypoint === 'jetbrains') return 'interactive';
  if (entrypoint.startsWith('sdk-') || entrypoint === 'mcp') return 'headless';
  return 'unknown';
}

// ----- External sessions: where a hook outside a wmux pane runs ----------

// Each field is a hint for a status row, capped like EXTERNAL_SESSION_LIMITS
// .whereField (src/shared/externalSessions.ts): the daemon refuses an envelope
// whose `where` breaks the cap, so the cut happens here.
const WHERE_FIELD_MAX = 64;
const TMUX_QUERY_TIMEOUT_MS = 150;

function whereText(value) {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex -- env text is untrusted
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, WHERE_FIELD_MAX).trim();
  return text.length > 0 ? text : undefined;
}

// The tmux session name and window index of the hook's own pane, or null. One
// spawn, bounded; tmux missing, a gone server or a slow answer is no answer.
function queryTmuxTarget(env) {
  const args = ['display-message', '-p'];
  if (typeof env.TMUX_PANE === 'string' && env.TMUX_PANE.length > 0) args.push('-t', env.TMUX_PANE);
  args.push('#S:#I');
  try {
    const out = spawnSync('tmux', args, {
      encoding: 'utf8',
      timeout: TMUX_QUERY_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    if (out.status !== 0 || typeof out.stdout !== 'string') return null;
    return parseTmuxTarget(out.stdout);
  } catch {
    return null;
  }
}

// `tmux display-message -p '#S:#I'` output → { session, window }, or null.
function parseTmuxTarget(text) {
  const line = String(text).trim();
  const cut = line.lastIndexOf(':');
  return cut > 0 ? { session: line.slice(0, cut), window: line.slice(cut + 1) } : null;
}

// Where a hook outside a wmux pane runs, from env this process already has. A
// multiplexer wins over the connection it runs in (tmux inside ssh is 'tmux');
// a WSL distro rides along with any kind. `queryTmux` is asked only for a tmux
// hook and may be null (no spawn). Undefined when nothing says where.
//
// A hook from WSL outside wmux (the global WSL hook script, shared/
// wslGlobalHook.ts) runs this bridge on Windows, where tmux does not exist: the
// script asks tmux on the Linux side and hands the answer over as
// WMUX_TMUX_TARGET, which wins over the lookup. With no answer from there a
// bridge on Windows asks nothing: a tmux on that side (MSYS2, Cygwin) is
// another server, and its answer would name the wrong session. A bridge run
// inside WSL itself asks its own tmux as on any Linux.
function whereFromEnv(env, queryTmux, platform = process.platform) {
  const wslDistro = whereText(env.WSL_DISTRO_NAME);
  let where = null;
  if (env.TMUX || env.TMUX_PANE) {
    const fromWslOnWindows = Boolean(wslDistro) && platform === 'win32';
    const target = env.WMUX_TMUX_TARGET
      ? parseTmuxTarget(env.WMUX_TMUX_TARGET)
      : queryTmux && !fromWslOnWindows ? queryTmux(env) : null;
    where = { kind: 'tmux', session: whereText(target?.session), window: whereText(target?.window) };
  } else if (env.STY) {
    // `<pid>.<name>`; the name may itself contain dots.
    const sty = String(env.STY);
    where = { kind: 'screen', session: whereText(sty.slice(sty.indexOf('.') + 1)) };
  } else if (env.ZELLIJ_SESSION_NAME || env.ZELLIJ) {
    where = { kind: 'zellij', session: whereText(env.ZELLIJ_SESSION_NAME) };
  } else if (env.SSH_CONNECTION) {
    // `<client ip> <client port> <server ip> <server port>`
    where = { kind: 'ssh', label: whereText(String(env.SSH_CONNECTION).trim().split(/\s+/)[0]) };
  } else if (env.TERM_PROGRAM) {
    where = { kind: 'terminal', label: whereText(env.TERM_PROGRAM) };
  } else if (wslDistro) {
    where = { kind: 'unknown' };
  }
  if (!where) return undefined;
  if (wslDistro) where.wslDistro = wslDistro;
  // Absent, never empty: the daemon refuses an empty field.
  for (const key of Object.keys(where)) if (where[key] === undefined) delete where[key];
  return where;
}

function sessionIdFromTranscript(transcriptPath, fallback) {
  if (typeof transcriptPath === 'string' && transcriptPath.length > 0) {
    const base = transcriptPath.split(/[\\/]/).pop() ?? '';
    const id = base.replace(/\.jsonl$/i, '');
    if (id) return id;
  }
  return fallback;
}

// ----- stdin reader -------------------------------------------------------

async function readStdin() {
  const chunks = [];
  let total = 0;
  let truncated = false;
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.destroy();
      logEvent('stdin-timeout', { totalBytes: total });
      const buf = Buffer.concat(chunks).toString('utf8').trim();
      if (!buf) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(buf));
      } catch (err) {
        reject(err);
      }
    }, STDIN_TIMEOUT_MS);
    process.stdin.on('data', (c) => {
      // Codex review round 2, P2 #10 — cap input size so a runaway
      // tool response cannot OOM the bridge. Stop accumulating after
      // the cap; the resulting JSON will likely be malformed and the
      // parse-catch path below will log and exit 0.
      if (total + c.length > MAX_STDIN_BYTES) {
        truncated = true;
        const remaining = MAX_STDIN_BYTES - total;
        if (remaining > 0) chunks.push(c.subarray(0, remaining));
        total = MAX_STDIN_BYTES;
        clearTimeout(deadline);
        process.stdin.removeAllListeners('data');
        process.stdin.destroy();
        // Allow the 'end' handler below to wrap up; if it doesn't fire
        // because we destroyed early, resolve here.
        const buf = Buffer.concat(chunks).toString('utf8').trim();
        try {
          const parsed = buf ? JSON.parse(buf) : null;
          if (truncated) logEvent('stdin-truncated', { totalBytes: total });
          resolve(parsed);
        } catch (err) {
          if (truncated) logEvent('stdin-truncated', { totalBytes: total });
          reject(err);
        }
        return;
      }
      chunks.push(c);
      total += c.length;
    });
    process.stdin.on('end', () => {
      clearTimeout(deadline);
      const buf = Buffer.concat(chunks).toString('utf8').trim();
      if (!buf) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(buf));
      } catch (err) {
        reject(err);
      }
    });
    process.stdin.on('error', (err) => {
      clearTimeout(deadline);
      reject(err);
    });
  });
}

// ----- RPC over named pipe ------------------------------------------------

function sendRpc(pipePath, request, timeoutMs = HOOK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const sock = createConnection(pipePath);
    let buffer = '';
    let settled = false;
    // Track whether the request bytes were written. A reset/broken-pipe AFTER
    // the write still surfaces via sock.on('error') as connect-error, but the
    // server may have already received and processed the signal — retrying it
    // would double-fire the notification. Only a failure BEFORE the write
    // (`wrote === false`) is safe to retry. (codex review 2026-05-29 P2.)
    let wrote = false;

    const settle = (result) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* socket already dead */ }
      resolve(result);
    };

    const timer = setTimeout(() => {
      settle({ ok: false, error: 'timeout', retryable: !wrote });
    }, timeoutMs);

    sock.on('connect', () => {
      sock.write(JSON.stringify(request) + '\n');
      wrote = true;
    });
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      // Newline-delimited JSON. Match OUR response by id and skip everything
      // else: the DAEMON control pipe also BROADCASTS session events
      // ({type,sessionId,data} — no `id`) to every connected socket, and a
      // broadcast landing between connect and response would otherwise be
      // settled as the reply. Unparseable lines are skipped for the same
      // reason; the timeout is the backstop if the reply never arrives.
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!parsed || parsed.id !== request.id) continue;
        clearTimeout(timer);
        settle(parsed);
        return;
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      // retryable only if the request was never written (pre-connect failure).
      settle({ ok: false, error: 'connect-error', detail: err.code ?? err.message, retryable: !wrote });
    });
    sock.on('close', () => {
      clearTimeout(timer);
      settle({ ok: false, error: 'closed-without-response', retryable: !wrote });
    });
  });
}

// A2 — sendRpc with bounded connect retry. Retries ONLY transient
// connect-errors (pipe exists but momentarily contended: EPERM/ECONNRESET/…),
// never an absent pipe (ENOENT → wmux not running, drop fast) and never a
// reached-server outcome (a response, timeout mid-request, or close-after-send
// — retrying those risks a duplicate signal). The shared deadline keeps the
// total under HOOK_TIMEOUT_MS so a hook never slows Claude beyond the cap.
// `deadline` is passed in (not recomputed here) so a multi-target walk shares
// ONE budget: trying the daemon and then main must still cost at most
// HOOK_TIMEOUT_MS in total, or the fallback would double the hook's hard cap.
async function sendRpcWithRetry(pipePath, request, deadline = Date.now() + HOOK_TIMEOUT_MS) {
  let attempt = 0;
  let last = { ok: false, error: 'timeout' };
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return last;
    last = await sendRpc(pipePath, request, remaining);
    // Anything but a connect-error means the server was reached — return it.
    if (last.error !== 'connect-error') return last;
    // Retry ONLY when: the request was never written (retryable, so no
    // double-fire), the code is transient (pipe exists but contended — not an
    // absent ENOENT), and we have attempts left. A reset/broken-pipe AFTER the
    // write has retryable===false and is returned as-is. (codex 2026-05-29 P2.)
    if (last.retryable === false
        || !TRANSIENT_CONNECT_CODES.has(last.detail)
        || attempt >= CONNECT_RETRY_BACKOFFS_MS.length) {
      return last;
    }
    const backoff = CONNECT_RETRY_BACKOFFS_MS[attempt++];
    if (Date.now() + backoff >= deadline) return last;
    await sleep(backoff);
  }
}

// Should the walk move on to the next endpoint? Same no-double-fire rule the A2
// retry uses, applied across targets: only advance when the request PROVABLY
// never reached a server.
//   - outer ok === true      → the endpoint answered (even `{ok:false,reason}`);
//                              it owns this signal. Stop.
//   - retryable === false    → the bytes were written but no answer came back
//                              (timeout / closed-after-send). AMBIGUOUS: the
//                              server may have processed it, so re-sending
//                              elsewhere risks a duplicate notification. Stop.
//   - anything else          → connect failure before the write, or an explicit
//                              refusal (`Unknown method` from a pre-M1 daemon,
//                              `unauthorized` from a stale token). Advance.
function shouldTryNextTarget(result) {
  if (result && result.ok === true) return false;
  if (result && result.retryable === false) return false;
  return true;
}

// Did a gate request reach a server and then lose its answer? `retryable ===
// false` is set by sendRpc exactly when the request bytes were WRITTEN, so it
// is the proof that the socket connected and main received the signal. Pair it
// with the two no-answer outcomes and the result is the ambiguous case the gate
// must fail closed on.
//
// Explicitly NOT lost, all failing open:
//   - `connect-error` (ENOENT / ECONNREFUSED / …): nothing was written, so no
//     main is holding a waiter. Almost always "Claude Code running outside
//     wmux", which must never be gated.
//   - `no-target`: no token on disk, same story.
//   - an outer-ok response the handler rejected: main ANSWERED. It ran the gate
//     lane and declined (no workspace match, not a brain pty). No block, allow.
function isGateAnswerLost(result) {
  if (!result || result.ok === true) return false;
  if (result.retryable !== false) return false;
  return result.error === 'timeout' || result.error === 'closed-without-response';
}

// Walk the targets in order under one shared deadline. Returns the last result
// plus the target that produced it (logged, so bridge.log shows which endpoint
// actually served the hook). The timeout defaults to HOOK_TIMEOUT_MS; the
// permission-gate mode passes GATE_PERMISSION_TIMEOUT_MS because the daemon
// holds the response open until the phone answers.
async function sendToTargets(targets, buildRequest, timeoutMs = HOOK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let result = { ok: false, error: 'no-target' };
  let target = null;
  for (const candidate of targets) {
    if (Date.now() >= deadline) break;
    target = candidate;
    result = await sendRpcWithRetry(candidate.pipe, buildRequest(candidate), deadline);
    if (!shouldTryNextTarget(result)) break;
  }
  return { result, target };
}

// ----- `--context` — UserPromptSubmit additionalContext output -------------

// Claude Code reads `hookSpecificOutput.additionalContext` from a
// UserPromptSubmit hook's stdout and adds it to the prompt the model sees.
// Only the HQ brain's profile passes `--context`, and only main's brain lane
// ever answers with the field. Anything else — no field, an empty one, a
// transport failure — writes nothing: the prompt goes through unchanged. The
// one refusal is an explicit `block` from main (see the verdict in main()),
// never a transport failure: a lost answer lets the prompt run.
function outputPromptContext(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const out = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: text,
    },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
  return true;
}

// ----- #783 — PreToolUse permission gate output --------------------------

// The modern Claude Code PreToolUse hook contract reads JSON from stdout and
// looks for hookSpecificOutput.permissionDecision. We output this ONLY in
// --permission-gate mode; every other invocation is byte-for-byte what it
// always was (exit 0, no stdout).
//
//   allow = proceed without prompting the user.
//   deny  = block the tool call (the reason is shown to the model).
//
// There is deliberately no third value. `ask` is NOT the neutral option: it is
// an active instruction to raise a prompt, and it OVERRIDES the session's
// permission mode. #898 — measured on Claude Code 2.1.233 with a probe hook on
// the wide `""` matcher, under `--permission-mode bypassPermissions`:
//
//   hook emits `ask`  -> permission_denials: [Read, Bash]  (agent blocked)
//   hook emits nothing -> permission_denials: []            (tools run)
//
// Same hook, same settings, same mode — the only difference was the JSON. The
// docs state the neutral contract directly: "Exit code 0 with no output means
// the hook has no decision to report, so the tool call continues through the
// normal permission flow."
//
// So every "wmux has no opinion here" path — gate disabled, headless, outside
// wmux, daemon unreachable, non-gated tool, broker self-deferred — must write
// NOTHING. Emitting `ask` for those is what made the plugin re-prompt for even
// a Read in a bypassPermissions session, with no way for the user to turn it
// off (WMUX_GATE=0 emitted `ask` too, so the escape hatch left the symptom in
// place — exactly what the reporter saw).
function outputPermissionDecision(decision, reasonText) {
  // Only a real verdict is ever written. Anything else — undefined, 'ask',
  // 'defer', or an unrecognised value from a newer daemon — is no opinion, and
  // the only faithful encoding of that is an empty stdout.
  if (decision !== 'allow' && decision !== 'deny') return;
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      ...(reasonText ? { permissionDecisionReason: reasonText } : {}),
    },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}

// The gate blocks until the phone answers or the broker self-defers. This MUST
// be longer than the broker's DEFAULT_GATE_DEADLINE_MS (120s) so the broker
// defers first and the bridge gets a real verdict instead of a pipe timeout.
// Well under the harness's 600s PreToolUse budget.
const GATE_PERMISSION_TIMEOUT_MS = 130_000;

// ----- Main ---------------------------------------------------------------

/**
 * Grok also runs the hooks in Claude Code's settings files, and every hook it
 * runs has GROK_HOOK_EVENT set. When `wmux setup-hooks --agent grok` has
 * written Grok's own file ($GROK_HOME verbatim when non-empty, else
 * <os home>/.grok, as Grok and setup-hooks resolve it; then hooks/wmux.json)
 * and that file still runs the shared bridge for grok, the file reports the
 * pane, so this bridge does nothing at all for Grok: no signal, no gate, no
 * output. Otherwise the run goes on as before.
 */
const GROK_WMUX_COMMAND = 'wmux-hooks-bridge.mjs" grok ';
function grokRunsWmuxHooks() {
  if (!process.env.GROK_HOOK_EVENT) return false;
  const grokHome = process.env.GROK_HOME || join(homedir(), '.grok');
  let file;
  try {
    file = JSON.parse(readFileSync(join(grokHome, 'hooks', 'wmux.json'), 'utf8'));
  } catch {
    return false;
  }
  const hooks = file && typeof file === 'object' && !Array.isArray(file) ? file.hooks : undefined;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((group) =>
    group && typeof group === 'object' && Array.isArray(group.hooks) && group.hooks.some((leaf) =>
      leaf && typeof leaf === 'object' && typeof leaf.command === 'string' && leaf.command.includes(GROK_WMUX_COMMAND))));
}

async function main() {
  // The run's first moment: an Interrupt's envelope carries it as the
  // interrupt's time (see `ts` below).
  const startedAt = Date.now();
  if (grokRunsWmuxHooks()) return; // exit 0, nothing written
  const hookName = process.argv[2];
  // Second argv token. `--gate` is the orchestrator Stop hook (exit-2-on-block);
  // `--permission-gate` is the PreToolUse permission gate (JSON permissionDecision).
  // Anything else is ignored, so an older wmux running a newer profile behaves
  // as before.
  const gateMode = process.argv.slice(3).includes('--gate');
  // `--context` is the HQ brain's UserPromptSubmit (prints additionalContext).
  const contextMode = hookName === 'UserPromptSubmit' && process.argv.slice(3).includes('--context');
  const permissionGateMode = process.argv.slice(3).includes('--permission-gate');
  if (!hookName || !HOOK_TO_KIND[hookName]) {
    logEvent('unknown-hook-name', { argv: process.argv });
    return; // exit 0 below
  }

  // #783 — PreToolUse permission gate. Three fast exit paths that NEVER reach
  // the daemon, so the agent is never slowed when the gate does not apply:
  //
  //   1. WMUX_GATE=0  — the operator (or a script) disabled the gate for this
  //      session. Read every call, so toggling takes effect on the next tool.
  //   2. Headless     — `claude -p`, CI, and subagents all read the same
  //      hooks.json. `WMUX_PTY_ID` is inherited by `claude -p` inside a pane
  //      (src/mcp/index.ts:355), so the env check alone cannot tell headless
  //      from interactive. `CLAUDE_CODE_ENTRYPOINT` is the distinguisher, and
  //      it is MEASURED, not assumed: an interactive pane reports `cli`, while
  //      `claude -p` reports `sdk-cli`. A tty check does NOT work here — Claude
  //      Code pipes the hook's stdio, so `process.stderr.isTTY` is false in BOTH
  //      modes and gating on it would keep the gate permanently dark. Anything
  //      that is not a known interactive entrypoint defers, so an unrecognised
  //      or future headless mode fails open rather than hanging.
  //      WMUX_PTY_ID is same-user spoofable (env is writable from inside the
  //      pane) — this is a UX guard, not a security control.
  //   3. No WMUX_PTY_ID — the agent is running outside any wmux pane.
  //
  // All three exit SILENTLY (see outputPermissionDecision): they mean "wmux has
  // no opinion", and only an empty stdout says that without overriding the
  // session's permission mode.
  const INTERACTIVE_ENTRYPOINTS = new Set(['cli', 'vscode', 'jetbrains']);
  if (permissionGateMode) {
    if (process.env.WMUX_GATE === '0') {
      logEvent('permission-gate-skipped', { reason: 'gate-disabled' });
      return;
    }
    const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
    if (!process.env.WMUX_PTY_ID || !entrypoint || !INTERACTIVE_ENTRYPOINTS.has(entrypoint)) {
      logEvent('permission-gate-skipped', {
        reason: 'headless-or-outside-wmux',
        entrypoint: entrypoint ?? null,
      });
      return;
    }
  }

  // PermissionRequest fires under `claude -p` as well — measured on 2.1.281
  // with entrypoint `sdk-cli` — where no dialog is shown and nobody is being
  // waited on. A headless run nested in a pane inherits WMUX_PTY_ID, so it
  // would mark the HOST pane "needs you". Only an interactive session can be
  // blocked on a human.
  // The permission Notification follows the same rule: only an interactive
  // session has a prompt on a screen.
  if (hookName === 'PermissionRequest' || hookName === 'Notification') {
    const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
    if (!entrypoint || !INTERACTIVE_ENTRYPOINTS.has(entrypoint)) {
      logEvent(hookName === 'Notification' ? 'notification-skipped' : 'permission-request-skipped', { reason: 'headless', entrypoint: entrypoint ?? null });
      return;
    }
  }

  // A headless run nested in a pane (`claude -p` started by the pane's own
  // agent through Bash, the native chat driver) inherits WMUX_PTY_ID, so its
  // hooks name the HOST pane. Same measured distinguisher as the gate above:
  // `claude -p` reports `sdk-cli` even when its parent is an interactive `cli`.
  //   - Known headless: send NOTHING. Its transcript is not the pane's
  //     conversation, and even an id-less Stop would raise the host pane's
  //     completion on an older daemon or on main's fallback path. Checked
  //     before the activity throttle so it cannot touch the pane's stamp.
  //   - Unknown (a surface this bridge has not met): send the signal, so its
  //     alarms keep working, but with no session id or transcript path — an
  //     unverified process never rebinds the pane or reaches the spool.
  //   - Absent (an older Claude Code): unchanged; the daemon judges it.
  const entrypoint = typeof process.env.CLAUDE_CODE_ENTRYPOINT === 'string'
    && process.env.CLAUDE_CODE_ENTRYPOINT.length > 0
    ? process.env.CLAUDE_CODE_ENTRYPOINT
    : undefined;
  const entrypointClass = classifyEntrypoint(entrypoint);
  if (entrypointClass === 'headless') {
    logEvent('headless-skipped', { hook: hookName, entrypoint });
    return;
  }

  let payload;
  try {
    payload = await readStdin();
  } catch (err) {
    logEvent('malformed-stdin', { error: String(err) });
    return;
  }
  // Empty stdin is allowed for SessionStart per Claude Code spec.
  if (payload === null && hookName !== 'SessionStart') {
    logEvent('empty-stdin', { hook: hookName });
    return;
  }
  // A notification other than a waiting permission prompt (idle, auth,
  // elicitation…) says nothing about a permission dialog. Keyed on the type
  // alone, never on the message text.
  if (hookName === 'Notification' && !(payload && payload.notification_type === 'permission_prompt')) {
    logEvent('skip-notification', { type: payload && typeof payload.notification_type === 'string' ? payload.notification_type : null });
    return;
  }
  if (entrypointClass === 'unknown' && payload) {
    // Stripped from the payload too: the daemon reads payload.transcript_path.
    payload = { ...payload };
    delete payload.transcript_path;
    delete payload.session_id;
    logEvent('unknown-entrypoint', { hook: hookName, entrypoint });
  }

  // Claude Code's own forked agents — the prompt suggestion and the away recap,
  // run after a turn ends — fire tool hooks in this session. Their payload has
  // an `agent_id` and no `agent_type` (Claude Code sends `agent_type: ""` on
  // their SubagentStop); a real subagent always carries both. Sent, a fork's
  // PostToolUse stamped the pane's activity and lit the running dot for two
  // minutes with the agent idle at its prompt (live, 2026-10-11: `cat` and Read
  // calls missing from the transcript, seconds after Stop). The permission gate
  // and PermissionRequest still go out: they answer or report a real dialog.
  if (!permissionGateMode && hookName !== 'PermissionRequest' && payload
      && typeof payload.agent_id === 'string' && payload.agent_id.length > 0
      && !(typeof payload.agent_type === 'string' && payload.agent_type.length > 0)) {
    logEvent('skip-internal-fork', { hook: hookName });
    return;
  }

  // PreToolUse fires per tool call; we only treat AskUserQuestion as
  // "awaiting input" UNLESS this is a permission-gate call (--permission-gate
  // mode handles ALL tool names and sends agent.awaiting_permission instead).
  // A future broad PreToolUse matcher can never tunnel a spurious
  // awaiting_input through here — other PreToolUse tools are dropped.
  if (hookName === 'PreToolUse'
      && !permissionGateMode
      && !(payload && payload.tool_name === 'AskUserQuestion')) {
    logEvent('skip-pretooluse', { tool: payload && payload.tool_name });
    return;
  }

  // A fan-out worker under Moa's delegate (main's delegateSpawnPolicy): its
  // own PreToolUse hook refuses AskUserQuestion and sends it to moa_ask, so no
  // dialog opens and nothing waits on the owner here. Reporting it would leave
  // a needs-you record that no answer ever retires.
  if (hookName === 'PreToolUse'
      && !permissionGateMode
      && process.env.WMUX_MOA_DELEGATE_WORKER === '1') {
    logEvent('skip-pretooluse', { tool: 'AskUserQuestion', reason: 'moa-delegate-worker' });
    return;
  }

  // PostToolUse source-side throttle (see ACTIVITY_STAMP_THROTTLE_MS). Keyed
  // by the pane (WMUX_PTY_ID) when running inside wmux, else by the Claude
  // session id, else by cwd — the same identity the server routes on, so
  // suppression maps 1:1 to what the server would have dropped. Skips are
  // deliberately NOT logged: at N sessions × M subagents the skip volume is
  // exactly the churn this throttle exists to remove. Input-answered signals
  // (AskUserQuestion completion) must never be throttled — a delayed/dropped
  // signal leaves the phone with a pending approval the user already answered.
  if (hookName === 'PostToolUse') {
    const kind = getPostToolUseKind(payload);
    if (kind === 'agent.activity') {
      const throttleKey = process.env.WMUX_PTY_ID
        || (payload && typeof payload.session_id === 'string' && payload.session_id)
        || (payload && typeof payload.cwd === 'string' && payload.cwd)
        || process.cwd();
      if (shouldThrottleActivity(throttleKey)) return;
    }
  }

  // Endpoints to try, daemon first (see resolveTargets). No token for either
  // endpoint means wmux has never run for this user — drop as before.
  // Context mode is MAIN-only like the gate: the daemon has no brain lane and
  // would answer `ok` with no context, silently dropping the pointer.
  // SessionEnd only ends a session outside wmux: a pane's agent is ended by
  // its pane, and the pane is usually gone by the time this hook runs.
  if (hookName === 'SessionEnd' && process.env.WMUX_PTY_ID) {
    logEvent('skip-session-end-in-pane', {});
    return;
  }

  // SessionEnd is the daemon's alone: main has no external sessions.
  const targets = resolveTargets(gateMode || contextMode)
    .filter((t) => hookName !== 'SessionEnd' || t.name === 'daemon');
  if (targets.length === 0) {
    logEvent('no-auth-token', { paths: [getDaemonAuthTokenPath(), getAuthTokenPath()] });
    return;
  }

  // Prefer payload.cwd when Claude Code provides it — that's the
  // session's cwd, which is what the user means. Bridge's own
  // process.cwd() can be the plugin install dir on some platforms
  // when hooks are spawned outside the session shell. (codex round 2 P1 #6)
  const payloadCwd = (payload && typeof payload.cwd === 'string' && payload.cwd.length > 0)
    ? payload.cwd
    : null;

  // Token usage extraction from transcript_path. Claude Code's Stop /
  // SubagentStop hook payload carries `transcript_path` pointing at the
  // session JSONL. The last assistant message has the cumulative
  // `usage` block. Reading it is the authoritative way to get token
  // counts — the regex-based TokenTracker in wmux only fires when the
  // user types /cost, which most people never do.
  //
  // We only do this for stop-class kinds. PostToolUse / SessionStart
  // do not carry final usage and the cost of the read isn't justified
  // per tool call.
  const transcriptPath = (payload && typeof payload.transcript_path === 'string' && payload.transcript_path.length > 0)
    ? payload.transcript_path
    : null;

  let usage = null;
  const isStopClass = hookName === 'Stop' || hookName === 'SubagentStop';
  if (isStopClass && transcriptPath) {
    usage = extractUsageFromTranscript(transcriptPath);
  }

  // Leftover background-work count for the LEAD turn only — SubagentStop
  // rides a sidechain transcript where the flag is meaningless anyway
  // (the daemon drops child stops before the alarm gate). Stamped only
  // when > 0 so absent stays "no signal" for older daemons.
  let leftoverWork = 0;
  if (hookName === 'Stop' && transcriptPath) {
    leftoverWork = countLeftoverBackgroundTasks(transcriptPath);
  }

  // X6 ③: capture the permission mode LIVE — on SessionStart, on every
  // UserPromptSubmit and on every Stop/SubagentStop while the session is still alive. This is deliberately
  // NOT a teardown/exit hook: a real reboot is SIGKILL, so no exit hook fires;
  // the resume binding must already be persisted from the last live hook (the
  // X6 ② SIGKILL-survival lesson). On SessionStart the transcript may not exist
  // yet (F9 — it appears on the first turn), so this is null until the first
  // turn lands; the next Stop fills it in.
  const permissionMode = permissionModeForHook(hookName, transcriptPath, payload);

  // Env-first routing identifiers. When Claude Code runs inside a wmux
  // pane, the PTYManager injects WMUX_WORKSPACE_ID / WMUX_SURFACE_ID into
  // the shell env. Claude Code → bridge subprocess inherits the env. The
  // daemon prefers these over cwd because cwd matching is ambiguous when
  // multiple workspaces share a path (e.g. two panes opened in the same
  // repo). User dogfood 2026-05-24 hit this: workspace 4 turn-end was
  // routing to workspace 2's toast because both had the same cwd.
  const envWorkspaceId =
    typeof process.env.WMUX_WORKSPACE_ID === 'string' && process.env.WMUX_WORKSPACE_ID.length > 0
      ? process.env.WMUX_WORKSPACE_ID
      : undefined;
  const envSurfaceId =
    typeof process.env.WMUX_SURFACE_ID === 'string' && process.env.WMUX_SURFACE_ID.length > 0
      ? process.env.WMUX_SURFACE_ID
      : undefined;
  // X6 ③: the EXACT pane this hook fired from. The daemon stamps WMUX_PTY_ID
  // (its own session id) into every pane's env at spawn, so this is the
  // strongest routing key — it pins the resume-binding capture to one pane even
  // when several panes share a workspaceId/cwd. Also the spool's attribution key.
  const envPtyId =
    typeof process.env.WMUX_PTY_ID === 'string' && process.env.WMUX_PTY_ID.length > 0
      ? process.env.WMUX_PTY_ID
      : undefined;

  // #1727 — set only by the WSL hook (hook.sh): which Linux process the agent
  // is. Opaque here; the daemon validates it and uses it only for the exact
  // pane this hook names. Bounded so a bad value cannot bloat the envelope.
  const wslAgentProcess =
    typeof process.env.WMUX_WSL_AGENT_PROC === 'string' &&
    process.env.WMUX_WSL_AGENT_PROC.length > 0 &&
    process.env.WMUX_WSL_AGENT_PROC.length <= 8192
      ? process.env.WMUX_WSL_AGENT_PROC
      : undefined;

  // External sessions: a hook from outside any wmux pane says where it runs.
  // The tmux lookup (one bounded spawn) runs only on a session's start and its
  // turn starts, never per tool call; every other hook sends the env alone.
  let where;
  if (!envPtyId) {
    try {
      where = whereFromEnv(
        process.env,
        hookName === 'SessionStart' || hookName === 'UserPromptSubmit' ? queryTmuxTarget : null,
      );
    } catch {
      where = undefined;
    }
  }

  // Build the AgentSignal envelope. Schema mirrors
  // integrations/shared/signal-types.ts (kept in sync manually because
  // this is JS-only).
  const kind = permissionGateMode
    ? 'agent.awaiting_permission'
    : hookName === 'PostToolUse'
      ? getPostToolUseKind(payload)
      : HOOK_TO_KIND[hookName];
  const envelope = {
    kind,
    agent: 'claude',
    // #12235-safe: derive from the transcript filename, NOT payload.session_id.
    agentSessionId: sessionIdFromTranscript(
      transcriptPath,
      (payload && typeof payload.session_id === 'string') ? payload.session_id : undefined,
    ),
    workspaceId: envWorkspaceId,
    surfaceId: envSurfaceId,
    ptyId: envPtyId,
    ...(wslAgentProcess ? { wslAgentProcess } : {}),
    ...(where ? { where } : {}),
    ...(entrypoint ? { entrypoint } : {}),
    // OBSERVATIONAL: the hook's parent process. Sent only on macOS, where it is
    // measured to be Claude Code itself (no shell between them). Elsewhere it
    // can be a shell — the WSL hook.sh wrapper, a Windows shell — so it is
    // omitted rather than mislead the daemon's pid check.
    ...(process.platform === 'darwin' ? { agentPid: process.ppid } : {}),
    cwd: payloadCwd ?? process.cwd(),
    payload: {
      ...(payload ?? {}),
      ...(usage ? { usage } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(leftoverWork > 0 ? { wmux_leftover_work: leftoverWork } : {}),
      // The daemon reads the envelope's `ts` as the interrupt time.
      ...(hookName === 'Interrupt' ? { wmux_turn_reason: 'aborted' } : {}),
    },
    // An Interrupt's time is when this run started, not after its stdin and
    // transcript reads: a prompt sent right after the interrupt must still
    // land later than it (isStaleInterruptedStop).
    ts: hookName === 'Interrupt' ? startedAt : Date.now(),
  };

  // Diagnostic dump for verification harnesses (scripts/verify-bridge-env-capture.mjs).
  // Stripped from production by the WMUX_BRIDGE_DEBUG gate — token never crosses
  // this branch. Payload usage block is stripped because transcript content can
  // be large and is not what we want to verify.
  if (process.env.WMUX_BRIDGE_DEBUG === '1') {
    const { payload: envelopePayload, ...envelopeMeta } = envelope;
    const usageOnly = envelopePayload && envelopePayload.usage ? { usage: envelopePayload.usage } : {};
    const permOnly = envelopePayload && envelopePayload.permissionMode
      ? { permissionMode: envelopePayload.permissionMode }
      : {};
    process.stderr.write(
      `WMUX_BRIDGE_DEBUG_ENVELOPE=${JSON.stringify({ ...envelopeMeta, payloadKeys: Object.keys(envelopePayload ?? {}), ...usageOnly, ...permOnly })}\n`,
    );
  }

  // One id across the walk so a fallback is correlatable in the logs; each
  // target gets its own method + token (see resolveTargets). Permission-gate
  // mode uses a MUCH longer timeout because the daemon holds the response open
  // until the phone answers (or the broker self-defers).
  const requestId = `bridge-${randomUUID()}`;
  const { result: rpcResult, target } = await sendToTargets(
    targets,
    (t) => ({
      id: requestId,
      method: t.method,
      params: envelope,
      token: t.token,
      clientName: WMUX_CLIENT_NAME,
    }),
    permissionGateMode ? GATE_PERMISSION_TIMEOUT_MS : undefined,
  );
  const targetName = target?.name;

  // RpcResponse wraps the handler's return in { id, ok, result, error }.
  // The handler returns { ok, reason? } as well, so we need to unwrap
  // both layers. (codex round 2 P1 #3)
  const outerOk = rpcResult && rpcResult.ok === true;
  const innerOk = outerOk && rpcResult.result && rpcResult.result.ok === true;

  if (innerOk) {
    logEvent('ok', { hook: hookName, target: targetName });
  } else if (outerOk) {
    // Handler ran but reported a logical reason (no-workspace-match etc.)
    logEvent('rpc-rejected', {
      hook: hookName,
      target: targetName,
      reason: rpcResult.result?.reason ?? 'unknown',
    });
  } else {
    // Transport / auth / dispatch error.
    logEvent('rpc-failed', {
      hook: hookName,
      target: targetName,
      error: rpcResult?.error ?? 'unknown',
      detail: rpcResult?.detail, // connect-error code (ENOENT/EPERM/…) for diagnosis
    });
  }

  // Gate verdict. Two outcomes can end the turn's Stop in exit 2, and they are
  // deliberately NOT the same failure class:
  //
  //   - An explicit, successfully delivered refusal (`innerOk` + `block`).
  //   - A request that PROVABLY reached main and then lost its answer (see
  //     `isGateAnswerLost`). Main may be holding an open turn waiter for this
  //     very Stop, so allowing it would end a turn main still thinks is live.
  //     Fail CLOSED: exit 2 keeps the TUI working and the model stops again.
  //
  // Everything else still fails OPEN — above all a connect failure (ENOENT /
  // ECONNREFUSED = no main at the other end), which carries no gate authority
  // and must never wedge a Claude Code session that is merely running outside
  // wmux.
  let gateExitCode = 0;
  if (gateMode && innerOk) {
    const block = rpcResult.result.block;
    const reason = block && typeof block.reason === 'string' ? block.reason : null;
    if (reason) {
      // Exit 2 + stderr is Claude Code's contract for "block this and tell the
      // model why"; stderr is what the model is shown.
      process.stderr.write(`${reason}\n`);
      gateExitCode = 2;
      logEvent('gate-blocked', { hook: hookName, target: targetName });
    }
  } else if (gateMode && isGateAnswerLost(rpcResult)) {
    process.stderr.write(
      'wmux could not confirm this Stop with the orchestrator (the reply was lost in flight). '
        + 'Do not end the turn on this attempt — check the fleet and stop again.\n',
    );
    gateExitCode = 2;
    logEvent('gate-fail-closed', { hook: hookName, target: targetName, error: rpcResult?.error });
  }

  // The HQ brain's own prompt reported incomplete (#1787): exit 2 makes Claude
  // Code discard it unrun, and main types it again. Only an explicit refusal —
  // unlike the Stop gate, a lost answer fails OPEN here.
  const promptBlock = contextMode && innerOk ? rpcResult.result.block : null;
  if (promptBlock && typeof promptBlock.reason === 'string' && promptBlock.reason) {
    process.stderr.write(`${promptBlock.reason}\n`);
    gateExitCode = 2;
    logEvent('prompt-blocked', { hook: hookName, target: targetName });
  } else if (contextMode && innerOk && outputPromptContext(rpcResult.result.additionalContext)) {
    logEvent('prompt-context', { hook: hookName, target: targetName });
  }

  // X6 ③: a session-lifecycle capture that did NOT durably reach wmux (anything
  // but innerOk — ENOENT, no-workspace-match, timeout, internal-error) would be
  // lost forever. Spool it so the daemon reconciles it on its next boot/connect
  // and attributes it to the EXACT pane by ptyId. Gated on a real per-pane key
  // (ptyId) + a resumable id. A SessionStart whose transcript doesn't exist yet
  // still spools; a later Stop's spool overwrites it with the #12235-safe id.
  const isLifecycle = envelope.kind === 'agent.session_start'
    || envelope.kind === 'agent.user_prompt_submit'
    || envelope.kind === 'agent.stop'
    || envelope.kind === 'agent.subagent_stop';
  if (!innerOk && isLifecycle && envPtyId && envelope.agentSessionId) {
    spoolResumeBinding({
      ptyId: envPtyId,
      agent: 'claude',
      sessionId: envelope.agentSessionId,
      cwd: envelope.cwd,
      transcriptPath: transcriptPath ?? undefined,
      permissionMode: permissionMode ?? undefined,
      workspaceId: envWorkspaceId,
      ts: envelope.ts,
    });
  }

  // #783 — PreToolUse permission gate. The daemon's response carries
  // permissionDecision. The bridge translates it to the modern
  // hookSpecificOutput JSON on stdout, and ONLY a real verdict is written.
  //
  // #898 — everything else fails OPEN by staying silent: a transport error, a
  // non-gate daemon, an absent field, a non-gated tool, or a broker self-defer
  // all leave stdout empty, so the tool call continues through the session's
  // normal permission flow. This is what "exactly what would happen without the
  // gate" actually requires — an earlier revision defaulted to `ask` here,
  // which instead FORCED a prompt and overrode bypassPermissions.
  if (permissionGateMode) {
    const verdict = innerOk && rpcResult.result.permissionDecision
      ? rpcResult.result.permissionDecision
      : null;
    outputPermissionDecision(
      verdict,
      // Without a reason the model reads a bare refusal and retries the same
      // call. Say who refused (review: Claude).
      verdict === 'deny' ? 'denied from the wmux remote approval' : undefined,
    );
    logEvent('permission-gate', {
      hook: hookName,
      target: targetName,
      verdict: verdict === 'allow' || verdict === 'deny' ? verdict : 'no-opinion',
    });
    // Always exit 0 — the decision is in stdout, not the exit code.
    return 0;
  }

  return gateExitCode;
}

// Run; never throw upward (every error path logs and returns the allow code).
// main() resolves to the process exit code: 0 everywhere except a gated hook
// that was explicitly refused.
main()
  .catch((err) => {
    logEvent('uncaught', { error: String(err) });
    return 0;
  })
  .then((code) => {
    // `process.exitCode`, NOT `process.exit()`: the permission decision is a
    // stdout write, and exiting outright can drop it before the pipe flushes —
    // a remote deny would silently become "no decision" (review: Codex). Let
    // the loop drain and exit on its own.
    process.exitCode = typeof code === 'number' ? code : 0;
  });
