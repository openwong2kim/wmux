// === Daemon-specific type definitions ===

import type { WslTarget } from '../shared/wsl';
import type { DaemonSupervisionPolicy } from '../shared/rpc';
import type { AgentSlug } from '../shared/events';
import type { ResumeBinding } from '../shared/agentResume';
import type { LanLinkConfig } from '../shared/lanlink';
import type { A2aRemoteConfig } from './a2aRemote/controller';
import type { GateConfig } from './approvals/gateConfig';
import type { PhoneDecisionsConfig } from './approvals/decisionConfig';
import type { NotifySinkConfig } from './push/WebhookSink';
import type { PushPresenceSuppressionConfig } from './push/presence';
import type { PaneAccountVendor, StoredHandoffFrom } from '../shared/phonePaneAccount';
import type { PaneUsageLimit } from '../shared/usageLimit';
import type { REMOTE_DURABLE_MARKER } from '../shared/sshPcContract';

// The two below are kept with DaemonSession.runsOn. They stand here and not
// beside their code, which this file must not pull into the MCP bundle.

/** A usage-limit hold as the next daemon takes it over (UsageLimitRegistry). */
export interface SavedUsageLimit {
  limit: PaneUsageLimit;
  /** The agent the limit was seen on. */
  identity: { slug: AgentSlug; incarnationId: string } | null;
}

/** An agent in WSL as its own hook reported it (wslAgentProcess.ts). */
export interface WslReportedAgent {
  pid: number;
  start: string;
  bootId: string;
  slug: AgentSlug;
  /** The reported pids ABOVE the agent: a tracked agent among them means this
   *  one is nested inside it (a `claude -p` run by the pane's own claude). */
  ancestors: number[];
}

/** Session lifecycle state */
export type DaemonSessionState = 'detached' | 'attached' | 'dead' | 'suspended';

/**
 * X8 pane supervision — what survives a daemon restart. Policy + the sticky
 * status only: a runaway-guard 'stopped' must NOT silently re-arm across a
 * reboot, while restart counters/backoff state are deliberately volatile
 * (systemd resets start limits on boot; an immediately re-crashing loop
 * trips the guard again within ~a minute).
 */
export interface DaemonSessionSupervision extends DaemonSupervisionPolicy {
  status: 'armed' | 'stopped';
}

