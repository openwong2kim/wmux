import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, execFileSync } from 'child_process';
import * as crypto from 'crypto';
import { getWmuxDir } from '../../daemon/config';
import { DAEMON_STDERR_TO_FILE_ENV } from './daemonStderrFlag';
import { withOwnRuntimeFlag, type DaemonCompatPong } from './daemonCompat';
import { getDaemonPipeName, readDaemonAuthToken } from '../../main/DaemonClient';
import { DAEMON_EXIT_ALREADY_RUNNING, ENV_KEYS, dataSuffix } from '../constants';
import {
  LaunchdUnavailableError,
  defaultLaunchdRuntime,
  launchdBaseLabel,
  startDaemonViaLaunchd,
  sweepLeftoverDaemonPlists,
  withDaemonStartLock,
} from './launchdDaemonJob';
import { classifyTasklistOutput, classifyKillOutcome, type ProcessLiveness } from '../processLiveness';
import { handleLiveness } from '../processHandleLiveness';
import { readProcessCommandLine } from '../../main/pty/winSnapshotNative';
import { createFileExclusive, PANE_HANDOVER_FILE, replaceFileAtomic, unlinkIfContent } from './daemonFiles';
import { DAEMON_PROGRESS_DEFAULTS, sampleDaemonProcess, waitOutProgressingDaemon } from './daemonProgress';

export interface DaemonInfo {
  /**
   * `null` only on the yield-and-reconnect path (`spawned: false`): our spawn
   * lost the race to an already-live daemon, and that daemon's ping omitted
   * `pid` (pre-Step-③ daemon) with no `daemon.pid` file to fall back to
   * either. Every `spawned: true` result carries a real, verified pid from
   * the child we just spawned — never null.
   */
  pid: number | null;
  authToken: string;
  pipeName: string;
  spawned: boolean;
}

/**
 * Everything a caller of this module must supply because it differs between
 * hosts: Electron main resolves the bundled script via `app.getAppPath()` /
 * `process.resourcesPath` and recovers a stale PID through a native dialog;
 * `wmux daemon` (headless CLI, #1001) resolves the script relative to its own
 * bundle location and never has a window to put a dialog in, so it always
 * takes the `WMUX_NO_DIALOG=1` branch structurally instead of by env var.
 *
 * This module deliberately has ZERO import of `electron` — that is the whole
 * point of the extraction (#1001): the spawn/readiness chain is shared code,
 * not copied code, so `src/main/daemon/launcher.ts` and
 * `src/cli/commands/daemon.ts` cannot drift apart the way two independent
 * implementations would.
 */
export interface DaemonLauncherDeps {
  /**
   * Candidate paths for the daemon entry script, in priority order. The first
   * one that exists on disk wins — mirrors the historical production /
   * production-fallback / development / development-fallback list.
   */
  resolveDaemonScriptCandidates(): string[];
  /** Stamped into `ENV_KEYS.SPAWNED_BY_VERSION` — see the call site below for why this must never be empty. */
  resolveSpawnedByVersion(): string;
  /**
   * The desktop app's own launcher only: stamp `ENV_KEYS.APP_SPAWNED_DAEMON`
   * so the daemon knows the app runs on this host from its first request.
   * Any other caller (`wmux daemon start`) leaves it unset, and an inherited
   * value is removed.
   */
  appSpawned?: boolean;
  /**
   * Ask whether to clean up and spawn over a PID whose liveness could not be
   * verified. Returning `false` takes the existing "refuse" branch — the
   * daemon is a stateful process holding live PTYs, so a headless caller must
   * never guess "probably dead" and spawn over it.
   */
  askUserToRecoverFromStalePid(opts: { reason: string; pid: number; pidFile: string }): Promise<boolean>;
  /**
   * Whether THIS host is Electron. Previously inferred as
   * `nodePath === process.execPath && !nodePath.toLowerCase().includes('node.exe')`
   * — a heuristic that happened to work when this module only ever ran
   * inside Electron. Since #1001 a headless CLI process also calls
   * `spawnDaemon`, and on non-Windows hosts the plain Node binary is named
   * `node`, not `node.exe`, so the substring check would misclassify a
   * headless CLI spawn as Electron and set `ELECTRON_RUN_AS_NODE=1` on a
   * process that doesn't understand it. Explicit and unambiguous instead.
   */
  isElectronHost(): boolean;
  /**
   * Optional boot-phase timing hook (see `main/util/bootTrace.ts`). Deliberately
   * NOT a static import here: that module's body writes a `[boot-trace]` line
   * to stderr as a side effect of merely being loaded (it needs to capture
   * `js-start` at eval time). This module is imported by every `wmux` CLI
   * subcommand via `commands/daemon.ts` → `src/cli/index.ts`'s static import
   * list, so a static import here would print that line on every invocation
   * of the CLI, not just `wmux daemon *`. Electron's launcher supplies the
   * real one; the headless CLI omits it and gets a silent no-op via `?.`.
   */
  markBoot?(name: string): void;
  /**
   * macOS only: start the daemon as a launchd job (see launchdDaemonJob.ts)
   * so it is not a LaunchServices subordinate of the launching app and
   * survives that app quitting. Falls back to the detached spawn when launchd
   * cannot load the job. Ignored on other platforms. Opt-in so unit tests
   * that mock `spawn` never bootstrap a real job.
   */
  launchViaLaunchdOnDarwin?: boolean;
  /**
   * Windows packaged app only: a copy of the app outside the install root to
   * run the daemon from (main/daemon/daemonRuntimeStage.ts), so a reinstall
   * does not kill it. Null: run it from the install.
   */
  stageDaemonRuntime?(): Promise<{ script: string; nodePath: string; dir: string } | null>;
  /**
   * Diagnostic logging for the spawn/reuse/recovery chain — candidate paths
   * tried, PID found, recovery decisions. Omit to get the historical
   * `console.log`/`console.warn` behavior (what Electron's launcher still
   * gets, unchanged). The headless CLI supplies its own here instead of
   * omitting: this module is invoked from `runStart`'s `--json` branch,
   * where the ONLY thing allowed on stdout is the final JSON object — a
   * bare `console.log` diagnostic printed ahead of it would corrupt any
   * `wmux daemon start --json | jq .` pipeline. Routing both `log` and
   * `warn` to stderr (not just `warn`) keeps that contract regardless of
   * `--json` vs text mode, since neither CLI output shape has room for
   * launcher-internal chatter mixed into it.
   */
  log?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

// `ProcessLiveness` + the pure classifiers now live in shared/processLiveness so
// the daemon (a bare Node process that must NOT import this electron-dependent
// module) shares the exact same contract. Re-exported here so existing importers
// (launcher.liveness.os.test.ts) keep resolving them from '../launcher'.
export { classifyTasklistOutput, classifyKillOutcome };
export type { ProcessLiveness };

/**
 * Three-state liveness probe. A probe FAILURE (timeout / exec error) is
 * `unknown`, never `dead` — mirroring `ProcessMonitor.isDefinitelyDead`
 * (PR #87). Only positive confirmation of death (`dead`) may authorize a
 * destructive / spawn-over branch; callers must treat `unknown` as "assume
 * alive, do not spawn over it." Reading a probe timeout as "process absent"
 * was the upstream trigger of the duplicate-daemon / split-brain bug
 * (Defect 1): tasklist stalls on a loaded box → false "dead" → ensureDaemon
 * skips ping/reuse and spawns a second daemon over the live one.
 */
export function checkProcessLiveness(pid: number): ProcessLiveness {
  if (process.platform === 'win32') {
    // A terminated process stays listed by tasklist until its last handle
    // closes (#2774), so the process handle answers first.
    const fromHandle = handleLiveness(pid);
    if (fromHandle !== 'unknown') return fromHandle;
    let stdout: string | null = null;
    try {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const tasklist = path.join(systemRoot, 'System32', 'tasklist.exe');
      stdout = execFileSync(tasklist, ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], {
        encoding: 'utf-8', timeout: 3000, windowsHide: true,
      });
    } catch {
      stdout = null; // timeout / exec failure → unknown (NOT dead)
    }
    return classifyTasklistOutput(pid, stdout);
  }
  try {
    process.kill(pid, 0);
    return classifyKillOutcome(undefined);
  } catch (err: unknown) {
    return classifyKillOutcome((err as NodeJS.ErrnoException | undefined)?.code);
  }
}

/**
 * Look up the process image name (executable basename) for a PID, so
 * ensureDaemon can screen a recorded PID before trusting it. The forced-kill
 * helpers never compare it (another host may have spawned the daemon);
 * strict mode only refuses when it cannot be read. Script identity from
 * `getProcessArgv` is what clears a kill.
 *
 * Critical for the "alive but unresponsive" branch: after a crash, the OS
 * may reuse the daemon's PID for an unrelated user process (Chrome, an
 * IDE, anything). Killing whichever process owns the recycled PID is a
 * tier-1 "wtf is wmux doing" bug.
 *
 * Returns null when lookup fails — callers must treat null as "don't kill".
 */
function getProcessImageName(pid: number): string | null {
  if (process.platform === 'win32') {
    try {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const tasklist = path.join(systemRoot, 'System32', 'tasklist.exe');
      const result = execFileSync(tasklist, ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], {
        encoding: 'utf-8', timeout: 3000, windowsHide: true,
      });
      // tasklist /fo csv /nh format:
      //   "image.exe","PID","sessionName","sessionNum","memUsage"
      const match = result.match(/^"([^"]+)"/);
      return match ? match[1] : null;
    } catch { return null; }
  }
  // Linux: /proc/<pid>/comm carries the executable name (truncated to 15
  // bytes). Fast path because /proc reads are basically free.
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, 'utf-8').trim();
    } catch { return null; }
  }
  // macOS / other POSIX without /proc: shell out to `ps`. The `comm=`
  // format spec strips the header and emits just the executable name.
  // (Codex review #5 — without this branch, Darwin lookups always
  // returned null and the launcher threw on every unresponsive daemon
  // instead of recovering.)
  try {
    const result = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf-8', timeout: 3000,
    });
    const trimmed = result.trim();
    if (!trimmed) return null;
    // `ps -o comm=` returns the full path on macOS; the basename
    // matches the expected wmux image more reliably across builds.
    return path.basename(trimmed);
  } catch { return null; }
}

/**
 * After the launcher's wait on an unanswering daemon, right before its kill:
 * the pid is still the daemon (`daemon`), has exited (`exited`), is another
 * process's now (`other`), or its command line cannot be read (`unverified`:
 * neither kill it nor spawn next to it).
 */
export function recheckDaemonBeforeKill(probe: {
  exited: () => boolean;
  argv: () => string[] | null;
  candidates: string[];
}): 'daemon' | 'exited' | 'other' | 'unverified' {
  if (probe.exited()) return 'exited';
  const argv = probe.argv();
  if (argv === null) return probe.exited() ? 'exited' : 'unverified';
  return argvIdentifiesDaemonScript(argv, probe.candidates) ? 'daemon' : 'other';
}

/**
 * Read a process's full command line, so callers can verify it actually
 * carries the daemon-script path before treating it as a wmux daemon.
 *
 * This is the identity gate for every forced kill: image basename alone
 * ("electron.exe" in dev) collides with the main process itself and with
 * any other Electron-based app the user happens to be running. Adding
 * "did this process get spawned with the daemon script as argv[1]"
 * narrows the false-positive surface dramatically.
 *
 * On Windows reads it through the process handle (#2992); PowerShell + CIM
 * is only the fallback when that read fails, since policy or anti-virus can
 * stop PowerShell outright.
 * Returns null on any failure; callers must treat null as "can't verify".
 */
