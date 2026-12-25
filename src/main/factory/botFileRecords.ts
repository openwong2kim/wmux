// ─── What bots wrote in their work folders, and from which conversation ────
//
// A file keeps what a conversation knew. One a bot wrote after it had taken
// in outside text brings that text into the conversation that reads it, so
// the reader takes the same mark (conversationMarks.ts). Main records every
// file a bot's tool writes, before the write runs: path, content hash, and
// whether the conversation was marked. Until the tool has ended the record is
// `pending`: it holds what was there before, so a write that failed or never
// ran leaves the record as it was.
//
// `made` says the file is the bot's own: it was not there before a write of
// the bot that succeeded, and nobody else changed it since. A recorded file
// is not that by itself: the owner's file is recorded too once a bot edits it.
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
// The same is kept of the folders the owner connected that a file's words come
// from (`folders`, `from`): whoever reads the file has read in those too.
//
// A file main put into, or moved within, the owner's connected folders
// (folderChanges.ts) is no work folder's: when it carries outside text its whole
// path is kept too (`placed`), so that it stays known after the owner changed it.
//
// All in `<wmuxDir>/factory/bot-files.json`. One that cannot be read means:
// every read marks, nothing is written, and the file is left as it is.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { fitOrigins } from './conversationMarks';
import { readOrBak } from './readOrBak';
import { unknownOrigins } from './savedFrom';
import { BOT_ID_RE } from '../../shared/bot';
import { UNKNOWN_FOLDER, sanitizeConversationFolders } from '../../shared/room';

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
  /** Of what main last knew the file to hold; null: not known. */
  hash: string | null;
  /** The bot made the file, and every later content of it. */
  made?: true;
  /** Of a file the bot made: its size as main last saw it. */
  size?: number;
  /** Written in a conversation that had taken in outside text. */
  outside: boolean;
  /** The connected folders its words come from. */
  folders?: string[];
  at: number;
  /** A write that has not been seen to end. */
  pending?: PendingWrite;
}

export interface PendingWrite {
  /** The content's hash before it; null: there was no file. */
  was: string | null;
  /** The content's hash after it, as far as main can tell. */
  next: string | null;
  /** `next` is the whole content, from a conversation without outside text. */
  clean?: true;
  /** With `clean`: the folders of the conversation that wrote it. */
  folders?: string[];
  /** The record before it; null: none. */
  prior: BotFileRecord | null;
}

/** How a write ended: the tool said so, or nobody saw it. */
export type WriteEnd = 'done' | 'failed' | 'unknown';

interface Data {
  /** Per bot, by keyOf(path). */
  bots: Map<string, Map<string, BotFileRecord>>;
  /** sha256 of marked content → its size. */
  marked: Map<string, number>;
  /** sha256 of content from connected folders → its size and those. */
  from: Map<string, { size: number; folders: string[] }>;
  /** Per bot: the size of files it made whose records made room for others.
   *  They still count (madeBytes). */
  dropped: Map<string, number>;
  /** By keyOf: whole paths in connected folders of files with outside text.
   *  Never dropped. */
  placed: Set<string>;
}

/** One spelling for a path on file systems that ignore case or compose
 *  letters differently: two names that differ only so count as one. */
const keyOf = (rel: string): string => rel.split(/[\\/]+/).filter((s) => s && s !== '.').join('/').normalize('NFC').toLowerCase();

