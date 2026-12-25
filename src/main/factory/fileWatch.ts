// ─── New files in a connected folder start a routine ───────────────────────
//
// A routine with the schedule `files` (shared/botRoutine.ts) runs when new
// files come into one connected folder. wmux looks at the folder's top level
// every LOOK_MS, in a process of its own (folderProbe.ts); it does not listen:
// what a system tells of a folder does not say what is new, and nothing when a
// drive goes. Rules:
//   - new is a name that was not there, and that is not a file renamed there.
//     It counts once it is the same at two looks, not empty, downloaded and not
//     a browser's partial one; until then it is pending, never known;
//   - a name that two looks do not find is forgotten: next month's
//     `statement.pdf` is new again;
//   - what came while nobody looked (wmux closed, the routine paused, the folder
//     away) starts nothing by itself: it is counted;
//   - what a bot put or moved there itself, also by an Undo, is not new
//     (folderChanges.ts);
//   - files are handed over in batches. A batch is on disk before its wake is
//     queued and goes when that wake's turn is done, so a crash repeats one and
//     never loses one. While one is on its way, a change waits for the owner in
//     that folder, or it is quiet, the next files collect;
//   - names are somebody else's words: they stand in the wake's prompt, fenced,
//     and in the routine's file here, nowhere else.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import { ROUTINE_ID_RE, type BotRoutine, type RoutineFilesStop, type RoutineFilesTrouble } from '../../shared/botRoutine';
import { withoutHiddenText } from '../../shared/botTextScan';
import { closedNameOf, within } from './connectedFolders';
import type { FolderChanges } from './folderChanges';
import { probeFolder, type ListedFile } from './folderProbe';
import { inQuietHours, type RoutineStore } from './routines';
import type { WakeSinkApi } from './triggerEngine';
import type { WakeQueue } from './wakeQueue';
import type { WakeItem } from '../../shared/wake';

export const FILE_WATCH = Object.freeze({
  LOOK_MS: 30_000,
  /** Two looks at a folder are never closer: a file that still grows would be
   *  the same at both. A change of the routines asks for a round at once. */
  APART_MS: 25_000,
  /** A folder that does not answer is asked less and less often. */
  REST_MAX_MS: 10 * 60_000,
  /** Files of one batch: what one proposal takes. */
  BATCH: 50,
  /** Of their names as the prompt shows them. */
  BATCH_CHARS: 3_500,
  /** Wakes of one bot from new files. */
  PER_HOUR: 6,
  /** A wake that could not be queued is tried again after this. */
  AGAIN_MS: 5 * 60_000,
  /** Looks at a folder that is another one, before that one is taken. */
  OTHER_LOOKS: 20,
});

const PARTIAL = /\.(crdownload|part|partial|download|opdownload|tmp)$/i;
const SYSTEM = /^(desktop\.ini|thumbs\.db|icon\r|~\$.*)$/i;

type Known = { ino: string; size: number; mtime: string; gone: number };
/** `old`: there before anybody looked. */
type Pending = { ino: string; size: number; mtime: string; old?: 'known' | 'missed' };

export interface WatchState {
  folder: string;
  /** The folder's own inode when it was last looked at. */
  ino?: string;
  known: Map<string, Known>;
  pending: Map<string, Pending>;
  waiting: string[];
  missed: string[];
  /** On its way to the bot. `dueAt` is the wake's; `given`: its turn has the
   *  names. */
  batch?: { dueAt: number; names: string[]; given?: true };
  /** When its last wakes were queued. */
  fires: number[];
  /** What the next good look finds and nobody knew: as if known, or counted. */
  base?: 'known' | 'missed';
  away?: true;
  /** Looks that found another folder there. */
  other?: number;
}

export function newWatchState(folder: string): WatchState {
  return { folder, known: new Map(), pending: new Map(), waiting: [], missed: [], fires: [], base: 'known' };
}

const same = (a: { ino: string; size: number; mtime: string }, b: { ino: string; size: number; mtime: string }): boolean => a.ino === b.ino && a.size === b.size && a.mtime === b.mtime;

/** A new file. `missed`: it was there when nobody looked. */
export interface Fresh { name: string; size: number; mtime: string; missed: boolean }

/** One look at the folder. Returns the names that are new now, and whether
 *  something changed that must not be lost. Changes `s`. */