function getProcessArgv(pid: number): string[] | null {
  if (process.platform === 'win32') {
    const native = readProcessCommandLine(pid)?.trim();
    if (native) return tokenizeCommandLine(native);
    try {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const powershell = path.join(
        systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
      );
      // Single quotes around the filter so the parser doesn't expand
      // anything; -NoProfile keeps startup cheap.
      const result = execFileSync(
        powershell,
        [
          '-NoProfile', '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: 'utf-8', timeout: 5000, windowsHide: true },
      );
      const trimmed = result.trim();
      // The CIM string quotes arguments that carry spaces; the quote-aware
      // tokenizer reconstructs the exact argv.
      return trimmed.length > 0 ? tokenizeCommandLine(trimmed) : null;
    } catch { return null; }
  }
  // Linux: /proc/<pid>/cmdline is argv NUL-separated — the one platform
  // where the exact array is recoverable. #1028: joining it with spaces and
  // re-tokenizing shattered any install path containing a space, which is
  // what could turn wmux's OWN daemon into a "mismatch" downstream. Keep
  // the array; never round-trip it through a space-joined string.
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      const argv = raw.split('\0').filter((part) => part.length > 0);
      return argv.length > 0 ? argv : null;
    } catch { return null; }
  }
  // macOS / other POSIX without /proc: shell out to `ps`. (Codex
  // review #5 — Darwin builds need this path so the daemon verifier
  // can confirm cmdline carries the daemon-script path.) `ps -o command=`
  // joins argv with spaces and the boundaries are genuinely gone — tokenize
  // on whitespace; the matcher compensates with a progressive re-join
  // against known candidate paths, and an unprovable identity refuses
  // instead of cleaning (#1028).
  //
  // `ps -o comm=` is asked for in the same breath because it returns the
  // executable path on ONE line, spaces intact. Without that anchor a
  // packaged install whose path contains a space (`/Applications/wmux
  // 2.app/...`, the name macOS gives a second copy) shatters the EXECUTABLE
  // too, and the re-join then starts inside the executable's tail fragment
  // and can never reach the script — wmux stopped recognizing its own
  // daemon (#1132). Stripping the comm prefix restores `[exe, ...rest]`.
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf-8', timeout: 3000,
    }).trim();
    if (command.length === 0) return null;
    let comm = '';
    try {
      // Shorter budget than the command= probe on purpose: this call is an
      // optional refinement, and two 3s probes back to back would double the
      // worst-case synchronous block on the launch path.
      comm = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], {
        encoding: 'utf-8', timeout: 1000,
      }).trim();
    } catch { comm = ''; }
    return psArgvFromCommand(command, comm);
  } catch { return null; }
}

/**
 * Rebuild argv-shaped tokens from macOS `ps` output (#1132).
 *
 * `command=` is argv space-joined; `comm=` is argv[0] alone, whole. When the
 * line starts with that executable path, emit it as a SINGLE token and
 * tokenize only what follows, so the matcher's progressive re-join begins at
 * the real entry position instead of inside a fragment of the executable.
 * When comm is missing or is not the line's prefix (empty output, a process
 * that rewrote argv[0]), fall back to plain whitespace tokenization — the
 * historical behavior, which is refuse-safe.
 *
 * The strip is also rejected when what follows is neither an absolute path
 * nor a flag: a platform whose `comm` is TRUNCATED can end mid-path and still
 * pass the prefix test (`/Applications/wmux` against `/Applications/wmux
 * 2.app/...`), which would cut at the wrong boundary. macOS returns comm
 * whole, so the real spawn shape — an absolute script path, optionally behind
 * runtime flags — always survives this check.
 *
 * Exported for tests only.
 */
export function psArgvFromCommand(command: string, comm: string): string[] | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;
  if (comm.length > 0 && (trimmed === comm || trimmed.startsWith(`${comm} `))) {
    const rest = trimmed.slice(comm.length).trim();
    if (rest.length === 0) return [comm];
    if (rest.startsWith('/') || rest.startsWith('-')) {
      return [comm, ...tokenizeCommandLine(rest)];
    }
  }
  return tokenizeCommandLine(trimmed);
}

/** Quote-aware split of a raw command line into argv-shaped tokens, so a
 * Windows path containing spaces (inside `"..."`) survives as one token
 * instead of fragmenting on its internal whitespace. */
function tokenizeCommandLine(cmdline: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmdline)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2]);
  }
  return tokens;
}

/**
 * Does this argv invoke one of wmux's daemon entry scripts? (#1025/#1028 redo)
 *
 * Decided from the ENTRY-SCRIPT POSITION, never from every token. The daemon
 * is spawned `<node|electron> <script>` (see spawnDaemon), so the entry
 * script is the first non-flag token after the executable. #1027's third
 * defect was any-token comparison: `vim /path/daemon-bundle/index.js`
 * carries our script path in argv and "verified" as the daemon.
 *
 * Two signals, strongest first:
 *
 * **Identity.** `scriptCandidates` are the exact paths THIS host would spawn
 * (`deps.resolveDaemonScriptCandidates()`). A match at the entry position is
 * proof, not a pattern. On platforms whose probe returns a space-joined line
 * (macOS `ps`), a path with spaces arrives shattered across tokens — so the
 * comparison progressively re-joins tokens from the entry position, letting
 * a known candidate still match exactly. (On Linux the probe preserves the
 * NUL-split argv and no re-join is ever needed; on Windows the CIM command
 * line is quoted and the tokenizer keeps spaced paths whole.)
 *
 * **Exclusive cross-host fallback (#1001).** A daemon spawned by the OTHER
 * host kind (Electron vs the headless CLI) runs a script this host's
 * candidate list cannot name. Every packaged install's entry script is
 * `.../daemon-bundle/index.js` (package.json `build:daemon` esbuild
 * outfile), so accept EXACTLY that shape — at the entry position only, with
 * exact segment equality. #1027's second defect was `startsWith`: it
 * accepted `daemon-bundler/…` and `daemon-bundle-backup/…`, which are other
 * programs' names, not a renamed wmux directory. A cross-host DEV daemon
 * (tsc layout, no bundle) is deliberately not covered: refusing degrades to
 * the respawn budget, while a generic `daemon/index.js` marker is the exact
 * false positive #1025 reproduced by execution.
 *
 * Callers that cannot supply candidates get the fallback alone — refusing
 * to kill degrades safely, a false-positive kill does not.
 *
 * Known limitation (#1132): the fallback inspects the entry token alone, so
 * a CROSS-HOST daemon installed under a path containing a space still fails
 * to prove its identity on macOS — the script fragments and no candidate is
 * available to re-join it against. Widening the fallback to re-joined spans
 * would re-admit #1027's third defect (`node innocent.js <our path>`), and
 * an unproven identity refuses rather than kills, so the limitation is
 * accepted. The identity branch — the common case, same host — is fixed by
 * the comm anchor in `psArgvFromCommand`.
 */
export function argvIdentifiesDaemonScript(argv: string[], scriptCandidates: string[]): boolean {
  // Windows path comparison is case-insensitive; POSIX is not, and folding
  // case there would accept a genuinely different file.
  const normalize = (raw: string): string => {
    const slashed = raw.replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };

  let entryIdx = -1;
  for (let i = 1; i < argv.length; i++) {
    if (!argv[i].startsWith('-')) { entryIdx = i; break; }
  }
  if (entryIdx === -1) return false;

  if (scriptCandidates.length > 0) {
    const wanted = new Set(scriptCandidates.map(normalize));
    let joined = '';
    for (let k = entryIdx; k < argv.length; k++) {
      joined = joined.length === 0 ? argv[k] : `${joined} ${argv[k]}`;
      if (wanted.has(normalize(joined))) return true;
    }
  }

  const segments = normalize(argv[entryIdx]).split('/').filter(Boolean);
  return (
    segments.length >= 2 &&
    segments[segments.length - 2] === 'daemon-bundle' &&
    segments[segments.length - 1] === 'index.js'
  );
}

export interface DaemonPingResult extends DaemonCompatPong {
  status?: string;
  pid?: number;
  uptime?: number;
  sessions?: number;
  eventLoopLagMs?: number;
  // B′ auto-replace additives. A pre-B′ daemon omits both; a B′ daemon always
  // sends spawnedByVersion (sentinel 'unknown' when its spawn env was bare).
  spawnedByVersion?: string;
  channelsEpoch?: number;
  /** It can give its panes to the next daemon (daemon.handOver). A daemon that predates that omits it. */
  handsOverPanes?: boolean;
}

/**
 * Send `daemon.ping` and return the daemon's reported result (which carries
 * `pid` since the Step ③ follow-up), or `null` on timeout / error / refusal.
 * `pingDaemon` is the boolean wrapper most callers use; the reconnect path
 * uses the result's `pid` to restore daemon.pid.
 */
function daemonPing(pipeName: string, token: string, timeoutMs = 3000): Promise<DaemonPingResult | null> {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName);
    let settled = false;
    const finish = (value: DaemonPingResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();

    socket.on('connect', () => {
      const id = crypto.randomUUID();
      socket.write(JSON.stringify({ id, method: 'daemon.ping', params: {}, token }) + '\n');
    });

    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const resp = JSON.parse(line.trim());
          if (resp.ok || (resp.result && resp.result.status === 'ok')) {
            finish((resp.result as DaemonPingResult) ?? { status: 'ok' });
            return;
          }
        } catch { /* not a complete/valid JSON ping line yet — keep buffering */ }
      }
    });

    socket.on('error', () => finish(null));
  });
}

function pingDaemon(pipeName: string, token: string, timeoutMs = 3000): Promise<boolean> {
  return daemonPing(pipeName, token, timeoutMs).then((r) => r !== null);
}

/**
 * Escalating re-ping. After the two short startup pings (250+250 ms) fail,
 * give a busy-but-alive daemon a longer budget before treating it as wedged
 * and SIGKILLing it — which would destroy the sessions the user chose to keep
 * (split-brain Defect 2). Injectable (`ping`/`sleep` passed in) so the
 * reuse-vs-kill decision is unit-testable without a live daemon. Returns true
 * as soon as any escalated ping succeeds (→ reuse, do not kill); stops at the
 * first success.
 */
export async function tryEscalatedReping(
  ping: (timeoutMs: number) => Promise<boolean>,
  timeouts: number[],
  backoffMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  for (const timeoutMs of timeouts) {
    await sleep(backoffMs);
    if (await ping(timeoutMs)) return true;
  }
  return false;
}

/**
 * Issue #546 — parse the daemon's boot-progress marker (`daemon-booting`,
 * written by the launcher right after spawn and again by the daemon's
 * acquireLock(); see claimSpawnedDaemonFiles). True only when it names EXACTLY the
 * PID we already verified as a live wmux daemon. Missing / unparseable / a
 * different PID all read false.
 *
 * PID equality is the whole safety argument: the caller reaches this only after
 * image+cmdline verification of `expectedPid`, so a marker naming that PID
 * cannot be a crashed predecessor's leftover (that marker would name a dead
 * PID, and a dead PID never gets here).
 */
export function parseBootMarker(raw: string | null, expectedPid: number): boolean {
  if (raw === null) return false;
  const parsed = parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed === expectedPid;
}

/** Poll cadence while waiting out a cold-recovering daemon (#546). */
export const BOOT_WAIT_POLL_MS = 500;

export type RecoveringWaitOutcome =
  /** A ping answered — the daemon finished booting. Reuse it, do not kill. */
  | 'alive'
  /** The marker no longer names our PID: the daemon either just became ready
   *  (it unlinks the marker right after writing its pipe file) or it died.
   *  Caller runs one final escalated re-ping to tell those apart. */
  | 'gone'
  /** Still marked as booting past the ceiling — treat as genuinely hung. */
  | 'ceiling';

export interface RecoveringWaitDeps {
  ping: (timeoutMs: number) => Promise<boolean>;
  readMarker: () => string | null;
  expectedPid: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  ceilingMs: number;
  onWaiting?: (elapsedMs: number) => void;
}

