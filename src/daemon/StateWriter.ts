import fs from 'node:fs';
import path from 'node:path';
import type { DaemonSession, DaemonState } from './types';
import {
  atomicReadJSONSync,
  atomicWriteJSON,
  atomicWriteJSONSync,
  createMigrator,
  DAEMON_STATE_REGISTRY,
  BACKUP_SUFFIXES,
  stateSlotsOnDisk,
} from './util/atomicWrite';
import { keptCopiesOf } from './util/atomicWrite/quarantine';
import { AsyncQueue } from './util/AsyncQueue';
import { stripCredentialValues } from '../shared/envFilter';
import { isPidAlive } from './phantomExit';
import { isUsableResumeBinding, isPlausibleResumeSessionId } from '../shared/agentResume';
import { healCrossProviderBinding } from './transcript/healResumeBinding';
import { suspendedClockMs, LAYOUT_HELD_TTL_HOURS } from './heldSessions';
import { REMOTE_DURABLE_MARKER, REMOTE_DURABLE_TTL_HOURS } from '../shared/sshPcContract';

/**
 * 영속 직전 자격증명 *값*을 제거한 DaemonState fresh 사본. 모든 sessions.json write
 * 경로(saveImmediate·saveDebounced·flushSync·race-recovery)가 이걸 거치므로, 자격증명은
 * 인메모리 meta.env에만 존재하고 디스크에는 절대 도달하지 않는다. 세션의 다른 필드와
 * 비자격 env(PATH·identity 등)는 보존. **fresh 사본** — live 인메모리 meta를 오염시키지
 * 않는다(스폰/supervised-restart는 인메모리 env를 그대로 씀).
 */
function toPersistable(state: DaemonState): DaemonState {
  return {
    ...state,
    sessions: state.sessions.map((s) => ({ ...s, env: stripCredentialValues(s.env) })),
  };
}

/**
 * 부팅 1회 레거시 스크럽: 기존 sessions.json 주 파일 + 모든 .bak 슬롯에서 자격증명
 * 값을 제거한다. PR1 이후 사용자 셸(passthrough)의 자격증명이 평문으로 남은 레거시
 * 파일을 정리 — recovery(load) 전에 호출해 이후 로드가 스크럽본을 읽게 한다.
 * total·non-throwing: 읽기/파싱 실패한 슬롯은 건너뛰고, 세션 목록은 절대 드롭하지 않는다.
 * rotation 없이 임시파일→fsync→rename으로 슬롯 자체를 제자리 스크럽(백업의 백업 없음).
 *
 * Scope: the primary, the rotation backups (.bak to .bak.3), and the copies a write
 * keeps in `corrupted/` or beside the file, which can be valid files. A kept copy that
 * does not parse is skipped like any other slot. `*.premigrate.bak` is not covered:
 * DAEMON_STATE_REGISTRY is an identity, so none is written today. A real daemon-state
 * migration step has to add it here.
 */
export function scrubPersistedCredentials(baseDir: string): void {
  const primary = path.join(baseDir, 'sessions.json');
  const targets = [primary, ...BACKUP_SUFFIXES.map((suffix) => `${primary}${suffix}`), ...keptCopiesOf(primary)];
  for (const file of targets) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
        sessions?: Array<{ env?: unknown }>;
      } | null;
      if (!parsed || !Array.isArray(parsed.sessions)) continue;
      let changed = false;
      for (const session of parsed.sessions) {
        if (!session || !('env' in session)) continue; // env 없는 세션은 그대로 보존
        const env = session.env;
        if (env === null || typeof env !== 'object') {
          // 비객체 env(예: 손상/수기편집으로 문자열 "GITHUB_TOKEN=ghp...")는 자격증명을
          // 숨길 수 있으므로 빈 객체로 교체 — skip하면 그 문자열이 그대로 남는다(Codex
          // 리뷰). stripCredentialValues의 non-object→{} 계약과 일치.
          session.env = {};
          changed = true;
          continue;
        }
        const before = Object.keys(env as Record<string, string>).length;
        const stripped = stripCredentialValues(env as Record<string, string>);
        if (Object.keys(stripped).length !== before) {
          session.env = stripped;
          changed = true;
        }
      }
      if (!changed) continue;
      // fsync 후 rename — 부팅 배치 스크럽이 여러 슬롯(주+.bak.N)을 연달아 다시 쓰는데,
      // 플러시 없이 rename만 하면 전원 손실 시 모든 슬롯이 동시에 찢겨 load가 유효 슬롯을
      // 못 찾는다(3모델 리뷰 F2). 슬롯당 1회 부팅 비용이라 fsync 오버헤드는 무시 가능.
      const tmp = `${file}.scrub.tmp`;
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(parsed));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
    } catch (err) {
      // total·non-throwing — 한 슬롯 실패가 다른 슬롯이나 부팅을 막지 않는다.
      console.warn(`[StateWriter] credential scrub skipped ${file}:`, (err as Error)?.message ?? err);
    }
  }
}

