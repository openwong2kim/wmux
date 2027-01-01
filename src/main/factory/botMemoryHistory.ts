// Adapted from stablyai/orca@0d01757c8 (src/main/bots/bot-memory-history.ts, src/main/bots/bot-memory-record.ts, src/shared/bots/bot-memory-history.ts), MIT
//
// ─── A bot's notes history ──────────────────────────────────────────────────
//
// `<wmuxDir>/factory/bot-memory/<botId>.history.json` (main-owned, 0600),
// beside the notes, and `owner.history.json` and `people.history.json` for the
// two shared stores: one row per change main wrote to a bot's notes, who made
// it, and the notes it added and removed. A row names notes by hash only
// (noteHash, as the removed notes' links do), never by text:
//   - a note's text is read back from the notes as they are, or from the
//     bot's removed notes (botMemoryRemoved.ts), the one place a note that
//     left is kept, for as long as it is kept there;
//   - what the owner removes is not even named: their Remove keeps a count
//     only, and purges its hash, and the hash of every note linked to it,
//     from every row (purgeOwnerRemoval); their Clear and the bot's deletion
//     delete the file;
//   - what the owner adds or edits by hand, and in a shared store a replacement
//     they approved on a card, is a row like the bot's own: both sides named, and undone like
//     one.
// Rows are kept HISTORY_LIMITS.KEEP_MS, as long as a removed note is, so a
// row is never offered for Undo past the text it would put back.
//
// A file that is not a history is deleted rather than kept: it holds no
// text, and an owner's removal could not purge it. One that cannot be read
// just now is left alone, except by an owner's removal, which deletes it.
//
// Undo (planUndo) is the owner's only: put back what the row took out and
// take out what it added, leaving alone a note a later row touched (Orca's
// rule: an edit whose new words changed since was superseded, so its old
// words stay out). It is all or nothing.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HISTORY_LIMITS, type MemoryHistoryBlock, type MemoryHistoryKind } from '../../shared/botMemory';
import { assertNotLiveWmuxPath } from '../../shared/constants';
import { deleteRemovedNotes, dropRemovedTexts, isMemoryKey, linkedTexts, noteHash, readRemovedRecord } from './botMemoryRemoved';

export const HISTORY_SUFFIX = '.history.json';

/** Who made a row: its kind, and for a tidy-up the run, for an undo the row. */
export type HistoryBy =
  | { kind: Exclude<MemoryHistoryKind, 'tidy' | 'undo'> }
  | { kind: 'tidy'; tidyAt: number }
  | { kind: 'undo'; of: string };

/** One row. `added`, `removed`: note hashes. `addedCount`, `removedCount`: a
 *  side kept as a count (the owner's removal, or past SIDE_MAX); a row with
 *  one cannot be undone. */
export interface HistoryRow {
  id: string;
  at: number;
  by: HistoryBy;
  added: string[];
  removed: string[];
  addedCount?: number;
  removedCount?: number;
  /** A side was past SIDE_MAX. */
  capped?: true;
  /** What each removed note became: [index in `removed`, the hash of the
   *  note it became]. Only these pairs are linked, so the notes of one
   *  merge never take another merge's of the same run. */
  links?: Array<[number, string]>;
}

/** A change as a write records it: the notes' text, hashed here. */
export interface HistoryChange {
  by: HistoryBy;
  added?: readonly string[];
  removed?: readonly string[];
  /** Notes taken out that are named by count only. */
  removedCount?: number;
  /** [a removed note, the note it became]: a replacement, a merge's
   *  original and its text, a removed duplicate and the note keeping it. */
  links?: ReadonlyArray<readonly [string, string]>;
}

/** The file of a bot's history, or null for a bot id that is not one. */
export function historyFile(wmuxDir: string, botId: string): string | null {
  return isMemoryKey(botId) ? path.join(wmuxDir, 'factory', 'bot-memory', `${botId}${HISTORY_SUFFIX}`) : null;
}

const hashes = (v: unknown): v is string[] => Array.isArray(v) && v.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h));
const count = (v: unknown): boolean => v === undefined || (Number.isSafeInteger(v) && (v as number) > 0);

function isBy(v: unknown): v is HistoryBy {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') return false;
  if (b.kind === 'tidy') return Number.isSafeInteger(b.tidyAt);
  if (b.kind === 'undo') return typeof b.of === 'string';
  return b.kind === 'bot' || b.kind === 'owner-words' || b.kind === 'card' || b.kind === 'owner';
}

function isLinks(v: unknown, removed: readonly string[]): boolean {
  return v === undefined || (Array.isArray(v) && v.every((l) => Array.isArray(l) && l.length === 2
    && Number.isSafeInteger(l[0]) && l[0] >= 0 && l[0] < removed.length && hashes([l[1]])));
}