/** Per-session metadata persisted to sessions.json */
export interface DaemonSession {
  id: string;
  state: DaemonSessionState;
  /**
   * Daemon-minted identity for this logical session incarnation. Unlike the
   * caller-supplied `id`, this full UUID cannot be reused accidentally. It is
   * replayed across recovery and supervised restarts, but a genuinely new
   * session receives a new value even when its `id` is recycled.
   *
   * Optional only for sessions.json records written before this field existed;
   * createSession always fills it for live sessions.
   */
  incarnationId?: string;
  createdAt: string;        // ISO 8601
  lastActivity: string;     // ISO 8601
  pid: number;              // child process PID
  /**
   * Windows: the creation time of `pid` as a FILETIME (100 ns units since
   * 1601), in decimal — a bigint cannot go into JSON and a number would lose
   * precision. Read natively and stamped synchronously right after the spawn
   * (#2398). Compared exactly against a fresh reading of the same pid. Absent
   * on posix, and on records written before it existed.
   */
  pidCreatedAtFt?: string;
  /**
   * OS-reported creation time of `pid`, as the platform prints it. Posix
   * still writes it (`ps -o lstart=`, compared for equality). Windows only
   * reads it: records from before `pidCreatedAtFt` hold wmic's DMTF format
   * (`20260915084549.500977+540`), compared in UTC microseconds.
   *
   * A pid alone is not an identity: Windows recycles pids aggressively and a
   * tombstone can outlive its shell by `deadTtlHours`, so a later "pid is
   * alive" check can be answering about a completely different process.
   * (pid, pidStartTime) is unique, and #646's reaping paths kill a process
   * tree — they must not fire on a recycled pid.
   *
   * Optional: on posix it is filled in asynchronously just after spawn (so it is absent for
   * the first moments of a session's life), and absent entirely from records
   * written before this field existed. Consumers must degrade, not guess.
   */
  pidStartTime?: string;
  /**
   * POSIX: the shell's start as the kernel keeps it, bound to the boot
   * (shared/processStartTime kernelStartOf: `<boot id>:<start>`), recorded
   * with `pidStartTime`. A clock step moves `pidStartTime`'s text, not this,
   * so matches compare it first when both sides have one. Optional and
   * additive: absent from older records, ignored by older readers.
   */
  pidStartKernel?: string;
  cmd: string;              // executed command
  wslTarget?: WslTarget;
  /** Recoverable WSL launch failure; preserve identity and scrollback until retry. */
  recoveryError?: string;
  /**
   * #1305 — when this entry's pending-recovery retention clock started: the
   * moment it first became pending, restarted whenever a client asks for the
   * pane (Retry, attach). NOT `lastActivity`, which is the shell's last output
   * and can already be months old when the pane goes pending — an exec or
   * supervised WSL unit is allowed to sit silent, so clocking retention off it
   * would discard the unit's conversation binding and scrollback on the boot
   * after it first failed. Absent on records written before this field existed
   * and on entries that are not pending; absent is treated as "clock not
   * started yet", so such a record is kept until the boot re-seed stamps it.
   */
  recoveryPendingSince?: string;
  /**
   * Why this suspended session waits without a recovery attempt. Only
   * 'terminal-core-missing': the Rust terminal module did not load on the boot
   * that held it, so nothing could start. It starts no retention clock and no
   * TTL prunes it (StateWriter); the next boot with the module clears it and
   * recovers the session with its saved scrollback.
   */
  holdReason?: 'terminal-core-missing';
  /**
   * #2398 — when a pane last held this suspended session without promoting it
   * (its pane hidden). The suspended TTL counts it as use (heldSessions.ts).
   * On a running session: when the app last said that its layout holds it.
   */
  heldAt?: string;
  /**
   * #1103 — validated WSL distro selection (`['-d', '<name>']`), persisted so
   * every replay path (recovery, supervised restart, suspended promote) re-
   * spawns the SAME distro instead of silently booting the system default.
   * Absent for every non-wsl session and all pre-#1103 sessions (which had no
   * distro pinned either — identical behaviour).
   */
  args?: string[];
  /**
   * LIVE working directory. Updated at runtime from the OSC 7 sequences the
   * pane's shell emits, so it follows a `cd` — and so it is whatever any
   * process running in that pane says it is. Fine for a tab tooltip; NOT a
   * directory to act on. Use `spawnCwd` for that.
   */
  cwd: string;
  /**
   * The directory the PTY was actually spawned in. Written once at creation
   * from the resolved spawn parameters and never updated afterwards — in
   * particular the OSC 7 handler that maintains `cwd` does not touch it.
   *
   * Exists because a remote reader (`wmux web`'s diff route) needs a directory
   * that the pane's own process cannot choose. Optional only because a
   * `sessions.json` written before this field existed has no value for it; a
   * recovered session is respawned through `createSession` and gets one.
   */
  spawnCwd?: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  agent?: {
    role: string;
    teamId: string;
    displayName: string;
  };
  exitCode?: number | null;
  exitSignal?: number | null;
  deadTtlHours: number;
  bufferDumpPath?: string;
  /**
   * X8 exec-style unit: `command` runs as the pane's root process via a
   * non-interactive wrapper shell (`cmd` above is that wrapper). Persisted
   * so recovery re-launches the command itself, not an empty shell.
   */
  exec?: { command: string };
  /** X8 supervision policy + sticky status (counters live in PaneSupervisor). */
  supervision?: DaemonSessionSupervision;
  /**
   * X6 resume: canonical slug of the last agent detected running in this
   * session (set from AgentDetector via agentDisplayToSlug). Persisted so that
   * after a reboot the daemon knows an INTERACTIVE pane was running an agent
   * and can offer a one-click resume. Only drives the resume pill for sessions
   * RECOVERED this boot (see recoveredAgentShellIds) — never live reconnects.
   */
  lastDetectedAgent?: AgentSlug;
  /**
   * What last decided `lastDetectedAgent`, and when (ms): the canonical tier
   * (`hook`, `process` or `screen`) whose identity was written. Absent on a
   * name that predates it, or that the resume binding or spool filled in.
   * Lets the recovery pill tell a proven later launch from a screen guess
   * when the name and the saved conversation disagree.
   */
  lastDetectedAgentEvidence?: { source: 'hook' | 'process' | 'screen'; at: number };
  /**
   * The operator's custom agent last seen starting in this pane (stem, name,
   * when). Persisted like lastDetectedAgent, so a pane recovered after a
   * restart can offer that agent's session picker (customAgentResume.ts).
   */
  lastCustomAgent?: { stem: string; name: string; at: number };
  /**
   * X6 ③ resume-by-id: the captured handle on this pane's agent conversation
   * (origin session id + cwd + last permission mode), set live from the claude
   * hook via daemon.setResumeBinding and persisted IMMEDIATELY (saveImmediate —
   * same SIGKILL-survival rule as lastDetectedAgent). Drives the EXACT-session
   * resume (`--resume <id>`) on both the recovery pill and the supervised replay.
   */
  resumeBinding?: ResumeBinding;
  /**
   * When the pane's agent turn that is running now started (epoch ms), absent
   * while no turn runs (DaemonPTYBridge.isAgentMidTurn). Persisted soon after
   * each edge, so a record the daemon left behind when it died says whether
   * its agent was mid-turn then. Read only by recovery, from the OLD record;
   * never carried onto the recovered meta and never sent to clients raw.
   */
  turnRunningSince?: number;
  /**
   * A recovered pane whose continue prompt is still owed (its one-shot mark,
   * not yet spent). Written only into the persisted state, so a daemon that
   * dies again before the pane resumed still continues the turn.
   */
  resumeContinuePending?: true;
  /**
   * The pane holds a resume offer nobody has used yet. Written only into the
   * persisted state, for a daemon that takes the running shell over
   * (paneHandover.ts): it cannot tell that shell from one whose agent ended.
   */
  resumeOffered?: true;
  /**
   * What a daemon that takes this pane over, still running, cannot read off
   * its saved text (paneHandover.ts). Written only into the persisted state,
   * and read for such a pane only: after a restart its program began anew.
   */
  runsOn?: {
    /** Sets the terminal modes in force where the saved text begins: the program switched them on before that. */
    modes?: string;
    /** Its usage-limit hold, with the choice to continue once the limit resets. */
    usageLimit?: SavedUsageLimit;
    /** The agent of a WSL pane: only its hooks name that process, and a quiet one sends none. */
    wslAgent?: WslReportedAgent;
    /** Its shell runs a command, so the OSC 133 marks in its output are that program's own. */
    commandRuns?: true;
  };
  /** Exact thread observed on this pane's owned Codex TUI relay. Never hook-derived. */
  codexRelayResume?: {threadId:string;cwd:string;codeHome:string;transcriptPath:string};
  /**
   * Phone handoff lineage (contract v-next item 4): the pane this one was
   * created to continue, set once at `POST /api/sessions` and carried across
   * recovery. Absent on every other pane.
   */
  handoffFrom?: StoredHandoffFrom;
  /**
   * The vendor of the account chosen for this pane at `POST /api/sessions`
   * (its directory is in `env`). Absent for every other pane, including one
   * that runs on the workspace binding. Carried across recovery.
   */
  paneAccount?: { vendor: PaneAccountVendor };
  /**
   * The pane's process spawned with a sign-in variable of an agent that can
   * continue on another account (shared/agentAuthNames.ts), in its env, its
   * spawn-only secrets or its restored credentials. Names only, set at every
   * spawn. That sign-in outlives a config-folder move, so the pane is never
   * moved to another account in place (`session.continueOnAccountV2`);
   * absent reads as unknown and is refused the same way.
   */
  signInEnv?: boolean;
  /**
   * Set once at `POST /api/sessions` (a pane a remote client created) and
   * carried across recovery. A detached pane carrying it ages out after
   * REMOTE_DURABLE_TTL_HOURS instead of the ordinary detached TTL, so a
   * remote shell survives a night with no client attached. Absent on every
   * other pane.
   */
  [REMOTE_DURABLE_MARKER]?: true;
}

