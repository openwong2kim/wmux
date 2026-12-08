import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { BrowserCdpConfig, ChannelRetentionConfig, DaemonConfig } from './types';
import {
  coerceGate,
  createDefaultGateConfig,
  GATE_POWERSHELL_MIGRATION,
  migrateGateForPowerShell,
} from './approvals/gateConfig';
import { coerceNotifySinks, type NotifySinkConfig } from './push/WebhookSink';
import type { GateConfig } from './approvals/gateConfig';
import { RING_HARD_CAP_MB } from './ringLimits';
import {
  CHANNEL_AUTO_TRASH_ARCHIVED_HOURS_DEFAULT,
  CHANNEL_TRASH_TTL_HOURS_DEFAULT,
} from '../shared/channels';
import { getWindowsDefaultShell } from '../shared/shellResolution';
import { stripBom } from '../shared/stripBom';
import { coerceLeaseLimits, type LeaseLimits } from '../shared/leases';
import { assertNotLiveWmuxDataDir, dataSuffix, getDaemonSocketPath, getLegacyDaemonSocketPath } from '../shared/constants';
import { coerceLanLinkConfig, defaultLanLinkConfig } from '../shared/lanlink';
import { coerceA2aRemoteConfig, defaultA2aRemoteConfig } from './a2aRemote/controller';
import {
  DESKTOP_PRESENCE_STALE_AFTER_MS,
  DESKTOP_PRESENCE_STALE_CAP_MS,
  failOpenPresenceConfig,
  type PushPresenceSuppressionConfig,
} from './push/presence';

/**
 * Set by `wmux daemon run`, the foreground entry a service manager (systemd)
 * starts. A supervised daemon never exits on idle: the supervisor is there to
 * keep it reachable, and an idle exit would not be restarted.
 */
export const DAEMON_SUPERVISED_ENV = 'WMUX_DAEMON_SUPERVISED';

/** ~/.wmux directory (인스턴스 격리 suffix 반영 — main에서 상속된 WMUX_DATA_SUFFIX) */
export function getWmuxDir(): string {
  const home = os.homedir();
  assertNotLiveWmuxDataDir(home);
  return path.join(home, `.wmux${dataSuffix()}`);
}

/** Path to daemon config file */
export function getConfigPath(): string {
  return path.join(getWmuxDir(), 'config.json');
}

/** Resolve default shell for current platform */
function getDefaultShell(): string {
  if (process.platform === 'win32') {
    // Shared resolution (#183): same pwsh-7-first chain (incl. the Store
    // App Execution Alias) as ShellDetector and DaemonSessionManager.
    return getWindowsDefaultShell();
  }
  return process.env.SHELL || '/bin/sh';
}

/** Generate default pipe name for current platform (격리 suffix 반영).
 * P7: macOS/Linux 소켓은 홈 직하 대신 ~/.wmux{suffix}/ 하위 — shared 헬퍼가
 * 단일 진실 소스(클라이언트들과 lockstep). */
function getDefaultPipeName(): string {
  return getDaemonSocketPath();
}

/**
 * Substrate 3.0 lifecycle clamp bounds. Tier-2 resource floors stay
 * configurable, but can't be set to self-defeating values: a 0/negative
 * threshold, or a memory threshold above physical RAM, would silently
 * disable the protection (codex #9 — silent boot brick). Each knob clamps
 * to `[floor, cap]`; an absent or non-numeric value falls back to the
 * `createDefaultConfig` default PER-FIELD, without resetting the rest of
 * the file (codex #13 — a maxSessions typo must not nuke pipeName).
 */
const MAX_SESSIONS_FLOOR = 1;
const MAX_SESSIONS_CAP = 10_000;
const SUSPENDED_TTL_FLOOR_HOURS = 1;
const SUSPENDED_TTL_CAP_HOURS = 24 * 365; // 1 year — "permanent" = large, not 0
// Detached TTL bounds — same discipline as suspended. A floor of 1 h keeps
// an aggressively-set value from reaping a session mid-creation (create →
// detached → attach is normally milliseconds, but a renderer stall could
// widen that window). Cap mirrors suspended so "permanent" stays possible.
const DETACHED_TTL_FLOOR_HOURS = 1;
const DETACHED_TTL_CAP_HOURS = 24 * 365;
/** Idle window for ring hibernation (BufferHibernation.ts): 0 = off, capped at a year. */
const HIBERNATE_IDLE_CAP_HOURS = 24 * 365;
const MEM_WARN_FLOOR_MB = 128;
const MEM_REAP_FLOOR_MB = 192;
const MEM_BLOCK_FLOOR_MB = 256;
// app-weight P1 idle-CPU knobs. Liveness floor 5 s = the pre-P1 cadence (a
// lower value would only add tasklist spawn load); cap 120 s keeps the
// supervision death-detection SLA within ~2 min. Snapshot floor 10 s guards
// disk churn; cap 10 min bounds crash-recovery staleness.
const LIVENESS_INTERVAL_FLOOR_SEC = 5;
const LIVENESS_INTERVAL_CAP_SEC = 120;
// The same sweep served by the native process table (Windows): no spawn, so
// a lower floor, but 2 s rather than 1 s — nothing measured needs faster.
const NATIVE_LIVENESS_INTERVAL_FLOOR_SEC = 2;
const SNAPSHOT_INTERVAL_FLOOR_SEC = 10;
const SNAPSHOT_INTERVAL_CAP_SEC = 600;