function isRow(v: unknown): v is HistoryRow {
  const r = v as HistoryRow | null;
  return !!r && typeof r === 'object' && typeof r.id === 'string' && Number.isSafeInteger(r.at) && isBy(r.by)
    && hashes(r.added) && hashes(r.removed) && count(r.addedCount) && count(r.removedCount)
    && (r.capped === undefined || r.capped === true) && isLinks(r.links, r.removed);
}

/** `corrupt`: read, and not a history (or not a plain file, or too large);
 *  `io`: could not be read just now, and may be fine. */
type Read = { kind: 'ok'; rows: HistoryRow[] } | { kind: 'missing' } | { kind: 'corrupt' } | { kind: 'io' };

function readFile(file: string): Read {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'io' };
  }
  if (!st.isFile() || st.size > HISTORY_LIMITS.READ_MAX_BYTES) return { kind: 'corrupt' };
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'io' };
  }
  try {
    const raw = JSON.parse(text) as { version?: unknown; rows?: unknown } | null;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.rows) || !raw.rows.every(isRow)) return { kind: 'corrupt' };
    return { kind: 'ok', rows: raw.rows };
  } catch {
    return { kind: 'corrupt' };
  }
}

function fileBytes(rows: readonly HistoryRow[]): number {
  return Buffer.byteLength(JSON.stringify({ version: 1, rows }), 'utf8');
}

/** Rows within the caps, in the order they were written (never by `at`: a
 *  clock set back must not reorder which change came later): kept KEEP_MS,
 *  at most MAX_ROWS, the file at most MAX_BYTES; the first written go
 *  first. Pure. */
export function capHistory(rows: readonly HistoryRow[], now: number): HistoryRow[] {
  let kept = rows.filter((r) => now - r.at <= HISTORY_LIMITS.KEEP_MS);
  if (kept.length > HISTORY_LIMITS.MAX_ROWS) kept = kept.slice(kept.length - HISTORY_LIMITS.MAX_ROWS);
  while (kept.length > 0 && fileBytes(kept) > HISTORY_LIMITS.MAX_BYTES) kept = kept.slice(1);
  return kept;
}

function writeFile(file: string, rows: readonly HistoryRow[]): void {
  assertNotLiveWmuxPath(file);
  if (rows.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, rows }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write already failed */ }
    throw err;
  }
}

/** The owner cleared the notes, or the bot is deleted: the history goes. */
export function deleteHistory(wmuxDir: string, botId: string): void {
  const file = historyFile(wmuxDir, botId);
  if (!file) return;
  assertNotLiveWmuxPath(file);
  fs.rmSync(file, { force: true });
}

/** The row a change becomes: hashed, each side past SIDE_MAX kept as a
 *  count; null for a change that names nothing. Pure. */
export function historyRow(change: HistoryChange, id: string, at: number): HistoryRow | null {
  const side = (texts: readonly string[] | undefined): string[] => [...new Set((texts ?? []).filter((t) => t.trim() !== '').map(noteHash))];
  let added = side(change.added);
  let removed = side(change.removed);
  let addedCount: number | undefined;
  let removedCount = change.removedCount && change.removedCount > 0 ? change.removedCount : undefined;
  let capped: true | undefined;
  if (added.length > HISTORY_LIMITS.SIDE_MAX) {
    addedCount = added.length;
    added = [];
    capped = true;
  }
  if (removed.length > HISTORY_LIMITS.SIDE_MAX) {
    removedCount = (removedCount ?? 0) + removed.length;
    removed = [];
    capped = true;
  }
  if (added.length === 0 && removed.length === 0 && !addedCount && !removedCount) return null;
  const links: Array<[number, string]> = [];
  for (const [from, into] of change.links ?? []) {
    const at = removed.indexOf(noteHash(from));
    const pair: [number, string] = [at, noteHash(into)];
    if (at >= 0 && from !== into && !links.some(([i, h]) => i === pair[0] && h === pair[1])) links.push(pair);
  }
  return {
    id, at, by: change.by, added, removed,
    ...(addedCount ? { addedCount } : {}),
    ...(removedCount ? { removedCount } : {}),
    ...(capped ? { capped } : {}),
    ...(links.length > 0 ? { links } : {}),
  };
}

/** Record a change main just wrote. A file that is not a history is
 *  started afresh; one that cannot be read just now is left as it is. Never throws: a row that cannot be written never undoes
 *  the change. Returns the row's id, or null. */
export function appendHistory(wmuxDir: string, botId: string, change: HistoryChange, now: number): string | null {
  const file = historyFile(wmuxDir, botId);
  if (!file) return null;
  const row = historyRow(change, randomUUID(), now);
  if (!row) return null;
  try {
    const cur = readFile(file);
    // One that cannot be read just now is left as it is, without the row.
    if (cur.kind === 'io') {
      console.warn(`[factory] memory: the history of ${botId} not read; this change is not in it`);
      return null;
    }
    writeFile(file, capHistory([...(cur.kind === 'ok' ? cur.rows : []), row], now));
    return row.id;
  } catch (err) {
    console.warn(`[factory] memory: the history of ${botId} not written: ${String(err)}`);
    return null;
  }
}

