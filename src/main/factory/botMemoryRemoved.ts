// Adapted from stablyai/orca@0d01757c8 (src/main/bots/bot-memory-salvage-store.ts), MIT
//
// ─── A bot's removed notes ──────────────────────────────────────────────────
//
// `<wmuxDir>/factory/bot-memory/<botId>.removed.json` (main-owned, 0600),
// beside the notes: the text of every note that left a bot's notes through
//   - a tidy-up op (a merge's originals, a removed duplicate), or
//   - the bot's own memory_update remove or replace (the text it replaced),
// recorded by main itself from a write it made, so only text the notes held
// is ever in it, never anything a caller sends; or
//   - the owner's own edit of an entry, or in a shared store a replacement they
//     approved on a card (`by` owner): the words it replaced, for the owner's Undo in the
//     history. No bot ever reads those, and the shared stores' records
//     (`owner`, `people`) hold nothing else.
// The notes only ever hold
// text a clean turn saved or the owner approved on a card, so this record
// holds nothing else either.
//
// The owner's choices are never recorded and always win:
//   - the owner's Remove, a removal (in the notes also a replacement) they approved on a card,
//     and one the bot makes in a wake on the owner's own words, purge the
//     record of that text and of every note that became it
//     (`into`, followed through chains of merges); `into` holds a hash of
//     each such note, never its text, so no copy of a note the owner removes
//     stays here through another note's link;
//   - the owner's Clear and the bot's deletion delete the file;
//   - a record that cannot be read is deleted rather than kept, when the
//     owner removes anything: what they removed may be in it.
// A record that cannot be read is otherwise left as it is and never written
// over (Orca's rule: it may be the only copy).
//
// The bot reads it with memory_update action `removed`; nothing is ever
// restored by itself. Bringing a note back is an ordinary `add`, with every
// check an add has.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { REMOVED_NOTES_LIMITS, type MemoryTarget, type RemovedNote } from '../../shared/botMemory';
import { assertNotLiveWmuxPath } from '../../shared/constants';
import { secretValueKind } from '../../shared/secretGuard';
import { memoryTextThreat } from './memoryGuard';
import { redactStoredSecrets } from './secretRedaction';

export const REMOVED_NOTES_SUFFIX = '.removed.json';

/** Whose record a file is, here and in the history: a bot's id for its
 *  notes, or the shared store's own name. The modules' `botId` is this. */
const KEY_RE = /^(?:bot-[0-9a-f]{8}|owner|people)$/;
export function isMemoryKey(key: string): boolean {
  return KEY_RE.test(key);
}
export function memoryKey(target: MemoryTarget, botId: string): string {
  return target === 'user' ? 'owner' : target === 'people' ? 'people' : botId;
}

/** A note's identity in `into` links: never its text. Pure. */
export function noteHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The record's size on disk. Pure. */
function recordBytes(notes: readonly StoredNote[]): number {
  return Buffer.byteLength(JSON.stringify({ version: 1, notes }), 'utf8');
}

/** One recorded note. `into`: hashes of the notes it became (a merge's text, the note
 *  that kept a removed duplicate, the bot's replacement). */
export interface StoredNote {
  at: number;
  by: 'tidy' | 'bot' | 'owner';
  text: string;
  into?: string[];
}

interface RemovedFile {
  version: 1;
  notes: StoredNote[];
}

/** A note leaving the notes, as a write records it. */
export interface LeavingNote {
  text: string;
  by: 'tidy' | 'bot' | 'owner';
  into?: string;
}

/** The record's file, or null for a bot id that is not one. */
export function removedNotesFile(wmuxDir: string, botId: string): string | null {
  return isMemoryKey(botId) ? path.join(wmuxDir, 'factory', 'bot-memory', `${botId}${REMOVED_NOTES_SUFFIX}`) : null;
}

function isStoredNote(v: unknown): v is StoredNote {
  const n = v as StoredNote | null;
  return !!n && typeof n === 'object' && Number.isSafeInteger(n.at) && (n.by === 'tidy' || n.by === 'bot' || n.by === 'owner') && typeof n.text === 'string'
    && (n.into === undefined || (Array.isArray(n.into) && n.into.every((t) => typeof t === 'string')));
}

/** The record: `missing` when there is none, `unreadable` when the file is
 *  there but is not one (or not a plain file, or too large). */