/**
 * Coerce a lifecycle knob to a finite integer within `[min, max]`. An
 * absent (`undefined`) or non-numeric/`NaN`/`Infinity` value falls back to
 * `def` — this is the per-field backfill. A finite out-of-range value is
 * clamped (floored toward `min`, capped at `max`); `0`/negative therefore
 * lands on `min`, never "off" (these floors have no disable, unlike
 * `idleShutdownMinutes`).
 */
function clampLifecycle(raw: unknown, def: number, min: number, max: number): number {
  // Fall back to the default for an absent/non-numeric value, then clamp the
  // RESULT — default included — to [min, max]. Clamping the fallback matters
  // on a box with less RAM than a memory default: an omitted memBlockMb must
  // still cap at physical RAM, not sit above it and silently disable the
  // guard (codex P3).
  const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : def;
  return Math.min(Math.max(Math.floor(v), min), max);
}

/** Build a DaemonConfig with all defaults */
export function createDefaultConfig(): DaemonConfig {
  return {
    version: 1,
    daemon: {
      pipeName: getDefaultPipeName(),
      logLevel: 'info',
      autoStart: true,
      idleShutdownMinutes: 5,
      memWarnMb: 500,
      memReapMb: 750,
      memBlockMb: 1024,
      livenessIntervalSec: 15,
      nativeLivenessIntervalSec: 3,
      snapshotIntervalSec: 30,
    },
    session: {
      defaultShell: getDefaultShell(),
      defaultCols: 120,
      defaultRows: 30,
      bufferSizeMb: 8,
      bufferMaxMb: 64,
      deadSessionTtlHours: 24,
      deadSessionDumpBuffer: true,
      maxSessions: 200,
      suspendedTtlHours: 7 * 24,
      // Idle detached shells (closed pane, no client) reaped after 8 h of
      // inactivity — survives a workday gap, kills overnight orphans (#557).
      // lastActivity is bumped on PTY output, so an active detached session
      // (e.g. a running build) never hits this.
      detachedTtlHours: 8,
      hibernateIdleHours: 24,
      // ringCompression: absent, so Labs decides (RING_COMPRESSION_DEFAULT_MIGRATION).
    },
    // Channel retention — the trash empties itself after 30 days (it only
    // finishes deletions a human started), while auto-trashing archived
    // channels stays off (it would discard records nobody chose to discard).
    channels: {
      trashTtlHours: CHANNEL_TRASH_TTL_HOURS_DEFAULT,
      autoTrashArchivedHours: CHANNEL_AUTO_TRASH_ARCHIVED_HOURS_DEFAULT,
    },
    // LanLink control plane (PR-3) — OFF by default, explicit opt-in. NIC null
    // until the user selects one; port omitted (PR-4 picks a default).
    lanlink: defaultLanLinkConfig(),
    // Cross-host A2A listener — OFF by default, explicit opt-in.
    a2aRemote: defaultA2aRemoteConfig(),
    // Browser automation control (issue #613). CDP remote-debugging port is
    // enabled by default — it drives webview-based browser automation, a core
    // feature. The slice exists so the port can be closed by config without an
    // environment variable (see SECURITY.md §3 for the same-user threat model).
    browser: { cdp: { enabled: true } },
    // #783 — PreToolUse permission gate. Defaults to high-risk tools only.
    gate: createDefaultGateConfig(),
    // A fresh config already has every migration's result in its defaults.
    appliedMigrations: [GATE_POWERSHELL_MIGRATION, RING_COMPRESSION_DEFAULT_MIGRATION],
    // Outbound webhook/ntfy notifications. Empty = off; written out so a fresh
    // config.json shows operators the key exists without turning anything on.
    notifySinks: [],
    // Presence-based push suppression. ON by default: a phone buzz while the
    // user is looking at the desktop inbox is noise. Every uncertainty still
    // sends — see `daemon/push/presence.ts`.
    pushPresenceSuppression: {
      enabled: true,
      staleAfterMs: DESKTOP_PRESENCE_STALE_AFTER_MS,
    },
  };
}

/**
 * Per-field backfill for `pushPresenceSuppression` (same discipline as
 * `browser.cdp`). `validateConfig` ignores the slice, so a garbage value here
 * can never trigger the whole-file reset.
 *
 * Exactly what happens, so the doc and the code cannot drift:
 *
 * - An ABSENT slice, or an absent `enabled`, takes `defaults.enabled` — which
 *   is `true` for a config file that merely predates the feature, and `false`
 *   for the error paths that pass `failOpenPresenceConfig()`. Absence in a
 *   readable file is a preference; absence because nothing could be read is
 *   not, and only the caller can tell those apart.
 * - A non-boolean `enabled` is garbage rather than a preference, and garbage
 *   resolves toward SENDING: suppression goes off.
 * - `staleAfterMs` is clamped to `(0, DESKTOP_PRESENCE_STALE_CAP_MS]`. A huge
 *   finite value is not a preference either — it is permanent suppression off
 *   one ancient focus report. Absent/non-numeric takes the default; `0` or
 *   negative is preserved and read by `isDesktopPresent` as "never fresh",
 *   which sends.
 */
