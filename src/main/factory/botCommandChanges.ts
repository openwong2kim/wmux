// ─── What a bot's command would overwrite or delete ────────────────────────
//
// Write and Edit keep the owner's version of a file before they change it
// (botFileCopies.ts). A command changes files too: `mv` and `cp` onto a name
// that is taken, a redirect (`>`), `rm`. Main reads the approved line
// (botCommandFloor.ts) before it runs: a file it would write over is kept the
// same way, unless it is as the bot left it, and `rm` deletes only files the
// bot made itself (the owner's go to the Trash, with folder_move).
//
// What the line does is worked out from the folder as it is now, so a line
// that writes over, or deletes, what an earlier part of it moved or made is
// refused: its content could be the owner's, at a place main did not look.
//
// Not covered: a program the owner allowed (an owner rule) changes what it
// likes, as it reads what it likes.

import fs from 'node:fs';
import path from 'node:path';
import type { SimpleCommand } from './botCommandFloor';
import { keepOwnersVersion } from './botFileCopies';
import { toFile, type BotFilesContext } from './botFiles';
import { checkBotFolderPath } from './botFolderPath';

/** Files looked at when a folder is copied onto another. */
const WALK_MAX = 2000;

const keyOf = (p: string): string => p.normalize('NFC').toLowerCase();

/** The words that are not options. */
function operands(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k += 1) {
    if (args[k] === '--') return [...out, ...args.slice(k + 1)];
    if (args[k] === '-' || !args[k].startsWith('-')) out.push(args[k]);
  }
  return out;
}

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

class Refused extends Error {}

/** Keep the owner's version of every file `commands` would write over. Why the
 *  line does not run, or null. */
export function keepBeforeCommand(commands: readonly SimpleCommand[], ctx: BotFilesContext): string | null {
  const made = new Set<string>();
  const newDirs = new Set<string>();
  const keep: string[] = [];

  const at = (word: string): string => {
    const r = checkBotFolderPath(word, ctx.folder, ctx.fs, { directory: true });
    if (!r.ok) throw new Refused(`${word}: ${r.reason}`);
    return r.real;
  };
  const rel = (p: string): string => path.relative(ctx.folder, p);
  /** Whether an earlier part of the line put something at `p` or above it. */
  const madeHere = (p: string): boolean => {
    for (let k = keyOf(p); ; k = path.dirname(k)) {
      if (made.has(k)) return true;
      if (path.dirname(k) === k) return false;
    }
  };
  const over = (p: string): void => {
    if (madeHere(p)) throw new Refused(`${rel(p)}: one line does not write over what it moved or made itself; do it in two`);
    if (fs.existsSync(p) && !isDir(p) && !ctx.records.leftSo(ctx.botId, rel(p), p)) keep.push(p);
    made.add(keyOf(p));
  };
  /** The files of `from` that would land on ones of `to`. */
  const overFolder = (from: string, to: string): void => {
    let left = WALK_MAX;
    const queue = [''];
    for (let d = queue.pop(); d !== undefined; d = queue.pop()) {
      for (const e of fs.readdirSync(path.join(from, d), { withFileTypes: true })) {
        left -= 1;
        if (left < 0) throw new Refused(`${rel(from)} holds too many files to look at; use folder_move`);
        const below = path.join(d, e.name);
        if (e.isDirectory()) queue.push(below);
        else if (fs.existsSync(path.join(to, below))) over(path.join(to, below));
      }
    }
  };

  const one = (c: SimpleCommand): void => {
    for (const r of c.redirects.filter(toFile)) over(at(r.target));
    const words = operands(c.argv.slice(1));
    switch (c.argv[0]) {
      case 'mkdir':
        for (const w of words) for (let p = at(w); p !== ctx.folder && path.dirname(p) !== p; p = path.dirname(p)) newDirs.add(keyOf(p));
        return;
      case 'touch':
        for (const w of words) if (!fs.existsSync(at(w))) made.add(keyOf(at(w)));
        return;
      case 'rm':
        for (const w of words) {
          const p = at(w);
          if (madeHere(p)) throw new Refused(`${w}: one line does not delete what it moved or made itself`);
          if (fs.existsSync(p) && !ctx.records.ownUnchanged(ctx.botId, rel(p), p)) throw new Refused(`${w} is not a file you made (or somebody changed it since), so rm does not delete it; put it into the Trash with folder_move`);
        }
        return;
      case 'mv':
      case 'cp': {
        if (words.length < 2) return;
        const last = words[words.length - 1];
        const dest = at(last);
        const into = words.length > 2 || /[\\/]$/.test(last) || isDir(dest) || newDirs.has(keyOf(dest));
        for (const w of words.slice(0, -1)) {
          const from = at(w);
          const to = into ? path.join(dest, path.basename(from)) : dest;
          if (keyOf(from) === keyOf(to)) continue;
          if (isDir(from) && isDir(to)) overFolder(from, to);
          else over(to);
        }
        return;
      }
      default:
    }
  };

  try {
    for (const c of commands) one(c);
    for (const p of keep) {
      const failed = keepOwnersVersion(ctx.wmuxDir, ctx.botId, rel(p), p);
      if (failed) return `${rel(p)} would be written over: ${failed}`;
    }
    return null;
  } catch (err) {
    return err instanceof Refused ? err.message : 'wmux could not tell what it would change, so it does not run';
  }
}
