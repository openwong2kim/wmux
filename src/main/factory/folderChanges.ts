// ─── What bots propose to change in connected folders ──────────────────────
//
// shared/botFolderChange.ts. One change is a folder of its own,
// `<wmuxDir>/factory/folder-changes/<id>/`: `change.json` (the proposal, and
// from the approval on the journal of what was done) and `new/` (its new files
// as they were when it was proposed). What the bot does to its files after that
// changes nothing. Rules:
//   - who proposes: a turn that may write files (wakeTaint.ts
//     runningWakeWrites). Not a guest's, a mail's, a mention's, a look's;
//   - where: a connected folder the owner did not set to read only. What is
//     closed to reading there is closed here, under its old and its new name;
//   - only the owner approves, what they saw (`hash`), and everything is looked
//     at again first: whatever changed since ends it before anything is done;
//   - a file goes to the system's Trash as it was shown, one by one, never a
//     folder, and never anywhere else: where there is no Trash it stays. A copy
//     (`old/`) is kept until it is seen there; an Undo takes it out again, or,
//     where wmux may not look into the Trash, uses that copy;
//   - each step is in the journal, on disk, before it begins, and the process
//     that does it (folderApplier.ts) waits for that. After a crash nothing
//     goes on by itself: the owner chooses Finish or Put back, and each step is
//     told by what the disk holds;
//   - never two at work in one folder, nor in one inside another: not before
//     the process of the last one is really over, also one of an earlier run
//     of wmux;
//   - a journal that cannot be read is left where it is, and said, and nothing
//     is approved until the owner has dismissed it: it may have stopped half way.
//
// Outside text goes along: a file that carries it is recorded by content and
// by its new place (botFileRecords.ts) before it is there.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import { BOT_ID_RE } from '../../shared/bot';
import type { ConnectedFolder } from '../../shared/botConnectedFolder';
import { withoutHiddenText } from '../../shared/botTextScan';
import { FOLDER_CHANGE_LIMITS, type FolderChangeReason, type FolderChangeResult, type FolderChangeState, type FolderChangeView, trashesInFolders } from '../../shared/botFolderChange';
import { homeShortPath } from './botCreate';
import { BOT_SWITCHED_OFF } from './botExec';
import { outsideNameRefusal, runsOnOpen, strict, wakeWrites, workPath, type BotFilesContext } from './botFiles';
import { readContentAsync, type BotFileRecords } from './botFileRecords';
import { botFolderProtectedName, checkBotFolderPath } from './botFolderPath';
import { closedNameOf, deepest, looksSynced, within } from './connectedFolders';
import { APPLIER_LIMITS, APPLIER_MARK, openApplier, type Applier, type ApplierAnswer, type ApplierStep, type InTrash, type Place } from './folderApplier';
import { isWin32UnsafeName, namesWin32Stream } from './roomFiles';

const VERSION = 1;
const ID_RE = /^chg-[0-9a-f]{16}$/;
/** Before its journal is there; nothing of it was shown to anybody. */
const MAKING = 'making-';
/** A journal that cannot be read, once the owner has seen it. */
const DISMISSED = 'dismissed-';
/** Ended ones kept per bot. */
const ENDED_MAX = 50;
/** How long the Trash may take to answer. */
const TRASH_MS = 20_000;

interface Step extends ApplierStep {
  /** put: below the work folder. */
  source?: string;
  /** trash: which file it is, for an Undo to know it by. */
  ino?: string;
  /** trash: what was in the Trash by its name before it was asked for, and
   *  where the file was found there afterwards. */
  names?: string[];
  bin?: InTrash;
  /** trash: gone from its place, and wmux may not look into the Trash. `frozen`
   *  is kept for Undo. */
  unseen?: true;
  size: number;
  /** Folders on the way to `to` that were not there. */
  dirs: number;
  outside?: true;
  /** A file there whose name looks like the new one, when it was proposed. */
  alike?: string;
  moreNames?: true;
  /** 'doing' and 'undoing' are written before the step begins. 'left': an Undo
   *  could not take it back. */
  status: 'todo' | 'doing' | 'done' | 'undoing' | 'undone' | 'left';
  /** Left, and it had not come to its end. */
  half?: true;
  why?: string;
  whyCode?: FolderChangeReason;
}

interface Change {
  version: typeof VERSION;
  id: string;
  botId: string;
  at: number;
  state: FolderChangeState;
  roots: string[];
  steps: Step[];
  reason?: string;
  outside: boolean;
  why?: 'text' | 'routine' | 'both';
  hash: string;
  message?: string;
  messageCode?: FolderChangeReason;
  /** Its last process. */
  pid?: number;
  /** When it came to its state. */
  since: number;
  /** The wake whose prompt told the bot of that. */
  toldIn?: string;
}

export interface FolderChangeDeps {
  wmuxDir: string;
  records: BotFileRecords;
  connected: (botId: string) => readonly ConnectedFolder[];
  /** The places of the bots' work folders. */
  closed: () => readonly string[];
  /** The bot's own; null: none now. */
  workFolder: (botId: string) => string | null;
  enabled: (botId: string) => boolean;
  /** What the bot's conversation read is kept out of web searches
   *  (conversationMarks.ts). */
  noted?: (botId: string) => boolean;
  /** systemTrash.ts trashItem: `before` is asked right before the system is. */
  trash: (abs: string, before: () => Promise<void>) => Promise<void>;
  /** It has another state: the card follows. */
  changed?: (view: FolderChangeView) => void;
  now?: () => number;
  /** Tests. */
  trashHere?: boolean;
  trashMs?: number;
  open?: typeof openApplier;
  stillRuns?: (pid: number, id: string) => Promise<boolean>;
}

const abs = (p: Place): string => path.join(p.root, ...p.rel);
const relOf = (p: Place): string => p.rel.join('/');
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
/** The names in a path. */
const namesOf = (p: string): string[] => path.normalize(p).split(/[\\/]+/).filter((n) => n && n !== '.');
/** One spelling where names that differ in case, or in how letters are
 *  composed, may be one file. */
const keyOf = (p: string): string => path.normalize(p).normalize('NFC').toLowerCase();
const FINAL: ReadonlySet<FolderChangeState> = new Set(['denied', 'expired', 'replaced', 'refused', 'undone']);

/** Why something was not done, by its code: English, as it is stored and as a bot
 *  reads it. The owner's window words the code in its own language
 *  (`room.folderChange.why.*`). */