export function lookAt(s: WatchState, seen: { ino: string; files: readonly ListedFile[] }): { fresh: Fresh[]; changed: boolean } {
  const files = new Map(seen.files.filter(([name]) => s.known.has(name) || (!PARTIAL.test(name) && !SYSTEM.test(name) && closedNameOf(name) === null)).map(([name, ino, size, mtime, absent]) => [name, { ino, size, mtime, absent }]));
  let changed = false;
  if (s.ino !== undefined && s.ino !== seen.ino && s.known.size > 0 && ![...s.known.keys()].some((n) => files.has(n))) {
    // An empty place where a drive was, say. Nothing of it counts, for a while.
    s.other = (s.other ?? 0) + 1;
    s.away = true;
    if (s.other < FILE_WATCH.OTHER_LOOKS) return { fresh: [], changed: false };
  }
  if (s.away) s.base ??= 'missed';
  delete s.away;
  delete s.other;
  if (s.ino !== seen.ino) {
    s.ino = seen.ino;
    changed = true;
  }
  const byIno = new Map([...s.known].filter(([name]) => !files.has(name)).map(([name, k]) => [k.ino, name]));
  const pending = new Map<string, Pending>();
  const fresh: Fresh[] = [];
  for (const [name, f] of files) {
    const at = { ino: f.ino, size: f.size, mtime: f.mtime };
    if (s.known.has(name)) {
      s.known.set(name, { ...at, gone: 0 });
      continue;
    }
    const was = byIno.get(f.ino);
    if (was !== undefined && same(s.known.get(was) as Known, f)) {
      s.known.delete(was);
      s.known.set(name, { ...at, gone: 0 });
      for (const list of [s.waiting, s.missed, s.batch?.names ?? []]) if (list.includes(was)) list[list.indexOf(was)] = name;
      changed = true;
      continue;
    }
    const p = s.pending.get(name);
    const still = p !== undefined && same(p, f);
    if (!still || f.size === 0 || f.absent) {
      const old = p ? p.old : s.base;
      pending.set(name, { ...at, ...(old ? { old } : {}) });
      continue;
    }
    s.known.set(name, { ...at, gone: 0 });
    changed = true;
    if (p.old !== 'known') fresh.push({ name, size: f.size, mtime: f.mtime, missed: p.old === 'missed' });
  }
  s.pending = pending;
  delete s.base;
  for (const [name, k] of s.known) {
    if (files.has(name)) continue;
    k.gone += 1;
    if (k.gone < 2) continue;
    s.known.delete(name);
    changed = true;
  }
  for (const key of ['waiting', 'missed'] as const) {
    const left = s[key].filter((n) => s.known.has(n));
    if (left.length === s[key].length) continue;
    s[key] = left;
    changed = true;
  }
  return { fresh, changed };
}

/** Nobody looks for a while: what waits is counted with what comes. A batch
 *  whose turn runs (`running`) stays apart until that turn ends. */
export function setAside(s: WatchState, running = false): boolean {
  const names = [...(running ? [] : s.batch?.names ?? []), ...s.waiting];
  s.base ??= 'missed';
  // Not the same at two looks yet: what becomes of it nobody sees.
  for (const p of s.pending.values()) p.old ??= 'missed';
  if (names.length === 0) return false;
  s.missed = [...new Set([...s.missed, ...names])];
  s.waiting = [];
  if (!running) delete s.batch;
  return true;
}

/** A name as the prompt shows it: on one line, with nothing hidden in it. */
export function shownName(name: string): string {
  const plain = withoutHiddenText(name);
  return `${JSON.stringify(plain)}${plain === name ? '' : ' (its real name has characters that do not show)'}`;
}

/** Take the next batch out of what waits. */
export function takeBatch(s: WatchState, dueAt: number): void {
  let chars = 0;
  let n = 0;
  for (const name of s.waiting.slice(0, FILE_WATCH.BATCH)) {
    chars += shownName(name).length + 1;
    if (n > 0 && chars > FILE_WATCH.BATCH_CHARS) break;
    n += 1;
  }
  s.batch = { dueAt, names: s.waiting.slice(0, n) };
  s.waiting = s.waiting.slice(n);
}

const matches = (name: string, endings: readonly string[] | undefined): boolean => !endings || endings.includes(path.extname(name).slice(1).toLowerCase());

// ── On disk ────────────────────────────────────────────────────────────────

const VERSION = 1;
const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === 'string' && n !== '' && !/[/\0]/.test(n));