function coercePushPresenceSuppression(
  raw: unknown,
  defaults: PushPresenceSuppressionConfig,
): PushPresenceSuppressionConfig {
  const slice = (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {});
  const enabledRaw = slice['enabled'];
  const staleRaw = slice['staleAfterMs'];
  const stale =
    typeof staleRaw === 'number' && Number.isFinite(staleRaw)
      ? Math.floor(staleRaw)
      : defaults.staleAfterMs;
  return {
    enabled:
      enabledRaw === undefined
        ? defaults.enabled
        : typeof enabledRaw === 'boolean'
          ? enabledRaw
          : false,
    staleAfterMs: Math.min(stale, DESKTOP_PRESENCE_STALE_CAP_MS),
  };
}

/**
 * Read `pushPresenceSuppression` WITHOUT the repair behaviour of `loadConfig`.
 *
 * `loadConfig` creates a missing config.json and runs migrations that write
 * it, and it is a full backfill of every slice: too much for a per-approval
 * read on the push path, where an unlucky moment (a half-written file, a
 * transient EIO) must not decide anything beyond one notification. This
 * reads, never writes, and resolves every failure to
 * `failOpenPresenceConfig()`, i.e. send the push.
 */
export function readPushPresenceSuppression(): PushPresenceSuppressionConfig {
  const failOpen = failOpenPresenceConfig();
  try {
    const raw = stripBom(fs.readFileSync(getConfigPath(), 'utf-8'));
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return failOpen;
    const slice = (parsed as Record<string, unknown>)['pushPresenceSuppression'];
    // A file that simply predates the feature is not an error — it gets the
    // shipped default (ON). Only unreadable/unparseable lands on fail-open.
    return coercePushPresenceSuppression(slice, {
      enabled: true,
      staleAfterMs: DESKTOP_PRESENCE_STALE_AFTER_MS,
    });
  } catch {
    return failOpen;
  }
}

/**
 * Read the `leases` slice (shared/leases LeaseLimits) WITHOUT the repair
 * behaviour of `loadConfig`: the lease sweep reads it every pass, so a read
 * never writes, and an absent file, slice or field — or an unreadable file —
 * gets the shipped defaults.
 */
export function readLeaseLimits(): LeaseLimits {
  try {
    const raw = stripBom(fs.readFileSync(getConfigPath(), 'utf-8'));
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    const slice = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)['leases']
      : undefined;
    return coerceLeaseLimits(slice);
  } catch {
    return coerceLeaseLimits(undefined);
  }
}

/**
 * Per-field backfill for the `channels` retention slice. Same discipline as the
 * lifecycle knobs: absent → default, garbage → the SAFE reading rather than the
 * default. "Safe" here is asymmetric on purpose — a garbage `trashTtlHours`
 * becomes `0` (keep everything) instead of silently reverting to a 30-day
 * delete schedule the operator did not ask for. Negative values clamp to `0`
 * for the same reason; there is no upper clamp, since "very long" is exactly
 * the value a cautious operator should be able to set.
 */
function coerceChannelRetention(
  raw: unknown,
  defaults: ChannelRetentionConfig,
): ChannelRetentionConfig {
  // Mirrors `normalizeRetentionHours` in ChannelService: a deliberate sub-hour
  // value rounds UP to one hour instead of flooring to `0`, so asking for an
  // aggressive schedule cannot be read as "disabled". Only an exact `0` is off.
  const hours = (v: unknown, def: number): number => {
    if (v === undefined) return def;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 0;
    if (v > 0 && v < 1) return 1;
    return Math.floor(v);
  };
  const slice = (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {});
  return {
    trashTtlHours: hours(slice['trashTtlHours'], defaults.trashTtlHours),
    autoTrashArchivedHours: hours(
      slice['autoTrashArchivedHours'],
      defaults.autoTrashArchivedHours,
    ),
  };
}

/**
 * Per-field backfill for the `browser.cdp` slice (issue #613). Same discipline
 * as the channels retention: `validateConfig` deliberately ignores this field,
 * so a garbage value here can never trigger the whole-file reset. Absent or
 * malformed → the default (CDP enabled), preserving the behaviour every prior
 * config.json shipped with. A boolean `enabled` is honoured verbatim.
 */
function coerceBrowserCdp(raw: unknown, defaults: BrowserCdpConfig): BrowserCdpConfig {
  const slice = (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {});
  const cdpRaw = slice['cdp'];
  const cdp = (cdpRaw !== null && typeof cdpRaw === 'object' && !Array.isArray(cdpRaw)
    ? (cdpRaw as Record<string, unknown>)
    : {});
  const enabledRaw = cdp['enabled'];
  return {
    cdp: {
      enabled: typeof enabledRaw === 'boolean' ? enabledRaw : defaults.cdp.enabled,
    },
  };
}

/**
 * The notify path's READ-ONLY view of `notifySinks`.
 *
 * Deliberately not `loadConfig()`. That function is a boot-time loader: it
 * creates a missing config.json, runs migrations that write it, and backfills
 * every slice, which is right when the daemon is starting and too much for a
 * per-notification hot path. Nothing here writes, creates a directory, or
 * mutates anything.
 *
 * Cached on (mtimeMs, size) so the steady state is one `stat` per notification
 * rather than a full read+parse, while a `wmux` config edit still takes effect
 * on the next event without a daemon restart.
 *
 * A failure degrades to "no sinks" — the same OFF that an absent key means.
 */
let notifySinksCache: { mtimeMs: number; size: number; sinks: NotifySinkConfig[] } | null = null;