const REASONS: Readonly<Record<string, string>> = {
  timeout: 'the drive does not answer',
  gone: 'the folder is not there any more; is its drive on?',
  volume: 'the folders are on different drives, and a file is moved only within one',
  link: 'there is a link on the way',
  'not-folder': 'there is a file where a folder should be',
  package: 'it is inside a package',
  missing: 'it is not there any more',
  'not-file': 'it is not a file',
  'hard-link': 'it is a hard link',
  'not-downloaded': 'it is not downloaded to this computer',
  downloading: 'it is still being downloaded',
  open: 'it is open in a program',
  taken: 'there is a file by that name already',
  changed: 'it was changed since',
  aside: 'a version of the file is kept under this name, as its own name was taken',
  records: 'wmux could not save its records',
  'no-trash': 'the system did not put it into the Trash (this drive may have none, or no room for it), so it stays where it is; nothing was deleted',
  'big-for-trash': `it is over ${APPLIER_LIMITS.HASH_BYTES / 1024 / 1024} MB, too big for the copy wmux keeps until it is in the Trash, so it stays`,
  locked: 'it is locked (Get Info, Locked), so it stays',
  beside: 'the file from before is kept under this name, as there is a new one by its own',
  'no-room': 'there is no room for the copy wmux keeps until it is in the Trash, so it stays',
  'trash-newer': 'it was saved in the last moment, and that version is in the Trash; take it from there yourself',
  'not-in-trash': 'it is not in the Trash any more',
  'trash-closed': 'the system does not let wmux look into the Trash; put it back from there yourself',
  ENOSPC: 'the drive is full',
  EROFS: 'the drive cannot be written',
  EACCES: 'the system does not allow it',
  EPERM: 'the system does not allow it',
  EBUSY: 'a program has it open',
  ended: 'the work was ended',
  'wmux-ended': 'wmux ended while it was at work',
  journal: 'wmux could not save its journal',
  off: BOT_SWITCHED_OFF,
  disconnected: 'the folder is not connected any more, or read only',
  'folders-changed': 'the connected folders changed since',
  'no-search': 'its folder is kept out of web searches and the other one is not, so the file stays; the owner can move it, or switch that on there',
  'not-shown': 'it is not what was shown any more',
  'no-card': 'its card could not be shown to you',
  'not-waiting': 'it is not waiting any more',
  'look-again': 'that is not what was shown; look at it again',
  unfinished: 'an earlier change in this folder stopped half way; finish it or put it back first, on its card or in Settings, Bots',
  busy: 'another change is at work in this folder; try again in a moment',
  'drive-waits': 'an earlier change still waits for the drive; try again later, or restart the computer',
  'nothing-to-finish': 'there is nothing to finish',
  'being-put-back': 'it was being put back; put it back',
  'nothing-to-put-back': 'there is nothing to put back',
  'nothing-to-delete': 'there is nothing to delete now',
  'copy-stays': 'not every copy could be deleted; try again',
  'not-saved': 'wmux could not save that; try again',
};
interface Reason extends FolderChangeReason { text: string }
/** `name`: the file or folder it is about, when that is not the step's own. */
const because = (code: string, name?: string): Reason => ({ code, ...(name ? { name } : {}), text: `${name && code !== 'gone' ? `${name}: ` : ''}${REASONS[code] ?? `the system said ${code}`}` });
const why = (r: Extract<ApplierAnswer, { ok: false }>): Reason => because(r.code, r.what);
/** Of the file `at`. */
const of = (at: string, r: Reason): Reason => ({ ...r, at: path.posix.basename(at), text: `${at}: ${r.text}` });
const codeOf = ({ code, name, at }: Reason): FolderChangeReason => ({ code, ...(name ? { name } : {}), ...(at ? { at } : {}) });

/** Whether the process `pid` is still the one that worked on `id`. What cannot
 *  be told counts as yes. */
export function applierStillRuns(pid: number, id: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 5_000, windowsHide: true }, (err, out) => resolve(!!err || out.toLowerCase().includes(path.basename(process.execPath).toLowerCase())));
      return;
    }
    execFile('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeout: 5_000, maxBuffer: 1024 * 1024 }, (err, out) => resolve(err ? (err as { code?: unknown }).code !== 1 : out.includes(APPLIER_MARK) && out.includes(id)));
  });
}

const isPlace = (v: unknown): v is Place => {
  const p = v as Partial<Place> | null;
  return !!p && typeof p.root === 'string' && path.isAbsolute(p.root) && Array.isArray(p.rel) && p.rel.length > 0 && p.rel.every((n) => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[\\/\0]/.test(n));
};

const isCode = (v: unknown): boolean => v === undefined || (!!v && typeof v === 'object' && ['code', 'name', 'at'].every((k) => { const x = (v as Record<string, unknown>)[k]; return typeof x === 'string' || (k !== 'code' && x === undefined); }));

/** null: not one this build can read. */
const isBin = (b: InTrash): boolean => !!b && typeof b === 'object' && typeof b.root === 'string' && path.isAbsolute(b.root) && typeof b.name === 'string' && b.name !== '' && b.name !== '..' && !/[\\/]/.test(b.name) && typeof b.ino === 'string';

function parse(raw: unknown, id: string): Change | null {
  const c = raw as Partial<Change> | null;
  if (!c || typeof c !== 'object' || c.version !== VERSION || c.id !== id || typeof c.botId !== 'string' || !BOT_ID_RE.test(c.botId)) return null;
  if (!Number.isSafeInteger(c.at) || !Number.isSafeInteger(c.since) || typeof c.hash !== 'string' || typeof c.outside !== 'boolean' || (c.why !== undefined && !['text', 'routine', 'both'].includes(c.why)) || !Array.isArray(c.roots) || !Array.isArray(c.steps)) return null;
  if (!['pending', 'applying', 'stopped', 'applied', 'undoing'].includes(c.state as string) && !FINAL.has(c.state as FolderChangeState)) return null;
  if (!isCode(c.messageCode)) return null;
  for (const s of c.steps as Array<Partial<Step> | null>) {
    if (!s || !isCode(s.whyCode) || !['put', 'move', 'trash'].includes(s.op as string) || !isPlace(s.to) || (s.op !== 'put') !== isPlace(s.from) || (s.ino !== undefined && typeof s.ino !== 'string') || (s.names !== undefined && !(Array.isArray(s.names) && s.names.every((n) => typeof n === 'string'))) || (s.bin !== undefined && !isBin(s.bin)) || typeof s.id !== 'string' || !/^\.wmux-[0-9a-f]{16}-\d+\.tmp$/.test(s.tmp ?? '')) return null;
    if (![s.to, ...(s.from ? [s.from] : [])].every((p) => (c.roots as string[]).includes(p.root)) || !Number.isSafeInteger(s.dirs) || !Number.isSafeInteger(s.size)) return null;
    if (!['todo', 'doing', 'done', 'undoing', 'undone', 'left'].includes(s.status as string)) return null;
  }
  return c as Change;
}

export class FolderChanges {
  private readonly all = new Map<string, Change>();
  /** Changes whose journal cannot be read, by id. */
  private readonly unreadable = new Set<string>();
  /** The folders a process is at work in, until it is over. */
  private readonly busy = new Map<string, readonly string[]>();
  /** Per bot: proposals are made one after the other. */
  private readonly proposing = new Map<string, Promise<unknown>>();
  /** Per change: what the Trash was asked and has not answered. */
  private readonly trashing = new Map<string, Promise<unknown>>();
  /** Per change: its journal is written one after the other. */
  private readonly saving = new Map<string, Promise<void>>();
  private readonly dir: string;
  private readonly now: () => number;

