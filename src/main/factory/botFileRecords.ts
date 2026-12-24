// ─── What a bot wrote in its work folder, and from which conversation ──────
//
// A file keeps what a conversation knew. One a bot wrote after it had taken
// in outside text brings that text into the conversation that reads it, so
// the reader takes the same mark (conversationMarks.ts). Main records every
// file a bot's tool writes, before the write runs: path, content hash (null
// until the write is done) and whether the conversation was marked.
//
// A file is looked up by path, whatever is in it now, then by content (size
// and hash), so a moved or copied one is still known. A file nobody recorded
// is the owner's, and reading it marks nothing, as with a repository.
//
// Records are in `<wmuxDir>/factory/bot-files/<botId>.json`. A file of them
// that cannot be read means: every read marks, nothing is written over.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { BOT_ID_RE } from '../../shared/bot';

const VERSION = 1;
export const BOT_FILE_RECORDS_MAX = 5000;
/** Entries looked at in a folder before it counts as holding a marked file. */
export const FOLDER_WALK_MAX = 5000;

export interface BotFileRecord {
  /** Below the work folder, with `/`. */
  path: string;
  /** Of the content written; null while the write runs. */
  hash: string | null;
  size: number | null;
  /** Written in a conversation that had taken in outside text. */
  outside: boolean;
  at: number;
}

/** One spelling for a path on file systems that ignore case or compose
 *  letters differently: two names that differ only so count as one. */
const keyOf = (rel: string): string => rel.split(/[\\/]+/).filter((s) => s && s !== '.').join('/').normalize('NFC').toLowerCase();

export function contentHash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isRecord(raw: unknown): raw is BotFileRecord {
  const r = raw as Partial<BotFileRecord> | null;
  return !!r && typeof r === 'object' && typeof r.path === 'string' && r.path.length > 0 && typeof r.outside === 'boolean' && Number.isSafeInteger(r.at)
    && (r.hash === null || typeof r.hash === 'string') && (r.size === null || Number.isSafeInteger(r.size));
}

export class BotFileRecords {
  /** null: the bot's records cannot be read. */
  private readonly loaded = new Map<string, Map<string, BotFileRecord> | null>();

  constructor(private readonly wmuxDir: string, private readonly now: () => number = Date.now) {}

  private file(botId: string): string {
    return path.join(this.wmuxDir, 'factory', 'bot-files', `${botId}.json`);
  }

  private of(botId: string): Map<string, BotFileRecord> | null {
    if (!BOT_ID_RE.test(botId)) return null;
    const have = this.loaded.get(botId);
    if (have) return have;
    let out: Map<string, BotFileRecord> | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(botId), 'utf8')) as { version?: unknown; files?: unknown } | null;
      if (raw?.version === VERSION && Array.isArray(raw.files) && raw.files.every(isRecord)) out = new Map(raw.files.map((r) => [keyOf(r.path), r]));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') out = new Map();
    }
    // An unreadable file is asked again at the next call.
    if (out) this.loaded.set(botId, out);
    return out;
  }

  private save(botId: string, files: Map<string, BotFileRecord>): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file(botId)), { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file(botId), { version: VERSION, files: [...files.values()] }, { durable: true });
      this.loaded.set(botId, files);
      return true;
    } catch (err) {
      console.warn('[factory] bot files: the record could not be saved', err instanceof Error ? err.message : '');
      return false;
    }
  }

  readable(botId: string): boolean {
    return this.of(botId) !== null;
  }

  get(botId: string, rel: string): BotFileRecord | null {
    return this.of(botId)?.get(keyOf(rel)) ?? null;
  }

  /** Record a write that is about to run. False: it may not run. A file that
   *  held outside text keeps the mark unless it is written whole (`whole`)
   *  from a conversation without it. */
  writing(botId: string, rel: string, w: { outside: boolean; whole: boolean }): boolean {
    const files = this.of(botId);
    if (!files) return false;
    const key = keyOf(rel);
    const outside = w.outside || (!w.whole && files.get(key)?.outside === true);
    const next = new Map(files);
    next.delete(key);
    next.set(key, { path: rel, hash: null, size: null, outside, at: this.now() });
    // Only records that mark nothing make room.
    for (const [k, r] of next) {
      if (next.size <= BOT_FILE_RECORDS_MAX) break;
      if (!r.outside && k !== key) next.delete(k);
    }
    return next.size <= BOT_FILE_RECORDS_MAX && this.save(botId, next);
  }

  /** The write is done (or did not run): what the file holds now. */
  written(botId: string, rel: string, abs: string): void {
    const files = this.of(botId);
    const r = files?.get(keyOf(rel));
    if (!files || !r) return;
    try {
      const data = fs.readFileSync(abs);
      this.save(botId, new Map(files).set(keyOf(rel), { ...r, hash: contentHash(data), size: data.length }));
    } catch {
      /* the record stays as a write under way: it still marks by its path */
    }
  }

  /** Whether the file is the bot's own and nobody changed it since. */
  unchanged(botId: string, rel: string, abs: string): boolean {
    const r = this.get(botId, rel);
    if (!r?.hash) return false;
    try {
      return contentHash(fs.readFileSync(abs)) === r.hash;
    } catch {
      return false;
    }
  }

  private marking(botId: string): BotFileRecord[] | null {
    const files = this.of(botId);
    return files && [...files.values()].filter((r) => r.outside);
  }

  /** Any file with outside text is recorded (or it cannot be told). */
  any(botId: string): boolean {
    return this.marking(botId)?.length !== 0;
  }

  /** Whether reading the file `abs` (`rel` below `root`) brings in outside text. */
  fileMarks(botId: string, root: string, rel: string, abs: string): boolean {
    const marked = this.marking(botId);
    if (!marked) return true;
    if (marked.length === 0) return false;
    if (this.get(botId, rel)?.outside) return true;
    return this.holds(marked, root, abs);
  }

  /** By content: a moved or copied file. One whose write never finished has
   *  no hash; once it is not where it was written, any file may be it. */
  private holds(marked: readonly BotFileRecord[], root: string, abs: string): boolean {
    if (marked.some((r) => r.hash === null && !fs.existsSync(path.join(root, r.path)))) return true;
    try {
      const size = fs.statSync(abs).size;
      const same = marked.filter((r) => r.size === size);
      if (same.length === 0) return false;
      const hash = contentHash(fs.readFileSync(abs));
      return same.some((r) => r.hash === hash);
    } catch {
      return true;
    }
  }

  /** Whether the folder `dir` (`root` or below it) holds such a file. */
  folderMarks(botId: string, root: string, dir: string): boolean {
    const marked = this.marking(botId);
    if (!marked) return true;
    if (marked.length === 0) return false;
    let left = FOLDER_WALK_MAX;
    const queue = [dir];
    try {
      for (let d = queue.pop(); d !== undefined; d = queue.pop()) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          left -= 1;
          if (left < 0) return true;
          const abs = path.join(d, e.name);
          if (e.isDirectory()) queue.push(abs);
          else if (this.fileMarks(botId, root, path.relative(root, abs), abs)) return true;
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  /** The bot is gone: its records with it (its folder stays the owner's). */
  forget(botId: string): void {
    this.loaded.delete(botId);
    if (!BOT_ID_RE.test(botId)) return;
    try {
      fs.rmSync(this.file(botId), { force: true });
    } catch {
      /* a leftover record names no live bot */
    }
  }
}
