// The daemon's paused pane trees (paneTreeSignal.ts): which panes are paused,
// the record of every process each pause stopped, and the paths that must
// never leave a process stopped.
//
// A stopped process takes no signal but SIGKILL and SIGCONT, so a stopped
// tree whose terminal goes away stays stopped for good, holding its memory:
//   - a pane closed while paused (or whose shell died) is force-stopped:
//     every recorded process still the same one gets SIGKILL;
//   - a clean daemon exit continues every paused tree before the terminals
//     close, so each gets its hangup like any other pane;
//   - a daemon that crashed leaves paused-trees.json; the next daemon, before
//     it recovers any session, continues and then ends what that file names
//     (each pid checked against its recorded start time), since those panes
//     are gone.
//   - a daemon that becomes the next one in place, panes and all
//     (paneHandover.ts), leaves them paused, and the next goes on with the pause.
// The record is written before the first signal and again whenever a pause
// adds a process.
//
// macOS and Linux only. Windows has no supported way to stop a process tree.

import fs from 'node:fs';
import path from 'node:path';
import { sameKernelStart } from '../../shared/processStartTime';
import { atomicWriteJSON, atomicWriteJSONSync } from '../util/atomicWrite';
import {
  endOrphanedRecord,
  killRecorded,
  pauseTree,
  resumeTree,
  stopTree,
  type PausedRecord,
  type SignalDeps,
  type TreeActionCode,
} from './paneTreeSignal';

export type PaneTreeActionCode =
  | TreeActionCode
  | 'unsupported_platform'
  | 'no_session'
  | 'unsupported'
  | 'busy'
  | 'already_paused'
  | 'not_paused';

export type PaneTreeActionResult = { ok: true } | { ok: false; code: PaneTreeActionCode };

export interface PausedPane {
  sessionId: string;
  pid: number;
  /** The shell's start stamped at spawn; absent when it was not. */
  startKernel?: string;
  /** Exec runs and WSL panes are not paused. */
  unsupported: boolean;
}

export interface PausedTreeStore {
  load: () => PausedRecord[];
  save: (records: PausedRecord[]) => Promise<void>;
  /** Write before returning (the exit path): only what the next start must still end. */
  saveSync: (records: PausedRecord[]) => void;
}

export interface PaneTreePausesDeps {
  signal: SignalDeps;
  pane: (sessionId: string) => PausedPane | undefined;
  store: PausedTreeStore;
  platform: NodeJS.Platform;
  /** A pane was paused (`at`), or is no longer (null) for `reason`. */
  onChange?: (sessionId: string, paused: { at: number; by?: 'auto' } | null, reason?: 'resumed' | 'stopped' | 'ended') => void;
  log?: (line: string) => void;
}

function isRecord(v: unknown): v is PausedRecord {
  const r = v as PausedRecord;
  return !!r && typeof r.sessionId === 'string' && Number.isInteger(r.rootPid) && typeof r.rootStartKernel === 'string'
    && Array.isArray(r.entries) && r.entries.every((e) => Number.isInteger(e?.pid) && typeof e?.startKernel === 'string'
      && (e.role === 'root' || e.role === 'child' || e.role === 'detached'));
}

/** paused-trees.json in `dir`; an unreadable file falls back to its `.bak` (atomicWriteJSON's previous copy). */
export function fileStore(dir: string): PausedTreeStore {
  const file = path.join(dir, 'paused-trees.json');
  const read = (f: string): PausedRecord[] | null => {
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as { records?: unknown };
      return Array.isArray(raw.records) ? raw.records.filter(isRecord) : null;
    } catch {
      return null;
    }
  };
  return {
    load: () => read(file) ?? read(`${file}.bak`) ?? [],
    save: (records) => atomicWriteJSON(file, { records }),
    saveSync: (records) => atomicWriteJSONSync(file, { records }),
  };
}