export function contentHash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const HASH_RE = /^[0-9a-f]{64}$/;
const isFolders = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((f) => typeof f === 'string'));
const both = (a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined => (a || b ? sanitizeConversationFolders(fitOrigins([...(a ?? []), ...(b ?? [])])) ?? [] : undefined);
const isHash = (v: unknown): v is string | null => v === null || (typeof v === 'string' && HASH_RE.test(v));

/** As readContent, for a file too big to read on main's thread. */
export async function readContentAsync(abs: string): Promise<{ hash: string; size: number } | null> {
  try {
    const h = createHash('sha256');
    let size = 0;
    for await (const chunk of fs.createReadStream(abs)) {
      h.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return { hash: h.digest('hex'), size };
  } catch {
    return null;
  }
}

/** What a file holds now; null: nothing is there, or it cannot be read. */
export function readContent(abs: string): { hash: string; size: number } | null {
  try {
    const data = fs.readFileSync(abs);
    return { hash: contentHash(data), size: data.length };
  } catch {
    return null;
  }
}

function isPending(raw: unknown): raw is PendingWrite {
  const p = raw as Partial<PendingWrite> | null;
  return !!p && typeof p === 'object' && isHash(p.was) && isHash(p.next) && (p.clean === undefined || p.clean === true) && isFolders(p.folders) && (p.prior === null || (isRecord(p.prior) && p.prior.pending === undefined));
}

function isRecord(raw: unknown): raw is BotFileRecord {
  const r = raw as Partial<BotFileRecord> | null;
  return !!r && typeof r === 'object' && typeof r.path === 'string' && r.path.length > 0 && typeof r.outside === 'boolean' && Number.isSafeInteger(r.at)
    && isHash(r.hash) && isFolders(r.folders) && (r.made === undefined || r.made === true) && (r.size === undefined || Number.isSafeInteger(r.size)) && (r.pending === undefined || isPending(r.pending));
}

/** null: not a file this build can read. */
function parse(raw: unknown): Data | null {
  const d = raw as { version?: unknown; bots?: unknown; marked?: unknown; from?: unknown; dropped?: unknown; placed?: unknown } | null;
  if (!d || typeof d !== 'object' || d.version !== VERSION || !d.bots || typeof d.bots !== 'object' || !Array.isArray(d.marked)) return null;
  if (d.placed !== undefined && !(Array.isArray(d.placed) && d.placed.every((p) => typeof p === 'string'))) return null;
  const out: Data = { bots: new Map(), marked: new Map(), from: new Map(), dropped: new Map(), placed: new Set((d.placed ?? []) as string[]) };
  for (const [botId, files] of Object.entries(d.bots)) {
    if (!BOT_ID_RE.test(botId) || !Array.isArray(files) || !files.every(isRecord)) return null;
    out.bots.set(botId, new Map(files.map((r) => [keyOf(r.path), r])));
  }
  for (const m of d.marked as unknown[]) {
    if (!Array.isArray(m) || typeof m[0] !== 'string' || !HASH_RE.test(m[0]) || !Number.isSafeInteger(m[1])) return null;
    out.marked.set(m[0], m[1] as number);
  }
  if (d.from !== undefined && !Array.isArray(d.from)) return null;
  for (const m of (d.from ?? []) as unknown[]) {
    if (!Array.isArray(m) || typeof m[0] !== 'string' || !HASH_RE.test(m[0]) || !Number.isSafeInteger(m[1]) || !Array.isArray(m[2]) || !isFolders(m[2])) return null;
    out.from.set(m[0], { size: m[1] as number, folders: m[2] as string[] });
  }
  for (const [botId, n] of Object.entries(d.dropped ?? {})) if (Number.isSafeInteger(n) && (n as number) > 0) out.dropped.set(botId, n as number);
  return out;
}

/** What the files below `root` take up; Infinity: too many to count. */
function folderBytes(root: string): number {
  let bytes = 0;
  let left = 50_000;
  const queue = [root];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      left -= 1;
      if (left < 0) return Infinity;
      const at = path.join(dir, e.name);
      if (e.isDirectory()) queue.push(at);
      else if (e.isFile()) bytes += fs.statSync(at, { throwIfNoEntry: false })?.size ?? 0;
    }
  }
  return bytes;
}

export class BotFileRecords {
  /** null: not read yet, or not readable (asked again at the next call). */
  private data: Data | null = null;
  /** `data` holds moves that are not on disk yet. */
  private unsaved = false;

  constructor(private readonly wmuxDir: string, private readonly now: () => number = Date.now) {}

  private file(): string {
    return path.join(this.wmuxDir, 'factory', 'bot-files.json');
  }