/** A bot's rows within the caps, oldest first. A file that is not a
 *  history is deleted; it, and one that cannot be read just now, read as
 *  none. */
export function readHistory(wmuxDir: string, botId: string, now: number): HistoryRow[] {
  const file = historyFile(wmuxDir, botId);
  if (!file) return [];
  const cur = readFile(file);
  if (cur.kind === 'corrupt') {
    try { deleteHistory(wmuxDir, botId); } catch { /* read again next time */ }
    return [];
  }
  return cur.kind === 'ok' ? capHistory(cur.rows, now) : [];
}

/** Rows past their days go even for a bot that writes nothing: run with the
 *  removed notes' expiry. A file that cannot be read is deleted. Never
 *  throws. */
export function expireHistory(wmuxDir: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(wmuxDir, 'factory', 'bot-memory'));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(HISTORY_SUFFIX)) continue;
    const botId = name.slice(0, -HISTORY_SUFFIX.length);
    const file = historyFile(wmuxDir, botId);
    if (!file) continue;
    try {
      const cur = readFile(file);
      if (cur.kind === 'corrupt') deleteHistory(wmuxDir, botId);
      if (cur.kind !== 'ok') continue;
      const kept = capHistory(cur.rows, now);
      if (kept.length !== cur.rows.length) writeFile(file, kept);
    } catch (err) {
      console.warn(`[factory] memory: the history of ${botId} not expired: ${String(err)}`);
    }
  }
}

/** The hashes linked to `seeds` through the rows' links, both ways and
 *  through chains: a gone note takes the notes that became it, and a gone
 *  removed note takes what it became. A note the notes hold now (`present`)
 *  is never taken: it stands on its own. The seeds are in it. Pure. */
export function historyClosure(rows: readonly HistoryRow[], seeds: Iterable<string>, present: ReadonlySet<string>): Set<string> {
  const gone = new Set(seeds);
  const take = (h: string): boolean => {
    if (gone.has(h) || present.has(h)) return false;
    gone.add(h);
    return true;
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) {
      for (const [i, into] of r.links ?? []) {
        const from = r.removed[i];
        if (gone.has(into)) grew = take(from) || grew;
        if (gone.has(from)) grew = take(into) || grew;
      }
    }
  }
  return gone;
}

/** `rows` without `gone`, in their sides and their links, each side
 *  counting what it lost; a row left naming nothing goes. Pure. */
export function scrubRows(rows: readonly HistoryRow[], gone: ReadonlySet<string>): HistoryRow[] {
  return rows.flatMap((r) => {
    const added = r.added.filter((h) => !gone.has(h));
    const removed = r.removed.filter((h) => !gone.has(h));
    const links = (r.links ?? []).flatMap(([i, into]): Array<[number, string]> =>
      (gone.has(into) || gone.has(r.removed[i]) ? [] : [[removed.indexOf(r.removed[i]), into]]));
    if (added.length === r.added.length && removed.length === r.removed.length && links.length === (r.links ?? []).length) return [r];
    if (added.length === 0 && removed.length === 0 && !r.addedCount && !r.removedCount) return [];
    // What was scrubbed stays as a count: the row can no longer be undone
    // whole, so it is never undone at all.
    const addedCount = (r.addedCount ?? 0) + r.added.length - added.length;
    const removedCount = (r.removedCount ?? 0) + r.removed.length - removed.length;
    const { links: _old, addedCount: _a, removedCount: _r, ...rest } = r;
    return [{ ...rest, added, removed, ...(addedCount ? { addedCount } : {}), ...(removedCount ? { removedCount } : {}), ...(links.length > 0 ? { links } : {}) }];
  });
}

/** The owner removed `texts` (their Remove, a removal they approved or
 *  asked for, or an Undo that takes notes out): they, and every note linked
 *  to them in the removed notes or the history, leave both. The links are
 *  followed through both files together, so a link one of them lost (the
 *  removed notes' caps) is still followed through the other. `present`:
 *  the notes as they are after the removal. A file that cannot be read, or
 *  written, is deleted whole; that may throw, and then nothing is removed
 *  yet. */
