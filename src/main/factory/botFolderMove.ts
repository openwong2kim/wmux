// ─── folder_move: main moves files in a bot's work folder ──────────────────
//
// shared/botWorkFolder.ts. Main does it itself, so it works on every system, and
// so the records of what bots wrote (botFileRecords.ts) go along. Rules:
//   - who: as for Write (botFiles.ts wakeWrites). In a conversation that took
//     in outside text, and in a routine, only files the bot made and nobody
//     changed since, and under the names it may give a new file;
//   - every path is checked as Write's is (botFolderPath.ts); the folder
//     itself is not moved;
//   - nothing is overwritten: a name that is taken stops the call;
//   - what goes, goes to the computer's Trash; nothing is deleted.
// Items are done in order; the first one that cannot be done ends it.

import fs from 'node:fs';
import path from 'node:path';
import { sameFileId } from '../../shared/sameFileId';
import { FOLDER_MOVE_LIMITS, type FolderMoveResult } from '../../shared/botWorkFolder';
import { FOLDER_MOVED, folderInPlace, noteOutside, outsideNameRefusal, overWakeLimit, sayRoutineRefusal, strict, wakeWrites, workPath, type BotFilesContext } from './botFiles';
import { TrashRefused } from '../systemTrash';
import { checkBotFolderPath } from './botFolderPath';

type Refusal = Extract<FolderMoveResult, { ok: false }>;

export interface FolderMoveContext extends BotFilesContext {
  /** systemTrash.ts trashItem. */
  trash: (abs: string, before: () => void) => Promise<void>;
  /** The wake that asked: a call that waited behind another never runs with
   *  a later wake's rights. */
  wake?: string;
  /** Why the owner's switch holds it back now, or null. */
  switchedOff?: () => string | null;
}

const TURN_OVER = 'this turn is over';
const UNRECORDED = 'wmux could not save its record of what was moved; it tries again before your next turn';

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= FOLDER_MOVE_LIMITS.PATH;

function parse(raw: unknown): { moves: Array<{ from: string; to: string }>; trash: string[] } | null {
  const p = raw && typeof raw === 'object' ? (raw as { moves?: unknown; trash?: unknown }) : {};
  const moves = p.moves ?? [];
  const trash = p.trash ?? [];
  if (!Array.isArray(moves) || !Array.isArray(trash) || moves.length + trash.length === 0 || moves.length + trash.length > FOLDER_MOVE_LIMITS.ITEMS) return null;
  if (!moves.every((m) => m && typeof m === 'object' && isText((m as { from?: unknown }).from) && isText((m as { to?: unknown }).to)) || !trash.every(isText)) return null;
  return { moves: moves.map((m: { from: string; to: string }) => ({ from: m.from, to: m.to })), trash: trash as string[] };
}

const lstat = (p: string): fs.Stats | null => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;
const identity = (p: string): fs.BigIntStats => fs.lstatSync(p, { bigint: true });
/** The name as the disk has it. */
const onDisk = (p: string): string => fs.realpathSync.native(p);

/** Rename without ever replacing: a file is linked to its new name first,
 *  which fails when the name is taken. */
function renameNew(from: string, to: string, isFile: boolean): void {
  if (isFile) {
    let linked = false;
    try {
      fs.linkSync(from, to);
      linked = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
      // No hard links on this file system.
    }
    if (linked) {
      try {
        fs.unlinkSync(from);
      } catch (err) {
        // Open in a program, on Windows: it stays under its old name alone.
        fs.unlinkSync(to);
        throw err;
      }
      return;
    }
  }
  if (lstat(to)) throw Object.assign(new Error('taken'), { code: 'EEXIST' });
  fs.renameSync(from, to);
}

