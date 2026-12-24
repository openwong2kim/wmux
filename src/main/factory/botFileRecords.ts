// ─── What bots wrote in their work folders, and from which conversation ────
//
// A file keeps what a conversation knew. One a bot wrote after it had taken
// in outside text brings that text into the conversation that reads it, so
// the reader takes the same mark (conversationMarks.ts). Main records every
// file a bot's tool writes, before the write runs: path, content hash, and
// whether the conversation was marked. An Edit's result is known only after
// it ran; until then the record is `pending`.
//
// A file is looked up by path, whatever is in it now, then by content. The
// hashes of marked content are kept apart from the paths and never dropped,
// over all bots: a file that was moved, copied, or given to another bot is
// still known after something else took its old name. A file nobody recorded
// is the owner's, and reading it marks nothing, as with a repository.
//
// The mark goes onto a path before the write and comes off only once a whole
// new content is there: a write that never lands takes no mark away.
//
// All in `<wmuxDir>/factory/bot-files.json`. One that cannot be read means:
// every read marks, nothing is written, and the file is left as it is.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { BOT_ID_RE } from '../../shared/bot';

const VERSION = 1;
export const BOT_FILE_RECORDS_LIMITS = Object.freeze({
  /** Paths kept per bot; only ones without a mark make room. */
  PATHS_PER_BOT: 5000,
  /** Marked contents kept, over all bots; none makes room. */
  MARKED: 50_000,
  /** Entries looked at in a folder before it counts as holding a marked file. */
  WALK: 5000,
});

export interface BotFileRecord {
  /** Below the work folder, with `/`. */
  path: string;
  /** Of what main last knew the file to hold; null: only an Edit that has
   *  not been seen to end. */
  hash: string | null;
  /** An Edit whose result is not known yet. */
  pending?: true;
  /** Written in a conversation that had taken in outside text. */
  outside: boolean;
  at: number;
}

interface Data {
  /** Per bot, by keyOf(path). */
  bots: Map<string, Map<string, BotFileRecord>>;
  /** sha256 of marked content → its size. */
  marked: Map<string, number>;
}

/** One spelling for a path on file systems that ignore case or compose
 *  letters differently: two names that differ only so count as one. */
const keyOf = (rel: string): string => rel.split(/[\\/]+/).filter((s) => s && s !== '.').join('/').normalize('NFC').toLowerCase();

export function contentHash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const HASH_RE = /^[0-9a-f]{64}$/;

function isRecord(raw: unknown): raw is BotFileRecord {
  const r = raw as Partial<BotFileRecord> | null;
  return !!r && typeof r === 'object' && typeof r.path === 'string' && r.path.length > 0 && typeof r.outside === 'boolean' && Number.isSafeInteger(r.at)
    && (r.hash === null || (typeof r.hash === 'string' && HASH_RE.test(r.hash))) && (r.pending === undefined || r.pending === true);
}

/** null: not a file this build can read. */
function parse(raw: unknown): Data | null {
  const d = raw as { version?: unknown; bots?: unknown; marked?: unknown } | null;
  if (!d || typeof d !== 'object' || d.version !== VERSION || !d.bots || typeof d.bots !== 'object' || !Array.isArray(d.marked)) return null;
  const out: Data = { bots: new Map(), marked: new Map() };
  for (const [botId, files] of Object.entries(d.bots)) {
    if (!BOT_ID_RE.test(botId) || !Array.isArray(files) || !files.every(isRecord)) return null;
    out.bots.set(botId, new Map(files.map((r) => [keyOf(r.path), r])));
  }
  for (const m of d.marked as unknown[]) {
    if (!Array.isArray(m) || typeof m[0] !== 'string' || !HASH_RE.test(m[0]) || !Number.isSafeInteger(m[1])) return null;
    out.marked.set(m[0], m[1] as number);
  }
  return out;
}

export class BotFileRecords {
  /** null: not read yet, or not readable (asked again at the next call). */
  private data: Data | null = null;

  constructor(private readonly wmuxDir: string, private readonly now: () => number = Date.now) {}

  private file(): string {
    return path.join(this.wmuxDir, 'factory', 'bot-files.json');
  }