function parseState(raw: unknown): WatchState | null {
  const r = raw as { version?: unknown; folder?: unknown; ino?: unknown; known?: unknown; waiting?: unknown; missed?: unknown; batch?: { dueAt?: unknown; names?: unknown; given?: unknown }; fires?: unknown; base?: unknown; early?: unknown } | null;
  if (!r || r.version !== VERSION || typeof r.folder !== 'string' || !Array.isArray(r.known) || !isNames(r.waiting) || !isNames(r.missed) || !Array.isArray(r.fires)) return null;
  const known = new Map<string, Known>();
  for (const k of r.known as unknown[]) {
    if (!Array.isArray(k) || typeof k[0] !== 'string' || typeof k[1] !== 'string' || typeof k[2] !== 'number' || typeof k[3] !== 'string') return null;
    known.set(k[0], { ino: k[1], size: k[2], mtime: k[3], gone: 0 });
  }
  const batch = r.batch && Number.isSafeInteger(r.batch.dueAt) && isNames(r.batch.names) ? { dueAt: r.batch.dueAt as number, names: r.batch.names, ...(r.batch.given === true ? { given: true as const } : {}) } : undefined;
  if (r.batch !== undefined && !batch) return null;
  const early = isNames(r.early) ? r.early : [];
  return {
    folder: r.folder, ...(typeof r.ino === 'string' ? { ino: r.ino } : {}), known, pending: new Map(early.map((name) => [name, { ino: '', size: -1, mtime: '', old: 'known' as const }])), waiting: r.waiting, missed: r.missed,
    ...(batch ? { batch } : {}), fires: r.fires.filter((t): t is number => Number.isSafeInteger(t)), base: r.base === 'known' ? 'known' : 'missed',
  };
}

/** `base` and `early`: what was there when the routine was made is known, also
 *  when wmux closed before its first look, or before those files were the same twice. */
const early = (s: WatchState): string[] => [...s.pending].filter(([, p]) => p.old === 'known').map(([name]) => name);
const stored = (s: WatchState): unknown => ({ version: VERSION, folder: s.folder, ...(s.ino ? { ino: s.ino } : {}), known: [...s.known].map(([name, k]) => [name, k.ino, k.size, k.mtime]), waiting: s.waiting, missed: s.missed, ...(s.batch ? { batch: s.batch } : {}), fires: s.fires, ...(s.base === 'known' ? { base: 'known' } : {}), ...(early(s).length > 0 ? { early: early(s) } : {}) });

// ── At work ────────────────────────────────────────────────────────────────

/** The bot's folder as it is now. Null: it cannot be told yet. */
export type WatchedFolder = { ok: true; noSearch: boolean; readOnly: boolean } | { ok: false; why: RoutineFilesStop } | null;

export interface FileWatchDeps {
  /** `<wmuxDir>/factory/file-watch`. */
  dir: string;
  routines: Pick<RoutineStore, 'list' | 'fireFiles' | 'pauseFiles'>;
  /** Without `list` nothing is known of a wake, so none is made. */
  wakes: () => (WakeSinkApi & Partial<Pick<WakeQueue, 'list'>>) | null;
  folder: (botId: string, folder: string) => WatchedFolder;
  /** What bots proposed and did, once it is read. */
  changes: () => Pick<FolderChanges, 'waitsIn' | 'placed'> | null;
  probe?: typeof probeFolder;
  now?: () => number;
  /** What `counts` says of a routine of this bot changed. */
  counted?: (botId: string) => void;
}

/** What a wake of a `files` routine tells the bot. Not ok: no turn, and its
 *  files wait on. */
export type FilesForWake = { ok: true; folder: string; names: string[]; noSearch: boolean; readOnly: boolean } | { ok: false };

type FilesRoutine = BotRoutine & { schedule: Extract<BotRoutine['schedule'], { kind: 'files' }> };
const isFiles = (r: BotRoutine): r is FilesRoutine => r.schedule.kind === 'files';
/** A park lifts by itself: its files wait. Any other pause sets them aside. */
const watched = (r: BotRoutine): boolean => r.state === 'active' || (r.state === 'paused' && r.paused?.reason === 'park');