export async function moveInFolder(raw: unknown, ctx: FolderMoveContext): Promise<FolderMoveResult> {
  const req = parse(raw);
  if (!req) return { ok: false, code: 'invalid_argument', message: `give moves ({ from, to }) or trash (paths), at most ${FOLDER_MOVE_LIMITS.ITEMS} together` };
  // A path refused anywhere is no reason for a new conversation; nor is a
  // call that waited (ctx.wake), whose refusal is not the running turn's.
  const inFolder = (p: string): boolean => checkBotFolderPath(workPath(p, ctx), ctx.folder, ctx.fs, { directory: true, linked: true }).ok;
  const w = wakeWrites(ctx, !ctx.wake && [...req.moves.flatMap((m) => [m.from, m.to]), ...req.trash].every(inFolder));
  if (!w.ok) {
    sayRoutineRefusal(ctx.botId, w.reason);
    return { ok: false, code: 'not_authorized', message: w.reason };
  }
  if (ctx.wake !== undefined && w.may.wake !== ctx.wake) return { ok: false, code: 'not_authorized', message: TURN_OVER };
  let { may } = w;
  const moved: Array<{ from: string; to: string }> = [];
  const trashed: string[] = [];
  const done = () => ({ ...(moved.length ? { moved } : {}), ...(trashed.length ? { trashed } : {}) });
  const stop = (reason: string): Refusal => {
    const why = ctx.records.saveMoved() ? reason : `${reason}; and ${UNRECORDED}`;
    sayRoutineRefusal(ctx.botId, why);
    return { ok: false, code: 'stopped', message: why, ...done() };
  };
  /** Asked again before every item: the owner may have stopped the turn or
   *  switched the bot's files off, or the conversation taken in something,
   *  since the last one. */
  const stillMay = (): string | null => {
    const off = ctx.switchedOff?.() ?? null;
    if (off) return off;
    const again = wakeWrites(ctx);
    if (!again.ok) return again.reason;
    if (again.may.wake !== may.wake) return TURN_OVER;
    may = again.may;
    return null;
  };
  const relOf = (p: string): string => path.relative(ctx.folder, p).split(path.sep).join('/');

  /** The file or folder to move, or why it is not. */
  const source = (given: string): { ok: true; real: string; rel: string; st: fs.Stats } | { ok: false; reason: string } => {
    const over = stillMay();
    if (over) return { ok: false, reason: over };
    if (!folderInPlace(ctx)) return { ok: false, reason: FOLDER_MOVED };
    const at = checkBotFolderPath(workPath(given, ctx), ctx.folder, ctx.fs, { directory: true, linked: true });
    if (!at.ok) return { ok: false, reason: `${given}: ${at.reason}` };
    const st = lstat(at.real);
    if (!st) return { ok: false, reason: `${given}: there is nothing by that name` };
    const rel = relOf(at.real);
    if (!rel) return { ok: false, reason: 'the work folder itself stays where it is' };
    if (strict(may) && !(st.isFile() && ctx.records.ownUnchanged(ctx.botId, rel, at.real))) {
      noteOutside(ctx.botId, may);
      return { ok: false, reason: `${rel}: ${may.outside ? 'this conversation has taken in outside text' : 'this is a routine'}, so only files you made that nobody changed since are moved` };
    }
    // A file known by its path alone is known by its content from here on.
    if (!ctx.records.remember(ctx.botId, ctx.folder, at.real)) return { ok: false, reason: `${rel}: wmux could not look at it` };
    return { ok: true, real: at.real, rel, st };
  };

  // Whatever the disk answers to a look at an item ends the call the same way:
  // what was done is recorded and told.
  let item = '';
  try {
    for (const m of req.moves) {
      item = m.from;
      const from = source(m.from);
      if (!from.ok) return stop(from.reason);
      const mapped = String(workPath(m.to, ctx));
      let to = checkBotFolderPath(mapped, ctx.folder, ctx.fs, { directory: true, linked: true });
      if (to.ok && (/[\\/]$/.test(m.to) || lstat(to.real)?.isDirectory()) && to.real !== from.real) to = checkBotFolderPath(path.join(to.real, path.basename(from.real)), ctx.folder, ctx.fs, { directory: true, linked: true });
      if (!to.ok) return stop(`${m.to}: ${to.reason}`);
      // The same file in another spelling (`a.md` to `A.md`): the path check
      // answers with the name on the disk.
      const spelled = path.join(path.dirname(to.real), path.basename(mapped));
      if (to.real === from.real && spelled.toLowerCase() === to.real.toLowerCase()) to = { ok: true, real: spelled };
      const rel = relOf(to.real);
      if (!rel) return stop(`${m.to}: give the new name`);
      if (strict(may)) {
        const why = outsideNameRefusal(rel, true);
        if (why) {
          noteOutside(ctx.botId, may);
          return stop(`${rel}: ${why}`);
        }
      }
      if (to.real.startsWith(from.real + path.sep)) return stop(`${from.rel}: a folder is not moved into itself`);
      const there = lstat(to.real);
      const sameFile = there !== null && sameFileId(identity(to.real), identity(from.real));
      // One entry of the folder under two spellings (`a.md` and `A.md`, or
      // letters composed another way) is one name, however many links it has
      // elsewhere: taking the "old" one away would take the only one.
      const same = sameFile && (from.rel.toLowerCase() === rel.toLowerCase() || onDisk(to.real) === onDisk(from.real));
      // Both names, one file: wmux ended between the two halves of this move.
      const half = sameFile && !same && from.st.isFile() && Number(from.st.nlink) === 2;
      if (!half && from.st.isFile() && Number(from.st.nlink) > 1) return stop(`${from.rel}: it is a hard link`);
      if (there && !same && !half) return stop(`${rel} is taken; nothing is overwritten`);
      if (from.rel === rel) continue;
      const over = overWakeLimit(ctx, may, 0);
      if (over) return stop(over);
      try {
        fs.mkdirSync(path.dirname(to.real), { recursive: true });
        if (half) fs.unlinkSync(from.real);
        else if (same) fs.renameSync(from.real, to.real);
        else renameNew(from.real, to.real, from.st.isFile());
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return stop(code === 'EEXIST' ? `${rel} is taken; nothing is overwritten` : code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' ? `${from.rel} could not be moved: a program has it open, or it is protected` : `${from.rel} could not be moved (${code ?? 'error'})`);
      }
      ctx.records.moved(ctx.botId, from.rel, rel);
      moved.push({ from: from.rel, to: rel });
    }
    for (const given of req.trash) {
      item = given;
      const it = source(given);
      if (!it.ok) return stop(it.reason);
      if (it.st.isFile() && Number(it.st.nlink) > 1) return stop(`${it.rel}: it is a hard link`);
      const id = identity(it.real);
      const over = overWakeLimit(ctx, may, 0);
      if (over) return stop(over);
      let late: string | null = null;
      try {
        // Again right before: finding out whether the Trash takes it may take a while.
        await ctx.trash(it.real, () => {
          const again = source(given);
          late = !again.ok ? again.reason : again.real === it.real && sameFileId(identity(it.real), id) ? null : `${it.rel}: it was changed meanwhile`;
          if (late !== null) throw new Error(late);
        });
      } catch (err) {
        if (late !== null) return stop(late);
        return stop(`${it.rel} could not be put into the Trash, so it stays${err instanceof TrashRefused ? `: ${err.message}` : ''}`);
      }
      trashed.push(it.rel);
    }
  } catch (err) {
    return stop(`${item}: wmux could not look at it (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  return ctx.records.saveMoved() ? { ok: true, ...done() } : { ok: false, code: 'stopped', message: `everything was done, but ${UNRECORDED}`, ...done() };
}
