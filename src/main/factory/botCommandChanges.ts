// ─── What a bot's command would overwrite or delete ────────────────────────
//
// Write and Edit keep the owner's version of a file before they change it
// (botFileCopies.ts). A command changes files too. Main reads the approved
// line (botCommandFloor.ts) before it runs:
//   - a redirect (`>`) onto a file that is not as the bot left it: the file is
//     kept the same way first;
//   - `rm` deletes only files the bot made itself (the owner's go to the
//     Trash, with folder_move);
//   - `mv` and `cp` run in one small form only, in which they cannot write
//     over anything: one plain command on its line, a few options, sources
//     named plainly, and a target that is not there yet, or a folder that
//     holds none of their names. What a freer form would hit depends on the
//     system's own mv and cp, and on what the line did before; folder_move
//     does the rest, and never overwrites.
//
// Not covered: a program the owner allowed (an owner rule) changes what it
// likes, as it reads what it likes.

import fs from 'node:fs';
import path from 'node:path';
import type { SimpleCommand } from './botCommandFloor';
import { keepOwnersVersion } from './botFileCopies';
import { toFile, type BotFilesContext } from './botFiles';
import { checkBotFolderPath } from './botFolderPath';

const USE_FOLDER_MOVE = 'use folder_move: it makes the folders on the way and overwrites nothing';
const MOVE_OPTIONS = /^-[RrpafnviI]+$/;

class Refused extends Error {}

const there = (p: string): fs.Stats | null => fs.lstatSync(p, { throwIfNoEntry: false }) ?? null;

/** Refuse a line with an `mv` or `cp` outside the small form (file header). */
function checkMove(commands: readonly SimpleCommand[], at: (word: string) => string): void {
  const c = commands.find((x) => x.argv[0] === 'mv' || x.argv[0] === 'cp');
  if (!c) return;
  const name = c.argv[0];
  if (commands.length > 1 || c.redirects.length > 0) throw new Refused(`${name} runs only alone on its line; ${USE_FOLDER_MOVE}`);
  const words = c.argv.slice(1);
  const first = words.findIndex((w) => !w.startsWith('-'));
  const options = first < 0 ? words : words.slice(0, first);
  const names = first < 0 ? [] : words.slice(first);
  if (!options.every((o) => MOVE_OPTIONS.test(o)) || names.length < 2 || names.some((w) => w.startsWith('-'))) throw new Refused(`${name} runs with plain options before its names only; ${USE_FOLDER_MOVE}`);
  const target = names[names.length - 1];
  const sources = names.slice(0, -1);
  // `src/` and `src/.` mean the contents of src to some systems' cp.
  if (sources.some((w) => /(^|[\\/])\.?$/.test(w))) throw new Refused(`${name} takes files and folders by their name, without a slash or a dot at the end; ${USE_FOLDER_MOVE}`);
  const dest = at(target);
  const st = there(dest);
  if (!st) {
    if (sources.length > 1 || /[\\/]$/.test(target)) throw new Refused(`${target} is no folder yet; ${USE_FOLDER_MOVE}`);
    return;
  }
  if (!st.isDirectory()) throw new Refused(`${target} is taken; ${USE_FOLDER_MOVE}`);
  const seen = new Set<string>();
  for (const w of sources) {
    const base = path.basename(at(w));
    const key = base.normalize('NFC').toLowerCase();
    // The disk itself says whether the name is taken, in any spelling it folds.
    if (seen.has(key) || there(path.join(dest, base))) throw new Refused(`${target} would hold two files named ${base}; ${USE_FOLDER_MOVE}`);
    seen.add(key);
  }
}

/** Keep the owner's version of every file `commands` would write over. Why the
 *  line does not run, or null. */
export function keepBeforeCommand(commands: readonly SimpleCommand[], ctx: BotFilesContext): string | null {
  const at = (word: string): string => {
    const r = checkBotFolderPath(word, ctx.folder, ctx.fs, { directory: true });
    if (!r.ok) throw new Refused(`${word}: ${r.reason}`);
    return r.real;
  };
  const rel = (p: string): string => path.relative(ctx.folder, p);
  try {
    checkMove(commands, at);
    const keep = new Set<string>();
    for (const c of commands) {
      for (const r of c.redirects.filter(toFile)) {
        const p = at(r.target);
        if (there(p) && !ctx.records.leftSo(ctx.botId, rel(p), p)) keep.add(p);
      }
      if (c.argv[0] !== 'rm') continue;
      for (const w of c.argv.slice(1).filter((x) => !x.startsWith('-'))) {
        const p = at(w);
        if (there(p) && !ctx.records.ownUnchanged(ctx.botId, rel(p), p)) throw new Refused(`${w} is not a file you made (or somebody changed it since), so rm does not delete it; put it into the Trash with folder_move`);
      }
      if (c.argv.includes('--')) throw new Refused('rm takes its files without --');
    }
    for (const p of keep) {
      if (!ctx.records.remember(ctx.botId, ctx.folder, p)) return `${rel(p)} would be written over, and wmux could not record what it holds; try again`;
      const failed = keepOwnersVersion(ctx.wmuxDir, ctx.botId, rel(p), p);
      if (failed) return `${rel(p)} would be written over: ${failed}`;
    }
    return null;
  } catch (err) {
    return err instanceof Refused ? err.message : 'wmux could not tell what it would change, so it does not run';
  }
}