export class FileWatch {
  private readonly states = new Map<string, WatchState>();
  /** Not on disk as they are, by the number of the last change. */
  private readonly unsaved = new Map<string, number>();
  private changes = 0;
  /** The computer goes to sleep, or is. */
  private asleep = false;
  /** Times nobody looked, as the system tells them. */
  private gaps = 0;
  /** Loaded in this run, and its batch not judged yet. */
  private readonly restarted = new Set<string>();
  private readonly rest = new Map<string, { until: number; ms: number }>();
  private readonly againAt = new Map<string, number>();
  private readonly lookedAt = new Map<string, number>();
  /** By folder: why it could not be looked at. */
  private readonly trouble = new Map<string, RoutineFilesTrouble>();
  /** What the readers were last told, by routine. */
  private readonly told = new Map<string, string>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private working: Promise<void> | null = null;
  private more = false;
  /** What bots' changes put where, as of this round. */
  private placed: ReturnType<FolderChanges['placed']> | null = null;

  constructor(private readonly deps: FileWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.running = true;
    this.changed();
  }

  dispose(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The routines changed: look now, and from then on while there is one. */
  changed(): void {
    if (!this.running) return;
    if (this.working) this.more = true;
    else if (this.states.size > 0 || this.deps.routines.list().some(isFiles)) void this.look();
  }

  /** The computer goes to sleep, or is back. What comes in between came while
   *  nobody looked, whether or not a round ran at either end. */
  sleep(on: boolean): void {
    this.asleep = on;
    this.gaps += 1;
    for (const [id, s] of this.states) {
      s.base ??= 'missed';
      this.touch(id);
    }
    if (!on) this.changed();
  }

  private touch(id: string): void {
    this.changes += 1;
    this.unsaved.set(id, this.changes);
  }

  counts(routineId: string): BotRoutine['files'] {
    const s = this.states.get(routineId);
    if (!s) return undefined;
    const trouble = this.trouble.get(s.folder) ?? (s.away ? 'gone' : undefined);
    return { waiting: s.waiting.length + (s.batch?.names.length ?? 0), missed: s.missed.length, ...(trouble ? { trouble } : {}) };
  }

  /** The owner starts it with what came while nobody looked: how many. */
  startMissed(routineId: string): number {
    const s = this.states.get(routineId);
    const n = s?.missed.length ?? 0;
    if (!s || n === 0) return 0;
    s.waiting.push(...s.missed);
    s.missed = [];
    this.touch(routineId);
    this.changed();
    return n;
  }

  private tell(): void {
    for (const r of this.deps.routines.list().filter(isFiles)) {
      const now = JSON.stringify(this.counts(r.id) ?? null);
      if (this.told.get(r.id) === now) continue;
      this.told.set(r.id, now);
      this.deps.counted?.(r.botId);
    }
  }

  /** What is kept of every such routine is read. */
  ready(): boolean {
    return !this.running || this.deps.routines.list().every((r) => !isFiles(r) || this.states.has(r.id) || r.paused?.files === 'newer');
  }

  /** The batch of the wake `dueAt` of a routine, for the turn that begins. */
  forWake(routineId: string, dueAt: number): FilesForWake {
    const r = this.deps.routines.list().find((x) => x.id === routineId);
    if (!r || !isFiles(r)) return { ok: false };
    const s = this.states.get(routineId);
    const at = this.deps.folder(r.botId, r.schedule.folder);
    if (!at?.ok || !s || s.folder !== r.schedule.folder || s.batch?.dueAt !== dueAt || s.batch.names.length === 0) return { ok: false };
    // Proposed meanwhile, by the owner's own turn say: a second one would replace it.
    if (!s.batch.given && this.deps.changes()?.waitsIn(r.botId, s.folder) !== false) return { ok: false };
    if (!s.batch.given) {
      s.batch.given = true;
      this.touch(routineId);
      // On disk soon, so that a wmux closed right after the turn repeats none.
      this.changed();
    }
    return { ok: true, folder: s.folder, names: s.batch.names.map(shownName), noSearch: at.noSearch, readOnly: at.readOnly };
  }

  /** The owner cut the turn of the wake `dueAt`. */
  cut(routineId: string, dueAt: number): void {
    const s = this.states.get(routineId);
    if (!s?.batch || s.batch.dueAt !== dueAt) return;
    this.setMissed(s);
    this.touch(routineId);
    this.changed();
  }

  private setMissed(s: WatchState): void {
    s.missed = [...new Set([...s.missed, ...(s.batch?.names ?? []).filter((n) => s.known.has(n))])];
    delete s.batch;
  }

  /** One round over every routine; resolves when it is done. */
  look(): Promise<void> {
    this.working ??= this.round().catch((err) => console.warn(`[factory] new files: ${String(err)}`)).finally(() => {
      this.working = null;
      if (!this.running) return;
      this.tell();
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      if (this.more) {
        this.more = false;
        void this.look();
      } else if (this.deps.routines.list().some((r) => isFiles(r) && (watched(r) || this.states.get(r.id)?.batch))) {
        this.timer = setTimeout(() => { void this.look(); }, FILE_WATCH.LOOK_MS);
        this.timer.unref?.();
      }
    });
    return this.working;
  }

  private async round(): Promise<void> {
    const all = this.deps.routines.list().filter(isFiles);
    await this.forget(new Set(all.map((r) => r.id)));
    // Read before anything else: a wake that waits needs its names.
    for (const r of all) await this.stateOf(r);
    if (this.asleep) return;
    this.placed = null;
    const folders = new Map<string, FilesRoutine[]>();
    for (const r of all) {
      const s = this.states.get(r.id);
      if (!s) {
        if (watched(r)) this.deps.routines.pauseFiles(r.id, 'newer');
        continue;
      }
      if (!watched(r)) {
        this.settlePaused(r, s);
        await this.save(r.id);
        continue;
      }
      const at = this.deps.folder(r.botId, r.schedule.folder);
      if (at && !at.ok) this.deps.routines.pauseFiles(r.id, at.why);
      else if (at) folders.set(s.folder, [...(folders.get(s.folder) ?? []), r]);
    }
    for (const [folder, routines] of folders) {
      await this.lookIn(folder, routines);
      for (const r of routines) await this.hand(r.id);
    }
  }

  /** A paused routine: its turn that still runs keeps its files until it ends. */
  private settlePaused(r: FilesRoutine, s: WatchState): void {
    const wake = this.wakeOf(r, s);
    const ended = !!s.batch?.given && wake?.state === 'done';
    if (ended) delete s.batch;
    if (setAside(s, wake?.state === 'running') || ended) this.touch(r.id);
  }

  private wakeOf(r: FilesRoutine, s: WatchState): WakeItem | undefined {
    if (!s.batch) return undefined;
    return this.deps.wakes()?.list?.({ botId: r.botId }).filter((w) => w.reason.kind === 'routine' && w.reason.routineId === r.id && w.reason.dueAt === s.batch?.dueAt).pop();
  }

  private async lookIn(folder: string, routines: readonly FilesRoutine[]): Promise<void> {
    const rest = this.rest.get(folder);
    if (rest && this.ahead(rest.until, FILE_WATCH.REST_MAX_MS)) return;
    // What a bot put there could not be told from the rest.
    if (!this.deps.changes()) return;
    if (this.ahead((this.lookedAt.get(folder) ?? -Infinity) + FILE_WATCH.APART_MS, FILE_WATCH.APART_MS)) return;
    this.lookedAt.set(folder, this.now());
    const gaps = this.gaps;
    const at = await (this.deps.probe ?? probeFolder)({ op: 'list', root: folder });
    // Asked before a sleep: the next look says what is there now.
    if (gaps !== this.gaps) {
      this.lookedAt.delete(folder);
      return;
    }
    if (!at.ok && at.code !== 'ENOENT' && at.code !== 'ENOTDIR') {
      // An error is not an empty folder.
      const ms = Math.min(FILE_WATCH.REST_MAX_MS, (rest?.ms ?? FILE_WATCH.LOOK_MS / 2) * 2);
      this.rest.set(folder, { until: this.now() + ms, ms });
      // A drive that wakes up may miss one look.
      if (at.code === 'EPERM' || at.code === 'EACCES') this.trouble.set(folder, 'refused');
      else if (rest) this.trouble.set(folder, 'silent');
      return;
    }
    this.rest.delete(folder);
    this.trouble.delete(folder);
    for (const r of routines) {
      const s = this.states.get(r.id);
      if (!s) continue;
      if (!at.ok || at.root !== folder) {
        s.away = true;
        continue;
      }
      if (at.many) {
        this.deps.routines.pauseFiles(r.id, 'many');
        continue;
      }
      const seen = lookAt(s, at);
      const mine = seen.fresh.length > 0 ? await this.placedByBots(folder, seen.fresh) : new Set<string>();
      for (const f of seen.fresh) if (!mine.has(f.name) && matches(f.name, r.schedule.endings)) (f.missed ? s.missed : s.waiting).push(f.name);
      if (seen.changed) this.touch(r.id);
    }
  }

  /** Which of these a bot's change put there, or an Undo or the owner put
   *  back: the same content at a place one of its steps names. */
  private async placedByBots(folder: string, files: readonly Fresh[]): Promise<Set<string>> {
    const out = new Set<string>();
    this.placed ??= this.deps.changes()?.placed() ?? null;
    const ask = new Map<string, Set<string>>();
    const sizes = new Set<number>();
    for (const f of files) {
      const abs = path.join(folder, f.name);
      const ids = (this.placed?.(abs) ?? []).filter((p) => p.size === f.size).map((p) => p.id);
      if (ids.includes(`stat:${f.size}:${BigInt(f.mtime) / 1_000_000n}`)) out.add(f.name);
      else if (ids.length > 0) {
        ask.set(abs, new Set(ids));
        sizes.add(f.size);
      }
    }
    if (ask.size === 0) return out;
    const at = await (this.deps.probe ?? probeFolder)({ op: 'files', root: folder, paths: [...ask.keys()], sizes: [...sizes] }, 20_000);
    // What cannot be compared counts as the bot's: two bots never wake each
    // other for ever.
    for (const [abs, ids] of ask) {
      const hash = at.ok ? at.files.find((f) => f.asked === abs)?.hash : undefined;
      if (hash === undefined || hash.length !== 64 || ids.has(hash)) out.add(path.basename(abs));
    }
    return out;
  }

  /** Settle the batch on its way, then hand over the next one. */
  private async hand(id: string): Promise<void> {
    const s = this.states.get(id);
    const wakes = this.deps.wakes();
    const get = (): FilesRoutine | undefined => this.deps.routines.list().filter(isFiles).find((x) => x.id === id && x.state === 'active');
    const r = get();
    if (s && wakes?.list && r) {
      const wake = this.wakeOf(r, s);
      const onItsWay = !!wake && (wake.state === 'queued' || wake.state === 'running' || wake.state === 'parked');
      if (s.batch && wake?.state === 'interrupted' && this.restarted.has(id)) {
        // Cut by the end of wmux: handed over again, by a wake of its own.
        s.batch = { ...s.batch, dueAt: 0 };
      } else if (s.batch && wake?.state === 'interrupted') {
        // Cut by the owner.
        this.setMissed(s);
        this.touch(id);
      } else if (s.batch && wake?.state === 'done') {
        // Through, when the turn had the names; else they wait on.
        if (!s.batch.given) s.waiting = [...s.batch.names, ...s.waiting];
        delete s.batch;
        this.touch(id);
      }
      if (s.batch && !onItsWay) {
        // For a turn that comes again: only what is still there. One look's gap
        // may be a save, so the next look says.
        if (s.batch.names.some((n) => (s.known.get(n)?.gone ?? 0) > 0)) {
          s.batch = { dueAt: 0, names: s.batch.names };
          this.restarted.delete(id);
          await this.save(id);
          return;
        }
        const names = s.batch.names.filter((n) => s.known.has(n));
        if (names.length < s.batch.names.length) this.touch(id);
        if (names.length > 0) s.batch = { dueAt: s.batch.dueAt, names };
        else delete s.batch;
      }
      this.restarted.delete(id);
      if (!onItsWay && (s.batch || s.waiting.length > 0) && this.mayHand(r)) {
        // No two of its wakes have one time, also when the clock was set back.
        const dueAt = this.now() + (s.batch?.dueAt === this.now() || s.fires.includes(this.now()) ? 1 : 0);
        if (s.batch) s.batch = { ...s.batch, dueAt };
        else takeBatch(s, dueAt);
        const before = this.recent(s);
        s.fires = [...before, dueAt];
        this.touch(id);
        // On disk first. Nothing waits between the last look and the wake.
        const still = await this.save(id) ? get() : undefined;
        const may = !!still && this.mayHand(still, true);
        const fired = may && this.deps.routines.fireFiles(id, dueAt);
        if (may && !fired) this.againAt.set(id, this.now() + FILE_WATCH.AGAIN_MS);
        // Only a wake that was queued is one of the hour's.
        if (!fired) {
          s.fires = before;
          this.touch(id);
        }
        return;
      }
    }
    await this.save(id);
  }

  private mayHand(r: FilesRoutine, counted = false): boolean {
    const now = this.now();
    if (this.ahead(this.againAt.get(r.id) ?? 0, FILE_WATCH.AGAIN_MS)) return false;
    if (r.quietHours && inQuietHours(r.quietHours, now)) return false;
    const changes = this.deps.changes();
    if (!changes || changes.waitsIn(r.botId, r.schedule.folder)) return false;
    if (!this.deps.folder(r.botId, r.schedule.folder)?.ok) return false;
    const others = this.deps.routines.list(r.botId);
    // Another one's files of the same folder are on their way: the change that
    // turn proposes would be replaced by this one's.
    const near = (x: BotRoutine): boolean => x.id !== r.id && isFiles(x) && (within(x.schedule.folder, r.schedule.folder) || within(r.schedule.folder, x.schedule.folder));
    const live = new Set((this.deps.wakes()?.list?.({ botId: r.botId, states: ['queued', 'running', 'parked'] }) ?? []).flatMap((w) => (w.reason.kind === 'routine' ? [w.reason.routineId] : [])));
    if (others.some((x) => near(x) && live.has(x.id))) return false;
    const fires = others.reduce((n, x) => n + this.recent(this.states.get(x.id)).length, 0);
    return fires < FILE_WATCH.PER_HOUR + (counted ? 1 : 0);
  }

  /** Whether `t` is still to come; further off than it was ever set, the clock
   *  was set back since. */
  private ahead(t: number, most: number): boolean {
    return t > this.now() && t <= this.now() + most;
  }

  /** Its wakes of the last hour; one ahead of now is from another clock. */
  private recent(s: WatchState | undefined): number[] {
    const now = this.now();
    return (s?.fires ?? []).filter((t) => t > now - 3_600_000 && t <= now + 1);
  }

  // ── The routines' files ──

  private file(id: string): string {
    return path.join(this.deps.dir, `${id}.json`);
  }

  /** Read it once. A newer wmux's is left alone: null. */
  private async stateOf(r: FilesRoutine): Promise<WatchState | null> {
    let s = this.states.get(r.id) ?? null;
    if (!s) {
      try {
        // Between two writes the last one is the backup (atomicWrite's rotation).
        const text = await fs.promises.readFile(this.file(r.id), 'utf8').catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return fs.promises.readFile(`${this.file(r.id)}.bak`, 'utf8');
        });
        const raw = JSON.parse(text) as { version?: unknown } | null;
        if (typeof raw?.version === 'number' && raw.version > VERSION) return null;
        s = parseState(raw);
        if (s) this.restarted.add(r.id);
      } catch {
        s = null;
      }
    }
    if (!s || s.folder !== r.schedule.folder) {
      s = newWatchState(r.schedule.folder);
      this.restarted.delete(r.id);
      this.touch(r.id);
    }
    this.states.set(r.id, s);
    return s;
  }

  /** False: it is not on disk; tried again at the next round. */
  private async save(id: string): Promise<boolean> {
    const s = this.states.get(id);
    const change = this.unsaved.get(id);
    if (!s || change === undefined) return true;
    try {
      await fs.promises.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      await atomicWriteJSON(this.file(id), stored(s), { durable: true });
      // What changed while it was written is still to save.
      if (this.unsaved.get(id) === change) this.unsaved.delete(id);
      return true;
    } catch (err) {
      console.warn(`[factory] new files of ${id} not saved: ${String(err)}`);
      return false;
    }
  }

  /** Routines that are gone take their names with them. */
  private async forget(ids: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.states.keys()]) {
      if (ids.has(id)) continue;
      for (const m of [this.states, this.unsaved, this.restarted, this.againAt, this.told]) m.delete(id);
    }
    const names = await fs.promises.readdir(this.deps.dir).catch(() => [] as string[]);
    for (const name of names) {
      const id = name.split('.')[0];
      if (ROUTINE_ID_RE.test(id) && !ids.has(id)) await fs.promises.rm(path.join(this.deps.dir, name), { force: true }).catch(() => undefined);
    }
  }
}

let current: FileWatch | null = null;
export function setFileWatch(watch: FileWatch | null): void {
  current = watch;
}
/** A restored wake may start: the names it is for are read. */
export function fileWatchReady(): boolean {
  return current?.ready() ?? true;
}