  constructor(private readonly deps: FolderChangeDeps) {
    this.dir = path.join(deps.wmuxDir, 'factory', 'folder-changes');
    this.now = deps.now ?? Date.now;
  }

  /** Read what is there. A change that was at work when wmux ended is stopped:
   *  the owner says how it goes on. */
  async load(): Promise<void> {
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    for (const id of names) {
      if (id.startsWith(MAKING)) {
        await fs.promises.rm(path.join(this.dir, id), { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (!ID_RE.test(id)) continue;
      let c: Change | null = null;
      try {
        // Between two writes the last one is the backup (atomicWrite's rotation):
        // no step began after it.
        const text = await fs.promises.readFile(this.file(id), 'utf8').catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return fs.promises.readFile(`${this.file(id)}.bak`, 'utf8');
        });
        c = parse(JSON.parse(text), id);
      } catch {
        c = null;
      }
      if (!c) {
        this.unreadable.add(id);
        console.warn(`[factory] folder change ${id}: its journal cannot be read, so it is left as it is, in ${path.join(this.dir, id)}`);
        continue;
      }
      this.all.set(id, c);
      if (c.state === 'applying' || c.state === 'undoing') await this.to(c, 'stopped', because('wmux-ended')).catch(() => undefined);
    }
    await this.prune();
  }

  /** Where the journals are that could not be read. */
  unreadablePaths(): string[] {
    return [...this.unreadable].map((id) => path.join(this.dir, id));
  }

  unreadableRecords(): Array<{ id: string; path: string }> {
    return [...this.unreadable].map((id) => ({ id, path: path.join(this.dir, id) }));
  }

  /** The owner has seen that one cannot be read: it holds nothing up any more,
   *  and stays on the disk. */
  async dismissUnreadable(id: string): Promise<boolean> {
    if (!this.unreadable.has(id)) return false;
    try {
      await fs.promises.rename(path.join(this.dir, id), path.join(this.dir, DISMISSED + id));
    } catch {
      return false;
    }
    this.unreadable.delete(id);
    return true;
  }

  list(botId?: string): FolderChangeView[] {
    return [...this.all.values()].filter((c) => botId === undefined || c.botId === botId).sort((a, b) => b.at - a.at).map(view);
  }

  get(id: string): FolderChangeView | null {
    const c = this.all.get(id);
    return c ? view(c) : null;
  }

  /** Whether a change of the bot waits for the owner, or is at work, in or
   *  around `folder`. */
  waitsIn(botId: string, folder: string): boolean {
    return [...this.all.values()].some((c) => c.botId === botId && ['pending', 'applying', 'stopped', 'undoing'].includes(c.state) && overlap(c.roots, [folder]));
  }

  /** The files that a step of any bot's change took from a path or put there,
   *  from the moment it began: asked by the path, as it is now. */
  placed(): (p: string) => ReadonlyArray<{ id: string; size: number }> {
    const at = new Map<string, Array<{ id: string; size: number }>>();
    for (const c of this.all.values()) {
      for (const s of c.steps) {
        if (s.status === 'todo') continue;
        for (const e of ends(s)) {
          const key = keyOf(abs(e));
          at.set(key, [...(at.get(key) ?? []), { id: s.id, size: s.size }]);
        }
      }
    }
    return (p) => at.get(keyOf(p)) ?? [];
  }

  // ── The bot ───────────────────────────────────────────────────────────────

  async propose(raw: unknown, ctx: BotFilesContext): Promise<FolderChangeResult> {
    const before = this.proposing.get(ctx.botId) ?? Promise.resolve();
    const mine = before.then(() => this.make(raw, ctx));
    const settled = mine.catch(() => undefined);
    this.proposing.set(ctx.botId, settled);
    try {
      return await mine;
    } catch (err) {
      console.warn(`[factory] folder change of ${ctx.botId} not made: ${String(err)}`);
      return no('wmux could not save the proposal; try again later');
    } finally {
      if (this.proposing.get(ctx.botId) === settled) this.proposing.delete(ctx.botId);
    }
  }

  private async make(raw: unknown, ctx: BotFilesContext): Promise<FolderChangeResult> {
    const p = raw && typeof raw === 'object' ? (raw as { steps?: unknown; reason?: unknown }) : {};
    if (!Array.isArray(p.steps) || p.steps.length === 0 || p.steps.length > FOLDER_CHANGE_LIMITS.STEPS) return no(`give 1 to ${FOLDER_CHANGE_LIMITS.STEPS} steps`);
    if (p.reason !== undefined && !isText(p.reason, 5_000)) return no('reason is a short text');
    const w = wakeWrites(ctx);
    if (!w.ok) return no(w.reason);
    const { wake } = w.may;
    const outside = strict(w.may);
    /** Asked again after every wait. */
    const refusal = (): string | null => {
      if (!this.deps.enabled(ctx.botId)) return BOT_SWITCHED_OFF;
      // What it makes may hold what it read: only where the same rule holds.
      if (this.deps.noted?.(ctx.botId) && steps.some((s) => s.op === 'put' && !this.rulesOf(ctx.botId, s.to.root)?.noSearch)) return 'this conversation read a folder the owner keeps out of web searches, so its new files go only into folders with the same rule; tell the owner';
      const again = wakeWrites(ctx);
      return !again.ok ? again.reason : again.may.wake !== wake ? 'this turn is over' : null;
    };
    const steps: Step[] = [];
    const off = refusal();
    if (off) return no(off);

    const id = `chg-${randomBytes(8).toString('hex')}`;
    for (const [i, one] of (p.steps as unknown[]).entries()) {
      const s = (one && typeof one === 'object' ? one : {}) as { put?: unknown; move?: unknown; trash?: unknown; to?: unknown };
      const from = s.put ?? s.move ?? s.trash;
      const given = [s.put, s.move, s.trash].filter((x) => x !== undefined).length;
      if (given !== 1 || !isText(from, FOLDER_CHANGE_LIMITS.PATH) || (s.trash === undefined ? !isText(s.to, FOLDER_CHANGE_LIMITS.PATH) : s.to !== undefined)) return no(`step ${i + 1}: give put or move, and to; or trash alone`);
      const at = s.put !== undefined ? null : this.place(from, ctx.botId);
      if (typeof at === 'string') return no(`${from}: ${at}`);
      const tmp = `.wmux-${id.slice(4)}-${i}.tmp`;
      if (s.trash !== undefined && at) {
        if (!(this.deps.trashHere ?? trashesInFolders(process.platform))) return no('on this system wmux puts nothing of a connected folder into the Trash yet; list the files for the owner instead');
        const why = this.closedRefusal(at);
        if (why) return no(`${from}: ${why}`);
        steps.push({ op: 'trash', from: at, to: { root: at.root, rel: [...at.rel] }, id: '', tmp, size: 0, dirs: 0, status: 'todo' });
        continue;
      }
      if (!isText(s.to, FOLDER_CHANGE_LIMITS.PATH)) return no(`step ${i + 1}: give to`);
      const to = this.place(/[\\/]$/.test(s.to) ? s.to + path.basename(from) : s.to, ctx.botId);
      if (typeof to === 'string') return no(`${s.to}: ${to}`);
      const why = this.nameRefusal(at, to, path.basename(from), outside) ?? (at ? this.rulesRefusal(ctx.botId, at, to) : null);
      if (why) return no(`${s.to}: ${why}`);
      steps.push({ op: at ? 'move' : 'put', ...(at ? { from: at } : { source: from }), to, id: '', tmp, size: 0, dirs: 0, status: 'todo' });
    }
    // What cannot be done stops the change while the old files are still there.
    steps.sort((a, b) => Number(a.op === 'trash') - Number(b.op === 'trash'));
    // Two steps never meet at one name.
    const names = steps.flatMap(ends).map((p) => keyOf(abs(p)));
    if (new Set(names).size !== names.length) return no('two steps name the same file');
    const roots = [...new Set(steps.flatMap((s) => [s.to.root, ...(s.from ? [s.from.root] : [])]))];

    const making = path.join(this.dir, MAKING + id);
    try {
      await fs.promises.mkdir(path.join(making, 'new'), { recursive: true, mode: 0o700 });
      const froze = await this.freeze(steps, making, ctx, outside);
      if (froze) return no(froze);
      const looked = await this.look(id, roots, steps);
      if (looked) return no(looked.text);
      if (steps.reduce((n, s) => n + (s.op === 'trash' ? s.size : 0), 0) > FOLDER_CHANGE_LIMITS.TRASH_BYTES) return no(`the files for the Trash have at most ${FOLDER_CHANGE_LIMITS.TRASH_BYTES / 1024 / 1024} MB together; propose the rest after this one is answered`);
      for (const s of steps) {
        // As the disk spells them: a short name for a closed one is closed.
        const why = this.stepRefusal(ctx.botId, s, outside);
        if (why) return no(`${relOf(s.to)}: ${why}`);
      }
      const late = refusal();
      if (late) return no(late);
      const now = this.now();
      const c: Change = {
        version: VERSION, id, botId: ctx.botId, at: now, since: now, state: 'pending', roots, steps, outside,
        ...(outside ? { why: w.may.routine ? (w.may.outside ? 'both' as const : 'routine' as const) : 'text' as const } : {}),
        ...(p.reason ? { reason: withoutHiddenText(p.reason).replace(/\s+/g, ' ').trim().slice(0, FOLDER_CHANGE_LIMITS.REASON) } : {}),
        hash: '',
      };
      c.hash = hashOf(c);
      for (const s of steps) if (s.op === 'put') s.frozen = path.join(this.dir, id, 'new', String(steps.indexOf(s)));
      await atomicWriteJSON(path.join(making, 'change.json'), c, { durable: true });
      await fs.promises.rename(making, path.join(this.dir, id));
      this.all.set(id, c);
      for (const old of this.all.values()) if (old !== c && old.botId === c.botId && old.state === 'pending' && overlap(old.roots, c.roots)) await this.end(old, 'replaced').catch(() => undefined);
      await this.trimEnded(c.botId);
      this.tell(c);
      return { ok: true, change: view(c) };
    } finally {
      await fs.promises.rm(making, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** A path the bot named, in a folder where it may propose; or why not. */
  private place(given: string, botId: string): Place | string {
    if (!path.isAbsolute(given)) return 'give the whole path';
    const names = given.split(/[\\/]+/);
    if (names.includes('..')) return 'a path with ".." is not used';
    if (process.platform === 'win32' && (namesWin32Stream(given) || given.replace(/^[A-Za-z]:/, '').split(/[\\/]+/).some((s) => s !== '' && s !== '.' && isWin32UnsafeName(s)))) return 'Windows does not take that name as it is written';
    const f = deepest(given, this.deps.connected(botId).map((c) => ({ root: c.path, access: c.access })));
    if (!f) return 'it is not in a connected folder';
    if (f.access === 'read') return 'the owner set that folder to read only';
    // By names: the folder may be spelled with other letters of the same look.
    const rel = namesOf(given).slice(namesOf(f.root).length);
    return rel.length > 0 ? { root: f.root, rel } : 'name a file in the folder';
  }

  private closedRefusal(p: Place): string | null {
    const rel = relOf(p);
    const hit = closedNameOf(rel) ?? botFolderProtectedName(rel);
    if (hit) return `it is closed (${hit})`;
    return this.deps.closed().some((c) => within(c, abs(p))) ? 'it is in the bots\' work folders' : null;
  }

  private nameRefusal(from: Place | null, to: Place, oldName: string, outside: boolean): string | null {
    for (const p of [to, ...(from ? [from] : [])]) {
      const why = this.closedRefusal(p);
      if (why) return why;
    }
    const name = to.rel[to.rel.length - 1];
    const same = name === oldName;
    if (!same && (withoutHiddenText(name) !== name || /\p{Cc}/u.test(name))) return 'a new name has no invisible characters';
    if (!outside) return null;
    // A file keeps the ending it has: sorting installers makes none.
    const ending = path.extname(name).toLowerCase() === path.extname(oldName).toLowerCase();
    if (runsOnOpen(name) && !(from && ending)) return 'it makes no file that a double click runs or opens as a page';
    const why = outsideNameRefusal([...to.rel.slice(0, -1), 'x'].join('/'), false) ?? (from && runsOnOpen(name) ? null : outsideNameRefusal(name, false));
    return why ?? (!same && name.length > 80 ? 'a new name has at most 80 characters' : null);
  }

  private rulesOf(botId: string, root: string): ConnectedFolder | undefined {
    return this.deps.connected(botId).find((c) => c.path === root);
  }

  /** A folder's own rule goes where its files go. */
  private rulesRefusal(botId: string, from: Place, to: Place): string | null {
    return this.rulesOf(botId, from.root)?.noSearch && !this.rulesOf(botId, to.root)?.noSearch ? REASONS['no-search'] : null;
  }

  /** A step that was looked at: may it be, by its names and by what the file
   *  carries? Notes that it carries outside text. */
  private stepRefusal(botId: string, s: Step, outside: boolean): string | null {
    if (this.carriesOutside(botId, s)) s.outside = true;
    // What it is called matters for a file that stays.
    if (s.op === 'trash') return this.closedRefusal(s.to);
    return this.nameRefusal(s.from ?? null, s.to, path.basename(s.source ?? relOf(s.from as Place)), outside || s.outside === true);
  }

  private carriesOutside(botId: string, s: Step): boolean {
    if (s.id.length === 64 && this.deps.records.isMarked(s.id)) return true;
    if (!s.from) return false;
    return this.rulesOf(botId, s.from.root)?.outside === true || this.deps.records.placedOutside(abs(s.from));
  }

  /** Copy the new files out of the work folder; why not, or null. */
  private async freeze(steps: Step[], making: string, ctx: BotFilesContext, outside: boolean): Promise<string | null> {
    let bytes = 0;
    for (const [i, s] of steps.entries()) {
      if (s.op !== 'put') continue;
      const given = s.source as string;
      const at = checkBotFolderPath(workPath(given, ctx), ctx.folder, ctx.fs);
      if (!at.ok) return `${given}: ${at.reason}`;
      const st = await fs.promises.lstat(at.real).catch(() => null);
      if (!st?.isFile()) return `${given}: there is no such file in your work folder`;
      bytes += st.size;
      if (st.size > FOLDER_CHANGE_LIMITS.FILE_BYTES || bytes > FOLDER_CHANGE_LIMITS.BYTES) return `${given}: a new file has at most ${FOLDER_CHANGE_LIMITS.FILE_BYTES / 1024 / 1024} MB, and all of them ${FOLDER_CHANGE_LIMITS.BYTES / 1024 / 1024} MB`;
      const rel = path.relative(ctx.folder, at.real);
      // Read before and after the copy: a mark by path alone goes with it.
      const marked = (): boolean => outside || this.deps.records.fileMarks(ctx.botId, ctx.folder, rel, at.real);
      const before = marked();
      const to = path.join(making, 'new', String(i));
      await fs.promises.copyFile(at.real, to, fs.constants.COPYFILE_EXCL);
      const holds = await readContentAsync(to);
      if (!holds || holds.size > FOLDER_CHANGE_LIMITS.FILE_BYTES) return `${given}: it could not be copied`;
      s.source = rel.split(path.sep).join('/');
      s.frozen = to;
      s.id = holds.hash;
      s.size = holds.size;
      if (before || marked()) s.outside = true;
    }
    return null;
  }

  /** Look at every step in the folders, changing nothing; why one cannot be
   *  done, or null. A step that has no `id` yet takes what is there. */
  private async look(id: string, roots: readonly string[], steps: readonly Step[]): Promise<Reason | null> {
    const applier = (this.deps.open ?? openApplier)(id);
    try {
      return await this.lookWith(applier, roots, steps);
    } finally {
      applier.close();
    }
  }

  private async lookWith(applier: Applier, roots: readonly string[], steps: readonly Step[]): Promise<Reason | null> {
    const open = await applier.ask({ cmd: 'open', roots: [...roots] });
    if (!open.ok) return why(open);
    for (const s of steps) {
      const r = await applier.ask({ cmd: 'check', step: wire(s) }, APPLIER_LIMITS.STEP_MS);
      if (!r.ok) return of(relOf(s.from ?? s.to), why(r));
      if (s.op !== 'put') {
        if (r.ino) s.ino = r.ino;
        if (s.id !== '' && s.id !== r.id) return of(relOf(s.from as Place), because('changed'));
        s.id = r.id as string;
        s.size = r.size as number;
        (s.from as Place).rel = r.from as string[];
      }
      s.to.rel = r.to as string[];
      s.dirs = r.dirs as number;
      if (r.alike) s.alike = r.alike;
      else delete s.alike;
      if (r.more) s.moreNames = true;
      else delete s.moreNames;
    }
    return null;
  }

  // ── The owner ─────────────────────────────────────────────────────────────

  async deny(id: string): Promise<FolderChangeResult> {
    const c = this.all.get(id);
    if (c?.state !== 'pending') return not('not-waiting');
    return this.settle(() => this.end(c, 'denied'), c);
  }

  /** The owner never saw it: it ends, and says why. */
  async withdraw(id: string, code: string): Promise<void> {
    const c = this.all.get(id);
    if (c?.state === 'pending') await this.end(c, 'expired', because(code));
  }

  /** What was decided since the bot was last told, for the prompt of `wakeId`
   *  (asked again for the same wake, the same). */
  outcomes(botId: string, wakeId: string): FolderChangeView[] {
    const told = [...this.all.values()].filter((c) => c.botId === botId && (c.state === 'applied' || FINAL.has(c.state)) && (c.toldIn === undefined || c.toldIn === wakeId));
    for (const c of told) {
      if (c.toldIn === wakeId) continue;
      c.toldIn = wakeId;
      void this.save(c).catch(() => undefined);
    }
    return told.sort((a, b) => a.since - b.since).map(view);
  }

  /** `hash`: what the owner saw. */
  async approve(id: string, hash: string): Promise<FolderChangeResult> {
    const c = this.all.get(id);
    if (c?.state !== 'pending') return not('not-waiting');
    if (hash !== c.hash || hashOf(c) !== c.hash) return not('look-again');
    if (this.now() - c.at >= FOLDER_CHANGE_LIMITS.PENDING_MS) return this.settle(() => this.end(c, 'expired'), c);
    const unfinished = [...this.all.values()].find((o) => o.state === 'stopped' && overlap(o.roots, c.roots));
    if (unfinished) return not('unfinished');
    if (this.unreadable.size > 0) return no(`the record of an earlier change cannot be read, and it may have stopped half way; see Settings, Bots: ${this.unreadablePaths().join(', ')}`);
    return this.work(c, async (applier) => {
      let reason = this.stillMay(c) ?? await this.lookWith(applier, c.roots, c.steps);
      // It was denied, replaced or let go of meanwhile. From here to 'applying'
      // nothing waits.
      if (c.state !== 'pending') return;
      reason ??= this.stillMay(c);
      for (const s of c.steps) {
        const rule = this.stepRefusal(c.botId, s, c.outside);
        // The rules of names have no code of their own: said in English.
        if (rule) reason ??= { code: 'rule', text: rule };
      }
      if (!reason && hashOf(c) !== c.hash) reason = because('not-shown');
      if (reason) {
        await this.end(c, 'refused', reason);
        return;
      }
      await this.apply(c, applier);
    });
  }

  /** Go on with one that stopped. */
  async finish(id: string): Promise<FolderChangeResult> {
    const c = this.all.get(id);
    if (c?.state !== 'stopped') return not('nothing-to-finish');
    if (c.steps.some(takenBack)) return not('being-put-back');
    const reason = this.stillMay(c);
    return reason ? not(reason.code) : this.work(c, (applier) => this.apply(c, applier));
  }

  /** Take back one that stopped, or that was applied (Undo). What was changed
   *  since is left, and named. Also after the folder was disconnected. */
  async putBack(id: string): Promise<FolderChangeResult> {
    const c = this.all.get(id);
    if (c?.state !== 'stopped' && c?.state !== 'applied') return not('nothing-to-put-back');
    return this.work(c, (applier) => this.takeBack(c, applier));
  }

  /** The owner needs the room of the copies kept for Undo. What is in the Trash
   *  stays there. */
  async release(id: string): Promise<FolderChangeResult> {
    const c = this.all.get(id);
    if (c?.state !== 'applied' || this.busy.has(id)) return not('nothing-to-delete');
    let stays = false;
    const r = await this.settle(async () => {
      for (const s of c.steps) if (s.op === 'trash' && (s.status === 'done' || s.status === 'left') && !await this.dropCopy(c, s)) stays = true;
      this.tell(c);
    }, c);
    return r.ok && stays ? not('copy-stays') : r;
  }

  /** The bot is gone: nothing of it waits any more. What was done stays
   *  recorded, for Undo. */
  async forget(botId: string): Promise<void> {
    for (const c of [...this.all.values()]) if (c.botId === botId && c.state === 'pending') await this.end(c, 'expired').catch(() => undefined);
  }

  /** The owner disconnected a folder, or set it to read only. */
  async folderClosed(botId: string): Promise<void> {
    for (const c of [...this.all.values()]) if (c.botId === botId && c.state === 'pending' && this.stillMay(c, true)) await this.end(c, 'expired', because('disconnected')).catch(() => undefined);
  }

  /** Let go of what is old: proposals nobody decided on, then records past
   *  their time. */
  async prune(): Promise<void> {
    const now = this.now();
    for (const c of [...this.all.values()]) {
      if (c.state === 'pending' && now - c.at >= FOLDER_CHANGE_LIMITS.PENDING_MS) await this.end(c, 'expired').catch(() => undefined);
      if ((c.state === 'applied' || FINAL.has(c.state)) && now - c.since >= FOLDER_CHANGE_LIMITS.KEEP_MS && !this.busy.has(c.id)) {
        await this.drop(c);
      }
    }
    for (const botId of new Set([...this.all.values()].map((c) => c.botId))) await this.trimEnded(botId);
  }

  private async trimEnded(botId: string): Promise<void> {
    const ended = [...this.all.values()].filter((c) => c.botId === botId && FINAL.has(c.state) && !this.busy.has(c.id)).sort((a, b) => b.since - a.since);
    for (const c of ended.slice(ENDED_MAX)) await this.drop(c);
  }

  private async drop(c: Change): Promise<void> {
    await this.saving.get(c.id);
    await fs.promises.rm(path.join(this.dir, c.id), { recursive: true, force: true }).then(() => { this.all.delete(c.id); }, () => undefined);
  }

  // ── At work ───────────────────────────────────────────────────────────────

  private stillMay(c: Change, foldersOnly = false): Reason | null {
    if (!foldersOnly && !this.deps.enabled(c.botId)) return because('off');
    const now = this.deps.connected(c.botId);
    if (!c.roots.every((r) => now.some((f) => f.path === r && f.access !== 'read'))) return because('disconnected');
    for (const s of c.steps) {
      // A folder inside it, connected since, has rules of its own.
      if ([s.to, ...(s.from ? [s.from] : [])].some((p) => deepest(abs(p), now.map((f) => ({ root: f.path })))?.root !== p.root)) return because('folders-changed');
      if (s.from && this.rulesRefusal(c.botId, s.from, s.to)) return because('no-search');
    }
    return null;
  }

  /** Run `job` with a process of its own, when no other one is at work in
   *  these folders. */
  private async work(c: Change, job: (applier: Applier) => Promise<void>): Promise<FolderChangeResult> {
    if ([...this.busy.values()].some((roots) => overlap(roots, c.roots))) return not('busy');
    this.busy.set(c.id, c.roots);
    let applier: Applier | null = null;
    try {
      // One of an earlier run of wmux, stuck in the disk, may still wake up.
      for (const o of this.all.values()) {
        if (o.pid === undefined || !overlap(o.roots, c.roots)) continue;
        if (await (this.deps.stillRuns ?? applierStillRuns)(o.pid, o.id)) return not('drive-waits');
        delete o.pid;
      }
      applier = (this.deps.open ?? openApplier)(c.id);
      c.pid = applier.pid;
      await this.save(c);
      await job(applier);
      return { ok: true, change: view(c) };
    } catch (err) {
      console.warn(`[factory] folder change ${c.id}: ${String(err)}`);
      if (c.state === 'applying' || c.state === 'undoing') await this.to(c, 'stopped', because('journal')).catch(() => { c.state = 'stopped'; });
      return not('journal');
    } finally {
      const over = (): void => { this.busy.delete(c.id); };
      if (applier) {
        applier.close();
        // Also not before the Trash answered: it may still take the file.
        void Promise.all([applier.gone, this.trashing.get(c.id)]).then(over);
      } else over();
    }
  }

  private async apply(c: Change, applier: Applier): Promise<void> {
    await this.to(c, 'applying');
    const open = await applier.ask({ cmd: 'open', roots: [...c.roots] });
    if (!open.ok) return this.to(c, 'stopped', why(open));
    for (const s of c.steps) {
      if (s.status === 'done') continue;
      const reason = this.stillMay(c);
      if (reason) return this.to(c, 'stopped', reason);
      if (this.carriesOutside(c.botId, s)) s.outside = true;
      if (s.outside && s.op !== 'trash' && !this.deps.records.placeOutside(abs(s.to), s.id.length === 64 ? { hash: s.id, size: s.size } : null)) return this.to(c, 'stopped', because('records'));
      const begun = s.status === 'doing';
      s.status = 'doing';
      say(s, null);
      await this.save(c);
      const r = s.op === 'trash' ? await this.discard(c, s, applier, begun) : await applier.ask({ cmd: 'do', step: wire(s) });
      if (!r.ok) {
        say(s, why(r));
        return this.to(c, 'stopped', of(relOf(s.to), why(r)));
      }
      s.status = 'done';
      await this.save(c);
    }
    await this.to(c, 'applied');
    // Undo takes a new file from its place; the copy is not needed any more.
    await fs.promises.rm(path.join(this.dir, c.id, 'new'), { recursive: true, force: true }).catch(() => undefined);
  }

  /** One file of the owner's into the Trash. `begun`: a run before this one may
   *  have asked for it already. */
  private async discard(c: Change, s: Step, applier: Applier, begun: boolean): Promise<ApplierAnswer> {
    if (begun) {
      const at = await applier.ask({ cmd: 'gone', step: wire(s), ino: s.ino ?? '', ...(s.names ? { names: s.names } : {}) });
      if (!at.ok) return at;
      if (at.state === 'after' && !at.unseen) return this.isGone(c, s, at);
      // Nobody can say who took it away: Put back has the copy.
      if (at.state !== 'before') return { ok: false, code: 'missing' };
    }
    const at = await applier.ask({ cmd: 'check', step: wire(s) });
    // From here on it is known to be in its place: not begun, whatever the
    // owner does with it before a Put back.
    if (at.ok || at.code !== 'timeout') s.status = 'todo';
    if (!at.ok) return at;
    if (at.id !== s.id) return { ok: false, code: 'changed' };
    s.ino = at.ino;
    const r = await this.intoTrash(c, s, applier);
    if (!r.ok) return r;
    if (r.state === 'after') return this.isGone(c, s, r);
    s.status = 'todo';
    await this.dropCopy(c, s);
    return { ok: false, code: 'no-trash' };
  }

  private async isGone(c: Change, s: Step, r: Extract<ApplierAnswer, { ok: true }>): Promise<ApplierAnswer> {
    if (r.bin) s.bin = r.bin;
    delete s.names;
    if (r.unseen) s.unseen = true;
    else await this.dropCopy(c, s);
    if (r.changed) say(s, because('trash-newer'));
    return r;
  }

  /** Ask the system for its Trash, with a copy of the file kept: a system may
   *  delete it and say that all went well. Then it is put back ('before'). Main
   *  asks, so only right after the folder answered. */
  private async intoTrash(c: Change, s: Step, applier: Applier): Promise<ApplierAnswer> {
    const dir = path.join(this.dir, c.id, 'old');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    s.frozen = path.join(dir, String(c.steps.indexOf(s)));
    const back = s.op === 'trash' ? 'doing' as const : s.status;
    await this.save(c);
    const saved = await applier.ask({ cmd: 'save', step: wire(s) });
    if (!saved.ok) {
      await this.dropCopy(c, s);
      return saved;
    }
    s.status = back;
    // On disk before it is asked for: what is there by then is not this file.
    if (saved.names) s.names = saved.names;
    else delete s.names;
    delete s.bin;
    await this.save(c);
    let over = false;
    let moved: ApplierAnswer | null = null;
    // The last look, after everything that takes a while.
    const asked = await this.toTrash(c.id, abs(s.to), async () => {
      const at = over ? null : await applier.ask({ cmd: 'check', step: { ...wire(s), op: 'trash', from: s.to, own: true } });
      if (at?.ok && at.id === s.id && at.ino === s.ino) return;
      moved = at && !at.ok ? at : { ok: false, code: 'changed' };
      throw new Error('not the file that was shown');
    });
    over = true;
    if (asked === 'late') return { ok: false, code: 'timeout' };
    if (moved) {
      if (s.op === 'trash') s.status = 'todo';
      await this.dropCopy(c, s);
      return moved;
    }
    const r = await applier.ask({ cmd: 'gone', step: wire(s), ino: s.ino ?? '', ...(saved.names ? { names: saved.names } : {}) });
    if (!r.ok || r.state !== 'other') return r;
    const again = await applier.ask({ cmd: 'do', step: { ...wire(s), op: 'put', keep: true } });
    if (again.ok) return { ok: true, state: 'before' };
    if (again.code !== 'taken') return again;
    const kept = await this.copyBeside(c, s, applier);
    if (!kept.ok) return kept;
    if (s.op === 'trash') s.status = 'todo';
    return { ok: false, code: 'beside', what: kept.name };
  }

  /** The owner has a new file by its name: the one from before, of which this
   *  copy may be the only one left, goes beside it under a free name. */
  private async copyBeside(c: Change, s: Step, applier: Applier): Promise<{ ok: true; name: string } | Extract<ApplierAnswer, { ok: false }>> {
    const { name, ext } = path.parse(abs(s.to));
    let r: ApplierAnswer = { ok: false, code: 'taken' };
    for (let k = 1; k <= 20 && !r.ok && r.code === 'taken'; k++) {
      const to: Place = { root: s.to.root, rel: [...s.to.rel.slice(0, -1), `${name} (before${k > 1 ? ` ${k}` : ''})${ext}`] };
      if (s.outside && !this.deps.records.placeOutside(abs(to), s.id.length === 64 ? { hash: s.id, size: s.size } : null)) return { ok: false, code: 'records' };
      r = await applier.ask({ cmd: 'do', step: { ...wire(s), op: 'put', keep: true, to } });
      if (r.ok) {
        await this.dropCopy(c, s);
        return { ok: true, name: to.rel[to.rel.length - 1] };
      }
    }
    return r.ok ? { ok: false, code: 'taken' } : r;
  }

  /** Its path is forgotten only once the copy is gone. */
  private async dropCopy(c: Change, s: Step): Promise<boolean> {
    if (!s.frozen) return true;
    try {
      await fs.promises.rm(s.frozen, { force: true });
    } catch (err) {
      console.warn(`[factory] folder change ${c.id}: a copy stays: ${String(err)}`);
      return false;
    }
    delete s.frozen;
    await this.save(c);
    return true;
  }

  private async takeBack(c: Change, applier: Applier): Promise<void> {
    await this.to(c, 'undoing');
    const open = await applier.ask({ cmd: 'open', roots: [...c.roots] });
    if (!open.ok) return this.to(c, 'stopped', why(open));
    for (const s of [...c.steps].reverse()) {
      if (s.status === 'todo' || s.status === 'undone') continue;
      const forward = s.status === 'doing' || s.half === true;
      if (!forward) s.status = 'undoing';
      say(s, null);
      await this.save(c);
      const r = await this.back(c, s, applier, forward);
      if (!r.ok) {
        say(s, why(r));
        // The drive, not the file: the rest would say the same.
        if (['timeout', 'gone', 'ended', 'spawn', 'error', 'EIO', 'ENXIO'].includes(r.code)) return this.to(c, 'stopped', why(r));
        if (forward && (s.status as Step['status']) !== 'undoing') s.half = true;
        s.status = 'left';
      } else {
        delete s.half;
        s.status = 'undone';
        if (s.dirs > 0) await applier.ask({ cmd: 'tidy', step: wire(s), dirs: s.dirs });
      }
      await this.save(c);
    }
    const left = c.steps.filter((s) => s.status === 'left').length;
    // What is left can be tried again: its file may only be open now.
    if (left > 0) return this.to(c, 'applied', { code: 'part', text: `${left} of ${c.steps.length} could not be put back` });
    await this.to(c, 'undone');
    for (const kept of ['new', 'old']) await fs.promises.rm(path.join(this.dir, c.id, kept), { recursive: true, force: true }).catch(() => undefined);
  }

  /** `half`: the step may not have come to its end. */
  private async back(c: Change, s: Step, applier: Applier, half: boolean): Promise<ApplierAnswer> {
    const step = wire(s);
    if (s.op === 'trash') {
      const at = await applier.ask({ cmd: 'back', step });
      if (!at.ok) return at;
      if (at.state === 'other') {
        if (!s.frozen) return { ok: false, code: 'taken' };
        const kept = await this.copyBeside(c, s, applier);
        if (!kept.ok) return kept;
        say(s, because('beside', kept.name));
        return at;
      }
      if (at.state === 'after') {
        s.status = 'undoing';
        delete s.half;
        await this.save(c);
      }
      // Also when it has its place again: an Undo that was cut short may have
      // left it a second name.
      let r = await applier.ask({ cmd: 'untrash', step, ino: s.ino ?? '', ...(s.names ? { names: s.names } : {}), ...(s.bin ? { bin: s.bin } : {}) });
      if (at.state === 'before') r = at;
      else if (!r.ok && s.frozen && ['trash-closed', 'not-in-trash', 'EPERM', 'EACCES'].includes(r.code)) r = await applier.ask({ cmd: 'do', step: { ...step, op: 'put', keep: true } });
      if (r.ok) {
        delete s.unseen;
        await this.dropCopy(c, s);
      }
      return r;
    }
    if (half) {
      const r = await applier.ask({ cmd: 'back', step });
      if (!r.ok || r.state === 'before') return r;
      if (r.state === 'other') return { ok: false, code: 'changed', what: path.basename(abs(s.to)) };
      s.status = 'undoing';
      delete s.half;
      await this.save(c);
    }
    if (s.op === 'move') {
      // Known at its old place before it is there again.
      if (s.outside && !this.deps.records.placeOutside(abs(s.from as Place), null)) return { ok: false, code: 'records' };
      return applier.ask({ cmd: 'do', step: { ...step, from: step.to, to: step.from as Place } });
    }
    // A new file: unchanged, it goes to the Trash. Main asks for that, so only
    // right after the folder answered.
    const at = await applier.ask({ cmd: 'back', step });
    if (!at.ok || at.state === 'before') return at;
    if (at.state === 'other') return { ok: false, code: 'changed', what: path.basename(abs(s.to)) };
    const seen = await applier.ask({ cmd: 'check', step: { ...step, op: 'trash', from: step.to, own: true } });
    if (!seen.ok) return seen;
    s.ino = seen.ino;
    const trashed = await this.intoTrash(c, s, applier);
    if (!trashed.ok) return trashed;
    await this.dropCopy(c, s);
    if (trashed.state === 'after') return trashed;
    // No Trash there: back into the bot's folder.
    const folder = this.deps.workFolder(c.botId);
    if (!folder) return { ok: false, code: 'EACCES' };
    const into = path.join(folder, `${s.tmp.slice(1, -4)}${path.extname(abs(s.to))}`);
    return applier.ask({ cmd: 'take', step, into });
  }

  private async toTrash(id: string, p: string, before: () => Promise<void>): Promise<'asked' | 'late'> {
    let timer: NodeJS.Timeout | undefined;
    const asked = this.deps.trash(p, before).catch(() => undefined);
    this.trashing.set(id, asked);
    void asked.then(() => { if (this.trashing.get(id) === asked) this.trashing.delete(id); });
    try {
      return await Promise.race([
        asked.then(() => 'asked' as const),
        new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), this.deps.trashMs ?? TRASH_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ── The journal ───────────────────────────────────────────────────────────

  private file(id: string): string {
    return path.join(this.dir, id, 'change.json');
  }

  private async save(c: Change): Promise<void> {
    const mine = (this.saving.get(c.id) ?? Promise.resolve()).then(() => atomicWriteJSON(this.file(c.id), c, { durable: true }));
    const settled = mine.catch(() => undefined).then(() => { if (this.saving.get(c.id) === settled) this.saving.delete(c.id); });
    this.saving.set(c.id, settled);
    await mine;
  }

  private async to(c: Change, state: FolderChangeState, reason?: Reason): Promise<void> {
    c.state = state;
    c.since = this.now();
    delete c.toldIn;
    delete c.message;
    delete c.messageCode;
    if (reason) {
      c.message = reason.text;
      c.messageCode = codeOf(reason);
    }
    await this.save(c);
    this.tell(c);
  }

  /** It ends without anything done: its new files go. */
  private async end(c: Change, state: FolderChangeState, reason?: Reason): Promise<void> {
    await this.to(c, state, reason);
    await fs.promises.rm(path.join(this.dir, c.id, 'new'), { recursive: true, force: true }).catch(() => undefined);
  }

  private async settle(run: () => Promise<void>, c: Change): Promise<FolderChangeResult> {
    try {
      await run();
      return { ok: true, change: view(c) };
    } catch {
      return not('not-saved');
    }
  }

  private tell(c: Change): void {
    try {
      this.deps.changed?.(view(c));
    } catch (err) {
      console.warn(`[factory] folder change ${c.id}: its card was not updated: ${String(err)}`);
    }
  }
}

/** The places a step is about. */
const ends = (s: Step): Place[] => (s.op === 'trash' || !s.from ? [s.to] : [s.to, s.from]);
const takenBack = (s: Step): boolean => s.status === 'undoing' || s.status === 'undone' || s.status === 'left';
const no = (error: string): FolderChangeResult => ({ ok: false, error });
/** To the owner, by a code of REASONS. */
const not = (code: string): FolderChangeResult => ({ ok: false, error: REASONS[code], code });
const say = (s: Step, r: Reason | null): void => {
  delete s.why;
  delete s.whyCode;
  if (r) Object.assign(s, { why: r.text, whyCode: codeOf(r) });
};
const overlap = (a: readonly string[], b: readonly string[]): boolean => a.some((x) => b.some((y) => within(x, y) || within(y, x)));
const wire = (s: Step): ApplierStep => ({ op: s.op, ...(s.frozen ? { frozen: s.frozen } : {}), ...(s.from ? { from: s.from } : {}), to: s.to, id: s.id, tmp: s.tmp });

function hashOf(c: Change): string {
  return createHash('sha256').update(JSON.stringify([c.id, c.botId, c.outside, c.why ?? null, c.roots, c.steps.map((s) => [s.op, s.source ?? null, s.from ? [s.from.root, s.from.rel] : null, [s.to.root, s.to.rel], s.id, s.size])])).digest('hex');
}

function view(c: Change): FolderChangeView {
  const folder = (p: string): string => homeShortPath(path.dirname(p), os.homedir());
  return {
    id: c.id, botId: c.botId, at: c.at, state: c.state, outside: c.outside, hash: c.hash,
    steps: c.steps.map((s) => ({ op: s.op, from: s.from ? abs(s.from) : s.source ?? '', to: abs(s.to), fromFolder: s.from ? folder(abs(s.from)) : '', toFolder: folder(abs(s.to)), size: s.size, newFolder: s.dirs > 0, outside: s.outside === true, runs: s.op !== 'trash' && runsOnOpen(relOf(s.to)), ...(s.unseen ? { unseen: s.frozen ? 'copy' as const : 'gone' as const } : {}), ...(s.alike ? { alike: s.alike } : {}), ...(s.moreNames ? { moreNames: true as const } : {}), done: s.status === 'done' || s.status === 'left', ...(s.why ? { why: s.why } : {}), ...(s.whyCode ? { whyCode: s.whyCode } : {}) })),
    ...(c.steps.some((s) => s.op === 'trash' && looksSynced(abs(s.to))) ? { synced: true as const } : {}),
    ...(c.why ? { why: c.why } : {}),
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.message ? { message: c.message } : {}),
    ...(c.messageCode ? { messageCode: c.messageCode } : {}),
    canFinish: c.state === 'stopped' && !c.steps.some(takenBack),
    ...(c.state === 'applied' ? { undoUntil: c.since + FOLDER_CHANGE_LIMITS.KEEP_MS } : {}),
  };
}

let current: FolderChanges | null = null;
/** Set once the store is read (null when it is let go). */
export function setFolderChanges(all: FolderChanges | null): void {
  current = all;
}
export function getFolderChanges(): FolderChanges | null {
  return current;
}

/** Told when the owner disconnects a folder or sets it to read only. */
const closedListeners = new Set<(botId: string) => void>();
export function onFolderClosed(listener: (botId: string) => void): () => void {
  closedListeners.add(listener);
  return () => { closedListeners.delete(listener); };
}
export function folderClosed(botId: string): void {
  for (const l of [...closedListeners]) l(botId);
}