const DEBOUNCE_MS = 30_000;
const QUEUE_KEY = 'state';

// Default suspended-session retention (hours). Suspended sessions persist
// across daemon restarts so an interrupted shell can be resumed. Without a
// TTL they accumulate indefinitely: every X-button shutdown re-suspends
// every live session, the next launch recovers them, and any panes the
// user adds before the next shutdown ride along forever. v2.8.0 shipped
// without this bound and users reached the session hard cap after a few
// launches, at which point recovery throws and new pane creation throws —
// wmux silently becomes unusable. 7 days mirrors the dead-session pattern
// (24h × 7) so a session you stopped touching a week ago is unlikely to be
// the one you actually wanted to resume.
//
// Substrate 3.0: now configurable via config.session.suspendedTtlHours,
// threaded through the constructor. This constant is only the fallback for
// callers that don't pass config (see constructor).
const SUSPENDED_TTL_HOURS_DEFAULT = 7 * 24;

// #557: idle DETACHED sessions (no client attached, shell still alive) are
// reaped after this many hours of inactivity. `lastActivity` is bumped on PTY
// output, so only shells that have gone silent while detached age out — an
// active detached session (running build, tail -f) stays alive. 8 h survives a
// workday gap and kills overnight orphans; the per-instance config
// (config.session.detachedTtlHours) overrides this at the daemon.
const DETACHED_TTL_HOURS_DEFAULT = 8;

/**
 * Idle-detached retention for one session. A pane created through the web API
 * carries REMOTE_DURABLE_MARKER and gets REMOTE_DURABLE_TTL_HOURS instead: a
 * remote client is normally detached for a whole night, and reaping its shell
 * at 8 h would end the work it came back for. Still bounded, so abandoned
 * remote shells age out. A pane the layout holds (`heldAt`) gets a week for the
 * same reason: wmux is closed for the night and its agent waits in silence.
 */
export function detachedTtlHoursFor(session: Pick<DaemonSession, typeof REMOTE_DURABLE_MARKER | 'heldAt'>, detachedTtlHours: number): number {
  return Math.max(
    detachedTtlHours,
    session[REMOTE_DURABLE_MARKER] ? REMOTE_DURABLE_TTL_HOURS : 0,
    session.heldAt ? LAYOUT_HELD_TTL_HOURS : 0,
  );
}

/** Whether a detached session is past its retention. Shared by the load path and the daemon's hourly sweep. */
export function detachedExpired(
  session: Pick<DaemonSession, typeof REMOTE_DURABLE_MARKER | 'heldAt' | 'lastActivity'>, detachedTtlHours: number, nowMs: number,
): boolean {
  return nowMs - suspendedClockMs(session) >= detachedTtlHoursFor(session, detachedTtlHours) * 60 * 60 * 1000;
}