/**
 * Issue #546 — wait out a daemon that is alive and provably still booting,
 * instead of SIGKILLing it for failing a ping.
 *
 * The daemon writes `daemon.pid` at lock acquisition but its `daemon-pipe` file
 * only after `recoverSessions` completes (~19-23 s for 30-35 sessions). In that
 * window it cannot answer any ping. The reuse path used to grant it
 * `tryEscalatedReping` (~1.9 s) and then kill it, which restarts the same
 * recovery and can thrash the respawn budget into local mode with duplicate
 * sessions — the #537 symptom. #543 fixed only the spawn path, which proves
 * progress via `isChildAlive`; the reuse path has no child handle, so it reads
 * the marker instead.
 *
 *   ping ok ─────────────────────────────────► 'alive'  (reuse, no kill)
 *   marker still ours ──► sleep 500ms ──► loop
 *   marker gone/other ──────────────────────► 'gone'    (caller re-pings once)
 *   elapsed > ceiling ──────────────────────► 'ceiling' (fall through to kill)
 *
 * Ping is checked BEFORE the marker each iteration so the daemon becoming ready
 * mid-wait resolves as 'alive' rather than racing its own marker deletion.
 *
 * Every effect is injected (`ping` / `readMarker` / `sleep` / `now`), the same
 * seam `tryEscalatedReping` uses, so the decision is unit-testable with no live
 * daemon and no real clock.
 */
export async function waitOutRecoveringDaemon(
  deps: RecoveringWaitDeps,
): Promise<RecoveringWaitOutcome> {
  const start = deps.now();
  let notified = false;
  for (;;) {
    if (await deps.ping(1000)) return 'alive';
    if (!parseBootMarker(deps.readMarker(), deps.expectedPid)) return 'gone';
    const elapsed = deps.now() - start;
    if (elapsed >= deps.ceilingMs) return 'ceiling';
    if (!notified) {
      notified = true;
      deps.onWaiting?.(elapsed);
    }
    await deps.sleep(BOOT_WAIT_POLL_MS);
  }
}

/**
 * Recovery decision shared by the two "process probe was blocked" branches of
 * ensureDaemon — image-lookup-failure and command-line-lookup-failure. On
 * fleets running aggressive anti-virus, tasklist.exe / PowerShell
 * Get-CimInstance can be silently blocked and return null, so the launcher
 * cannot prove WHAT process owns the daemon PID.
 *
 * The old code went straight from a null probe to the recovery dialog. But a
 * daemon that ANSWERS A PING is provably alive regardless of what an AV-blocked
 * process probe reports — so, exactly like the verified branch already does
 * before its SIGKILL, give the busy-but-alive daemon the SAME cheap, decisive
 * escalated re-ping FIRST. A missed two-shot startup ping under ~13 concurrent
 * sessions is a busy event loop, not a dead daemon. Only if the escalated
 * re-ping ALSO fails (or there is no auth token to ping with) do we fall
 * through to the dialog.
 *
 * Injectable (`reping`/`sleep`/`askUser` passed in) so the reuse-before-dialog
 * ordering is unit-testable without a live daemon or an Electron dialog — the
 * same seam `tryEscalatedReping` already uses.
 *
 * Returns:
 *   'reuse'   — an escalated ping answered; reuse the existing daemon (no
 *               dialog, no kill).
 *   'recover' — re-ping failed (or no token) AND the user approved cleanup.
 *   'refuse'  — re-ping failed (or no token) AND the user declined (or the
 *               dialog was suppressed); the caller re-throws the legacy error.
 *   'gone'    — the process exited meanwhile (`exited`, asked before the
 *               dialog and after a decline, #2774): a dead daemon, cleaned
 *               up like any stale one.
 */
export async function recoverFromBlockedProbe(deps: {
  token: string;
  reping: (timeoutMs: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  askUser: () => Promise<boolean>;
  exited?: () => boolean;
}): Promise<'reuse' | 'recover' | 'refuse' | 'gone'> {
  if (deps.token) {
    // Same [500, 1000] budget / 200 ms backoff the verified branch uses.
    const alive = await tryEscalatedReping(deps.reping, [500, 1000], 200, deps.sleep);
    if (alive) return 'reuse';
  }
  if (deps.exited?.()) return 'gone';
  if (await deps.askUser()) return 'recover';
  return deps.exited?.() ? 'gone' : 'refuse';
}

/**
 * Poll cadence for the freshly-spawned daemon readiness loop.
 *
 * The daemon typically writes its pipe file and answers its first ping
 * within a few hundred ms on a warm machine, so the old fixed 200 ms
 * interval quantized that wait by +0–200 ms (~+100 ms median, visible in
 * the daemon-spawned → daemon-first-ping-ok boot-trace span). Poll densely
 * (40 ms) for the first 2 s to catch the common fast path with minimal
 * latency, then back off to the original 200 ms for the long tail
 * (Defender cold-scan, ConPTY cold-init) where poll resolution no longer
 * matters and cheap-but-nonzero pipe probes shouldn't pile onto a machine
 * that is already struggling.
 */
export function nextPollDelayMs(elapsedMs: number): number {
  return elapsedMs < 2_000 ? 40 : 200;
}

/**
 * Issue #537 — absolute wall-clock ceiling for waiting on a freshly-spawned
 * daemon that is alive but still cold-recovering (no pipe file yet). Sized for
 * the worst realistic recovery: the cap is MAX_RECOVER_SESSIONS (40) ConPTY
 * spawns, measured ~0.9 s each (~36 s), with margin for ConPTY-87 retry bursts
 * and Defender cold-scan. A boot still alive but silent past this is treated as
 * genuinely hung → reject → the app falls back to local mode (old behavior),
 * rather than hanging forever. Only applies while `isChildAlive` reports alive.
 */
export const DAEMON_READY_HARD_CEILING_MS = 90_000;

/**
 * The launcher would not start a daemon over a pid it could not verify, and
 * the user declined the recovery dialog (or there was no dialog to show).
 * Starting again would only ask the same question again.
 */
export class DaemonStartRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonStartRefusedError';
  }
}

export interface DaemonReadinessPollOptions {
  budgetMs: number;
  readPipeName: () => string | null;
  readToken: () => string | null;
  ping: (pipeName: string, token: string) => Promise<boolean>;
  onPipeFileSeen?: () => void;
  onPingOk?: () => void;
  /**
   * Issue #537 — the spawned daemon writes daemon.pid at acquireLock (boot
   * start) but its daemon-pipe file only AFTER `recoverSessions` finishes, and
   * cold-recovering a large session set is slow: measured ~23 s for 30 ConPTY
   * sessions, well past `budgetMs`. Rejecting at `budgetMs` there declares a
   * live, hard-working daemon "not responding" → ensureDaemon throws →
   * replacement dead-ends → the renderer falls to local mode and every pane
   * self-creates (duplicate agent sessions, the reported symptom).
   *
   * When provided, this reports whether the child we spawned is still alive. A
   * live child that hasn't written its pipe file yet is, by construction, still
   * in its boot/recovery path (acquireLock → config → recoverSessions are the
   * only steps before the pipe file), NOT wedged — so we keep waiting past
   * `budgetMs`, up to `hardCeilingMs`, instead of abandoning it. Absent →
   * behavior is exactly the old flat-`budgetMs` give-up (callers/tests that
   * don't spawn a child, e.g. the reuse path, are unaffected).
   */
  isChildAlive?: () => boolean;
  /**
   * Absolute wall-clock cap for the `isChildAlive` extension. Only meaningful
   * with `isChildAlive`; without it the effective ceiling stays `budgetMs`.
   * Bounds a genuinely-hung-but-alive boot so the app still falls back to local
   * mode eventually rather than hanging forever. Fired-once `onSlowStart`
   * surfaces that we crossed `budgetMs` while the child was still alive.
   */
  hardCeilingMs?: number;
  /** Fired once, the first time the wait is extended past `budgetMs` because
   *  the spawned child is still alive (recovery in progress). */
  onSlowStart?: () => void;
}

/**
 * Wait for a freshly-spawned daemon to become reachable: pipe-name file
 * written → auth token readable → first ping answered.
 *
 * Self-scheduling timeout chain (not setInterval): each check runs to
 * completion — including the up-to-2 s ping — before the next one is
 * scheduled, so checks can never overlap and the old `pinging` in-flight
 * guard is structural now. The budget is wall-clock from poll start rather
 * than an attempt count because the cadence is adaptive (nextPollDelayMs).
 *
 * The pipe-file gate is preserved from the original loop: pinging before
 * the daemon writes its pipe name would connect to a zombie Windows named
 * pipe left by a crashed predecessor and burn 1 s timeouts.
 *
 * `cancel(err)` settles the poll with `err` (used when the child exits
 * with DAEMON_EXIT_ALREADY_RUNNING mid-poll); a ping already in flight is
 * discarded on return.
 */
export function pollDaemonReady(
  opts: DaemonReadinessPollOptions,
): { promise: Promise<void>; cancel: (err: Error) => void } {
  let settled = false;
  let timer: NodeJS.Timeout | null = null;
  let pipeFileSeen = false;
  let resolveFn!: () => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  const start = Date.now();
  // Issue #537 — the base `budgetMs` is the fast-path expectation; the
  // effective ceiling extends to `hardCeilingMs` while the spawned child is
  // provably alive (cold recovery). Without `isChildAlive` the ceiling stays
  // `budgetMs`, preserving the old flat give-up.
  const hardCeilingMs = opts.isChildAlive
    ? Math.max(opts.budgetMs, opts.hardCeilingMs ?? opts.budgetMs)
    : opts.budgetMs;
  const elapsedLabel = (): string => `${Math.round((Date.now() - start) / 1000)} seconds`;
  let slowStartFired = false;

  const finish = (fn: () => void): void => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    fn();
  };

  const schedule = (): void => {
    if (settled) return;
    timer = setTimeout(() => {
      void check();
    }, nextPollDelayMs(Date.now() - start));
  };

  // Give up when we hit the hard ceiling, OR when we pass the base budget and
  // the child is not provably alive (dead, or no liveness signal supplied).
  // While the child is alive past the base budget it is still recovering —
  // keep waiting. `child died` is surfaced fast by spawnDaemon's exit handler
  // (cancel), so this predicate only tops out at the ceiling in practice.
  const overBudget = (): boolean => {
    const elapsed = Date.now() - start;
    if (elapsed >= hardCeilingMs) return true;
    if (elapsed < opts.budgetMs) return false;
    const childAlive = opts.isChildAlive ? opts.isChildAlive() : false;
    if (childAlive && !slowStartFired) {
      slowStartFired = true;
      opts.onSlowStart?.();
    }
    return !childAlive;
  };

  const check = async (): Promise<void> => {
    if (settled) return;

    // Wait for daemon to write its pipe name file before attempting ping
    const pipeName = opts.readPipeName();
    if (!pipeName) {
      if (overBudget()) {
        finish(() => rejectFn(new Error(`Daemon spawned but pipe name file not created after ${elapsedLabel()}`)));
      } else {
        schedule();
      }
      return;
    }
    if (!pipeFileSeen) {
      pipeFileSeen = true;
      opts.onPipeFileSeen?.();
    }

    const token = opts.readToken();
    if (!token) {
      if (overBudget()) {
        finish(() => rejectFn(new Error(`Daemon spawned but auth token not found after ${elapsedLabel()}`)));
      } else {
        schedule();
      }
      return;
    }

    // Defensive: the real pingDaemon never rejects (errors resolve false),
    // but the injected contract only promises Promise<boolean> — treat a
    // rejection as a failed ping instead of leaking an unhandled rejection
    // out of the void-returning chain.
    let alive: boolean;
    try {
      alive = await opts.ping(pipeName, token);
    } catch {
      alive = false;
    }
    if (settled) return; // cancelled while the ping was in flight

    if (alive) {
      opts.onPingOk?.();
      finish(() => resolveFn());
      return;
    }

    // Budget is evaluated after the ping returns, so a ping started just
    // inside the budget can settle up to one ping-timeout past it — same
    // property as the old attempt-count loop, intentional.
    if (overBudget()) {
      finish(() => rejectFn(new Error(`Daemon spawned but not responding after ${elapsedLabel()}`)));
      return;
    }
    schedule();
  };

  // First check immediately rather than after one interval: on a warm
  // machine the pipe file can already exist within tens of ms of spawn,
  // and the old fixed setInterval burned a guaranteed 200 ms before even
  // looking.
  void check();

  return { promise, cancel: (err: Error) => finish(() => rejectFn(err)) };
}

function findNodePath(): string {
  // Prefer Electron's bundled node (via ELECTRON_RUN_AS_NODE) — it's a GUI
  // subsystem executable, so it won't flash a console window on Windows.
  // System node.exe is a console app and briefly shows a window even with
  // windowsHide: true.
  return process.execPath;
}