export function purgeOwnerRemoval(wmuxDir: string, botId: string, texts: readonly string[], present: readonly string[], now: number): void {
  if (texts.length === 0 || !isMemoryKey(botId)) return;
  // Links are followed over every note on disk, one past its days
  // included: it may be the only link left to a note that must go.
  const rec = readRemovedRecord(wmuxDir, botId, now, { raw: true });
  if (rec.kind === 'unreadable') deleteRemovedNotes(wmuxDir, botId);
  const file = historyFile(wmuxDir, botId);
  const hist = file ? readFile(file) : { kind: 'missing' as const };
  // One the purge cannot read, for whatever reason, goes whole.
  if (hist.kind === 'corrupt' || hist.kind === 'io') deleteHistory(wmuxDir, botId);
  const notes = rec.kind === 'ok' ? rec.notes : [];
  const rows = hist.kind === 'ok' ? hist.rows : [];
  const presentHashes = new Set(present.map(noteHash));
  let gone = new Set(texts.map(noteHash));
  // The removed notes linked to it, as their own purge takes them: a note
  // the notes hold again included (nothing of it is lost; its record only
  // holds links to what went).
  let dropped = new Set<string>();
  for (;;) {
    const seedTexts = new Set([...texts, ...notes.filter((n) => gone.has(noteHash(n.text))).map((n) => n.text)]);
    dropped = linkedTexts(notes, seedTexts);
    // A note the notes hold now stands on its own in the rows.
    const linkedHashes = [...dropped].map(noteHash).filter((h) => !presentHashes.has(h));
    const next = historyClosure(rows, [...gone, ...linkedHashes], presentHashes);
    if (next.size === gone.size) break;
    gone = next;
  }
  if (rec.kind === 'ok') {
    try {
      dropRemovedTexts(wmuxDir, botId, dropped, now);
    } catch {
      deleteRemovedNotes(wmuxDir, botId);
    }
  }
  if (hist.kind === 'ok' && file) {
    const scrubbed = scrubRows(rows, gone);
    if (scrubbed.length !== rows.length || scrubbed.some((r, i) => r !== rows[i])) {
      try {
        writeFile(file, scrubbed);
      } catch {
        deleteHistory(wmuxDir, botId);
      }
    }
  }
}

/** The text of every note the history may name, by hash: the notes as they
 *  are, then the removed notes. */
export function historyTexts(wmuxDir: string, botId: string, entries: readonly string[], now: number): Map<string, string> {
  const out = new Map<string, string>();
  const rec = readRemovedRecord(wmuxDir, botId, now);
  if (rec.kind === 'ok') for (const n of rec.notes) out.set(noteHash(n.text), n.text);
  for (const e of entries) out.set(noteHash(e), e);
  return out;
}

/** What an Undo of row `id` would do. */
export type UndoPlan =
  | { ok: true; next: string[]; restored: string[]; takenOut: string[] }
  | { ok: false; why: MemoryHistoryBlock | 'not_found' };

/** Plan the Undo of row `id` against the notes as they are (`entries`).
 *  `text`: a hash's text, where still kept; `accept`: whether a note may be
 *  put back as it reads (the checks an entry gets); `limit`: the notes'
 *  limit, `usage` how much entries take. Pure. */
export function planUndo(
  rows: readonly HistoryRow[],
  id: string,
  entries: readonly string[],
  opts: { text: (hash: string) => string | undefined; accept: (text: string) => boolean; usage: (entries: readonly string[]) => number; limit: number },
): UndoPlan {
  const at = rows.findIndex((r) => r.id === id);
  if (at < 0) return { ok: false, why: 'not_found' };
  const row = rows[at];
  if (row.by.kind === 'owner' && row.added.length + row.removed.length === 0) return { ok: false, why: 'owner' };
  if (row.capped) return { ok: false, why: 'too_many' };
  if (row.addedCount || row.removedCount) return { ok: false, why: 'purged' };
  const later = new Set(rows.slice(at + 1).flatMap((r) => [...r.added, ...r.removed]));
  const present = new Map(entries.map((e) => [noteHash(e), e] as const));
  // A later row touched a note on either side, or an added note is gone:
  // the change was superseded, and the row is left whole (never half
  // undone).
  if ([...row.added, ...row.removed].some((h) => later.has(h))) return { ok: false, why: 'changed' };
  const live = row.added.filter((h) => present.has(h));
  if (live.length < row.added.length) return { ok: false, why: 'changed' };
  const back = row.removed.filter((h) => !present.has(h));
  const restored: string[] = [];
  for (const h of back) {
    const t = opts.text(h);
    if (t === undefined) return { ok: false, why: 'gone' };
    restored.push(t);
  }
  if (live.length === 0 && restored.length === 0) return { ok: false, why: 'changed' };
  if (!restored.every(opts.accept)) return { ok: false, why: 'unsafe' };
  const out = new Set(live);
  const takenOut = entries.filter((e) => out.has(noteHash(e)));
  const next = [...entries.filter((e) => !out.has(noteHash(e))), ...restored];
  if (restored.length > 0 && opts.usage(next) > opts.limit) return { ok: false, why: 'full' };
  return { ok: true, next, restored, takenOut };
}