// #1305: retention bound for a SUSPENDED entry that carries `recoveryError` —
// a WSL pane whose recovery failed and which is waiting for an explicit user
// Retry or close (#1263). Those entries are exempt from suspendedTtlHours,
// because aging one out discards the only saved conversation binding and
// buffer-dump reference the pane has. Exempt used to mean immortal: if the
// pane's surface or workspace disappeared without an explicit close, nothing
// ever promotes or closes the entry, so sessions.json grew forever and every
// boot spent a cold WSL probe retrying a pane nobody can see.
//
// The clock is `recoveryPendingSince`, stamped when the entry first becomes
// pending, and NOT `lastActivity`. lastActivity is the shell's last output,
// which can already be months old the moment a pane goes pending — exec and
// supervised units are deliberately allowed to sit silent (see the detached
// clause below) — so clocking retention off it would discard such a unit's
// conversation binding and scrollback on the boot after its first failure,
// with none of the retention this constant promises. Recovery also deletes the
// `.buf` of anything no longer in state.sessions (cleanOrphanedBuffers), so
// that loss is immediate and total.
//
// keepPendingRecovery stamps the clock once and never restarts it, so neither
// the per-boot re-seed nor a failed background retry renews an entry. A client
// that asks for the pane (Retry, attach/reconnect) DOES restart it — see
// touchPendingRecovery in daemon/index.ts — so a pane the user still opens
// never ages out here.
//
// 30 days: long enough to survive a broken distro, a holiday and a machine
// swap, short enough that an abandoned pane does not outlive its own project.
const PENDING_RECOVERY_TTL_HOURS = 30 * 24;

// #646: how far past its own deadTtlHours a tombstone may be kept alive while
// its pid still answers, so recovery's reconciliation pass can still find and
// reap the orphaned shell. 7x turns the default 24 h tombstone into a week,
// which covers the reported 11-12-day orphans' daemon-restart cadence without
// letting a record live forever on the strength of a recycled pid.
const DEAD_TOMBSTONE_LIVE_PID_TTL_MULTIPLIER = 7;

/** How a state file read went; see StateWriter.loadWithStatus. */
export type StateLoadStatus = 'loaded' | 'missing' | 'unreadable';

/**
 * Persists DaemonState (sessions.json) to disk using the shared
 * atomic-write helpers in `./util/atomicWrite`. The public API
 * (saveImmediate / saveDebounced / load / flush / dispose) is frozen
 * so later waves can layer behaviour without changing call sites.
 *
 * Concurrency model (T2):
 *   - `saveImmediate` is synchronous and remains so — the daemon's
 *     emergency-exit paths (SIGINT/SIGTERM/session-end/etc.) rely on
 *     it running inline. Before writing it clears any queued async
 *     write so a stale debounced snapshot cannot overwrite the newer
 *     immediate one.
 *   - `saveDebounced` funnels through an `AsyncQueue` keyed `'state'`
 *     so only one async write is ever in flight. Repeated debounced
 *     calls coalesce to the latest snapshot.
 *   - `flushSync` drains the queue by invoking the registered sync
 *     fallback (used by process-exit handlers where the event loop
 *     has stopped).
 */
export class StateWriter {
  private filePath: string;
  private readonly suspendedTtlHours: number;
  private readonly detachedTtlHours: number;
  // When true, load() persists the healed state to disk if it had to restamp
  // any corrupt lastActivity (see load()). Enabled ONLY on the main recovery
  // StateWriter — the acquireLock() one-shot writer leaves it false so it can
  // never race the main instance over sessions.json.
  private readonly persistHealedOnLoad: boolean;
  /** Where load() reports what it repaired; the daemon passes its own log. */
  private readonly warn: (msg: string) => void;
  private debounceTimer: NodeJS.Timeout | null = null;
  private pendingState: DaemonState | null = null;
  private readonly queue = new AsyncQueue();
  // Epoch bumped by every saveImmediate() call. A debounced async write
  // captures this on entry and re-checks it after its final rename so a
  // saveImmediate that fired mid-flight can restore its payload. Fixes
  // the race where AsyncQueue.clear() cannot interrupt a running task
  // (see AsyncQueue.ts:188) and the async task's tail rename silently
  // overwrites the emergency save.
  private immediateEpoch = 0;
  private lastImmediateState: DaemonState | null = null;

