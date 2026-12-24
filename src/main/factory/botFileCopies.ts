// ─── The owner's version of a file a bot changed ───────────────────────────
//
// Before a bot's Write or Edit changes a file in its work folder that the bot
// did not make, main keeps a copy of it: the last version the owner left, one
// per file. A row of the bot's own edits keeps that one, not each step between.
// The copies are in `<wmuxDir>/factory/bot-file-copies/<botId>/`, a `.bin` with
// the content and a `.json` that says of what; they go after 30 days. They
// stay when the bot is removed: the folder is the owner's. No copy, no change.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { BOT_ID_RE } from '../../shared/bot';
import { contentHash } from './botFileRecords';

export const BOT_FILE_COPY_LIMITS = Object.freeze({ FILE_BYTES: 20 * 1024 * 1024, KEEP_MS: 30 * 24 * 3600_000, SWEEP_EVERY_MS: 24 * 3600_000 });

const rootOf = (wmuxDir: string): string => path.join(wmuxDir, 'factory', 'bot-file-copies');

/** Keep the file `abs` (`rel` below the work folder) as it is now. The reason
 *  it could not be kept, or null. */
export function keepOwnersVersion(wmuxDir: string, botId: string, rel: string, abs: string, now: number = Date.now()): string | null {
  if (!BOT_ID_RE.test(botId)) return 'the bot is not known';
  try {
    if (fs.statSync(abs).size > BOT_FILE_COPY_LIMITS.FILE_BYTES) return `it is over ${BOT_FILE_COPY_LIMITS.FILE_BYTES / 1024 / 1024} MB, too big to keep a copy of; save a new file instead`;
    const data = fs.readFileSync(abs);
    const dir = path.join(rootOf(wmuxDir), botId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, contentHash(rel.split(path.sep).join('/')).slice(0, 32));
    fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, `${file}.bin`);
    atomicWriteJSONSync(`${file}.json`, { version: 1, path: rel.split(path.sep).join('/'), folderFile: abs, hash: contentHash(data), size: data.length, at: now }, { durable: true });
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
    for (const bot of fs.readdirSync(rootOf(wmuxDir))) {
      const dir = path.join(rootOf(wmuxDir), bot);
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (now - fs.lstatSync(file).mtimeMs > BOT_FILE_COPY_LIMITS.KEEP_MS) fs.unlinkSync(file);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[factory] bot file copies: old ones not removed', err instanceof Error ? err.message : '');
  }
}