export function readNotifySinks(
  log?: (level: 'warn', message: string) => void,
): NotifySinkConfig[] {
  const configPath = getConfigPath();
  try {
    const stat = fs.statSync(configPath);
    if (
      notifySinksCache &&
      notifySinksCache.mtimeMs === stat.mtimeMs &&
      notifySinksCache.size === stat.size
    ) {
      return notifySinksCache.sinks;
    }
    const raw = stripBom(fs.readFileSync(configPath, 'utf-8'));
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      // Same prototype-pollution guard loadConfig uses.
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    const slice =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['notifySinks']
        : undefined;
    // Coercion warnings ride the caller's logger, and the cache means they are
    // emitted once per config EDIT rather than once per notification.
    const sinks = coerceNotifySinks(slice, log);
    notifySinksCache = { mtimeMs: stat.mtimeMs, size: stat.size, sinks };
    return sinks;
  } catch {
    // No file, unreadable, or unparseable — all mean "no sinks" here, and none
    // of them means "rewrite the operator's config". The cache is cleared so a
    // repaired file is picked up rather than shadowed by a stale entry.
    notifySinksCache = null;
    return [];
  }
}

/** Test seam: forget the mtime cache so a rewritten temp config is re-read. */
export function resetNotifySinksCache(): void {
  notifySinksCache = null;
}

/**
 * Drops the `session.ringCompression: false` older daemons wrote into each
 * config.json they created. Nobody chose it, and it changed nothing on the
 * Rust terminal core; once it is gone, compression follows Labs (on by
 * default), and a `false` set after this turns it off. Only a file that
 * already carries the gate migration's id is one a daemon wrote: a `false`
 * in a hand-written or provisioned file stays.
 */
export const RING_COMPRESSION_DEFAULT_MIGRATION = 'ring-compression-default';

/** #1939 — set once a migration's save failed in this process. */
let gateMigrationSaveFailed = false;

/** Test seam: let the gate migration try its save again. */
export function resetGateMigrationSaveFailure(): void {
  gateMigrationSaveFailed = false;
}

/**
 * Marks a config built by `failClosedConfig`. Enumerable, so an object spread
 * of a stand-in (`{ ...config, a2aRemote }`) is still one; `JSON.stringify`
 * skips symbol keys, so it never reaches disk either way.
 */
const FAIL_CLOSED = Symbol('wmux.config.failClosed');

/**
 * Why config.json could not be used, for the stand-in `loadConfig` returned
 * then; undefined for any other config. Saving a stand-in is refused,
 * whenever it is tried: a process that started on one keeps it until it
 * restarts, and writing it would replace the user's file (perhaps fixed by
 * then) with defaults.
 */
export function failClosedReason(config: DaemonConfig): string | undefined {
  const reason = (config as unknown as Record<symbol, unknown>)[FAIL_CLOSED];
  return typeof reason === 'string' ? reason : undefined;
}

export function isFailClosedConfig(config: DaemonConfig): boolean {
  return failClosedReason(config) !== undefined;
}

/** The last unusable-file warning, so the daemon (which loads on every hook signal) logs it once. */
let lastUnusableWarning: string | null = null;

/** Test seam: forget the last unusable-file warning. */
export function resetUnusableConfigWarning(): void {
  lastUnusableWarning = null;
}

/**
 * What a process runs on when config.json exists but cannot be used. The
 * defaults, except where the default is the open side of something the file
 * may have closed:
 *
 * - `browser.cdp.enabled` → off (the default is on).
 * - `phoneDecisions` → both channels off (the defaults are on); approvals
 *   then take the plain decline path a daemon without the channels serves.
 *
 * The live reapers delete nothing the file may have kept for longer either:
 * the channel trash is kept (`trashTtlHours` 0), and detached and suspended
 * sessions for a year rather than 8 h and 7 days. (`deadSessionTtlHours` is
 * left alone: it is stamped into each new session's metadata at create time,
 * so a stand-in value would outlive the stand-in.)
 *
 * The rest already default to the closed side: `lanlink` and `a2aRemote` are
 * off, `notifySinks` is empty. `gate` gates the default high-risk tools; tools
 * the file added to it cannot be known from a file that cannot be read.
 */
function failClosedConfig(reason: string): DaemonConfig {
  const config = createDefaultConfig();
  config.browser = { cdp: { enabled: false } };
  config.phoneDecisions = { native: false, stepwise: false };
  config.channels = { ...(config.channels as ChannelRetentionConfig), trashTtlHours: 0 };
  config.session.detachedTtlHours = DETACHED_TTL_CAP_HOURS;
  config.session.suspendedTtlHours = SUSPENDED_TTL_CAP_HOURS;
  (config as unknown as Record<symbol, unknown>)[FAIL_CLOSED] = reason;
  return config;
}

/**
 * config.json exists but cannot be used: leave it as it is, warn once per
 * failure, and run on the fail-closed stand-in.
 */
function unusableConfigFallback(configPath: string, reason: string): DaemonConfig {
  const warning =
    `[daemon/config] ${configPath} could not be used (${reason}). It is left unchanged; ` +
    'until it is fixed, wmux runs with its defaults, with browser CDP and phone decisions off, ' +
    'and keeps detached and suspended sessions and the channel trash. CDP comes back on the ' +
    'first start after the fix.';
  if (warning !== lastUnusableWarning) console.warn(warning);
  lastUnusableWarning = warning;
  return failClosedConfig(`${configPath} could not be used (${reason})`);
}