  private load(): Data | null {
    if (this.data) return this.data;
    try {
      this.data = parse(JSON.parse(fs.readFileSync(this.file(), 'utf8')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.data = { bots: new Map(), marked: new Map() };
    }
    return this.data;
  }

  /** Save `next`; what is in memory changes only once it is on disk. */
  private save(next: Data): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file(), {
        version: VERSION,
        bots: Object.fromEntries([...next.bots].map(([id, files]) => [id, [...files.values()]])),
        marked: [...next.marked],
      }, { durable: true });
      this.data = next;
      return true;
    } catch (err) {
      console.warn('[factory] bot files: the record could not be saved', err instanceof Error ? err.message : '');
      return false;
    }
  }

  private put(d: Data, botId: string, r: BotFileRecord, content?: { hash: string; size: number }): Data | null {
    const files = new Map(d.bots.get(botId) ?? []);
    const key = keyOf(r.path);
    files.delete(key);
    files.set(key, r);
    for (const [k, f] of files) {
      if (files.size <= BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT) break;
      if (!f.outside && k !== key) files.delete(k);
    }
    if (files.size > BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT) return null;
    let marked = d.marked;
    // An empty file holds no text, and every empty file is the same.
    if (r.outside && content && content.size > 0 && !marked.has(content.hash)) {
      if (marked.size >= BOT_FILE_RECORDS_LIMITS.MARKED) return null;
      marked = new Map(marked).set(content.hash, content.size);
    }
    return { bots: new Map(d.bots).set(botId, files), marked };
  }

  get(botId: string, rel: string): BotFileRecord | null {
    return this.load()?.bots.get(botId)?.get(keyOf(rel)) ?? null;
  }

  /** Record a write that is about to run, with its content when that is
   *  known (Write). False: it may not run. The mark only goes on here. */
  writing(botId: string, rel: string, w: { outside: boolean; content?: string }): boolean {
    const d = this.load();
    if (!d || !BOT_ID_RE.test(botId)) return false;
    const before = this.get(botId, rel);
    const outside = w.outside || before?.outside === true;
    const content = w.content === undefined ? undefined : { hash: contentHash(w.content), size: Buffer.byteLength(w.content) };
    const next = this.put(d, botId, {
      path: rel.split(path.sep).join('/'),
      // The old hash stays with an Edit under way: nothing is known of the new one.
      hash: content?.hash ?? before?.hash ?? null,
      ...(content ? {} : { pending: true as const }),
      outside,
      at: this.now(),
    }, w.outside ? content : undefined);
    return next !== null && this.save(next);
  }

  /** The write ended, done or not: what the file `abs` holds now. `clean`:
   *  the whole of `content` came from a conversation without outside text,
   *  so when the file holds just that, a mark it had comes off. */
  written(botId: string, rel: string, abs: string, clean?: { content: string }): void {
    const d = this.load();
    const r = this.get(botId, rel);
    if (!d || !r) return;
    let data: Buffer;
    try {
      data = fs.readFileSync(abs);
    } catch {
      // Not there to look at: the record stays, and marks by its path.
      return;
    }
    const content = { hash: contentHash(data), size: data.length };
    const wholeClean = clean !== undefined && content.hash === contentHash(clean.content);
    const next = this.put(d, botId, { path: r.path, hash: content.hash, outside: r.outside && !wholeClean, at: r.at }, content);
    if (next) this.save(next);
  }

  /** Before a turn, when none of the bot's writes runs: an Edit whose end was
   *  never seen is taken as the file is now. */
  settle(botId: string, root: string): void {
    for (const r of this.load()?.bots.get(botId)?.values() ?? []) if (r.pending) this.written(botId, r.path, path.join(root, r.path));
  }

  /** Whether the file is the bot's own and nobody changed it since. */
  unchanged(botId: string, rel: string, abs: string): boolean {
    const r = this.get(botId, rel);
    if (!r?.hash || r.pending) return false;
    try {
      return contentHash(fs.readFileSync(abs)) === r.hash;
    } catch {
      return false;
    }
  }

  /** Whether reading the file `abs` (`rel` below the bot's folder `root`)
   *  brings in outside text; true when it cannot be told. */
  fileMarks(botId: string, root: string, rel: string, abs: string): boolean {
    const d = this.load();
    if (!d) return true;
    const files = d.bots.get(botId);
    if (files?.get(keyOf(rel))?.outside) return true;
    // An Edit that never ended, of a file that is not there any more: any
    // file may be it.
    if (files) for (const r of files.values()) if (r.outside && r.pending && !fs.existsSync(path.join(root, r.path))) return true;
    if (d.marked.size === 0) return false;
    try {
      const size = fs.statSync(abs).size;
      if (![...d.marked.values()].includes(size)) return false;
      return d.marked.has(contentHash(fs.readFileSync(abs)));
    } catch {
      return true;
    }
  }

  /** Whether the folder `dir` (`root` or below it) holds such a file. */
  folderMarks(botId: string, root: string, dir: string): boolean {
    const d = this.load();
    if (!d) return true;
    if (d.marked.size === 0 && ![...(d.bots.get(botId)?.values() ?? [])].some((r) => r.outside)) return false;
    let left: number = BOT_FILE_RECORDS_LIMITS.WALK;
    const queue = [dir];
    try {
      for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
        for (const e of fs.readdirSync(at, { withFileTypes: true })) {
          left -= 1;
          // Too many to look at, or a link (it may lead to one).
          if (left < 0 || e.isSymbolicLink()) return true;
          const abs = path.join(at, e.name);
          if (e.isDirectory()) queue.push(abs);
          else if (this.fileMarks(botId, root, path.relative(root, abs), abs)) return true;
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  /** The bot is gone: its paths with it. The marked contents stay: its
   *  folder is still the owner's to give to another bot. */
  forget(botId: string): void {
    const d = this.load();
    if (!d?.bots.has(botId)) return;
    const bots = new Map(d.bots);
    bots.delete(botId);
    this.save({ bots, marked: d.marked });
  }
}

const stores = new Map<string, BotFileRecords>();

/** The one record of a wmux data folder. */
export function getBotFileRecords(wmuxDir: string = getWmuxDir()): BotFileRecords {
  const key = path.resolve(wmuxDir);
  let store = stores.get(key);
  if (!store) stores.set(key, (store = new BotFileRecords(key)));
  return store;
}

/** Test-only. */
export function __resetBotFileRecordsForTesting(): void {
  stores.clear();
}
