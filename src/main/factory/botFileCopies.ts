// ─── The owner's version of a file a bot changed ───────────────────────────
//
// Before a bot's Write or Edit changes a file in its work folder that is not
// as the bot left it, main keeps a copy of it. A row of the bot's own edits
// keeps the version before them, not each step between. Main cannot always
// tell the owner's version from one a command of the bot left, so a copy never
// takes another's place: its name holds its content's hash.
// The copies are in `<wmuxDir>/factory/bot-file-copies/<botId>/`, a `.bin` with
// the content and a `.json` that says of what; they go after 30 days. They
// stay when the bot is removed: the folder is the owner's. No copy, no change.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { BOT_ID_RE } from '../../shared/bot';
import { contentHash } from './botFileRecords';

export const BOT_FILE_COPY_LIMITS = Object.freeze({ FILE_BYTES: 20 * 1024 * 1024, BOT_BYTES: 500 * 1024 * 1024, KEEP_MS: 30 * 24 * 3600_000, SWEEP_EVERY_MS: 24 * 3600_000 });


const rootOf = (wmuxDir: string): string => path.join(wmuxDir, 'factory', 'bot-file-copies');

/** Where a bot's copies are. */
export const botFileCopiesDir = (wmuxDir: string, botId: string): string => path.join(rootOf(wmuxDir), botId);

/** What a bot's copies take up. */
function usedBytes(dir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isFile()) n += fs.statSync(path.join(dir, e.name)).size;
  return n;
}

/** Keep the file `abs` (`rel` below the work folder) as it is now. The reason
 *  it could not be kept, or null. */
export function keepOwnersVersion(wmuxDir: string, botId: string, rel: string, abs: string, now: number = Date.now()): string | null {
  if (!BOT_ID_RE.test(botId)) return 'the bot is not known';
  try {
    if (fs.statSync(abs).size > BOT_FILE_COPY_LIMITS.FILE_BYTES) return `it is over ${BOT_FILE_COPY_LIMITS.FILE_BYTES / 1024 / 1024} MB, too big to keep a copy of; save a new file instead`;
    const data = fs.readFileSync(abs);
    const dir = botFileCopiesDir(wmuxDir, botId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hash = contentHash(data);
    const file = path.join(dir, `${contentHash(rel.split(path.sep).join('/')).slice(0, 32)}-${hash.slice(0, 32)}`);
    if (fs.existsSync(`${file}.bin`) && fs.existsSync(`${file}.json`)) {
      // Kept already: its 30 days begin again.
      for (const ext of ['.bin', '.json']) fs.utimesSync(file + ext, now / 1000, now / 1000);
      return null;
    }
    if (usedBytes(dir) + data.length > BOT_FILE_COPY_LIMITS.BOT_BYTES) {
      sweepOwnersVersions(wmuxDir, now, true);
      if (usedBytes(dir) + data.length > BOT_FILE_COPY_LIMITS.BOT_BYTES) return `the copies wmux keeps for this bot are at their ${BOT_FILE_COPY_LIMITS.BOT_BYTES / 1024 / 1024} MB; save a new file instead`;
    }
    fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, `${file}.bin`);
    atomicWriteJSONSync(`${file}.json`, { version: 1, path: rel.split(path.sep).join('/'), folderFile: abs, hash, size: data.length, at: now }, { durable: true });
    return null;
  } catch (err) {
    return `no copy of it could be kept (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
  }
}

let sweptAt = 0;

/** Remove the copies older than KEEP_MS, at most once a day. */
export function sweepOwnersVersions(wmuxDir: string, now: number = Date.now(), force = false): void {
  if (!force && now - sweptAt < BOT_FILE_COPY_LIMITS.SWEEP_EVERY_MS) return;
  sweptAt = now;
  try {
    for (const bot of fs.readdirSync(rootOf(wmuxDir), { withFileTypes: true })) {
      if (!bot.isDirectory()) continue;
      const dir = path.join(rootOf(wmuxDir), bot.name);
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        const file = path.join(dir, e.name);
        if (now - fs.lstatSync(file).mtimeMs > BOT_FILE_COPY_LIMITS.KEEP_MS) fs.unlinkSync(file);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[factory] bot file copies: old ones not removed', err instanceof Error ? err.message : '');
  }
}