  private load(): Data | null {
    if (this.data) return this.data;
    try {
      this.data = parse(JSON.parse(readOrBak(this.file())));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.data = { bots: new Map(), marked: new Map(), from: new Map(), dropped: new Map(), placed: new Set() };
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
        ...(next.from.size > 0 ? { from: [...next.from].map(([h, c]) => [h, c.size, c.folders]) } : {}),
        ...(next.dropped.size > 0 ? { dropped: Object.fromEntries(next.dropped) } : {}),
        ...(next.placed.size > 0 ? { placed: [...next.placed] } : {}),
      }, { durable: true });
      this.data = next;
      this.unsaved = false;
      return true;
    } catch (err) {
      console.warn('[factory] bot files: the record could not be saved', err instanceof Error ? err.message : '');
      return false;
    }
  }

  /** `of`: what `content` holds, where it is not what the record says. */
  private put(d: Data, botId: string, r: BotFileRecord, content?: { hash: string; size: number }, of: Pick<BotFileRecord, 'outside' | 'folders'> = r): Data | null {
    const files = new Map(d.bots.get(botId) ?? []);
    const key = keyOf(r.path);
    files.delete(key);
    files.set(key, r);
    let gone = 0;
    for (const [k, f] of files) {
      if (files.size <= BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT) break;
      if (f.outside || f.folders || k === key) continue;
      files.delete(k);
      if (f.made) gone += f.size ?? 0;
    }
    // Then those of folders alone that are known by their content as well.
    for (const [k, f] of files) {
      if (files.size <= BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT) break;
      if (f.outside || f.pending || k === key || f.hash === null || !d.from.has(f.hash)) continue;
      files.delete(k);
      if (f.made) gone += f.size ?? 0;
    }
    if (files.size > BOT_FILE_RECORDS_LIMITS.PATHS_PER_BOT) return null;
    let marked = d.marked;
    // An empty file holds no text, and every empty file is the same.
    if (of.outside && content && content.size > 0 && !marked.has(content.hash)) {
      if (marked.size >= BOT_FILE_RECORDS_LIMITS.MARKED) return null;
      marked = new Map(marked).set(content.hash, content.size);
    }
    let from = d.from;
    if (of.folders && content && content.size > 0) {
      if (from.size >= BOT_FILE_RECORDS_LIMITS.MARKED && !from.has(content.hash)) return null;
      from = new Map(from).set(content.hash, { size: content.size, folders: both(from.get(content.hash)?.folders, of.folders) ?? [] });
    }
    const dropped = gone > 0 ? new Map(d.dropped).set(botId, (d.dropped.get(botId) ?? 0) + gone) : d.dropped;
    return { ...d, bots: new Map(d.bots).set(botId, files), marked, from, dropped };
  }

  /** The files the bot made that nobody else changed since, as recorded; null:
   *  the record cannot be read. */
  made(botId: string): BotFileRecord[] | null {
    const d = this.load();
    return d ? [...(d.bots.get(botId)?.values() ?? [])].filter((r) => r.made && !r.pending) : null;
  }

  get(botId: string, rel: string): BotFileRecord | null {
    return this.load()?.bots.get(botId)?.get(keyOf(rel)) ?? null;
  }

  /** Record a write that is about to run. `content`: the file's whole content
   *  after it, as far as main can tell (an Edit's is worked out), or `holds`
   *  what that is by hash; `clean`:
   *  that is what the bot wrote whole, from a conversation without outside
   *  text. Null: it may not run. The mark only goes on here. */
  writing(botId: string, rel: string, abs: string, w: { outside: boolean; folders?: readonly string[] | null; content?: string; holds?: { hash: string; size: number }; clean?: boolean }): PendingWrite | null {
    const d = this.load();
    if (!d || !BOT_ID_RE.test(botId)) return null;
    const before = this.get(botId, rel);
    // One write may start while another of the same file runs: what was before
    // both is not known then.
    const { pending: unfinished, ...rest } = before ?? ({} as BotFileRecord);
    const prior: BotFileRecord | null = !before ? null : unfinished ? { path: rest.path, hash: null, outside: rest.outside, ...(rest.folders ? { folders: rest.folders } : {}), at: rest.at } : before;
    const next = w.holds ? w.holds : w.content === undefined ? null : { hash: contentHash(w.content), size: Buffer.byteLength(w.content) };
    const pending: PendingWrite = { was: readContent(abs)?.hash ?? null, next: next?.hash ?? null, ...(w.clean && next ? { clean: true as const, ...(w.folders ? { folders: [...w.folders] } : {}) } : {}), prior };
    const outside = w.outside || before?.outside === true;
    const folders = both(before?.folders, w.folders ?? undefined);
    const whole = pending.clean ? pending.folders : folders;
    const data = this.put(d, botId, { path: rel.split(path.sep).join('/'), hash: null, outside, ...(folders ? { folders } : {}), at: this.now(), pending }, next ?? undefined, { outside: !w.clean && outside, ...(whole ? { folders: whole } : {}) });
    return data !== null && this.save(data) ? pending : null;
  }

  /** The write `call` ended: the record follows what the file holds now
   *  (`holds`, when the caller read it already). */
  ended(botId: string, rel: string, abs: string, call: PendingWrite, how: WriteEnd, holds?: { hash: string; size: number } | null): void {
    const d = this.load();
    const r = this.get(botId, rel);
    // A later write of the same file runs: its end decides.
    if (!d || !r || r.pending !== call) return;
    const now = holds === undefined ? readContent(abs) : holds;
    const landed = how === 'done' || (now !== null && now.hash === call.next && now.hash !== call.was);
    if (!landed && (now?.hash ?? null) === call.was) {
      const bots = new Map(d.bots);
      const files = new Map(bots.get(botId));
      if (call.prior) files.set(keyOf(rel), call.prior);
      else files.delete(keyOf(rel));
      this.save({ ...d, bots: bots.set(botId, files) });
      return;
    }
    // Gone, or changed by somebody else meanwhile: nothing here is the bot's.
    if (!now) {
      this.settleAs(d, botId, { path: r.path, hash: call.next, outside: r.outside, ...(r.folders ? { folders: r.folders } : {}), at: r.at });
      return;
    }
    const whole = landed && call.clean === true && now.hash === call.next;
    const outside = r.outside && !whole;
    const folders = whole ? call.folders : r.folders;
    const made = landed && (call.was === null || (call.prior?.made === true && call.prior.hash === call.was));
    this.settleAs(d, botId, { path: r.path, hash: now.hash, ...(made ? { made: true as const, size: now.size } : {}), outside, ...(folders ? { folders } : {}), at: r.at }, now);
  }

  private settleAs(d: Data, botId: string, r: BotFileRecord, content?: { hash: string; size: number }): void {
    const next = this.put(d, botId, r, content);
    if (next) this.save(next);
  }

  /** Before a turn, when none of the bot's writes runs: every write whose end
   *  was not seen is taken as the file is now. */
  settle(botId: string, root: string): void {
    this.saveMoved();
    for (const r of this.load()?.bots.get(botId)?.values() ?? []) if (r.pending) this.ended(botId, r.path, path.join(root, r.path), r.pending, 'unknown');
  }

  /** Whether the file is one the bot made, as the bot left it. */
  ownUnchanged(botId: string, rel: string, abs: string): boolean {
    const r = this.get(botId, rel);
    return r?.made === true && !r.pending && r.hash !== null && readContent(abs)?.hash === r.hash;
  }

  /** Whether the file is as the bot left it, whoever made it. */
  leftSo(botId: string, rel: string, abs: string): boolean {
    const r = this.get(botId, rel);
    return !!r && !r.pending && r.hash !== null && readContent(abs)?.hash === r.hash;
  }

  /** Before a command moves or copies `abs`: what it holds of files known by
   *  their path alone (the owner changed them since) is known by content from
   *  now on. False: it could not be saved, or there is too much to look at. */
  remember(botId: string, root: string, abs: string): boolean {
    const d = this.load();
    if (!d) return false;
    if (d.marked.size === 0 && d.from.size === 0 && ![...(d.bots.get(botId)?.values() ?? [])].some((r) => r.outside || r.folders)) return true;
    const marked = new Map(d.marked);
    const from = new Map(d.from);
    let more = false;
    let left: number = BOT_FILE_RECORDS_LIMITS.WALK;
    const queue = [abs];
    try {
      for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
        left -= 1;
        if (left < 0) return false;
        const st = fs.lstatSync(at);
        if (st.isDirectory()) queue.push(...fs.readdirSync(at).map((n) => path.join(at as string, n)));
        else if (st.isFile()) {
          const outside = this.fileMarks(botId, root, path.relative(root, at), at);
          const folders = this.fileFolders(d, botId, root, at);
          if (!outside && !folders) continue;
          const c = readContent(at);
          if (!c) return false;
          if (c.size === 0) continue;
          if (outside) marked.set(c.hash, c.size);
          if (folders && from.get(c.hash)?.folders.join('\0') !== folders.join('\0')) {
            from.set(c.hash, { size: c.size, folders: both(from.get(c.hash)?.folders, folders) ?? [] });
            more = true;
          }
        }
      }
    } catch {
      return false;
    }
    if (marked.size === d.marked.size && !more) return true;
    return Math.max(marked.size, from.size) <= BOT_FILE_RECORDS_LIMITS.MARKED && this.save({ ...d, marked, from });
  }

  /** A file or folder moved within the work folder: its records go along,
   *  and whatever was recorded at the new place is no more. Known at once;
   *  on disk with the next save (saveMoved). */
  moved(botId: string, from: string, to: string): void {
    const d = this.load();
    const files = d?.bots.get(botId);
    if (!d || !files) return;
    const [a, b] = [keyOf(from), keyOf(to)];
    const under = (key: string, top: string): boolean => key === top || key.startsWith(`${top}/`);
    const next = new Map<string, BotFileRecord>();
    const going: BotFileRecord[] = [];
    let gone = false;
    for (const [key, r] of files) {
      if (under(key, a)) going.push(r);
      else if (under(key, b)) gone = true;
      else next.set(key, r);
    }
    if (going.length === 0 && !gone) return;
    const depth = a.split('/').length;
    for (const r of going) {
      const at = [...to.split(/[\\/]+/), ...r.path.split('/').slice(depth)].filter(Boolean).join('/');
      next.set(keyOf(at), { ...r, path: at });
    }
    this.data = { ...d, bots: new Map(d.bots).set(botId, next) };
    this.unsaved = true;
  }

  /** Put the moves on disk, once for all of a call's. What they carry of
   *  outside text is there already, by content (remember). */
  saveMoved(): boolean {
    return !this.unsaved || !this.data || this.save(this.data);
  }

  /** The file is the owner's again (they put their version back): nothing is
   *  recorded at its path. */
  release(botId: string, rel: string): void {
    const d = this.load();
    const files = d?.bots.get(botId);
    if (!d || !files?.has(keyOf(rel))) return;
    const next = new Map(files);
    next.delete(keyOf(rel));
    this.save({ ...d, bots: new Map(d.bots).set(botId, next) });
  }

  /** What the bot made takes up: of what is still where it is recorded, and
   *  what was let go of the records. The latter is known by size alone, so
   *  past `limit` the folder itself says how much of it can still be there. */
  madeBytes(botId: string, root: string, limit = Infinity): number {
    let n = 0;
    for (const r of this.load()?.bots.get(botId)?.values() ?? []) if (r.made) n += fs.statSync(path.join(root, r.path), { throwIfNoEntry: false })?.size ?? 0;
    const dropped = this.load()?.dropped.get(botId) ?? 0;
    if (dropped === 0 || n + dropped <= limit) return n + dropped;
    return n + Math.min(dropped, Math.max(0, folderBytes(root) - n));
  }

  /** The sizes of every content that counts as outside text; null: the
   *  records cannot be read, so anything may. */
  markedSizes(): number[] | null {
    const d = this.load();
    return d ? [...new Set(d.marked.values())] : null;
  }

  isMarked(hash: string): boolean {
    return this.load()?.marked.has(hash) ?? true;
  }

  /** Before a file with outside text is there: its whole path, and its content
   *  where that is known, on disk. False: it may not be put there. */
  placeOutside(abs: string, content: { hash: string; size: number } | null): boolean {
    const d = this.load();
    if (!d) return false;
    const placed = new Set(d.placed).add(keyOf(abs));
    const marked = content && content.size > 0 ? new Map(d.marked).set(content.hash, content.size) : d.marked;
    if (placed.size === d.placed.size && marked.size === d.marked.size) return true;
    return placed.size <= BOT_FILE_RECORDS_LIMITS.MARKED && marked.size <= BOT_FILE_RECORDS_LIMITS.MARKED && this.save({ ...d, placed, marked });
  }

  /** Whether such a file was put at `abs`, or, `below`, at or under it. True
   *  when it cannot be told. */
  placedOutside(abs: string, below = false): boolean {
    const d = this.load();
    if (!d) return true;
    const key = keyOf(abs);
    return d.placed.has(key) || (below && [...d.placed].some((p) => p.startsWith(`${key}/`)));
  }

  /** Whether reading the file `abs` (`rel` below the bot's folder `root`)
   *  brings in outside text; true when it cannot be told. */
  fileMarks(botId: string, root: string, rel: string, abs: string): boolean {
    const d = this.load();
    if (!d) return true;
    const files = d.bots.get(botId);
    if (files?.get(keyOf(rel))?.outside) return true;
    // A change under way of a file that is not where it was: any file may be
    // it, until the next turn (settle).
    if (files) for (const r of files.values()) if (r.outside && r.pending && r.pending.was !== null && !fs.existsSync(path.join(root, r.path))) return true;
    if (d.marked.size === 0) return false;
    try {
      const size = fs.statSync(abs).size;
      if (size === 0) return false;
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

  /** Those of one file, by its path, then by its content. */
  private fileFolders(d: Data, botId: string, root: string, abs: string): string[] | undefined {
    const files = d.bots.get(botId);
    const here = files?.get(keyOf(path.relative(root, abs)))?.folders;
    if (here) return here;
    // As in fileMarks: a file on its way may be this one.
    for (const r of files?.values() ?? []) if (r.folders && r.pending && r.pending.was !== null && !fs.existsSync(path.join(root, r.path))) return r.folders;
    if (d.from.size === 0) return undefined;
    try {
      const size = fs.statSync(abs).size;
      if (size === 0 || ![...d.from.values()].some((c) => c.size === size)) return undefined;
      return d.from.get(contentHash(fs.readFileSync(abs)))?.folders;
    } catch {
      return [UNKNOWN_FOLDER];
    }
  }

  /** Those of every file the bot has a record of, with `out`; null: none. */
  private anyFolders(d: Data, botId: string, out: string[] | undefined): string[] | null {
    let all = out;
    for (const r of d.bots.get(botId)?.values() ?? []) all = both(all, r.folders);
    return all ?? null;
  }

  /** The connected folders that reading `abs`, a file or a folder in the work
   *  folder `root`, brings words from (conversationMarks.ts foldersOfWords); null: none. */
  foldersIn(botId: string, root: string, abs: string): string[] | null {
    const d = this.load();
    if (!d) return unknownOrigins(botId);
    if (d.from.size === 0 && ![...(d.bots.get(botId)?.values() ?? [])].some((r) => r.folders)) return null;
    let out: string[] | undefined;
    let left: number = BOT_FILE_RECORDS_LIMITS.WALK;
    const queue = [abs];
    const linked = new Set<string>();
    try {
      const inside = `${fs.realpathSync(root)}${path.sep}`;
      for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
        // Too many to look at: any file this bot has a record of may be there.
        if (--left < 0) return this.anyFolders(d, botId, out);
        const st = at === abs ? fs.statSync(at) : fs.lstatSync(at);
        if (st.isSymbolicLink()) {
          // One that leads nowhere, or out of the folder, brings no file of the bot's.
          const to = fs.existsSync(at) ? fs.realpathSync(at) : '';
          if (to.startsWith(inside) && !linked.has(to)) {
            linked.add(to);
            queue.push(path.join(root, to.slice(inside.length)));
          }
          continue;
        }
        if (st.isDirectory()) queue.push(...fs.readdirSync(at).map((n) => path.join(at as string, n)));
        else out = both(out, this.fileFolders(d, botId, root, at));
      }
    } catch {
      return this.anyFolders(d, botId, out);
    }
    return out ?? null;
  }

  /** The bot is gone: its paths with it. The marked contents stay: its
   *  folder is still the owner's to give to another bot. */
  forget(botId: string): void {
    const d = this.load();
    if (!d?.bots.has(botId)) return;
    const bots = new Map(d.bots);
    bots.delete(botId);
    const dropped = new Map(d.dropped);
    dropped.delete(botId);
    this.save({ ...d, bots, dropped });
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