/** Top-level schema for ~/.wmux/sessions.json */
export interface DaemonState {
  version: number;
  sessions: DaemonSession[];
  /** OS boot ID — used to detect reboot and skip PID-based operations on stale sessions */
  bootId?: string;
}

/**
 * Channel retention knobs (`config.json` → `channels`). See
 * `DaemonConfig.channels` for why the two knobs default differently.
 */
export interface ChannelRetentionConfig {
  /** Hours a channel stays in the trash before it is destroyed for good.
   *  `0` = never auto-purge. Default `CHANNEL_TRASH_TTL_HOURS_DEFAULT` (30d). */
  trashTtlHours: number;
  /** Hours after archiving before a channel is moved to the trash on its own.
   *  `0` = OFF (the default) — this is the only knob that discards a record
   *  the operator never chose to discard. */
  autoTrashArchivedHours: number;
}

/** Daemon configuration (~/.wmux/config.json) */
export interface DaemonConfig {
  version: number;
  daemon: {
    pipeName: string;
    logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error';
    autoStart: boolean;
    /**
     * Minutes the daemon waits with zero clients and zero PTY sessions
     * before terminating itself. Defaults to 5. Set to 0 to keep the
     * daemon alive forever (legacy behavior). Useful when a user force-
     * kills the wmux main process and forgets to reopen the UI — the
     * orphaned daemon would otherwise occupy RAM indefinitely.
     */
    idleShutdownMinutes?: number;
    /**
     * Memory-pressure escalation thresholds in MB, measured against the
     * daemon process RSS. Substrate 3.0 lifecycle Tier-2 floors: as RSS
     * climbs the daemon warns (`memWarnMb`), then GCs DEAD tombstones
     * (`memReapMb`), then refuses new sessions (`memBlockMb`) — it never
     * evicts a live session. `memWarnMb ≤ memReapMb ≤ memBlockMb` is
     * enforced at load time; each has a sane floor and an absolute upper
     * cap (a value above physical RAM can't silently disable protection),
     * and a `memBlockMb` below the floor logs a startup warning rather than
     * silently bricking session creation. Backfilled per-field from
     * defaults when absent/garbage — see `loadConfig` in config.ts.
     *
     * Normalised by `loadConfig`, so they are always present at runtime;
     * a raw config.json may omit them (old files) and gets backfilled.
     */
    memWarnMb: number;
    memReapMb: number;
    memBlockMb: number;
    /**
     * app-weight P1 idle-CPU knobs (clamped + backfilled like the lifecycle
     * floors above). `livenessIntervalSec`: cadence of the batched tasklist
     * liveness sweep — raising it lowers idle CPU but raises the worst-case
     * supervision death-detection latency (~interval + 13 s of probe
     * budgets). `snapshotIntervalSec`: cadence of the periodic RingBuffer
     * `.buf` dump + sessions.json snapshot (crash-recovery freshness bound).
     */
    livenessIntervalSec?: number;
    /** The liveness sweep's cadence when it spawns nothing: kill(pid, 0) on
     *  macOS and Linux, the native process table on Windows. Default 3 s,
     *  clamped 2–120 s. */
    nativeLivenessIntervalSec?: number;
    snapshotIntervalSec?: number;
  };
  session: {
    defaultShell: string;
    defaultCols: number;
    defaultRows: number;
    bufferSizeMb: number;
    bufferMaxMb: number;
    deadSessionTtlHours: number;
    deadSessionDumpBuffer: boolean;
    /**
     * Hard cap on concurrent sessions the daemon will hold. New-session
     * creation throws RESOURCE_EXHAUSTED at this ceiling — the substrate
     * refuses, it never evicts an existing session to make room (Tier-2
     * floor, refuse-not-evict). Startup recovery derives its own soft cap
     * as `min(maxSessions, 40)` so a freshly lowered cap can't dead-mark
     * persisted sessions. Backfilled from the default when absent/garbage.
     */
    maxSessions: number;
    /**
     * TTL in hours after which an idle SUSPENDED session tombstone is
     * garbage-collected on the next `StateWriter.load`. This is GC of a
     * tombstone (no live PTY behind it), not eviction of a live session.
     * "Permanent" retention = a large value, never 0. Backfilled from
     * the default when absent/garbage.
     */
    suspendedTtlHours: number;
    /**
     * TTL in hours after which an idle DETACHED session (no client
     * attached, shell still alive) is reaped — PTY killed and record
     * removed. Activity is tracked via `lastActivity`, which is bumped on
     * PTY output, so a detached session actively producing output (e.g. a
     * long build) is never reaped; only truly idle unattached shells age
     * out. "Permanent" retention = a large value, never 0. Backfilled from
     * the default when absent/garbage. See #557.
     */
    detachedTtlHours: number;
    /**
     * Hours without PTY output after which an open pane that no one is
     * viewing and no agent runs in moves its ring buffer to its recovery
     * `.buf` and frees the memory (BufferHibernation.ts). The shell keeps
     * running and the bytes come back on the next read or write. `0` turns
     * it off. Fractions are allowed. Backfilled from the default when absent.
     */
    hibernateIdleHours?: number;
    /**
     * Keep the older part of each new session's ring buffer compressed in
     * memory (closed 256 KB chunks; the newest output stays uncompressed).
     * Reads return the same bytes, on either terminal core. `true` turns it
     * on and `false` off; absent leaves it to Settings → Labs (labs.json),
     * where it is on unless turned off. The `false` older daemons wrote into
     * a new config.json is dropped once (RING_COMPRESSION_DEFAULT_MIGRATION).
     */
    ringCompression?: boolean;
  };
  /**
   * Channel retention policy. OPTIONAL — old config.json files predate it, so
   * `validateConfig` deliberately ignores this field and `loadConfig` backfills
   * it per-field (the lanlink convention: a malformed slice must not reset the
   * rest of the file).
   *
   * Both knobs are hour counts, and `0` means "never" for both. The pair is
   * split on purpose: `trashTtlHours` only finishes a deletion a human already
   * started, so it ships ON; `autoTrashArchivedHours` is the one that would
   * discard records nobody chose to discard, so it ships OFF.
   */
  channels?: ChannelRetentionConfig;
  /**
   * LanLink control-plane state (PR-3). OPTIONAL — old config.json files predate
   * it and must keep loading, so `validateConfig` deliberately ignores this field
   * and `loadConfig` backfills it per-field to OFF (default `{ enabled:false,
   * nic:null }`) without resetting the rest of the file. `enabled` defaults OFF
   * (explicit opt-in); the NIC is persisted as an identity (name+MAC), never a raw
   * IP. Always present at runtime after `loadConfig` normalises it.
   */
  lanlink?: LanLinkConfig;
  /**
   * Cross-host A2A listener (`A2aRemoteController`). OPTIONAL and ignored by
   * `validateConfig`, like `lanlink`; `loadConfig` backfills it per field to
   * OFF. Always present at runtime after `loadConfig`.
   */
  a2aRemote?: A2aRemoteConfig;
  /**
   * Browser automation control. OPTIONAL — old config.json files predate it
   * and must keep loading, so `validateConfig` deliberately ignores this field
   * and `loadConfig` backfills it per-field without resetting the rest of the
   * file (same convention as `lanlink`).
   *
   * `cdp.enabled` controls whether Electron's CDP (Chrome DevTools Protocol)
   * remote-debugging port is opened on boot. CDP is what drives webview-based
   * browser automation (MCP browser tools, screenshots, DOM snapshots). It is
   * enabled by default because that automation is a core feature, but it is
   * the single largest same-user attack surface (loopback socket only — no
   * filesystem or process control needed, unlike other same-user vectors).
   * Disabling it (config `browser.cdp.enabled = false` or env
   * `WMUX_DISABLE_CDP=true`) closes the port; browser automation then fails
   * with an explicit error instead of silently. See docs/SECURITY.md §3.
   */
  browser?: BrowserCdpConfig;
  /**
   * #783 — PreToolUse permission gate control. OPTIONAL — old config.json files
   * predate it and must keep loading, so `validateConfig` deliberately ignores
   * this field and `loadConfig` backfills it per-field without resetting the
   * rest of the file (same convention as `browser`/`lanlink`).
   *
   * `gatedTools` is the set of Claude Code tool names that trigger a remote
   * permission gate when the agent runs inside a wmux pane. Defaults to the
   * high-risk tools only (`DEFAULT_GATED_TOOLS`: Bash, PowerShell, Write, Edit
   * and the other tools that write or execute) — gating every tool
   * would add constant latency on the Mac for little safety gain. The user
   * extends it with `wmux gate --add`. An empty array disables the gate
   * entirely (same as `WMUX_GATE=0`, but durable).
   */
  gate?: GateConfig;
  /**
   * Ids of the one-time config migrations already applied (e.g.
   * `GATE_POWERSHELL_MIGRATION`). OPTIONAL and ignored by `validateConfig`. Kept
   * at the top level on purpose: the `gate` slice is rebuilt as
   * `{ gatedTools }` by `coerceGate` and by `wmux gate`, in this build and in
   * older ones, so a marker inside it would be dropped and the migration would
   * run again over a list the user had edited since.
   */
  appliedMigrations?: string[];
  /**
   * Kill switch for the phone decision channels. Absent ⇒ both on; only an
   * explicit `false` turns one off (see approvals/decisionConfig.ts).
   */
  phoneDecisions?: Partial<PhoneDecisionsConfig>;
  /**
   * Outbound notification sinks — a webhook or ntfy URL that gets a small
   * plaintext ping when an approval is raised or an agent turn ends. For people
   * running wmux without the phone app; the sealed APNs path is unaffected and
   * independent.
   *
   * OPTIONAL and OFF by default (absent = an empty list = no outbound traffic).
   * `validateConfig` deliberately ignores it and `loadConfig` backfills it
   * per-field, same convention as `browser`/`lanlink`/`gate`. A malformed entry
   * is dropped individually rather than resetting the file.
   *
   * The payload is a hard-allowlisted summary — event kind, static title, agent
   * name, short pane/workspace id prefixes, a derived risk tier and a timestamp.
   * It never carries the agent's question, tool input, terminal output, paths or
   * tokens. See `push/notifyPayload.ts`.
   */
  notifySinks?: NotifySinkConfig[];
  /**
   * Presence-based push suppression. OPTIONAL — old config.json files predate
   * it and must keep loading, so `validateConfig` deliberately ignores this
   * field and `loadConfig` backfills it per-field without resetting the rest of
   * the file (same convention as `gate`/`browser`/`lanlink`).
   *
   * When the desktop app is attached to the daemon AND its window was focused
   * within `staleAfterMs`, the phone push for an approval is skipped — the
   * event still reaches the in-app inbox the user is already looking at. Ships
   * ON, because the default failure mode is toward notifying: an unknown,
   * stale, or never-reported presence sends the push, and a `critical`-risk
   * approval sends it regardless. See `daemon/push/presence.ts`.
   */
  pushPresenceSuppression?: PushPresenceSuppressionConfig;
  /**
   * Local diagnostics. OPTIONAL and off when absent; `validateConfig` ignores
   * it and only a literal `true` turns anything on, so a garbage value can
   * neither reset the file nor enable a log by accident.
   *
   * `detectionAgreement`: record where the screen detector and the hook
   * disagree to `<wmuxDir>/diagnostics/detection.ndjson`, for
   * `wmux doctor detect --stats`. Read once at daemon start. Never sent
   * anywhere. See `daemon/diagnostics/detectionAgreementLog.ts`.
   */
  diagnostics?: { detectionAgreement?: boolean };
}

/**
 * Browser automation control slice (issue #613). `cdp.enabled` defaults true
 * for compatibility — disabling it closes Electron's remote-debugging port.
 */
export interface BrowserCdpConfig {
  cdp: {
    enabled?: boolean;
  };
}
