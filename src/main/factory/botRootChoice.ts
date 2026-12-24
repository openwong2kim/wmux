// ─── Where the bots' work folders are made ─────────────────────────────────
//
// `~/wmux/bots` (botWorkFolder.ts), unless the owner picked another place in
// Settings › Bots:
//
//   <wmuxDir>/factory/bot-work-root.json   {version, root, used}
//
// The bots' folders never sit in the picked folder itself but in a
// `wmux-bots` folder there, made for them: everything in it is kept from
// fenced workers (agents/workerFence.ts), which the owner's own projects
// beside it must not be. `used` holds every place ever picked: a bot keeps
// the folder it has, and that place stays kept from the workers.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { readVersionedFile } from './versionedFile';

const VERSION = 1;
const USED_MAX = 50;

export interface RootChoice {
  /** Null: the default. */
  root: string | null;
  used: string[];
}

const fileOf = (wmuxDir: string): string => path.join(wmuxDir, 'factory', 'bot-work-root.json');

/** The saved place cannot be read. Its message is for people. */
export class RootUnreadableError extends Error {
  constructor() {
    super('the saved place of the bots\' files cannot be read; press Use default in Settings › Bots › Bots\' files');
  }
}

/** Throws RootUnreadableError when the file is there and cannot be read: a
 *  place that is not known cannot be kept from anybody. */
export function readRootChoice(wmuxDir: string): RootChoice {
  let raw: Record<string, unknown> | null;
  try {
    raw = readVersionedFile(fileOf(wmuxDir), VERSION);
  } catch {
    throw new RootUnreadableError();
  }
  if (!raw) return { root: null, used: [] };
  const used = Array.isArray(raw.used) ? raw.used.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p)) : [];
  return { root: typeof raw.root === 'string' && used.includes(raw.root) ? raw.root : null, used };
}

const within = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Make the bots' folder in `picked` and use it from now on. `secrets`: the
 *  places nothing of a bot goes near (credentials, wmux's own data); `known`:
 *  every place of the bots' folders so far. */
export function chooseRoot(wmuxDir: string, picked: string, secrets: readonly string[], known: readonly string[], suffix: string, home: string = os.homedir()): { ok: true; root: string } | { ok: false; error: string } {
  try {
    const before = readRootChoice(wmuxDir);
    const place = fs.realpathSync.native(picked);
    const name = `wmux-bots${suffix}`;
    const real = (p: string): string => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    // One of the bots' places is used as it is; in one, there are only the
    // folders of bots, which hold what those bots write.
    const places = known.map(real);
    if (!places.includes(place) && places.some((k) => within(k, place))) return { ok: false, error: 'That is inside the folder of a bot. Pick another one.' };
    const root = places.includes(place) || path.basename(place) === name ? place : path.join(place, name);
    // The home folder itself is among them for the bots' commands; a place in
    // it is what most owners pick.
    if (secrets.map(real).some((s) => s !== real(home) && (within(s, root) || within(root, s)))) return { ok: false, error: 'That folder holds settings or keys. Pick another one.' };
    for (let at = place; ; at = path.dirname(at)) {
      if (fs.existsSync(path.join(at, '.git'))) return { ok: false, error: 'That folder is in a git repository. Pick one outside it.' };
      if (path.dirname(at) === at) break;
    }
    const used = [root, ...before.used.filter((p) => p !== root)];
    if (used.length > USED_MAX) return { ok: false, error: 'Too many places were used before. Pick one of them.' };
    fs.mkdirSync(root, { recursive: true });
    const st = fs.lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: `${root} is a link or a file. Pick another folder.` };
    atomicWriteJSONSync(fileOf(wmuxDir), { version: VERSION, root, used }, { durable: true });
    return { ok: true, root };
  } catch (err) {
    if (err instanceof RootUnreadableError) return { ok: false, error: `The place was not changed: ${err.message}.` };
    return { ok: false, error: `That folder cannot be used (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
}

/** Back to the default for new folders. Of a file that cannot be read a copy
 *  is kept, and the places used are then those the bots' folders are in
 *  (`held`): one with only deleted bots' files is no longer among them. */
export function resetRoot(wmuxDir: string, held: readonly string[]): { ok: true } | { ok: false; error: string } {
  try {
    let used: string[];
    try {
      used = readRootChoice(wmuxDir).used;
    } catch {
      used = [...new Set(held)];
      // Copied, not moved: should the write below fail, the file is still
      // there and still keeps everybody out.
      fs.copyFileSync(fileOf(wmuxDir), `${fileOf(wmuxDir)}.unreadable`);
    }
    atomicWriteJSONSync(fileOf(wmuxDir), { version: VERSION, root: null, used }, { durable: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `The place could not be saved (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
}