  constructor(
    baseDir: string,
    suspendedTtlHours: number = SUSPENDED_TTL_HOURS_DEFAULT,
    detachedTtlHours: number = DETACHED_TTL_HOURS_DEFAULT,
    persistHealedOnLoad = false,
    warn: (msg: string) => void = (msg) => console.warn(msg),
  ) {
    this.filePath = path.join(baseDir, 'sessions.json');
    // Substrate 3.0: suspended-tombstone GC retention. The daemon main
    // threads config.session.suspendedTtlHours here (codex #2). The
    // acquireLock() one-shot StateWriter omits it — it only reads bootId
    // and discards the pruned sessions, so the default is harmless there;
    // the authoritative prune runs on the main instance during recovery
    // (codex #3 — both startup paths handled).
    this.suspendedTtlHours = suspendedTtlHours;
    // #557: detached-shell GC retention. Same threading pattern; the daemon
    // main passes config.session.detachedTtlHours. Idle detached sessions
    // that reach this TTL on load are dropped BEFORE recovery iterates, so a
    // crash/forced-kill no longer resurrects a fleet of orphan shells.
    this.detachedTtlHours = detachedTtlHours;
    this.persistHealedOnLoad = persistHealedOnLoad;
    this.warn = warn;

    // Sync fallback used by `flushSync()` on emergency exit paths.
    // It writes whatever the latest pending snapshot is using the
    // synchronous atomic-write helper.
    this.queue.setSyncFallback(QUEUE_KEY, () => {
      if (this.pendingState !== null) {
        atomicWriteJSONSync(this.filePath, toPersistable(this.pendingState), {
          validate: StateWriter.isDaemonState,
          rotationEnabled: true,
        });
        this.pendingState = null;
      }
    });
  }

  /**
   * Immediately write state to disk (session create/destroy/state change).
   *
   * @returns `true` when the synchronous write succeeded, `false` when
   *   the write threw. StateWriter.saveImmediate is changed for parity
   *   with ChannelStateWriter.saveImmediate (U2). The boolean is
   *   opt-in for callers that need the failure signal; existing
   *   call sites that ignore the return value continue to work. The
   *   synchronous, non-throwing contract is preserved — emergency
   *   exit handlers (SIGINT/SIGTERM/session-end) still rely on it
   *   running inline and not throwing.
   */
  saveImmediate(state: DaemonState): boolean {
    // Bump the epoch BEFORE the sync write so any debounced async task
    // already past its first await observes a newer epoch and can
    // restore this payload if its tail rename races us.
    this.immediateEpoch++;
    this.lastImmediateState = state;
    // Drop any queued async write — we are about to persist a newer
    // snapshot synchronously, and we don't want the older in-flight
    // payload to overwrite it after we return. (queue.clear() cannot
    // interrupt a running task; the epoch check in saveDebounced
    // handles that case.)
    this.queue.clear();
    try {
      atomicWriteJSONSync(this.filePath, toPersistable(state), {
        validate: StateWriter.isDaemonState,
        rotationEnabled: true,
      });

      // Clear pending since we just saved
      this.pendingState = null;
      return true;
    } catch (err) {
      console.error('[StateWriter] Failed to save state:', err);
      return false;
    }
  }