/** Read attempts for a config.json that Windows reports as locked. */
export const CONFIG_READ_ATTEMPTS = 3;
const CONFIG_READ_RETRY_MS = 100;
/** What an antivirus scanner or indexer holding the file briefly looks like on Windows. */
const LOCKED_FILE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Blocking wait between read attempts (the readers are synchronous). */
const blockingSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
let configReadSleep = blockingSleep;

/** Test seam: replace the wait between read attempts; no argument restores it. */
export function setConfigReadSleepForTest(sleep?: (ms: number) => void): void {
  configReadSleep = sleep ?? blockingSleep;
}

/**
 * Paths whose last read ended locked. The daemon loads config.json on every
 * hook signal, so a lock that does not clear (a deny-read ACL reads as EPERM
 * too) must not cost every call the full wait: once a streak of attempts
 * ends locked, later reads try once, until one succeeds.
 */
const lockedStreak = new Set<string>();

/** Test seam: forget locked-read streaks. */
export function resetConfigReadStreaks(): void {
  lockedStreak.clear();
}

/** A file that was locked and then gone: being replaced, not missing. */
class VanishedWhileLocked extends Error {
  readonly code = 'EVANISHED';
}

/**
 * Read config.json. On Windows a file that is locked for a moment (an
 * antivirus scan, the search indexer) is read up to CONFIG_READ_ATTEMPTS
 * times about 100 ms apart, so one unlucky boot doesn't run the whole session
 * with CDP off, and a save isn't refused over it. Only those read errors are
 * retried; a file that reads but doesn't parse or validate is answered at once.
 *
 * ENOENT after a lock is a file being replaced: an editor that saves by
 * delete and recreate leaves it delete-pending, which reads as EPERM. The
 * remaining attempts wait for the new file; if it isn't there by then, the
 * read fails as "being replaced" rather than "missing", which would write the
 * defaults into the middle of that save. The same holds for the first read
 * after a locked streak, once: the streak ends there, so a file that really
 * was deleted is created with the defaults on the load after.
 */
function readConfigFile(configPath: string): string {
  const inStreak = lockedStreak.has(configPath);
  const attempts = process.platform === 'win32' && !inStreak ? CONFIG_READ_ATTEMPTS : 1;
  let wasLocked = inStreak;
  for (let attempt = 1; ; attempt++) {
    try {
      const raw = fs.readFileSync(configPath, 'utf-8');
      lockedStreak.delete(configPath);
      return raw;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      const vanished = code === 'ENOENT' && wasLocked;
      if (!vanished && (process.platform !== 'win32' || !LOCKED_FILE_CODES.has(code))) throw err;
      wasLocked = true;
      if (attempt >= attempts) {
        if (vanished) {
          lockedStreak.delete(configPath);
          throw new VanishedWhileLocked(
            `${configPath} was locked, then gone: it was being replaced while wmux read it; restart wmux if browser automation stays off`,
          );
        }
        lockedStreak.add(configPath);
        throw err;
      }
      configReadSleep(CONFIG_READ_RETRY_MS);
    }
  }
}

/**
 * Why the config.json on disk could not be used, or null when it is usable or
 * absent. A JSON parse with the same reviver, then `configProblem`.
 */
