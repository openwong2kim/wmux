// ─── A bot's work folder ───────────────────────────────────────────────────
//
// The folder a bot keeps the owner's files in: `~/wmux/bots/<name>` (or where
// the owner picked, botRootChoice.ts), one per bot, made when it is first needed. The profile keeps its path (`folder`),
// so a renamed bot keeps its folder. wmux's own records of the bot (skills,
// session) stay in its hidden folder (BotRuntime.botCwd), which is still the
// session's cwd: claude finds a conversation by it.
//
// A folder that was there before is never taken: the next free name is. One
// the owner deleted is made again, empty. One that is a link now, or that
// left the root, is not used.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataSuffix } from '../../shared/constants';
import { getWmuxDir } from '../../daemon/config';
import { readRootChoice, RootUnreadableError } from './botRootChoice';
import { isWin32UnsafeName, strictlyInside } from './roomFiles';

const NAME_MAX = 60;
const TRIES = 200;

/** The place the owner picked, else `~/wmux/bots`, or `~/wmux-bots` where `~/wmux` is in a git checkout (a
 *  clone of a project by that name): the bots' files are none of it. Another
 *  instance (WMUX_DATA_SUFFIX) has a root of its own. */
export function botWorkRoot(home: string = os.homedir(), suffix: string = dataSuffix(), wmuxDir: string = getWmuxDir()): string {
  const { root } = readRootChoice(wmuxDir);
  if (root) return root;
  const [first, second] = defaultRoots(home, suffix);
  try {
    for (let at = path.dirname(first); ; at = path.dirname(at)) {
      if (fs.existsSync(path.join(at, '.git'))) return second;
      if (path.dirname(at) === at) return first;
    }
  } catch {
    return first;
  }
}

const defaultRoots = (home: string, suffix: string): readonly [string, string] => [path.join(home, `wmux${suffix}`, 'bots'), path.join(home, `wmux-bots${suffix}`)];

/** All of them, those the owner picked before too: a bot keeps the folder it
 *  has when another is used now. */
export function botWorkRoots(home: string = os.homedir(), suffix: string = dataSuffix(), wmuxDir: string = getWmuxDir()): readonly string[] {
  return [...defaultRoots(home, suffix), ...readRootChoice(wmuxDir).used];
}

/** The places the owner picked that are not the defaults (one of those may be
 *  picked too, and is made like any default). */
export function pickedPlaces(home: string = os.homedir(), suffix: string = dataSuffix(), wmuxDir: string = getWmuxDir()): string[] {
  const own = defaultRoots(home, suffix).map((p) => path.resolve(p));
  return readRootChoice(wmuxDir).used.filter((p) => !own.includes(path.resolve(p)));
}

/** A bot's name as a folder name on macOS, Windows and Linux. Pure. */
export function workFolderName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '');
  const cut = [...cleaned].slice(0, NAME_MAX).join('').replace(/[. ]+$/, '');
  if (!cut) return 'Bot';
  return isWin32UnsafeName(cut) ? `${cut.replace(/\./g, '-')}-bot` : cut;
}

/** The folder a bot of this name would get now, made by nobody yet; without a
 *  name the place itself. */
export function nextWorkFolder(name: string, root: string = botWorkRoot()): string {
  if (!name.trim()) return root;
  const base = workFolderName(name);
  for (let n = 1; n <= TRIES; n += 1) {
    const folder = path.join(root, n === 1 ? base : `${base}-${n}`);
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return folder;
  }
  return path.join(root, base);
}

export type WorkFolder =
  /** `made`: a new folder, or one made again where the owner's had gone. */
  | { ok: true; path: string; made?: 'new' | 'again' }
  | { ok: false; reason: string };

/** Whether `folder` is a plain folder directly in `root` (no link on the
 *  way below it). */
function plainFolderIn(root: string, folder: string): boolean {
  try {
    const st = fs.lstatSync(folder);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const rel = strictlyInside(fs.realpathSync.native(root), fs.realpathSync.native(folder));
    return rel !== null && !/[\\/]/.test(rel);
  } catch {
    return false;
  }
}

/** The bot's work folder, made when it has none or it is gone. `save` keeps
 *  a new one's path in the profile; false: not kept, so not used. */
export function ensureBotWorkFolder(
  bot: { name: string; folder?: { path: string } },
  save: (folder: { path: string }) => boolean,
  givenRoot?: string,
  givenRoots?: readonly string[],
  /** The places the owner picked. */
  givenPicked?: readonly string[],
): WorkFolder {
  try {
    const newRoot = givenRoot ?? botWorkRoot();
    const roots = givenRoots ?? botWorkRoots();
    const kept = bot.folder?.path;
    const root = kept ? [newRoot, ...roots].find((r) => path.dirname(path.resolve(kept)) === path.resolve(r)) ?? newRoot : newRoot;
    // A place the owner picked may be on a drive that is not there now: an
    // empty folder made in its stead would hide that.
    const picked = givenPicked ?? pickedPlaces();
    if (picked.some((p) => path.resolve(p) === path.resolve(root)) && !fs.existsSync(root)) return { ok: false, reason: `${root} is not there; connect its drive, or pick another place in Settings › Bots` };
    fs.mkdirSync(root, { recursive: true });
    if (fs.lstatSync(root).isSymbolicLink()) return { ok: false, reason: 'the folder that holds the bots\' work folders is a link' };
    if (kept) {
      if (path.dirname(path.resolve(kept)) !== path.resolve(root)) return { ok: false, reason: 'the bot\'s work folder is outside the bots\' folder' };
      let made = false;
      try {
        fs.mkdirSync(kept);
        made = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (!plainFolderIn(root, kept)) return { ok: false, reason: 'the bot\'s work folder is a link or a file now' };
      return { ok: true, path: fs.realpathSync.native(kept), ...(made ? { made: 'again' as const } : {}) };
    }
    const base = workFolderName(bot.name);
    for (let n = 1; n <= TRIES; n += 1) {
      const folder = path.join(root, n === 1 ? base : `${base}-${n}`);
      try {
        fs.mkdirSync(folder);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      if (save({ path: folder })) return { ok: true, path: fs.realpathSync.native(folder), made: 'new' };
      fs.rmdirSync(folder);
      return { ok: false, reason: 'the work folder could not be saved with the bot' };
    }
    return { ok: false, reason: 'no free name for the bot\'s work folder' };
  } catch (err) {
    if (err instanceof RootUnreadableError) return { ok: false, reason: err.message };
    return { ok: false, reason: `the work folder could not be made (${(err as NodeJS.ErrnoException).code ?? 'error'})` };
  }
}