export class PaneTreePauses {
  private readonly records = new Map<string, PausedRecord>();
  /** Panes whose pause was announced (onChange): a record a pause still in
   *  progress put down before its write is not listed until then. */
  private readonly announced = new Set<string>();
  /** What an earlier daemon left paused and could not be ended at start: kept
   *  in the file so the next start tries again, never a pane's pause. */
  private leftovers: PausedRecord[] = [];
  /** Pauses of panes the daemon before this one left running, until takeOver. */
  private fromLast: PausedRecord[] = [];
  private readonly busy = new Set<string>();
  /** Panes that closed while an act on them ran: that act ends what it stopped. */
  private readonly closedDuringAct = new Set<string>();
  /** The daemon is exiting: a pause still running is undone, never kept. */
  private shuttingDown = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly deps: PaneTreePausesDeps) {}

  private get supported(): boolean {
    return this.deps.platform === 'darwin' || this.deps.platform === 'linux';
  }

  isPaused(sessionId: string): boolean {
    return this.records.has(sessionId) || this.fromLast.some((r) => r.sessionId === sessionId);
  }

  pausedAt(sessionId: string): number | undefined {
    return this.records.get(sessionId)?.at;
  }

  /** Every paused pane, for the app's list after it (re)connects. */
  list(): Array<{ sessionId: string; at: number; by?: 'auto' }> {
    return [...this.records.values()].filter((r) => this.announced.has(r.sessionId)).map((r) => ({ sessionId: r.sessionId, at: r.at, ...(r.by ? { by: r.by } : {}) }));
  }

  /** Serialized writes of the whole set, so an older write never lands last.
   *  Rejects when the write fails (persist() logs it instead). */
  private persistStrict(): Promise<void> {
    const snapshot = [...this.records.values(), ...this.leftovers, ...this.fromLast].map((r) => ({ ...r, entries: [...r.entries] }));
    this.saving = this.saving.catch(() => undefined).then(() => this.deps.store.save(snapshot));
    return this.saving;
  }

  private persist(): Promise<void> {
    return this.persistStrict().catch((err) => { this.deps.log?.(`paused-trees.json write failed: ${String(err)}`); });
  }

  private set(sessionId: string, record: PausedRecord | null, reason?: 'resumed' | 'stopped' | 'ended'): void {
    if (record) this.records.set(sessionId, record);
    else this.records.delete(sessionId);
    if (record) this.announced.add(sessionId);
    else this.announced.delete(sessionId);
    try { this.deps.onChange?.(sessionId, record ? { at: record.at, ...(record.by ? { by: record.by } : {}) } : null, reason); } catch { /* best-effort */ }
  }

  private async exclusive(sessionId: string, run: (pane: PausedPane) => Promise<PaneTreeActionResult>): Promise<PaneTreeActionResult> {
    if (!this.supported) return { ok: false, code: 'unsupported_platform' };
    const pane = this.deps.pane(sessionId);
    if (!pane) return { ok: false, code: 'no_session' };
    if (pane.unsupported) return { ok: false, code: 'unsupported' };
    if (this.busy.has(sessionId)) return { ok: false, code: 'busy' };
    this.busy.add(sessionId);
    try {
      return await run(pane);
    } finally {
      this.busy.delete(sessionId);
      this.closedDuringAct.delete(sessionId);
    }
  }

  /** `by: 'auto'` marks a pause auto-pause took, not the owner. */
  pause(sessionId: string, by?: 'auto'): Promise<PaneTreeActionResult> {
    return this.exclusive(sessionId, async (pane) => {
      if (this.records.has(sessionId)) return { ok: false, code: 'already_paused' };
      if (this.shuttingDown) return { ok: false, code: 'busy' };
      let captured: PausedRecord | null = null;
      /** Nothing stays stopped on a pause that did not hold: continue what may
       *  have been, then forget it. A continue a live process refused keeps the
       *  pane paused (and recorded), so Resume or Stop can try again. */
      const undo = async (code: PaneTreeActionCode): Promise<PaneTreeActionResult> => {
        const rolledBack = !captured || resumeTree(captured, this.deps.signal).ok;
        if (!rolledBack && captured && !this.shuttingDown) {
          this.set(sessionId, captured);
          await this.persist();
          return { ok: false, code: 'resume_partial' };
        }
        if (this.records.get(sessionId) === captured) this.records.delete(sessionId);
        await this.persist();
        return { ok: false, code };
      };
      let result: Awaited<ReturnType<typeof pauseTree>>;
      try {
        result = await pauseTree(sessionId, { sessionId, pid: pane.pid, ...(pane.startKernel ? { startKernel: pane.startKernel } : {}) },
          this.deps.signal, async (record) => {
            if (by) record.by = by;
            captured = record;
            // A daemon exiting meanwhile: no record may be kept, so stop here.
            if (this.shuttingDown) throw new Error('daemon exiting');
            this.records.set(sessionId, record);
            // The record must be on disk before a signal it covers: a failed write fails the pause.
            await this.persistStrict();
          });
      } catch (err) {
        this.deps.log?.(`pause of ${sessionId} undone: ${String(err)}`);
        return undo('unverified');
      }
      if (!result.ok) return undo(result.code);
      if (this.shuttingDown) return undo('busy');
      if (this.closedDuringAct.has(sessionId) || this.records.get(sessionId) !== result.record) {
        // The pane closed while the pause ran (forceEnd dropped the record):
        // end what this pause stopped rather than leave it for nobody.
        killRecorded(result.record, this.deps.signal);
        this.records.delete(sessionId);
        await this.persist();
        return { ok: false, code: 'no_session' };
      }
      this.set(sessionId, result.record);
      return { ok: true };
    });
  }

  resume(sessionId: string): Promise<PaneTreeActionResult> {
    return this.exclusive(sessionId, async () => {
      const record = this.records.get(sessionId);
      if (!record) return { ok: false, code: 'not_paused' };
      const result = resumeTree(record, this.deps.signal);
      if (!result.ok) return result;
      this.set(sessionId, null, 'resumed');
      // A record left behind by a failed write is harmless (a start ends only
      // what still reads as stopped), but try a few times to clear it.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.persistStrict();
          break;
        } catch (err) {
          this.deps.log?.(`paused-trees.json write after resume failed: ${String(err)}`);
        }
      }
      return { ok: true };
    });
  }

  stop(sessionId: string): Promise<PaneTreeActionResult> {
    return this.exclusive(sessionId, async (pane) => {
      const record = this.records.get(sessionId) ?? null;
      const result = await stopTree({ sessionId, pid: pane.pid, ...(pane.startKernel ? { startKernel: pane.startKernel } : {}) },
        record, this.deps.signal);
      // The pause ends only once its shell runs again; a pane closed meanwhile
      // was already ended (forceEnd), with no second event.
      if (record && result.shellContinued && !this.closedDuringAct.has(sessionId)) {
        this.set(sessionId, null, 'stopped');
        await this.persist();
      }
      return result.ok ? { ok: true } : { ok: false, code: result.code };
    });
  }

  /** The pane is closing or its shell died: SIGKILL what its pause stopped. Synchronous. */
  forceEnd(sessionId: string): void {
    if (this.busy.has(sessionId)) this.closedDuringAct.add(sessionId);
    const record = this.records.get(sessionId);
    if (!record) return;
    const killed = killRecorded(record, this.deps.signal);
    this.deps.log?.(`paused pane ${sessionId} ended: ${killed} stopped process(es) killed`);
    this.set(sessionId, null, 'ended');
    void this.persist();
  }

  /** A clean daemon exit: continue every paused tree before the terminals close. Synchronous. */
  resumeAllForShutdown(): void {
    this.shuttingDown = true;
    for (const record of this.records.values()) {
      if (resumeTree(record, this.deps.signal).ok) continue;
      // A continue that failed: at exit a stopped shell is worse than one
      // that sees its job stop, so it is continued anyway.
      const shell = record.entries.find((e) => e.role === 'root');
      if (shell && sameKernelStart(this.deps.signal.startOf(shell.pid), shell.startKernel) === true) {
        try { this.deps.signal.kill(shell.pid, 'SIGCONT'); } catch { /* gone */ }
      }
    }
    this.records.clear();
    try {
      this.deps.store.saveSync(this.leftovers);
    } catch (err) {
      this.deps.log?.(`paused-trees.json clear at exit failed: ${String(err)}`);
    }
  }

  /** In place of resumeAllForShutdown, when this process becomes the next daemon: its panes stay paused. Synchronous. */
  leaveForNext(): void {
    // A pause still being made is undone, as at any exit.
    const left = [...this.records.values()].filter((r) => this.announced.has(r.sessionId));
    const all = [...this.leftovers, ...left.map((r) => ({ ...r, leftBy: this.deps.signal.selfPid }))];
    try {
      this.deps.store.saveSync(all);
    } catch (err) {
      this.deps.log?.(`paused-trees.json write at a handover failed, so the paused panes go on: ${String(err)}`);
      this.resumeAllForShutdown();
      return;
    }
    for (const { sessionId } of left) this.records.delete(sessionId);
    this.leftovers = all;
    this.resumeAllForShutdown();
    // Behind a write that was under way.
    void this.persist();
  }

  /** After leaveForNext: its record is on disk behind every write that was under way, or `limitMs` is over. */
  async savedForNext(limitMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.saving.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, limitMs); }),
    ]);
    clearTimeout(timer);
  }

  /** Right before this process becomes the next daemon, which may be without savedForNext: the record once more. Synchronous. */
  saveForNext(): void {
    try {
      this.deps.store.saveSync(this.leftovers);
    } catch (err) {
      this.deps.log?.(`paused-trees.json write before the next daemon failed: ${String(err)}`);
    }
  }

  /** At start, after the sessions are recovered: the panes this daemon took over stay paused, the others' processes end. */
  async takeOver(): Promise<void> {
    const left = this.fromLast;
    this.fromLast = [];
    if (left.length === 0) return;
    const gone: PausedRecord[] = [];
    for (const { leftBy: _leftBy, ...record } of left) {
      if (this.deps.pane(record.sessionId)?.pid !== record.rootPid
        || sameKernelStart(this.deps.signal.startOf(record.rootPid), record.rootStartKernel) !== true) gone.push(record);
      // Continued by someone else meanwhile: then it is not paused any more. One
      // whose state cannot be read stays paused, so that Resume still works.
      else if (this.deps.signal.state(record.rootPid) !== 'running') this.set(record.sessionId, record);
    }
    await this.end(gone);
  }

  /** At start, before any session is recovered: end what a crashed daemon left paused. */
  async endLeftovers(): Promise<void> {
    if (!this.supported) return;
    const left = this.deps.store.load();
    if (left.length === 0) return;
    this.fromLast = left.filter((r) => r.leftBy === this.deps.signal.selfPid);
    await this.end(left.filter((r) => !this.fromLast.includes(r)));
  }

  private async end(left: PausedRecord[]): Promise<void> {
    const kept: PausedRecord[] = [];
    await Promise.all(left.map(async (record) => {
      let survivors: PausedRecord['entries'];
      try {
        survivors = await endOrphanedRecord(record, this.deps.signal);
      } catch (err) {
        this.deps.log?.(`paused tree of ${record.sessionId} left by an earlier daemon: not ended (${String(err)})`);
        kept.push(record);
        return;
      }
      this.deps.log?.(`paused tree of ${record.sessionId} left by an earlier daemon ended`
        + (survivors.length > 0 ? `; still pending: ${survivors.map((e) => e.pid).join(', ')}` : ''));
      if (survivors.length > 0) kept.push({ ...record, entries: survivors });
    }));
    this.leftovers.push(...kept);
    await this.persist();
  }
}