function readRecord(file: string): { kind: 'ok'; notes: StoredNote[] } | { kind: 'missing' } | { kind: 'unreadable' } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' };
  }
  if (!st.isFile() || st.size > REMOVED_NOTES_LIMITS.READ_MAX_BYTES) return { kind: 'unreadable' };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as RemovedFile | null;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.notes) || !raw.notes.every(isStoredNote)) return { kind: 'unreadable' };
    return { kind: 'ok', notes: raw.notes };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** The texts linked to `seeds`, both ways and through chains: a note that
 *  became one of them (its `into` holds one's hash), and a note one of them
 *  became (its hash in one's `into`). The seeds are in it. Pure. */
export function linkedTexts(notes: readonly StoredNote[], seeds: Iterable<string>): Set<string> {
  const gone = new Set(seeds);
  const goneHashes = new Set([...gone].map(noteHash));
  const intoOfGone = new Set(notes.filter((n) => gone.has(n.text)).flatMap((n) => n.into ?? []));
  for (let grew = true; grew;) {
    grew = false;
    for (const n of notes) {
      if (gone.has(n.text)) continue;
      const hash = noteHash(n.text);
      if ((n.into ?? []).some((h) => goneHashes.has(h)) || intoOfGone.has(hash)) {
        gone.add(n.text);
        goneHashes.add(hash);
        for (const h of n.into ?? []) intoOfGone.add(h);
        grew = true;
      }
    }
  }
  return gone;
}

/** `notes` without `dropped` and every note linked to one: a chain with a
 *  link missing could no longer be followed to purge the rest. Pure. */
function withoutLinked(notes: readonly StoredNote[], dropped: ReadonlySet<string>): StoredNote[] {
  if (dropped.size === 0) return [...notes];
  const gone = linkedTexts(notes, dropped);
  return notes.filter((n) => !gone.has(n.text));
}

/** Notes within the caps: kept REMOVED_NOTES_LIMITS.KEEP_MS, at most
 *  MAX_NOTES, the file at most MAX_BYTES; the oldest go first, and every
 *  note linked to one that goes goes with it. Pure. */
export function capRemovedNotes(notes: readonly StoredNote[], now: number): StoredNote[] {
  let kept = notes.filter((n) => now - n.at <= REMOVED_NOTES_LIMITS.KEEP_MS).sort((a, b) => a.at - b.at);
  if (kept.length > REMOVED_NOTES_LIMITS.MAX_NOTES) kept = kept.slice(kept.length - REMOVED_NOTES_LIMITS.MAX_NOTES);
  while (kept.length > 0 && recordBytes(kept) > REMOVED_NOTES_LIMITS.MAX_BYTES) kept = kept.slice(1);
  const left = new Set(kept.map((n) => n.text));
  return withoutLinked(kept, new Set(notes.filter((n) => !left.has(n.text)).map((n) => n.text)));
}

function writeRecord(file: string, notes: readonly StoredNote[]): void {
  assertNotLiveWmuxPath(file);
  if (notes.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, notes }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write already failed */ }
    throw err;
  }
}

/** Record notes that just left the bot's notes. A text already recorded
 *  keeps its record, moved to now, with the new `into` added. A note whose
 *  `into` would overflow INTO_MAX, or that alone would take more than a
 *  quarter of MAX_BYTES (the words of an owner's edit, which their Undo
 *  needs: half, room for the longest note in any script), is dropped rather than trimmed: a lost link could
 *  keep it past the owner's removal of what it became. An unreadable record
 *  is left as it is, and nothing is recorded. */
export function recordRemovedNotes(wmuxDir: string, botId: string, leaving: readonly LeavingNote[], now: number): void {
  const file = removedNotesFile(wmuxDir, botId);
  const texts = leaving.filter((n) => n.text.trim() !== '');
  if (!file || texts.length === 0) return;
  const cur = readRecord(file);
  if (cur.kind === 'unreadable') return;
  const notes = cur.kind === 'ok' ? [...cur.notes] : [];
  const dropped = new Set<string>();
  for (const n of texts) {
    const at = notes.findIndex((s) => s.text === n.text);
    const was = at >= 0 ? notes.splice(at, 1)[0] : null;
    const into = [...new Set([...(was?.into ?? []), ...(n.into !== undefined && n.into !== n.text ? [noteHash(n.into)] : [])])];
    const note: StoredNote = { at: now, by: n.by, text: n.text, ...(into.length > 0 ? { into } : {}) };
    if (into.length > REMOVED_NOTES_LIMITS.INTO_MAX || recordBytes([note]) > REMOVED_NOTES_LIMITS.MAX_BYTES / (n.by === 'owner' ? 2 : 4)) {
      dropped.add(n.text);
      continue;
    }
    notes.push(note);
  }
  // Every note that became a dropped one goes with it: its chain could no
  // longer be followed from what the dropped note became.
  writeRecord(file, capRemovedNotes(withoutLinked(notes, dropped), now));
}

/** The texts gone with `text`: itself, every note that became it, and
 *  every note it became, through chains. Pure. */
export function purgedTexts(notes: readonly StoredNote[], text: string): Set<string> {
  return linkedTexts(notes, [text]);
}

/** The owner removed `text` (their Remove, or a removal or replacement they
 *  approved): it and every note that became it leave the record. A record
 *  that cannot be read is deleted whole, since it may hold them. */