  /** Debounced save — coalesces frequent updates (e.g. lastActivity) over 30s. */
  saveDebounced(state: DaemonState): void {
    this.pendingState = state;

    if (this.debounceTimer !== null) {
      return; // Timer already running; state will be picked up when it fires
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.pendingState === null) return;
      void this.enqueueAsyncWrite();
    }, DEBOUNCE_MS);
  }

  /**
   * Immediate-but-async save (30-session scaling). For state changes that
   * should persist NOW but must not block the daemon's event loop with a
   * synchronous multi-file write (`atomicWriteJSONSync` + `.bak` rotation
   * grows with session count and stacks up under load — the exact stall
   * pattern that starves `daemon.ping` and gets a busy-but-alive daemon
   * force-respawned).
   *
   * Durability vs `saveImmediate`: the SIGKILL-loss window shrinks from the
   * debounce's 30s to the queue-dispatch + write duration (typically ms).
   * Graceful-exit paths are fully covered — `flushSync()`/`flush()` persist
   * any still-pending snapshot via the sync fallback. Callers whose write
   * must survive an IMMEDIATE hard kill (emergency shutdown/suspend) keep
   * using `saveImmediate`.
   *
   * Returns the queue promise: resolved when this snapshot (or a newer one
   * that coalesced over it) has been written. Callers that need
   * "persisted" semantics (snapshotRunner) await it; fire-and-forget
   * callers ignore it.
   */
  saveAsap(state: DaemonState): Promise<void> {
    this.pendingState = state;
    return this.enqueueAsyncWrite();
  }

  /**
   * Hand the actual I/O off to the coalescing queue so concurrent async
   * writes (or an overlapping immediate save) cannot race each other over
   * the shared `.bak`/`.tmp` rotation. The task re-reads `pendingState` at
   * execution time, so calls that land while a write is queued coalesce to
   * the newest snapshot, and a `saveImmediate` in between (which nulls
   * `pendingState` and clears the queue) turns a stale task into a no-op.
   */
  private enqueueAsyncWrite(): Promise<void> {
    return this.queue.enqueue(QUEUE_KEY, async () => {
      const payload = this.pendingState;
      if (payload === null) return;
      // Snapshot the immediate epoch so we can detect a saveImmediate
      // that fires while atomicWriteJSON is mid-flight.
      const epochAtStart = this.immediateEpoch;
      try {
        await atomicWriteJSON(this.filePath, toPersistable(payload), {
          validate: StateWriter.isDaemonState,
          rotationEnabled: true,
        });
        // Race recovery: if saveImmediate() bumped the epoch while
        // we were between awaits, our final rename just clobbered
        // the emergency payload. Restore it synchronously so the
        // on-disk primary matches the latest immediate save.
        if (
          this.immediateEpoch !== epochAtStart &&
          this.lastImmediateState !== null
        ) {
          try {
            atomicWriteJSONSync(this.filePath, toPersistable(this.lastImmediateState), {
              validate: StateWriter.isDaemonState,
              rotationEnabled: true,
            });
          } catch (err) {
            console.error(
              '[StateWriter] Failed to restore superseded immediate save:',
              err,
            );
          }
        }
        // Only clear pending if no newer snapshot arrived while we
        // were writing — otherwise we'd discard the newer data.
        if (this.pendingState === payload) {
          this.pendingState = null;
        }
      } catch (err) {
        console.error('[StateWriter] Failed to save state (async):', err);
      }
    });
  }

  /** Load state from disk. Falls back to .bak on failure. Prunes expired DEAD sessions. */
  load(): DaemonState {
    return this.loadWithStatus().state;
  }

  /**
   * load(), plus whether the file was read. `unreadable` means the primary or a
   * backup was on disk but none of them could be read or validated; the state
   * is then empty and must not be acted on as if the user had no sessions
   * (#3247). `missing` is a genuine first boot: nothing on disk at all.
   */
  loadWithStatus(): { status: StateLoadStatus; state: DaemonState } {
    const empty: DaemonState = { version: 1, sessions: [] };
    // Checked before the read: a primary that fails validation is quarantined
    // (moved away) by the read itself, so afterwards it would look missing.
    const onDisk = stateSlotsOnDisk(this.filePath);

    let state: DaemonState | null = null;
    try {
      // T7: wire the lazy-migration hook. Production registry ships as
      // identity (v1, no steps) so this is behaviour-neutral today —
      // the point is that future schema changes land without touching
      // this call site. `createMigrator` also short-circuits legacy
      // payloads missing a `version` marker so no spurious
      // premigrate snapshot is written for routine v1 loads.
      const migrator = createMigrator<DaemonState>(
        DAEMON_STATE_REGISTRY,
        this.filePath,
      );
      state = atomicReadJSONSync<DaemonState>(this.filePath, {
        validate: StateWriter.isDaemonState,
        migrator,
      });
    } catch (err) {
      console.error('[StateWriter] Failed to load state:', err);
    }

    if (!state) {
      return { status: onDisk ? 'unreadable' : 'missing', state: empty };
    }

    // Prune expired sessions. Three paths:
    //   - dead: per-session TTL (s.deadTtlHours), extended while the recorded
    //     pid is still alive so #646's reconciliation pass can still reap it.
    //   - suspended: this.suspendedTtlHours (configurable, default 7d —
    //     v2.8.1 hotfix; see top of this file for the accumulation incident
    //     this prevents).
    //   - suspended + recoveryError (a WSL pane awaiting Retry): the much
    //     longer PENDING_RECOVERY_TTL_HOURS, never shorter than the plain
    //     suspended TTL (#1305).
    //   - detached: this.detachedTtlHours (configurable, default 8h — #557).
    //
    // attached is the only live state with no TTL: a client is connected, so
    // the session is in active use. detached/attached DO reach disk via the
    // 30 s snapshot runner (snapshotRunner.ts merges listSessions() verbatim),
    // so the detached clause below is the bound that prevents a crash/forced-
    // kill from resurrecting a fleet of orphan shells on the next boot — the
    // stale records are pruned here BEFORE recovery iterates and re-spawns.
    // Graceful shutdown still demotes every live session to suspended, so on a
    // clean exit these become suspended-tombstones governed by the 7 d TTL.
    const now = Date.now();
    // #1305: never shorter than the plain suspended TTL. Raising
    // session.suspendedTtlHours past 30 d must not make a pane that is waiting
    // for the user's Retry die BEFORE an ordinary suspended tombstone.
    const pendingRecoveryTtlMs =
      Math.max(PENDING_RECOVERY_TTL_HOURS, this.suspendedTtlHours) * 60 * 60 * 1000;
    let restamped = false;
    state.sessions = state.sessions.filter((s) => {
      // Heal any lastActivity that is not a valid, parseable ISO timestamp.
      // isDaemonState() only validates minimal fields, so disk corruption or a
      // legacy record can leave lastActivity as a non-string (null, number,
      // boolean) or an unparseable string. `new Date(null/false/0).getTime()`
      // coerces to a VALID epoch 0, which a NaN-only guard would miss — the
      // record would then look ancient and be silently reaped, contradicting
      // this reaper's own fail-open design. So we detect corruption directly:
      // non-string OR Date.parse() → NaN. Restamp to now rather than pruning:
      // pruning would fail-closed and could kill a possibly-live session on a
      // single bad timestamp, while restamping restarts the TTL clock so the
      // record can age out on a later load. The restamp is persisted below
      // (persistHealedOnLoad) so the fix survives a daemon restart — otherwise
      // the corrupt value would be re-read and re-restamped every boot and
      // never actually age out.
      if (typeof s.lastActivity !== 'string' || Number.isNaN(Date.parse(s.lastActivity))) {
        s.lastActivity = new Date(now).toISOString();
        restamped = true;
        return true;
      }
      const sinceMs = now - new Date(s.lastActivity).getTime();
      if (s.state === 'dead') {
        const ttlMs = s.deadTtlHours * 60 * 60 * 1000;
        if (sinceMs < ttlMs) return true;
        // #646: a tombstone is supposed to mean the process is gone, but a
        // phantom PTY exit could write one over a still-running shell. Pruning
        // it here would drop the only record of that pid before recovery's
        // reconciliation pass ever sees it, and nothing would ever reap the
        // process — which is precisely how the reported orphans survived 11-12
        // days. So keep an expired tombstone alive as long as its pid is.
        //
        // Bounded, because pid liveness stops meaning anything after a reboot
        // or a pid recycle: past the hard cap the record is dropped regardless.
        // Recovery only acts on it within the same proven boot anyway, so the
        // cap costs nothing real and stops a recycled pid from immortalising a
        // record.
        const hardCapMs = ttlMs * DEAD_TOMBSTONE_LIVE_PID_TTL_MULTIPLIER;
        if (sinceMs >= hardCapMs) return false;
        return typeof s.pid === 'number' && isPidAlive(s.pid);
      }
      // A failed WSL recovery is awaiting an explicit user retry/close. Aging
      // it out at the ordinary suspended TTL would discard the only saved
      // conversation and buffer reference, so it gets its own, much longer
      // bound on its own clock instead of the exemption it used to have — see
      // PENDING_RECOVERY_TTL_HOURS for why "exempt" could not stay "immortal"
      // and why the clock is recoveryPendingSince rather than lastActivity.
      // Held because the terminal core did not load: no TTL applies until a
      // boot with the module recovers it (DaemonSession.holdReason).
      if (s.state === 'suspended' && s.holdReason === 'terminal-core-missing') return true;
      if (s.state === 'suspended' && s.recoveryError) {
        const pendingSince = Date.parse(s.recoveryPendingSince ?? '');
        // No clock yet: a record written before this field existed, or one
        // whose value is corrupt. Keep it — recoverSessions re-seeds every WSL
        // session through keepPendingRecovery on this same boot, which stamps
        // the clock, so it ages out from here rather than from a timestamp
        // that was never about being pending. Fail-open, like the lastActivity
        // heal above: a missing clock must never cost a user their pane.
        if (Number.isNaN(pendingSince)) return true;
        return now - pendingSince < pendingRecoveryTtlMs;
      }
      if (s.state === 'suspended') {
        // #2398 — a suspended session a hidden pane holds is in use: its
        // last hold counts like activity (heldSessions.ts).
        return now - suspendedClockMs(s) < this.suspendedTtlHours * 60 * 60 * 1000;
      }
      if (s.state === 'detached') {
        // #557: exec/supervised units (X8 reboot-survival) are intentionally
        // long-lived unattached sessions that may sit silent for >8 h. The
        // detached TTL would defeat supervision, so never age them out here.
        // exec and supervision are independent optional fields (a supervised
        // plain shell has supervision without exec), so both must exempt —
        // matches the supervised-unit predicate in agentResume.ts.
        if (s.exec || s.supervision) return true;
        return !detachedExpired(s, this.detachedTtlHours, now);
      }
      return true; // attached: in active use, never TTL-reaped
    });

    // A stored resume binding missing its folder (or session id) would stop
    // recovery for every pane. Skip just that binding: the session is still
    // recovered, only without its resume offer. Persisted like the timestamp
    // heal below, so the file stops carrying it and the warning is not repeated.
    for (const s of state.sessions) {
      // #1823: a Claude binding over a Codex rollout stem becomes the Codex
      // binding it should have been, or goes; persisted like the heals below.
      const healed = healCrossProviderBinding(s);
      if (healed) {
        this.warn(`[StateWriter] ${healed} a Codex rollout resume binding stored as claude on session ${s.id}`);
        restamped = true;
      }
      if (s.resumeBinding !== undefined && (!isUsableResumeBinding(s.resumeBinding)
          || !isPlausibleResumeSessionId(s.resumeBinding.agent, s.resumeBinding.sessionId))) {
        this.warn(`[StateWriter] skipped an incomplete resume binding on session ${s.id}`);
        delete s.resumeBinding;
        restamped = true;
      }
    }

    // If we healed any corrupt timestamp or binding, persist the repaired state so the fix
    // is durable across restarts. Gated on persistHealedOnLoad: only the main
    // recovery StateWriter writes here. The acquireLock() one-shot writer (which
    // only reads bootId and discards the pruned list) leaves the flag off, so it
    // can never race the main instance over sessions.json. saveImmediate is sync
    // and durable, matching the recovery path's write expectations.
    if (restamped && this.persistHealedOnLoad) {
      this.saveImmediate(state);
    }

    return { status: 'loaded', state };
  }

  /** Flush pending debounce — if there is pending state, write it immediately. */
  flush(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pendingState !== null) {
      this.saveImmediate(this.pendingState);
    }
  }

  /**
   * Process-exit friendly drain. Cancels the debounce timer and runs
   * any registered sync fallbacks for queued async writes. Safe to
   * call multiple times.
   *
   * Order (T14 fix):
   *   1. Cancel the debounce timer so no new async task can be
   *      enqueued behind our back.
   *   2. Drive the queue's sync fallback first — this persists any
   *      `pendingState` seen by previously enqueued (now-draining)
   *      tasks, and is the authoritative path when a debounced
   *      write was already in the queue.
   *   3. If we still observe a `pendingState` after the drain (the
   *      debounce timer fired but the queue never saw it, or the
   *      caller staged a snapshot without ever enqueuing — e.g.
   *      dispose on a freshly-debounced state), persist it inline.
   *
   * The previous order (idle-check → direct write → queue drain)
   * raced against a running queue task: if we observed `running`
   * (so `isIdle === false`) we skipped the inline write on the
   * assumption that the queue would flush pendingState; but the
   * in-flight task had already snapshotted `pendingState === null`
   * before our caller mutated it, so the snapshot was lost.
   */
  flushSync(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    // 2. Drain the queue first — registered sync fallbacks get to
    //    act on `pendingState` exactly once, and any pending
    //    coalesced promise resolves cleanly.
    this.queue.flushSync();

    // 3. Anything still staged must be written inline. Typical case:
    //    the debounce timer had not yet fired so nothing was enqueued
    //    for the queue to drain.
    if (this.pendingState !== null) {
      const state = this.pendingState;
      this.pendingState = null;
      try {
        atomicWriteJSONSync(this.filePath, toPersistable(state), {
          validate: StateWriter.isDaemonState,
          rotationEnabled: true,
        });
      } catch (err) {
        console.error('[StateWriter] flushSync immediate write failed:', err);
      }
    }
  }

  /** Clean up timers (daemon shutdown). Flushes pending state first. */
  dispose(): void {
    this.flush();
  }

  /** Absolute path of sessions.json (for async readers like snapshotRunner). */
  getFilePath(): string {
    return this.filePath;
  }

  /** Get the path where a session's scrollback buffer should be dumped. */
  getBufferDumpPath(sessionId: string): string {
    return path.join(path.dirname(this.filePath), 'buffers', `${sessionId}.buf`);
  }

  /** Get the buffers/ directory path. */
  getBufferDir(): string {
    return path.join(path.dirname(this.filePath), 'buffers');
  }

  /** Ensure the buffers/ directory exists. */
  ensureBufferDir(): void {
    const dir = this.getBufferDir();
    if (!fs.existsSync(dir)) {
      // Note: mode is no-op on Windows; use icacls for NTFS ACLs
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  /** Remove orphaned .buf files (and their .buf.meta sidecars) not referenced by any session. */
  cleanOrphanedBuffers(activeIds: Set<string>): void {
    const dir = path.join(path.dirname(this.filePath), 'buffers');
    if (!fs.existsSync(dir)) return;
    try {
      for (const file of fs.readdirSync(dir)) {
        const match = /^(.*)\.buf(?:\.meta)?$/.exec(file);
        if (!match) continue;
        const id = match[1];
        if (!activeIds.has(id)) {
          try { fs.unlinkSync(path.join(dir, file)); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  // ── Internal helpers ──────────────────────────────────────────────

  /**
   * Type guard used by the shared atomic-read helper. Validates the
   * minimum required shape; full schema validation lives in Wave 3.
   */
  private static isDaemonState(parsed: unknown): parsed is DaemonState {
    if (typeof parsed !== 'object' || parsed === null) return false;
    const obj = parsed as Record<string, unknown>;

    if (typeof obj['version'] !== 'number') return false;
    if (!Array.isArray(obj['sessions'])) return false;

    // Validate each session has minimum required fields
    for (const s of obj['sessions'] as unknown[]) {
      if (typeof s !== 'object' || s === null) return false;
      const sess = s as Record<string, unknown>;
      if (typeof sess['id'] !== 'string') return false;
      if (typeof sess['state'] !== 'string') return false;
    }

    return true;
  }
}