/**
 * V8 flags for the daemon process, ahead of its script. Bursts of short-lived
 * strings (an output flood) grow V8's young generation to its default maximum
 * and macOS keeps those pages in the process footprint long after the burst.
 * Capping the semi-space keeps ~50 MB off a background daemon after a flood,
 * with no drain-time loss. They go in argv, not NODE_OPTIONS, which every PTY
 * child would inherit; v8.setFlagsFromString at runtime does not resize it.
 */
export const DAEMON_V8_FLAGS: readonly string[] = ['--max-semi-space-size=8'];

/** The daemon's argv after the runtime binary: V8 flags, then the script. */
export function daemonProcessArgs(daemonScript: string): string[] {
  return [...DAEMON_V8_FLAGS, daemonScript];
}

/**
 * The daemon's stderr, in the wmux data dir. A native abort (a Rust panic or
 * a refused allocation in the terminal core) prints its one line to stderr
 * and ends the process before any JS log runs; with stderr ignored, that line
 * was lost. The file is appended to across daemons and rotated at spawn.
 */
export const DAEMON_STDERR_LOG = 'daemon-stderr.log';
/** Past this size the file moves to `<name>.1` (one kept) at the next spawn. */
export const DAEMON_STDERR_ROTATE_BYTES = 1024 * 1024;

type DaemonStderrFs = Pick<typeof fs, 'statSync' | 'renameSync' | 'openSync' | 'closeSync'>;

/**
 * Rotate `<wmuxDir>/daemon-stderr.log` to `.1` when it is past
 * DAEMON_STDERR_ROTATE_BYTES, and return its path; null when the size check
 * or the rename failed (the caller then keeps stderr off).
 */
export function rotateDaemonStderrLog(wmuxDir: string, fsImpl: DaemonStderrFs = fs): string | null {
  const file = path.join(wmuxDir, DAEMON_STDERR_LOG);
  try {
    const stat = fsImpl.statSync(file, { throwIfNoEntry: false });
    // Something else at that path (a directory): leave it alone.
    if (stat && !stat.isFile()) return null;
    if (stat && stat.size > DAEMON_STDERR_ROTATE_BYTES) fsImpl.renameSync(file, `${file}.1`);
    return file;
  } catch {
    return null;
  }
}

/**
 * The daemon's stderr for spawn: an append-mode descriptor on the rotated
 * file, which the caller closes right after spawn (the child holds its own),
 * or 'ignore' when the file could not be rotated or opened. Never throws: a
 * spawn never waits on, or fails because of, this file.
 */
export function openDaemonStderrLog(wmuxDir: string, fsImpl: DaemonStderrFs = fs): number | 'ignore' {
  const file = rotateDaemonStderrLog(wmuxDir, fsImpl);
  if (file === null) return 'ignore';
  try {
    return fsImpl.openSync(file, 'a', 0o600);
  } catch {
    return 'ignore';
  }
}

/**
 * The daemon's stderr for a launchd job: the rotated file's path, once it
 * was opened for append (and closed again) here, or undefined. launchd opens
 * StandardErrorPath itself before it runs the daemon, and a file it cannot
 * open (one that exists but is not writable) ends the job with 78 before the
 * daemon starts. Undefined keeps the job's stderr at /dev/null. Never throws.
 */
export function launchdDaemonStderrPath(wmuxDir: string, fsImpl: DaemonStderrFs = fs): string | undefined {
  const file = rotateDaemonStderrLog(wmuxDir, fsImpl);
  if (file === null) return undefined;
  let fd: number;
  try {
    fd = fsImpl.openSync(file, 'a', 0o600);
  } catch {
    return undefined;
  }
  try { fsImpl.closeSync(fd); } catch { /* opened is what launchd needs */ }
  return file;
}

/**
 * The spawn env with the daemon told whether its stderr is the rotated file
 * (DAEMON_STDERR_TO_FILE_ENV): its log sink then stops copying every console
 * line there, so the file holds only what bypasses the sink and stays small
 * between spawns. Without the file the flag is removed, never inherited.
 */
export function withDaemonStderrFlag(env: Record<string, string | undefined>, toFile: boolean): Record<string, string | undefined> {
  const next = { ...env };
  if (toFile) next[DAEMON_STDERR_TO_FILE_ENV] = '1';
  else delete next[DAEMON_STDERR_TO_FILE_ENV];
  return next;
}

/**
 * This app's daemon, for a running one to turn into (`daemon.handOver` on
 * macOS and Linux): what spawnDaemon would run, and the variables it sets.
 * The rest of the environment stays the running daemon's. Null when there is
 * no daemon script.
 */