export function purgeRemovedNote(wmuxDir: string, botId: string, text: string): void {
  const file = removedNotesFile(wmuxDir, botId);
  if (!file) return;
  const cur = readRecord(file);
  if (cur.kind === 'missing') return;
  if (cur.kind === 'unreadable') {
    deleteRemovedNotes(wmuxDir, botId);
    return;
  }
  const gone = purgedTexts(cur.notes, text);
  const kept = cur.notes.filter((n) => !gone.has(n.text));
  const capped = capRemovedNotes(kept, Date.now());
  if (capped.length !== cur.notes.length) writeRecord(file, capped);
}

/** Notes past their 30 days leave the record even when the bot writes
 *  nothing: run at start and on a timer for every bot's record. A record
 *  that cannot be read is left as it is. Never throws. */
export function expireRemovedNotes(wmuxDir: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(wmuxDir, 'factory', 'bot-memory'));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(REMOVED_NOTES_SUFFIX)) continue;
    const botId = name.slice(0, -REMOVED_NOTES_SUFFIX.length);
    const file = removedNotesFile(wmuxDir, botId);
    if (!file) continue;
    try {
      const cur = readRecord(file);
      if (cur.kind !== 'ok') continue;
      const kept = capRemovedNotes(cur.notes, now);
      if (kept.length !== cur.notes.length) writeRecord(file, kept);
    } catch (err) {
      console.warn(`[factory] memory: the removed notes of ${botId} not expired: ${String(err)}`);
    }
  }
}

/** The record's notes within the caps, for the notes history
 *  (botMemoryHistory.ts), which names notes by hash only; `raw`: every note
 *  on disk, for following links (an owner's purge). */
export function readRemovedRecord(wmuxDir: string, botId: string, now: number, opts: { raw?: boolean } = {}): { kind: 'ok'; notes: StoredNote[] } | { kind: 'missing' } | { kind: 'unreadable' } {
  const file = removedNotesFile(wmuxDir, botId);
  if (!file) return { kind: 'missing' };
  const cur = readRecord(file);
  if (cur.kind !== 'ok') return cur;
  return { kind: 'ok', notes: opts.raw ? cur.notes : capRemovedNotes(cur.notes, now) };
}

/** The record without `texts` (the owner's removal, with every note the
 *  history links to it); written only when that drops a note. */
export function dropRemovedTexts(wmuxDir: string, botId: string, texts: ReadonlySet<string>, now: number): void {
  const file = removedNotesFile(wmuxDir, botId);
  if (!file) return;
  const cur = readRecord(file);
  if (cur.kind !== 'ok') return;
  // Written also when only the caps drop a note: one past its days may
  // still hold a link to what the owner removed.
  const kept = capRemovedNotes(cur.notes.filter((n) => !texts.has(n.text)), now);
  if (kept.length !== cur.notes.length) writeRecord(file, kept);
}

/** The owner cleared the notes, or the bot is deleted: the record goes. */
export function deleteRemovedNotes(wmuxDir: string, botId: string): void {
  const file = removedNotesFile(wmuxDir, botId);
  if (!file) return;
  assertNotLiveWmuxPath(file);
  fs.rmSync(file, { force: true });
}

/** Every removed note as it is stored (savedFrom.ts asks for them). */
export function removedTexts(wmuxDir: string, botId: string): string[] {
  const file = removedNotesFile(wmuxDir, botId);
  const cur = file ? readRecord(file) : null;
  return cur?.kind === 'ok' ? cur.notes.map((n) => n.text) : [];
}

/** What the bot reads: newest first, within the caps, without the words an
 *  owner's edit replaced and without a note its notes hold again
 *  (`present`), each checked as a session load checks a
 *  note (an instruction or a key drops it; stored secret values masked),
 *  at most READ_NOTES notes and READ_CHARS characters. */
export function readRemovedNotes(wmuxDir: string, botId: string, now: number, present: readonly string[]): RemovedNote[] {
  const file = removedNotesFile(wmuxDir, botId);
  if (!file) return [];
  const cur = readRecord(file);
  if (cur.kind !== 'ok') return [];
  const have = new Set(present);
  const out: RemovedNote[] = [];
  let chars = 0;
  for (const n of capRemovedNotes(cur.notes, now).reverse()) {
    if (n.by === 'owner' || have.has(n.text) || memoryTextThreat(n.text) || n.text.split('\n').some((l) => secretValueKind(l) !== null)) continue;
    const text = redactStoredSecrets(n.text);
    if (out.length >= REMOVED_NOTES_LIMITS.READ_NOTES) break;
    // A note too long for what is left is skipped, not the end of the read.
    if (chars + text.length > REMOVED_NOTES_LIMITS.READ_CHARS) continue;
    chars += text.length;
    out.push({ at: new Date(n.at).toISOString(), by: n.by, text });
  }
  return out;
}