function diskConfigProblem(configPath: string): string | null {
  let raw: string;
  try {
    raw = readConfigFile(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return err instanceof Error ? err.message : String(err);
  }
  try {
    return configProblem(fillAbsentRequiredFields(parseConfigText(raw), createDefaultConfig()));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** JSON.parse of config.json text: BOM stripped, prototype-pollution guard. */
function parseConfigText(raw: string): unknown {
  return JSON.parse(stripBom(raw), (key, value) => {
    // Prototype pollution guard (mirrors SessionManager pattern)
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
    return value;
  });
}

/**
 * Ensure ~/.wmux directory exists, then load config.json.
 *
 * A missing file is created with the defaults. A file that exists but cannot
 * be read, parsed or validated is never rewritten: this returns a fail-closed
 * config instead (see `failClosedConfig`) and logs one warning naming the
 * file and the error.
 */
export function loadConfig(): DaemonConfig {
  const dir = getWmuxDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const configPath = getConfigPath();
  const defaults = createDefaultConfig();

  let raw: string;
  try {
    raw = readConfigFile(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      lastUnusableWarning = null;
      saveConfig(defaults);
      return defaults;
    }
    return unusableConfigFallback(configPath, err instanceof Error ? err.message : String(err));
  }

  let parsed: unknown;
  try {
    parsed = parseConfigText(raw);
  } catch (err) {
    return unusableConfigFallback(configPath, err instanceof Error ? err.message : String(err));
  }

  // Absent is not garbage: a file holding only the keys someone set (the
  // documented `browser.cdp.enabled = false`) gets the required fields it
  // lacks from the defaults. A field present with the wrong type is still
  // refused below, untouched.
  parsed = fillAbsentRequiredFields(parsed, defaults);
  const invalid = configProblem(parsed);
  if (invalid !== null) return unusableConfigFallback(configPath, invalid);
  lastUnusableWarning = null;

  try {
    const config = parsed as DaemonConfig;

    // P7 마이그레이션: config.json에 박제된 pipeName이 "구버전 기본값"
    // (`~/.wmux-daemon{suffix}.sock`)이면 새 기본값(`~/.wmux{suffix}/daemon.sock`)
    // 으로 재작성한다. 사용자가 직접 커스텀한 pipeName은 그대로 존중. 실행 중인
    // 구데몬과의 호환은 데몬이 부팅 시 쓰는 daemon-pipe 힌트 파일이 담당하므로
    // 여기서는 다음 데몬 부팅부터 새 경로로 바인드되게만 하면 된다.
    if (process.platform !== 'win32' && config.daemon.pipeName === getLegacyDaemonSocketPath()) {
      config.daemon.pipeName = getDaemonSocketPath();
      saveConfig(config);
    }

    // #1939 — one-time gate migration: PowerShell joins a stored gatedTools
    // array wherever Bash is gated (coerceGate uses a stored array as is, so the
    // new default would never reach it). Like P7 above it runs on the RAW parsed
    // file, before any backfill, so the save below writes back only what the
    // user had plus this change — an absent gate slice stays absent and keeps
    // tracking the defaults. The id is persisted even when nothing changed:
    // from then on the list is the user's, and a PowerShell they remove stays
    // removed.
    const appliedMigrations = Array.isArray(config.appliedMigrations)
      ? config.appliedMigrations.filter((m): m is string => typeof m === 'string')
      : [];
    const pending: string[] = [];
    if (!appliedMigrations.includes(GATE_POWERSHELL_MIGRATION)) {
      config.gate = migrateGateForPowerShell(config.gate) as DaemonConfig['gate'];
      pending.push(GATE_POWERSHELL_MIGRATION);
    }
    let dropRingFalse = false;
    if (!appliedMigrations.includes(RING_COMPRESSION_DEFAULT_MIGRATION)) {
      dropRingFalse = config.session.ringCompression === false && appliedMigrations.includes(GATE_POWERSHELL_MIGRATION);
      pending.push(RING_COMPRESSION_DEFAULT_MIGRATION);
    }
    if (pending.length > 0) {
      config.appliedMigrations = [...appliedMigrations, ...pending];
      if (dropRingFalse) delete config.session.ringCompression;
      // The daemon calls loadConfig on every hook signal. When the file cannot
      // be written, the migrated list still applies in memory on each load, but
      // the write (and its error log) is tried once per process, not per call.
      let saved = false;
      if (!gateMigrationSaveFailed) {
        try {
          saveConfigOrThrow(config);
          saved = true;
        } catch (err) {
          gateMigrationSaveFailed = true;
          console.error('[daemon/config] Failed to save the gate migration; it applies in memory until a restart:', err);
        }
      }
      // Compression is not turned on behind a file that still says false, and
      // the migration stays pending: a later save (`wmux gate`) must not write
      // that false together with the id that would keep it for good.
      if (dropRingFalse && !saved) {
        config.session.ringCompression = false;
        config.appliedMigrations = config.appliedMigrations.filter((m) => m !== RING_COMPRESSION_DEFAULT_MIGRATION);
      }
    }

    // Enforce upper bound on buffer size to prevent excessive memory usage.
    // Hard cap at 256 MB regardless of bufferMaxMb setting (the native snapshot takes up to it).
    const effectiveMax = Math.min(config.session.bufferMaxMb, RING_HARD_CAP_MB);
    if (config.session.bufferSizeMb > effectiveMax) {
      console.warn(`[daemon/config] bufferSizeMb (${config.session.bufferSizeMb}) exceeds max (${effectiveMax}), capping`);
      config.session.bufferSizeMb = effectiveMax;
    }

    // ── Substrate 3.0 lifecycle knobs: per-field backfill + clamp ──
    // validateConfig deliberately ignores these fields, so a garbage value
    // here can never trigger the whole-file reset above (that path stays
    // reserved for core-structure breakage). Here: absent (old config.json)
    // → default; out-of-range → clamped; valid → preserved. Defaults come
    // from `defaults` (createDefaultConfig) — the single source of truth.
    config.session.maxSessions = clampLifecycle(
      config.session.maxSessions, defaults.session.maxSessions,
      MAX_SESSIONS_FLOOR, MAX_SESSIONS_CAP,
    );
    config.session.suspendedTtlHours = clampLifecycle(
      config.session.suspendedTtlHours, defaults.session.suspendedTtlHours,
      SUSPENDED_TTL_FLOOR_HOURS, SUSPENDED_TTL_CAP_HOURS,
    );
    config.session.detachedTtlHours = clampLifecycle(
      config.session.detachedTtlHours, defaults.session.detachedTtlHours,
      DETACHED_TTL_FLOOR_HOURS, DETACHED_TTL_CAP_HOURS,
    );
    // 0 = off, so it cannot go through clampLifecycle's floor; fractions are
    // kept (a short window is how the feature is exercised by hand).
    const hibernateIdleHours = config.session.hibernateIdleHours;
    config.session.hibernateIdleHours =
      typeof hibernateIdleHours === 'number' && Number.isFinite(hibernateIdleHours) && hibernateIdleHours >= 0
        ? Math.min(hibernateIdleHours, HIBERNATE_IDLE_CAP_HOURS)
        : defaults.session.hibernateIdleHours;
    // Absent (or not a boolean) leaves it to Labs; never backfilled, so a
    // later save does not write a `false` nobody chose.
    if (typeof config.session.ringCompression !== 'boolean') delete config.session.ringCompression;
    // app-weight P1 idle-CPU knobs — same per-field backfill + clamp.
    config.daemon.livenessIntervalSec = clampLifecycle(
      config.daemon.livenessIntervalSec, defaults.daemon.livenessIntervalSec!,
      LIVENESS_INTERVAL_FLOOR_SEC, LIVENESS_INTERVAL_CAP_SEC,
    );
    config.daemon.nativeLivenessIntervalSec = clampLifecycle(
      config.daemon.nativeLivenessIntervalSec, defaults.daemon.nativeLivenessIntervalSec!,
      NATIVE_LIVENESS_INTERVAL_FLOOR_SEC, LIVENESS_INTERVAL_CAP_SEC,
    );
    config.daemon.snapshotIntervalSec = clampLifecycle(
      config.daemon.snapshotIntervalSec, defaults.daemon.snapshotIntervalSec!,
      SNAPSHOT_INTERVAL_FLOOR_SEC, SNAPSHOT_INTERVAL_CAP_SEC,
    );

    // Memory triple: floor + absolute upper cap (physical RAM). A threshold
    // above total RAM can never trip, silently disabling the protection;
    // clamp it to RAM. The cap never drops below the block floor so a tiny
    // box (RAM < floor) still keeps the floor.
    const totalMemMb = Math.floor(os.totalmem() / 1024 / 1024);
    const memCap = Math.max(MEM_BLOCK_FLOOR_MB, totalMemMb);
    // codex #9: a block threshold below the sane floor would permanently
    // refuse new sessions on boot (RSS never drops under it) — and silently.
    // Detect BEFORE clampLifecycle rewrites it, then warn loudly.
    if (
      typeof config.daemon.memBlockMb === 'number' &&
      Number.isFinite(config.daemon.memBlockMb) &&
      config.daemon.memBlockMb < MEM_BLOCK_FLOOR_MB
    ) {
      console.warn(
        `[daemon/config] memBlockMb (${config.daemon.memBlockMb}MB) is below the safe floor ` +
          `${MEM_BLOCK_FLOOR_MB}MB — clamping to ${MEM_BLOCK_FLOOR_MB}MB to avoid silently ` +
          `bricking new-session creation.`,
      );
    }
    const memWarn = clampLifecycle(config.daemon.memWarnMb, defaults.daemon.memWarnMb, MEM_WARN_FLOOR_MB, memCap);
    let memReap = clampLifecycle(config.daemon.memReapMb, defaults.daemon.memReapMb, MEM_REAP_FLOOR_MB, memCap);
    let memBlock = clampLifecycle(config.daemon.memBlockMb, defaults.daemon.memBlockMb, MEM_BLOCK_FLOOR_MB, memCap);
    // Order invariant warn ≤ reap ≤ block, corrected AFTER per-field clamp
    // (a per-field floor can invert a user's ordering). Raise reap/block to
    // preserve the escalation ladder rather than lowering warn.
    memReap = Math.max(memReap, memWarn);
    memBlock = Math.max(memBlock, memReap);
    config.daemon.memWarnMb = memWarn;
    config.daemon.memReapMb = memReap;
    config.daemon.memBlockMb = memBlock;

    // ── LanLink control plane (PR-3): per-field backfill ──
    // Same discipline as the lifecycle knobs above. validateConfig deliberately
    // never inspects `lanlink`, so an old config.json (no lanlink key) reaches
    // here untouched; coerceLanLinkConfig degrades an absent/garbage slice to the
    // OFF default WITHOUT touching any sibling field (a malformed lanlink must not
    // nuke pipeName). enabled defaults OFF — explicit opt-in.
    config.lanlink = coerceLanLinkConfig(config.lanlink, defaults.lanlink ?? defaultLanLinkConfig());
    // Cross-host A2A listener: same per-field backfill, OFF by default.
    config.a2aRemote = coerceA2aRemoteConfig(config.a2aRemote, defaults.a2aRemote ?? defaultA2aRemoteConfig());

    // ── Channel retention: per-field backfill (same discipline as lanlink) ──
    config.channels = coerceChannelRetention(
      config.channels,
      defaults.channels ?? {
        trashTtlHours: CHANNEL_TRASH_TTL_HOURS_DEFAULT,
        autoTrashArchivedHours: CHANNEL_AUTO_TRASH_ARCHIVED_HOURS_DEFAULT,
      },
    );

    // ── Browser CDP control (issue #613): per-field backfill ──
    // Absent slice (old config.json) → default enabled, preserving every prior
    // install's behaviour. A malformed slice degrades to enabled too, never
    // silently disabling browser automation. validateConfig ignores the field.
    // (A file that cannot be parsed at all is a different case: see
    // failClosedConfig, which turns CDP off.)
    config.browser = coerceBrowserCdp(config.browser, defaults.browser ?? { cdp: { enabled: true } });

    // ── Gate control (#783): per-field backfill ──
    // Absent slice (old config.json) → DEFAULT_GATED_TOOLS. A malformed slice
    // degrades to the defaults too, never silently disabling the gate.
    config.gate = coerceGate(config.gate);

    // ── Outbound notification sinks: per-field backfill ──
    // Absent slice (every config.json written before this existed) → an empty
    // list, i.e. no outbound traffic. Degrading to "off" rather than to a
    // default is the point: a sink the operator did not configure would be a
    // connection they did not ask for. validateConfig ignores the field, so a
    // malformed entry drops on its own without resetting the file.
    config.notifySinks = coerceNotifySinks(config.notifySinks, (level, message) => {
      console.warn(`[daemon/config] ${level}: ${message}`);
    });

    // ── Presence-based push suppression: per-field backfill ──
    // Absent slice (old config.json) → ON with the default freshness window.
    config.pushPresenceSuppression = coercePushPresenceSuppression(
      config.pushPresenceSuppression,
      defaults.pushPresenceSuppression ?? {
        enabled: true,
        staleAfterMs: DESKTOP_PRESENCE_STALE_AFTER_MS,
      },
    );

    return config;
  } catch (err) {
    // A throw while backfilling a parsed, valid file is a wmux bug, not the
    // user's file: still never rewrite it.
    return unusableConfigFallback(configPath, err instanceof Error ? err.message : String(err));
  }
}

/** Atomic write: .tmp then rename (mirrors SessionManager pattern) */
export function saveConfig(config: DaemonConfig): void {
  const configPath = getConfigPath();
  // A refused save throws like a directory that cannot be created: both are
  // the caller's to report, never a write failure to log and move past.
  refuseUnsafeSave(config, configPath);
  // A directory that cannot be created still throws, as it always did.
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  try {
    writeConfigFile(config, configPath);
  } catch (err) {
    console.error('[daemon/config] Failed to save config:', err);
  }
}

/**
 * `saveConfig` that reports failure: for callers that must not change their
 * in-memory state unless the write landed.
 */
export function saveConfigOrThrow(config: DaemonConfig): void {
  const configPath = getConfigPath();
  refuseUnsafeSave(config, configPath);
  writeConfigFile(config, configPath);
}

function writeConfigFile(config: DaemonConfig, configPath: string): void {
  const tmpPath = configPath + '.tmp';
  const dir = path.dirname(configPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  try {
    // Note: mode is no-op on Windows; use icacls for NTFS ACLs
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

/**
 * A config.json that cannot be used is never written over: not with a
 * fail-closed stand-in (whatever the file holds by now), and not with any
 * other config while the file on disk is the unusable one, which may be an
 * edit in progress. Checked at save time, so a file fixed since saves again.
 */
function refuseUnsafeSave(config: DaemonConfig, configPath: string): void {
  const standIn = failClosedReason(config);
  if (standIn !== undefined) {
    throw new Error(`wmux started while ${standIn}, so it does not write over that file. Fix the file, restart wmux, then try again.`);
  }
  const problem = diskConfigProblem(configPath);
  if (problem !== null) {
    throw new Error(`${configPath} could not be used (${problem}), so wmux does not write over it. Fix the file, then try again.`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A parsed config.json object with the required fields it LACKS taken from the
 * defaults: `version`, a missing `daemon` or `session` section, and a
 * missing key inside either. Every key the file has is kept as it is, wrong
 * type included, so `configProblem` still refuses a present field that is not
 * usable. Anything that is not a JSON object is returned unchanged. The result
 * is used in memory; a later save (a migration) writes the user's own keys
 * plus these filled ones.
 */
export function fillAbsentRequiredFields(parsed: unknown, defaults: DaemonConfig): unknown {
  if (!isPlainObject(parsed)) return parsed;
  const out: Record<string, unknown> = { ...parsed };
  if (out['version'] === undefined) out['version'] = defaults.version;
  for (const section of ['daemon', 'session'] as const) {
    const own = out[section];
    const fallback = defaults[section] as unknown as Record<string, unknown>;
    if (own === undefined) {
      out[section] = { ...fallback };
    } else if (isPlainObject(own)) {
      const merged: Record<string, unknown> = { ...own };
      for (const [key, value] of Object.entries(fallback)) {
        if (merged[key] === undefined) merged[key] = value;
      }
      out[section] = merged;
    }
    // Present but not an object: left for configProblem to refuse.
  }
  return out;
}

/**
 * Structural validation: what makes the file unusable, naming the field, or
 * null when the required fields exist with the right types.
 */
function configProblem(parsed: unknown): string | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'the top level is not a JSON object';
  const obj = parsed as Record<string, unknown>;
  const wrong = (field: string, want: string): string => `${field} is missing or is not ${want}`;

  if (typeof obj['version'] !== 'number') return wrong('version', 'a number');

  // daemon section
  const daemon = obj['daemon'];
  if (typeof daemon !== 'object' || daemon === null) return wrong('daemon', 'an object');
  const d = daemon as Record<string, unknown>;
  if (typeof d['pipeName'] !== 'string') return wrong('daemon.pipeName', 'a string');
  if (typeof d['logLevel'] !== 'string') return wrong('daemon.logLevel', 'a string');
  if (typeof d['autoStart'] !== 'boolean') return wrong('daemon.autoStart', 'a boolean');
  // idleShutdownMinutes is optional, but if present must be a finite number.
  // The post-validate path below still clamps to a sensible range — this
  // gate just rejects garbage like {"idleShutdownMinutes": "five"}.
  if (
    d['idleShutdownMinutes'] !== undefined &&
    (typeof d['idleShutdownMinutes'] !== 'number' || !Number.isFinite(d['idleShutdownMinutes'] as number))
  ) return 'daemon.idleShutdownMinutes is not a finite number';

  // session section
  const session = obj['session'];
  if (typeof session !== 'object' || session === null) return wrong('session', 'an object');
  const s = session as Record<string, unknown>;
  if (typeof s['defaultShell'] !== 'string') return wrong('session.defaultShell', 'a string');
  for (const field of ['defaultCols', 'defaultRows', 'bufferSizeMb', 'bufferMaxMb', 'deadSessionTtlHours']) {
    if (typeof s[field] !== 'number') return wrong(`session.${field}`, 'a number');
  }
  if (typeof s['deadSessionDumpBuffer'] !== 'boolean') return wrong('session.deadSessionDumpBuffer', 'a boolean');

  return null;
}