export function nextDaemonInPlace(deps: Pick<DaemonLauncherDeps, 'resolveDaemonScriptCandidates' | 'isElectronHost' | 'resolveSpawnedByVersion' | 'appSpawned'>): { file: string; args: string[]; env: Record<string, string> } | null {
  const script = deps.resolveDaemonScriptCandidates().find((c) => fs.existsSync(c));
  if (!script) return null;
  return {
    file: findNodePath(),
    args: daemonProcessArgs(script),
    env: {
      [ENV_KEYS.SPAWNED_BY_VERSION]: deps.resolveSpawnedByVersion(),
      ...(deps.appSpawned === true ? { [ENV_KEYS.APP_SPAWNED_DAEMON]: '1' } : {}),
      ...(deps.isElectronHost() ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  };
}

/**
 * Waits for the daemon `pid` to have turned into the one `version` started.
 * True once it answers, or once it is gone and a new one may be started;
 * false when it does neither within the time any daemon start gets.
 */
export async function waitForDaemonInPlace(pid: number, version: string, opts: {
  timeoutMs?: number;
  ping?: () => Promise<DaemonPingResult | null>;
  liveness?: (pid: number) => ProcessLiveness;
} = {}): Promise<boolean> {
  const ping = opts.ping ?? (async () => {
    const pipe = readPipeNameFromFile(getWmuxDir());
    const token = readDaemonAuthToken();
    return pipe && token ? daemonPing(pipe, token, 2000) : null;
  });
  const by = Date.now() + (opts.timeoutMs ?? DAEMON_READY_HARD_CEILING_MS);
  while (Date.now() < by) {
    const pong = await ping();
    if (pong?.pid === pid && pong.spawnedByVersion === version) return true;
    if ((opts.liveness ?? checkProcessLiveness)(pid) === 'dead') return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function spawnDaemon(
  deps: DaemonLauncherDeps,
  staged: { script: string; nodePath: string; dir: string } | null,
): Promise<number> {
  deps.markBoot?.('daemon-spawn-start');
  return new Promise((resolve, reject) => {
    // Set once pollDaemonReady starts below. The 'error' handler needs this
    // to tear down the poll's pending timer on a failed spawn — without it,
    // the poll keeps its own setTimeout chain alive up to the 90 s hard
    // ceiling even though the caller was already rejected, holding a
    // one-shot CLI process open for no reason after it already printed the
    // error.
    // Must exist (as undefined) for the 'error' handler below to read,
    // before pollDaemonReady assigns it.
    // eslint-disable-next-line prefer-const
    let readiness: { promise: Promise<void>; cancel: (err: Error) => void } | undefined;
    const candidates = deps.resolveDaemonScriptCandidates();
    (deps.log ?? console.log)(`[launcher] Daemon script candidates:`, candidates);
    (deps.log ?? console.log)(`[launcher] Exists:`, candidates.map(c => fs.existsSync(c)));
    const daemonScript = staged?.script ?? candidates.find(c => fs.existsSync(c));
    if (!daemonScript) {
      reject(new Error(`Daemon script not found in: ${candidates.join(', ')}. Run 'npm run build:daemon' first.`));
      return;
    }

    const nodePath = staged?.nodePath ?? findNodePath();

    (deps.log ?? console.log)(`[launcher] Spawning daemon: ${[nodePath, ...daemonProcessArgs(daemonScript)].join(' ')}`);

    // Whether it runs from its own copy: read back in daemon.ping (daemonCompat.ts).
    const env = withOwnRuntimeFlag(process.env, staged !== null);
    if (deps.isElectronHost()) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    // Clear Electron-specific vars that interfere with plain Node
    delete env.ELECTRON_NO_ASAR;
    // B′ auto-replace: stamp the spawning app's version UNCONDITIONALLY —
    // `{...process.env}` above may carry an inherited value when this app
    // itself runs inside a daemon-spawned PTY (wmux-in-wmux dogfood), and an
    // inherited stale version would poison the staleness gate.
    env[ENV_KEYS.SPAWNED_BY_VERSION] = deps.resolveSpawnedByVersion();
    if (deps.appSpawned === true) env[ENV_KEYS.APP_SPAWNED_DAEMON] = '1';
    else delete env[ENV_KEYS.APP_SPAWNED_DAEMON];

    // Shared by both launch mechanisms once a process exists: readiness poll
    // plus fast-fail on an early exit.
    const watch = (proc: {
      pid: number;
      isAlive(): boolean;
      onExit(cb: (code: number | null) => void): void;
      dispose(): void;
    }) => {
      const wmuxDir = getWmuxDir();
      const warn = deps.warn ?? console.warn;
      if (!claimSpawnedDaemonFiles(wmuxDir, proc.pid, warn)) {
        warn(
          `[launcher] daemon.pid not written for PID ${proc.pid}: another pid file appeared after the stale cleanup, or the write failed`,
        );
      }
      deps.markBoot?.('daemon-spawned');
      (deps.log ?? console.log)(`[launcher] Daemon spawned with PID: ${proc.pid}`);
      // pid the ready ping came from (absent from a daemon older than Step ③).
      let responderPid: number | undefined;

      // Wait for daemon to be ready. Adaptive cadence + the pipe-file zombie
      // guard live in pollDaemonReady (extracted so the chain is unit-testable
      // with fake timers).
      readiness = pollDaemonReady({
        budgetMs: 15_000, // wall-clock 15 s fast-path expectation for a warm daemon
        // Issue #537 — extend the wait while THIS spawned child is still alive.
        // The daemon writes daemon.pid at boot start but its pipe file only after
        // `recoverSessions`, and cold-recovering a big session set runs long (~23 s
        // for 30 ConPTY sessions, and the recovery cap is 40). A live child that
        // hasn't produced its pipe file yet is recovering, not wedged — waiting is
        // correct, and it is what stops the replacement/respawn machinery from
        // declaring a dead-end and dropping every recovered session on the floor.
        // The ceiling still bounds a genuinely hung boot so the app can fall back.
        isChildAlive: proc.isAlive,
        hardCeilingMs: DAEMON_READY_HARD_CEILING_MS,
        onSlowStart: () => {
          deps.markBoot?.('daemon-recovery-slow');
          (deps.warn ?? console.warn)(
            `[launcher] daemon (PID ${proc.pid}) still booting past 15 s but alive — waiting up to ` +
              `${Math.round(DAEMON_READY_HARD_CEILING_MS / 1000)} s (large session recovery in progress)`,
          );
        },
        readPipeName: () => readPipeNameFromFile(getWmuxDir()),
        readToken: readDaemonAuthToken,
        ping: async (pipeName, token) => {
          const pong = await daemonPing(pipeName, token, 2000);
          responderPid = pong?.pid;
          return pong !== null;
        },
        onPipeFileSeen: () => deps.markBoot?.('daemon-pipe-file-seen'),
        onPingOk: () => deps.markBoot?.('daemon-first-ping-ok'),
      });
      const settled = readiness;
      settled.promise.then(
        () => {
          proc.dispose();
          // POSIX: another daemon answered (ours lost the lock and is exiting).
          // Report that one through the reconnect path, not our dead pid.
          if (process.platform !== 'win32' && typeof responderPid === 'number' && responderPid !== proc.pid) {
            reject(daemonStartupExitError(DAEMON_EXIT_ALREADY_RUNNING));
          } else {
            resolve(proc.pid);
          }
        },
        (err) => { proc.dispose(); reject(err); },
      );

      // A redundant second daemon (spawned over a daemon the launcher failed to
      // detect) yields the canonical pipe to the live owner and exits with
      // DAEMON_EXIT_ALREADY_RUNNING (split-brain Defect 3). Surface that as a
      // distinct error so ensureDaemon reconnects to the existing daemon instead
      // of treating it as a spawn failure. Any OTHER early exit means the boot
      // genuinely crashed — cancel the readiness poll immediately (Issue #537:
      // the poll now waits on child liveness, so without this a crash-exit would
      // otherwise idle out the whole hard ceiling instead of failing fast).
      // readiness.cancel routes through the poll's own settled-guard, so a
      // post-ready exit here is a harmless no-op.
      proc.onExit((code) => {
        releaseSpawnedDaemonFiles(wmuxDir, proc.pid);
        settled.cancel(daemonStartupExitError(code));
      });
    };

    const spawnDirect = () => {
      // stdin and stdout stay ignored; stderr goes to daemon-stderr.log.
      const stderr = openDaemonStderrLog(getWmuxDir());
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(nodePath, daemonProcessArgs(daemonScript), {
          detached: true,
          stdio: ['ignore', 'ignore', stderr],
          windowsHide: true,
          env: withDaemonStderrFlag(env, typeof stderr === 'number'),
          // An open working directory inside the install root would block its removal.
          ...(staged ? { cwd: staged.dir } : {}),
        });
      } finally {
        // The child has its own handle by now; this process keeps none open.
        if (typeof stderr === 'number') {
          try { fs.closeSync(stderr); } catch { /* already closed */ }
        }
      }

      // `spawn` reports failures asynchronously via 'error' (e.g. EMFILE,
      // EACCES). Without a listener that emission throws an uncaught exception,
      // bypassing the reject() contract every caller — including the headless
      // CLI's `runStart` — relies on to report a clean, non-crashing message.
      child.on('error', (err) => {
        const spawnErr = new Error(`Failed to spawn daemon: ${err instanceof Error ? err.message : String(err)}`);
        // Route through the poll's own cancel once it exists so its timer is
        // cleared; before that, nothing has started yet and a direct reject
        // is correct (and `readiness.promise.then(_, reject)` below would
        // otherwise double-reject the same already-settled promise, which is
        // harmless but pointless).
        if (readiness) readiness.cancel(spawnErr);
        else reject(spawnErr);
      });

      child.unref();

      if (!child.pid) {
        reject(new Error('Failed to spawn daemon — no PID'));
        return;
      }

      // Its exit code, for main's log line when it dies (daemonExitWatch.ts).
      const spawnedPid = child.pid;
      trackSpawnedDaemon(spawnedPid);
      child.on('exit', (code, signal) => settleSpawnedDaemon(spawnedPid, code, signal));

      watch({
        pid: child.pid,
        isAlive: () => child.exitCode === null,
        onExit: (cb) => { child.on('exit', (code) => cb(code)); },
        dispose: () => { /* nothing to stop for a direct child */ },
      });
    };

    if (shouldLaunchDaemonViaLaunchd(deps)) {
      // macOS: a launchd job is not a LaunchServices subordinate of this app,
      // so quitting the app no longer SIGTERMs the daemon. See launchdDaemonJob.ts.
      const log = deps.log ?? console.log;
      // launchd opens it for append itself; rotated here, as for spawnDirect,
      // and opened once so a file launchd could not open is never named.
      const stderrPath = launchdDaemonStderrPath(getWmuxDir());
      startDaemonViaLaunchd(
        {
          baseLabel: launchdBaseLabel(dataSuffix()),
          plistDir: path.join(getWmuxDir(), 'launchd'),
          programArguments: [nodePath, ...daemonProcessArgs(daemonScript)],
          env: withDaemonStderrFlag(env, stderrPath !== undefined),
          stderrPath,
        },
        defaultLaunchdRuntime(log),
      ).then(
        (job) => {
          if (job.pid === null) {
            job.onExit((code) => reject(daemonStartupExitError(code)));
            return;
          }
          const pid = job.pid;
          watch({ pid, isAlive: job.isAlive, onExit: job.onExit, dispose: job.dispose });
        },
        (err) => {
          if (err instanceof LaunchdUnavailableError) {
            (deps.warn ?? console.warn)(
              `[launcher] launchd launch unavailable (${err.message}) — falling back to a detached spawn; ` +
                'this daemon will not survive quitting the app',
            );
            spawnDirect();
          } else {
            reject(err);
          }
        },
      );
    } else {
      spawnDirect();
    }
  });
}

/**
 * Record a just-spawned daemon in `daemon.pid` and `daemon-booting` before it
 * can do so itself. The daemon writes both at acquireLock(), which runs only
 * after its bundle has loaded (0.4-1.6 s measured on Windows). Until then a
 * live, booting daemon had no pid file: a second starter judged "no daemon",
 * cleaned the files and spawned another, and the full-shutdown backstop
 * (killDaemonByPidFile) found nothing to kill.
 *
 * With both files naming the child, a second starter reaches the verified
 * branch of ensureDaemon and waits the boot out (#546) instead of spawning or
 * killing, and the backstop finds the pid. The daemon's acquireLock() never
 * reads daemon.pid; holding the lock, it overwrites both with its own pid.
 *
 * daemon.pid is created exclusively and atomically (no reader sees it empty),
 * and one that already exists is never replaced: after our stale cleanup it was
 * written by the daemon itself or by another starter's child. (Replacing a
 * "provably stale" one would need seconds of tasklist/CIM probes between the
 * read and the write, during which a live daemon can write its own file, and
 * the replace would hide it.) The marker is written only when we created the
 * pid file, so the daemon had not reached acquireLock and cannot have booted
 * and dropped the marker yet. Pid first: a reader that finds the pid without
 * the marker is microseconds early, and reads the marker only after ~1 s of
 * failed pings.
 *
 * PID reuse: a child that dies during boot has both files removed by its
 * exit handler (releaseSpawnedDaemonFiles); if this launcher is gone too, they
 * name a dead pid, the state a crashed daemon leaves. Every reader proves daemon
 * identity from the command line before reuse, wait or kill, and the marker is
 * only consulted after that proof (parseBootMarker).
 *
 * Best effort: returns whether the pid file names `pid`, never throws.
 */
export function claimSpawnedDaemonFiles(wmuxDir: string, pid: number, warn: (msg: string) => void = console.warn): boolean {
  const pidFile = path.join(wmuxDir, 'daemon.pid');
  const value = String(pid);
  if (!createFileExclusive(pidFile, value, warn)) {
    // A launchd job's pid is known only after launchctl reports it, by which
    // time the daemon may have written both files itself.
    try { return fs.readFileSync(pidFile, 'utf-8').trim() === value; } catch { return false; }
  }
  replaceFileAtomic(path.join(wmuxDir, 'daemon-booting'), value, warn);
  return true;
}

/**
 * Drop the files claimSpawnedDaemonFiles wrote once their daemon has exited, so
 * a child that died during boot does not leave a pid that a later, unrelated
 * process can reuse, nor a marker a second starter would wait on. Only files
 * still naming `pid` are removed: a child that lost daemon.lock exits after
 * reading the winner's pid from it, and the winner writes daemon.pid and the
 * marker in the same synchronous step as the lock, so by then they name it.
 */
function releaseSpawnedDaemonFiles(wmuxDir: string, pid: number): void {
  unlinkIfContent(path.join(wmuxDir, 'daemon-booting'), String(pid));
  unlinkIfContent(path.join(wmuxDir, 'daemon.pid'), String(pid));
}

/** How a daemon this process spawned ended: Node's child 'exit' arguments. */
export interface SpawnedDaemonExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

type SpawnedDaemonRecord = { exit: SpawnedDaemonExit | null; listeners: Array<(exit: SpawnedDaemonExit) => void> };

/** Daemons spawned directly by this process, by pid. Only the latest few are kept. */
const spawnedDaemons = new Map<number, SpawnedDaemonRecord>();
const SPAWNED_DAEMONS_KEPT = 8;

function trackSpawnedDaemon(pid: number): void {
  spawnedDaemons.delete(pid);
  spawnedDaemons.set(pid, { exit: null, listeners: [] });
  for (const oldest of spawnedDaemons.keys()) {
    if (spawnedDaemons.size <= SPAWNED_DAEMONS_KEPT) break;
    spawnedDaemons.delete(oldest);
  }
}

function settleSpawnedDaemon(pid: number, code: number | null, signal: NodeJS.Signals | null): void {
  const record = spawnedDaemons.get(pid);
  if (!record || record.exit) return;
  record.exit = { code, signal };
  const listeners = record.listeners;
  record.listeners = [];
  for (const cb of listeners) {
    try { cb(record.exit); } catch { /* one listener must not starve the others */ }
  }
}

/**
 * Call `cb` once with how the daemon `pid` ended, if this process spawned it
 * directly (at once when it already has). Returns null for a daemon this
 * process did not spawn — one it found running, or one launchd started — and
 * otherwise a function that drops `cb`.
 *
 * `liveOnly` is for a daemon found running rather than just spawned: only a
 * child still running can be the process behind that pid. A record that
 * already ended belongs to an earlier process whose pid was reused.
 */
export function onSpawnedDaemonExit(
  pid: number,
  cb: (exit: SpawnedDaemonExit) => void,
  liveOnly = false,
): (() => void) | null {
  const record = spawnedDaemons.get(pid);
  if (!record) return null;
  if (record.exit && liveOnly) return null;
  if (record.exit) {
    cb(record.exit);
    return () => { /* already delivered */ };
  }
  record.listeners.push(cb);
  return () => { record.listeners = record.listeners.filter((l) => l !== cb); };
}

/** Test seam: record a spawned daemon, and settle it. */
export const spawnedDaemonRegistryForTest = { track: trackSpawnedDaemon, settle: settleSpawnedDaemon, clear: () => spawnedDaemons.clear() };

/** The error an exit before readiness maps to — see the watch() exit hook. */
function daemonStartupExitError(code: number | null): Error {
  if (code === DAEMON_EXIT_ALREADY_RUNNING) {
    const e = new Error(
      'daemon yielded: another daemon already owns the canonical control pipe',
    ) as NodeJS.ErrnoException;
    e.code = 'EDAEMON_ALREADY_RUNNING';
    return e;
  }
  return new Error(`Daemon process exited during startup (code ${code ?? 'null'}) before becoming ready`);
}

/**
 * Launch strategy: a launchd job on macOS when the host opted in, a detached
 * child everywhere else (Windows/Linux unchanged).
 */
export function shouldLaunchDaemonViaLaunchd(
  deps: Pick<DaemonLauncherDeps, 'launchViaLaunchdOnDarwin'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin' && deps.launchViaLaunchdOnDarwin === true;
}

function readPipeNameFromFile(wmuxDir: string): string | null {
  try {
    return fs.readFileSync(path.join(wmuxDir, 'daemon-pipe'), 'utf-8').trim();
  } catch {
    return null;
  }
}

/**
 * Issue #545 — is the daemon control pipe gone (nothing listening)?
 *
 * Second, `tasklist`-independent proof that a shutdown ran to completion, for
 * the B′ replacement death poll. On a box where tasklist is slow or AV-blocked,
 * `checkProcessLiveness` can only ever return `unknown` (never `dead`, by
 * design), so the poll burns its whole 5 s budget and dead-ends even though the
 * daemon exited cleanly ~10 ms after its ack.
 *
 * Fail-closed on purpose: only an authoritative "nothing is listening"
 * (ENOENT / ECONNREFUSED) returns true. A successful connect means a server is
 * still there, and a TIMEOUT means we learned nothing — both report false, so a
 * flaky probe can only cost us the old wait, never authorize a bad spawn.
 *
 * The socket is destroyed the instant it connects so this probe can never be
 * the connection that holds a dying pipe server open (the same hazard step 2's
 * `disconnectClient` exists to avoid).
 */
export function isDaemonPipeGone(timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const pipeName = readPipeNameFromFile(getWmuxDir()) || getDaemonPipeName();
    let settled = false;
    const finish = (gone: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(gone);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();

    const socket = net.connect(pipeName);
    socket.on('connect', () => finish(false));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'ENOENT' || err.code === 'ECONNREFUSED');
    });
  });
}

