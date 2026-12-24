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

/** Throws when the file is there and cannot be read: a place that is not
 *  known cannot be kept from anybody. */
export function readRootChoice(wmuxDir: string): RootChoice {
  const raw = readVersionedFile(fileOf(wmuxDir), VERSION);
  if (!raw) return { root: null, used: [] };
  const used = Array.isArray(raw.used) ? raw.used.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p)) : [];
  return { root: typeof raw.root === 'string' && used.includes(raw.root) ? raw.root : null, used };
}

const within = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Make the bots' folder in `picked` and use it from now on. `secrets`: the
 *  places nothing of a bot goes near (credentials, wmux's own data). */
export function chooseRoot(wmuxDir: string, picked: string, secrets: readonly string[], suffix: string, home: string = os.homedir()): { ok: true; root: string } | { ok: false; error: string } {
  try {
    const before = readRootChoice(wmuxDir);
    const place = fs.realpathSync.native(picked);
    const name = `wmux-bots${suffix}`;
    const root = path.basename(place) === name ? place : path.join(place, name);
    const real = (p: string): string => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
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
    return { ok: false, error: `That folder cannot be used (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
}

/** Back to the default for new folders. */
export function resetRoot(wmuxDir: string): { ok: true } | { ok: false; error: string } {
  try {
    const { used } = readRootChoice(wmuxDir);
    atomicWriteJSONSync(fileOf(wmuxDir), { version: VERSION, root: null, used }, { durable: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `The place could not be saved (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
}