/** Issue #546 — raw read of the daemon's boot-progress marker. Absent file (the
 *  overwhelmingly common case: the daemon is past boot) reads as null. */
function readBootMarker(wmuxDir: string): string | null {
  try {
    return fs.readFileSync(path.join(wmuxDir, 'daemon-booting'), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * The pid named by daemon.lock or daemon.pid when it is a live process other
 * than `judgedPid` (the one ensureDaemon already dealt with) and other than
 * ourselves, and `isOwner` (when given) accepts it, else null. Such files
 * belong to a running or booting daemon, not a crashed one, and must not be
 * cleaned as stale.
 */
export function liveDaemonFileOwner(
  wmuxDir: string,
  judgedPid: number | null,
  isOwner?: (pid: number) => boolean,
): number | null {
  const checked = new Set<number>();
  for (const name of ['daemon.lock', 'daemon.pid']) {
    let pid: number;
    try {
      pid = parseInt(fs.readFileSync(path.join(wmuxDir, name), 'utf8').trim(), 10);
    } catch { continue; }
    if (!(pid > 0) || pid === judgedPid || pid === process.pid || checked.has(pid)) continue;
    checked.add(pid);
    if (checkProcessLiveness(pid) !== 'dead' && (!isOwner || isOwner(pid))) return pid;
  }
  return null;
}

/**
 * Which live file owners keep the stale cleanup from running. POSIX: any live
 * one (starters are serialized by the launcher lock, so this only meets a
 * daemon whose pid file was lost). Windows has no launcher lock, so another
 * starter's daemon can appear between this starter's judgment and its cleanup
 * (tasklist alone can take seconds). There a live pid whose command line was
 * read and is not the daemon's does not keep the files: Windows reuses pids
 * quickly, and such a pid left by a crash must not block the cleanup or raise
 * the recovery dialog. An unreadable command line (AV blocking CIM) keeps them,
 * as everywhere else the launcher cannot verify: the identity check after the
 * recursion then decides.
 */
export function staleCleanupOwnerFilter(
  platform: NodeJS.Platform,
  scriptCandidates: string[],
): ((pid: number) => boolean) | undefined {
  if (platform !== 'win32') return undefined;
  return (pid) => {
    const argv = getProcessArgv(pid);
    return argv === null || argvIdentifiesDaemonScript(argv, scriptCandidates);
  };
}

/** Longest a launcher holds its lock: it may wait out a recovering daemon,
 *  then spawn and wait for readiness — each up to DAEMON_READY_HARD_CEILING_MS.
 *  An older lock is taken over; waiters give up a little later. */
const LAUNCHER_LOCK_HOLD_MS = 2 * DAEMON_READY_HARD_CEILING_MS + 60_000;

export async function ensureDaemon(deps: DaemonLauncherDeps): Promise<DaemonInfo> {
  if (process.platform === 'win32') return ensureDaemonUnlocked(deps);
  // POSIX: one launcher at a time per data dir (app start, respawn, `wmux
  // daemon start`). A second starter then finds the first one's daemon and
  // reuses it, instead of cleaning its lock/pid files as stale and starting a
  // second daemon that rebinds the socket and strands the first.
  const wmuxDir = getWmuxDir();
  fs.mkdirSync(wmuxDir, { recursive: true, mode: 0o700 });
  return withDaemonStartLock(
    path.join(wmuxDir, 'launcher'),
    defaultLaunchdRuntime(deps.log ?? console.log),
    () => ensureDaemonUnlocked(deps),
    LAUNCHER_LOCK_HOLD_MS + 10_000,
    LAUNCHER_LOCK_HOLD_MS,
  );
}

/** Test seam: ensureDaemon without the POSIX launcher lock, i.e. the path every
 *  Windows starter runs, so two unlocked starters can be raced on any OS. */
export function ensureDaemonUnlockedForTest(deps: DaemonLauncherDeps): Promise<DaemonInfo> {
  return ensureDaemonUnlocked(deps);
}

async function ensureDaemonUnlocked(deps: DaemonLauncherDeps): Promise<DaemonInfo> {
  deps.markBoot?.('daemon-ensure-start');
  const wmuxDir = getWmuxDir();
  const pidFile = path.join(wmuxDir, 'daemon.pid');
  // A launcher that died between writing a launchd plist and deleting it
  // leaves the spawn env on disk; clear that on every entry, not only on the
  // next launchd start.
  if (shouldLaunchDaemonViaLaunchd(deps)) {
    sweepLeftoverDaemonPlists(launchdBaseLabel(dataSuffix()), path.join(wmuxDir, 'launchd'));
  }

  // 1. Check PID file
  let existingPid: number | null = null;
  try {
    const pidStr = fs.readFileSync(pidFile, 'utf8').trim();
    existingPid = parseInt(pidStr, 10);
  } catch { /* no readable daemon.pid file — fall through to the spawn path */ }

  // 2. If the PID is alive OR its liveness is unknown (a probe timeout must
  //    NOT be read as "dead" — Defect 1), enter the ping/reuse path. Only a
  //    confirmed-dead PID skips straight to spawn over a possibly-live daemon.
  const livenessOnBoot = existingPid ? checkProcessLiveness(existingPid) : null;
  // Boot-trace only (first-occurrence-wins): isolates the tasklist.exe cost
  // on machines where AV slows process probes. No-op on respawn re-entry.
  deps.markBoot?.('daemon-liveness-checked');
  if (existingPid && livenessOnBoot !== 'dead') {
    const token = readDaemonAuthToken();
    const pipeName = readPipeNameFromFile(wmuxDir) || getDaemonPipeName();

    if (token) {
      // Two-shot ping: a freshly spawned daemon can briefly miss the ping
      // window while its event loop is busy on startup (recovery loop on
      // big sessions.json, Defender realtime scan on cold ASAR, ConPTY
      // cold-init). 250 ms between attempts is comfortably above observed
      // worst-case startup hiccups but well below the 15-second spawn
      // budget — so the retry doesn't push us into the verification
      // throw-or-kill branch for what is actually a transient stall.
      let alive = await pingDaemon(pipeName, token);
      if (!alive) {
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        alive = await pingDaemon(pipeName, token);
      }
      if (alive) {
        deps.markBoot?.('daemon-reused');
        (deps.log ?? console.log)(`[launcher] Daemon already running (PID: ${existingPid})`);
        return { pid: existingPid, authToken: token, pipeName, spawned: false };
      }
    }

    // PID is alive but we cannot talk to it: either the auth token is
    // missing or the daemon's event loop is wedged (the `DaemonRespawnController`
    // health-probe path lands here after `client.disconnectSync()`).
    //
    // Without terminating it first, the "clean stale files + spawn"
    // branch below would leave the original daemon process running,
    // still holding every PTY child it owns, while a second daemon
    // spawns and races for the same lock/pipe state.
    //
    // BUT — after a crash, daemon.pid may be stale and the OS may have
    // reused that PID for an unrelated user process (Chrome, an IDE,
    // an unrelated Electron app). Sending SIGKILL blindly would take
    // out whatever now owns the recycled PID. Verify the process image
    // matches a wmux host's executable before killing.
    //
    // `expectedImage` below is THIS CALLER's own image (Electron in dev, the
    // packaged exe in prod, or node/node.exe for the headless CLI, #1001) —
    // it is a fast pre-filter and a diagnostic label, NOT the authoritative
    // check. Since #1001, a daemon can be spawned by a DIFFERENT host than
    // the one now checking status (Electron spawned it, CLI reconnects, or
    // vice versa), so an image mismatch no longer proves the PID is a
    // stale-reuse victim — it only means "check the command line before
    // deciding," which the code below always does regardless of match.
    //
    // (Codex review #2/#3/#4 hardening sequence on the original issue
    // #54 fix.) Three categories the gate logic must distinguish:
    //
    //   (a) Verified-daemon → kill, then spawn. Safe because we know
    //       what we're killing.
    //   (b) Verified-stale-reuse (the PID is provably NOT our daemon —
    //       it's ourselves) → don't kill; the stale-files cleanup + spawn
    //       path below is safe because the actual daemon is gone. A mere
    //       cmdline mismatch is NOT proof since #1025's redo (#1028): an
    //       unprovable path can be our own daemon, so that case refuses /
    //       asks instead of cleaning.
    //   (c) Unverified-live (process is alive but we couldn't read its
    //       image or command line at all) → refuse to act. Spawning over
    //       an unverified live daemon would orphan its PTYs and produce
    //       duplicate sessions. Throw so the respawn controller surfaces
    //       the failure via its budget + IPC, instead of silently
    //       corrupting state.
    //
    // A daemon that was terminated just before this start can still pass the
    // liveness check and then vanish from the image / command-line lookups
    // (#2774). Dead now, it is not case (c): the stale cleanup below runs.
    // Asked again on every null lookup and before any dialog or refusal,
    // since the process can finish exiting during a lookup or the re-ping.
    const recordedPid = existingPid;
    const hasExited = (): boolean => {
      if (checkProcessLiveness(recordedPid) !== 'dead') return false;
      (deps.log ?? console.log)(`[launcher] daemon.pid=${recordedPid} names a process that has exited — treating it as stale`);
      return true;
    };
    const expectedImage = path.basename(process.execPath);
    if (existingPid === process.pid) {
      // (b) PID file points back at ourselves — the real daemon must be
      // gone (the OS recycled its PID into us). Safe to clean + spawn.
      (deps.warn ?? console.warn)(
        `[launcher] daemon.pid=${existingPid} equals current process pid — stale, cleaning + spawning fresh`,
      );
    } else if (hasExited()) {
      // Exited after the liveness check; nothing to verify or kill.
    } else {
      const imageName = getProcessImageName(existingPid);
      if (imageName === null && hasExited()) {
        // Exited during the image lookup.
      } else if (imageName === null) {
        // (c) Could not even read the image (AV blocked tasklist.exe / ps /
        // WMI). Before popping the recovery dialog, give the daemon the SAME
        // escalated re-ping the verified branch uses: a daemon that answers a
        // ping is alive regardless of what an AV-blocked process probe says.
        // Only when the re-ping ALSO fails do we ask the user. Refusing/asking
        // outright used to leave the user stranded (or worse, spawn a second
        // daemon over the live one) whenever AV blocked the probe.
        const outcome = await recoverFromBlockedProbe({
          token,
          reping: (timeoutMs) => pingDaemon(pipeName, token, timeoutMs),
          sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          exited: hasExited,
          askUser: () =>
            deps.askUserToRecoverFromStalePid({
              reason: `image lookup for PID ${existingPid} failed (anti-virus may be blocking tasklist.exe / ps / WMI)`,
              pid: existingPid,
              pidFile,
            }),
        });
        if (outcome === 'reuse') {
          (deps.log ?? console.log)(
            `[launcher] Daemon (PID ${existingPid}) answered escalated re-ping despite a blocked image lookup — reusing, no kill`,
          );
          return { pid: existingPid, authToken: token, pipeName, spawned: false };
        }
        if (outcome === 'refuse') {
          throw new DaemonStartRefusedError(
            `[launcher] daemon.pid=${existingPid} alive but image lookup failed; refusing to spawn over an unverified live process. Manually delete ${pidFile} if you have verified the daemon is gone (or in elevated PowerShell: taskkill /F /PID ${existingPid}).`,
          );
        }
        if (outcome === 'recover') {
          (deps.warn ?? console.warn)(
            `[launcher] user approved cleanup of unverified PID ${existingPid} (image lookup failed)`,
          );
        }
      } else {
        // Do NOT let an image-name mismatch alone decide "stale, someone
        // else's program": a genuine wmux daemon's image is whichever host
        // spawned it (this host's own Electron binary, OR node/node.exe if
        // the headless CLI spawned it, #1001) — and the process checking
        // status here can be a DIFFERENT host than the one that originally
        // spawned the daemon. Treating that cross-host mismatch as proof of
        // staleness would spawn a second daemon over a still-live one
        // (split-brain) without ever consulting the one signal that IS
        // host-independent: whether the command line invokes the daemon
        // script. So a mismatch here only downgrades confidence — cmdline is
        // still checked below rather than skipped.
        if (imageName.toLowerCase() !== expectedImage.toLowerCase()) {
          (deps.warn ?? console.warn)(
            `[launcher] PID ${existingPid} image "${imageName}" != this host's own "${expectedImage}" — ` +
              `could be a daemon spawned by a different host (Electron vs headless CLI); checking cmdline before deciding`,
          );
        }
        const argv = getProcessArgv(existingPid);
        if (argv === null && hasExited()) {
          // Exited during the command-line lookup.
        } else if (argv === null) {
          // (c) Lookup failed — same recovery dance as the image path, and the
          // same escalated re-ping FIRST. The image already matches wmux here,
          // so a daemon that answers a ping is almost certainly the real one:
          // an AV-blocked Get-CimInstance must not be allowed to trigger a
          // spawn-over-live-daemon. Only when the re-ping ALSO fails do we ask
          // the user; cancel stays the legacy throw.
          const outcome = await recoverFromBlockedProbe({
            token,
            reping: (timeoutMs) => pingDaemon(pipeName, token, timeoutMs),
            sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
            exited: hasExited,
            askUser: () =>
              deps.askUserToRecoverFromStalePid({
                reason: `command-line lookup for PID ${existingPid} (image "${imageName}") failed (anti-virus may be blocking PowerShell / Get-CimInstance)`,
                pid: existingPid,
                pidFile,
              }),
          });
          if (outcome === 'reuse') {
            (deps.log ?? console.log)(
              `[launcher] Daemon (PID ${existingPid}) answered escalated re-ping despite a blocked command-line lookup — reusing, no kill`,
            );
            return { pid: existingPid, authToken: token, pipeName, spawned: false };
          }
          if (outcome === 'refuse') {
            throw new DaemonStartRefusedError(
              `[launcher] daemon.pid=${existingPid} alive (image "${imageName}" matches wmux) but command-line lookup failed; refusing to spawn over an unverified live process. Manually delete ${pidFile} if you have verified the daemon is gone (or in elevated PowerShell: taskkill /F /PID ${existingPid}).`,
            );
          }
          if (outcome === 'recover') {
            (deps.warn ?? console.warn)(
              `[launcher] user approved cleanup of unverified PID ${existingPid} (cmdline lookup failed)`,
            );
          }
        } else {
          // #1028: a resolver throw must degrade to "no candidates" (the
          // exact-shape fallback alone), never crash the launcher — #1027
          // called it outside every try/catch.
          let scriptCandidates: string[] = [];
          try { scriptCandidates = deps.resolveDaemonScriptCandidates(); } catch { /* shape-only */ }
          const cmdlineMatches = argvIdentifiesDaemonScript(argv, scriptCandidates);
          if (!cmdlineMatches) {
            // (b) Same image, argv does not identify the daemon script.
            // #1027's disqualifying defect lived here: under identity
            // matching, a mismatch no longer proves "someone else's app on
            // a recycled PID" — it can also be wmux's OWN daemon whose path
            // this host failed to prove (a space-joined `ps` line on macOS,
            // a throwing resolver). Cleaning + spawning on that ambiguity
            // IS the #537/#543 split-brain. So this branch now refuses by
            // default (#1028): escalated re-ping first — a process that
            // answers on the authed pipe is our daemon regardless of path
            // proof — then the user decides; cleanup happens only on
            // explicit approval, exactly like the blocked-probe paths.
            const outcome = await recoverFromBlockedProbe({
              token,
              reping: (timeoutMs) => pingDaemon(pipeName, token, timeoutMs),
              sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
              exited: hasExited,
              askUser: () =>
                deps.askUserToRecoverFromStalePid({
                  reason: `PID ${existingPid} (image "${imageName}") is alive but its command line does not identify the wmux daemon script — an unrelated process on a recycled PID, or a wmux daemon whose script path could not be proven`,
                  pid: existingPid,
                  pidFile,
                }),
            });
            if (outcome === 'reuse') {
              (deps.log ?? console.log)(
                `[launcher] Daemon (PID ${existingPid}) answered escalated re-ping despite an unproven cmdline — reusing, no kill`,
              );
              return { pid: existingPid, authToken: token, pipeName, spawned: false };
            }
            if (outcome === 'refuse') {
              throw new DaemonStartRefusedError(
                `[launcher] daemon.pid=${existingPid} alive but its command line does not identify the wmux daemon script; refusing to spawn over a possibly-live daemon. Manually delete ${pidFile} if you have verified the daemon is gone (or in elevated PowerShell: taskkill /F /PID ${existingPid}).`,
              );
            }
            if (outcome === 'recover') {
              (deps.warn ?? console.warn)(
                `[launcher] user approved cleanup of unproven PID ${existingPid} (cmdline mismatch)`,
              );
            }
          } else {
            // (a) Verified wmux daemon (image+cmdline match) that missed the
            //     two-shot (250+250 ms) ping. Before the DESTRUCTIVE SIGKILL —
            //     which nukes the very sessions the user chose to keep
            //     (Defect 2) — escalate the ping budget. A busy-but-alive
            //     daemon (big sessions.json recovery, ConPTY cold-init,
            //     Defender realtime scan) can stall past the short pings while
            //     fully alive and still owning its PTYs. Only a daemon that
            //     ALSO fails the escalated ping is treated as genuinely wedged.
            //     The escalating budget (~1.9 s worst case) stays well inside
            //     the 15 s spawn budget.
            //
            //     A graceful shutdown RPC is intentionally NOT attempted: a
            //     daemon that can't answer a ping can't answer an RPC either,
            //     so escalated re-ping (→ reuse) is the only thing that
            //     actually preserves kept sessions. A confirmed-wedged daemon
            //     leaves SIGKILL+respawn as the single-daemon recovery.
            // A first-run daemon creates the auth token while it boots, so a
            // booting daemon (marker naming it) is waited on even without one,
            // reading the token again at each ping.
            let answeredToken = token;
            const pingCurrent = async (timeoutMs: number): Promise<boolean> => {
              const t = token || readDaemonAuthToken();
              if (!t || !(await pingDaemon(pipeName, t, timeoutMs))) return false;
              answeredToken = t;
              return true;
            };
            if (token || parseBootMarker(readBootMarker(wmuxDir), existingPid)) {
              const recovered = await tryEscalatedReping(
                pingCurrent,
                [500, 1000],
                200,
                (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
              );
              if (recovered) {
                (deps.log ?? console.log)(
                  `[launcher] Daemon (PID ${existingPid}) recovered on escalated re-ping — reusing, no kill`,
                );
                return { pid: existingPid, authToken: answeredToken, pipeName, spawned: false };
              }
              // Issue #546 — the escalated re-ping (~1.9 s) is far too short for
              // a daemon that is cold-recovering a big session set (~19-23 s for
              // 30-35 sessions, no pipe open the whole time). Before the
              // DESTRUCTIVE kill, check whether it is provably still booting and
              // wait it out if so. Gated on the marker existing, so the ordinary
              // wedged-daemon path below adds ZERO latency.
              if (parseBootMarker(readBootMarker(wmuxDir), existingPid)) {
                const outcome = await waitOutRecoveringDaemon({
                  ping: pingCurrent,
                  readMarker: () => readBootMarker(wmuxDir),
                  expectedPid: existingPid,
                  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
                  now: () => Date.now(),
                  ceilingMs: DAEMON_READY_HARD_CEILING_MS,
                  onWaiting: () => {
                    (deps.log ?? console.log)(
                      `[launcher] Daemon (PID ${existingPid}) is still cold-recovering (boot marker present) — waiting up to ` +
                        `${Math.round(DAEMON_READY_HARD_CEILING_MS / 1000)} s instead of killing it (#546)`,
                    );
                  },
                });
                if (outcome === 'alive') {
                  (deps.log ?? console.log)(
                    `[launcher] Daemon (PID ${existingPid}) finished recovery and answered — reusing, no kill`,
                  );
                  return { pid: existingPid, authToken: answeredToken, pipeName, spawned: false };
                }
                if (outcome === 'gone') {
                  // The marker was dropped: either the daemon just became ready
                  // (it unlinks the marker immediately after writing its pipe
                  // file, so a ping can lag it by a hair) or it died. One more
                  // escalated re-ping tells those apart before we escalate.
                  const readyNow = await tryEscalatedReping(
                    pingCurrent,
                    [500, 1000],
                    200,
                    (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
                  );
                  if (readyNow) {
                    (deps.log ?? console.log)(
                      `[launcher] Daemon (PID ${existingPid}) became ready as its boot marker cleared — reusing, no kill`,
                    );
                    return { pid: existingPid, authToken: answeredToken, pipeName, spawned: false };
                  }
                } else {
                  (deps.warn ?? console.warn)(
                    `[launcher] Daemon (PID ${existingPid}) still claimed to be booting after ` +
                      `${Math.round(DAEMON_READY_HARD_CEILING_MS / 1000)} s — treating as hung (#546)`,
                  );
                }
              }
            }
            // A daemon starved of memory misses every ping while it still
            // runs, and killing it ends every PTY it holds. While its CPU time
            // keeps rising it is waited on (bounded) instead of killed.
            let goneWhileWaited = false;
            if (token) {
              const outcome = await waitOutProgressingDaemon({
                pid: existingPid,
                sample: sampleDaemonProcess,
                ping: () => pingCurrent(1000),
                sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
                now: () => Date.now(),
                // Each look forks ps on macOS: a few, not one every 2 s.
                intervalMs: 5000,
                ceilingMs: DAEMON_READY_HARD_CEILING_MS,
                progress: { ...DAEMON_PROGRESS_DEFAULTS, noProgressMs: 10_000 },
                onWaiting: () => {
                  (deps.log ?? console.log)(
                    `[launcher] Daemon (PID ${existingPid}) does not answer but is still using CPU — waiting up to ` +
                      `${Math.round(DAEMON_READY_HARD_CEILING_MS / 1000)} s instead of killing it`,
                  );
                },
              });
              if (outcome === 'answered') {
                (deps.log ?? console.log)(`[launcher] Daemon (PID ${existingPid}) answered while it was waited on — reusing, no kill`);
                return { pid: existingPid, authToken: answeredToken, pipeName, spawned: false };
              }
              // It exited while it was waited on, and the pid may already be
              // another process's (another start time): nothing to kill.
              goneWhileWaited = outcome === 'gone';
              if (!goneWhileWaited) {
                // Up to a minute and a half since the image and command line
                // were read: read them again right before the kill.
                let candidates: string[] = [];
                try { candidates = deps.resolveDaemonScriptCandidates(); } catch { /* shape-only */ }
                const recheck = recheckDaemonBeforeKill({
                  exited: () => checkProcessLiveness(existingPid) === 'dead',
                  argv: () => getProcessArgv(existingPid),
                  candidates,
                });
                if (recheck === 'unverified') {
                  throw new Error(
                    `[launcher] daemon.pid=${existingPid} was waited on and is still alive, but its command line can no longer be read; refusing to kill or to spawn a second daemon. Manually delete ${pidFile} if you have verified the daemon is gone.`,
                  );
                }
                if (recheck !== 'daemon') {
                  (deps.log ?? console.log)(`[launcher] PID ${existingPid} is no longer the wmux daemon (${recheck}) after the wait — not killing that pid`);
                  goneWhileWaited = true;
                }
              }
            }
            if (goneWhileWaited) {
              (deps.log ?? console.log)(`[launcher] Daemon (PID ${existingPid}) exited while it was waited on — not killing that pid`);
            } else {
            // (a) Verified wmux daemon → kill before respawning.
            (deps.warn ?? console.warn)(
              `[launcher] PID ${existingPid} verified wmux daemon (image+cmdline) but unresponsive${token ? ' after escalated re-ping' : ' (no auth token to ping)'} — terminating before respawn`,
            );
            let killSucceeded = true;
            try {
              process.kill(existingPid, 'SIGKILL');
            } catch (err: unknown) {
              const code = (err as NodeJS.ErrnoException | undefined)?.code;
              if (code === 'ESRCH') {
                // ESRCH = process died between the liveness check and kill.
                // Benign race — we wanted it gone and it is.
              } else {
                // EPERM (Windows: Access Denied), EINVAL, anything else:
                // we asked the OS to kill the verified daemon and it
                // refused. taskkill /F travels the same TerminateProcess
                // path with the same user token, so we don't auto-retry —
                // we surface the failure with the exact command the user
                // needs to run in an elevated shell. RespawnController
                // catches the throw and burns a budget unit.
                killSucceeded = false;
                (deps.warn ?? console.warn)(`[launcher] failed to terminate PID ${existingPid}:`, err);
                throw new Error(
                  `[launcher] verified wmux daemon at PID ${existingPid} alive but SIGKILL failed (${code ?? 'unknown'}); refusing to spawn a second daemon. Run in an elevated PowerShell:  taskkill /F /PID ${existingPid}  — then retry.`,
                );
              }
            }
            if (killSucceeded) {
              // Brief settle so the named-pipe handle on the dying daemon's
              // side releases before spawnDaemon's first `createServer`
              // listen attempt.
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            }
          }
        }
      }
    }
  }

  // 3. Clean stale files before spawning — prevents new daemon from seeing
  //    zombie lock/pipe state left by a crashed predecessor.
  let cleanupCandidates: string[] = [];
  try { cleanupCandidates = deps.resolveDaemonScriptCandidates(); } catch { /* shape-only */ }
  const findLiveOwner = (): number | null => liveDaemonFileOwner(
    wmuxDir,
    existingPid,
    staleCleanupOwnerFilter(process.platform, cleanupCandidates),
  );
  // A live process holds these files (the daemon's pid file was lost, or
  // another starter's daemon appeared after our judgment). Keep them, point daemon.pid
  // at it, and run detection again: the reuse / boot-wait / verified-kill
  // path above then judges that pid like any other, and this branch cannot
  // repeat for it (it becomes the judged pid).
  const reuseLiveOwner = (liveOwner: number): Promise<DaemonInfo> => {
    const warn = deps.warn ?? console.warn;
    warn(`[launcher] daemon files name live PID ${liveOwner} — not cleaning them`);
    // The recursion judges whatever daemon.pid names, so it must name the owner.
    if (!replaceFileAtomic(pidFile, String(liveOwner), warn)) {
      throw new Error(`[launcher] daemon files name live PID ${liveOwner}, but ${pidFile} could not be updated to it`);
    }
    return ensureDaemonUnlocked(deps);
  };
  // Checked before the copy below, so an already-live daemon is reused
  // without waiting for it.
  let liveOwner = findLiveOwner();
  if (liveOwner !== null) return reuseLiveOwner(liveOwner);

  // The first spawn of a build waits here for its copy outside the install.
  // The owner check runs again after it, so a daemon that another starter
  // brought up meanwhile is found and reused.
  const staged = (await deps.stageDaemonRuntime?.()) ?? null;
  if (deps.stageDaemonRuntime) liveOwner = findLiveOwner();
  if (liveOwner !== null) {
    return reuseLiveOwner(liveOwner);
  } else {
    (deps.log ?? console.log)('[launcher] No running daemon found. Cleaning stale files...');
    // 'daemon-booting' (#546) joins the list: a marker left by a daemon that
    // crashed mid-recovery must not outlive it into the fresh spawn.
    const staleFiles = ['daemon.lock', 'daemon.pid', 'daemon-pipe', 'daemon-booting'];
    for (const name of staleFiles) {
      try { fs.unlinkSync(path.join(wmuxDir, name)); } catch { /* ignore */ }
    }
  }

  let pid: number;
  try {
    pid = await spawnDaemon(deps, staged);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'EDAEMON_ALREADY_RUNNING') {
      // The daemon we spawned yielded to a live daemon already owning the
      // canonical pipe (split-brain avoided — no second live daemon, no `-N`
      // pipe). Reconnect to the existing daemon instead of looping into another
      // spawn. The pipe file was cleaned with the stale files above, so resolve
      // the canonical name deterministically.
      const canonicalPipe = getDaemonPipeName();
      const reconnectToken = readDaemonAuthToken();
      if (reconnectToken) {
        const pong = await daemonPing(canonicalPipe, reconnectToken);
        if (pong) {
          // Restore daemon.pid (the stale-file cleanup above deleted it) to the
          // live daemon's reported pid, so the NEXT launch hits the cheap reuse
          // branch (existingPid → ping → reuse) instead of repeating this
          // spawn-yield-reconnect dance every launch.
          const livePid =
            typeof pong.pid === 'number' && pong.pid > 0 ? pong.pid : (existingPid ?? null);
          if (livePid !== null) {
            try {
              fs.writeFileSync(pidFile, String(livePid), { encoding: 'utf-8', mode: 0o600 });
            } catch { /* best effort — reconnect still succeeds without it */ }
          } else {
            (deps.warn ?? console.warn)(
              '[launcher] reconnected daemon did not report a pid — daemon.pid not restored',
            );
          }
          (deps.log ?? console.log)(
            '[launcher] spawned daemon yielded to a live daemon — reconnected to the existing daemon',
          );
          return {
            pid: livePid,
            authToken: reconnectToken,
            pipeName: canonicalPipe,
            spawned: false,
          };
        }
      }
    }
    throw err;
  }

  // Read connection info after spawn
  const token = readDaemonAuthToken();
  const pipeName = readPipeNameFromFile(wmuxDir) || getDaemonPipeName();

  if (!token) {
    throw new Error('Daemon spawned but auth token not found');
  }

  return { pid, authToken: token, pipeName, spawned: true };
}

/**
 * Force-kill the daemon recorded in `daemon.pid` — but ONLY if the live
 * process at that PID has a verified daemon entry script. This is the
 * explicit-full-shutdown backstop for main's before-quit: when the user picks
 * "Shut down wmux completely" and the graceful `daemon.shutdown` RPC times
 * out, this attempts to stop a wedged daemon without signalling an
 * unverified process.
 *
 * An unreadable or mismatched command line refuses the kill, even when an
 * executable name matches. The image is not consulted, since another host
 * can run the same daemon script. A refused kill can leave the daemon
 * running for explicit recovery.
 *
 * Best-effort: never throws. Returns true only when a verified daemon was
 * signalled; `killDaemonByPidFileOutcome` says why it was not.
 */
export function killDaemonByPidFile(scriptCandidates: string[] = []): boolean {
  return killDaemonByPidFileOutcome(scriptCandidates) === 'killed';
}

/** `killDaemonByPidFile`, reporting why nothing was signalled. Never throws. */
export function killDaemonByPidFileOutcome(scriptCandidates: string[] = []): DaemonKillOutcome {
  const wmuxDir = getWmuxDir();
  // To the pane reaper a killed daemon is a crashed one, whose panes wait for
  // the next (daemon/paneHandover.ts). This kill is meant to end them too.
  const handover = path.join(wmuxDir, PANE_HANDOVER_FILE);
  if (process.platform === 'win32') try { fs.writeFileSync(`${handover}.end`, ''); } catch { /* they end a minute later */ }
  const outcome = ((): DaemonKillOutcome => {
    let pid: number;
    try {
      pid = parseInt(fs.readFileSync(path.join(wmuxDir, 'daemon.pid'), 'utf8').trim(), 10);
    } catch {
      return 'dead'; // no pid file: no daemon recorded
    }
    // Relaxed mode: no image lookup, but never a kill without script identity.
    return killVerifiedDaemonPidOutcome(pid, { definitiveOnly: false, scriptCandidates });
  })();
  // Panes of a daemon already gone may wait there now.
  const waited = outcome === 'killed' || (outcome === 'dead' && fs.existsSync(handover));
  if (!waited) try { fs.rmSync(`${handover}.end`, { force: true }); } catch { /* the next daemon removes it */ }
  return outcome;
}

/**
 * Why a verified kill did or did not signal its target. Callers that only
 * need "was a daemon signalled" use the boolean wrappers; the full-shutdown
 * backstop logs the outcome so a refusal is not mistaken for "already gone".
 *
 *  - `killed`: a verified daemon was sent SIGKILL.
 *  - `dead`: nothing to kill: no pid file, an invalid PID, or a process that
 *    is confirmed gone.
 *  - `not-daemon`: the process's command line was read and it is not a wmux
 *    daemon (for example a reused PID). It was left alone.
 *  - `unverifiable`: the process may still be live, but its identity could
 *    not be read (the command line, or strict mode's image lookup). It was
 *    left running rather than guessed at.
 *  - `failed`: identity was verified, but sending the signal threw.
 */
export type DaemonKillOutcome = 'killed' | 'dead' | 'not-daemon' | 'unverifiable' | 'failed';

/** Log phrase for a backstop outcome; `unverifiable` names the daemon left running. */
export function describeDaemonKillOutcome(outcome: DaemonKillOutcome): string {
  switch (outcome) {
    case 'killed': return 'killed the daemon';
    case 'dead': return 'found no live daemon to kill';
    case 'not-daemon': return 'refused: the recorded PID is not a wmux daemon';
    case 'unverifiable': return 'refused: could not verify the daemon script identity (process inspection unavailable), so the daemon may still be running; retry shutdown once inspection works';
    case 'failed': return 'verified the daemon but the kill signal failed';
  }
}

/**
 * B′ auto-replace backstop: SIGKILL an EXPLICIT daemon PID after verifying it
 * still belongs to wmux. Two differences from `killDaemonByPidFile` — both
 * load-bearing for the replacement path (Codex #5 + Claude #6):
 *
 *  - The PID is the one captured when the shutdown was acked, NEVER re-read
 *    from daemon.pid. Between ack and backstop another app instance may have
 *    already spawned a replacement daemon and rewritten the pid file; a
 *    file-read here would SIGKILL the fresh daemon.
 *  - `definitiveOnly: true` also refuses when the image lookup is
 *    indeterminate (null — AV blocking tasklist/ps). This is a conservative
 *    "refuse when indeterminate" gate, not the PID-reuse defense: in both
 *    modes that defense is the script identity read from the command line.
 *
 * Both modes require script identity from the command line. A matching
 * executable name is shared by unrelated Node/Electron processes, so an
 * unreadable command line refuses the kill; a refused kill degrades to the
 * caller's recovery path, never to a blind SIGKILL.
 *
 * Best-effort: never throws. Returns true only when a verified daemon was
 * signalled; `killVerifiedDaemonPidOutcome` says why it was not.
 */
export function killVerifiedDaemonPid(
  pid: number,
  opts: { definitiveOnly: boolean; scriptCandidates?: string[] },
): boolean {
  return killVerifiedDaemonPidOutcome(pid, opts) === 'killed';
}

/** `killVerifiedDaemonPid`, reporting why nothing was signalled. Never throws. */
export function killVerifiedDaemonPidOutcome(
  pid: number,
  opts: { definitiveOnly: boolean; scriptCandidates?: string[] },
): DaemonKillOutcome {
  try {
    if (!Number.isFinite(pid) || pid <= 0) return 'dead';
    if (pid === process.pid) return 'not-daemon';
    // Only a confirmed-dead PID skips the kill (already gone). `unknown`
    // proceeds to verification — the image/cmdline guards below decide.
    if (checkProcessLiveness(pid) === 'dead') return 'dead';

    // Since #1001 another host may have spawned the daemon (Electron vs CLI),
    // so the image is never compared with this caller's; script identity below
    // is the host-independent gate. Only strict mode reads the image, and only
    // to refuse an indeterminate lookup; skipping it in relaxed mode saves
    // before-quit one tasklist/ps call (up to 3 s) whose result was unused.
    // A null lookup can also mean the process exited after the check above
    // (#2774); its handle tells the two apart.
    const exitedOrUnverifiable = (): DaemonKillOutcome => (checkProcessLiveness(pid) === 'dead' ? 'dead' : 'unverifiable');
    if (opts.definitiveOnly && getProcessImageName(pid) === null) return exitedOrUnverifiable();
    const argv = getProcessArgv(pid);
    // Missing or mismatched script identity refuses, regardless of image.
    if (argv === null) return exitedOrUnverifiable();
    if (!argvIdentifiesDaemonScript(argv, opts.scriptCandidates ?? [])) return 'not-daemon';
  } catch {
    return 'unverifiable';
  }
  try {
    process.kill(pid, 'SIGKILL');
    return 'killed';
  } catch {
    return 'failed';
  }
}
